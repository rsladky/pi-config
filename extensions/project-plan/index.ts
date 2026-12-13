import { accessSync, existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync, constants } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { getMarkdownTheme, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Markdown, matchesKey, replaceControlCharacters, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { formatPlanTable, planRows, type PlanRow } from "./display.ts";
import { planSlug, purposeFilename, unusedPlanPath } from "./plan-files.ts";
import { amendTasks, assertClean, allowGlobalFastCoder, cleanupIntegratedTask, conflictPreflight, deepSeekRole, fallbackRole, fallbackRun, freezeTaskRoles, git, integrate, prepare, readyTasks, recoverySnapshot, regionError, requireRoleInfo, runRole, validateTasks, FALLBACK_LABELS, REGION_ERROR, TASK_TYPES, type DependencyChange, type Task, type TaskRun, retryRun, respawnRun, workerName } from "./workflow.ts";

type Phase = "off" | "planning" | "dispatch";
type PlanState = {
  phase: Phase; root: string;
  draft?: { filename: string; markdown: string; tasks: Task[]; globalTests: string[] };
  path?: string; previousTools?: string[]; approvedHash?: string;
  approvedFiles?: { path: string; hash: string }[];
  amendment?: { filename: string; markdown: string; tasks: Task[]; reason: string; baseHash: string };
  revision?: number; runs?: Record<string, TaskRun>; slug?: string; verified?: string[]; failedChecks?: string[];
  resolver?: string;
};
const ENTRY = "project-plan-state";
const AUDIT = "project-plan-audit";
const NOTES_TOOL = "plan_notes";
const PLAN_TOOLS = new Set(["read", "grep", "find", "ls", "ask_user_question", "web_fetch", "web_search", "propose_plan", "plan_resolve_conflicts", "subagent"]);
const DISPATCH_TOOLS = new Set(["read", "ask_user_question", "subagent", "subagent_message", "subagent_cancel", "plan_prepare_task", "plan_integrate_task", "plan_recover_task", "plan_fail_task", "plan_retry_task", "plan_respawn_task", "plan_verify", "plan_status", "plan_propose_amendment"]);
const roleField = Type.Optional(Type.Union(TASK_TYPES.map((type) => Type.Literal(type))));
const taskSchema = Type.Object({ id: Type.String(), title: Type.String(), description: Type.String(), dependsOn: Type.Array(Type.String()), files: Type.Array(Type.String()), tests: Type.Array(Type.String()), type: roleField, complexity: Type.Optional(Type.Union([Type.Literal("simple"), Type.Literal("standard"), Type.Literal("complex")])), reason: Type.Optional(Type.String()), allowNoChanges: Type.Optional(Type.Boolean()) });
const reportedTests = Type.Optional(Type.Array(Type.Object({
  command: Type.String(), outcome: Type.Union([Type.Literal("passed"), Type.Literal("failed"), Type.Literal("not-run")]), detail: Type.Optional(Type.String()),
})));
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
function wrapText(text: string, width: number): string[] {
  return text.split(/\r?\n/).flatMap((line) => wrapTextWithAnsi(replaceControlCharacters(line), width));
}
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
  const fallback = fallbackRole(task.role);
  const role = `${task.role ?? "worker"}${fallback ? ` — repli approuvé si la région bloque : ${fallback} (${FALLBACK_LABELS[fallback]})` : ""}${task.roleNote ? ` — ${task.roleNote}` : ""}`;
  return `### ${task.id} — ${task.title}\n- Dépendances : ${task.dependsOn.join(", ") || "aucune"}\n- Fichiers réservés : ${task.files.join(", ") || "aucun"}${task.type ? `\n- Tâche ${task.type}${task.complexity ? ` (${task.complexity})` : ""} — ${task.reason}` : ""}\n- Rôle approuvé : ${role}\n- Travail : ${task.description}\n- Vérification : ${task.tests.join(" ; ")}${task.allowNoChanges === true ? "\n- Réussite sans modification autorisée." : ""}`;
}
/** Roles that may only receive a public question; their brief never contains a local path. */
const WEB_ROLES = new Set(["researcher", "researcher-regional"]);
/** Role-specific instructions appended to every worker brief; ownership stays enforced by integration. */
function roleBrief(role: string, files: string[]): string {
  switch (role) {
    case "tester": return `\nYou are a tester: verify this is your assigned worktree, then write and run tests ONLY in the approved test files: ${JSON.stringify(files)}. Never change product code.`;
    case "scout": return "\nYou are a scout: read-only. Do not edit files or run shell commands; report findings with file paths and line numbers. Completing with no changes is expected.";
    case "researcher":
    case "researcher-regional": return "\nYou are a researcher (web only): answer the public question in this brief only. Never include local file paths, private code, or credentials in your web requests; keep every query public. Completing with no changes is expected.";
    case "debugger": return "\nYou are a debugger: reproduce the defect, isolate the cause with evidence, and modify files only as this task directs.";
    case "fast-coder": return "\nModel decision: the user approved this plan assigning fast-coder (DeepSeek) to this task. That approval is the project's explicit decision permitting this model; do not re-ask for permission.";
    default: return "";
  }
}
/** One shared worker brief: task, owned paths, useful dependencies and checks — never the full plan Markdown. */
function taskBrief(task: Task, role: string, cwd?: string): string {
  const location = WEB_ROLES.has(role) ? "" : ` in ${cwd}`;
  return `${task.allowNoChanges === true ? "Verify" : "Implement"} the approved task ${task.id} (${task.title}) as agent ${role}${location}.\n${taskText(task)}${roleBrief(role, task.files)}\nYou own only the listed files. Run the task checks. Do NOT git commit: the main-session orchestrator will verify ownership and create the commit on integration. If blocked, ask the orchestrator instead of making unrelated changes.`;
}

