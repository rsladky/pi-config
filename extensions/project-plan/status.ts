import { readyTasks, type Task, type TaskRun } from "./workflow.ts";

export type PlanPhase = "off" | "planning" | "dispatch";
export type StatusInput = {
  phase: PlanPhase;
  draft?: { tasks: Task[]; globalTests: string[] };
  amendmentPending?: boolean;
  runs?: Record<string, TaskRun>;
  verified?: string[];
};

/** A single short plan-level state for Pi's footer (never a per-worker name). */
export function planStatus(input: StatusInput): string | undefined {
  if (input.phase === "off") return undefined;
  if (input.phase === "planning") return input.draft ? "Awaiting approval" : "Planning";
  if (input.amendmentPending) return "Awaiting approval";
  const tasks = input.draft?.tasks ?? [];
  const runs = input.runs ?? {};
  if (tasks.some((task) => runs[task.id]?.status === "failed")) return "Needs attention";
  if (tasks.some((task) => runs[task.id]?.status === "running")) return "Running";
  if (tasks.some((task) => runs[task.id]?.status === "prepared")) return "Preparing";
  if (tasks.length && tasks.every((task) => runs[task.id]?.status === "integrated"))
    return (input.draft?.globalTests ?? []).every((test) => input.verified?.includes(test)) ? "Complete" : "Verifying";
  return readyTasks(tasks, runs).length ? "Ready" : "Blocked";
}
