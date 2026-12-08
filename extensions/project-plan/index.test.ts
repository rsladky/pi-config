import { test, type TestContext } from "node:test";
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git, prepare, REGION_ERROR, type Task, type TaskRun } from "./workflow.ts";

// Pi supplies these imports at runtime. Exercise the registered tools without a model or terminal.
const imports: Record<string, string> = {
  "@earendil-works/pi-coding-agent": "export const getMarkdownTheme = () => ({})",
  "@earendil-works/pi-tui": `export const matchesKey = (input, key) => input === key;
    export const truncateToWidth = (text, width) => text.slice(0, width);
    export const visibleWidth = text => text.length;
    export const replaceControlCharacters = text => text;
    export const wrapTextWithAnsi = text => [text];
    export class Markdown { render() { return [] } }`,
  typebox: "export const Type = new Proxy({}, { get: () => (...args) => args })",
};
const hooks = registerHooks({ resolve(specifier, context, next) {
  if (Object.hasOwn(imports, specifier)) return { url: `data:text/javascript,${encodeURIComponent(imports[specifier])}`, shortCircuit: true };
  return next(specifier, context);
} });
const { default: projectPlan } = await import("./index.ts");
hooks.deregister();

const source = (id: string, dependsOn: string[] = []): Task => ({ id, title: id, description: id, dependsOn, files: ["base.txt"], tests: ["git diff --check"] });

function fixture(t: TestContext, opts: { planning?: boolean; verification?: boolean; running?: boolean; prepared?: boolean; pending?: boolean; typed?: boolean; tester?: boolean; fast?: boolean; researcher?: boolean } = {}) {
  const parent = mkdtempSync(join(tmpdir(), "pi-plan-tools-"));
  t.after(() => rmSync(parent, { force: true, recursive: true }));
  git(parent, "init", "-b", "main", "repo");
  const root = join(parent, "repo"), plan = join(root, "PLAN.md");
  git(root, "config", "user.name", "Test");
  git(root, "config", "user.email", "test@example.com");
  git(root, "config", "core.autocrlf", "false");
  const markdown = "# Plan de test\n";
  writeFileSync(join(root, "base.txt"), "base\n");
  writeFileSync(plan, markdown);
  git(root, "add", "."); git(root, "commit", "-m", "base");
  const task = source("contracts");
  if (opts.verification) { task.allowNoChanges = true; task.files = []; }
  if (opts.typed) { task.type = "implementation"; task.complexity = "standard"; task.reason = "wiring needed"; task.role = "coder"; }
  if (opts.tester) { task.type = "test"; task.complexity = "simple"; task.reason = "cover the contract"; task.role = "tester"; }
  if (opts.fast) { task.type = "implementation"; task.complexity = "simple"; task.reason = "small change"; task.role = "fast-coder"; }
  if (opts.researcher) { task.type = "research"; task.complexity = "simple"; task.reason = "public question"; task.files = []; task.allowNoChanges = true; task.role = "researcher"; }
  const tasks = [task, source("next", [task.id])];
  const run: TaskRun = opts.planning ? { status: "pending" } : opts.pending ? { status: "pending" } : {
    ...prepare(root, "test", task, plan), status: opts.prepared ? "prepared" : opts.running ? "running" : "failed",
    error: opts.running ? undefined : "old no-commit error",
    tests: opts.running ? undefined : [{ command: "git diff --check", outcome: "failed" }, { command: "npm test", outcome: "not-run" }],
  };
  const entries = [{ type: "custom", customType: "project-plan-state", data: {
    root, phase: opts.planning ? "planning" : "dispatch", path: plan,
    approvedHash: createHash("sha256").update(markdown).digest("hex"),
    draft: opts.planning ? undefined : { filename: "PLAN.md", markdown, tasks, globalTests: ["git diff --check"] },
    slug: "test", runs: { contracts: run },
  } }];
  const tools = new Map(), events = new Map(), widgets = new Map(), statuses = new Map();
  const nested: unknown[] = [], shown: string[] = [];
  let choice = "a", duringReview = () => {};
  const theme = { fg: (_: string, text: string) => text };
  const ctx = {
    cwd: root, hasUI: true, mode: "tui", tools: [{ name: "subagent" }],
    sessionManager: { getBranch: () => structuredClone(entries) },
    ui: { theme, setStatus: (key: string, text?: string) => statuses.set(key, text), setWidget: (key: string, content: any) => widgets.set(key, content), notify() {},
      custom(factory: Function) {
        return new Promise((resolve) => {
          const overlay = factory({ terminal: { rows: 80 }, requestRender() {} }, theme, {}, resolve);
          shown.push(...overlay.render(180));
          duringReview();
          overlay.handleInput(choice);
        });
      },
    },
    async executeTool(name: string, input: unknown) {
      assert.equal(events.get("tool_call")({ toolName: name, parentToolCallId: "tool-test", input }, ctx), undefined);
      nested.push(input);
      return { isError: false, result: { content: [], details: { status: "started", agent: (input as { agent?: string }).agent } } };
    },
  };
  projectPlan({
    registerTool: (tool: { name: string }) => tools.set(tool.name, tool), registerCommand() {},
    on: (name: string, handler: Function) => events.set(name, handler),
    appendEntry: (customType: string, data: any) => entries.push({ type: "custom", customType, data: structuredClone(data) }),
    setActiveTools() {}, getAllTools: () => [...tools.values()],
  } as unknown as Parameters<typeof projectPlan>[0]);
  events.get("session_start")({}, ctx);
  return {
    root, run, shown, nested, ctx, events, widgets, statuses,
    review: (key: string, callback = () => {}) => { choice = key; duringReview = callback; },
    call: async (name: string, params: unknown = {}) => tools.get(name).execute("tool-test", params, undefined, undefined, ctx),
    latest: () => entries.findLast((e) => e.customType === "project-plan-state")!.data.runs.contracts,
    draft: () => (entries.findLast((e) => e.customType === "project-plan-state")!.data as any).draft,
    audit: () => entries.findLast((e) => e.customType === "project-plan-audit")?.data as any,
  };
}

