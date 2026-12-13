import { strict as assert } from "node:assert";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import {
  allocateManagedPane,
  buildManagedLayout,
  initializeManagedLayout,
  loadManagedLayoutConfig,
  MANAGED_LAYOUT_ENV,
  managedLayoutEnvironment,
  managedLayoutLockPath,
  managedTargetFromEnvironment,
  MIN_VISIBLE_PANE_HEIGHT,
  parseManagedLayoutConfig,
  releaseManagedPane,
  VISIBLE_SUBAGENTS,
  type ManagedLayoutTarget,
  type MuxRunner,
} from "./managed-layout.ts";

const ROOT = "%1";

function geometry(panes: ReturnType<typeof initializeManagedLayout>["panes"]) {
  return panes.map(({ paneId, role, agent, left, top, width, height }) => ({
    paneId, role, agent, left, top, width, height,
  }));
}

test("builds the psmux-normalized half/stack layout with a valid tmux checksum", () => {
  assert.equal(
    buildManagedLayout(120, 40, ROOT, ["%2", "%3", "%4"]),
    "92c2,120x40,0,0{60x40,0,0,1,59x40,61,0[59x13,61,0,2,59x13,61,14,3,59x12,61,28,4]}",
  );
  assert.equal(
    buildManagedLayout(120, 40, ROOT, ["%2"]),
    "7922,120x40,0,0{60x40,0,0,1,59x40,61,0,2}",
  );
  assert.throws(() => buildManagedLayout(120, 4, ROOT, ["%2", "%3", "%4"]), /cannot fit 3 visible pane/);
  assert.throws(() => buildManagedLayout(120, 40, ROOT, [ROOT]), /must be unique/);
  // An empty right column has no layout to select: the idle root is verified,
  // never re-laid out (psmux would close panes a layout does not list).
  assert.throws(() => buildManagedLayout(120, 40, ROOT, []), /at least one valid numeric pane ID/);
});

test("layout config is off by default and rejects unknown keys or non-boolean switches", () => {
  assert.equal(parseManagedLayoutConfig({}).managed, false);
  assert.equal(parseManagedLayoutConfig({ status: { enabled: true } }).managed, false);
  assert.equal(parseManagedLayoutConfig({ layout: { managed: true } }).managed, true);
  assert.equal(
    loadManagedLayoutConfig(
      fileURLToPath(new URL("../../../config.json.example", import.meta.url)),
    ).managed,
    false,
  );
  assert.throws(() => parseManagedLayoutConfig({ layout: { enabled: true } }), /layout has unsupported key/);
  assert.throws(() => parseManagedLayoutConfig({ layout: { managed: "yes" } }), /layout\.managed must be a boolean/);
  assert.throws(() => parseManagedLayoutConfig({ layout: [] }), /layout must be an object/);
});

test("the root target survives the environment round trip and partial propagation refuses", () => {
  const target = { window: "pi-managed:1", owner: "pi-session-abc", rootPaneId: "%7" };
  const env = managedLayoutEnvironment(target);
  assert.deepEqual(managedTargetFromEnvironment(env), target);
  assert.equal(managedTargetFromEnvironment({}), undefined);
  assert.throws(
    () => managedTargetFromEnvironment({ ...env, [MANAGED_LAYOUT_ENV.root]: "" }),
    /partial managed layout environment \(PI_SUBAGENT_MANAGED_ROOT missing\).*no legacy pane/,
  );
  assert.throws(
    () => managedTargetFromEnvironment({ ...env, [MANAGED_LAYOUT_ENV.window]: "not-a-window" }),
    /window must be an explicit session:window-index target/,
  );
});

test("an ambiguous stale lock refuses before any mux call and reports manual recovery", () => {
  const target = {
    window: `stale-layout-${process.pid}-${Math.random().toString(16).slice(2)}:0`,
    owner: "root-session",
    rootPaneId: ROOT,
  };
  const path = managedLayoutLockPath(target);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "not-json", "utf8");
  const old = new Date(Date.now() - 120_000);
  utimesSync(path, old, old);
  const neverRun: MuxRunner = () => { throw new Error("mux must not execute"); };
  try {
    assert.throws(
      () => allocateManagedPane(target, "coder", neverRun),
      /ambiguous stale lock.*no pane was touched.*Recovery: confirm no manager.*remove exactly/,
    );
  } finally {
    rmSync(path, { force: true });
  }
});

