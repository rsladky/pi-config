/**
 * Tests for the RPC surface prototype. Runs a FAKE Node child (no `pi`,
 * no model, no network): `node -e <script>` speaking the documented JSONL
 * RPC protocol. Real process spawns on real Windows, real kills.
 *
 * Run: node --test pi-extension/subagents/rpc-surface.test.ts
 */

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PiRpcChild, JsonlReader, buildChildEnv, type PiRpcChildOptions } from "./rpc-surface.ts";
import { __test__ } from "./index.ts";
import { readSubagentLoadout } from "./session.ts";
import { cancelRunByName } from "./lifecycle.ts";
import { assertRpcRoleContract, assertTesterWorktree, verifyLinkedGitWorktree } from "./rpc-roles.ts";

// ── Fake child: speaks the Pi 1.7 RPC JSONL protocol ──────────────────────────

const FAKE_CHILD = `
const fs = require("fs");
const path = require("path");
const sessionFlag = process.argv.indexOf("--session");
const sessionFile = sessionFlag >= 0 ? process.argv[sessionFlag + 1] : null;
if (sessionFile) {
  fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
  if (!fs.existsSync(sessionFile)) {
    fs.writeFileSync(sessionFile, JSON.stringify({ type: "session", version: 3, id: "fake-rpc-session", timestamp: new Date().toISOString(), cwd: process.cwd() }) + "\\n");
  }
}
let lastText = null;
let buf = "";
let stdinOpen = true;
process.stdin.on("data", (c) => {
  buf += c.toString("utf-8");
  let lf;
  while ((lf = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, lf);
    buf = buf.slice(lf + 1);
    handle(line.trim());
  }
});
process.stdin.on("end", () => {
  // Orderly shutdown per docs: stdin EOF means exit (except in stubborn mode).
  if (!process.env.FAKE_STUBBORN) process.exit(0);
});

function out(rec) { process.stdout.write(JSON.stringify(rec) + "\\n"); }
function respond(id, command, success, data, error) {
  const r = { type: "response", command, success };
  if (id) r.id = id;
  if (data !== undefined) r.data = data;
  if (error !== undefined) r.error = error;
  out(r);
}

let sent = 0; // 0 = initial, 1 = post-steer text

function handle(line) {
  if (!line) return;
  let cmd;
  try { cmd = JSON.parse(line); } catch { return; }
  switch (cmd.type) {
    case "get_env": {
      const keys = {};
      for (const k of Object.keys(process.env)) keys[k] = 1;
      respond(cmd.id, "get_env", true, { keys });
      return;
    }
    case "get_argv": {
      respond(cmd.id, "get_argv", true, { argv: process.argv });
      return;
    }
    case "get_last_assistant_text": {
      respond(cmd.id, "get_last_assistant_text", true, { text: lastText });
      return;
    }
    case "spew": {
      // Bounded-stderr check: dump 20KB of stderr, then answer normally.
      process.stderr.write("x".repeat(20 * 1024));
      respond(cmd.id, "spew", true, { ok: 1 });
      return;
    }
    case "boom": {
      respond(cmd.id, "boom", false, undefined, "boom failed on purpose");
      return;
    }
    case "prompt": {
      if (sessionFile) fs.appendFileSync(sessionFile + ".prompts", JSON.stringify(cmd.message) + "\\n");
      if (cmd.message === "DIALOG" || cmd.message.includes("DIALOG")) { runWithDialog(cmd); return; }
      if (cmd.message === "WAIT" || cmd.message.includes("WAIT")) { // paused run: only steer/abort can finish it
        respond(cmd.id, "prompt", true, { disposition: "started" });
        out({ type: "agent_start" });
        return;
      }
      if (cmd.message === "HANDLED") { // consumed by an extension: no run starts
        respond(cmd.id, "prompt", true, { disposition: "handled" });
        return;
      }
      if (cmd.message === "CRASH") { // dies after prompt:started, before settled
        respond(cmd.id, "prompt", true, { disposition: "started" });
        out({ type: "agent_start" });
        process.exit(3);
        return;
      }
      if (cmd.message === "FAILSTREAM") { // provider failure mid-stream
        respond(cmd.id, "prompt", true, { disposition: "started" });
        out({ type: "agent_start" });
        out({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "partial..." } });
        out({ type: "message_update", assistantMessageEvent: { type: "error", error: { message: "provider 500" } } });
        finishRun();
        return;
      }
      if (cmd.message === "FAILMESSAGE") { // canonical Pi 1.7 final-message failure
        respond(cmd.id, "prompt", true, { disposition: "started" });
        out({ type: "agent_start" });
        out({ type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage: "provider exhausted" } });
        finishRun();
        return;
      }
      respond(cmd.id, "prompt", true, { disposition: "started" });
      out({ type: "agent_start" });
      // CRLF tolerance + U+2028 inside a JSON string (readline would split it).
      lastText = "hello\\u2028world";
      out({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "hello\\u2028world" } });
      finishRun();
      return;
    }
    case "steer": {
      respond(cmd.id, "steer", true, { disposition: "queued" });
      lastText = "-steered";
      out({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "-steered" } });
      finishRun();
      return;
    }
    case "abort": {
      // Real pi waits for idle then responds; the settled event carries aborted.
      respond(cmd.id, "abort", true, undefined);
      out({ type: "agent_end", messages: [], willRetry: false });
      out({ type: "agent_settled", aborted: true });
      return;
    }
    case "clear_queue": {
      respond(cmd.id, "clear_queue", true, { steering: [], followUp: [] });
      return;
    }
    case "get_state": {
      respond(cmd.id, "get_state", true, { sessionId: "fake", isStreaming: sent > 0 });
      return;
    }
    default:
      respond(cmd.id, cmd.type, true, undefined);
  }
}

function finishRun() {
  sent++;
  out({ type: "agent_end", messages: [], willRetry: false });
  out({ type: "agent_settled", aborted: false });
}

function runWithDialog(cmd) {
  respond(cmd.id, "prompt", true, { disposition: "started" });
  out({ type: "agent_start" });
  out({ type: "extension_ui_request", id: "ui-1", method: "select", title: "Pick one", options: ["a", "b"], timeout: 60000 });
  pendingUi = cmd.id;
}

let pendingUi = null;
const realHandle = handle;
// Intercept extension_ui_response for the dialog flow.
process.stdin.on("data", (c) => {
  const s = c.toString("utf-8");
  if (s.includes("extension_ui_response")) {
    const line = s.split("\\n").find((l) => l.includes("extension_ui_response"));
    if (line) {
      const r = JSON.parse(line);
      lastText = "picked:" + (r.value ?? "none");
      out({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: lastText } });
      finishRun();
      pendingUi = null;
    }
  }
});
`;

