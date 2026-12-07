import { test } from "node:test";
import { strict as assert } from "node:assert";
import { resolve } from "node:path";
import { resolveSubagentCwd } from "./paths.ts";

test("absolute Windows worktree paths are not appended to the parent cwd", () => {
  const worktree = "C:\\Users\\Robin SLADKY\\Documents\\.pi-plan-contract";
  assert.equal(resolveSubagentCwd(worktree, "C:\\Users\\Robin SLADKY\\Documents\\SIMULATION-DEPOT"), worktree);
});

test("relative subagent cwd is resolved against its base", () => {
  assert.equal(resolveSubagentCwd("agents/worker", process.cwd()), resolve(process.cwd(), "agents/worker"));
});