const id = { id: "contracts" };
const recover = { ...id, reason: "Validate the read-only contracts check" };

test("the plan state is not drawn in the footer or above the prompt", (t) => {
  const f = fixture(t, { planning: true });
  assert.equal(f.widgets.get("project-plan-status"), undefined);
  assert.equal(f.statuses.get("project-plan"), undefined);
});

test("approved verification succeeds with no Git commit and releases its dependent", async (t) => {
  const f = fixture(t, { verification: true, running: true });
  const result = await f.call("plan_integrate_task", id);
  assert.match(result.content[0].text, /validée sans commit.*Next ready: next/);
  assert.equal(f.latest().status, "integrated");
  assert.equal(f.latest().commit, undefined);
  assert.equal(git(f.root, "rev-parse", "HEAD"), f.run.base);
  assert.match((await f.call("plan_status")).content[0].text, /Ready: next/);
  assert.equal(f.audit().outcome, "validée sans commit");
});

test("unexpected no diff fails the implementation task and retains the worktree", async (t) => {
  const f = fixture(t, { running: true });
  await assert.rejects(f.call("plan_integrate_task", id), /no implementation changes/);
  assert.equal(f.latest().status, "failed");
  assert.ok(existsSync(f.run.worktree!));
  assert.match((await f.call("plan_status")).content[0].text, /contracts: failed.*no implementation changes[\s\S]*Ready: none/);
});

test("a verification worker cannot complete without a commit if its index is dirty", async (t) => {
  const f = fixture(t, { verification: true, running: true });
  const file = join(f.run.worktree!, "base.txt");
  writeFileSync(file, "staged change\n");
  git(f.run.worktree!, "add", "base.txt");
  writeFileSync(file, "base\n");
  assert.equal(git(f.run.worktree!, "diff", "--name-only", "HEAD"), "");
  await assert.rejects(f.call("plan_integrate_task", id), /outside task ownership/);
  assert.equal(f.latest().status, "failed");
  assert.equal(git(f.run.worktree!, "diff", "--cached", "--name-only"), "base.txt");
  assert.equal(git(f.root, "rev-parse", "HEAD"), f.run.base);
});

