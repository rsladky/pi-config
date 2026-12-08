import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readSubagentConfigFile } from "./status.ts";

/**
 * Explicitly targeted psmux operations serialized across local Pi processes by
 * an atomic wx file per window/root. The lock covers verification and rollback,
 * never a shell-startup delay. Stale files are refused, never automatically
 * unlinked: recovery requires confirming that their PID/manager is gone, then
 * removing the exact path reported in the error. This avoids deleting a new
 * owner's lock between a stale check and unlink.
 */

/** Visible roles supported by the opt-in psmux layout. Support agents stay pane-free here. */
export const VISIBLE_SUBAGENTS = new Set([
  "fast-coder",
  "coder",
  "complex-coder",
  "complex-coder-regional",
  "worker",
  "debugger",
]);

export const MIN_VISIBLE_PANE_HEIGHT = 10;

/**
 * `layout.managed` opts a session into this layout. It defaults to false, so
 * the legacy tmux pane path stays byte-for-byte untouched until a user turns it
 * on; only then do the managed entry points become reachable.
 */
export interface ManagedLayoutConfig {
  managed: boolean;
}

export const DEFAULT_MANAGED_LAYOUT_CONFIG: ManagedLayoutConfig = { managed: false };

function invalidLayoutConfig(source: string, message: string): never {
  throw new Error(`Invalid subagent layout config in ${source}: ${message}`);
}

/** Validate the optional layout section independently of the other config sections. */
export function parseManagedLayoutConfig(rawConfig: unknown, source = "config.json"): ManagedLayoutConfig {
  if (rawConfig == null || typeof rawConfig !== "object" || Array.isArray(rawConfig)) {
    invalidLayoutConfig(source, "root must be an object");
  }
  const layout = (rawConfig as Record<string, unknown>).layout;
  if (layout === undefined) return { ...DEFAULT_MANAGED_LAYOUT_CONFIG };
  if (layout == null || typeof layout !== "object" || Array.isArray(layout)) {
    invalidLayoutConfig(source, "layout must be an object");
  }
  const value = layout as Record<string, unknown>;
  const unsupported = Object.keys(value).filter((key) => key !== "managed");
  if (unsupported.length > 0) {
    invalidLayoutConfig(source, `layout has unsupported key(s): ${unsupported.join(", ")}`);
  }
  if (value.managed !== undefined && typeof value.managed !== "boolean") {
    invalidLayoutConfig(source, "layout.managed must be a boolean");
  }
  return { managed: value.managed === true };
}

export function loadManagedLayoutConfig(
  configPath?: string,
  examplePath?: string,
): ManagedLayoutConfig {
  const { sourcePath, rawConfig } = readSubagentConfigFile(configPath, examplePath);
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawConfig) as unknown;
  } catch (error) {
    throw new Error(`Invalid JSON in subagent config ${sourcePath}: ${errorText(error)}`);
  }
  return parseManagedLayoutConfig(parsed, sourcePath);
}

/** Environment keys that carry the root target into a nested manager. */
export const MANAGED_LAYOUT_ENV = {
  owner: "PI_SUBAGENT_MANAGED_OWNER",
  window: "PI_SUBAGENT_MANAGED_WINDOW",
  root: "PI_SUBAGENT_MANAGED_ROOT",
} as const;

/** Only the root computes a target; children receive exactly this context. */
export function managedLayoutEnvironment(target: ManagedLayoutTarget): Record<string, string> {
  validateTarget(target);
  return {
    [MANAGED_LAYOUT_ENV.owner]: target.owner,
    [MANAGED_LAYOUT_ENV.window]: target.window,
    [MANAGED_LAYOUT_ENV.root]: target.rootPaneId,
  };
}

/**
 * Root target inherited by a nested manager. A partial or malformed set is a
 * refusal: silently falling back to the legacy pane path would move child panes
 * out of the managed window and out of the root's ownership.
 */
export function managedTargetFromEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): ManagedLayoutTarget | undefined {
  const values = {
    owner: env[MANAGED_LAYOUT_ENV.owner],
    window: env[MANAGED_LAYOUT_ENV.window],
    root: env[MANAGED_LAYOUT_ENV.root],
  };
  const missing = Object.entries(values)
    .filter(([, value]) => value === undefined || value === "")
    .map(([key]) => MANAGED_LAYOUT_ENV[key as keyof typeof MANAGED_LAYOUT_ENV]);
  if (missing.length === Object.keys(values).length) return undefined;
  if (missing.length > 0) {
    refuse(`partial managed layout environment (${missing.join(", ")} missing); no legacy pane will be opened`);
  }
  const target: ManagedLayoutTarget = {
    owner: values.owner!,
    window: values.window!,
    rootPaneId: values.root!,
  };
  validateTarget(target);
  return target;
}

const OWNER = "@pi-subagent-owner";
const ROLE = "@pi-subagent-layout-role";
const AGENT = "@pi-subagent-agent";

