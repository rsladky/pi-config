/**
 * RPC surface prototype: spawn a `pi --mode rpc` child with explicit args,
 * speak strict JSONL over stdin/stdout, and surface a single
 * state/result/error for one delegated run.
 *
 * Wired only for opt-in RPC support roles (scout, researcher, tester) in
 * index.ts. No tmux/psmux pane and no
 * scheduler duplication. Tested against a fake Node child (see
 * rpc-surface.test.ts); no model calls, no network.
 *
 * Protocol notes (Pi 1.7 docs/rpc.md, docs/rpc-commands.md):
 * - Framing: one JSON object per LF-terminated record; strip optional CR.
 *   Node `readline` is unsuitable (it splits on U+2028/U+2029, which are
 *   valid inside JSON strings), so we split bytes on LF ourselves.
 * - Correlate by command `id`, not by response order.
 * - `agent_settled` is the reliable "run fully done" signal; a successful
 *   `prompt` response only means the prompt was accepted/queued/handled.
 * - `disposition: "handled"` means no run started, so no `agent_settled`
 *   follows — we resolve immediately instead of hanging.
 * - Shutdown: close stdin for an orderly exit; give it time; hard-kill
 *   only our own process (plus descendants on Windows via taskkill /T).
 * - steer: available while the agent runs (queue for next LLM call).
 * - ask_question: RPC mode has no such command; an extension inside the
 *   child can bridge it through the extension_ui_request/response
 *   sub-protocol (select/confirm/input/editor dialogs), which we forward
 *   here via onUiRequest/respondUi.
 *
 * The official exported `RpcClient` (dist/modes/rpc/rpc-client.js) is NOT
 * reused: it spreads the whole `process.env` into the child (no parent
 * isolation) and kills with plain SIGTERM/SIGKILL (no Windows process-tree
 * kill), so it fails this prototype's isolation and cancellation contract.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";

// ── Types ────────────────────────────────────────────────────────────────────

export interface RpcRecord {
	type: string;
	id?: string;
	[key: string]: unknown;
}

export interface RunResult {
	/** Concatenated assistant text deltas of the run. */
	text: string;
	/** True when the run ended because it was aborted. */
	aborted: boolean;
}

export interface UiRequest {
	id: string;
	method: string;
	title?: string;
	options?: string[];
	message?: string;
	placeholder?: string;
	prefill?: string;
	[key: string]: unknown;
}

export interface PiRpcChildOptions {
	/** Executable to run. Default: `node` with the installed pi CLI. */
	command?: string;
	/**
	 * Args when `command` is overridden (tests, fake children): full argv,
	 * used verbatim. Otherwise extra CLI args appended to the pi defaults.
	 */
	args?: string[];
	/** Working directory for the child. */
	cwd?: string;
	/** Additional env vars. The parent transcript/session is never passed. */
	env?: Record<string, string>;
	/** Keep a session file (for resumable Scout work) under this directory. */
	sessionDir?: string;
	/** Named session (visible in session listings). */
	sessionName?: string;
	/** Triggered on abort → orderly close, then targeted hard kill. */
	signal?: AbortSignal;
	/** Seconds to wait after stdin EOF before hard kill. Default 5. */
	graceSeconds?: number;
	/** Dialog bridge. Return via respondUi(). */
	onUiRequest?: (req: UiRequest) => void;
	/** Observe session records for widget/status integration. */
	onEvent?: (record: RpcRecord) => void;
	/** Per-command response deadline. Default 30 seconds. */
	commandTimeoutMs?: number;
}

interface Pending {
	resolve: (data: unknown) => void;
	reject: (err: Error) => void;
	command: string;
	timeout: NodeJS.Timeout;
}

interface ActiveRun {
	resolve: (r: RunResult) => void;
	reject: (err: Error) => void;
	text: string;
	error: string | null;
}

// ── Child env: explicit, without parent session context ──────────────────────

function buildChildEnv(extra?: Record<string, string>): Record<string, string> {
	// Minimal whitelist. Notably NO PI_* variables (parent model/session
	// details) and no transcript/context passthrough: the child starts a
	// fresh session and only learns what we send it. PI_* keys are dropped
	// even from caller extras to guard against accidental parent leakage.
	const base: Record<string, string> = {};
	for (const key of [
		"PATH",
		"HOME",
		"USERPROFILE",
		"APPDATA",
		"LOCALAPPDATA",
		"SYSTEMROOT",
		"SYSTEMDRIVE",
		"COMSPEC",
		"PATHEXT",
		"TEMP",
		"TMP",
		"LANG",
		"TERM",
	]) {
		const v = process.env[key];
		if (v !== undefined) base[key] = v;
	}
	for (const [k, v] of Object.entries(extra ?? {})) {
		if (!/^PI_/i.test(k)) base[k] = v; // never forward parent session context
	}
	return base;
}

