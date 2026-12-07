import { strict as assert } from "node:assert";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { directionForSubagent, splitWindowArgs, createSurfaceSplit, isTmuxAvailable } from "./tmux.ts";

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
