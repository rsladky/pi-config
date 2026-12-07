import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";

export type Task = { id: string; title: string; description: string; dependsOn: string[]; files: string[]; tests: string[] };
export type TaskStatus = "pending" | "prepared" | "running" | "integrated" | "failed";
export type TaskRun = { status: TaskStatus; branch?: string; worktree?: string; base?: string; commit?: string; error?: string; spawned?: boolean; retryPending?: boolean; workerAttempt?: number };

export function workerName(slug: string, id: string, run: TaskRun): string {
  return `${slug}-${id}${run.workerAttempt ? `-retry-${run.workerAttempt}` : ""}`;
}

export function retryRun(run: TaskRun): TaskRun {
  if (run.status !== "failed" || !run.worktree || !existsSync(run.worktree))
    throw new Error("Failed task must retain its worktree before retrying.");
  return { ...run, status: run.spawned ? "running" : "prepared", error: undefined, retryPending: !!run.spawned };
}

export function respawnRun(run: TaskRun): TaskRun {
  if (run.status !== "running" || !run.spawned || !run.retryPending || !run.worktree || !existsSync(run.worktree))
    throw new Error("Only a retried worker whose session is missing can be replaced in its existing worktree.");
  return { ...run, status: "prepared", spawned: false, retryPending: false, workerAttempt: (run.workerAttempt ?? 0) + 1 };
}
const ID = /^[a-z][a-z0-9-]{0,39}$/;

export function validateTasks(tasks: Task[]): void {
  if (!tasks.length || tasks.length > 40) throw new Error("Provide between 1 and 40 tasks.");
  const ids = new Set<string>();
  for (const task of tasks) {
    if (!ID.test(task.id) || ids.has(task.id)) throw new Error(`Invalid or duplicate task ID: ${task.id}`);
    ids.add(task.id);
    if (!task.title.trim() || !task.description.trim() || !task.tests.length || !task.files.length)
      throw new Error(`${task.id}: title, description, files and tests are required.`);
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

export function git(root: string, ...args: string[]): string {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

export function assertClean(root: string, allowedPlan?: string | string[], allowPlanArtifacts = false): void {
  const entries = git(root, "status", "--porcelain", "--untracked-files=all").split("\n").filter(Boolean);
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

export function integrate(root: string, run: TaskRun, task: Task, planPath: string | string[]): string {
  if (!run.worktree || !run.base || !run.branch) throw new Error("Task has no prepared worktree.");
  assertClean(root, planPath, true);
  const worker = run.worktree;
  const actualWorktree = git(worker, "rev-parse", "--show-toplevel");
  const actualBranch = git(worker, "branch", "--show-current");
  if (!sameWorktreePath(actualWorktree, worker) || actualBranch !== run.branch)
    throw new Error(`${task.id}: worker worktree or branch changed (expected ${worker} @ ${run.branch}; got ${actualWorktree} @ ${actualBranch}); refusing integration.`);
  git(worker, "merge-base", "--is-ancestor", run.base, "HEAD");
  let commits = git(worker, "rev-list", "--reverse", `${run.base}..HEAD`).split("\n").filter(Boolean);
  if (commits.length > 1) throw new Error(`${task.id}: expected at most one worker commit (found ${commits.length}).`);
  if (commits.length === 0) {
    // The orchestrator checks ownership BEFORE staging and commits on the worker's behalf.
    const paths = [
      ...git(worker, "diff", "--no-renames", "--name-only", "-z", "HEAD").split("\0"),
      ...git(worker, "ls-files", "--others", "--exclude-standard", "-z").split("\0"),
    ].filter(Boolean);
    if (!paths.length) throw new Error(`${task.id}: no implementation changes to integrate.`);
    const outside = paths.filter((file) => !owned(file, task));
    if (outside.length) throw new Error(`${task.id}: worker has changes outside task ownership: ${outside.join(", ")}`);
    git(worker, "add", "--", ...paths);
    git(worker, "commit", "-m", `plan(${task.id}): ${task.title}`);
    commits = [git(worker, "rev-parse", "HEAD")];
  }
  assertClean(worker);
  const commit = commits[0];
  const changed = git(worker, "diff-tree", "--no-commit-id", "--no-renames", "--name-only", "-r", commit).split("\n").filter(Boolean);
  if (!changed.length || changed.some((file) => !owned(file, task)))
    throw new Error(`${task.id}: commit contains files outside task ownership: ${changed.join(", ")}`);
  try {
    git(root, "cherry-pick", commit);
  } catch (error) {
    try { git(root, "cherry-pick", "--abort"); } catch { /* Keep conflict visible to the user. */ }
    throw new Error(`Integration conflict for ${task.id}; cherry-pick aborted. Resolve or rebase the worker branch before retrying. ${String(error)}`);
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
