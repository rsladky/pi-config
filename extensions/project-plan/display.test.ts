import { test } from "node:test";
import { strict as assert } from "node:assert";
import { formatPlanTable, planRows, STATE_LABEL } from "./display.ts";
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
test("compact view puts active tasks and prerequisites first and merges integrated tasks", () => {
  const tasks = [task("final", ["next"]), task("old-a"), task("next", ["running"]), task("ready"),
    task("running"), task("prepared"), task("old-b"), task("failed")];
  const rows = planRows(tasks, {
    "old-a": { status: "integrated" }, "old-b": { status: "integrated" },
    failed: { status: "failed" }, running: { status: "running" }, prepared: { status: "prepared" },
  });
  for (const width of [48, 100]) {
    const compact = formatPlanTable(rows, width, plain, true);
    assert.deepEqual(compact.flatMap((line) => line.match(/\b[a-z-]+(?= — Task)/g) ?? []),
      ["failed", "running", "prepared", "ready", "next"]);
    assert.match(compact.at(-2)!, /✓ 2 Integrated · ○ Validations · ○ Docs/);
    assert.match(compact.at(-3)!, width === 100 ? /^├─+┴─+┴─+┴─+┤$/ : /^├─+┤$/);
    assert.match(compact.at(-4)!, /\+1 more/);
    assert.ok(compact.every((line) => line.length === width));
  }
  const detail = formatPlanTable(rows, 100, plain);
  assert.ok(detail.some((line) => line.includes("old-a —")));
  assert.ok(detail.some((line) => line.includes("old-b —")));
  assert.ok(detail.some((line) => line.includes("final —")));
  assert.doesNotMatch(detail.join("\n"), /Validations| Docs/);
});
test("the footer reports documentation status and uses the success style for its check", () => {
  const tasks = [task("code"), { ...task("guide"), files: ["docs/getting-started.md"] }];
  for (const [status, icon] of [["pending", "○"], ["failed", "✕"], ["integrated", "✓"]] as const) {
    const styles: [string, string][] = [];
    const rows = planRows(tasks, { code: { status: "integrated" }, guide: { status } });
    const lines = formatPlanTable(rows, 100, { ...plain, style: (state, value) => (styles.push([state, value]), value) }, true);
    assert.ok(lines.at(-2)!.includes(`${icon} Docs`));
    if (status === "integrated") {
      assert.deepEqual(styles.at(-1), ["integrated", "✓"]);
      assert.equal(lines.length, 5); // No duplicate divider once the table body is empty.
    }
  }
  assert.doesNotMatch(formatPlanTable(planRows(tasks, {}), 100, plain, true).join("\n"), /Validations| Docs/);
});
test("all UI state labels are in English while task titles stay unchanged", () => {
  assert.deepEqual(Object.values(STATE_LABEL), ["✓ Integrated", "● Running", "◐ Prepared", "✕ Failed", "◆ Ready", "○ Blocked"]);
  const custom = task("module");
  custom.title = "Corriger le consommateur";
  const lines = formatPlanTable(planRows([custom], {}), 90, plain);
  assert.ok(lines.some((line) => line.includes("module — Corriger le")));
  assert.ok(lines.some((line) => line.includes("◆ Ready")));
});
test("both table layouts show the assigned agent, including fallbacks and legacy workers", () => {
  const rows = planRows([
    { ...task("small"), complexity: "simple", role: "fast-coder" },
    { ...task("large"), complexity: "complex", role: "complex-coder" },
    task("legacy"),
  ], { large: { status: "running", role: "complex-coder-regional", fallbackUsed: true } });
  for (const width of [48, 68, 90]) {
    const table = formatPlanTable(rows, width, plain);
    assert.match(table[1], /AGENT/);
    assert.doesNotMatch(table.join("\n"), /COMPLEXITY|simple|\bcomplex-coder\s/);
    assert.ok(table.every((line) => line.length === width));
    for (const agent of ["fast-coder", "complex-coder-regional", "worker"]) {
      assert.ok(table.some((line) => line.split("│").slice(1, -1).some((cell) => cell.trim() === agent || cell.trim().startsWith(`${agent} ·`))), agent);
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
    const compact = formatPlanTable(rows.slice(0, 1), width, plain, true);
    assert.ok(compact.every((line) => line.length === width));
    assert.equal(compact[compact.length - 1].startsWith("╰"), true);
  }
});
