import { strict as assert } from "node:assert";
import { test } from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import {
  closeManagedSurface,
  createManagedSurface,
  createSurfaceSplit,
  directionForSubagent,
  initializeManagedSurfaceLayout,
  isTmuxAvailable,
  resolveManagedWindow,
  splitWindowArgs,
} from "./tmux.ts";

test("only scouts and researchers launched by a worker split above it", () => {
  for (const agent of ["scout", "researcher"]) {
    assert.equal(directionForSubagent("worker", agent), "up");
    assert.deepEqual(splitWindowArgs(directionForSubagent("worker", agent), "%12"), [
      "split-window", "-d", "-v", "-b", "-t", "%12", "-P", "-F", "#{pane_id}",
    ]);
  }
  for (const [parent, child] of [
    [undefined, "worker"],
    [undefined, "scout"],
    ["worker", "other"],
    ["scout", "researcher"],
  ] as const) {
    assert.equal(directionForSubagent(parent, child), "right");
    assert.deepEqual(splitWindowArgs(directionForSubagent(parent, child), "%4"), [
      "split-window", "-d", "-h", "-t", "%4", "-P", "-F", "#{pane_id}",
    ]);
  }
});

test("explicit splits keep focus and retain supported directions", () => {
  assert.deepEqual(splitWindowArgs("left", "%1"), [
    "split-window", "-d", "-h", "-b", "-t", "%1", "-P", "-F", "#{pane_id}",
  ]);
  assert.deepEqual(splitWindowArgs("down", "%1"), [
    "split-window", "-d", "-v", "-t", "%1", "-P", "-F", "#{pane_id}",
  ]);
  assert.equal(splitWindowArgs("up", "%1").includes("select-layout"), false);
});

const psmuxAvailable = (() => {
  try {
    return spawnSync("psmux", ["-V"], { stdio: "ignore" }).status === 0;
  } catch {
    return false;
  }
})();

test("opt-in tmux surface API runs a real isolated managed-layout cycle", { skip: !psmuxAvailable }, () => {
  const unique = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const session = `pi-managed-surface-${unique}`;
  const socket = `pi-managed-surface-${unique}`;
  const mux = (args: readonly string[]) => execFileSync("psmux", ["-L", socket, ...args], { encoding: "utf8" }).trim();
  mux(["new-session", "-d", "-s", session, "-x", "120", "-y", "40"]);
  try {
    const rootPaneId = mux(["list-panes", "-t", session, "-F", "#{pane_id}"]);
    const window = mux(["display-message", "-p", "-t", rootPaneId, "#{session_name}:#{window_index}"]);
    const target = { window, owner: `surface-owner-${unique}`, rootPaneId };
    const empty = initializeManagedSurfaceLayout(target, mux);
    assert.deepEqual(empty.panes.map((pane) => pane.role), ["root"]);
    assert.equal(empty.panes[0].width, 120);
    const visible = createManagedSurface(target, "coder", mux);
    assert.equal(visible.panes.find((pane) => pane.paneId === visible.paneId)?.agent, "coder");
    assert.equal(visible.activePaneId, rootPaneId);
    assert.equal(visible.panes[0].width, 59, "the first visible worker splits the root in half");
    const closed = closeManagedSurface(target, visible.paneId, mux);
    assert.deepEqual(closed.panes.map((pane) => pane.role), ["root"]);
    assert.equal(closed.panes[0].width, 120, "the idle root owns the full width again");
    assert.equal(closed.activePaneId, rootPaneId);
  } finally {
    spawnSync("psmux", ["-L", socket, "kill-session", "-t", session], { stdio: "ignore" });
  }
});

test("managed window resolution targets the requested pane's window", { skip: !psmuxAvailable }, () => {
  const unique = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const session = `pi-managed-window-${unique}`;
  const socket = `pi-managed-window-${unique}`;
  const mux = (args: readonly string[]) => execFileSync("psmux", ["-L", socket, ...args], { encoding: "utf8" }).trim();
  mux(["new-session", "-d", "-s", session, "-x", "120", "-y", "40"]);
  try {
    const rootPaneId = mux(["list-panes", "-t", session, "-F", "#{pane_id}"]);
    assert.equal(resolveManagedWindow(rootPaneId, mux), `${session}:0`);
    assert.throws(() => resolveManagedWindow("", mux), /requires an explicit pane target/);
  } finally {
    spawnSync("psmux", ["-L", socket, "kill-session", "-t", session], { stdio: "ignore" });
  }
});

test("an up split actually appears above the parent (including on psmux)", { skip: !isTmuxAvailable() }, () => {
  const session = `pi-layout-test-${process.pid}`;
  const tmux = (...args: string[]) => execFileSync("tmux", args, { encoding: "utf8" }).trim();
  tmux("new-session", "-d", "-s", session, "-x", "100", "-y", "40");
  try {
    const parent = tmux("list-panes", "-t", session, "-F", "#{pane_id}");
    const child = createSurfaceSplit("scout", "up", parent);
    const positions = tmux("list-panes", "-t", session, "-F", "#{pane_id} #{pane_top}").split("\n");
    const top = (id: string) => Number(positions.find((row) => row.startsWith(`${id} `))?.split(" ")[1]);
    assert.ok(top(child) < top(parent), `expected ${child} above ${parent}: ${positions.join(", ")}`);
  } finally {
    tmux("kill-session", "-t", session);
  }
});