test("old failed verification: agent boolean is insufficient; user refusal and approval are audited", async (t) => {
  const f = fixture(t);
  await assert.rejects(f.call("plan_integrate_task", { ...id, recoverFailed: true }), /plan_recover_task/);
  f.ctx.hasUI = false;
  await assert.rejects(f.call("plan_recover_task", recover), /interactive Pi terminal/);
  f.ctx.hasUI = true;
  f.review("p");
  assert.equal((await f.call("plan_recover_task", recover)).details.approved, false);
  assert.equal(f.audit().decision, "not approved");
  assert.equal(f.latest().status, "failed");
  assert.ok(existsSync(f.run.worktree!));
  assert.match(f.shown.join("\n"), /contracts[\s\S]*old no-commit error[\s\S]*Validate the read-only contracts check[\s\S]*git diff --check — failed[\s\S]*npm test — not-run/);
  f.review("a");
  const result = await f.call("plan_recover_task", recover);
  assert.match(result.content[0].text, /validée sans commit.*Next ready: next/);
  assert.equal(f.latest().status, "integrated");
  assert.equal(git(f.root, "rev-parse", "HEAD"), f.run.base);
  assert.equal(f.audit().decision, "approved");
  assert.equal(f.audit().reason, recover.reason);
  assert.equal(f.audit().outcome, "validée sans commit");
  assert.equal(f.audit().tests[0].outcome, "failed");
});

test("approval goes stale when a tracked or untracked file changes content without a status change", async (t) => {
  const f = fixture(t);
  for (const filename of ["base.txt", "new.txt"]) {
    const path = join(f.run.worktree!, filename);
    writeFileSync(path, "before\n");
    const status = git(f.run.worktree!, "status", "--porcelain");
    f.review("a", () => writeFileSync(path, "during\n"));
    await assert.rejects(f.call("plan_recover_task", recover), /approval is stale/);
    assert.equal(git(f.run.worktree!, "status", "--porcelain"), status);
    assert.equal(f.latest().status, "failed");
    assert.equal(f.audit().outcome, "stale");
    assert.ok(existsSync(f.run.worktree!));
  }
  assert.equal(git(f.root, "rev-parse", "HEAD"), f.run.base);
});

test("recovery integrates only after approval and rejects out-of-scope changes before staging", async (t) => {
  const f = fixture(t);
  const outside = join(f.run.worktree!, "unexpected.txt");
  writeFileSync(join(f.run.worktree!, "base.txt"), "worker\n");
  writeFileSync(outside, "outside\n");
  await assert.rejects(f.call("plan_recover_task", recover), /outside task ownership/);
  assert.equal(f.latest().status, "failed");
  assert.equal(git(f.run.worktree!, "diff", "--cached", "--name-only"), "");
  rmSync(outside);
  const result = await f.call("plan_recover_task", recover);
  assert.equal(git(f.root, "show", "HEAD:base.txt"), "worker");
  assert.equal(result.details.commit, git(f.root, "rev-parse", "HEAD"));
  assert.equal(result.details.commit, f.audit().commit);
  assert.match(result.content[0].text, /Next ready: next/);
});

test("Git integration failure leaves task failed, main HEAD unchanged and worker retained", async (t) => {
  const f = fixture(t);
  writeFileSync(join(f.run.worktree!, "base.txt"), "worker\n");
  writeFileSync(join(f.root, "base.txt"), "main\n");
  git(f.root, "add", "base.txt"); git(f.root, "commit", "-m", "main change");
  const head = git(f.root, "rev-parse", "HEAD");
  await assert.rejects(f.call("plan_recover_task", recover), /Integration failed.*cherry-pick aborted/);
  assert.equal(git(f.root, "rev-parse", "HEAD"), head);
  assert.equal(git(f.root, "status", "--porcelain"), "");
  assert.equal(f.latest().status, "failed");
  assert.equal(f.audit().outcome, "integration failed");
  assert.ok(existsSync(f.run.worktree!));
  assert.match((await f.call("plan_status")).content[0].text, /Ready: none/);
});