export interface ManagedLayoutTarget {
  /** Explicit psmux window target: session:window-index. */
  window: string;
  /** Shared identity for the explicitly managed root and all its visible descendants. */
  owner: string;
  rootPaneId: string;
}

export interface ManagedPanePlacement {
  paneId: string;
  role: "root" | "agent";
  agent?: string;
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface ManagedLayoutResult {
  /** Actual psmux layout and spatial placements, not the encoded ID order. */
  layout: string;
  activePaneId: string;
  panes: ManagedPanePlacement[];
}

export interface ManagedAllocationResult extends ManagedLayoutResult {
  paneId: string;
}

export type MuxRunner = (args: readonly string[]) => string;

interface PaneSnapshot {
  id: string;
  index: number;
  left: number;
  top: number;
  width: number;
  height: number;
  owner: string;
  role: string;
  agent: string;
  active: boolean;
}

interface WindowSnapshot {
  width: number;
  height: number;
  layout: string;
  panes: PaneSnapshot[];
}

interface StableSnapshot extends WindowSnapshot {
  root: PaneSnapshot;
  right: PaneSnapshot[];
  visible: PaneSnapshot[];
}

const runPsmux: MuxRunner = (args) =>
  execFileSync("psmux", [...args], { encoding: "utf8" }).trim();

function refuse(message: string): never {
  throw new Error(`Refusing managed layout: ${message}`);
}

function validPaneId(id: string): boolean {
  return /^%\d+$/.test(id);
}

function validateTarget(target: ManagedLayoutTarget): void {
  if (!/^[^:.\s]+:\d+$/.test(target.window)) {
    refuse("window must be an explicit session:window-index target");
  }
  if (!target.owner || /\s/.test(target.owner)) {
    refuse("owner must be a non-empty single-token identity");
  }
  if (!validPaneId(target.rootPaneId)) refuse("invalid root pane ID");
}

const LOCK_WAIT_MS = 30_000;
const LOCK_STALE_MS = 60_000;
const LOCK_RETRY_MS = 50;
const LOCK_DIRECTORY = join(tmpdir(), "pi-interactive-subagents", "managed-layout-locks");
const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));

interface LockMetadata {
  token: string;
  pid: number;
  createdAt: string;
  window: string;
  rootPaneId: string;
}

interface HeldLock {
  path: string;
  token: string;
  handle: number;
}

/** Path used for diagnostics and the documented manual stale-lock recovery. */
export function managedLayoutLockPath(target: ManagedLayoutTarget): string {
  validateTarget(target);
  const key = createHash("sha256").update(`${target.window}\0${target.rootPaneId}`).digest("hex");
  return join(LOCK_DIRECTORY, `${key}.lock`);
}

function lockMetadata(path: string): LockMetadata | undefined {
  try {
    const value = JSON.parse(readFileSync(path, "utf8"));
    if (
      value && typeof value.token === "string" && value.token &&
      Number.isInteger(value.pid) && value.pid > 0 &&
      typeof value.createdAt === "string" &&
      typeof value.window === "string" && typeof value.rootPaneId === "string"
    ) return value as LockMetadata;
  } catch {}
  return undefined;
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function lockRecovery(path: string, target: ManagedLayoutTarget): string {
  return `Recovery: confirm no manager is active for ${target.window}/${target.rootPaneId}, then remove exactly ${path}; never remove a live lock`;
}

function staleLockRefusal(path: string, target: ManagedLayoutTarget): void {
  let age: number;
  try {
    age = Date.now() - statSync(path).mtimeMs;
  } catch {
    return; // The contender released it; retry wx immediately.
  }
  if (age < LOCK_STALE_MS) return;
  const metadata = lockMetadata(path);
  const recovery = lockRecovery(path, target);
  if (!metadata || metadata.window !== target.window || metadata.rootPaneId !== target.rootPaneId) {
    refuse(`ambiguous stale lock ${path}; no pane was touched. ${recovery}`);
  }
  if (!processAlive(metadata.pid)) {
    refuse(`stale lock ${path} belongs to dead PID ${metadata.pid}; automatic removal is disabled and no pane was touched. ${recovery}`);
  }
  // A live PID can be PID reuse. Keep waiting rather than guessing it is stale.
}

function acquireManagedLayoutLock(target: ManagedLayoutTarget): HeldLock {
  const path = managedLayoutLockPath(target);
  mkdirSync(LOCK_DIRECTORY, { recursive: true });
  const deadline = performance.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      const handle = openSync(path, "wx");
      const token = randomUUID();
      const metadata: LockMetadata = {
        token,
        pid: process.pid,
        createdAt: new Date().toISOString(),
        window: target.window,
        rootPaneId: target.rootPaneId,
      };
      try {
        writeFileSync(handle, JSON.stringify(metadata), "utf8");
      } catch (error) {
        const cleanupProblems: string[] = [];
        try { closeSync(handle); } catch (closeError) { cleanupProblems.push(errorText(closeError)); }
        try { unlinkSync(path); } catch (unlinkError) { cleanupProblems.push(errorText(unlinkError)); }
        throw new Error(`could not initialize managed layout lock ${path}: ${errorText(error)}${cleanupProblems.length ? `; cleanup failed: ${cleanupProblems.join("; ")}` : ""}`);
      }
      return { path, token, handle };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    staleLockRefusal(path, target);
    if (performance.now() >= deadline) {
      refuse(`timed out after ${LOCK_WAIT_MS}ms waiting for lock ${path}; no pane was touched. ${lockRecovery(path, target)}`);
    }
    Atomics.wait(sleepBuffer, 0, 0, LOCK_RETRY_MS);
  }
}

