import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

export const TASK_TYPES = ["implementation", "diagnostic", "test", "exploration", "research"] as const;
export type TaskType = (typeof TASK_TYPES)[number];
export type Complexity = "simple" | "standard" | "complex";
export type Task = { id: string; title: string; description: string; dependsOn: string[]; files: string[]; tests: string[]; allowNoChanges?: boolean; type?: TaskType; complexity?: Complexity; reason?: string; role?: string; roleNote?: string };
export type TestReport = { command: string; outcome: "passed" | "failed" | "not-run"; detail?: string };
export type TaskStatus = "pending" | "prepared" | "running" | "integrated" | "failed";
export type TaskRun = { status: TaskStatus; branch?: string; worktree?: string; base?: string; commit?: string; error?: string; noCommit?: "validée sans commit"; tests?: TestReport[]; spawned?: boolean; retryPending?: boolean; workerAttempt?: number; role?: string; fallbackUsed?: boolean };

export function workerName(slug: string, id: string, run: TaskRun): string {
  return `${slug}-${id}${run.workerAttempt ? `-retry-${run.workerAttempt}` : ""}`;
}

export function retryRun(run: TaskRun): TaskRun {
  if (run.status !== "failed" || !run.worktree || !existsSync(run.worktree))
    throw new Error("Failed task must retain its worktree before retrying.");
  return { ...run, status: run.spawned ? "running" : "prepared", error: undefined, tests: undefined, retryPending: !!run.spawned };
}

export function respawnRun(run: TaskRun): TaskRun {
  if (run.status !== "running" || !run.spawned || !run.retryPending || !run.worktree || !existsSync(run.worktree))
    throw new Error("Only a retried worker whose session is missing can be replaced in its existing worktree.");
  return { ...run, status: "prepared", spawned: false, retryPending: false, workerAttempt: (run.workerAttempt ?? 0) + 1 };
}
const ID = /^[a-z][a-z0-9-]{0,39}$/;

/** Approved regional fallbacks for DeepSeek-backed roles, never another provider. */
export const FALLBACK_ROLES: Record<string, string> = {
  "fast-coder": "worker", coder: "worker", "complex-coder": "complex-coder-regional", researcher: "researcher-regional",
};
export const FALLBACK_LABELS: Record<string, string> = {
  worker: "GLM-5.3 Low", "complex-coder-regional": "Kimi K3.1 Pro High", "researcher-regional": "MiMo Low, web uniquement",
};
/** Exact OpenCode Go message for a model hosted outside Europe and the United States. */
export const REGION_ERROR = "This OpenCode Go model is hosted outside Europe and the United States. Select Global";

export function deepSeekRole(role?: string): boolean { return fallbackRole(role) !== undefined; }
export function fallbackRole(role?: string): string | undefined {
  return role && Object.hasOwn(FALLBACK_ROLES, role) ? FALLBACK_ROLES[role] : undefined;
}
export function regionError(text?: string): boolean { return !!text && text.includes(REGION_ERROR); }
/** Role actually assigned to a run, frozen from the approved task when the run predates roles. */
export function runRole(task: Task | undefined, run: TaskRun | undefined): string {
  return run?.role ?? task?.role ?? "worker";
}

/** The extension, never the model, decides which agent runs a task. No title heuristic. */
export function taskRole(task: Task, allowDeepSeek = true): string {
  // Legacy approved plans predate task types: keep the worker alias and its loadout.
  if (!task.type) return "worker";
  switch (task.type) {
    case "diagnostic": return "debugger";
    case "test": return "tester";
    case "exploration": return "scout";
    case "research": return allowDeepSeek ? "researcher" : "researcher-regional";
    default:
      if (task.complexity === "complex") return allowDeepSeek ? "complex-coder" : "complex-coder-regional";
      if (task.complexity === "simple") return allowDeepSeek ? "fast-coder" : "worker";
      return allowDeepSeek ? "coder" : "worker";
  }
}

/** Freeze each task's approved role at proposal time; it persists with the approved plan.
 *  A plan that already excludes DeepSeek assigns the approved fallback directly, so no
 *  worker is ever launched on a blocked model. */
export function freezeTaskRoles(tasks: Task[], allowDeepSeek: boolean): Task[] {
  return tasks.map((task) => {
    const primary = taskRole(task);
    const role = taskRole(task, allowDeepSeek);
    // Visible reason for the replacement, distinct from the task's own complexity reason.
    return { ...task, role, ...(role === primary ? {} : { roleNote: `${primary} (DeepSeek) exclu par .pi/project-plan.json` }) };
  });
}