export default function projectPlan(pi: ExtensionAPI) {
  let state: PlanState = { phase: "off", root: "" };
  let reviewPending = false;
  let preflightReview = false;
  let resolverCall: { parent: string; input: { agent: string; name: string; cwd: string; task: string } } | undefined;
  let recoveryReview = false;
  const persist = () => pi.appendEntry(ENTRY, structuredClone(state));
  function planningPreflight() {
    if (state.resolver) throw new Error(`Conflict worker ${state.resolver} is still running. Wait for its result before proposing a plan.`);
    git(state.root, "rev-parse", "--verify", "HEAD");
    try { assertClean(state.root, undefined, true); }
    catch (error) {
      const conflicts = git(state.root, "diff", "--name-only", "--diff-filter=U");
      if (conflicts) throw new Error(`Unresolved Git conflicts in ${state.root}: ${conflicts}. Call plan_resolve_conflicts to offer a worker before proposing the plan.`);
      throw error;
    }
  }
  function runNote(run?: TaskRun): string {
    if (run?.status === "failed") return ` — ${run.error ?? "cause inconnue"}. Récupération : plan_recover_task.`;
    return run?.noCommit ? ` — ${run.noCommit}` : "";
  }
  /** DeepSeek role the project config now excludes. Fail-safe: an unreadable or malformed config refuses it. */
  function excludedRole(role?: string): boolean { return deepSeekRole(role) && !allowGlobalFastCoder(state.root); }
  function exclusionMessage(taskId: string, role: string): string {
    const fallback = fallbackRole(role);
    return `Project .pi/project-plan.json excludes DeepSeek (${role}). ${fallback
      ? `Record the block with plan_fail_task({ id: ${JSON.stringify(taskId)}, reason: ${JSON.stringify(REGION_ERROR)} }) then the first plan_retry_task uses the approved fallback ${fallback} in the same worktree.`
      : "No approved fallback exists for this role; ask the user."} The assigned role and task state stay unchanged.`;
  }
  function roleLabel(task: Task, run?: TaskRun): string {
    const role = task.role ?? "worker";
    const fallback = fallbackRole(role);
    const switched = run?.role && run.role !== role ? ` ‹run ${run.role}${run.fallbackUsed ? " repli" : ""}›` : "";
    return `${role}${fallback ? ` (repli ${fallback})` : ""}${switched}${task.roleNote ? ` (${task.roleNote})` : ""}`;
  }
  function summary(): string {
    if (!state.draft) return "No active plan.";
    const tasks = state.draft.tasks;
    const runs = state.runs ?? {};
    return tasks.map((task) => `${task.id}: ${runs[task.id]?.status ?? "pending"} (after ${task.dependsOn.join(", ") || "start"})${runNote(runs[task.id])} · ${roleLabel(task, runs[task.id])}${task.type ? ` ${task.type}${task.complexity ? `/${task.complexity}` : ""} — ${task.reason}` : ""}`).join("\n") +
      (state.amendment ? "\nAmendment pending user approval: execution paused." : "") +
      `\nReady: ${readyTasks(tasks, runs).map((t) => t.id).join(", ") || "none"}` +
      `\nGlobal checks: ${(state.verified ?? []).length}/${state.draft.globalTests?.length ?? 0}`;
  }
  function table(width: number, compact: boolean, ctx: ExtensionContext): string[] {
    const tasks = state.draft?.tasks ?? [];
    const runs = state.runs ?? {};
    const rows = planRows(tasks, runs);
    const color: Record<PlanRow["state"], "success" | "accent" | "warning" | "error" | "muted"> = {
      integrated: "success", running: "accent", prepared: "accent", failed: "error", ready: "warning", blocked: "muted",
    };
    const theme = ctx.ui.theme;
    const checks = state.draft?.globalTests ?? [];
    const validations = state.failedChecks?.length ? "failed"
      : checks.length > 0 && checks.every((check) => state.verified?.includes(check)) ? "integrated" : "blocked";
    return formatPlanTable(rows, width, {
      measure: visibleWidth, truncate: (value, max) => truncateToWidth(value, max, "…"),
      style: (status, label) => theme.fg(color[status], label),
    }, compact, validations);
  }
  function update(ctx: ExtensionContext) {
    // No plan badge: the session itself shows where the plan stands. The footer
    // and the right-aligned slot above the prompt stay free for other statuses.
    ctx.ui.setStatus("project-plan", undefined);
    ctx.ui.setWidget("project-plan-status", undefined);
    ctx.ui.setWidget("project-plan", state.phase === "dispatch" ? (_tui, _theme) => ({
      render: (width: number) => table(width, true, ctx), invalidate() {},
    }) : undefined);
  }
  function setToolsWithNotes(names: Iterable<string>) {
    const registered = new Set(pi.getAllTools().map((tool) => tool.name));
    pi.setActiveTools([...new Set([...names, NOTES_TOOL])].filter((name) => registered.has(name)));
  }
  function activate(ctx: ExtensionContext) {
    setToolsWithNotes(state.phase === "planning" ? PLAN_TOOLS : DISPATCH_TOOLS);
    update(ctx);
  }
  function stop(ctx: ExtensionContext) {
    const previous = state.previousTools ?? [];
    state = { phase: "off", root: "" };
    reviewPending = false;
    setToolsWithNotes(previous);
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
      planningPreflight();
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
    pi.sendUserMessage(`Plan approved at ${path}. You are the orchestrator, not a coder. Call plan_status; prepare each ready task with plan_prepare_task, then spawn its worker with the exact returned agent, name, cwd and task. Each task's approved agent role is frozen; never change it or pass a model override. If a spawn is blocked by region or project policy, only the extension's plan_retry_task may switch to the fallback that the plan already shows, once; never choose another agent yourself. Up to 3 workers may run concurrently. On each completion inspect the worker's result, integrate using plan_integrate_task only if successful, then release newly ready tasks. Use plan_fail_task for worker failures, recording known test outcomes. If integration already marked a task failed, do not mark it again; use plan_status, and offer plan_recover_task when appropriate. After two failed attempts on a task you may not switch its agent yourself: propose an amendment or ask the user to approve a recovery instead. Never use bash/write/edit in this session.`, { deliverAs: "followUp" });
  }
  async function scrollDocument(
    ctx: ExtensionContext, title: string, body: (width: number) => readonly string[],
    actions: boolean, rejectLabel = "Keep planning",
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
          const help = actions ? `[A] Approve   [P] ${rejectLabel}   [Esc] Later` : "[Esc] Close";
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
    try { planningPreflight(); }
    catch (error) { ctx.ui.notify(String(error), "warning"); return; }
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
      state.failedChecks = undefined;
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
      addTasks: Type.Array(taskSchema),
      dependencyChanges: Type.Array(Type.Object({ id: Type.String(), dependsOn: Type.Array(Type.String()) })),
    }),
    async execute(_id, params, _signal, _update, ctx) {
      const { tasks, runs } = ensureDispatch();
      if (!params.reason.trim()) throw new Error("Explain why this amendment is necessary.");
      requireRoleInfo(params.addTasks);
      const added = freezeTaskRoles(params.addTasks, allowGlobalFastCoder(state.root));
      const amended = amendTasks(tasks, runs, added, params.dependencyChanges as DependencyChange[]);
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
      tasks: Type.Array(taskSchema),
      globalTests: Type.Array(Type.String(), { minItems: 1 }),
    }),
    async execute(_id, params, _signal, _update, ctx) {
      if (state.phase !== "planning") throw new Error("Enter /plan first.");
      planningPreflight();
      const content = params.markdown.trim();
      if (!content.startsWith("#")) throw new Error("Markdown plan must begin with a heading.");
      const decisions = content.match(/^##\s+(?:Open decisions|Open questions|Unresolved questions)\s*\n([\s\S]*?)(?=^##\s|$(?![\s\S]))/im)?.[1]?.trim();
      if (decisions && !/^(?:[-*]\s*)?(?:none\b|n\/a\b|no open (?:decisions|questions)\b)/i.test(decisions)) throw new Error("Resolve open decisions before proposing.");
      validateTasks(params.tasks);
      requireRoleInfo(params.tasks);
      const tasks = freezeTaskRoles(params.tasks, allowGlobalFastCoder(state.root));
      if (!params.globalTests.length) throw new Error("Provide at least one global verification command.");
      params.globalTests.forEach(testArgs);
      const filename = purposeFilename(params.purpose);
      const markdown = `${content}\n\n## Execution DAG (approved scope)\n\n${tasks.map(taskText).join("\n\n")}\n\n## Final verification\n\n${params.globalTests.map((test) => `- \`${test}\``).join("\n")}\n`;
      state.draft = { filename, markdown, tasks, globalTests: params.globalTests };
      reviewPending = true;
      persist(); update(ctx);
      return { content: [{ type: "text", text: `Draft ${filename}: ${params.tasks.length} tasks, ready for review. No file created. Stop and wait for approval.` }], details: { filename } };
    },
  });
  pi.registerTool({
    name: "plan_resolve_conflicts", label: "Resolve Git conflicts before planning", exposure: "model-only", executionMode: "sequential",
    description: "When unresolved Git conflicts block planning, offer the user a worker scoped to those conflicts. Wait for its result and user review before planning again. Does not commit or finalize the Git operation.",
    reachesTools: () => ["subagent"], parameters: Type.Object({}),
    async execute(id, _params, signal, _update, ctx) {
      if (state.phase !== "planning") throw new Error("This preflight is available only in /plan planning mode.");
      if (state.resolver || preflightReview) throw new Error("A conflict worker or review is already active.");
      if (!ctx.hasUI || ctx.mode !== "tui") throw new Error("Review Git conflict resolution in the interactive Pi terminal.");
      if (!ctx.tools.some((tool) => tool.name === "subagent")) throw new Error("The subagent tool is required for conflict resolution.");
      const current = state;
      const before = conflictPreflight(current.root);
      if (!before) throw new Error("No unmerged Git paths. Do not delegate ordinary local changes or worktree/branch collisions to a conflict worker.");
      const review = [
        `Dépôt : ${current.root}`, `Opération Git : ${before.marker ?? "index non fusionné"}`, "Fichiers en conflit :",
        ...before.files.map((file) => JSON.stringify(file)), "",
        "Approuver = lancer un worker dans ce worktree, uniquement pour résoudre et indexer les chemins listés.",
        "Le worker ne doit ni valider ni terminer l’opération Git. Vous devrez vérifier le résultat et terminer l’opération avant une nouvelle proposition de plan.",
      ];
      preflightReview = true;
      try {
        const choice = await scrollDocument(ctx, "Prévol Git · conflits avant plan", (width) => review.flatMap((line) => wrapText(line, width)), true, "Refuse");
        if (choice !== "approve" || signal?.aborted) return { content: [{ type: "text", text: "Conflict worker not approved. No changes made; do not propose the plan yet." }], details: {} };
        if (state !== current || conflictPreflight(current.root)?.fingerprint !== before.fingerprint)
          throw new Error("Git state changed during review; review again before spawning a worker.");
        const name = `plan-conflicts-${randomUUID().slice(0, 8)}`;
        const input = { agent: "debugger", name, cwd: current.root, task:
          `You are the debugger for pre-existing Git conflicts in ${current.root} (the existing main worktree, not an isolated worktree). Resolve ONLY these unmerged paths: ${JSON.stringify(before.files)}. Read the repo instructions. Preserve other staged, unstaged and untracked work. Resolve and stage only the approved paths with literal pathspecs. Never commit, start or continue/abort a Git operation, reset, change branches or push. If a safe resolution is ambiguous, stop and report it. Report remaining unmerged paths and actual tests (passed, failed or not run). The user will review and finalize Git.` };
        resolverCall = { parent: id, input };
        current.resolver = name;
        persist(); update(ctx);
        let launched = false;
        try {
          const { result, isError } = await ctx.executeTool("subagent", input, { signal });
          launched = !isError && result.details?.status === "started";
          if (!launched) return { ...result, isError: true };
          current.draft = undefined;
          reviewPending = false;
          persist(); update(ctx);
          pi.appendEntry(AUDIT, { action: "conflict worker", decision: "approved", root: current.root, name, files: before.files, fingerprint: before.fingerprint });
          return { content: [{ type: "text", text: `${name} launched. Wait for the worker result. Ask the user to review and finalize Git; propose a fresh plan only after preflight is clean.` }], details: { name } };
        } finally {
          resolverCall = undefined;
          if (!launched && state === current && current.resolver === name) { current.resolver = undefined; persist(); update(ctx); }
        }
      } finally { preflightReview = false; }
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
      const frozen = task.role ?? "worker";
      // Project already excludes DeepSeek: take the approved fallback before any worktree or spawn.
      const role = excludedRole(frozen) ? fallbackRole(frozen)! : frozen;
      const run = prepare(state.root, state.slug!, task, path);
      runs[task.id] = { ...run, role };
      persist(); update(ctx);
      const name = workerName(state.slug!, task.id, run);
      const prompt = taskBrief(task, role, run.worktree);
      const fallback = fallbackRole(role);
      return { content: [{ type: "text", text: `Call subagent with exactly: ${JSON.stringify({ agent: role, name, cwd: run.worktree, task: prompt })}${fallback ? ` Approved regional fallback: ${fallback}.` : ""}` }], details: { name, cwd: run.worktree, agent: role, ...(fallback ? { fallback } : {}) } };
    },
  });
  pi.registerTool({
    name: "plan_integrate_task", label: "Integrate plan task", exposure: "model-only",
    description: "Call only after reviewing a successful worker result. Integrate owned changes, or complete an explicitly allowed verification without a commit. Report tests as actually run. Failed tasks require plan_recover_task.",
    parameters: Type.Object({ id: Type.String(), tests: reportedTests }, { additionalProperties: false }),
    async execute(_id, params, _signal, _update, ctx) {
      const { tasks, runs } = ensureDispatch();
      const task = tasks.find((t) => t.id === params.id), run = runs[params.id];
      if (!task || run?.status !== "running") throw new Error("Task is not running. For a failed task use plan_recover_task.");
      return finishTask(ctx, task, { ...run, tests: params.tests });
    },
  });
  function finishTask(ctx: ExtensionContext, task: Task, run: TaskRun, approval?: { fingerprint: string; reason: string; at: string; plan?: string; mode: "verification" | "integration" }) {
    const { tasks, path, runs } = ensureDispatch();
    let commit: string | undefined;
    try {
      if (!approval && run.tests?.some((test) => test.outcome === "failed")) throw new Error("Worker reported failing tests; record a failure rather than a success.");
      commit = integrate(state.root, run, task, path, approval?.mode);
    } catch (error) {
      const cause = error instanceof Error ? error.message : String(error);
      if (!approval) runs[task.id] = { ...run, status: "failed", error: cause };
      pi.appendEntry(AUDIT, { id: task.id, plan: state.path, from: run.status, to: "failed", tests: run.tests, error: cause,
        ...(approval ? { ...approval, decision: "approved", outcome: "integration failed", failure: run.error } : {}) });
      persist(); update(ctx);
      throw new Error(`${cause} Task ${task.id} remains failed; worktree retained.`);
    }
    const noCommit = commit ? undefined : "validée sans commit";
    runs[task.id] = { ...run, status: "integrated", error: undefined, commit, noCommit };
    pi.appendEntry(AUDIT, { id: task.id, plan: state.path, from: run.status, to: "integrated", commit, outcome: noCommit ?? "integrated", tests: run.tests,
      ...(approval ? { ...approval, decision: "approved", failure: run.error } : { reason: "Worker success reviewed by orchestrator" }) });
    state.verified = [];
    state.failedChecks = undefined;
    persist(); update(ctx);
    let cleanupWarning = "";
    try { cleanupIntegratedTask(state.root, run, git(run.worktree!, "rev-parse", "HEAD")); }
    catch (error) {
      cleanupWarning = ` Worktree/branch cleanup needs manual attention: ${String(error)}`;
      ctx.ui.notify(`Completed ${task.id};${cleanupWarning}`, "warning");
    }
    const allDone = tasks.every((t) => runs[t.id]?.status === "integrated");
    return { content: [{ type: "text" as const, text: `${task.id}: ${noCommit ?? `integrated as ${commit}`}.${cleanupWarning} ${allDone ? `All tasks complete: run approved checks via plan_verify (${state.draft!.globalTests.join(", ")}), then /plan finish.` : `Next ready: ${readyTasks(tasks, runs).map((t) => t.id).join(", ") || "none"}.`}` }], details: { commit, noCommit } };
  }
  pi.registerTool({
    name: "plan_recover_task", label: "Review failed task recovery", exposure: "model-only", executionMode: "sequential",
    description: "Ask the user to recover a failed task in its retained worktree. Supply the recovery reason and any known worker test results (do not guess). Only the Pi approval prompt authorizes integration or verification without a commit.",
    parameters: Type.Object({ id: Type.String(), reason: Type.String(), tests: reportedTests }),
    async execute(_id, params, signal, _update, ctx) {
      const { tasks, path, runs } = ensureDispatch();
      if (state.amendment) throw new Error("Resolve the pending amendment before recovery.");
      if (!ctx.hasUI || ctx.mode !== "tui") throw new Error("Recover failed tasks in the interactive Pi terminal.");
      if (recoveryReview) throw new Error("Another recovery is already under review.");
      const task = tasks.find((t) => t.id === params.id), run = runs[params.id];
      if (!task || run?.status !== "failed") throw new Error("Only a failed task can be recovered.");
      const reason = params.reason.trim();
      if (!reason) throw new Error("A recovery reason is required.");
      const before = recoverySnapshot(state.root, run, task, path);
      const reviewedState = state, plan = state.path, hash = state.approvedHash;
      const testLines = [
        ...(run.tests ?? []).map((t) => `Enregistré : ${t.command} — ${t.outcome}${t.detail ? ` (${t.detail})` : ""}`),
        ...(params.tests ?? []).map((t) => `Rapport complémentaire : ${t.command} — ${t.outcome}${t.detail ? ` (${t.detail})` : ""}`),
        ...task.tests.filter((command) => ![...(run.tests ?? []), ...(params.tests ?? [])].some((t) => t.command === command)).map((command) => `${command} — résultat inconnu`),
      ];
      const review = [
        `Tâche : ${task.id} — ${task.title}`, `Cause de l’échec : ${run.error ?? "inconnue"}`, `Motif : ${reason}`, "",
        `Worktree : ${before.worker}`, `Branche : ${run.branch} @ ${before.head}`, `État présenté : ${before.fingerprint}`,
        ...(before.status.length ? before.status : ["Aucune modification dans l’index ou le worktree."]),
        `Fichiers des commits du worker : ${before.changed.map((file) => JSON.stringify(file)).join(", ") || "aucun"}`,
        "", "Tests connus (rapportés, non réexécutés) :", ...testLines, "",
        before.noChanges ? "Approuver = accepter le résultat de vérification. La tâche sera validée sans commit ; ceci ne signifie pas que les tests ont réussi."
          : "Approuver = tenter l’intégration Git normale. Les fichiers hors périmètre et les conflits restent bloquants.",
      ];
      let choice: Awaited<ReturnType<typeof scrollDocument>>;
      recoveryReview = true;
      try { choice = await scrollDocument(ctx, `Récupération · ${task.id}`, (width) => review.flatMap((line) => wrapText(line, width)), true, "Refuse"); }
      finally { recoveryReview = false; }
      const approval = { plan, fingerprint: before.fingerprint, reason, at: new Date().toISOString(), mode: before.noChanges ? "verification" as const : "integration" as const };
      const record = { id: task.id, from: "failed", to: "failed", ...approval, failure: run.error };
      if (choice !== "approve" || signal?.aborted) {
        pi.appendEntry(AUDIT, { ...record, decision: "not approved" });
        return { content: [{ type: "text", text: `${task.id}: recovery not approved; no changes made.` }], details: { approved: false } };
      }
      try {
        const current = ensureDispatch();
        if (state !== reviewedState || state.approvedHash !== hash || state.amendment || current.runs[task.id] !== run ||
            recoverySnapshot(state.root, run, task, current.path).fingerprint !== before.fingerprint)
          throw new Error("State changed during review.");
      } catch (error) {
        pi.appendEntry(AUDIT, { ...record, decision: "approved", outcome: "stale", error: String(error) });
        throw new Error(`${task.id}: recovery approval is stale; review again. ${String(error)}`);
      }
      return finishTask(ctx, task, { ...run, tests: [...(run.tests ?? []), ...(params.tests ?? [])] }, approval);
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
      if (result.status !== 0 || result.error) {
        state.verified = state.verified?.filter((check) => check !== params.command);
        state.failedChecks = [...new Set([...(state.failedChecks ?? []), params.command])];
        persist(); update(ctx);
        throw new Error(`${params.command} failed: ${result.error ?? result.stderr}\n${result.stdout?.slice(-4000)}`);
      }
      state.failedChecks = state.failedChecks?.filter((check) => check !== params.command);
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
      const { tasks, runs } = ensureDispatch();
      const run = runs[params.id];
      if (run?.status !== "failed") throw new Error("Task has not failed.");
      const task = tasks.find((t) => t.id === params.id);
      const role = runRole(task, run);
      if (Object.values(runs).filter((r) => r.status === "prepared" || r.status === "running").length >= 3) throw new Error("Maximum of 3 concurrent workers.");
      const fallback = fallbackRole(role);
      // Region block or a project exclusion discovered after approval: the first retry takes
      // the fallback that the approved plan displays. Other failures keep the same role.
      if (fallback && !run.fallbackUsed && (regionError(run.error) || excludedRole(role))) {
        const next = fallbackRun(run, fallback);
        runs[params.id] = next;
        pi.appendEntry(AUDIT, { id: params.id, plan: state.path, from: "failed", to: next.status, cause: regionError(run.error) ? REGION_ERROR : "project excludes DeepSeek", role, fallback });
        persist(); update(ctx);
        const name = workerName(state.slug!, params.id, next);
        return { content: [{ type: "text", text: `Regional fallback: call subagent with agent ${JSON.stringify(fallback)}, name ${JSON.stringify(name)}, cwd ${JSON.stringify(next.worktree)} and a nonempty task; the approved brief is injected automatically. Same worktree and files, new session — do not resume the blocked ${JSON.stringify(role)} session. Only one fallback per task.` }], details: { name, cwd: next.worktree, agent: fallback, fallbackFrom: role } };
      }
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
      const task = tasks.find((t) => t.id === params.id);
      if (!task) throw new Error(`Unknown task ${params.id}.`);
      const role = runRole(task, runs[params.id]);
      if (excludedRole(role)) throw new Error(exclusionMessage(params.id, role));
      const next = respawnRun(runs[params.id]);
      runs[params.id] = { ...next, role };
      persist(); update(ctx);
      const name = workerName(state.slug!, params.id, next);
      return { content: [{ type: "text", text: `Session missing: call subagent with agent ${JSON.stringify(role)}, name ${JSON.stringify(name)}, cwd ${JSON.stringify(next.worktree)} and a nonempty task. The approved task brief is injected automatically. Preserve all existing worktree changes; do not git commit.` }], details: { name, cwd: next.worktree, agent: role } };
    },
  });
  pi.registerTool({
    name: "plan_fail_task", label: "Mark plan task failed", exposure: "model-only", description: "Record a worker failure without integrating its changes.",
    parameters: Type.Object({ id: Type.String(), reason: Type.String(), tests: reportedTests }),
    async execute(_id, params, _signal, _update, ctx) {
      const { runs } = ensureDispatch();
      const run = runs[params.id];
      if (run?.status !== "prepared" && run?.status !== "running") throw new Error("Task is not active.");
      if (!params.reason.trim()) throw new Error("Provide the worker failure reason.");
      runs[params.id] = { ...run, status: "failed", error: params.reason, tests: params.tests };
      pi.appendEntry(AUDIT, { id: params.id, plan: state.path, from: run.status, to: "failed", reason: params.reason, tests: params.tests });
      persist(); update(ctx);
      return { content: [{ type: "text", text: `${params.id} failed. Worktree retained for inspection. Dependent tasks remain blocked. Ask the user before retrying.` }], details: {} };
    },
  });
  pi.registerCommand("plan", {
    description: "Plan, approve or amend a draft, track, finish: /plan [approve|status|discard|finish|cancel]",
    handler: async (args, ctx) => {
      const action = args.trim().toLowerCase();
      if (action === "cancel") {
        if (state.phase === "dispatch" || state.resolver) { ctx.ui.notify("Cannot cancel approved orchestration or an active conflict worker. Preserve worktrees and use /plan status.", "warning"); return; }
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
        if (state.phase !== "dispatch") ctx.ui.notify(state.resolver ? `Conflict worker ${state.resolver} is running.` : state.phase === "off" ? "No active plan." : "Plan en préparation ; propose un brouillon pour voir les tâches.", "info");
        else if (ctx.mode !== "tui") ctx.ui.notify(summary(), "info");
        else await scrollDocument(ctx, "Plan tasks", (width) => [
          ...table(width, false, ctx), "",
          ...state.draft!.tasks.flatMap((task) => {
            const note = runNote(state.runs?.[task.id]);
            const meta = task.type
              ? `${task.id} · rôle ${roleLabel(task, state.runs?.[task.id])} · ${task.type}${task.complexity ? `/${task.complexity}` : ""} — ${task.reason}`
              : `${task.id} · rôle ${roleLabel(task, state.runs?.[task.id])} (plan approuvé sans types de tâche)`;
            return [...(note ? wrapText(`${task.id}${note}`, width) : []), ...wrapText(meta, width)];
          }),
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
        try { planningPreflight(); }
        catch (error) { ctx.ui.notify(String(error), "warning"); }
      } else ctx.ui.notify("Usage: /plan [approve|status|discard|finish|cancel]", "warning");
    },
  });
  pi.on("tool_call", (event, ctx) => {
    if (state.phase === "off" || event.toolName === NOTES_TOOL) return;
    if (state.phase === "planning" && PLAN_TOOLS.has(event.toolName)) {
      if (event.toolName !== "subagent") return;
      const approved = resolverCall;
      if (approved && event.parentToolCallId === approved.parent && Object.keys(event.input).length === 4 &&
          Object.entries(approved.input).every(([key, value]) => event.input[key] === value)) return;
      return { block: true, reason: "Only the user-approved conflict preflight can spawn a worker before plan approval." };
    }
    if (state.phase === "dispatch" && DISPATCH_TOOLS.has(event.toolName)) {
      if (state.amendment && !new Set(["read", "ask_user_question", "plan_status", "plan_propose_amendment", "subagent_message"]).has(event.toolName))
        return { block: true, reason: "Amendment pending review. Use /plan approve or /plan discard before changing task execution." };
      if (event.toolName === "subagent_message" || event.toolName === "subagent_cancel") {
        const input = event.input as { name?: string };
        const task = state.draft?.tasks.find((t) => workerName(state.slug!, t.id, state.runs?.[t.id] ?? { status: "pending" }) === input.name);
        if (!task || state.runs?.[task.id]?.status !== "running") return { block: true, reason: "Only running plan workers may receive messages or be cancelled." };
        return;
      }
      if (event.toolName !== "subagent") return;
      try {
        const { tasks, runs } = ensureDispatch();
        const input = event.input as { agent?: string; name?: string; cwd?: string; task?: string; model?: string };
        const task = tasks.find((t) => workerName(state.slug!, t.id, runs[t.id] ?? { status: "pending" }) === input.name);
        const role = runRole(task, task ? runs[task.id] : undefined);
        if (!task || input.agent !== role || runs[task.id]?.status !== "prepared" || input.cwd !== runs[task.id].worktree || !input.task)
          throw new Error(`Spawn only the prepared worker for ${task?.id ?? "unknown"} with its frozen approved agent ${JSON.stringify(role)}, assigned name and cwd.`);
        if (input.model !== undefined) throw new Error("Model overrides are refused: the approved plan freezes each worker's agent and model. Retry the same role instead.");
        if (excludedRole(role)) throw new Error(exclusionMessage(task.id, role));
        input.task = taskBrief(task, role, input.cwd);
        return;
      } catch (error) { return { block: true, reason: String(error) }; }
    }
    return { block: true, reason: `Plan mode (${state.phase}) blocks ${event.toolName}. Use only approved orchestration tools.` };
  });
  pi.on("before_agent_start", (event) => {
    if (state.phase === "dispatch" && event.messageType === "user") return { message: { customType: "project-plan-orchestrator", display: false,
      content: `ORCHESTRATION MODE: you may propose amendments with plan_propose_amendment (new tasks and dependency updates for pending tasks only). Ask clarifying questions when needed. Never modify integrated/running/prepared tasks or edit code directly. At the user's request, use plan_notes to edit the local .agents/notes.md notebook, even while an amendment is pending. Notes are discussion, not approved scope. Proposals require the user's approval before execution changes; /plan approve reopens a deferred amendment. ${state.amendment ? "An amendment is pending: do not dispatch or integrate until approved or discarded." : "Continue the approved DAG; if a new fix is needed, propose a corrective task instead of asking the user to edit files."}` } };
    if (state.phase !== "planning") return;
    let blocker = "";
    try { planningPreflight(); } catch (error) { blocker = ` Git preflight blocks the proposal: ${String(error)}`; }
    return { message: { customType: "project-plan-instructions", display: false,
      content: `PLAN MODE: inspect ${state.root} read-only. Ask user questions before deciding. The only editing exception is plan_notes for the local .agents/notes.md notebook, when the user asks to collaborate there. Treat notes as discussion, not approved scope. Do not write other files, run shell commands or spawn agents directly. If Git has unmerged paths, call plan_resolve_conflicts before proposing a plan and wait for the user to finalize Git after the worker reports back. Ordinary dirty files are not conflicts. Submit propose_plan with a complete Markdown design, globalTests (plain executable commands), and a DAG of explicit tasks (dependencies, non-overlapping file ownership for parallel tasks, tests). For every task declare its type (implementation, diagnostic, test, exploration, research), a complexity (simple, standard or complex; required for every new task and kept for future metrics) and a short reason: the extension, not you, assigns the agent role (implementation → fast-coder/coder/complex-coder by complexity, diagnostic → debugger, test → tester, exploration → scout, research → researcher); never decide a role from a task title. Exploration and research tasks own no files and may succeed with no changes; test tasks own exactly their approved test files. Write research tasks as a public question only: no private code, local paths or project data may reach the web. Use allowNoChanges: true for verification tasks that may succeed without changes; use files: [] for read-only checks. No plan file or plan worktree is created until approval. Stop after proposing.${blocker}` } };
  });
  pi.on("agent_end", async (_event, ctx) => {
    if (state.phase !== "planning" || !reviewPending || !ctx.hasUI) return;
    reviewPending = false; await requestApproval(ctx);
  });
  pi.on("message_end", (event, ctx) => {
    const message = event.message;
    if (message.role !== "custom" || message.customType !== "subagent_result") return;
    const details = message.details as { name?: string; errorMessage?: string; status?: string } | undefined;
    if (state.resolver && details?.name === state.resolver) {
      state.resolver = undefined; persist(); update(ctx);
      ctx.ui.notify("Conflict worker finished. Review its result and finalize the Git operation before proposing a plan.", "info");
      return;
    }
    if (state.phase !== "dispatch" || !state.draft || !state.runs || !details?.name) return;
    // Only structured runner metadata can trigger an automatic state change.
    const regionBlocked = regionError(details.errorMessage);
    const reason = regionBlocked ? REGION_ERROR
      : details.status === "timeout" ? "Worker timed out; worktree retained."
      : details.status === "cancelled" ? "Worker cancelled; worktree retained."
      : undefined;
    if (!reason) return;
    const task = state.draft.tasks.find((t) => workerName(state.slug!, t.id, state.runs![t.id] ?? { status: "pending" }) === details.name);
    const run = task ? state.runs![task.id] : undefined;
    if (!task || !run || (run.status !== "prepared" && run.status !== "running")) return;
    state.runs![task.id] = { ...run, status: "failed", error: reason };
    pi.appendEntry(AUDIT, { id: task.id, plan: state.path, from: run.status, to: "failed", reason, role: runRole(task, run) });
    persist(); update(ctx);
    const fallback = regionBlocked ? fallbackRole(runRole(task, run)) : undefined;
    ctx.ui.notify(`${task.id}: ${regionBlocked ? (fallback ? `regional block; the first plan_retry_task uses the approved fallback ${fallback}.` : "regional block; no approved fallback.") : reason}`, "warning");
  });
  pi.on("tool_result", (event, ctx) => {
    if (state.phase !== "dispatch" || event.toolName !== "subagent") return;
    const details = event.details as { status?: string; agent?: string } | undefined;
    const input = event.input as { name?: string };
    const task = state.draft?.tasks.find((t) => workerName(state.slug!, t.id, state.runs?.[t.id] ?? { status: "pending" }) === input.name);
    if (details?.status === "started" && details.agent === runRole(task, task ? state.runs?.[task.id] : undefined) && task && state.runs?.[task.id]?.status === "prepared") {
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
    else setToolsWithNotes(pi.getActiveTools().filter((name) => name !== "propose_plan" && !name.startsWith("plan_")));
    update(ctx);
  });
}
