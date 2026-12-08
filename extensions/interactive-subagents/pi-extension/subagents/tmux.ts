/**
 * tmux surface layer — the only terminal multiplexer this extension supports.
 *
 * Everything the extension does to a pane goes through the small API in this
 * file: create/split a pane, type a command into it, read its screen, close
 * it, and poll for exit. Keeping the tmux calls isolated here means index.ts
 * stays testable without a multiplexer running.
 *
 * Panes are identified by tmux pane ids (e.g. `%12`). Splits always target
 * the parent pi's pane (`$TMUX_PANE`) so they follow the agent rather than
 * the user's focus. Worker scouts/researchers split above their worker;
 * other children split to the right.
 */
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  allocateManagedPane,
  initializeManagedLayout,
  releaseManagedPane,
  type ManagedAllocationResult,
  type ManagedLayoutResult,
  type ManagedLayoutTarget,
  type MuxRunner,
} from "./managed-layout.ts";

const execFileAsync = promisify(execFile);

// ── Availability ──

const commandAvailability = new Map<string, boolean>();

function hasCommand(command: string): boolean {
  if (commandAvailability.has(command)) {
    return commandAvailability.get(command)!;
  }

  let available = false;
  try {
    execFileSync("sh", ["-c", `command -v ${command}`], { stdio: "ignore" });
    available = true;
  } catch {
    available = false;
  }

  commandAvailability.set(command, available);
  return available;
}

/**
 * True when running inside tmux with the tmux binary on PATH.
 * `TMUX` is set by tmux in every process it spawns (shell or pane).
 */
export function isTmuxAvailable(): boolean {
  return !!process.env.TMUX && hasCommand("tmux");
}

export function isMuxAvailable(): boolean {
  return isTmuxAvailable();
}

let psmuxVerified = false;

/** Managed layouts are supported only by the native Windows psmux server/alias. */
export function isPsmuxAvailable(): boolean {
  if (process.platform !== "win32" || !isTmuxAvailable() || !hasCommand("psmux")) return false;
  if (psmuxVerified) return true;
  try {
    psmuxVerified = execFileSync("psmux", ["-V"], { encoding: "utf8" }).includes("psmux");
    return psmuxVerified;
  } catch {
    return false;
  }
}

export function muxSetupHint(): string {
  return "Start pi inside tmux (`tmux new -A -s pi 'pi'`).";
}

function requireTmux(): void {
  if (!isTmuxAvailable()) {
    throw new Error(`tmux is required for subagents. ${muxSetupHint()}`);
  }
}

const runPsmux: MuxRunner = (args) =>
  execFileSync("psmux", [...args], { encoding: "utf8" }).trim();

function managedRunner(run?: MuxRunner): MuxRunner {
  if (run) return run;
  if (!isPsmuxAvailable()) {
    throw new Error("The managed layout requires psmux and its tmux alias on Windows; no legacy pane was opened.");
  }
  return runPsmux;
}

/**
 * Resolve the explicit `session:window-index` target of the given pane. The
 * managed layout never guesses: an unresolved window is an error, not a reason
 * to fall back to a legacy split.
 */
export function resolveManagedWindow(
  paneId = process.env.TMUX_PANE,
  run?: MuxRunner,
): string {
  if (!paneId) {
    throw new Error("The managed layout requires an explicit pane target; TMUX_PANE is not set and no legacy pane was opened.");
  }
  const window = managedRunner(run)([
    "display-message", "-p", "-t", paneId, "#{session_name}:#{window_index}",
  ]);
  if (!/^[^:.\s]+:\d+$/.test(window)) {
    throw new Error(`Unexpected psmux window target ${JSON.stringify(window)}; no legacy pane was opened.`);
  }
  return window;
}

// ── Shell helpers ──