test("admits coder and tester, but not standard-coder or RPC-only support roles", () => {
  assert.deepEqual([...VISIBLE_SUBAGENTS], ["fast-coder", "coder", "complex-coder", "complex-coder-regional", "worker", "debugger", "tester"]);
  const neverRun: MuxRunner = () => { throw new Error("must not execute"); };
  const target = { window: "layout-unit:0", owner: "root-session", rootPaneId: ROOT };
  for (const agent of ["standard-coder", "scout", "researcher", "researcher-regional"]) {
    assert.throws(
      () => allocateManagedPane(target, agent, neverRun),
      /is not eligible for a pane/,
    );
  }
});

const psmuxAvailable = (() => {
  try {
    return spawnSync("psmux", ["-V"], { stdio: "ignore" }).status === 0;
  } catch {
    return false;
  }
})();

function detachedSession(height = 40) {
  const unique = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const session = `pi-managed-layout-${unique}`;
  const socket = `pi-managed-layout-${unique}`;
  const mux: MuxRunner = (args) => execFileSync("psmux", ["-L", socket, ...args], { encoding: "utf8" }).trim();
  mux(["new-session", "-d", "-s", session, "-x", "120", "-y", String(height)]);
  const rootPaneId = mux(["list-panes", "-t", session, "-F", "#{pane_id}"]);
  const window = mux(["display-message", "-p", "-t", rootPaneId, "#{session_name}:#{window_index}"]);
  const target: ManagedLayoutTarget = { window, owner: `owner-${unique}`, rootPaneId };
  const cleanup = () => {
    spawnSync("psmux", ["-L", socket, "kill-session", "-t", session], { stdio: "ignore" });
  };
  return { session, socket, mux, rootPaneId, window, target, cleanup };
}

function paneTarget(mux: MuxRunner, paneId: string): string {
  return mux(["display-message", "-p", "-t", paneId, "#{session_name}:#{window_index}.#{pane_index}"]);
}

function rawSnapshot(mux: MuxRunner, target: ManagedLayoutTarget): string {
  const window = mux(["display-message", "-p", "-t", target.window, "#{window_layout}"]);
  const panes = mux(["list-panes", "-t", target.window, "-F", "#{pane_id}\t#{pane_left}\t#{pane_top}\t#{pane_width}\t#{pane_height}\t#{@pi-subagent-owner}\t#{@pi-subagent-layout-role}\t#{@pi-subagent-agent}\t#{pane_active}"]);
  return `${window}\n${panes}`;
}

test("psmux opens a dedicated tester pane, then closes it even if it holds focus", { skip: !psmuxAvailable }, () => {
  const { mux, target, cleanup } = detachedSession();
  try {
    initializeManagedLayout(target, mux);
    const tester = allocateManagedPane(target, "tester", mux);
    assert.deepEqual(tester.panes.map((pane) => pane.agent), [undefined, "tester"]);
    assert.equal(tester.activePaneId, target.rootPaneId, "the tester does not steal focus");
    // Focus the tester as a user inspecting its output would.
    mux(["select-pane", "-t", paneTarget(mux, tester.paneId)]);
    const released = releaseManagedPane(target, tester.paneId, mux);
    assert.deepEqual(released.panes.map((pane) => pane.role), ["root"]);
    assert.equal(released.activePaneId, target.rootPaneId);
    assert.equal(released.panes[0].width, 120, "the idle root takes the whole width back");
    assert.equal(mux(["list-panes", "-t", target.window, "-F", "#{pane_id}"]).split("\n").length, 1);
  } finally {
    cleanup();
  }
});