test("pre-plan conflicts: no direct spawn; approval launches the scoped worker, Git still must be finalized", async (t) => {
  const f = fixture(t, { planning: true });
  const proposal = { purpose: "test", markdown: "# Test", tasks: [{ ...source("next"), type: "implementation" as const, complexity: "simple" as const, reason: "wire the next step" }], globalTests: ["git diff --check"] };
  const file = join(f.root, "base.txt");
  git(f.root, "switch", "-c", "side");
  writeFileSync(file, "side\n"); git(f.root, "commit", "-am", "side");
  git(f.root, "switch", "main");
  writeFileSync(file, "main\n"); git(f.root, "commit", "-am", "main");
  assert.throws(() => git(f.root, "merge", "side"), /Command failed/);
  await assert.rejects(f.call("propose_plan", proposal), /Unresolved Git conflicts.*plan_resolve_conflicts/);
  const blocked = f.events.get("tool_call")({ toolName: "subagent", input: {} }, f.ctx);
  assert.equal(blocked.block, true);
  f.review("p");
  await f.call("plan_resolve_conflicts");
  assert.equal(f.nested.length, 0);
  f.review("a", () => writeFileSync(file, "changed during review\n"));
  await assert.rejects(f.call("plan_resolve_conflicts"), /Git state changed during review/);
  assert.equal(f.nested.length, 0);
  f.review("a");
  const { details: { name } } = await f.call("plan_resolve_conflicts");
  assert.deepEqual(f.nested.map((i: any) => [i.agent, i.cwd, i.name]), [["debugger", f.root, name]]);
  assert.match((f.nested[0] as { task: string }).task, /base.txt.*Never commit/);
  await assert.rejects(f.call("propose_plan", proposal), /still running/);
  f.events.get("message_end")({ message: { role: "custom", customType: "subagent_result", details: { name } } }, f.ctx);
  writeFileSync(file, "resolved\n"); git(f.root, "add", "base.txt");
  await assert.rejects(f.call("propose_plan", proposal), /operation in progress/);
  git(f.root, "commit", "-m", "user reviewed merge");
  assert.match((await f.call("propose_plan", proposal)).content[0].text, /ready for review/);
});

test("spawn guard enforces the frozen approved role and refuses model overrides", async (t) => {
  const f = fixture(t, { typed: true, prepared: true });
  const spawn = (agent: string, extra: Record<string, unknown> = {}) =>
    ({ agent, name: "test-contracts", cwd: f.run.worktree, task: "brief", ...extra });
  const wrong = f.events.get("tool_call")({ toolName: "subagent", input: spawn("worker") }, f.ctx);
  assert.equal(wrong.block, true);
  assert.match(wrong.reason, /frozen approved agent "coder"/);
  const forced = f.events.get("tool_call")({ toolName: "subagent", input: spawn("coder", { model: "opencode-go/deepseek-v4.1-flash" }) }, f.ctx);
  assert.equal(forced.block, true);
  assert.match(forced.reason, /Model overrides are refused/);
  const approved = spawn("coder");
  assert.equal(f.events.get("tool_call")({ toolName: "subagent", input: approved }, f.ctx), undefined);
  assert.match(approved.task, /approved task contracts \(contracts\) as agent coder/);
  f.events.get("tool_result")({ toolName: "subagent", details: { status: "started", agent: "worker" }, input: { name: "test-contracts" } }, f.ctx);
  assert.equal(f.latest().status, "prepared");
  f.events.get("tool_result")({ toolName: "subagent", details: { status: "started", agent: "coder" }, input: { name: "test-contracts" } }, f.ctx);
  assert.equal(f.latest().status, "running");
  const status = (await f.call("plan_status")).content[0].text;
  assert.match(status, /contracts: running.*· coder \(repli worker\) implementation\/standard — wiring needed/);
  assert.match(status, /next: pending.*· worker/);
});