function releaseManagedLayoutLock(lock: HeldLock): void {
  closeSync(lock.handle);
  const metadata = lockMetadata(lock.path);
  if (metadata?.token !== lock.token) {
    throw new Error(`lock ${lock.path} disappeared or was replaced; ownership cannot be verified`);
  }
  unlinkSync(lock.path);
}

function withManagedLayoutLock<T>(target: ManagedLayoutTarget, operation: () => T): T {
  const lock = acquireManagedLayoutLock(target);
  let outcome: { value: T } | undefined;
  let operationError: unknown;
  try {
    outcome = { value: operation() };
  } catch (error) {
    operationError = error;
  }
  let releaseError: unknown;
  try {
    releaseManagedLayoutLock(lock);
  } catch (error) {
    releaseError = error;
  }
  if (operationError !== undefined || releaseError !== undefined) {
    const parts: string[] = [];
    if (operationError !== undefined) parts.push(errorText(operationError));
    if (releaseError !== undefined) {
      parts.push(`managed layout lock release failed: ${errorText(releaseError)}; the operation is not reported as successful`);
    }
    throw new Error(parts.join("; "));
  }
  return outcome!.value;
}

function dimensions(width: number, height: number, rightCount: number, enforceVisibleMinimum = false) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 4 || height < 1) {
    refuse(`invalid window geometry ${width}x${height}`);
  }
  // No visible worker: the root owns the whole window, so there is no column.
  if (rightCount === 0) return { rootWidth: width, rightWidth: 0, rightLeft: width, heights: [] as number[] };
  const minimum = enforceVisibleMinimum ? MIN_VISIBLE_PANE_HEIGHT : 1;
  const requiredHeight = rightCount * minimum + rightCount - 1;
  if (height < requiredHeight) {
    const detail = enforceVisibleMinimum
      ? `at least ${MIN_VISIBLE_PANE_HEIGHT} lines per visible pane; need ${requiredHeight} lines including separators`
      : `need ${requiredHeight} lines including separators`;
    refuse(`window height ${height} cannot fit ${rightCount} visible pane(s): ${detail}`);
  }
  const rootWidth = Math.floor((width - 1) / 2);
  const rightWidth = width - rootWidth - 1;
  const rightLeft = rootWidth + 1;
  const heights: number[] = [];
  let remaining = height;
  for (let i = 0; i < rightCount; i++) {
    // psmux 3.4 normalizes this way; later panes absorb rounding remainder.
    const h = i === rightCount - 1 ? remaining : Math.floor(remaining / (rightCount - i)) - 1;
    heights.push(h);
    remaining -= h + (i === rightCount - 1 ? 0 : 1);
  }
  return { rootWidth, rightWidth, rightLeft, heights };
}

/** Build a checksummed tmux layout: full-height left root, vertical right column. */
export function buildManagedLayout(
  width: number,
  height: number,
  rootPaneId: string,
  rightPaneIds: readonly string[],
): string {
  if (!validPaneId(rootPaneId) || rightPaneIds.length === 0 || rightPaneIds.some((id) => !validPaneId(id))) {
    refuse("layout requires a root and at least one valid numeric pane ID");
  }
  if (rightPaneIds.includes(rootPaneId) || new Set(rightPaneIds).size !== rightPaneIds.length) {
    refuse("layout pane IDs must be unique");
  }
  const { rootWidth, rightWidth, rightLeft, heights } = dimensions(width, height, rightPaneIds.length);
  // psmux 3.4 shrinks non-terminal cells by one while applying a layout.
  // Encode one extra row/column so the verified result is the requested half/stack.
  const encodedRightWidth = rightWidth - 1;
  const encodedRightLeft = rightLeft + 1;
  let top = 0;
  const cells = rightPaneIds.map((id, i) => {
    const encodedHeight = i === rightPaneIds.length - 1 ? height - top : heights[i] + 1;
    const cell = `${encodedRightWidth}x${encodedHeight},${encodedRightLeft},${top},${id.slice(1)}`;
    top += encodedHeight + (i === rightPaneIds.length - 1 ? 0 : 1);
    return cell;
  });
  const right = cells.length === 1
    ? cells[0]
    : `${encodedRightWidth}x${height},${encodedRightLeft},0[${cells.join(",")}]`;
  const body = `${width}x${height},0,0{${rootWidth + 1}x${height},0,0,${rootPaneId.slice(1)},${right}}`;
  let checksum = 0;
  for (const char of body) {
    checksum = ((checksum >> 1) + ((checksum & 1) << 15) + char.charCodeAt(0)) & 0xffff;
  }
  return `${checksum.toString(16).padStart(4, "0")},${body}`;
}