// Prefer the running CLI; fall back to the global npm install on Windows.
function defaultCliPath(): string {
	const currentScript = process.argv[1];
	if (currentScript && existsSync(currentScript)) return currentScript;
	const appData = process.env.APPDATA ?? join(process.env.USERPROFILE ?? "", "AppData", "Roaming");
	return join(appData, "npm", "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js");
}

// ── JSONL framing ─────────────────────────────────────────────────────────────

/**
 * Splits a UTF-8 byte stream on LF only (no readline: U+2028/29 must not
 * split). Streams records out — does NOT retain them in memory.
 */
export class JsonlReader {
	private decoder = new StringDecoder("utf-8");
	private buffer = "";

	push(chunk: Buffer): RpcRecord[] {
		this.buffer += this.decoder.write(chunk);
		return this.drain();
	}

	flush(): RpcRecord[] {
		this.buffer += this.decoder.end();
		if (this.buffer.length > 0) this.buffer += "\n"; // tolerate missing trailing LF
		const out = this.drain();
		this.buffer = "";
		return out;
	}

	private drain(): RpcRecord[] {
		const out: RpcRecord[] = [];
		let lf: number;
		while ((lf = this.buffer.indexOf("\n")) >= 0) {
			let line = this.buffer.slice(0, lf);
			this.buffer = this.buffer.slice(lf + 1);
			if (line.endsWith("\r")) line = line.slice(0, -1);
			if (line.trim().length === 0) continue;
			try {
				out.push(JSON.parse(line) as RpcRecord);
			} catch {
				// A partial or corrupt record: never crash the client; the
				// protocol guarantees one complete object per line.
			}
		}
		return out;
	}
}

// ── The client ────────────────────────────────────────────────────────────────

const STDERR_CAP = 8 * 1024; // bounded tail, never printed (may hold secrets)

export class PiRpcChild {
	private readonly proc: ChildProcess;
	private readonly reader = new JsonlReader();
	private readonly pending = new Map<string, Pending>();
	private readonly uiCallbacks: NonNullable<PiRpcChildOptions["onUiRequest"]>[];
	private readonly onEvent?: (record: RpcRecord) => void;
	private readonly graceSeconds: number;
	private readonly commandTimeoutMs: number;
	private readonly stderrBuf: string[] = [];
	private stderrLen = 0;
	private activeRun: ActiveRun | null = null;
	private aborted = false;
	private exited = false;
	private exitError: Error | null = null;
	private killTimer: NodeJS.Timeout | null = null;

	constructor(opts: PiRpcChildOptions = {}) {
		// An already-aborted signal must never start a model/process.
		if (opts.signal?.aborted) {
			throw new Error("PiRpcChild: AbortSignal already aborted — not spawning");
		}
		const command = opts.command ?? process.execPath;
		// Defaults apply only to the real pi CLI. An overridden command
		// (tests, fake children) owns its full argv — we never inject flags.
		const args = opts.command
			? [...(opts.args ?? [])]
			: [defaultCliPath(), "--mode", "rpc", ...(opts.args ?? [])];
		if (!opts.command) {
			if (!opts.sessionDir && !args.includes("--no-session") && !args.includes("--session")) {
				args.push("--no-session");
			}
			if (opts.sessionDir) args.push("--session-dir", opts.sessionDir);
			if (opts.sessionName) args.push("--name", opts.sessionName);
		}

		this.graceSeconds = opts.graceSeconds ?? 5;
		this.commandTimeoutMs = opts.commandTimeoutMs ?? 30_000;
		this.onEvent = opts.onEvent;
		this.uiCallbacks = opts.onUiRequest ? [opts.onUiRequest] : [];

		this.proc = spawn(command, args, {
			cwd: opts.cwd,
			env: buildChildEnv(opts.env),
			stdio: ["pipe", "pipe", "pipe"], // explicit pipes; stderr is diagnostics only
			windowsHide: true,
			shell: false, // no arbitrary shell, no quoting games
		});
		this.proc.stdout!.on("data", (c: Buffer) => {
			for (const rec of this.reader.push(c)) this.handleRecord(rec);
		});
		// Bounded stderr consumption: keep the tail for diagnostics, never
		// print it (could contain tokens), and never grow unbounded.
		this.proc.stderr?.on("data", (c: Buffer) => {
			this.stderrBuf.push(c.toString("utf-8"));
			this.stderrLen += c.length;
			while (this.stderrLen > STDERR_CAP && this.stderrBuf.length > 1) {
				this.stderrLen -= Buffer.byteLength(this.stderrBuf[0]);
				this.stderrBuf.shift();
			}
		});
		// EPIPE on stdin means the child is gone or never consumed input.
		this.proc.stdin?.on("error", (e: NodeJS.ErrnoException) => {
			if (e.code === "EPIPE") this.failAll(new Error("pi rpc child stdin closed (EPIPE)"));
			else this.failAll(new Error(`pi rpc child stdin error: ${e.message}`));
			this.hardKill();
		});
		this.proc.on("error", (e) => {
			// spawn failure (ENOENT etc.): no 'exit' event follows.
			this.exited = true;
			this.failAll(new Error(`pi rpc child failed to start: ${e.message}`));
		});
		this.proc.on("exit", () => {
			this.exited = true;
			if (this.killTimer) clearTimeout(this.killTimer);
			for (const rec of this.reader.flush()) this.handleRecord(rec);
			this.failAll(
				this.exitError ??
					new Error(this.aborted ? "pi rpc child aborted" : "pi rpc child exited unexpectedly"),
			);
		});
		if (opts.signal) opts.signal.addEventListener("abort", () => this.abort(), { once: true });
	}