test("psmux real lifecycle: idle full root, first worker 50/50, nested stack, foreign refusal, last release restores full width", { skip: !psmuxAvailable }, () => {
  const env = detachedSession();
  const { mux, target, window } = env;
  try {
    const empty = initializeManagedLayout(target, mux);
    assert.equal(empty.activePaneId, target.rootPaneId);
    assert.deepEqual(empty.panes.map((pane) => pane.role), ["root"]);
    assert.deepEqual(geometry(empty.panes).map(({ left, top, width, height }) => ({ left, top, width, height })), [
      { left: 0, top: 0, width: 120, height: 40 },
    ]);
    assert.equal(mux(["display-message", "-p", "-t", paneTarget(mux, target.rootPaneId), "#{@pi-subagent-owner}"]), target.owner);
    assert.equal(mux(["list-panes", "-t", window, "-F", "#{pane_id}"]).split("\n").length, 1, "no placeholder occupies the idle window");

    const fast = allocateManagedPane(target, "fast-coder", mux);
    assert.equal(fast.activePaneId, target.rootPaneId);
    assert.notEqual(fast.paneId, target.rootPaneId, "the first visible worker gets a real split");
    assert.deepEqual(geometry(fast.panes).map(({ role, agent, left, top, width, height }) => ({ role, agent, left, top, width, height })), [
      { role: "root", agent: undefined, left: 0, top: 0, width: 59, height: 40 },
      { role: "agent", agent: "fast-coder", left: 60, top: 0, width: 60, height: 40 },
    ]);
    const rootGeometry = geometry(fast.panes)[0];
    const coder = allocateManagedPane(target, "coder", mux);
    // Same explicit root owner is what permits a nested child; no parent/focus inference is used.
    const debuggerChild = allocateManagedPane(target, "debugger", mux);
    for (const current of [coder, debuggerChild]) {
      assert.equal(current.activePaneId, target.rootPaneId);
      assert.deepEqual(geometry(current.panes)[0], rootGeometry, "stable allocation never shrinks the root");
    }
    assert.equal(debuggerChild.panes.length, 4);
    assert.deepEqual(debuggerChild.panes.slice(1).map((pane) => pane.agent), ["fast-coder", "coder", "debugger"]);
    for (const pane of debuggerChild.panes.slice(1)) {
      assert.ok(pane.height >= MIN_VISIBLE_PANE_HEIGHT, `${pane.paneId} has only ${pane.height} lines`);
      assert.equal(mux(["display-message", "-p", "-t", paneTarget(mux, pane.paneId), "#{@pi-subagent-owner}"]), target.owner);
    }

    mux(["select-pane", "-t", paneTarget(mux, debuggerChild.paneId)]);
    const released = releaseManagedPane(target, coder.paneId, mux);
    assert.equal(released.activePaneId, debuggerChild.paneId, "non-root focus survives release");
    assert.deepEqual(released.panes.slice(1).map((pane) => pane.agent), ["fast-coder", "debugger"]);
    assert.ok(!released.panes.some((pane) => pane.paneId === coder.paneId));
    const replacement = allocateManagedPane(target, "complex-coder-regional", mux);
    assert.equal(replacement.activePaneId, debuggerChild.paneId, "non-root focus survives allocation");
    assert.equal(replacement.panes.length, 4);
    assert.deepEqual(replacement.panes.slice(1).map((pane) => pane.agent), ["fast-coder", "debugger", "complex-coder-regional"]);
    assert.deepEqual(geometry(replacement.panes)[0], rootGeometry);

    mux(["select-pane", "-t", paneTarget(mux, target.rootPaneId)]);
    const last = replacement.panes[replacement.panes.length - 1].paneId;
    const manual = mux(["split-window", "-d", "-v", "-t", paneTarget(mux, last), "-P", "-F", "#{pane_id}"]);
    const beforeRefusal = rawSnapshot(mux, target);
    assert.throws(() => allocateManagedPane(target, "worker", mux), /external or manual pane/);
    assert.equal(rawSnapshot(mux, target), beforeRefusal, "refusal does not relabel, resize, kill or focus a manual pane");
    assert.ok(rawSnapshot(mux, target).includes(manual));
    mux(["kill-pane", "-t", paneTarget(mux, manual)]);

    for (const paneId of [fast.paneId, replacement.paneId]) {
      const current = releaseManagedPane(target, paneId, mux);
      assert.equal(current.activePaneId, target.rootPaneId);
      assert.deepEqual(geometry(current.panes)[0], rootGeometry, "stable release never shrinks the root");
    }
    const final = releaseManagedPane(target, debuggerChild.paneId, mux);
    assert.equal(final.activePaneId, target.rootPaneId);
    assert.deepEqual(final.panes.map((pane) => pane.role), ["root"]);
    assert.deepEqual(geometry(final.panes).map(({ left, top, width, height }) => ({ left, top, width, height })), [
      { left: 0, top: 0, width: 120, height: 40 },
    ], "the last release hands the whole width back to the root, with no placeholder");
    assert.equal(mux(["list-panes", "-t", window, "-F", "#{pane_id}"]).split("\n").length, 1);
  } finally {
    env.cleanup();
  }
});