function fakeChild(extra: Record<string, string> = {}): { command: string; args: string[]; env: Record<string, string> } {
	return {
		command: process.execPath,
		args: ["-e", FAKE_CHILD],
		env: extra,
	};
}

// ── Unit: framing ─────────────────────────────────────────────────────────────

test("JsonlReader splits on LF only, tolerates CRLF and U+2028 inside records", () => {
	const r = new JsonlReader();
	const recs = r.push(Buffer.from('{"type":"a","v":"x\\u2028y"}\r\n{"type":"b"}\n'));
	assert.equal(recs.length, 2);
	assert.equal(recs[0].v, "x\u2028y");
	assert.equal(recs[1].type, "b");
	// A record split across chunks still parses once the LF arrives.
	const part = r.push(Buffer.from('{"type":"c",'));
	assert.equal(part.length, 0);
	assert.equal(r.push(Buffer.from('"v":1}\n')).length, 1);
});

test("buildChildEnv whitelists essentials and never passes PI_* or session vars", () => {
	const env = buildChildEnv({ PI_SESSION_FILE: "/parent/session.jsonl", CUSTOM: "yes" });
	assert.equal(env.CUSTOM, "yes"); // caller extras are kept
	assert.equal(env.PI_SESSION_FILE, undefined);
	assert.ok(env.PATH !== undefined || process.env.PATH === undefined);
});

// ── Integration: real child process, real protocol ────────────────────────────

test("run() resolves exactly once with accumulated text (CRLF + U+2028 safe)", async () => {
	const f = fakeChild();
	const child = new PiRpcChild({ command: f.command, args: f.args, env: f.env });
	try {
		const result = await child.run("hello");
		assert.equal(result.text, "hello\u2028world");
		assert.equal(result.aborted, false);
	} finally {
		await child.stop();
	}
});

test("commands correlate by id, not order", async () => {
	const f = fakeChild();
	const child = new PiRpcChild({ command: f.command, args: f.args, env: f.env });
	try {
		// get_state's response is delayed by the fake child? It answers in
		// order here — but the client resolves by id regardless.
		const p1 = child.send({ type: "get_state" });
		const p2 = child.send({ type: "boom" });
		await assert.rejects(p2, /boom failed on purpose/);
		assert.equal((await p1 as { sessionId: string }).sessionId, "fake");
	} finally {
		await child.stop();
	}
});

test("failed command rejects with the server error message", async () => {
	const f = fakeChild();
	const child = new PiRpcChild({ command: f.command, args: f.args, env: f.env });
	try {
		await assert.rejects(child.send({ type: "boom" }), /boom failed on purpose/);
	} finally {
		await child.stop();
	}
});

test("steer() queues mid-run and its delta lands in the same single result", async () => {
	const f = fakeChild();
	const child = new PiRpcChild({ command: f.command, args: f.args, env: f.env });
	try {
		const runP = child.run("WAIT"); // paused run: nothing settles until we steer
		await child.steer("do this instead");
		const result = await runP;
		assert.equal(result.text, "-steered");
	} finally {
		await child.stop();
	}
});

test("extension_ui_request (dialog bridge for ask_question) round-trips", async () => {
	const f = fakeChild();
	const seen: string[] = [];
	const child = new PiRpcChild({
		command: f.command,
		args: f.args,
		env: f.env,
		onUiRequest: (req) => {
			seen.push(req.method);
			assert.equal(req.options?.[1], "b");
			child.respondUi(req.id, { value: req.options![1] });
		},
	});
	try {
		const result = await child.run("DIALOG");
		assert.deepEqual(seen, ["select"]);
		assert.equal(result.text, "picked:b");
	} finally {
		await child.stop();
	}
});