/** First retry after a regional block: same worktree and files, new attempt and name, one fallback only. */
export function fallbackRun(run: TaskRun, fallback: string | undefined): TaskRun {
  if (run.status !== "failed" || !run.worktree || !existsSync(run.worktree))
    throw new Error("Failed task must retain its worktree before its approved fallback.");
  if (!fallback) throw new Error("No approved fallback role for this task.");
  if (run.fallbackUsed) throw new Error("The approved fallback was already used; no second switch.");
  // A blocked model session is never resumed: a fresh name and session start in the same worktree.
  return { ...run, status: "prepared", spawned: false, retryPending: false, workerAttempt: (run.workerAttempt ?? 0) + 1,
    role: fallback, fallbackUsed: true, error: undefined, tests: undefined };
}

export function requireRoleInfo(tasks: Task[]): void {
  for (const task of tasks) {
    if (!task.type || !task.reason?.trim())
      throw new Error(`${task.id}: declare a task type (${TASK_TYPES.join(", ")}) and a short reason; the extension assigns the agent role.`);
    if (task.complexity !== "simple" && task.complexity !== "standard" && task.complexity !== "complex")
      throw new Error(`${task.id}: declare a complexity (simple, standard or complex); it is required for every new task and kept for future metrics.`);
  }
}

/** Local opt-out: `.pi/project-plan.json` with `allowGlobalFastCoder: false` keeps simple tasks on coder.
 *  Fail-safe: only a missing file defaults to allowed; unreadable or malformed config refuses Global. */
export function allowGlobalFastCoder(root: string): boolean {
  const configPath = join(root, ".pi", "project-plan.json");
  let raw: string;
  try { raw = readFileSync(configPath, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return true;
    throw new Error(`Cannot read ${configPath}: ${String(error)}. Refusing fast-coder (Global) until the config is readable.`);
  }
  let parsed: unknown;
  try { parsed = JSON.parse(raw); }
  catch { throw new Error(`Malformed JSON in ${configPath}; refusing fast-coder (Global) until it is fixed.`); }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`${configPath}: expected a JSON object.`);
  const config = parsed as Record<string, unknown>;
  if (!Object.hasOwn(config, "allowGlobalFastCoder")) return true;
  if (typeof config.allowGlobalFastCoder !== "boolean")
    throw new Error(`${configPath}: allowGlobalFastCoder must be a boolean, got ${typeof config.allowGlobalFastCoder}.`);
  return config.allowGlobalFastCoder;
}

export function validateTasks(tasks: Task[]): void {
  if (!tasks.length || tasks.length > 40) throw new Error("Provide between 1 and 40 tasks.");
  const ids = new Set<string>();
  for (const task of tasks) {
    if (!ID.test(task.id) || ids.has(task.id)) throw new Error(`Invalid or duplicate task ID: ${task.id}`);
    ids.add(task.id);
    if (!task.title.trim() || !task.description.trim() || !task.tests.length) throw new Error(`${task.id}: title, description and tests are required.`);
    if (task.type) {
      if (!TASK_TYPES.includes(task.type)) throw new Error(`${task.id}: unknown task type ${task.type}.`);
      if (!task.reason?.trim()) throw new Error(`${task.id}: a short reason for the assigned role is required.`);
      if (task.complexity !== "simple" && task.complexity !== "standard" && task.complexity !== "complex")
        throw new Error(`${task.id}: every new task needs a complexity (simple, standard or complex); only implementation routes on it.`);
      if (task.type === "exploration" || task.type === "research") {
        if (task.files.length) throw new Error(`${task.id}: ${task.type} tasks own no files; use files: [] with allowNoChanges: true.`);
        if (task.allowNoChanges !== true) throw new Error(`${task.id}: ${task.type} tasks may succeed without changes; set allowNoChanges: true.`);
      }
      if (task.type === "test" && !task.files.length)
        throw new Error(`${task.id}: test tasks must own the approved test files they may write.`);
    }
    if (!task.files.length && task.allowNoChanges !== true)
      throw new Error(`${task.id}: only verification tasks may have no owned files.`);
    for (const file of task.files) {
      if (!file || file === "." || isAbsolute(file) || file.split(/[\\/]/).includes("..") || file.startsWith("-") || file.includes("*") || file === ".git" || file.startsWith(".git/") || file.startsWith(".agent/plans") || file.startsWith(".pi/plans"))
        throw new Error(`${task.id}: files must be explicit project-relative paths: ${file}`);
    }
  }
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (id: string) => {
    if (visiting.has(id)) throw new Error(`Dependency cycle involving ${id}`);
    if (visited.has(id)) return;
    visiting.add(id);
    for (const dep of byId.get(id)!.dependsOn) {
      if (!byId.has(dep) || dep === id) throw new Error(`${id}: unknown or self dependency ${dep}`);
      visit(dep);
    }
    visiting.delete(id);
    visited.add(id);
  };
  for (const id of ids) visit(id);
  const ancestors = (id: string): Set<string> => {
    const result = new Set<string>();
    const walk = (key: string) => { for (const dep of byId.get(key)!.dependsOn) if (!result.has(dep)) { result.add(dep); walk(dep); } };
    walk(id);
    return result;
  };
  for (let i = 0; i < tasks.length; i++) for (let j = i + 1; j < tasks.length; j++) {
    const a = tasks[i], b = tasks[j];
    if (ancestors(a.id).has(b.id) || ancestors(b.id).has(a.id)) continue;
    const overlap = a.files.find((file) => b.files.some((other) => file === other || file.startsWith(`${other}/`) || other.startsWith(`${file}/`)));
    if (overlap) throw new Error(`${a.id} and ${b.id} may run together but both own ${overlap}; add a dependency or split ownership.`);
  }
}