test("propose_plan requires type, reason and complexity per task and freezes the approved role", async (t) => {
  const f = fixture(t, { planning: true });
  const proposal = { purpose: "test", markdown: "# Test", tasks: [source("next")], globalTests: ["git diff --check"] };
  await assert.rejects(f.call("propose_plan", proposal), /declare a task type/);
  await assert.rejects(f.call("propose_plan", { ...proposal, tasks: [{ ...source("next"), type: "exploration" as const, reason: "map the area" }] }), /needs a complexity/);
  const exploration = { ...source("next"), type: "exploration" as const, complexity: "simple" as const, reason: "map the area", files: [] as string[], allowNoChanges: true };
  assert.match((await f.call("propose_plan", { ...proposal, tasks: [exploration] })).content[0].text, /ready for review/);
  assert.equal(f.draft().tasks[0].role, "scout");
  assert.match(f.draft().markdown, /Tâche exploration.*— map the area[\s\S]*Rôle approuvé : scout/);
  await assert.rejects(f.call("propose_plan", { ...proposal, tasks: [{ ...source("next"), type: "exploration" as const, complexity: "simple" as const, reason: "map" }] }), /own no files/);
  // The approved fallback is displayed with every DeepSeek-backed role.
  assert.match((await f.call("propose_plan", { ...proposal, tasks: [{ ...source("next"), type: "implementation" as const, complexity: "standard" as const, reason: "wiring" }] })).content[0].text, /ready for review/);
  assert.match(f.draft().markdown, /Rôle approuvé : coder — repli approuvé si la région bloque : worker \(GLM-5\.3 Low\)/);
  // Local exclusion of DeepSeek routes both coder and fast-coder to the approved fallback with a visible reason.
  mkdirSync(join(f.root, ".pi"), { recursive: true });
  writeFileSync(join(f.root, ".pi", "project-plan.json"), JSON.stringify({ allowGlobalFastCoder: false }));
  git(f.root, "add", ".pi"); git(f.root, "commit", "-m", "exclude deepseek");
  const simple = { ...source("next"), type: "implementation" as const, complexity: "simple" as const, reason: "tiny fix" };
  assert.match((await f.call("propose_plan", { ...proposal, tasks: [simple] })).content[0].text, /ready for review/);
  const frozen = f.draft().tasks[0];
  assert.equal(frozen.role, "worker");
  assert.match(frozen.roleNote!, /fast-coder \(DeepSeek\) exclu/);
  assert.match(f.draft().markdown, /Rôle approuvé : worker — fast-coder \(DeepSeek\) exclu par .pi\/project-plan\.json/);
  const mixed = [
    { ...source("next"), type: "implementation" as const, complexity: "standard" as const, reason: "wiring" },
    { ...source("review"), type: "research" as const, complexity: "simple" as const, reason: "public question", files: [] as string[], allowNoChanges: true },
    { ...source("core"), type: "implementation" as const, complexity: "complex" as const, reason: "hard change", files: ["core.txt"] },
  ];
  await f.call("propose_plan", { ...proposal, tasks: mixed });
  assert.deepEqual(f.draft().tasks.map((task: Task) => task.role), ["worker", "researcher-regional", "complex-coder-regional"]);
  writeFileSync(join(f.root, ".pi", "project-plan.json"), "not json");
  git(f.root, "add", ".pi"); git(f.root, "commit", "-m", "break config");
  await assert.rejects(f.call("propose_plan", { ...proposal, tasks: [simple] }), /Malformed JSON.*refusing fast-coder/);
});

test("prepare_task returns the approved agent and the tester brief lists the approved test files", async (t) => {
  const f = fixture(t, { tester: true, pending: true });
  const result = await f.call("plan_prepare_task", id);
  assert.match(result.content[0].text, /"agent":"tester"/);
  assert.match(result.content[0].text, /approved test files/);
  assert.match(result.content[0].text, /base\.txt/);
  assert.ok(!result.content[0].text.includes("Approved overall plan")); // One shared brief, never the full plan Markdown.
  assert.equal(result.details.agent, "tester");
  assert.equal(f.latest().status, "prepared");
});