test("AbortSignal: graceful close, then targeted hard kill of our one process", async () => {
	const f = fakeChild();
	const ac = new AbortController();
	const child = new PiRpcChild({
		command: f.command,
		args: f.args,
		env: { ...f.env, FAKE_STUBBORN: "1" }, // child ignores stdin EOF: forces the kill path
		signal: ac.signal,
		graceSeconds: 1,
	});
	const pid = child.pid;
	assert.ok(pid !== undefined);
	const runP = child.run("WAIT"); // paused run, still active when we abort
	ac.abort();
	const result = await runP;
	assert.equal(result.aborted, true);
	// Our process is gone (taskkill /T /F on Windows covers descendants).
	const deadline = Date.now() + 15000;
	let alive = true;
	while (Date.now() < deadline) {
		try { alive = process.kill(pid, 0); } catch { alive = false; }
		if (!alive) break;
		await new Promise((r) => setTimeout(r, 250));
	}
	assert.equal(alive, false, "stubborn child must be dead after abort");
});

test("stop() lets a well-behaved child exit orderly (no kill needed)", async () => {
	const f = fakeChild();
	const child = new PiRpcChild({ command: f.command, args: f.args, env: f.env });
	await child.send({ type: "get_state" });
	await child.stop(); // child exits on stdin EOF per docs
	assert.equal(child.pid !== undefined, true); // pid recorded; process exited via exit event
	await new Promise((r) => setTimeout(r, 500));
	let alive = true;
	try {
		alive = process.kill(child.pid!, 0);
	} catch {
		alive = false; // ESRCH on Windows: process is gone
	}
	assert.equal(alive, false);
});

test("child env carries no parent PI_* variables", async () => {
	const f = fakeChild();
	process.env.PI_MODEL = "parent-model"; // simulate parent session context
	const child = new PiRpcChild({ command: f.command, args: f.args, env: f.env });
	try {
		const data = (await child.send({ type: "get_env" })) as { keys: Record<string, number> };
		assert.equal(data.keys.PI_MODEL, undefined);
	} finally {
		delete process.env.PI_MODEL;
		await child.stop();
	}
});

// ── Review fixes: failure paths, guards, and resource bounds ──────────────────

test("exit after prompt:started but before agent_settled rejects the run (no hang)", async () => {
	const f = fakeChild();
	const child = new PiRpcChild({ command: f.command, args: f.args, env: f.env });
	await assert.rejects(child.run("CRASH"), /pi rpc child exited unexpectedly/);
});

test("spawn failure (bad executable) rejects commands, never hangs", async () => {
	const child = new PiRpcChild({
		command: "Z:\definitely\not\an\executable.exe",
		args: ["--mode", "rpc"],
	});
	await assert.rejects(child.send({ type: "get_state" }), /failed to start/);
});

test("disposition 'handled' resolves immediately without waiting for agent_settled", async () => {
	const f = fakeChild();
	const child = new PiRpcChild({ command: f.command, args: f.args, env: f.env });
	try {
		const result = await child.run("HANDLED");
		assert.deepEqual(result, { text: "", aborted: false });
	} finally {
		await child.stop();
	}
});

test("model failure event rejects the run; partial text is not passed off as success", async () => {
	const f = fakeChild();
	const child = new PiRpcChild({ command: f.command, args: f.args, env: f.env });
	try {
		await assert.rejects(child.run("FAILSTREAM"), /provider 500/);
	} finally {
		await child.stop();
	}
});

test("a concurrent second run on the same child is rejected", async () => {
	const f = fakeChild();
	const child = new PiRpcChild({ command: f.command, args: f.args, env: f.env });
	try {
		const first = child.run("WAIT");
		await assert.rejects(child.run("hello"), /already active/);
		await child.steer("finish");
		assert.equal((await first).text, "-steered");
	} finally {
		await child.stop();
	}
});

test("an already-aborted AbortSignal never spawns a process", () => {
	const ac = new AbortController();
	ac.abort();
	assert.throws(
		() => new PiRpcChild({ command: process.execPath, args: ["-e", "while(true){}"], signal: ac.signal }),
		/already aborted/,
	);
});

test("stderr is consumed with a bound and never exceeds the cap", async () => {
	const f = fakeChild();
	const child = new PiRpcChild({ command: f.command, args: f.args, env: f.env });
	try {
		await child.send({ type: "spew" }); // child writes 20KB to stderr
		await new Promise((r) => setTimeout(r, 200));
		assert.ok(child.stderrTail().length <= 16 * 1024, "stderr tail must stay bounded");
		// The protocol still works after the spew.
		const state = (await child.send({ type: "get_state" })) as { sessionId: string };
		assert.equal(state.sessionId, "fake");
	} finally {
		await child.stop();
	}
});

test("canonical message_end provider failures reject the run", async () => {
	const f = fakeChild();
	const child = new PiRpcChild({ command: f.command, args: f.args, env: f.env });
	try {
		await assert.rejects(child.run("FAILMESSAGE"), /provider exhausted/);
	} finally {
		await child.stop();
	}
});

// ── Real Scout wiring: native args + fake RPC process, no mux and no model ────

function fakeRpcFactory(captured: { options?: PiRpcChildOptions }) {
	return (options: PiRpcChildOptions) => {
		captured.options = options;
		return new PiRpcChild({
			command: process.execPath,
			args: ["-e", FAKE_CHILD, "--", ...(options.args ?? [])],
			cwd: options.cwd,
			onEvent: options.onEvent,
			onUiRequest: options.onUiRequest,
			graceSeconds: 1,
			commandTimeoutMs: 2_000,
		});
	};
}