test("psmux real reload reuses identity, reconciles a disappeared pane, and never recreates a placeholder", { skip: !psmuxAvailable }, () => {
  const env = detachedSession();
  const { mux, target } = env;
  try {
    const empty = initializeManagedLayout(target, mux);
    const reloaded = initializeManagedLayout(target, mux);
    assert.deepEqual(geometry(reloaded.panes), geometry(empty.panes));
    assert.equal(reloaded.activePaneId, target.rootPaneId);

    const first = allocateManagedPane(target, "coder", mux);
    const second = allocateManagedPane(target, "debugger", mux);
    mux(["kill-pane", "-t", paneTarget(mux, first.paneId)]);
    const reconciled = releaseManagedPane(target, first.paneId, mux);
    assert.equal(reconciled.activePaneId, target.rootPaneId);
    assert.deepEqual(reconciled.panes.map((pane) => pane.role), ["root", "agent"]);
    assert.equal(reconciled.panes[1].paneId, second.paneId);
    assert.ok(reconciled.panes[1].height >= MIN_VISIBLE_PANE_HEIGHT);

    // Self-close is idempotent from the parent's point of view. The last
    // visible pane is gone, leaving the verified full-width root; no placeholder
    // and no legacy split is created to hold its column.
    mux(["kill-pane", "-t", paneTarget(mux, second.paneId)]);
    const last = releaseManagedPane(target, second.paneId, mux);
    assert.deepEqual(last.panes.map((pane) => pane.role), ["root"]);
    assert.equal(last.activePaneId, target.rootPaneId);
    assert.equal(last.panes[0].width, 120);
    assert.deepEqual(releaseManagedPane(target, second.paneId, mux).panes, last.panes);
  } finally {
    env.cleanup();
  }
});

test("psmux real new Pi session adopts its idle root but refuses while an old worker is present", { skip: !psmuxAvailable }, () => {
  const { mux, target, cleanup } = detachedSession();
  const previous = { ...target, owner: "pi-01a2522a-c29e-7722-8c5a-3aeb2d81e56a" };
  try {
    initializeManagedLayout(previous, mux);
    const worker = allocateManagedPane(previous, "coder", mux);
    const busy = rawSnapshot(mux, target);
    assert.throws(() => initializeManagedLayout(target, mux), /invalid managed identity/);
    assert.equal(rawSnapshot(mux, target), busy);
    releaseManagedPane(previous, worker.paneId, mux);

    const adopted = initializeManagedLayout(target, mux);
    assert.equal(adopted.activePaneId, target.rootPaneId);
    assert.deepEqual(adopted.panes.map(({ role, width }) => ({ role, width })), [{ role: "root", width: 120 }]);
    assert.throws(() => allocateManagedPane(previous, "coder", mux), /invalid managed identity/);
    const next = allocateManagedPane(target, "coder", mux);
    assert.equal(releaseManagedPane(target, next.paneId, mux).panes[0].width, 120);
  } finally {
    cleanup();
  }
});

function legacyLayout(mux: MuxRunner, target: ManagedLayoutTarget): string {
  const placeholder = mux([
    "split-window", "-d", "-h", "-t", paneTarget(mux, target.rootPaneId), "-P", "-F", "#{pane_id}",
  ]);
  mux(["set-option", "-p", "-t", paneTarget(mux, target.rootPaneId), "@pi-subagent-owner", target.owner]);
  mux(["set-option", "-p", "-t", paneTarget(mux, target.rootPaneId), "@pi-subagent-layout-role", "root"]);
  mux(["set-option", "-p", "-t", paneTarget(mux, placeholder), "@pi-subagent-layout-role", "placeholder"]);
  const width = Number(mux(["display-message", "-p", "-t", target.window, "#{window_width}"]));
  const height = Number(mux(["display-message", "-p", "-t", target.window, "#{window_height}"]));
  mux(["select-layout", "-t", target.window, buildManagedLayout(width, height, target.rootPaneId, [placeholder])]);
  return placeholder;
}