function readWindow(run: MuxRunner, window: string): WindowSnapshot {
  const format = [
    "#{window_width}", "#{window_height}", "#{window_layout}",
    "#{pane_id}", "#{pane_index}", "#{pane_left}", "#{pane_top}",
    "#{pane_width}", "#{pane_height}", `#{${OWNER}}`, `#{${ROLE}}`,
    `#{${AGENT}}`, "#{pane_active}",
  ].join("\t");
  const rows = run(["list-panes", "-t", window, "-F", format]).split(/\r?\n/).filter(Boolean);
  const [width, height, layout] = rows[0]?.split("\t") ?? [];
  if (!/^\d+$/.test(width ?? "") || !/^\d+$/.test(height ?? "") || !layout) {
    refuse(`cannot parse window snapshot: ${rows[0] ?? "(empty)"}`);
  }
  const panes = rows.map((row) => {
    const fields = row.split("\t");
    if (fields.length !== 13 || fields[0] !== width || fields[1] !== height || fields[2] !== layout) {
      refuse(`cannot parse pane snapshot: ${row}`);
    }
    const [, , , id, index, left, top, paneWidth, paneHeight, owner, role, agent, active] = fields;
    if (!validPaneId(id) || [index, left, top, paneWidth, paneHeight].some((n) => !/^\d+$/.test(n))) {
      refuse(`invalid pane snapshot: ${row}`);
    }
    return {
      id, index: Number(index), left: Number(left), top: Number(top),
      width: Number(paneWidth), height: Number(paneHeight),
      owner, role, agent, active: active === "1",
    };
  });
  if (panes.length === 0 || new Set(panes.map((pane) => pane.id)).size !== panes.length) {
    refuse("window has no panes or duplicate pane identities");
  }
  if (panes.filter((pane) => pane.active).length !== 1) refuse("window has no unique active pane");
  return { width: Number(width), height: Number(height), layout, panes };
}

function paneTarget(window: string, pane: PaneSnapshot): string {
  return `${window}.${pane.index}`;
}

function setIdentity(run: MuxRunner, window: string, pane: PaneSnapshot, values: { owner?: string; role?: string; agent?: string }): void {
  for (const [option, key] of [[OWNER, "owner"], [ROLE, "role"], [AGENT, "agent"]] as const) {
    const value = values[key];
    if (value) run(["set-option", "-p", "-t", paneTarget(window, pane), option, value]);
    else run(["set-option", "-p", "-u", "-t", paneTarget(window, pane), option]);
  }
}

function sameGeometry(a: PaneSnapshot, b: PaneSnapshot): boolean {
  return a.left === b.left && a.top === b.top && a.width === b.width && a.height === b.height;
}

function verifyGeometry(snapshot: WindowSnapshot, root: PaneSnapshot, right: PaneSnapshot[], enforceVisibleMinimum: boolean): void {
  const { rootWidth, rightWidth, rightLeft } = dimensions(
    snapshot.width, snapshot.height, right.length, enforceVisibleMinimum,
  );
  if (right.length === 0) {
    // The idle layout is the root alone; psmux hands it the freed column, so a
    // half-width root without a visible pane is a refusal, not a layout to fix.
    if (!sameGeometry(root, { ...root, left: 0, top: 0, width: snapshot.width, height: snapshot.height })) {
      refuse(`root is not the full-width pane although no visible pane remains: ${JSON.stringify(root)}`);
    }
    return;
  }
  const expectedRoot = { left: 0, top: 0, width: rootWidth, height: snapshot.height };
  if (!sameGeometry(root, { ...root, ...expectedRoot })) {
    refuse(`root is not the fixed full-height left half: ${JSON.stringify(root)}`);
  }
  let nextTop = 0;
  for (const [i, pane] of right.entries()) {
    if (pane.left !== rightLeft || pane.top !== nextTop || pane.width !== rightWidth || pane.height < 1) {
      refuse(`right column geometry is unsafe: ${JSON.stringify(pane)}`);
    }
    if (enforceVisibleMinimum && pane.height < MIN_VISIBLE_PANE_HEIGHT) {
      refuse(`visible pane ${pane.id} has ${pane.height} lines; ${MIN_VISIBLE_PANE_HEIGHT} are required`);
    }
    nextTop += pane.height + (i === right.length - 1 ? 0 : 1);
  }
  if (nextTop !== snapshot.height) refuse("right column does not cover the full window height");
}