function wiringContext(root: string) {
	const parentSession = join(root, "parent.jsonl");
	writeFileSync(parentSession, JSON.stringify({ type: "session", version: 3, id: "parent", cwd: root }) + "\n");
	return {
		cwd: root,
		sessionManager: {
			getSessionFile: () => parentSession,
			getSessionId: () => "parent",
			getSessionDir: () => join(root, "sessions"),
		},
	};
}

async function launchFakeScout(root: string, captured: { options?: PiRpcChildOptions }, name = "scout-rpc", task = "Inspect the code") {
	return __test__.launchSubagent(
		{ agent: "scout", name, task, cwd: root, model: "opencode-go/mimo-v2.6-flash" },
		wiringContext(root),
		{ rpcFactory: fakeRpcFactory(captured) },
	);
}

test("Scout RPC refuses a non-Go model or shell tools before starting a process", () => {
	const params: Parameters<typeof __test__.createRpcRunning>[0] = {
		id: "rejected", name: "rejected", task: "test", startTime: 0,
		sessionFile: "unused", artifactDir: "unused", prompt: "test",
		loadout: {
			agent: "scout", model: "openai/gpt-6.2-sol", toolAllowlist: "read",
			thinking: "low", systemPromptMode: null, identity: null, spawnable: null,
			autoExit: true, cwd: null, agentDir: null, backend: "rpc",
		},
		factory: () => { throw new Error("must not spawn"); },
	};
	assert.throws(() => __test__.createRpcRunning(params), /explicit OpenCode Go model/);
	assert.throws(() => __test__.createRpcRunning({ ...params, loadout: { ...params.loadout, model: "opencode-go/mimo-v2.6-flash", toolAllowlist: "read,bash" } }), /read-only tools allowlist/);
});

test("Scout RPC wiring launches without a pane and resumes the same persistent RPC session", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-scout-rpc-"));
	mkdirSync(join(root, ".pi", "agent"), { recursive: true });
	const first: { options?: PiRpcChildOptions } = {};
	// Hermetic agent dir: the machine's global extensions (rtk.ts) must not leak
	// into this assertion; always-on-extensions.test.ts covers their wiring.
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = join(root, ".pi", "agent");
	try {
		const running = await launchFakeScout(root, first);
		assert.ok(running.rpc);
		assert.equal(running.surface, undefined);
		assert.equal(running.launchScriptFile, undefined);
		const args = first.options!.args!;
		assert.deepEqual(args.slice(0, 2), ["--session", running.sessionFile]);
		assert.ok(args.includes("--no-extensions"));
		assert.ok(args.includes("read,grep,find,ls"));
		assert.equal(args.some((arg) => arg.includes("ask_question")), false);
		assert.equal(args.some((arg) => arg.startsWith("'")), false, "native args must not be shell-escaped");
		assert.equal(args.includes("-e"), false, "built-in-only Scout loads no extension");

		const watcher = new AbortController();
		running.abortController = watcher;
		const result = await __test__.watchSubagent(running, watcher);
		assert.equal(result.exitCode, 0, result.summary);
		assert.equal(result.backend, "rpc");
		assert.equal(result.summary, "hello\u2028world");
		assert.equal(result.sessionId, "fake-rpc-session");
		assert.equal(__test__.runningSubagents.size, 0);

		const loadout = readSubagentLoadout(running.sessionFile)!;
		assert.equal(loadout.backend, "rpc");
		const second: { options?: PiRpcChildOptions } = {};
		const resumed = __test__.createRpcRunning({
			id: "resume-run",
			name: running.name,
			task: "Follow up",
			startTime: Date.now(),
			sessionFile: running.sessionFile,
			loadout,
			prompt: "Follow up",
			artifactDir: join(root, "sessions", "artifacts", "parent"),
			factory: fakeRpcFactory(second),
		});
		assert.deepEqual(second.options!.args!.slice(0, 2), ["--session", running.sessionFile]);
		const resumeWatcher = new AbortController();
		resumed.abortController = resumeWatcher;
		const resumedResult = await __test__.watchSubagent(resumed, resumeWatcher);
		assert.equal(resumedResult.summary, "hello\u2028world");
		assert.equal(resumed.statusState.phase, "waiting");
		const prompts = readFileSync(`${running.sessionFile}.prompts`, "utf8").trim().split("\n").map((line) => JSON.parse(line));
		assert.equal(prompts.length, 2);
		assert.match(prompts[0], /Inspect the code/);
		assert.equal(prompts[1], "Follow up");
	} finally {
		__test__.runningSubagents.clear();
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		rmSync(root, { recursive: true, force: true });
	}
});

test("Scout RPC steering uses the live process and keeps one final result", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-scout-rpc-steer-"));
	mkdirSync(join(root, ".pi", "agent"), { recursive: true });
	const captured: { options?: PiRpcChildOptions } = {};
	try {
		const running = await launchFakeScout(root, captured, "scout-steer", "WAIT");
		const watcher = new AbortController();
		running.abortController = watcher;
		const resultP = __test__.watchSubagent(running, watcher);
		const ack = await __test__.handleRpcSubagentSteer(running, "first line\nsecond line");
		assert.equal((ack.details as any)?.status, "steered");
		const result = await resultP;
		assert.equal(result.summary, "-steered");
		assert.equal(result.exitCode, 0);
	} finally {
		__test__.runningSubagents.clear();
		rmSync(root, { recursive: true, force: true });
	}
});