test("a regional block or a later DeepSeek exclusion uses the approved fallback on the first retry only", async (t) => {
  const f = fixture(t, { fast: true }); // Frozen simple implementation on DeepSeek fast-coder, run failed.
  mkdirSync(join(f.root, ".pi"), { recursive: true });
  writeFileSync(join(f.root, ".pi", "project-plan.json"), JSON.stringify({ allowGlobalFastCoder: false }));
  const retried = await f.call("plan_retry_task", id);
  assert.equal(retried.details.agent, "worker"); // The fallback the approved plan displays, never another provider.
  assert.equal(retried.details.cwd, f.run.worktree); // Same worktree, same owned files.
  assert.equal(retried.details.name, "test-contracts-retry-1"); // New attempt and name: no resume of the blocked session.
  assert.match(retried.content[0].text, /Regional fallback.*do not resume the blocked "fast-coder" session/);
  assert.equal(f.latest().status, "prepared");
  assert.equal(f.latest().role, "worker");
  const spawn = { agent: "worker", name: "test-contracts-retry-1", cwd: f.run.worktree, task: "brief" };
  assert.equal(f.events.get("tool_call")({ toolName: "subagent", input: { ...spawn, agent: "fast-coder" } }, f.ctx).block, true); // The old loadout stays blocked.
  assert.equal(f.events.get("tool_call")({ toolName: "subagent", input: spawn }, f.ctx), undefined);
  f.events.get("tool_result")({ toolName: "subagent", details: { status: "started", agent: "worker" }, input: { name: spawn.name } }, f.ctx);
  assert.equal(f.latest().status, "running");
  // A second regional block resumes the fallback session: one fallback, no ping-pong.
  await f.call("plan_fail_task", { ...id, reason: REGION_ERROR });
  const again = await f.call("plan_retry_task", id);
  assert.match(again.content[0].text, /subagent_message/);
  assert.equal(again.details.agent, undefined);
  assert.equal(f.latest().role, "worker");
  assert.equal(f.latest().fallbackUsed, true);
  // A missing fallback session is replaced with a fresh name in the same worktree, role kept.
  const respawned = await f.call("plan_respawn_task", id);
  assert.equal(respawned.details.agent, "worker");
  assert.equal(respawned.details.cwd, f.run.worktree);
  assert.equal(respawned.details.name, "test-contracts-retry-2");
  assert.equal(f.latest().role, "worker");
  assert.equal(f.latest().fallbackUsed, true);
});

test("other worker errors keep the same role and session: no fallback", async (t) => {
  const f = fixture(t, { fast: true }); // Failed with an unrelated error.
  const retried = await f.call("plan_retry_task", id);
  assert.match(retried.content[0].text, /Spawn the prepared worker/);
  assert.equal(retried.details.agent, undefined);
  assert.equal(f.latest().status, "prepared");
  assert.equal(f.latest().role, undefined); // Still the frozen fast-coder.
  assert.equal(f.latest().fallbackUsed, undefined);
  const spawn = { agent: "fast-coder", name: "test-contracts", cwd: f.run.worktree, task: "brief" };
  assert.equal(f.events.get("tool_call")({ toolName: "subagent", input: spawn }, f.ctx), undefined); // Same role, same session.
});

test("a known exclusion is applied at prepare time and a malformed config refuses DeepSeek", async (t) => {
  const f = fixture(t, { fast: true, pending: true });
  mkdirSync(join(f.root, ".pi"), { recursive: true });
  writeFileSync(join(f.root, ".pi", "project-plan.json"), JSON.stringify({ allowGlobalFastCoder: false }));
  git(f.root, "add", ".pi"); git(f.root, "commit", "-m", "exclude deepseek");
  const prepared = await f.call("plan_prepare_task", id);
  assert.equal(prepared.details.agent, "worker");
  assert.equal(f.latest().role, "worker");
  assert.match(prepared.content[0].text, /"agent":"worker"/);
  const g = fixture(t, { fast: true, pending: true });
  mkdirSync(join(g.root, ".pi"), { recursive: true });
  writeFileSync(join(g.root, ".pi", "project-plan.json"), "not json");
  await assert.rejects(g.call("plan_prepare_task", id), /Malformed JSON.*refusing fast-coder/); // Fail-safe, readable, no worktree.
});