export function shellEscape(s: string): string {
  return "'" + s.replace(/'/g, "'\\''") + "'";
}

// ── Pane layout ──

/**
 * Explicit opt-in managed-psmux API, never called by the legacy surface path.
 * An atomic local file lock per window/root serializes independent Pi processes
 * through verification and rollback. No shell-startup delay belongs in this
 * layer. The lock is host-local; stale recovery and its limits are documented
 * in managed-layout.ts and its error messages.
 */
export function initializeManagedSurfaceLayout(
  target: ManagedLayoutTarget,
  run?: MuxRunner,
): ManagedLayoutResult {
  return initializeManagedLayout(target, managedRunner(run));
}

export function createManagedSurface(
  target: ManagedLayoutTarget,
  agent: string,
  run?: MuxRunner,
): ManagedAllocationResult {
  return allocateManagedPane(target, agent, managedRunner(run));
}

export function closeManagedSurface(
  target: ManagedLayoutTarget,
  surface: string,
  run?: MuxRunner,
): ManagedLayoutResult {
  return releaseManagedPane(target, surface, managedRunner(run));
}

export interface ManagedSurfaceContext {
  target: ManagedLayoutTarget;
  /** Test/embedding hook; production uses the explicitly detected psmux binary. */
  run?: MuxRunner;
}

/** Single routing point: an opted-in context can never fall through to legacy. */
export function createSubagentSurface(
  name: string,
  agent: string | undefined,
  managed?: ManagedSurfaceContext,
): string {
  return managed
    ? createManagedSurface(managed.target, agent ?? "", managed.run).paneId
    : createSurface(name, agent);
}

/** Close through the same backend/target that created the pane. */
export function closeSubagentSurface(surface: string, managed?: ManagedSurfaceContext): void {
  if (managed) closeManagedSurface(managed.target, surface, managed.run);
  else closeSurface(surface);
}

/** Preserve each worker's column: never select a window-wide tmux layout. */
export function directionForSubagent(parentAgent?: string, childAgent?: string): "right" | "up" {
  return parentAgent === "worker" && (childAgent === "scout" || childAgent === "researcher")
    ? "up"
    : "right";
}

/** Build a detached, explicitly targeted split without changing keyboard focus. */
export function splitWindowArgs(
  direction: "left" | "right" | "up" | "down",
  fromSurface?: string,
): string[] {
  const args = ["split-window", "-d"];
  args.push(direction === "left" || direction === "right" ? "-h" : "-v");
  if (direction === "left" || direction === "up") args.push("-b");
  if (fromSurface) args.push("-t", fromSurface);
  args.push("-P", "-F", "#{pane_id}");
  return args;
}

// ── Surface primitives ──

/**
 * Create a new pane off the parent pi's pane. Worker scouts/researchers
 * split above their worker; all other agents split to the right. Neither
 * spawning nor closing a pane reflows the entire tmux window.
 * See https://github.com/HazAT/pi-interactive-subagents/issues/12
 *
 * Returns the new pane id (e.g. `%12`).
 */
export function createSurface(name: string, agent?: string): string {
  return createSurfaceSplit(
    name,
    directionForSubagent(process.env.PI_SUBAGENT_AGENT, agent),
    process.env.TMUX_PANE,
  );
}

/**
 * Create a new split in the given direction from an optional source pane.
 * Returns the new pane id (e.g. `%12`).
 */
export function createSurfaceSplit(
  name: string,
  direction: "left" | "right" | "up" | "down",
  fromSurface?: string,
): string {
  void name;
  requireTmux();

  const pane = execFileSync("tmux", splitWindowArgs(direction, fromSurface), {
    encoding: "utf8",
  }).trim();
  if (!pane.startsWith("%")) {
    throw new Error(`Unexpected tmux split-window output: ${pane}`);
  }

  // psmux accepts -b but (unlike tmux) still puts a vertical split below its
  // target. Check the actual geometry and swap only when it ignored -b. Use
  // window-qualified pane indices: psmux may not resolve a new pane's %id in
  // swap-pane even though it printed that id from split-window.
  if (direction === "up" && fromSurface) {
    const window = execFileSync("tmux", ["display-message", "-p", "-t", fromSurface, "#{session_name}:#{window_index}"], { encoding: "utf8" }).trim();
    const rows = execFileSync("tmux", ["list-panes", "-t", window, "-F", "#{pane_id} #{pane_index} #{pane_top}"], { encoding: "utf8" })
      .trim().split("\n").map((row) => row.trim().split(" "));
    const parent = rows.find((row) => row[0] === fromSurface);
    const child = rows.find((row) => row[0] === pane);
    if (!parent || !child) throw new Error(`Cannot locate split panes ${fromSurface} and ${pane} for layout correction.`);
    if (Number(child[2]) > Number(parent[2])) {
      execFileSync("tmux", ["swap-pane", "-d", "-s", `${window}.${child[1]}`, "-t", `${window}.${parent[1]}`], { encoding: "utf8" });
    }
  }

  return pane;
}

/**
 * Send a command string to a pane and execute it.
 * Typed literally (`-l`) so special characters are not interpreted as keys,
 * then submitted with Enter.
 */
export function sendCommand(surface: string, command: string): void {
  requireTmux();
  execFileSync("tmux", ["send-keys", "-t", surface, "-l", command], { encoding: "utf8" });
  execFileSync("tmux", ["send-keys", "-t", surface, "Enter"], { encoding: "utf8" });
}

/**
 * Send a long command to a pane by writing it to a script file first.
 * This avoids terminal line-wrapping issues that break commands exceeding the
 * pane's column width when sent character-by-character via sendCommand.
 *
 * By default the script is written to a temp directory, but callers can pass a
 * stable path (for example under session artifacts) so the exact invocation is
 * preserved for debugging.
 *
 * Returns the script path.
 */
export function sendLongCommand(
  surface: string,
  command: string,
  options?: { scriptPath?: string; scriptPreamble?: string },
): string {
  const scriptPath =
    options?.scriptPath ??
    join(
      tmpdir(),
      "pi-subagent-scripts",
      `cmd-${Date.now()}-${Math.random().toString(16).slice(2, 8)}.sh`,
    );
  mkdirSync(dirname(scriptPath), { recursive: true });

  const scriptParts = ["#!/bin/bash"];
  if (options?.scriptPreamble) {
    scriptParts.push(options.scriptPreamble.trimEnd());
  }
  scriptParts.push(command);

  writeFileSync(scriptPath, scriptParts.join("\n") + "\n", {
    mode: 0o755,
  });
  sendCommand(surface, `bash ${shellEscape(scriptPath)}`);
  return scriptPath;
}

/**
 * Read the screen contents of a pane (sync).
 */
export function readScreen(surface: string, lines = 50): string {
  requireTmux();
  return execFileSync(
    "tmux",
    ["capture-pane", "-p", "-t", surface, "-S", `-${Math.max(1, lines)}`],
    {
      encoding: "utf8",
    },
  );
}

/**
 * Read the screen contents of a pane (async).
 */
export async function readScreenAsync(surface: string, lines = 50, signal?: AbortSignal): Promise<string> {
  requireTmux();
  const { stdout } = await execFileAsync(
    "tmux",
    ["capture-pane", "-p", "-t", surface, "-S", `-${Math.max(1, lines)}`],
    { encoding: "utf8", signal },
  );
  return stdout;
}

/**
 * Close a pane.
 */
export function closeSurface(surface: string): void {
  requireTmux();
  execFileSync("tmux", ["kill-pane", "-t", surface], { encoding: "utf8" });
}

// ── Exit polling ──

export interface PollResult {
  /** How the subagent exited */
  reason: "done" | "sentinel" | "error";
  /** Shell exit code (from sentinel). 0 for file-based exits. */
  exitCode: number;
  /** Error message if reason is "error" (auto-retry exhausted, provider overload, etc.) */
  errorMessage?: string;
}

/**
 * Interpret an `.exit` sidecar payload (written by the error path in
 * subagent-done.ts). Centralized so both the fast and slow paths in
 * pollForExit decode the payload the same way. Clean completions write no
 * sidecar and are detected via the terminal sentinel instead.
 *
 * Note: ask_question does NOT write a `.exit` sidecar — it keeps the session
 * open and signals the parent via a separate `.ask` file (see deliverPendingQuestion).
 */
function interpretExitSidecar(data: any): PollResult {
  if (data?.type === "error") {
    const errorMessage =
      typeof data.errorMessage === "string" && data.errorMessage.trim() !== ""
        ? data.errorMessage
        : "Subagent exited with stopReason=error (no errorMessage in sidecar).";
    return { reason: "error", exitCode: 1, errorMessage };
  }
  return { reason: "done", exitCode: 0 };
}

export const __pollForExitTest__ = { interpretExitSidecar };

/**
 * Poll until the subagent exits. Checks for a `.exit` sidecar file first
 * (written by the error path), falling back to the terminal sentinel for
 * clean-completion and crash detection.
 */
export async function pollForExit(
  surface: string,
  signal: AbortSignal,
  options: {
    interval: number;
    sessionFile?: string;
    sentinelFile?: string;
    /** Managed runs audit direct/manual pane disappearance instead of polling forever. */
    missingSurface?: "error";
    onTick?: (elapsed: number) => void;
  },
): Promise<PollResult> {
  const start = Date.now();

  for (;;) {
    if (signal.aborted) {
      throw new Error("Aborted while waiting for subagent to finish");
    }

    // Fast path: check for .exit sidecar file (written by the error path)
    if (options.sessionFile) {
      try {
        const exitFile = `${options.sessionFile}.exit`;
        if (existsSync(exitFile)) {
          const data = JSON.parse(readFileSync(exitFile, "utf-8"));
          rmSync(exitFile, { force: true });
          return interpretExitSidecar(data);
        }
      } catch {}
    }

    // Check Claude sentinel file (written by plugin Stop hook)
    if (options.sentinelFile) {
      try {
        if (existsSync(options.sentinelFile)) {
          return { reason: "sentinel", exitCode: 0 };
        }
      } catch {}
    }

    // Slow path: read terminal screen for sentinel (crash detection)
    try {
      const screen = await readScreenAsync(surface, 5, signal);
      const match = screen.match(/__SUBAGENT_DONE_(\d+)__/);
      if (match) {
        return { reason: "sentinel", exitCode: parseInt(match[1], 10) };
      }
    } catch {
      // Surface may have been destroyed — check if .exit file appeared in the meantime
      if (options.sessionFile) {
        try {
          const exitFile = `${options.sessionFile}.exit`;
          if (existsSync(exitFile)) {
            const data = JSON.parse(readFileSync(exitFile, "utf-8"));
            rmSync(exitFile, { force: true });
            return interpretExitSidecar(data);
          }
        } catch {}
      }
      if (options.missingSurface === "error") {
        return {
          reason: "error",
          exitCode: 1,
          errorMessage: `Subagent pane ${surface} disappeared before its completion sentinel; it may have closed itself or been closed manually.`,
        };
      }
    }

    const elapsed = Math.floor((Date.now() - start) / 1000);
    options.onTick?.(elapsed);

    await new Promise<void>((resolve, reject) => {
      if (signal.aborted) return reject(new Error("Aborted"));
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      }, options.interval);
      function onAbort() {
        clearTimeout(timer);
        reject(new Error("Aborted"));
      }
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }
}