test("Scout RPC cancels extension dialogs instead of parking without ask_question", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-scout-rpc-dialog-"));
	mkdirSync(join(root, ".pi", "agent"), { recursive: true });
	const captured: { options?: PiRpcChildOptions } = {};
	try {
		const running = await launchFakeScout(root, captured, "scout-dialog", "DIALOG");
		const watcher = new AbortController();
		running.abortController = watcher;
		const result = await __test__.watchSubagent(running, watcher);
		assert.equal(result.exitCode, 0, result.summary);
		assert.equal(result.summary, "picked:none");
	} finally {
		__test__.runningSubagents.clear();
		rmSync(root, { recursive: true, force: true });
	}
});

test("Scout RPC cancellation reuses lifecycle guards and preserves the session", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-scout-rpc-cancel-"));
	mkdirSync(join(root, ".pi", "agent"), { recursive: true });
	const captured: { options?: PiRpcChildOptions } = {};
	try {
		const running = await launchFakeScout(root, captured, "scout-cancel");
		const watcher = new AbortController();
		running.abortController = watcher;
		const resultP = __test__.watchSubagent(running, watcher);
		const outcome = cancelRunByName([running], running.name);
		assert.equal(outcome.status, "cancelled");
		const result = await resultP;
		assert.equal(result.status, "cancelled");
		assert.equal(result.backend, "rpc");
		assert.equal(result.sessionFile, running.sessionFile);
		assert.equal(__test__.runningSubagents.size, 0);
	} finally {
		__test__.runningSubagents.clear();
		rmSync(root, { recursive: true, force: true });
	}
});

for (const [mode, expected] of Object.entries({
	active: ["done"],
	cancelled: ["cancelled"],
	failed: ["cleanup failed"],
	shutdown: [],
	"shutdown-failed": [],
})) {
	test(`watcher reports only to a live parent session (${mode})`, async () => {
		const session = new AbortController();
		const cleanupStarted = Promise.withResolvers<void>();
		const cleanup = Promise.withResolvers<void>();
		const running = {
			id: "reporting-test",
			name: "reporting-test",
			task: "test",
			startTime: Date.now(),
			sessionFile: "",
			rpc: {
				run: async () => ({ text: "done", aborted: false }),
				send: async () => ({}),
				abort() {},
				stop() {
					cleanupStarted.resolve();
					return cleanup.promise;
				},
			},
		} as Parameters<typeof __test__.watchAndReportSubagent>[0];
		const delivered: string[] = [];
		const completion = __test__.watchAndReportSubagent(
			running, session.signal,
			(result) => delivered.push(result.status ?? result.summary),
			(error) => delivered.push(error.message),
		);
		if (mode === "cancelled") running.abortController!.abort();
		await cleanupStarted.promise;
		if (mode.startsWith("shutdown")) session.abort();
		if (mode.endsWith("failed")) cleanup.reject(new Error("cleanup failed"));
		else cleanup.resolve();
		await completion;
		assert.deepEqual(delivered, expected);
	});
}

// ── Background switches and strict role contracts ────────────────────────────

const ALL_OFF = { scout: false, researcher: false, tester: false };

const RESEARCHER_PROFILE = `---
name: researcher
description: test researcher profile
model: opencode-go/mimo-v2.6-flash
thinking: low
tools: web_fetch
session-mode: standalone
system-prompt: append
auto-exit: true
interactive: false
---

Research public pages only.
`;

const TESTER_PROFILE = `---
name: tester
description: test tester profile
model: opencode-go/minimax-m3.1-flash
thinking: medium
tools: read, grep, find, ls, edit, write, bash
session-mode: standalone
system-prompt: append
auto-exit: true
interactive: false
---

Work only in the assigned worktree.
`;

function writeProfile(configDir: string, profile: string): void {
	mkdirSync(join(configDir, "agents"), { recursive: true });
	const name = /^name:\s*(.+)$/m.exec(profile)?.[1]?.trim();
	assert.ok(name, "profile fixture must declare a name");
	writeFileSync(join(configDir, "agents", `${name}.md`), profile);
}

/** Point agent discovery at a temp config dir for one test (restored after). */
async function withAgentConfig<T>(root: string, profiles: string[], fn: () => Promise<T>): Promise<T> {
	const previous = process.env.PI_CODING_AGENT_DIR;
	const configDir = join(root, "agent-config");
	for (const profile of profiles) writeProfile(configDir, profile);
	process.env.PI_CODING_AGENT_DIR = configDir;
	try {
		return await fn();
	} finally {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
	}
}

async function launchFakeRole(
	root: string,
	captured: { options?: PiRpcChildOptions },
	params: { agent: string; name: string; task?: string; cwd?: string; model?: string },
) {
	return __test__.launchSubagent(
		{
			agent: params.agent,
			name: params.name,
			task: params.task ?? "Inspect the code",
			...(params.cwd ? { cwd: params.cwd } : {}),
			...(params.model ? { model: params.model } : {}),
		},
		wiringContext(root),
		{ rpcFactory: fakeRpcFactory(captured) },
	);
}

