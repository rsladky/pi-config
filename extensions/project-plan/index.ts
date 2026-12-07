import { accessSync, existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync, constants } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { getMarkdownTheme, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Markdown, matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { formatPlanTable, planRows, visibleRows, type PlanRow } from "./display.ts";
import { planSlug, purposeFilename, unusedPlanPath } from "./plan-files.ts";
import { planStatus } from "./status.ts";
import { amendTasks, assertClean, cleanupIntegratedTask, git, integrate, prepare, readyTasks, validateTasks, type DependencyChange, type Task, type TaskRun, retryRun, respawnRun, workerName } from "./workflow.ts";

type Phase = "off" | "planning" | "dispatch";
type PlanState = {
  phase: Phase; root: string;
  draft?: { filename: string; markdown: string; tasks: Task[]; globalTests: string[] };
  path?: string; previousTools?: string[]; approvedHash?: string;
  approvedFiles?: { path: string; hash: string }[];
  amendment?: { filename: string; markdown: string; tasks: Task[]; reason: string; baseHash: string };
  revision?: number; runs?: Record<string, TaskRun>; slug?: string; verified?: string[];
};
const ENTRY = "project-plan-state";
const PLAN_TOOLS = new Set(["read", "grep", "find", "ls", "ask_user_question", "web_fetch", "web_search", "propose_plan"]);
const DISPATCH_TOOLS = new Set(["read", "ask_user_question", "subagent", "subagent_message", "plan_prepare_task", "plan_integrate_task", "plan_fail_task", "plan_retry_task", "plan_respawn_task", "plan_verify", "plan_status", "plan_propose_amendment"]);
function testArgs(command: string): string[] {
  const args = command.trim().split(/\s+/);
  const allowed: Record<string, string[]> = {
    cargo: ["test", "check", "fmt", "clippy"], npm: ["test", "run"], pnpm: ["test", "run"],
    node: ["--test"], go: ["test"], pytest: [], python: ["-m"], git: ["diff", "status"],
  };
  if (!Object.hasOwn(allowed, args[0]) || (args[0] !== "pytest" && !allowed[args[0]].includes(args[1])) ||
    (args[0] === "python" && args[2] !== "pytest") ||
    (args[0] === "git" && args[1] === "diff" && !args.includes("--check")) ||
    args.some((arg) => !/^[a-zA-Z0-9_./:=@+,-]+$/.test(arg) || arg.includes("..")))
    throw new Error(`Unsupported or unsafe test command: ${command}. Use a plain allowlisted command without shell operators.`);
  return args;
}

function projectRoot(cwd: string): string {
  let dir = resolve(cwd);
  while (true) {
    if (existsSync(join(dir, ".git"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return resolve(cwd);
    dir = parent;
  }
}
function digest(value: string): string { return createHash("sha256").update(value).digest("hex"); }
function planDirectory(root: string): string {
  for (const location of [".agent", ".pi"]) {
    const base = join(root, location), dir = join(base, "plans");
    try {
      if (existsSync(base) && lstatSync(base).isSymbolicLink()) throw new Error("symlinked base");
      if (existsSync(dir) && lstatSync(dir).isSymbolicLink()) throw new Error("symlinked plans");
      mkdirSync(dir, { recursive: true });
      accessSync(dir, constants.W_OK);
      return dir;
    } catch { /* Try the fallback. */ }
  }
  throw new Error(`Cannot create .agent/plans or .pi/plans in ${root}`);
}
function taskText(task: Task): string {
  return `### ${task.id} — ${task.title}\n- Dépendances : ${task.dependsOn.join(", ") || "aucune"}\n- Fichiers réservés : ${task.files.join(", ")}\n- Travail : ${task.description}\n- Vérification : ${task.tests.join(" ; ")}`;
}

export default function projectPlan(pi: ExtensionAPI) {
  let state: PlanState = { phase: "off", root: "" };
  let reviewPending = false;
  const persist = () => pi.appendEntry(ENTRY, state);
  function summary(): string {
    if (!state.draft) return "No active plan.";
    const tasks = state.draft.tasks;
    const runs = state.runs ?? {};
    return tasks.map((task) => `${task.id}: ${runs[task.id]?.status ?? "pending"} (after ${task.dependsOn.join(", ") || "start"})`).join("\n") +
      (state.amendment ? "\nAmendment pending user approval: execution paused." : "") +
      `\nReady: ${readyTasks(tasks, runs).map((t) => t.id).join(", ") || "none"}` +
      `\nGlobal checks: ${(state.verified ?? []).length}/${state.draft.globalTests?.length ?? 0}`;
  }
  function table(width: number, compact: boolean, ctx: ExtensionContext): string[] {
    const tasks = state.draft?.tasks ?? [];
    const runs = state.runs ?? {};
    const rows = planRows(tasks, runs);
    const shown = compact ? visibleRows(rows) : rows;
    const color: Record<PlanRow["state"], "success" | "accent" | "warning" | "error" | "muted"> = {
      integrated: "success", running: "accent", prepared: "accent", failed: "error", ready: "warning", blocked: "muted",
    };
    const theme = ctx.ui.theme;
    return formatPlanTable(shown, width, {
      measure: visibleWidth, truncate: (value, max) => truncateToWidth(value, max, "…"),
      style: (status, label) => theme.fg(color[status], label),
    }, compact ? rows.length - shown.length : 0);
  }
  function update(ctx: ExtensionContext) {
    const label = planStatus({
      phase: state.phase, draft: state.draft, amendmentPending: !!state.amendment,
      runs: state.runs, verified: state.verified,
    });
    const color = label === "Complete" ? "success" : label === "Needs attention" || label === "Blocked" ? "error" : label === "Running" || label === "Verifying" ? "accent" : "warning";
    ctx.ui.setStatus("project-plan", label ? ctx.ui.theme.fg(color, `PLAN: ${label}`) : undefined);
    ctx.ui.setWidget("project-plan", state.phase === "dispatch" ? (_tui, _theme) => ({
      render: (width: number) => table(width, true, ctx), invalidate() {},
    }) : undefined);
  }
  function activate(ctx: ExtensionContext) {
    const names = state.phase === "planning" ? PLAN_TOOLS : DISPATCH_TOOLS;
    pi.setActiveTools([...names].filter((name) => pi.getAllTools().some((t) => t.name === name)));
    update(ctx);
  }
  function stop(ctx: ExtensionContext) {
    const previous = state.previousTools ?? [];
    state = { phase: "off", root: "" };
    reviewPending = false;
    pi.setActiveTools(previous);
    update(ctx);
    persist();
  }
  function ensureDispatch(): { tasks: Task[]; path: string[]; runs: Record<string, TaskRun> } {
    if (state.phase !== "dispatch" || !state.draft || !state.path || !state.runs) throw new Error("Approve a plan first.");
    const files = state.approvedFiles?.length ? state.approvedFiles : [{ path: state.path, hash: state.approvedHash! }];
    for (const file of files) if (!existsSync(file.path) || digest(readFileSync(file.path, "utf8")) !== file.hash)
      throw new Error(`Approved plan changed on disk: ${file.path}. Restore it before continuing.`);
    if (files.at(-1)?.path !== state.path || files.at(-1)?.hash !== state.approvedHash)
      throw new Error("Approved plan version mismatch; refusing dispatch.");
    return { tasks: state.draft.tasks, path: files.map((file) => file.path), runs: state.runs };
  }
  function approve(ctx: ExtensionContext) {
    if (state.phase !== "planning" || !state.draft) return;
    const { filename, markdown } = state.draft;
    let path: string;
    try {
      git(state.root, "rev-parse", "--show-toplevel");
      assertClean(state.root, undefined, true);
      path = unusedPlanPath(planDirectory(state.root), filename, markdown);
      writeFileSync(path, markdown, { flag: "wx" });
    } catch (error) {
      ctx.ui.notify(`Cannot approve plan: ${error instanceof Error ? error.message : String(error)}. Resolve the working tree or choose another purpose.`, "error");
      return;
    }
    state.path = path;
    state.draft.filename = basename(path);
    state.approvedHash = digest(markdown);
    state.approvedFiles = [{ path, hash: state.approvedHash }];
    state.revision = 1;
    state.slug = planSlug(filename, state.approvedHash);
    state.runs = Object.fromEntries(state.draft.tasks.map((task) => [task.id, { status: "pending" }]));
    state.verified = [];
    state.phase = "dispatch";
    reviewPending = false;
    activate(ctx);
    persist();
    pi.sendUserMessage(`Plan approved at ${path}. You are the orchestrator, not a coder. Call plan_status; prepare each ready task with plan_prepare_task, then spawn its worker in the returned cwd with the exact returned name and task. Up to 3 workers may run concurrently. On each completion inspect the worker's result, integrate using plan_integrate_task only if successful, then release newly ready tasks. Use plan_fail_task for failures; do not silently claim completion. Never use bash/write/edit in this session.`, { deliverAs: "followUp" });
  }
  async function scrollDocument(
    ctx: ExtensionContext, title: string, body: (width: number) => readonly string[],
    actions: boolean,
  ): Promise<"approve" | "planning" | undefined> {
    if (ctx.mode !== "tui") {
      ctx.ui.notify("Open this plan in an interactive Pi terminal to review it.", "warning");
      return;
    }
    return ctx.ui.custom<"approve" | "planning" | undefined>((tui, theme, _keys, done) => {
      let offset = 0;
      let lastWidth = -1;
      let lines: readonly string[] = [];
      let visible = 1;
      return {
        capturesViewportInput: true,
        render(width: number): string[] {
          const inner = Math.max(1, width - 4);
          if (lastWidth !== inner) { lines = body(inner); lastWidth = inner; }
          visible = Math.max(2, Math.floor(tui.terminal.rows * 0.82) - 5);
          offset = Math.min(offset, Math.max(0, lines.length - visible));
          const border = (text: string) => theme.fg("border", text);
          const fill = (text: string) => {
            const clipped = truncateToWidth(text, inner, "…");
            return border("│ ") + clipped + " ".repeat(Math.max(0, inner - visibleWidth(clipped))) + border(" │");
          };
          const titleText = truncateToWidth(` ${title} `, inner, "…");
          const result = [border("╭") + theme.fg("accent", titleText) + border("─".repeat(Math.max(0, width - visibleWidth(titleText) - 2)) + "╮")];
          result.push(fill(theme.fg("muted", `Lines ${lines.length ? offset + 1 : 0}–${Math.min(lines.length, offset + visible)} / ${lines.length} · ↑↓ PgUp/PgDn Home/End`)));
          for (const line of lines.slice(offset, offset + visible)) result.push(fill(line));
          const help = actions ? "[A] Approve   [P] Keep planning   [Esc] Later" : "[Esc] Close";
          result.push(fill(theme.fg("accent", help)), border("╰" + "─".repeat(width - 2) + "╯"));
          return result;
        },
        handleInput(data: string): void {
          if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) { done(undefined); return; }
          if (actions && matchesKey(data, "a")) { done("approve"); return; }
          if (actions && matchesKey(data, "p")) { done("planning"); return; }
          const max = Math.max(0, lines.length - visible);
          if (matchesKey(data, "up")) offset = Math.max(0, offset - 1);
          else if (matchesKey(data, "down")) offset = Math.min(max, offset + 1);
          else if (matchesKey(data, "pageup")) offset = Math.max(0, offset - visible);
          else if (matchesKey(data, "pagedown")) offset = Math.min(max, offset + visible);
          else if (matchesKey(data, "home")) offset = 0;
          else if (matchesKey(data, "end")) offset = max;
          else return;
          tui.requestRender();
        },
        handleMouse(event) {
          if (event.type !== "wheel") return;
          offset = Math.max(0, Math.min(Math.max(0, lines.length - visible), offset + (event.wheelDelta ?? 0)));
          tui.requestRender();
          return { handled: true };
        },
        invalidate() { lastWidth = -1; },
      };
    }, { overlay: true, overlayOptions: { width: "90%", maxHeight: "85%", margin: 1 }, blocked: { kind: "question", message: "Review plan" } });
  }
  async function requestApproval(ctx: ExtensionContext) {
    if (!ctx.hasUI || !state.draft) return;
    const { filename, markdown } = state.draft;
    const choice = await scrollDocument(ctx, `Proposed plan · ${filename}`, (width) => new Markdown(markdown, 0, 0, getMarkdownTheme()).render(width), true);
    if (choice === "approve" && state.phase === "planning") {
      if (state.draft?.filename !== filename || state.draft.markdown !== markdown) {
        ctx.ui.notify("Plan changed during review. Use /plan approve to review it again.", "warning");
        return;
      }
      approve(ctx);
    }
  }
  function approveAmendment(ctx: ExtensionContext) {
    const amendment = state.amendment;
    if (!amendment || !state.draft) return;
    try {
      const { path, runs } = ensureDispatch();
      if (amendment.baseHash !== state.approvedHash) throw new Error("The approved base plan changed; propose the amendment again.");
      assertClean(state.root, path, true);
      validateTasks(amendment.tasks);
      for (const task of state.draft.tasks) {
        const next = amendment.tasks.find((candidate) => candidate.id === task.id);
        if (!next) throw new Error(`Existing task ${task.id} cannot be removed.`);
        if ((runs[task.id]?.status ?? "pending") !== "pending" && JSON.stringify(next) !== JSON.stringify(task))
          throw new Error(`Task ${task.id} has already started and cannot be changed.`);
      }
      const destination = unusedPlanPath(planDirectory(state.root), amendment.filename, amendment.markdown);
      writeFileSync(destination, amendment.markdown, { flag: "wx" });
      const hash = digest(amendment.markdown);
      state.approvedFiles = [...(state.approvedFiles ?? [{ path: state.path!, hash: state.approvedHash! }]), { path: destination, hash }];
      state.path = destination;
      state.approvedHash = hash;
      state.revision = (state.revision ?? 1) + 1;
      state.draft = { ...state.draft, filename: basename(destination), markdown: amendment.markdown, tasks: amendment.tasks };
      for (const task of amendment.tasks) runs[task.id] ??= { status: "pending" };
      state.amendment = undefined;
      state.verified = [];
      persist(); update(ctx);
      pi.sendUserMessage(`The user approved amendment ${destination}. Call plan_status and continue orchestrating ready tasks. Existing workers and completed commits remain unchanged.`, { deliverAs: "followUp" });
    } catch (error) {
      ctx.ui.notify(`Cannot approve amendment: ${error instanceof Error ? error.message : String(error)}. The original plan is still active.`, "error");
    }
  }
  async function requestAmendmentApproval(ctx: ExtensionContext) {
    if (!ctx.hasUI || !state.amendment) return;
    const candidate = state.amendment;
    const fingerprint = digest(JSON.stringify(candidate));
    const choice = await scrollDocument(ctx, `Proposed amendment · ${candidate.filename}`,
      (width) => new Markdown(candidate.markdown, 0, 0, getMarkdownTheme()).render(width), true);
    if (choice === "approve" && state.phase === "dispatch") {
      if (!state.amendment || digest(JSON.stringify(state.amendment)) !== fingerprint) {
        ctx.ui.notify("Amendment changed during review; use /plan approve to review it again.", "warning");
        return;
      }
      approveAmendment(ctx);
    }
  }
  pi.registerTool({
    name: "plan_propose_amendment", label: "Propose plan amendment", exposure: "model-only",
    description: "Propose new tasks and/or change dependencies of pending tasks in an approved plan; requires a fresh user review before any change takes effect.",
    parameters: Type.Object({
      reason: Type.String(),
      addTasks: Type.Array(Type.Object({ id: Type.String(), title: Type.String(), description: Type.String(), dependsOn: Type.Array(Type.String()), files: Type.Array(Type.String()), tests: Type.Array(Type.String()) })),
      dependencyChanges: Type.Array(Type.Object({ id: Type.String(), dependsOn: Type.Array(Type.String()) })),
    }),
    async execute(_id, params, _signal, _update, ctx) {
      const { tasks, runs } = ensureDispatch();
      if (!params.reason.trim()) throw new Error("Explain why this amendment is necessary.");
      const amended = amendTasks(tasks, runs, params.addTasks, params.dependencyChanges as DependencyChange[]);
      const base = basename(state.approvedFiles?.[0]?.path ?? state.path!, ".md");
      const filename = `${base}-REV-${(state.revision ?? 1) + 1}.md`;
      const markdown = `${state.draft!.markdown.trim()}\n\n## Approved-plan amendment proposal (revision ${(state.revision ?? 1) + 1})\n\n**Reason:** ${params.reason.trim()}\n\n**New tasks:** ${params.addTasks.map((task) => task.id).join(", ") || "none"}\n\n**Pending dependency changes:** ${params.dependencyChanges.map((change) => `${change.id}: ${change.dependsOn.join(", ") || "none"}`).join(" ; ") || "none"}\n\n### Complete execution DAG after amendment\n\n${amended.map(taskText).join("\n\n")}\n`;
      state.amendment = { filename, markdown, tasks: amended, reason: params.reason.trim(), baseHash: state.approvedHash! };
      persist(); update(ctx);
      await requestAmendmentApproval(ctx);
      return { content: [{ type: "text", text: state.amendment ? `Amendment ${filename} is awaiting user approval. No file, worker or task state changed. Use /plan approve to review again, or /plan discard to keep the original plan.` : `Amendment ${filename} approved. Continue orchestration with plan_status.` }], details: { filename, approved: !state.amendment } };
    },
  });
  pi.registerTool({
    name: "propose_plan", label: "Propose plan", exposure: "model-only",
    description: "Submit a read-only draft and a DAG of implementation tasks for user approval. No files are written until approval.",
    parameters: Type.Object({
      purpose: Type.String(), markdown: Type.String(),
      tasks: Type.Array(Type.Object({ id: Type.String(), title: Type.String(), description: Type.String(), dependsOn: Type.Array(Type.String()), files: Type.Array(Type.String()), tests: Type.Array(Type.String()) })),
      globalTests: Type.Array(Type.String(), { minItems: 1 }),
    }),
    async execute(_id, params, _signal, _update, ctx) {
      if (state.phase !== "planning") throw new Error("Enter /plan first.");
      const content = params.markdown.trim();
      if (!content.startsWith("#")) throw new Error("Markdown plan must begin with a heading.");
      const decisions = content.match(/^##\s+(?:Open decisions|Open questions|Unresolved questions)\s*\n([\s\S]*?)(?=^##\s|$(?![\s\S]))/im)?.[1]?.trim();
      if (decisions && !/^(?:[-*]\s*)?(?:none\b|n\/a\b|no open (?:decisions|questions)\b)/i.test(decisions)) throw new Error("Resolve open decisions before proposing.");
      validateTasks(params.tasks);
      if (!params.globalTests.length) throw new Error("Provide at least one global verification command.");
      params.globalTests.forEach(testArgs);
      const filename = purposeFilename(params.purpose);
      const markdown = `${content}\n\n## Execution DAG (approved scope)\n\n${params.tasks.map(taskText).join("\n\n")}\n\n## Final verification\n\n${params.globalTests.map((test) => `- \`${test}\``).join("\n")}\n`;
      state.draft = { filename, markdown, tasks: params.tasks, globalTests: params.globalTests };
      reviewPending = true;
      persist(); update(ctx);
      return { content: [{ type: "text", text: `Draft ${filename}: ${params.tasks.length} tasks, ready for review. No file created. Stop and wait for approval.` }], details: { filename } };
    },
  });
  pi.registerTool({
    name: "plan_status", label: "Plan status", exposure: "model-only", parameters: Type.Object({}), description: "Show task DAG progress and ready tasks.",
    async execute() { ensureDispatch(); return { content: [{ type: "text", text: summary() }], details: {} }; },
  });
  pi.registerTool({
    name: "plan_prepare_task", label: "Prepare plan task", exposure: "model-only",
    description: "Create an isolated Git worktree for a ready task; returns exact worker spawn arguments.", parameters: Type.Object({ id: Type.String() }),
    async execute(_id, params, _signal, _update, ctx) {
      const { tasks, path, runs } = ensureDispatch();
      const task = tasks.find((t) => t.id === params.id);
      if (!task || !readyTasks(tasks, runs).some((t) => t.id === params.id)) throw new Error(`Task ${params.id} is not ready.`);
      if (Object.values(runs).filter((r) => r.status === "prepared" || r.status === "running").length >= 3) throw new Error("Maximum of 3 concurrent workers.");
      const run = prepare(state.root, state.slug!, task, path);
      runs[task.id] = run;
      persist(); update(ctx);
      const name = workerName(state.slug!, task.id, run);
      const prompt = `Implement ONLY task ${task.id} (${task.title}) in your current Git worktree.\n${taskText(task)}\n\nApproved overall plan (for context only):\n${state.draft!.markdown}\n\nYou own only the listed files. Do not touch other files. Run the task tests. Do NOT git commit: the main-session orchestrator will verify ownership and create the commit on integration. Report tests and any gaps. If blocked, ask the orchestrator instead of making unrelated changes.`;
      return { content: [{ type: "text", text: `Call subagent with exactly: ${JSON.stringify({ agent: "worker", name, cwd: run.worktree, task: prompt })}` }], details: { name, cwd: run.worktree } };
    },
  });
  pi.registerTool({
    name: "plan_integrate_task", label: "Integrate plan task", exposure: "model-only",
    description: "Validate worker file ownership, commit its changes from the main-session extension, then cherry-pick. For a failed task blocked solely by git commit, use recoverFailed only with user consent after reviewing tests.", parameters: Type.Object({ id: Type.String(), recoverFailed: Type.Optional(Type.Boolean()) }),
    async execute(_id, params, _signal, _update, ctx) {
      const { tasks, path, runs } = ensureDispatch();
      const task = tasks.find((t) => t.id === params.id), run = runs[params.id];
      if (!task || (run?.status !== "running" && !(run?.status === "failed" && params.recoverFailed === true)))
        throw new Error("Task is not running. Failed tasks require explicit recoverFailed: true and user approval after reviewing worker tests.");
      const commit = integrate(state.root, run, task, path);
      const workerCommit = git(run.worktree!, "rev-parse", "HEAD");
      runs[task.id] = { ...run, status: "integrated", commit };
      persist(); update(ctx);
      let cleanupWarning = "";
      try { cleanupIntegratedTask(state.root, run, workerCommit); }
      catch (error) {
        cleanupWarning = ` Worktree/branch cleanup needs manual attention: ${String(error)}`;
        ctx.ui.notify(`Integrated ${task.id};${cleanupWarning}`, "warning");
      }
      const allDone = tasks.every((t) => runs[t.id]?.status === "integrated");
      state.verified = [];
      persist(); update(ctx);
      return { content: [{ type: "text", text: `${task.id} integrated as ${commit}.${cleanupWarning} ${allDone ? `All tasks integrated: run approved checks via plan_verify (${state.draft!.globalTests.join(", ")}), then /plan finish.` : `Next ready: ${readyTasks(tasks, runs).map((t) => t.id).join(", ") || "none"}.`}` }], details: { commit } };
    },
  });
  pi.registerTool({
    name: "plan_verify", label: "Verify integrated plan", exposure: "model-only",
    description: "Run one approved final test in the main worktree after all worker commits have been integrated.",
    parameters: Type.Object({ command: Type.String() }),
    async execute(_id, params, _signal, _update, ctx) {
      const { tasks, path, runs } = ensureDispatch();
      if (!tasks.every((t) => runs[t.id]?.status === "integrated")) throw new Error("Integrate every task before global verification.");
      if (!state.draft!.globalTests.includes(params.command)) throw new Error("Test was not included in the approved plan.");
      assertClean(state.root, path, true);
      const [program, ...args] = testArgs(params.command);
      const result = spawnSync(program, args, { cwd: state.root, encoding: "utf8", timeout: 600_000, maxBuffer: 4 * 1024 * 1024 });
      if (result.status !== 0 || result.error) throw new Error(`${params.command} failed: ${result.error ?? result.stderr}\n${result.stdout?.slice(-4000)}`);
      state.verified = [...new Set([...(state.verified ?? []), params.command])];
      persist(); update(ctx);
      return { content: [{ type: "text", text: `${params.command}: passed. ${result.stdout?.slice(-2000) ?? ""}` }], details: {} };
    },
  });
  pi.registerTool({
    name: "plan_retry_task", label: "Retry failed plan task", exposure: "model-only",
    description: "Resume a failed worker in its existing worktree without deleting work. Requires a user decision before use.",
    parameters: Type.Object({ id: Type.String() }),
    async execute(_id, params, _signal, _update, ctx) {
      const { runs } = ensureDispatch();
      const run = runs[params.id];
      if (run?.status !== "failed") throw new Error("Task has not failed.");
      if (Object.values(runs).filter((r) => r.status === "prepared" || r.status === "running").length >= 3) throw new Error("Maximum of 3 concurrent workers.");
      runs[params.id] = retryRun(run);
      persist(); update(ctx);
      const name = workerName(state.slug!, params.id, run);
      return { content: [{ type: "text", text: run.spawned ? `Use subagent_message({ name: ${JSON.stringify(name)}, message: "Resume the task in your existing worktree; preserve changes, fix the failure, run tests and report the result. Do not git commit; the orchestrator will do it." }). If the session is missing, call plan_respawn_task({ id: ${JSON.stringify(params.id)} }) to launch a replacement in the same worktree.` : `Spawn the prepared worker ${name} with cwd ${run.worktree} using subagent; the task brief is injected automatically.` }], details: {} };
    },
  });
  pi.registerTool({
    name: "plan_respawn_task", label: "Replace missing plan worker", exposure: "model-only",
    description: "After a retried worker's session is reported missing, prepare a replacement worker with a fresh name in the retained worktree. Only valid immediately after plan_retry_task on a previously spawned worker.",
    parameters: Type.Object({ id: Type.String() }),
    async execute(_id, params, _signal, _update, ctx) {
      const { tasks, runs } = ensureDispatch();
      if (!tasks.some((task) => task.id === params.id)) throw new Error(`Unknown task ${params.id}.`);
      const next = respawnRun(runs[params.id]);
      runs[params.id] = next;
      persist(); update(ctx);
      const name = workerName(state.slug!, params.id, next);
      return { content: [{ type: "text", text: `Session missing: call subagent with agent "worker", name ${JSON.stringify(name)}, cwd ${JSON.stringify(next.worktree)} and a nonempty task. The approved task brief is injected automatically. Preserve all existing worktree changes; do not git commit.` }], details: { name, cwd: next.worktree } };
    },
  });
  pi.registerTool({
    name: "plan_fail_task", label: "Mark plan task failed", exposure: "model-only", description: "Record a worker failure without integrating its changes.",
    parameters: Type.Object({ id: Type.String(), reason: Type.String() }),
    async execute(_id, params, _signal, _update, ctx) {
      const { runs } = ensureDispatch();
      if (!["prepared", "running"].includes(runs[params.id]?.status)) throw new Error("Task is not active.");
      runs[params.id] = { ...runs[params.id], status: "failed", error: params.reason };
      persist(); update(ctx);
      return { content: [{ type: "text", text: `${params.id} failed. Worktree retained for inspection. Dependent tasks remain blocked. Ask the user before retrying.` }], details: {} };
    },
  });
  pi.registerCommand("plan", {
    description: "Plan, approve or amend a draft, track, finish: /plan [approve|status|discard|finish|cancel]",
    handler: async (args, ctx) => {
      const action = args.trim().toLowerCase();
      if (action === "cancel") {
        if (state.phase === "dispatch") { ctx.ui.notify("Cannot cancel approved orchestration; preserve worker worktrees and use /plan status. Finish only after all tasks are integrated.", "warning"); return; }
        if (state.phase !== "off") stop(ctx);
        ctx.ui.notify("Plan cancelled; unapproved draft discarded.", "info");
      } else if (action === "discard") {
        if (state.phase !== "dispatch" || !state.amendment) { ctx.ui.notify("No amendment is pending.", "warning"); return; }
        state.amendment = undefined; persist(); update(ctx);
        ctx.ui.notify("Amendment discarded. Existing approved plan and worktrees remain unchanged.", "info");
      } else if (action === "finish") {
        if (state.phase !== "dispatch" || state.amendment || !state.draft?.tasks.every((t) => state.runs?.[t.id]?.status === "integrated") || !state.draft.globalTests.every((t) => state.verified?.includes(t))) { ctx.ui.notify("Tasks, global checks or an amendment remain unfinished. Use /plan status.", "warning"); return; }
        stop(ctx); ctx.ui.notify("Orchestration finished: all tasks integrated and approved checks passed.", "info");
      } else if (action === "status") {
        if (state.phase !== "dispatch") ctx.ui.notify(state.phase === "off" ? "No active plan." : "Plan en préparation ; propose un brouillon pour voir les tâches.", "info");
        else if (ctx.mode !== "tui") ctx.ui.notify(summary(), "info");
        else await scrollDocument(ctx, "Plan tasks", (width) => [
          ...table(width, false, ctx), "",
          ...state.draft!.tasks.filter((task) => state.runs?.[task.id]?.error).map((task) => `✕ ${task.id} : ${state.runs![task.id].error}`),
        ], false);
      }
      else if (action === "approve") {
        if (state.phase === "dispatch" && state.amendment) await requestAmendmentApproval(ctx);
        else if (state.phase === "planning" && state.draft) await requestApproval(ctx);
        else ctx.ui.notify("There is no draft or amendment to approve.", "warning");
      } else if (!action) {
        if (state.phase !== "off") { ctx.ui.notify(`Already in ${state.phase} mode. Use /plan status, /plan approve or /plan cancel.`, "info"); return; }
        state = { phase: "planning", root: projectRoot(ctx.cwd), previousTools: pi.getActiveTools() };
        activate(ctx); persist(); ctx.ui.notify(`Planning in ${state.root}. Inspect and ask questions before proposing a task DAG.`, "info");
      } else ctx.ui.notify("Usage: /plan [approve|status|discard|finish|cancel]", "warning");
    },
  });
  pi.on("tool_call", (event, ctx) => {
    if (state.phase === "off") return;
    if (state.phase === "planning" && PLAN_TOOLS.has(event.toolName)) return;
    if (state.phase === "dispatch" && DISPATCH_TOOLS.has(event.toolName)) {
      if (state.amendment && !new Set(["read", "ask_user_question", "plan_status", "plan_propose_amendment", "subagent_message"]).has(event.toolName))
        return { block: true, reason: "Amendment pending review. Use /plan approve or /plan discard before changing task execution." };
      if (event.toolName === "subagent_message") {
        const input = event.input as { name?: string };
        const task = state.draft?.tasks.find((t) => workerName(state.slug!, t.id, state.runs?.[t.id] ?? { status: "pending" }) === input.name);
        if (!task || state.runs?.[task.id]?.status !== "running") return { block: true, reason: "Only running plan workers may receive messages." };
        return;
      }
      if (event.toolName !== "subagent") return;
      try {
        const { tasks, runs } = ensureDispatch();
        const input = event.input as { agent?: string; name?: string; cwd?: string; task?: string };
        const task = tasks.find((t) => workerName(state.slug!, t.id, runs[t.id] ?? { status: "pending" }) === input.name);
        if (!task || input.agent !== "worker" || runs[task.id]?.status !== "prepared" || input.cwd !== runs[task.id].worktree || !input.task)
          throw new Error("Spawn only the prepared worker with its assigned name and cwd.");
        input.task = `Implement the approved task ${task.id} in ${input.cwd}.\n${taskText(task)}\n\nApproved plan context:\n${state.draft!.markdown}\n\nThe plan file may be absent from this worktree; this brief is authoritative for your task. Modify ONLY owned files, run tests and report results. Do NOT run git commit: the main-session orchestrator checks ownership and creates the commit before integration. Ask for decisions when blocked.`;
        return;
      } catch (error) { return { block: true, reason: String(error) }; }
    }
    return { block: true, reason: `Plan mode (${state.phase}) blocks ${event.toolName}. Use only approved orchestration tools.` };
  });
  pi.on("before_agent_start", (event) => {
    if (event.messageType !== "user") return;
    if (state.phase === "dispatch") return { message: { customType: "project-plan-orchestrator", display: false,
      content: `ORCHESTRATION MODE: you may propose amendments with plan_propose_amendment (new tasks and dependency updates for pending tasks only). Ask clarifying questions when needed. Never modify integrated/running/prepared tasks or edit code directly. Proposals require the user's approval before execution changes; /plan approve reopens a deferred amendment. ${state.amendment ? "An amendment is pending: do not dispatch or integrate until approved or discarded." : "Continue the approved DAG; if a new fix is needed, propose a corrective task instead of asking the user to edit files."}` } };
    if (state.phase !== "planning") return;
    return { message: { customType: "project-plan-instructions", display: false,
      content: `PLAN MODE: inspect ${state.root} read-only. Ask user questions before deciding. Do not write, run shell commands or spawn agents. Submit propose_plan with a complete Markdown design, globalTests (plain executable commands), and a DAG of explicit tasks (dependencies, non-overlapping file ownership for parallel tasks, tests). Identify contracts first, then independent workers; avoid unnecessary splitting. No file/worktree is created until approval. Stop after proposing.` } };
  });
  pi.on("agent_end", async (_event, ctx) => {
    if (state.phase !== "planning" || !reviewPending || !ctx.hasUI) return;
    reviewPending = false; await requestApproval(ctx);
  });
  pi.on("tool_result", (event, ctx) => {
    if (state.phase !== "dispatch" || event.toolName !== "subagent") return;
    const details = event.details as { status?: string; agent?: string } | undefined;
    const input = event.input as { name?: string };
    const task = state.draft?.tasks.find((t) => workerName(state.slug!, t.id, state.runs?.[t.id] ?? { status: "pending" }) === input.name);
    if (details?.status === "started" && details.agent === "worker" && task && state.runs?.[task.id]?.status === "prepared") {
      state.runs[task.id].status = "running"; state.runs[task.id].spawned = true; persist(); update(ctx);
    }
  });
  pi.on("session_start", (_event, ctx) => {
    const saved = [...ctx.sessionManager.getBranch()].reverse().find((e) => e.type === "custom" && e.customType === ENTRY);
    const data = saved?.type === "custom" ? saved.data as PlanState | undefined : undefined;
    state = data?.phase && (data.phase === "off" || data.root === projectRoot(ctx.cwd)) ? data : { phase: "off", root: "" };
    // Older single-worker drafts lack a DAG; request a fresh proposal rather than dispatching undefined tasks.
    if (state.phase === "planning" && state.draft && !Array.isArray(state.draft.tasks)) state.draft = undefined;
    if (state.phase === "dispatch" && (!state.draft || !Array.isArray(state.draft.tasks) || !state.runs)) state = { phase: "off", root: "" };
    reviewPending = false;
    if (state.phase !== "off") activate(ctx);
    else pi.setActiveTools(pi.getActiveTools().filter((name) => name !== "propose_plan" && !name.startsWith("plan_")));
    update(ctx);
  });
}