export type DependencyChange = { id: string; dependsOn: string[] };

export function amendTasks(tasks: Task[], runs: Record<string, TaskRun>, added: Task[], changes: DependencyChange[]): Task[] {
  if (!added.length && !changes.length) throw new Error("An amendment must add a task or change pending dependencies.");
  const ids = new Set(tasks.map((task) => task.id));
  const changed = new Set<string>();
  for (const task of added) {
    if (ids.has(task.id)) throw new Error(`Task ${task.id} already exists; additions require new IDs.`);
    ids.add(task.id);
  }
  for (const change of changes) {
    const original = tasks.find((task) => task.id === change.id);
    if (!original || changed.has(change.id)) throw new Error(`Unknown or duplicate dependency change: ${change.id}`);
    if ((runs[change.id]?.status ?? "pending") !== "pending") throw new Error(`Cannot change dependencies of ${change.id}: task already started.`);
    if (new Set(change.dependsOn).size !== change.dependsOn.length) throw new Error(`${change.id}: duplicate dependency.`);
    changed.add(change.id);
  }
  if (!added.length && changes.every((change) => {
    const before = tasks.find((task) => task.id === change.id)!.dependsOn;
    return before.length === change.dependsOn.length && before.every((dep) => change.dependsOn.includes(dep));
  })) throw new Error("Amendment does not change the approved DAG.");
  const replacements = new Map(changes.map((change) => [change.id, change.dependsOn]));
  const result = [...tasks.map((task) => ({ ...task, dependsOn: replacements.get(task.id) ?? [...task.dependsOn] })), ...added];
  validateTasks(result);
  // Stable topological order: new prerequisites appear before the tasks they unblock.
  const byId = new Map(result.map((task) => [task.id, task]));
  const ordered: Task[] = [];
  const seen = new Set<string>();
  const visit = (task: Task) => {
    if (seen.has(task.id)) return;
    for (const dep of task.dependsOn) visit(byId.get(dep)!);
    seen.add(task.id);
    ordered.push(task);
  };
  result.forEach(visit);
  return ordered;
}

export function readyTasks(tasks: Task[], runs: Record<string, TaskRun>): Task[] {
  return tasks.filter((task) => (runs[task.id]?.status ?? "pending") === "pending" && task.dependsOn.every((id) => runs[id]?.status === "integrated"));
}

function gitOutput(root: string, ...args: string[]): Buffer {
  return execFileSync("git", ["-C", root, ...args], { stdio: ["ignore", "pipe", "pipe"], maxBuffer: 16 * 1024 * 1024 });
}

export function git(root: string, ...args: string[]): string { return gitOutput(root, ...args).toString().trim(); }

function gitPaths(root: string, ...args: string[]): string[] {
  return gitOutput(root, ...args).toString().split("\0").filter(Boolean);
}

function worktreeStatus(root: string): string[] {
  return gitPaths(root, "status", "--porcelain", "--no-renames", "--untracked-files=all", "--ignore-submodules=none", "-z");
}

function operation(root: string): string | undefined {
  const dir = git(root, "rev-parse", "--absolute-git-dir");
  return ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply", "sequencer", "BISECT_START"]
    .find((marker) => existsSync(resolve(dir, marker)));
}