test("regional result is recorded, and the researcher fallback gets a web-only public brief", async (t) => {
  const f = fixture(t, { researcher: true, prepared: true });
  const run = { agent: "researcher", name: "test-contracts", cwd: f.run.worktree, task: "brief" };
  f.events.get("message_end")({ message: { role: "custom", customType: "subagent_result", content: `Sub-agent "test-contracts" failed.`, details: { name: run.name, errorMessage: REGION_ERROR } } }, f.ctx);
  assert.equal(f.latest().status, "failed");
  assert.equal(f.latest().error, REGION_ERROR);
  const retried = await f.call("plan_retry_task", id);
  assert.equal(retried.details.agent, "researcher-regional"); // MiMo fallback, web only.
  assert.equal(retried.details.cwd, f.run.worktree);
  const mi = { agent: "researcher-regional", name: "test-contracts-retry-1", cwd: f.run.worktree, task: "brief" };
  assert.equal(f.events.get("tool_call")({ toolName: "subagent", input: mi }, f.ctx), undefined);
  assert.ok(!mi.task.includes(f.run.worktree!)); // Public brief only: no local path.
  assert.match(mi.task, /researcher \(web only\)/);
  assert.match(mi.task, /Never include local file paths/);
  const g = fixture(t, { researcher: true, running: true });
  g.events.get("message_end")({ message: { role: "custom", customType: "subagent_result", content: REGION_ERROR, details: { name: "test-contracts", errorMessage: "Rate limit exceeded" } } }, g.ctx);
  assert.equal(g.latest().status, "running"); // Agent-written content is not a provider rejection.
});

test("cancellation and timeout affect only a recorded running plan worker", (t) => {
  const f = fixture(t, { running: true });
  const guard = f.events.get("tool_call");
  assert.equal(guard({ toolName: "subagent_cancel", input: { name: "another-worker" } }, f.ctx).block, true);
  assert.equal(guard({ toolName: "subagent_cancel", input: { name: "test-contracts" } }, f.ctx), undefined);
  const ended = f.events.get("message_end");
  ended({ message: { role: "custom", customType: "subagent_result", details: { name: "another-worker", status: "cancelled" } } }, f.ctx);
  assert.equal(f.latest().status, "running");
  ended({ message: { role: "custom", customType: "subagent_result", details: { name: "test-contracts", status: "timeout" } } }, f.ctx);
  assert.equal(f.latest().status, "failed");
  assert.match(f.latest().error!, /timed out/);
  assert.equal(f.latest().worktree, f.run.worktree);
});

test("researcher and fast-coder briefs: no local paths for public research; model decision from the approved project", async (t) => {
  const r = fixture(t, { researcher: true, prepared: true });
  const spawn = { agent: "researcher", name: "test-contracts", cwd: r.run.worktree, task: "brief" };
  assert.equal(r.events.get("tool_call")({ toolName: "subagent", input: spawn }, r.ctx), undefined);
  assert.ok(!spawn.task.includes(r.run.worktree!)); // No absolute worktree path in the public question.
  assert.match(spawn.task, /Never include local file paths/);
  const g = fixture(t, { fast: true, prepared: true });
  const fast = { agent: "fast-coder", name: "test-contracts", cwd: g.run.worktree, task: "brief" };
  assert.equal(g.events.get("tool_call")({ toolName: "subagent", input: fast }, g.ctx), undefined);
  assert.match(fast.task, /Model decision: the user approved this plan assigning fast-coder/);
  assert.ok(!fast.task.includes("Approved plan context")); // No full plan Markdown in any brief.
});