function capturedTools(options: PiRpcChildOptions): string[] {
	const args = options.args ?? [];
	const index = args.indexOf("--tools");
	assert.ok(index >= 0, "expected a --tools allowlist");
	return args[index + 1].split(",").sort();
}

function makeLinkedWorktree(root: string): { repo: string; worktree: string } {
	const repo = join(root, "repo");
	mkdirSync(repo, { recursive: true });
	const git = (args: string[], cwd: string) =>
		execFileSync("git", args, { cwd, stdio: "ignore", windowsHide: true });
	git(["init", "-q"], repo);
	git(
		[
			"-c",
			"user.email=test@example.invalid",
			"-c",
			"user.name=test",
			"-c",
			"commit.gpgsign=false",
			"commit",
			"--allow-empty",
			"-q",
			"-m",
			"init",
		],
		repo,
	);
	const worktree = join(root, "worktree");
	git(["worktree", "add", "-q", "--detach", worktree, "HEAD"], repo);
	return { repo, worktree };
}

function gitAvailable(): boolean {
	try {
		execFileSync("git", ["--version"], { stdio: "ignore", windowsHide: true });
		return true;
	} catch {
		return false;
	}
}

test("a finished RPC tester can resume in a pane without changing other roles' backends", () => {
	const rpcTester = { agent: "tester", backend: "rpc" } as const;
	assert.equal(__test__.shouldResumeOverRpc(rpcTester, ALL_OFF), false);
	assert.equal(__test__.shouldResumeOverRpc(rpcTester, { ...ALL_OFF, tester: true }), true);
	assert.equal(__test__.shouldResumeOverRpc({ agent: "tester" }, { ...ALL_OFF, tester: true }), false);
	for (const agent of ["scout", "researcher", "researcher-regional"]) {
		assert.equal(__test__.shouldResumeOverRpc({ agent, backend: "rpc" }, ALL_OFF), true);
	}
});

test("background switches select only their support roles; researcher-regional follows researcher", () => {
	assert.equal(__test__.shouldUseRpcBackend("scout", { ...ALL_OFF, scout: true }), true);
	assert.equal(__test__.shouldUseRpcBackend("researcher", { ...ALL_OFF, scout: true }), false);
	assert.equal(__test__.shouldUseRpcBackend("worker", { ...ALL_OFF, scout: true }), false);
	assert.equal(__test__.shouldUseRpcBackend("scout", ALL_OFF), false);

	assert.equal(__test__.shouldUseRpcBackend("researcher", { ...ALL_OFF, researcher: true }), true);
	assert.equal(__test__.shouldUseRpcBackend("researcher-regional", { ...ALL_OFF, researcher: true }), true);
	assert.equal(__test__.shouldUseRpcBackend("researcher-regional", { ...ALL_OFF, scout: true }), false);
	assert.equal(__test__.shouldUseRpcBackend("researcher", ALL_OFF), false);

	assert.equal(__test__.shouldUseRpcBackend("tester", { ...ALL_OFF, tester: true }), true);
	assert.equal(__test__.shouldUseRpcBackend("tester", { ...ALL_OFF, researcher: true }), false);
	assert.equal(__test__.shouldUseRpcBackend("worker", { ...ALL_OFF, tester: true }), false);
});

test("RPC role contract refuses non-Go models, widened allowlists and nested spawning", () => {
	const base = {
		agent: "researcher",
		toolAllowlist: "web_fetch",
		model: "opencode-go/mimo-v2.6-flash",
		cwd: null as string | null,
	};
	assert.equal(assertRpcRoleContract(base), "researcher");
	assert.equal(assertRpcRoleContract({ ...base, agent: "researcher-regional" }), "researcher");
	assert.throws(
		() => assertRpcRoleContract({ ...base, agent: "researcher-regional", toolAllowlist: "web_fetch,bash" }),
		/web-only/,
	);
	assert.throws(() => assertRpcRoleContract({ ...base, model: "openai/gpt-6.2-sol" }), /OpenCode Go/);
	assert.throws(() => assertRpcRoleContract({ ...base, model: null }), /OpenCode Go/);
	assert.throws(() => assertRpcRoleContract({ ...base, toolAllowlist: "web_fetch,read" }), /web-only/);
	assert.throws(() => assertRpcRoleContract({ ...base, toolAllowlist: "web_fetch,bash" }), /web-only/);
	assert.throws(
		() => assertRpcRoleContract({ ...base, toolAllowlist: "web_fetch,ask_question" }),
		/web-only/,
	);
	assert.throws(() => assertRpcRoleContract({ ...base, agent: "worker" }), /supports only/);
	assert.throws(() => assertRpcRoleContract({ ...base, spawnable: ["scout"] }), /cannot spawn/);
});

// ── Researcher: web only, no pane, no disk/shell, cancel + resume ────────────

