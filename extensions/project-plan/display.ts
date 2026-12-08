import { readyTasks, type Task, type TaskRun } from "./workflow.ts";

export type PlanRow = { task: Task; state: "integrated" | "running" | "prepared" | "failed" | "ready" | "blocked"; dependencies: string };
export function planRows(tasks: Task[], runs: Record<string, TaskRun>): PlanRow[] {
  const ready = new Set(readyTasks(tasks, runs).map((task) => task.id));
  return tasks.map((task) => {
    const status = runs[task.id]?.status ?? "pending";
    const state = status === "pending" ? ready.has(task.id) ? "ready" : "blocked" : status;
    const dependencies = task.dependsOn.length ? task.dependsOn.map((id) => {
      const dep = runs[id]?.status ?? "pending";
      return `${id} ${dep === "integrated" ? "✓" : dep === "running" ? "●" : dep === "failed" ? "✕" : "○"}`;
    }).join(" · ") : "—";
    return { task, state, dependencies };
  });
}

export const STATE_LABEL: Record<PlanRow["state"], string> = {
  integrated: "✓ Integrated", running: "● Running", prepared: "◐ Prepared",
  failed: "✕ Failed", ready: "◆ Ready", blocked: "○ Blocked",
};

export function visibleRows(rows: PlanRow[], limit = 6): PlanRow[] {
  if (rows.length <= limit) return rows;
  // Keep active and actionable tasks visible, then fill with the original DAG order.
  const priority = ["failed", "running", "prepared", "ready"];
  const selected = rows.filter((row) => priority.includes(row.state)).slice(0, limit);
  for (const row of rows) if (selected.length < limit && !selected.includes(row)) selected.push(row);
  return selected;
}

export function formatPlanTable(
  rows: PlanRow[], width: number,
  text: { measure: (value: string) => number; truncate: (value: string, width: number) => string; style?: (state: PlanRow["state"], value: string) => string },
  hiddenCount = 0,
): string[] {
  const total = Math.max(8, Math.floor(width));
  const pad = (value: string, size: number) => {
    const clipped = text.truncate(value, size);
    return clipped + " ".repeat(Math.max(0, size - text.measure(clipped)));
  };
  const line = (content: string) => `│ ${pad(content, total - 4)} │`;
  const result = [`╭${"─".repeat(total - 2)}╮`];
  if (total < 68) {
    result.push(line("TASK / COMPLEXITY / STATE / DEPENDENCIES"), `├${"─".repeat(total - 2)}┤`);
    for (const row of rows) {
      const state = text.style?.(row.state, STATE_LABEL[row.state]) ?? STATE_LABEL[row.state];
      result.push(line(`${row.task.id} — ${row.task.title}`));
      result.push(line(`${row.task.complexity ?? "—"} · ${state}  ← ${row.dependencies}`));
    }
    if (hiddenCount > 0) result.push(line(`… +${hiddenCount} more · /plan status`));
  } else {
    const stateWidth = 14;
    const complexityWidth = "COMPLEXITY".length;
    const remaining = total - 13 - stateWidth - complexityWidth;
    const taskWidth = Math.min(31, Math.floor(remaining * 0.55));
    const depsWidth = remaining - taskWidth;
    result.push(`│ ${pad("TASK", taskWidth)} │ ${pad("COMPLEXITY", complexityWidth)} │ ${pad("STATE", stateWidth)} │ ${pad("DEPENDENCIES", depsWidth)} │`);
    result.push(`├${"─".repeat(taskWidth + 2)}┼${"─".repeat(complexityWidth + 2)}┼${"─".repeat(stateWidth + 2)}┼${"─".repeat(depsWidth + 2)}┤`);
    for (const row of rows) {
      const state = text.style?.(row.state, pad(STATE_LABEL[row.state], stateWidth)) ?? pad(STATE_LABEL[row.state], stateWidth);
      result.push(`│ ${pad(`${row.task.id} — ${row.task.title}`, taskWidth)} │ ${pad(row.task.complexity ?? "—", complexityWidth)} │ ${state} │ ${pad(row.dependencies, depsWidth)} │`);
    }
    if (hiddenCount > 0) result.push(`│ ${pad(`… +${hiddenCount} more`, taskWidth)} │ ${pad("", complexityWidth)} │ ${pad("", stateWidth)} │ ${pad("/plan status", depsWidth)} │`);
  }
  result.push(`╰${"─".repeat(total - 2)}╯`);
  return result;
}
