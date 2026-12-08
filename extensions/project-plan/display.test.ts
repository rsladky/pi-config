import { test } from "node:test";
import { strict as assert } from "node:assert";
import { formatPlanTable, planRows, visibleRows, STATE_LABEL } from "./display.ts";
import type { Task, TaskRun } from "./workflow.ts";
const task = (id: string, dependsOn: string[] = []): Task => ({
  id, title: `Task ${id}`, description: "Implementation", dependsOn, files: [`${id}.ts`], tests: ["node --test"],
});
const plain = { measure: (text: string) => text.length, truncate: (text: string, width: number) => text.slice(0, width) };
test("visual states distinguish ready from blocked and mark dependencies", () => {
  const tasks = [task("contracts"), task("api", ["contracts"]), task("tests", ["api"])];
  assert.deepEqual(planRows(tasks, {}).map((row) => row.state), ["ready", "blocked", "blocked"]);
  const runs: Record<string, TaskRun> = { contracts: { status: "integrated" }, api: { status: "running" } };
  const rows = planRows(tasks, runs);
  assert.deepEqual(rows.map((row) => row.state), ["integrated", "running", "blocked"]);
  assert.equal(rows[1].dependencies, "contracts ✓");
  assert.equal(rows[2].dependencies, "api ●");
});
test("compact view prioritizes failures, running and ready tasks", () => {
  const tasks = [task("done"), task("blocked", ["running"]), task("failed"), task("running"), task("ready")];
  const rows = planRows(tasks, { done: { status: "integrated" }, failed: { status: "failed" }, running: { status: "running" } });
  assert.deepEqual(visibleRows(rows, 3).map((row) => row.task.id), ["failed", "running", "ready"]);
});
test("all UI state labels are in English while task titles stay unchanged", () => {
  assert.deepEqual(Object.values(STATE_LABEL), ["✓ Integrated", "● Running", "◐ Prepared", "✕ Failed", "◆ Ready", "○ Blocked"]);
  const custom = task("module");
  custom.title = "Corriger le consommateur";
  const lines = formatPlanTable(planRows([custom], {}), 90, plain);
  assert.ok(lines.some((line) => line.includes("module — Corriger le")));
  assert.ok(lines.some((line) => line.includes("◆ Ready")));
});
test("both table layouts show the assigned complexity and leave older tasks unrated", () => {
  const rows = planRows([
    { ...task("small"), complexity: "simple" },
    { ...task("medium"), complexity: "standard" },
    { ...task("large"), complexity: "complex" },
    task("legacy"),
  ], {});
  for (const width of [24, 68]) {
    const table = formatPlanTable(rows, width, plain);
    assert.match(table[1], /COMPLEXITY/);
    for (const complexity of ["simple", "standard", "complex", "—"]) {
      assert.ok(table.some((line) => line.split("│").slice(1, -1).some((cell) => cell.trim() === complexity || cell.trim().startsWith(`${complexity} ·`))), complexity);
    }
  }
});
test("table lines respect wide and narrow widths without losing rows", () => {
  const rows = planRows([task("contracts"), task("api", ["contracts"])], {});
  for (const width of [24, 48, 62, 100]) {
    const lines = formatPlanTable(rows, width, plain);
    assert.ok(lines.length >= 6);
    assert.ok(lines.every((line) => line.length === width), `width ${width}: ${lines.map((line) => line.length)}`);
    assert.ok(lines.some((line) => line.includes("contracts")));
    const compact = formatPlanTable(rows.slice(0, 1), width, plain, 1);
    assert.ok(compact.some((line) => line.includes("+1 more")));
    assert.ok(compact.every((line) => line.length === width));
    assert.equal(compact[compact.length - 1].startsWith("╰"), true);
  }
});