export function assertClean(root: string, allowedPlan?: string | string[], allowPlanArtifacts = false): void {
  const marker = operation(root);
  if (marker) throw new Error(`Git operation in progress (${marker}). Finish it before planning, dispatch or integration.`);
  const entries = worktreeStatus(root);
  const allowed = new Set((typeof allowedPlan === "string" ? [allowedPlan] : allowedPlan ?? [])
    .map((path) => relative(root, path).replaceAll(sep, "/")));
  // Earlier approved plans may remain untracked across Pi sessions. They are
  // documentation, not implementation changes; never ignore other untracked files.
  const planArtifact = /^(?:\.agent|\.pi)\/plans\/[A-Z0-9][A-Z0-9-]*\.md$/;
  const dirty = entries.filter((line) => !(line.startsWith("?? ") &&
    (allowed.has(line.slice(3)) || (allowPlanArtifacts && planArtifact.test(line.slice(3))))));
  if (dirty.length) throw new Error(`Working tree has uncommitted changes: ${dirty.slice(0, 8).join(", ")}. Commit or resolve them before dispatch/integration.`);
}

export function worktreePath(root: string, slug: string, id: string): string {
  // Outside the repository so ignored/untracked files never leak into the main tree.
  return resolve(root, "..", `.pi-plan-${slug}-${id}`);
}

export function prepare(root: string, slug: string, task: Task, planPath: string | string[]): TaskRun {
  assertClean(root, planPath, true);
  const worktree = worktreePath(root, slug, task.id);
  if (existsSync(worktree)) throw new Error(`Worktree path exists: ${worktree}`);
  const branch = `pi-plan/${slug}/${task.id}`;
  const base = git(root, "rev-parse", "HEAD");
  git(root, "worktree", "add", "-b", branch, worktree, base);
  return { status: "prepared", branch, worktree, base };
}

function sameWorktreePath(a: string, b: string): boolean {
  // Git prints forward slashes on Windows, while Node's path.resolve uses backslashes.
  // Resolve both through the filesystem, retaining the protection against a different worktree.
  const left = realpathSync.native(a), right = realpathSync.native(b);
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function owned(file: string, task: Task): boolean {
  return task.files.some((path) => file === path || file.startsWith(`${path}/`));
}

function inspectWorker(root: string, run: TaskRun, task: Task) {
  if (!run.worktree || !run.base || !run.branch) throw new Error("Task has no prepared worktree.");
  const worker = run.worktree;
  const actualWorktree = git(worker, "rev-parse", "--show-toplevel");
  const actualBranch = git(worker, "branch", "--show-current");
  if (!sameWorktreePath(actualWorktree, worker) || actualBranch !== run.branch)
    throw new Error(`${task.id}: worker worktree or branch changed (expected ${worker} @ ${run.branch}; got ${actualWorktree} @ ${actualBranch}); refusing integration.`);
  if (!sameWorktreePath(git(worker, "rev-parse", "--path-format=absolute", "--git-common-dir"), git(root, "rev-parse", "--path-format=absolute", "--git-common-dir")))
    throw new Error(`${task.id}: worker is not a linked worktree of the plan repository.`);
  const marker = operation(worker);
  if (marker) throw new Error(`${task.id}: worker has a Git operation in progress (${marker}).`);
  const head = git(worker, "rev-parse", "HEAD");
  if (head !== run.base && git(worker, "show", "-s", "--format=%P", head) !== run.base)
    throw new Error(`${task.id}: expected at most one worker commit directly on its prepared base.`);
  const status = worktreeStatus(worker);
  if (status.some((entry) => /^(DD|AU|UD|UA|DU|AA|UU) /.test(entry)))
    throw new Error(`${task.id}: worker has unresolved Git conflicts.`);
  return { worker, head, status };
}

function snapshot(root: string, status: string[], extra: unknown): string {
  const hash = createHash("sha256").update(JSON.stringify([extra, status]));
  hash.update(gitOutput(root, "ls-files", "--stage", "-z"));
  for (const stage of ["--cached", "--ours"]) {
    const diff = gitOutput(root, "diff", stage, "--binary", "--no-ext-diff", "--no-textconv", "--no-renames");
    hash.update(`${diff.length}:`).update(diff);
  }
  for (const entry of status.filter((line) => line.startsWith("?? "))) {
    const path = resolve(root, entry.slice(3));
    const stat = lstatSync(path);
    if (!stat.isFile() && !stat.isSymbolicLink()) throw new Error(`Cannot fingerprint untracked entry: ${entry}`);
    hash.update(JSON.stringify([entry, stat.mode, stat.size]));
    hash.update(stat.isSymbolicLink() ? readlinkSync(path, { encoding: "buffer" }) : readFileSync(path));
  }
  return hash.digest("hex");
}

export function conflictPreflight(root: string) {
  const files = gitPaths(root, "diff", "--name-only", "--diff-filter=U", "-z");
  if (!files.length) return undefined;
  const status = worktreeStatus(root);
  const marker = operation(root);
  const incoming = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "REBASE_HEAD"].flatMap((ref) => {
    const path = git(root, "rev-parse", "--path-format=absolute", "--git-path", ref);
    return existsSync(path) ? [[ref, readFileSync(path, "utf8")]] : [];
  });
  const state = [root, git(root, "rev-parse", "HEAD"), git(root, "branch", "--show-current"), marker, incoming];
  return { files, marker, fingerprint: snapshot(root, status, state) };
}