function inspectManagedPanes(target: ManagedLayoutTarget, snapshot: WindowSnapshot): StableSnapshot {
  const root = snapshot.panes.find((pane) => pane.id === target.rootPaneId);
  if (!root) refuse(`managed root ${target.rootPaneId} is missing`);
  if (root.owner !== target.owner || root.role !== "root" || root.agent) {
    refuse(`root ${root.id} has invalid managed identity`);
  }

  const visible: PaneSnapshot[] = [];
  for (const pane of snapshot.panes) {
    if (pane.id === root.id) continue;
    if (pane.owner === target.owner && pane.role === "agent" && VISIBLE_SUBAGENTS.has(pane.agent)) {
      visible.push(pane);
    } else {
      const owner = pane.owner ? ` owned by ${pane.owner}` : "";
      // Idle windows no longer hold a placeholder. A leftover from an earlier
      // layout is migrated only by initialize (fresh /reload), never here.
      const legacy = !pane.owner && pane.role === "placeholder" && !pane.agent
        ? "; it is an earlier managed layout's placeholder, migrated only by a fresh /reload"
        : "";
      refuse(`external or manual pane ${pane.id}${owner} in ${target.window}${legacy}`);
    }
  }
  const right = [...snapshot.panes.filter((pane) => pane.id !== root.id)].sort((a, b) => a.top - b.top);
  return { ...snapshot, root, right, visible };
}

function verifyStable(target: ManagedLayoutTarget, snapshot: WindowSnapshot, beforeRoot?: PaneSnapshot): StableSnapshot {
  const stable = inspectManagedPanes(target, snapshot);
  const { root, right, visible } = stable;
  verifyGeometry(snapshot, root, right, visible.length > 0);
  if (beforeRoot && !sameGeometry(root, beforeRoot)) {
    refuse(`root changed from ${beforeRoot.width}x${beforeRoot.height} to ${root.width}x${root.height} during a stable operation`);
  }
  return stable;
}

function result(snapshot: StableSnapshot): ManagedLayoutResult {
  const place = (pane: PaneSnapshot, role: ManagedPanePlacement["role"]): ManagedPanePlacement => ({
    paneId: pane.id,
    role,
    ...(role === "agent" ? { agent: pane.agent } : {}),
    left: pane.left, top: pane.top, width: pane.width, height: pane.height,
  });
  return {
    layout: snapshot.layout,
    activePaneId: snapshot.panes.find((pane) => pane.active)!.id,
    panes: [place(snapshot.root, "root"), ...snapshot.right.map((pane) => place(pane, "agent"))],
  };
}