test("psmux real reload migrates an identified old placeholder to the idle full-width root", { skip: !psmuxAvailable }, () => {
  const env = detachedSession();
  const { mux, target, window } = env;
  try {
    const placeholder = legacyLayout(mux, target);
    assert.equal(mux(["list-panes", "-t", window, "-F", "#{pane_id}"]).split("\n").length, 2);

    const migrated = initializeManagedLayout(target, mux);
    assert.deepEqual(migrated.panes.map((pane) => pane.role), ["root"]);
    assert.equal(migrated.activePaneId, target.rootPaneId);
    assert.equal(migrated.panes[0].width, 120);
    const after = mux(["list-panes", "-t", window, "-F", "#{pane_id}"]);
    assert.ok(!after.split("\n").includes(placeholder), "the identified placeholder is gone");
    assert.equal(after, target.rootPaneId);
    assert.equal(mux(["display-message", "-p", "-t", paneTarget(mux, target.rootPaneId), "#{@pi-subagent-owner}"]), target.owner);
    assert.deepEqual(initializeManagedLayout(target, mux).panes, migrated.panes, "migration is idempotent on reload");

    // The first visible worker after migration earns the 50/50 split, and its
    // release hands the full width back to the root.
    const visible = allocateManagedPane(target, "worker", mux);
    assert.equal(migrated.panes.length, 1);
    assert.deepEqual(geometry(visible.panes).map(({ role, left, width }) => ({ role, left, width })), [
      { role: "root", left: 0, width: 59 },
      { role: "agent", left: 60, width: 60 },
    ]);
    mux(["select-pane", "-t", paneTarget(mux, target.rootPaneId)]);
    const closed = releaseManagedPane(target, visible.paneId, mux);
    assert.deepEqual(closed.panes.map((pane) => pane.role), ["root"]);
    assert.equal(closed.panes[0].width, 120);
  } finally {
    env.cleanup();
  }
});

test("psmux real reload never kills a manual pane and refuses a suspect legacy layout", { skip: !psmuxAvailable }, () => {
  const env = detachedSession();
  const { mux, target, window } = env;
  try {
    initializeManagedLayout(target, mux);
    const manual = mux([
      "split-window", "-d", "-v", "-t", paneTarget(mux, target.rootPaneId), "-P", "-F", "#{pane_id}",
    ]);
    const before = rawSnapshot(mux, target);
    assert.throws(
      () => initializeManagedLayout(target, mux),
      /suspect legacy layout.*not an identifiable old placeholder.*no pane was touched/,
    );
    assert.equal(rawSnapshot(mux, target), before, "a manual pane is never relabelled, resized or killed");
    assert.ok(rawSnapshot(mux, target).includes(manual));
    mux(["kill-pane", "-t", paneTarget(mux, manual)]);

    // An old placeholder with extra neighbours is ambiguous: refuse untouched.
    const placeholder = legacyLayout(mux, target);
    const extra = mux([
      "split-window", "-d", "-v", "-t", paneTarget(mux, placeholder), "-P", "-F", "#{pane_id}",
    ]);
    const ambiguous = rawSnapshot(mux, target);
    assert.throws(
      () => initializeManagedLayout(target, mux),
      /suspect legacy layout.*2 pane\(s\) next to the root.*no pane was touched/,
    );
    assert.equal(rawSnapshot(mux, target), ambiguous);
    mux(["kill-pane", "-t", paneTarget(mux, extra)]);

    // A placeholder that owns neither half of the window is not identified.
    mux(["select-pane", "-t", paneTarget(mux, placeholder)]);
    const focused = rawSnapshot(mux, target);
    assert.throws(
      () => initializeManagedLayout(target, mux),
      /is not the verified right half of the managed root.*no pane was touched/,
    );
    assert.equal(rawSnapshot(mux, target), focused);
    assert.equal(mux(["list-panes", "-t", window, "-F", "#{pane_id}"]).split("\n").length, 2);
  } finally {
    env.cleanup();
  }
});

test("psmux real height guard refuses before a split and leaves the stable layout untouched", { skip: !psmuxAvailable }, () => {
  const env = detachedSession(29);
  const { mux, target } = env;
  try {
    initializeManagedLayout(target, mux);
    allocateManagedPane(target, "worker", mux);
    allocateManagedPane(target, "coder", mux);
    const before = rawSnapshot(mux, target);
    assert.throws(
      () => allocateManagedPane(target, "debugger", mux),
      /at least 10 lines per visible pane; need 32 lines including separators/,
    );
    assert.equal(rawSnapshot(mux, target), before);
  } finally {
    env.cleanup();
  }
});

