import { test } from "node:test";
import { strict as assert } from "node:assert";
import { readyTasks, validateTasks, amendTasks, prepare, integrate, cleanupIntegratedTask, git, assertClean, retryRun, respawnRun, workerName, type Task, type TaskRun } from "./workflow.ts";
import { mkdtempSync, writeFileSync, rmSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const task = (id: string, dependsOn: string[] = [], files = [`src/${id}.ts`]): Task =>
  ({ id, title: id, description: `Implement ${id}`, dependsOn, files, tests: ["node --test"] });
test("retry resumes an existing session, or replaces a missing one without losing its worktree", () => {
  const parent = mkdtempSync(join(tmpdir(), "pi-plan-retry-"));
  try {
    const failed: TaskRun = { status: "failed", spawned: true, worktree: parent, branch: "branch", base: "base" };
    const resumed = retryRun(failed);
    assert.equal(resumed.status, "running");
    assert.equal(resumed.retryPending, true);
    assert.equal(workerName("plan", "contract", resumed), "plan-contract");
    const replacement = respawnRun(resumed);
    assert.equal(replacement.status, "prepared");
    assert.equal(replacement.worktree, parent);
    assert.equal(replacement.branch, failed.branch);
    assert.equal(replacement.base, failed.base);
    assert.equal(workerName("plan", "contract", replacement), "plan-contract-retry-1");
    assert.throws(() => respawnRun(replacement), /Only a retried worker/);
    const second = respawnRun(retryRun({ ...replacement, status: "failed", spawned: true }));
    assert.equal(workerName("plan", "contract", second), "plan-contract-retry-2");
    assert.equal(retryRun({ ...failed, spawned: false }).status, "prepared");
    assert.throws(() => retryRun({ status: "failed", worktree: join(parent, "missing") }), /retain its worktree/);
  } finally { rmSync(parent, { recursive: true, force: true }); }
});
test("topological scheduling releases dependents after integration", () => {
  const tasks = [task("core"), task("api", ["core"]), task("ui", ["core"])];
  validateTasks(tasks);
  assert.deepEqual(readyTasks(tasks, {}).map((t) => t.id), ["core"]);
  assert.deepEqual(readyTasks(tasks, { core: { status: "integrated" } }).map((t) => t.id), ["api", "ui"]);
});
test("rejects cycles, missing dependencies and duplicate IDs", () => {
  assert.throws(() => validateTasks([task("a", ["b"]), task("b", ["a"])]), /cycle/i);
  assert.throws(() => validateTasks([task("a", ["missing"])]), /unknown/i);
  assert.throws(() => validateTasks([task("a"), task("a")]), /duplicate/i);
});
test("requires ownership separation for tasks eligible to overlap", () => {
  assert.throws(() => validateTasks([task("a", [], ["src/shared.ts"]), task("b", [], ["src/shared.ts"])]), /both own/);
  assert.doesNotThrow(() => validateTasks([task("a", [], ["src/shared.ts"]), task("b", ["a"], ["src/shared.ts"])]));
  assert.throws(() => validateTasks([task("a", [], ["src"]), task("b", [], ["src/shared.ts"])]), /both own/);
});
test("approved amendment inserts a new corrective prerequisite without changing completed work", () => {
  const tasks = [task("runtime", [], ["consumer.py"]), task("delivery", ["runtime"], ["delivery.py"])];
  const runs = { runtime: { status: "integrated" as const }, delivery: { status: "pending" as const } };
  const revised = amendTasks(tasks, runs, [task("fix", ["runtime"], ["consumer.py"])], [{ id: "delivery", dependsOn: ["runtime", "fix"] }]);
  assert.deepEqual(revised.map((item) => item.id), ["runtime", "fix", "delivery"]);
  assert.deepEqual(readyTasks(revised, runs).map((item) => item.id), ["fix"]);
  assert.deepEqual(tasks[1].dependsOn, ["runtime"]);
  assert.deepEqual(revised[0].files, tasks[0].files);
});
test("amendment rejects edits to started tasks, cycles and parallel ownership conflicts", () => {
  const tasks = [task("runtime", [], ["consumer.py"]), task("delivery", ["runtime"], ["delivery.py"])];
  const runs = { runtime: { status: "integrated" as const }, delivery: { status: "running" as const } };
  assert.throws(() => amendTasks(tasks, runs, [], [{ id: "delivery", dependsOn: [] }]), /already started/);
  assert.throws(() => amendTasks(tasks, runs, [task("fix", [], ["consumer.py"])], []), /both own/);
  assert.throws(() => amendTasks(tasks, { runtime: { status: "pending" } }, [], [{ id: "runtime", dependsOn: ["delivery"] }]), /cycle/i);
  assert.throws(() => amendTasks(tasks, runs, [task("runtime")], []), /already exists/);
});
test("rejects escaping worktree through file ownership", () => {
  assert.throws(() => validateTasks([task("bad", [], ["../secret"])]), /project-relative/);
  assert.throws(() => validateTasks([task("bad", [], ["/tmp/secret"])]), /project-relative/);
});
test("isolated worker commit integrates only owned files and preserves main branch", () => {
  const parent = mkdtempSync(join(tmpdir(), "pi-plan-test-"));
  const root = join(parent, "repo"), planPath = join(root, ".agent", "plans", "TEST.md");
  try {
    git(parent, "init", "repo");
    git(root, "config", "user.name", "Test");
    git(root, "config", "user.email", "test@example.com");
    writeFileSync(join(root, "initial.txt"), "initial");
    git(root, "add", "."); git(root, "commit", "-m", "initial");
    writeFileSync(join(root, "stray.txt"), "uncommitted");
    assert.throws(() => assertClean(root, planPath), /uncommitted/);
    rmSync(join(root, "stray.txt"));
    const spec = task("worker", [], ["feature.txt"]);
    const run = prepare(root, "test-12345678", spec, planPath);
    assert.notEqual(run.worktree, root);
    writeFileSync(join(run.worktree!, "feature.txt"), "done");
    git(run.worktree!, "add", "feature.txt"); git(run.worktree!, "commit", "-m", "feature");
    assert.equal(git(root, "status", "--porcelain"), "");
    assert.throws(() => integrate(root, run, task("worker", [], ["other.txt"]), planPath), /outside task ownership/);
    const integrated = integrate(root, run, spec, planPath);
    assert.equal(git(root, "rev-parse", "HEAD"), integrated);
    assert.equal(git(root, "show", "HEAD:feature.txt"), "done");
    const workerCommit = git(run.worktree!, "rev-parse", "HEAD");
    assert.notEqual(workerCommit, integrated); // Cherry-picked commits are not ancestors of main.
    cleanupIntegratedTask(root, run, workerCommit);
    assert.throws(() => git(root, "rev-parse", "--verify", `refs/heads/${run.branch}`));
    assert.equal(git(root, "worktree", "list", "--porcelain").includes(run.worktree!), false);
  } finally { rmSync(parent, { recursive: true, force: true }); }
});

test("smoke: two parallel workers, dependent wave, approved plan preserved", () => {
  const parent = mkdtempSync(join(tmpdir(), "pi-plan-flow-"));
  const root = join(parent, "repo"), planPath = join(root, ".agent", "plans", "FEATURE.md");
  const specs = [task("backend", [], ["backend.txt"]), task("frontend", [], ["frontend.txt"]), task("integration", ["backend", "frontend"], ["combined.txt"])];
  try {
    git(parent, "init", "repo");
    git(root, "config", "user.name", "Test");
    git(root, "config", "user.email", "test@example.com");
    writeFileSync(join(root, "README.md"), "base\n");
    git(root, "add", "."); git(root, "commit", "-m", "base");
    mkdirSync(join(root, ".agent", "plans"), { recursive: true });
    writeFileSync(planPath, "# Approved plan\n");
    validateTasks(specs);
    const runs: Record<string, TaskRun> = Object.fromEntries(specs.map((t) => [t.id, { status: "pending" }]));
    assert.deepEqual(readyTasks(specs, runs).map((t) => t.id), ["backend", "frontend"]);
    const backend = prepare(root, "feature-smoke", specs[0], planPath);
    const frontend = prepare(root, "feature-smoke", specs[1], planPath);
    runs.backend = { ...backend, status: "running" };
    runs.frontend = { ...frontend, status: "running" };
    assert.equal(backend.base, frontend.base);
    assert.deepEqual(readyTasks(specs, runs), []);
    for (const [run, file] of [[backend, "backend.txt"], [frontend, "frontend.txt"]] as const) {
      writeFileSync(join(run.worktree!, file), `${file}\n`);
      git(run.worktree!, "add", file);
      git(run.worktree!, "commit", "-m", file);
    }
    runs.frontend = { ...frontend, status: "integrated", commit: integrate(root, frontend, specs[1], planPath) };
    assert.deepEqual(readyTasks(specs, runs), []);
    runs.backend = { ...backend, status: "integrated", commit: integrate(root, backend, specs[0], planPath) };
    assert.deepEqual(readyTasks(specs, runs).map((t) => t.id), ["integration"]);
    const integration = prepare(root, "feature-smoke", specs[2], planPath);
    assert.equal(integration.base, git(root, "rev-parse", "HEAD"));
    assert.equal(readFileSync(join(integration.worktree!, "backend.txt"), "utf8"), "backend.txt\n");
    assert.equal(readFileSync(join(integration.worktree!, "frontend.txt"), "utf8"), "frontend.txt\n");
    writeFileSync(join(integration.worktree!, "combined.txt"), "both\n");
    git(integration.worktree!, "add", "combined.txt"); git(integration.worktree!, "commit", "-m", "integration");
    runs.integration = { ...integration, status: "integrated", commit: integrate(root, integration, specs[2], planPath) };
    assert.ok(specs.every((t) => runs[t.id].status === "integrated"));
    assert.equal(readFileSync(planPath, "utf8"), "# Approved plan\n");
    assert.equal(git(root, "status", "--porcelain", "--untracked-files=all"), "?? .agent/plans/FEATURE.md");
    for (const run of [backend, frontend, integration]) git(root, "worktree", "remove", run.worktree!);
  } finally { rmSync(parent, { recursive: true, force: true }); }
});

test("recovery: main orchestrator commits a failed worker's uncommitted changes", () => {
  const parent = mkdtempSync(join(tmpdir(), "pi-plan-recovery-"));
  const root = join(parent, "repo"), planPath = join(root, ".agent", "plans", "FEATURE.md");
  try {
    git(parent, "init", "repo");
    git(root, "config", "user.name", "Test");
    git(root, "config", "user.email", "test@example.com");
    writeFileSync(join(root, "base.txt"), "base\n");
    git(root, "add", "."); git(root, "commit", "-m", "base");
    const spec = task("contracts", [], ["contracts.txt"]);
    const run = prepare(root, "recovery-smoke", spec, planPath);
    run.status = "failed";
    writeFileSync(join(run.worktree!, "contracts.txt"), "valid implementation\n");
    writeFileSync(join(run.worktree!, "unexpected.txt"), "should not commit\n");
    assert.throws(() => integrate(root, run, spec, planPath), /outside task ownership/);
    assert.equal(git(root, "status", "--porcelain"), "");
    assert.equal(git(run.worktree!, "diff", "--cached", "--name-only"), "");
    rmSync(join(run.worktree!, "unexpected.txt"));
    const commit = integrate(root, run, spec, planPath);
    assert.equal(commit, git(root, "rev-parse", "HEAD"));
    assert.equal(git(root, "show", "HEAD:contracts.txt"), "valid implementation");
    assert.equal(git(run.worktree!, "rev-list", "--count", `${run.base}..HEAD`), "1");
    git(root, "worktree", "remove", run.worktree!);
  } finally { rmSync(parent, { recursive: true, force: true }); }
});

test("approved plan revisions coexist as untracked files during later worker dispatch", () => {
  const parent = mkdtempSync(join(tmpdir(), "pi-plan-revisions-"));
  const root = join(parent, "repo");
  try {
    git(parent, "init", "repo");
    git(root, "config", "user.name", "Test");
    git(root, "config", "user.email", "test@example.com");
    writeFileSync(join(root, "README.md"), "base\n");
    git(root, "add", "."); git(root, "commit", "-m", "base");
    mkdirSync(join(root, ".agent", "plans"), { recursive: true });
    const first = join(root, ".agent", "plans", "PLAN.md");
    const revision = join(root, ".agent", "plans", "PLAN-REV-2.md");
    writeFileSync(first, "# Initial\n");
    writeFileSync(revision, "# Amended\n");
    assert.throws(() => assertClean(root, first), /uncommitted/);
    assert.doesNotThrow(() => assertClean(root, undefined, true));
    assert.doesNotThrow(() => assertClean(root, [first, revision]));
    writeFileSync(join(root, "surprise.txt"), "not a plan\n");
    assert.throws(() => assertClean(root, [first, revision], true), /surprise\.txt/);
    rmSync(join(root, "surprise.txt"));
    const spec = task("fix", [], ["fix.txt"]);
    const run = prepare(root, "plan-slug", spec, [first, revision]);
    writeFileSync(join(run.worktree!, "fix.txt"), "fixed\n");
    integrate(root, run, spec, [first, revision]);
    assert.equal(git(root, "show", "HEAD:fix.txt"), "fixed");
    git(root, "worktree", "remove", run.worktree!);
  } finally { rmSync(parent, { recursive: true, force: true }); }
});

test("cleanup refuses an unexpected worker branch tip and keeps the worktree", () => {
  const parent = mkdtempSync(join(tmpdir(), "pi-plan-cleanup-"));
  const root = join(parent, "repo");
  try {
    git(parent, "init", "repo");
    git(root, "config", "user.name", "Test");
    git(root, "config", "user.email", "test@example.com");
    writeFileSync(join(root, "base.txt"), "base\n");
    git(root, "add", "."); git(root, "commit", "-m", "base");
    const spec = task("worker", [], ["feature.txt"]);
    const run = prepare(root, "cleanup-smoke", spec, join(root, ".agent", "plans", "TEST.md"));
    writeFileSync(join(run.worktree!, "feature.txt"), "done\n");
    const stale = git(run.worktree!, "rev-parse", "HEAD");
    integrate(root, run, spec, join(root, ".agent", "plans", "TEST.md"));
    assert.throws(() => cleanupIntegratedTask(root, run, stale), /changed after integration/);
    assert.equal(git(root, "rev-parse", "--verify", `refs/heads/${run.branch}`), git(run.worktree!, "rev-parse", "HEAD"));
    assert.doesNotThrow(() => git(run.worktree!, "status", "--porcelain"));
    cleanupIntegratedTask(root, run, git(run.worktree!, "rev-parse", "HEAD"));
  } finally { rmSync(parent, { recursive: true, force: true }); }
});

test("conflict: cherry-pick abort leaves main branch unchanged", () => {
  const parent = mkdtempSync(join(tmpdir(), "pi-plan-conflict-"));
  const root = join(parent, "repo"), planPath = join(root, ".agent", "plans", "FEATURE.md");
  try {
    git(parent, "init", "repo");
    git(root, "config", "user.name", "Test");
    git(root, "config", "user.email", "test@example.com");
    writeFileSync(join(root, "shared.txt"), "original\n");
    git(root, "add", "."); git(root, "commit", "-m", "base");
    const spec = task("shared", [], ["shared.txt"]);
    const run = prepare(root, "conflict-smoke", spec, planPath);
    writeFileSync(join(run.worktree!, "shared.txt"), "worker\n");
    git(run.worktree!, "add", "."); git(run.worktree!, "commit", "-m", "worker");
    writeFileSync(join(root, "shared.txt"), "main\n");
    git(root, "add", "."); git(root, "commit", "-m", "main");
    const mainHead = git(root, "rev-parse", "HEAD");
    assert.throws(() => integrate(root, run, spec, planPath), /conflict/i);
    assert.equal(git(root, "rev-parse", "HEAD"), mainHead);
    assert.equal(readFileSync(join(root, "shared.txt"), "utf8"), "main\n");
    assert.equal(git(root, "status", "--porcelain"), "");
    assert.equal(git(root, "rev-parse", "--verify", `refs/heads/${run.branch}`), git(run.worktree!, "rev-parse", "HEAD"));
    git(root, "worktree", "remove", run.worktree!);
  } finally { rmSync(parent, { recursive: true, force: true }); }
});