test("Researcher RPC refuses to fork the parent transcript", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-researcher-rpc-fork-"));
	try {
		await withAgentConfig(root, [RESEARCHER_PROFILE.replace(/^tools:/m, "session-mode: fork\ntools:")], async () => {
			await assert.rejects(launchFakeRole(root, {}, { agent: "researcher", name: "fork", cwd: root }), /cannot fork the parent transcript/);
		});
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("Researcher RPC receives web tools only: no disk, shell, ask_question or spawn", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-researcher-rpc-"));
	const captured: { options?: PiRpcChildOptions } = {};
	try {
		await withAgentConfig(root, [RESEARCHER_PROFILE], async () => {
			const running = await launchFakeRole(root, captured, {
				agent: "researcher",
				name: "researcher-rpc",
				cwd: root,
			});
			assert.ok(running.rpc);
			assert.equal(running.surface, undefined);
			assert.equal(running.launchScriptFile, undefined);

			const tools = capturedTools(captured.options!);
			assert.deepEqual(tools, ["web_fetch"]);
			for (const forbidden of ["read", "write", "edit", "bash", "grep", "find", "ls", "safe_bash", "ask_question"]) {
				assert.equal(tools.includes(forbidden), false, `researcher must not receive ${forbidden}`);
			}
			const args = captured.options!.args!;
			assert.ok(args.includes("--no-extensions"));
			assert.ok(args.includes("--no-context-files"));
			assert.ok(args.includes("--no-skills"));
			assert.ok(args.includes("--no-prompt-templates"));
			assert.equal(args.some((arg) => arg.includes("ask_question")), false);
			assert.equal(args.includes("subagent-done.ts"), false);

			const watcher = new AbortController();
			running.abortController = watcher;
			const result = await __test__.watchSubagent(running, watcher);
			assert.equal(result.exitCode, 0, result.summary);
			assert.equal(result.backend, "rpc");
			assert.equal(result.summary, "hello\u2028world");
			assert.equal(__test__.runningSubagents.size, 0);

			const loadout = readSubagentLoadout(running.sessionFile)!;
			assert.equal(loadout.backend, "rpc");
			assert.equal(loadout.agent, "researcher");
			assert.equal(loadout.toolAllowlist, "web_fetch");
		});
	} finally {
		__test__.runningSubagents.clear();
		rmSync(root, { recursive: true, force: true });
	}
});

test("Researcher RPC cancel preserves the session and resume replays the web-only loadout", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-researcher-rpc-resume-"));
	const captured: { options?: PiRpcChildOptions } = {};
	try {
		await withAgentConfig(root, [RESEARCHER_PROFILE], async () => {
			const running = await launchFakeRole(root, captured, {
				agent: "researcher",
				name: "researcher-cancel",
				task: "WAIT",
				cwd: root,
			});
			const watcher = new AbortController();
			running.abortController = watcher;
			const resultP = __test__.watchSubagent(running, watcher);
			const outcome = cancelRunByName([running], running.name);
			assert.equal(outcome.status, "cancelled");
			const result = await resultP;
			assert.equal(result.status, "cancelled");
			assert.equal(result.backend, "rpc");
			assert.equal(result.sessionFile, running.sessionFile);

			const loadout = readSubagentLoadout(running.sessionFile)!;
			const second: { options?: PiRpcChildOptions } = {};
			const resumed = __test__.createRpcRunning({
				id: "researcher-resume",
				name: running.name,
				task: "Follow up",
				startTime: Date.now(),
				sessionFile: running.sessionFile,
				loadout,
				prompt: "Follow up",
				artifactDir: join(root, "sessions", "artifacts", "parent"),
				factory: fakeRpcFactory(second),
			});
			assert.deepEqual(capturedTools(second.options!), ["web_fetch"]);
			const resumeWatcher = new AbortController();
			resumed.abortController = resumeWatcher;
			const resumedResult = await __test__.watchSubagent(resumed, resumeWatcher);
			assert.equal(resumedResult.summary, "hello\u2028world");

			// A widened or non-Go persisted loadout is refused on resume.
			assert.throws(
				() =>
					__test__.createRpcRunning({
						id: "tampered",
						name: "tampered",
						task: "x",
						startTime: Date.now(),
						sessionFile: running.sessionFile,
						loadout: { ...loadout, toolAllowlist: "web_fetch,bash" },
						prompt: "x",
						artifactDir: root,
						factory: () => {
							throw new Error("must not spawn");
						},
					}),
				/web-only/,
			);
			assert.throws(
				() =>
					__test__.createRpcRunning({
						id: "tampered-model",
						name: "tampered-model",
						task: "x",
						startTime: Date.now(),
						sessionFile: running.sessionFile,
						loadout: { ...loadout, model: "openai/gpt-6.2-sol" },
						prompt: "x",
						artifactDir: root,
						factory: () => {
							throw new Error("must not spawn");
						},
					}),
				/OpenCode Go/,
			);
		});
	} finally {
		__test__.runningSubagents.clear();
		rmSync(root, { recursive: true, force: true });
	}
});

test("Researcher RPC cancels dialogs instead of exposing ask_question", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-researcher-rpc-dialog-"));
	const captured: { options?: PiRpcChildOptions } = {};
	try {
		await withAgentConfig(root, [RESEARCHER_PROFILE], async () => {
			const running = await launchFakeRole(root, captured, {
				agent: "researcher",
				name: "researcher-dialog",
				task: "DIALOG",
				cwd: root,
			});
			const watcher = new AbortController();
			running.abortController = watcher;
			const result = await __test__.watchSubagent(running, watcher);
			assert.equal(result.exitCode, 0, result.summary);
			assert.equal(result.summary, "picked:none");
			assert.equal(capturedTools(captured.options!).includes("ask_question"), false);
		});
	} finally {
		__test__.runningSubagents.clear();
		rmSync(root, { recursive: true, force: true });
	}
});