test("psmux real failed allocation removes its new pane and verifies complete rollback", { skip: !psmuxAvailable }, () => {
  const env = detachedSession();
  const { mux, target } = env;
  try {
    initializeManagedLayout(target, mux);
    allocateManagedPane(target, "fast-coder", mux);
    const before = rawSnapshot(mux, target);
    let failNextLayout = true;
    const flaky: MuxRunner = (args) => {
      if (args[0] === "select-layout" && failNextLayout) {
        failNextLayout = false;
        throw new Error("injected select-layout failure");
      }
      return mux(args);
    };
    assert.throws(
      () => allocateManagedPane(target, "coder", flaky),
      /injected select-layout failure; previous layout, identities and focus restored and verified/,
    );
    assert.equal(rawSnapshot(mux, target), before);
  } finally {
    env.cleanup();
  }
});

test("psmux real independent Pi processes serialize allocations on the same root lock", { skip: !psmuxAvailable, timeout: 90_000 }, async () => {
  const env = detachedSession();
  const { mux, target, socket } = env;
  try {
    initializeManagedLayout(target, mux);
    const moduleUrl = new URL("./managed-layout.ts", import.meta.url).href;
    const allocateInProcess = (agent: string) => new Promise<void>((resolve, reject) => {
      const script = `
        import { execFileSync } from "node:child_process";
        import { allocateManagedPane } from ${JSON.stringify(moduleUrl)};
        const target = ${JSON.stringify(target)};
        const mux = (args) => execFileSync("psmux", ["-L", ${JSON.stringify(socket)}, ...args], { encoding: "utf8" }).trim();
        allocateManagedPane(target, ${JSON.stringify(agent)}, mux);
      `;
      const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "pipe"] });
      let stderr = "";
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk) => { stderr += chunk; });
      const timer = setTimeout(() => child.kill(), 60_000);
      child.on("error", reject);
      child.on("close", (code) => {
        clearTimeout(timer);
        if (code === 0) resolve();
        else reject(new Error(`independent allocation exited ${code}: ${stderr}`));
      });
    });
    const outcomes = await Promise.allSettled([allocateInProcess("coder"), allocateInProcess("debugger")]);
    const failed = outcomes.find((outcome) => outcome.status === "rejected");
    if (failed?.status === "rejected") throw failed.reason;
    const agents = mux(["list-panes", "-t", target.window, "-F", "#{@pi-subagent-agent}"])
      .split("\n").filter(Boolean).sort();
    assert.deepEqual(agents, ["coder", "debugger"]);
    assert.equal(mux(["display-message", "-p", "-t", target.window, "#{pane_id}"]), target.rootPaneId);
    assert.equal(existsSync(managedLayoutLockPath(target)), false, "both processes released the lock");
  } finally {
    env.cleanup();
    rmSync(managedLayoutLockPath(target), { force: true });
  }
});

test("psmux real lock loss during an operation is never reported as success", { skip: !psmuxAvailable }, () => {
  const env = detachedSession();
  const { mux, target } = env;
  const path = managedLayoutLockPath(target);
  try {
    initializeManagedLayout(target, mux);
    let removeLock = true;
    const losingLock: MuxRunner = (args) => {
      const output = mux(args);
      if (args[0] === "select-layout" && removeLock) {
        removeLock = false;
        rmSync(path, { force: true });
      }
      return output;
    };
    assert.throws(
      () => allocateManagedPane(target, "coder", losingLock),
      /lock release failed.*disappeared or was replaced.*not reported as successful/,
    );
    assert.equal(existsSync(path), false);
  } finally {
    env.cleanup();
    rmSync(path, { force: true });
  }
});

test("psmux real post-kill failure never claims an unverifiable full rollback", { skip: !psmuxAvailable }, () => {
  const env = detachedSession();
  const { mux, target } = env;
  try {
    initializeManagedLayout(target, mux);
    allocateManagedPane(target, "debugger", mux);
    // A second visible pane keeps the right column alive, so the injected
    // post-kill layout failure is actually reached.
    const removed = allocateManagedPane(target, "coder", mux);
    let failNextLayout = true;
    const flaky: MuxRunner = (args) => {
      if (args[0] === "select-layout" && failNextLayout) {
        failNextLayout = false;
        throw new Error("injected post-kill failure");
      }
      return mux(args);
    };
    assert.throws(
      () => releaseManagedPane(target, removed.paneId, flaky),
      /injected post-kill failure; rollback incomplete\/unverified:/,
    );
    assert.ok(!mux(["list-panes", "-t", target.window, "-F", "#{pane_id}"]).split("\n").includes(removed.paneId));
  } finally {
    env.cleanup();
  }
});