	get pid(): number | undefined {
		return this.proc.pid;
	}

	/** Bounded stderr tail, for diagnostics only (never printed by us). */
	stderrTail(): string {
		// Hard cap even for a single oversized chunk: keep the last bytes.
		const s = this.stderrBuf.join("");
		return s.length > STDERR_CAP ? s.slice(s.length - STDERR_CAP) : s;
	}

	/** Send one command; resolve with `data` on its single matching response. */
	send(command: Omit<RpcRecord, "id"> & { id?: string }): Promise<unknown> {
		if (this.exited) return Promise.reject(new Error("pi rpc child is not running"));
		const id = (command.id as string | undefined) ?? `req-${randomUUID()}`;
		const rec = { ...command, id };
		return new Promise<unknown>((resolve, reject) => {
			const timeout = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`timed out waiting for pi rpc ${rec.type} response`));
			}, this.commandTimeoutMs);
			timeout.unref?.();
			this.pending.set(id, { resolve, reject, command: rec.type, timeout });
			this.writeLine(JSON.stringify(rec));
		});
	}

	/**
	 * Run one prompt to completion. Resolves exactly once — on
	 * `agent_settled` (normal), on `disposition: "handled"` (no run
	 * started), or rejects on a failed prompt response, a model error
	 * event, child exit, spawn error, or EPIPE. Never hangs. One run at
	 * a time: a concurrent second run is rejected.
	 */
	async run(message: string): Promise<RunResult> {
		if (this.exited) throw new Error("pi rpc child is not running");
		if (this.activeRun) throw new Error("a run is already active on this child");
		return new Promise<RunResult>((resolve, reject) => {
			const run: ActiveRun = { resolve, reject, text: "", error: null };
			this.activeRun = run;
			this.send({ type: "prompt", message }).then(
				(data) => {
					const disposition = (data as { disposition?: string } | null)?.disposition;
					if (disposition === "handled") {
						// Consumed by an extension/input handler: no run, no
						// agent_settled — resolve immediately, don't hang.
						this.finishRun({ text: "", aborted: false });
					}
					// "started"/"queued": outcome arrives via events.
				},
				(err) => {
					this.activeRun = null;
					reject(err);
				},
			);
		});
	}

	/** Queue a steering message while the agent is running. */
	steer(message: string): Promise<unknown> {
		return this.send({ type: "steer", message });
	}

	/** Queue a message to be delivered only after the agent finishes. */
	followUp(message: string): Promise<unknown> {
		return this.send({ type: "follow_up", message });
	}

	/** Answer a dialog (future ask_question bridge). Value or cancellation. */
	respondUi(id: string, payload: Record<string, unknown>): void {
		this.writeLine(JSON.stringify({ type: "extension_ui_response", id, ...payload }));
	}

	/** Abort the run (graceful) and shut our one process down. */
	abort(): void {
		if (this.aborted) return;
		this.aborted = true;
		// Graceful: abort current work, then close stdin for orderly shutdown.
		this.writeLine(JSON.stringify({ type: "clear_queue" }));
		this.writeLine(JSON.stringify({ type: "abort" }));
		this.closeStdin();
		// Give it time, then kill only our process (and, on Windows, its
		// descendants via taskkill /T — child pi bash spawns are descendants).
		this.killTimer = setTimeout(() => this.hardKill(), this.graceSeconds * 1000);
		this.killTimer.unref?.();
	}

	/** Stop the child entirely (end of delegation). */
	async stop(): Promise<void> {
		if (!this.exited) {
			this.closeStdin();
			await this.waitForExit();
			if (!this.exited) this.hardKill();
		}
		if (this.killTimer) clearTimeout(this.killTimer);
	}

	// ── internals ────────────────────────────────────────────────────────────

	private handleRecord(rec: RpcRecord): void {
		this.onEvent?.(rec);
		if (rec.type === "response") {
			const p = rec.id ? this.pending.get(rec.id) : undefined;
			if (p) {
				this.pending.delete(rec.id!);
				clearTimeout(p.timeout);
				if (rec.success === true) p.resolve(rec.data ?? null);
				else p.reject(new Error(String(rec.error ?? `${p.command} failed`)));
			}
			return; // parse responses (no id) and unknown ids are ignored
		}
		const run = this.activeRun;
		if (run) {
			if (rec.type === "message_update") {
				const ev = rec.assistantMessageEvent as
					| { type?: string; delta?: string; error?: { message?: string } | string }
					| undefined;
				if (ev?.type === "text_delta" && typeof ev.delta === "string") run.text += ev.delta;
				else if (ev?.type === "error") {
					// Provider/model failure surfaces in the event stream, not
					// as a second response. Record it; at settle time we reject
					// instead of passing partial text off as success.
					const msg =
						typeof ev.error === "string" ? ev.error : (ev.error?.message ?? "assistant stream error");
					run.error = run.error ? `${run.error}; ${msg}` : msg;
				}
			} else if (rec.type === "message_end") {
				const message = rec.message as
					| { role?: string; stopReason?: string; errorMessage?: string }
					| undefined;
				if (message?.role === "assistant" && message.stopReason === "error") {
					const msg = message.errorMessage?.trim() || "assistant ended with stopReason=error";
					run.error = run.error ? `${run.error}; ${msg}` : msg;
				}
			} else if (rec.type === "agent_settled") {
				if (run.error) {
					const err = new Error(run.error);
					this.activeRun = null;
					run.reject(err);
				} else this.finishRun({ text: run.text, aborted: rec.aborted === true });
			}
		}
		if (rec.type === "extension_ui_request") {
			for (const cb of this.uiCallbacks) cb(rec as UiRequest);
		}
	}

	private finishRun(r: RunResult): void {
		const run = this.activeRun;
		if (!run) return;
		this.activeRun = null;
		run.resolve(r);
	}

	/** Child died or broke: fail the active run and every pending command. */
	private failAll(err: Error): void {
		this.exitError ??= err;
		const run = this.activeRun;
		if (run) {
			this.activeRun = null;
			run.reject(err);
		}
		for (const p of this.pending.values()) {
			clearTimeout(p.timeout);
			p.reject(err);
		}
		this.pending.clear();
	}

	private writeLine(line: string): void {
		const stdin = this.proc.stdin;
		if (!stdin || this.exited || stdin.destroyed) return;
		try {
			stdin.write(line + "\n"); // honoring backpressure: single short records
		} catch {
			// Late EPIPE races the 'error' listener; it covers the rest.
		}
	}

	private closeStdin(): void {
		const stdin = this.proc.stdin;
		if (stdin && !stdin.destroyed) stdin.end();
	}

	private waitForExit(): Promise<void> {
		if (this.exited) return Promise.resolve();
		return new Promise((resolve) => {
			const t = setTimeout(() => {
				this.proc.removeListener("exit", onExit);
				resolve();
			}, this.graceSeconds * 1000);
			const onExit = () => {
				clearTimeout(t);
				resolve();
			};
			this.proc.once("exit", onExit);
		});
	}

	private hardKill(): void {
		if (this.exited || this.proc.pid === undefined) return;
		if (process.platform === "win32") {
			// taskkill /T kills the child plus its descendants (bash spawns).
			const sys = process.env.SystemRoot ?? "C:\\Windows";
			spawn(join(sys, "System32", "taskkill.exe"), ["/pid", String(this.proc.pid), "/T", "/F"], {
				stdio: "ignore",
				windowsHide: true,
			});
		} else {
			// POSIX: plain SIGKILL on our child only. Killing a whole process
			// group would require spawn(..., {detached: true}) + process.kill(-pid)
			// — left as an integration decision for the real subagent path.
			this.proc.kill("SIGKILL");
		}
	}
}

export { buildChildEnv }; // for tests