// ── Tester: verified linked worktree, spawn + resume ─────────────────────────

test("Tester RPC launches and resumes only in a linked Git worktree", async (t) => {
	if (!gitAvailable()) return t.skip("git is not available");
	const root = mkdtempSync(join(tmpdir(), "pi-tester-rpc-"));
	const captured: { options?: PiRpcChildOptions } = {};
	try {
		const { worktree } = makeLinkedWorktree(root);
		assert.equal(verifyLinkedGitWorktree(worktree).ok, true);
		await withAgentConfig(root, [TESTER_PROFILE], async () => {
			const running = await launchFakeRole(root, captured, {
				agent: "tester",
				name: "tester-rpc",
				cwd: worktree,
			});
			assert.ok(running.rpc);
			assert.equal(running.surface, undefined);
			assert.deepEqual(capturedTools(captured.options!), [
				"bash",
				"edit",
				"find",
				"grep",
				"ls",
				"read",
				"write",
			]);
			assert.equal(capturedTools(captured.options!).includes("ask_question"), false);

			const watcher = new AbortController();
			running.abortController = watcher;
			const result = await __test__.watchSubagent(running, watcher);
			assert.equal(result.exitCode, 0, result.summary);
			assert.equal(result.backend, "rpc");

			const loadout = readSubagentLoadout(running.sessionFile)!;
			assert.equal(loadout.backend, "rpc");
			assert.equal(loadout.agent, "tester");
			assert.equal(loadout.cwd, resolve(worktree));

			const second: { options?: PiRpcChildOptions } = {};
			const resumed = __test__.createRpcRunning({
				id: "tester-resume",
				name: running.name,
				task: "Run the tests",
				startTime: Date.now(),
				sessionFile: running.sessionFile,
				loadout,
				prompt: "Run the tests",
				artifactDir: join(root, "sessions", "artifacts", "parent"),
				factory: fakeRpcFactory(second),
			});
			assert.equal(second.options!.cwd, loadout.cwd);
			const resumeWatcher = new AbortController();
			resumed.abortController = resumeWatcher;
			const resumedResult = await __test__.watchSubagent(resumed, resumeWatcher);
			assert.equal(resumedResult.summary, "hello\u2028world");
		});
	} finally {
		__test__.runningSubagents.clear();
		rmSync(root, { recursive: true, force: true });
	}
});

test("Tester RPC refuses the main checkout or a missing cwd before starting", async (t) => {
	if (!gitAvailable()) return t.skip("git is not available");
	const root = mkdtempSync(join(tmpdir(), "pi-tester-rpc-refuse-"));
	try {
		const { repo, worktree } = makeLinkedWorktree(root);
		assert.equal(verifyLinkedGitWorktree(repo).ok, false);
		assert.doesNotThrow(() => assertTesterWorktree(worktree));
		assert.throws(() => assertTesterWorktree(repo), /not a verified linked Git worktree/);
		assert.throws(() => assertTesterWorktree(null), /requires an explicit cwd/);
		const contract = {
			agent: "tester",
			toolAllowlist: "read,grep,find,ls,edit,write,bash",
			model: "opencode-go/minimax-m3.1-flash",
		};
		assert.equal(assertRpcRoleContract({ ...contract, cwd: worktree }), "tester");
		assert.throws(() => assertRpcRoleContract({ ...contract, cwd: repo }), /not a verified linked Git worktree/);
		assert.throws(() => assertRpcRoleContract({ ...contract, cwd: null }), /requires an explicit cwd/);

		await withAgentConfig(root, [TESTER_PROFILE], async () => {
			const mustNotSpawn = () => {
				throw new Error("must not spawn");
			};
			await assert.rejects(
				launchFakeRole(root, {}, { agent: "tester", name: "tester-main", cwd: repo }),
				/not a verified linked Git worktree/,
			);
			await assert.rejects(
				launchFakeRole(root, {}, { agent: "tester", name: "tester-no-cwd" }),
				/requires an explicit cwd/,
			);

			const baseLoadout = {
				agent: "tester",
				toolAllowlist: "read,grep,find,ls,edit,write,bash",
				model: "opencode-go/minimax-m3.1-flash",
				thinking: "medium",
				systemPromptMode: "append" as const,
				identity: null,
				spawnable: null,
				autoExit: true,
				cwd: repo,
				agentDir: null,
				backend: "rpc" as const,
			};
			assert.throws(
				() =>
					__test__.createRpcRunning({
						id: "main-checkout-resume",
						name: "main-checkout-resume",
						task: "x",
						startTime: Date.now(),
						sessionFile: join(root, "sessions", "missing.jsonl"),
						loadout: baseLoadout,
						prompt: "x",
						artifactDir: root,
						factory: mustNotSpawn,
					}),
				/not a verified linked Git worktree/,
			);
		});
	} finally {
		__test__.runningSubagents.clear();
		rmSync(root, { recursive: true, force: true });
	}
});