function snapshotMatches(a: WindowSnapshot, b: WindowSnapshot): boolean {
  if (a.width !== b.width || a.height !== b.height || a.layout !== b.layout || a.panes.length !== b.panes.length) return false;
  return a.panes.every((pane) => {
    const other = b.panes.find((candidate) => candidate.id === pane.id);
    return !!other && sameGeometry(pane, other) && pane.owner === other.owner && pane.role === other.role &&
      pane.agent === other.agent && pane.active === other.active;
  });
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Restore only panes present in the verified pre-operation snapshot. An exact
 * restoration is reported only after a fresh snapshot proves layout, identity,
 * geometry and focus all match. Concurrent external panes are never selected,
 * killed, resized or relabelled by rollback.
 */
function restore(run: MuxRunner, target: ManagedLayoutTarget, before: WindowSnapshot, created: Set<string>): string {
  const problems: string[] = [];
  try {
    let current = readWindow(run, target.window);
    for (const id of created) {
      const pane = current.panes.find((candidate) => candidate.id === id);
      if (!pane) continue;
      if (before.panes.some((candidate) => candidate.id === id)) {
        problems.push(`refusing to remove pre-existing pane ${id}`);
        continue;
      }
      try {
        run(["kill-pane", "-t", paneTarget(target.window, pane)]);
      } catch (error) {
        problems.push(`could not remove new pane ${id}: ${errorText(error)}`);
      }
    }

    current = readWindow(run, target.window);
    for (const previous of before.panes) {
      const currentPane = current.panes.find((pane) => pane.id === previous.id);
      if (!currentPane) {
        problems.push(`original pane ${previous.id} no longer exists`);
        continue;
      }
      if (currentPane.owner !== previous.owner || currentPane.role !== previous.role || currentPane.agent !== previous.agent) {
        try {
          setIdentity(run, target.window, currentPane, previous);
        } catch (error) {
          problems.push(`could not restore identity of ${previous.id}: ${errorText(error)}`);
        }
      }
    }

    current = readWindow(run, target.window);
    const currentIds = new Set(current.panes.map((pane) => pane.id));
    const sameIds = currentIds.size === before.panes.length && before.panes.every((pane) => currentIds.has(pane.id));
    if (sameIds && current.layout !== before.layout) {
      try {
        run(["select-layout", "-t", target.window, before.layout]);
      } catch (error) {
        problems.push(`could not select previous layout: ${errorText(error)}`);
      }
    } else if (!sameIds) {
      problems.push("previous layout cannot be selected with a different pane set");
    }

    current = readWindow(run, target.window);
    const active = current.panes.find((pane) => pane.active)!;
    const previousActive = before.panes.find((pane) => pane.active)!;
    if (active.id !== previousActive.id && current.panes.some((pane) => pane.id === previousActive.id)) {
      try {
        run(["select-pane", "-t", paneTarget(target.window, previousActive)]);
      } catch (error) {
        problems.push(`could not restore focus to ${previousActive.id}: ${errorText(error)}`);
      }
    }
    const restored = readWindow(run, target.window);
    if (snapshotMatches(before, restored)) return "previous layout, identities and focus restored and verified";
    problems.push("verification does not match the complete previous snapshot");
  } catch (error) {
    problems.push(errorText(error));
  }
  return `rollback incomplete/unverified: ${problems.join("; ")}`;
}

interface Transaction {
  before: WindowSnapshot;
  created: Set<string>;
  mutated: boolean;
}

function change(tx: Transaction, run: MuxRunner, args: readonly string[]): string {
  tx.mutated = true;
  return run(args);
}

function finish(
  target: ManagedLayoutTarget,
  before: WindowSnapshot,
  snapshot: WindowSnapshot,
  preserveRoot = true,
  /** The one expected focus move: a released pane that held the focus. */
  expectedActive?: string,
): StableSnapshot {
  if (snapshot.width !== before.width || snapshot.height !== before.height) {
    refuse("window geometry changed during layout");
  }
  const active = snapshot.panes.find((pane) => pane.active)!.id;
  const previousActive = before.panes.find((pane) => pane.active)!.id;
  const expected = expectedActive ?? previousActive;
  if (active !== expected) refuse(`focus changed from ${expected} to ${active}`);
  const previousRoot = preserveRoot ? before.panes.find((pane) => pane.id === target.rootPaneId) : undefined;
  return verifyStable(target, snapshot, previousRoot);
}

function rollbackError(error: unknown, restoration: string): Error {
  return new Error(`${errorText(error)}; ${restoration}`);
}

/**
 * A pre-idle-full-width layout left an unowned placeholder in the right half.
 * It is removable only when it is positively identified next to this session's
 * verified root; every other unowned pane stays a refusal so no manual or
 * unknown pane can be killed by a migration.
 */
interface LegacyPlaceholder {
  root: PaneSnapshot;
  placeholder: PaneSnapshot;
}

function identifyLegacyPlaceholder(
  target: ManagedLayoutTarget,
  snapshot: WindowSnapshot,
): LegacyPlaceholder | undefined {
  const root = snapshot.panes.find((pane) => pane.id === target.rootPaneId);
  if (!root || root.owner !== target.owner || root.role !== "root" || root.agent) return undefined;
  const others = snapshot.panes.filter((pane) => pane.id !== root.id);
  if (others.length === 0) return undefined; // Idle full-width layout: nothing to migrate.
  if (others.every((pane) => pane.owner === target.owner && pane.role === "agent" && VISIBLE_SUBAGENTS.has(pane.agent))) {
    return undefined; // Current layout with visible workers: plain reload.
  }
  if (others.length !== 1) {
    refuse(`suspect legacy layout in ${target.window}: ${others.length} pane(s) next to the root are not all managed agents; no pane was touched`);
  }
  const placeholder = others[0];
  if (placeholder.owner || placeholder.role !== "placeholder" || placeholder.agent) {
    refuse(`suspect legacy layout in ${target.window}: pane ${placeholder.id} is not an identifiable old placeholder; no pane was touched`);
  }
  const { rootWidth, rightWidth, rightLeft } = dimensions(snapshot.width, snapshot.height, 1, true);
  const rootHalf = root.left === 0 && root.top === 0 && root.width === rootWidth &&
    root.height === snapshot.height && root.active;
  const rightHalf = placeholder.left === rightLeft && placeholder.top === 0 &&
    placeholder.width === rightWidth && placeholder.height === snapshot.height && !placeholder.active;
  if (!rootHalf || !rightHalf) {
    refuse(`suspect legacy layout in ${target.window}: old placeholder ${placeholder.id} is not the verified right half of the managed root; no pane was touched`);
  }
  return { root, placeholder };
}

/**
 * Drop one positively identified old placeholder. Emptying the right half lets
 * the root absorb the whole window; no layout listing fewer panes than the
 * window holds is ever selected (psmux would close the unlisted panes).
 */
function migrateLegacyPlaceholder(
  target: ManagedLayoutTarget,
  before: WindowSnapshot,
  legacy: LegacyPlaceholder,
  run: MuxRunner,
): ManagedLayoutResult {
  const tx: Transaction = { before, created: new Set(), mutated: false };
  try {
    change(tx, run, ["kill-pane", "-t", paneTarget(target.window, legacy.placeholder)]);
    const current = readWindow(run, target.window);
    if (current.panes.length !== 1 || current.panes[0].id !== target.rootPaneId) {
      refuse("old placeholder removal did not leave exactly the managed root");
    }
    return result(finish(target, before, current, false));
  } catch (error) {
    if (!tx.mutated) throw error;
    throw rollbackError(error, restore(run, target, before, tx.created));
  }
}

/** Initialize only an explicitly opted-in window, holding the local lock throughout. */
export function initializeManagedLayout(target: ManagedLayoutTarget, run: MuxRunner = runPsmux): ManagedLayoutResult {
  return withManagedLayoutLock(target, () => initializeManagedLayoutUnlocked(target, run));
}

function initializeManagedLayoutUnlocked(target: ManagedLayoutTarget, run: MuxRunner): ManagedLayoutResult {
  validateTarget(target);
  const before = readWindow(run, target.window);
  if (before.panes.length === 1 && before.panes[0].id === target.rootPaneId) {
    const root = before.panes[0];
    const taggedRoot = root.role === "root" && !root.agent;
    if (taggedRoot && root.owner === target.owner) return result(verifyStable(target, before));
    // A new Pi session in the same terminal can adopt only a verified solo root.
    const previousPiRoot = taggedRoot && /^pi-[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(root.owner);
    if (previousPiRoot) {
      verifyStable({ ...target, owner: root.owner }, before);
    } else if (root.owner || root.role || root.agent) {
      refuse(`root ${root.id} has invalid managed identity for ${target.owner}`);
    }

    const tx: Transaction = { before, created: new Set(), mutated: false };
    try {
      change(tx, run, ["set-option", "-p", "-t", paneTarget(target.window, root), OWNER, target.owner]);
      if (!previousPiRoot) change(tx, run, ["set-option", "-p", "-t", paneTarget(target.window, root), ROLE, "root"]);
      const current = readWindow(run, target.window);
      return result(finish(target, before, current, false));
    } catch (error) {
      if (!tx.mutated) throw error;
      throw rollbackError(error, restore(run, target, before, tx.created));
    }
  }
  // /reload of an older layout migrates its placeholder only when it is exactly
  // identified; any other unowned pane keeps the window untouched.
  const legacy = identifyLegacyPlaceholder(target, before);
  if (legacy) return migrateLegacyPlaceholder(target, before, legacy, run);
  return result(verifyStable(target, before));
}

/** Allocate under the same lock used by root and nested-child managers. */
export function allocateManagedPane(
  target: ManagedLayoutTarget,
  agent: string,
  run: MuxRunner = runPsmux,
): ManagedAllocationResult {
  return withManagedLayoutLock(target, () => allocateManagedPaneUnlocked(target, agent, run));
}

function allocateManagedPaneUnlocked(
  target: ManagedLayoutTarget,
  agent: string,
  run: MuxRunner,
): ManagedAllocationResult {
  validateTarget(target);
  if (!VISIBLE_SUBAGENTS.has(agent)) {
    refuse(`agent ${JSON.stringify(agent)} is not visible; support agents must remain pane-free in this layout`);
  }
  const before = readWindow(run, target.window);
  const stable = verifyStable(target, before);
  dimensions(before.width, before.height, stable.visible.length + 1, true);
  const tx: Transaction = { before, created: new Set(), mutated: false };

  try {
    // The first visible worker splits the idle full-width root in half; later
    // workers only stack inside the existing right column.
    const idle = stable.visible.length === 0;
    const parent = idle ? stable.root : stable.right[stable.right.length - 1];
    const paneId = change(tx, run, [
      "split-window", "-d", idle ? "-h" : "-v", "-t", paneTarget(target.window, parent), "-P", "-F", "#{pane_id}",
    ]);
    if (!validPaneId(paneId) || before.panes.some((pane) => pane.id === paneId)) refuse(`invalid new pane ID ${paneId}`);
    tx.created.add(paneId);
    let current = readWindow(run, target.window);
    const allocated = current.panes.find((pane) => pane.id === paneId);
    if (!allocated || current.panes.length !== before.panes.length + 1) refuse("visible split did not produce exactly one new pane");
    if (allocated.owner || allocated.role || allocated.agent) refuse(`new pane ${paneId} is not unowned`);
    change(tx, run, ["set-option", "-p", "-t", paneTarget(target.window, allocated), OWNER, target.owner]);
    change(tx, run, ["set-option", "-p", "-t", paneTarget(target.window, allocated), ROLE, "agent"]);
    change(tx, run, ["set-option", "-p", "-t", paneTarget(target.window, allocated), AGENT, agent]);
    current = readWindow(run, target.window);
    const right = current.panes.filter((pane) => pane.id !== target.rootPaneId).sort((a, b) => a.top - b.top);
    const layout = buildManagedLayout(current.width, current.height, target.rootPaneId, right.map((pane) => pane.id));
    change(tx, run, ["select-layout", "-t", target.window, layout]);
    current = readWindow(run, target.window);
    // The first visible worker legitimately shrinks the idle full-width root to
    // the fixed left half; later allocations must never move it.
    const verified = finish(target, before, current, stable.visible.length > 0);
    if (!verified.visible.some((pane) => pane.id === allocated.id && pane.agent === agent)) {
      refuse(`allocated pane ${allocated.id} lost its ${agent} identity`);
    }
    return { ...result(verified), paneId: allocated.id };
  } catch (error) {
    if (!tx.mutated) throw error;
    throw rollbackError(error, restore(run, target, before, tx.created));
  }
}

/**
 * A child can close its own pane, and a user can close one manually. Reconcile
 * only the remaining, positively identified managed panes; foreign panes and a
 * changed/missing root remain hard refusals. An idle window is already the
 * valid full-width root, so it is verified rather than repaired and never
 * regains a placeholder.
 */
function releaseMissingManagedPaneUnlocked(
  target: ManagedLayoutTarget,
  before: WindowSnapshot,
  run: MuxRunner,
): ManagedLayoutResult {
  try {
    return result(verifyStable(target, before));
  } catch {
    // The identity-only pass below distinguishes recoverable managed geometry
    // from an external pane or owner conflict without hiding either refusal.
  }
  const identified = inspectManagedPanes(target, before);
  const visible = identified.visible;
  if (visible.length === 0) {
    // verifyStable already rejected this window; the root is not full width and
    // inventing a pane or a layout to repair it would guess at the user's intent.
    refuse(`managed root ${identified.root.id} is not the full-width pane although no visible pane remains`);
  }
  const { rootWidth } = dimensions(before.width, before.height, visible.length, true);
  if (
    identified.root.left !== 0 || identified.root.top !== 0 ||
    identified.root.width !== rootWidth || identified.root.height !== before.height
  ) {
    refuse(`managed root ${identified.root.id} changed geometry after a pane disappeared`);
  }

  const tx: Transaction = { before, created: new Set(), mutated: false };
  try {
    const layout = buildManagedLayout(
      before.width, before.height, target.rootPaneId, identified.right.map((pane) => pane.id),
    );
    change(tx, run, ["select-layout", "-t", target.window, layout]);
    const current = readWindow(run, target.window);
    return result(finish(target, before, current));
  } catch (error) {
    if (!tx.mutated) throw error;
    throw rollbackError(error, restore(run, target, before, tx.created));
  }
}

/** Release under the lock, including any attempted layout rollback. */
export function releaseManagedPane(
  target: ManagedLayoutTarget,
  paneId: string,
  run: MuxRunner = runPsmux,
): ManagedLayoutResult {
  return withManagedLayoutLock(target, () => releaseManagedPaneUnlocked(target, paneId, run));
}

function releaseManagedPaneUnlocked(
  target: ManagedLayoutTarget,
  paneId: string,
  run: MuxRunner,
): ManagedLayoutResult {
  validateTarget(target);
  if (!validPaneId(paneId)) refuse("invalid visible pane ID");
  const before = readWindow(run, target.window);
  if (!before.panes.some((pane) => pane.id === paneId)) {
    return releaseMissingManagedPaneUnlocked(target, before, run);
  }
  const stable = verifyStable(target, before);
  const released = stable.visible.find((pane) => pane.id === paneId);
  if (!released) refuse(`pane ${paneId} is not a visible pane owned by ${target.owner}`);
  const tx: Transaction = { before, created: new Set(), mutated: false };

  try {
    // A worker pane can hold the focus (the user watched it, or psmux activated
    // it). Hand focus back to the managed root first, then close: refusing here
    // used to leave finished panes open forever.
    if (released.active) change(tx, run, ["select-pane", "-t", paneTarget(target.window, stable.root)]);
    change(tx, run, ["kill-pane", "-t", paneTarget(target.window, released)]);
    let current = readWindow(run, target.window);
    const right = current.panes.filter((pane) => pane.id !== target.rootPaneId).sort((a, b) => a.top - b.top);
    // Closing the last visible pane lets the root absorb the whole window; no
    // layout is selected for a single-pane window, as psmux would close the
    // panes it does not list.
    if (right.length > 0) {
      const layout = buildManagedLayout(current.width, current.height, target.rootPaneId, right.map((pane) => pane.id));
      change(tx, run, ["select-layout", "-t", target.window, layout]);
      current = readWindow(run, target.window);
    }
    // The root grows back to full width only when the last visible pane goes.
    return result(finish(target, before, current, right.length > 0, released.active ? target.rootPaneId : undefined));
  } catch (error) {
    if (!tx.mutated) throw error;
    throw rollbackError(error, restore(run, target, before, tx.created));
  }
}
