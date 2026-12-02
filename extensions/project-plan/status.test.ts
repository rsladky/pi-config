import { test } from "node:test";
import { strict as assert } from "node:assert";
import { planStatus, type StatusInput } from "./status.ts";
import type { Task } from "./workflow.ts";
const tasks: Task[] = ["contracts", "api", "delivery"].map((id, index) => ({
  id, title: id, description: id, dependsOn: index ? [tasksId(index - 1)] : [], files: [`${id}.ts`], tests: ["node --test"],
}));
function tasksId(index: number): string { return ["contracts", "api", "delivery"][index]; }
const base = (): StatusInput => ({ phase: "dispatch", draft: { tasks, globalTests: ["git diff --check"] }, runs: {} });
test("footer summarizes planning, approval and orchestration states", () => {
  assert.equal(planStatus({ phase: "off" }), undefined);
  assert.equal(planStatus({ phase: "planning" }), "Planning");
  assert.equal(planStatus({ phase: "planning", draft: base().draft }), "Awaiting approval");
  assert.equal(planStatus(base()), "Ready");
  assert.equal(planStatus({ ...base(), amendmentPending: true }), "Awaiting approval");
  assert.equal(planStatus({ ...base(), runs: { contracts: { status: "prepared" } } }), "Preparing");
  assert.equal(planStatus({ ...base(), runs: { contracts: { status: "running" } } }), "Running");
  assert.equal(planStatus({ ...base(), runs: { contracts: { status: "failed" }, api: { status: "running" } } }), "Needs attention");
  const done = { contracts: { status: "integrated" as const }, api: { status: "integrated" as const }, delivery: { status: "integrated" as const } };
  assert.equal(planStatus({ ...base(), runs: done }), "Verifying");
  assert.equal(planStatus({ ...base(), runs: done, verified: ["git diff --check"] }), "Complete");
  assert.equal(planStatus({ ...base(), runs: { contracts: { status: "integrated" }, api: { status: "pending" }, delivery: { status: "pending" } } }), "Ready");
});