export function recoverySnapshot(root: string, run: TaskRun, task: Task, planPath: string | string[]) {
  assertClean(root, planPath, true);
  const { worker, head, status } = inspectWorker(root, run, task);
  const changed = gitPaths(worker, "diff", "--no-renames", "--name-only", "-z", run.base!, head);
  const state = [root, git(root, "rev-parse", "HEAD"), git(root, "branch", "--show-current"), task, run, head];
  return { worker, head, status, changed, noChanges: head === run.base && !status.length,
    fingerprint: snapshot(worker, status, state) };
}

export function integrate(root: string, run: TaskRun, task: Task, planPath: string | string[], recovery?: "verification" | "integration"): string | undefined {
  assertClean(root, planPath, true);
  const { worker, head, status } = inspectWorker(root, run, task);
  const noChanges = head === run.base && !status.length;
  if (recovery && (recovery === "verification") !== noChanges) throw new Error("Worktree changed since recovery approval.");
  let commit = head;
  if (head === run.base) {
    const paths = [...new Set(status.map((entry) => entry.slice(3)))];
    if (!paths.length) {
      if (task.allowNoChanges === true || recovery === "verification") return undefined;
      throw new Error(`${task.id}: no implementation changes to integrate. Review the worker result; retry or request user-approved recovery if this was verification.`);
    }
    const outside = paths.filter((file) => !owned(file, task));
    if (outside.length) throw new Error(`${task.id}: worker has changes outside task ownership: ${outside.join(", ")}`);
    git(worker, "--literal-pathspecs", "add", "--", ...paths);
    git(worker, "commit", "-m", `plan(${task.id}): ${task.title}`);
    commit = git(worker, "rev-parse", "HEAD");
  }
  assertClean(worker);
  const changed = gitPaths(worker, "diff", "--no-renames", "--name-only", "-z", run.base!, commit);
  if (!changed.length) throw new Error(`${task.id}: worker commit is empty; refusing integration.`);
  if (changed.some((file) => !owned(file, task)))
    throw new Error(`${task.id}: commit contains files outside task ownership: ${changed.join(", ")}`);
  try {
    git(root, "cherry-pick", commit);
  } catch (error) {
    let outcome = "cherry-pick did not complete";
    if (operation(root) === "CHERRY_PICK_HEAD") {
      try { git(root, "cherry-pick", "--abort"); outcome = "cherry-pick aborted"; }
      catch { outcome = "cherry-pick could not be aborted; inspect the main worktree before retrying"; }
    }
    throw new Error(`Integration failed for ${task.id}; ${outcome}. ${String(error)}`);
  }
  return git(root, "rev-parse", "HEAD");
}

/** Remove only the worktree and branch created for a successfully integrated task. */
export function cleanupIntegratedTask(root: string, run: TaskRun, workerCommit: string): void {
  if (!run.worktree || !run.branch?.startsWith("pi-plan/") || !/^[0-9a-f]{40,64}$/.test(workerCommit))
    throw new Error("Missing or invalid plan worker cleanup identity.");
  const worker = run.worktree;
  if (!sameWorktreePath(git(worker, "rev-parse", "--show-toplevel"), worker) ||
      git(worker, "branch", "--show-current") !== run.branch ||
      git(worker, "rev-parse", "HEAD") !== workerCommit)
    throw new Error("Worker worktree or branch changed after integration; cleanup refused.");
  assertClean(worker);
  git(root, "worktree", "remove", worker);
  // Cherry-picks create a different commit, so git branch -d cannot remove this
  // branch. Force-delete only the exact, now-unchecked-out worker commit.
  const ref = `refs/heads/${run.branch}`;
  if (git(root, "rev-parse", "--verify", ref) !== workerCommit)
    throw new Error(`Worker branch ${run.branch} changed after worktree removal; cleanup refused.`);
  git(root, "branch", "-D", "--", run.branch);
}
