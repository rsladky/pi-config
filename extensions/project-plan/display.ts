import { readyTasks, runRole, type Task, type TaskRun } from "./workflow.ts";

export type PlanRow = { task: Task; agent: string; state: "integrated" | "running" | "prepared" | "failed" | "ready" | "blocked"; dependencies: string };
export function planRows(tasks: Task[], runs: Record<string, TaskRun>): PlanRow[] {
  const ready = new Set(readyTasks(tasks, runs).map((task) => task.id));
  return tasks.map((task) => {
    const status = runs[task.id]?.status ?? "pending";
    const state = status === "pending" ? ready.has(task.id) ? "ready" : "blocked" : status;
    const dependencies = task.dependsOn.length ? task.dependsOn.map((id) => {
      const dep = runs[id]?.status ?? "pending";
      return `${id} ${dep === "integrated" ? "✓" : dep === "running" ? "●" : dep === "failed" ? "✕" : "○"}`;
    }).join(" · ") : "—";
    return { task, agent: runRole(task, runs[task.id]), state, dependencies };
  });
}

export const STATE_LABEL: Record<PlanRow["state"], string> = {
  integrated: "✓ Integrated", running: "● Running", prepared: "◐ Prepared",
  failed: "✕ Failed", ready: "◆ Ready", blocked: "○ Blocked",
};

type SummaryState = "integrated" | "failed" | "blocked";
const SUMMARY_ICON: Record<SummaryState, string> = { integrated: "✓", failed: "✕", blocked: "○" };

function compactRows(rows: PlanRow[]) {
  const integratedCount = rows.filter((row) => row.state === "integrated").length;
  const limit = integratedCount ? 5 : 6;
  const priority = ["failed", "running", "prepared", "ready"];
  const ordered = priority.flatMap((state) => rows.filter((row) => row.state === state));
  let blocked = rows.filter((row) => row.state === "blocked");
  const placed = new Set(rows.filter((row) => row.state !== "blocked").map((row) => row.task.id));
  // Show future tasks in dependency waves, preserving plan order within a wave.
  while (blocked.length && ordered.length < limit) {
    const next = blocked.filter((row) => row.task.dependsOn.every((id) => placed.has(id)));
    if (!next.length) { ordered.push(...blocked); break; }
    ordered.push(...next);
    for (const row of next) placed.add(row.task.id);
    blocked = blocked.filter((row) => !placed.has(row.task.id));
  }
  const shown = ordered.slice(0, limit);
  return { shown, integratedCount, hiddenCount: rows.length - integratedCount - shown.length };
}

export function formatPlanTable(
  allRows: PlanRow[], width: number,
  text: { measure: (value: string) => number; truncate: (value: string, width: number) => string; style?: (state: PlanRow["state"], value: string) => string },
  compact = false, validations: SummaryState = "blocked",
): string[] {
  const { shown: rows, integratedCount, hiddenCount } = compact ? compactRows(allRows) : { shown: allRows, integratedCount: 0, hiddenCount: 0 };
  const total = Math.max(8, Math.floor(width));
  const pad = (value: string, size: number) => {
    const clipped = text.truncate(value, size);
    return clipped + " ".repeat(Math.max(0, size - text.measure(clipped)));
  };
  const line = (content: string) => `│ ${pad(content, total - 4)} │`;
  const result = [`╭${"─".repeat(total - 2)}╮`];
  const style = (state: PlanRow["state"], label: string) => text.style?.(state, label) ?? label;
  let footerDivider = `├${"─".repeat(total - 2)}┤`;
  const stateWidth = 14;
  const agentWidth = rows.reduce((width, row) => Math.max(width, text.measure(row.agent)), "AGENT".length);
  const remaining = total - 13 - stateWidth - agentWidth;
  if (total < 68 || remaining < 27) {
    result.push(line("TASK / AGENT / STATE / DEPENDENCIES"));
    if (rows.length || !integratedCount) result.push(footerDivider);
    for (const row of rows) {
      const state = style(row.state, STATE_LABEL[row.state]);
      result.push(line(`${row.task.id} — ${row.task.title}`));
      result.push(line(`${row.agent} · ${state}  ← ${row.dependencies}`));
    }
    if (hiddenCount > 0) result.push(line(`… +${hiddenCount} more · /plan status`));
  } else {
    const taskWidth = Math.min(31, Math.floor(remaining * 0.55));
    const depsWidth = remaining - taskWidth;
    result.push(`│ ${pad("TASK", taskWidth)} │ ${pad("AGENT", agentWidth)} │ ${pad("STATE", stateWidth)} │ ${pad("DEPENDENCIES", depsWidth)} │`);
    const divider = (junction: string) => `├${[taskWidth, agentWidth, stateWidth, depsWidth].map((size) => "─".repeat(size + 2)).join(junction)}┤`;
    if (rows.length || !integratedCount) result.push(divider("┼"));
    footerDivider = divider("┴");
    for (const row of rows) {
      const state = style(row.state, pad(STATE_LABEL[row.state], stateWidth));
      result.push(`│ ${pad(`${row.task.id} — ${row.task.title}`, taskWidth)} │ ${pad(row.agent, agentWidth)} │ ${state} │ ${pad(row.dependencies, depsWidth)} │`);
    }
    if (hiddenCount > 0) result.push(`│ ${pad(`… +${hiddenCount} more`, taskWidth)} │ ${pad("", agentWidth)} │ ${pad("", stateWidth)} │ ${pad("/plan status", depsWidth)} │`);
  }
  if (integratedCount) {
    // shortcut: infer Docs from approved paths until the plan has an explicit docs marker.
    const docs = allRows.filter(({ task }) => task.files.some((file) => /(?:^|[\\/])docs?[\\/]|\.(?:md|mdx|rst|adoc)$/i.test(file)));
    const docsState = docs.some((row) => row.state === "failed") ? "failed"
      : docs.length > 0 && docs.every((row) => row.state === "integrated") ? "integrated" : "blocked";
    result.push(footerDivider, line([
      style("integrated", `✓ ${integratedCount} Integrated`),
      `${style(validations, SUMMARY_ICON[validations])} Validations`,
      `${style(docsState, SUMMARY_ICON[docsState])} Docs`,
    ].join(" · ")));
  }
  result.push(`╰${"─".repeat(total - 2)}╯`);
  return result;
}
