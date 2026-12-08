/**
 * Per-run lifecycle for interactive subagents.
 *
 * Races three terminal outcomes against each other — success (`complete`),
 * external cancellation (`cancel`), and the total per-worker timeout (armed
 * via `arm()`, waiting time included). The first terminal writer wins: every
 * transition is a one-way compare-and-set from `"running"`, so a success that
 * lands at the same moment the timer fires can never be overwritten by a
 * timeout, and vice versa.
 *
 * The timeout callback fires AFTER the state is set to `"timeout"`, so the
 * caller's abort handler can consult `endState` to tell a timeout apart from
 * a cancel or a shutdown abort.
 *
 * The timer is `unref`'d: a pending timeout never keeps the pi process alive
 * on its own, and `dispose()` clears it deterministically (success, cancel,
 * and shutdown paths).
 */

export type RunEndState = "running" | "completed" | "timeout" | "cancelled";

/**
 * Node's setTimeout wraps delays beyond this bound around to ~1 ms — a
 * configured limit that exceeds it would fire immediately instead of never.
 * Clamp to the maximum representable delay.
 */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

export class RunLifecycle {
	private timer: ReturnType<typeof setTimeout> | null = null;
	private state: RunEndState = "running";
	private readonly timeoutMs: number;
	private readonly onTimeout: () => void;

	constructor(params: { timeoutMs: number; onTimeout: () => void }) {
		if (!Number.isFinite(params.timeoutMs) || params.timeoutMs < 0) {
			throw new Error(`RunLifecycle timeoutMs must be a finite number >= 0 (0 disables it), got ${params.timeoutMs}`);
		}
		this.timeoutMs = params.timeoutMs;
		this.onTimeout = params.onTimeout;
	}

	get endState(): RunEndState {
		return this.state;
	}

	get timeoutMsValue(): number {
		return this.timeoutMs;
	}

	/**
	 * Start the total-timeout countdown. No-op when already armed or already
	 * terminal (arming after completion must not resurrect the timer).
	 */
	arm(): void {
		if (this.timer !== null || this.state !== "running") return;
		// 0 disables the total limit: the run ends when it finishes or is cancelled.
		if (this.timeoutMs <= 0) return;
		const delay = Math.min(this.timeoutMs, MAX_TIMER_DELAY_MS);
		this.timer = setTimeout(() => {
			this.timer = null;
			this.fire();
		}, delay);
		// Never keep the pi process (or a test run) alive just for this timer.
		(this.timer as any)?.unref?.();
	}

	/**
	 * The watched run completed on its own (poll reported an exit). Returns
	 * true when this call performed the running→completed transition; false
	 * when a timeout or cancel already won the race.
	 */
	complete(): boolean {
		this.clearTimer();
		if (this.state === "running") {
			this.state = "completed";
			return true;
		}
		return false;
	}

	/**
	 * External cancel request (subagent_cancel tool / shutdown). Returns true
	 * when this call performed the running→cancelled transition; false when
	 * the run already completed, timed out, or was already cancelled — the
	 * caller must then NOT abort/close anything.
	 */
	cancel(): boolean {
		this.clearTimer();
		if (this.state === "running") {
			this.state = "cancelled";
			return true;
		}
		return false;
	}

	/** Drop the pending timer without changing the state (success/shutdown cleanup). */
	dispose(): void {
		this.clearTimer();
	}

	private clearTimer(): void {
		if (this.timer !== null) {
			clearTimeout(this.timer);
			this.timer = null;
		}
	}

	private fire(): void {
		if (this.state !== "running") return;
		this.state = "timeout";
		this.onTimeout();
	}
}

/**
 * Decide what a poll exit result means once it returns. Used by watchSubagent:
 * `"success"` only when the lifecycle was still running and this exit won the
 * race; `"terminal"` when a timeout or cancel was recorded while the poll's
 * final I/O was in flight — the late exit result must then be discarded and
 * the recorded terminal state reported instead of a success.
 */
export function resolveExitOutcome(
	lifecycle: RunLifecycle,
	signal?: AbortSignal,
): { outcome: "success" } | { outcome: "terminal"; endState: "timeout" | "cancelled" } {
	if (signal?.aborted) lifecycle.cancel();
	if (lifecycle.complete()) return { outcome: "success" };
	return { outcome: "terminal", endState: lifecycle.endState as "timeout" | "cancelled" };
}

/**
 * Minimal structural shape of a tracked running subagent, so cancel logic is
 * testable without importing index.ts (which pulls the pi/TUI packages).
 * `lifecycle.cancel()` returning false means the run is no longer cancelable.
 */
export interface CancellableRun {
	name: string;
	lifecycle?: { cancel(): boolean } | null;
	abortController?: { abort(reason?: unknown): void } | null;
}

export type CancelOutcome =
	| { status: "cancelled"; run: CancellableRun }
	| { status: "already-terminal" }
	| { status: "not-running" };

/**
 * Cancel the single run named `name` within `runs` (the caller's own running
 * map — never another spawner's panes). Parent-scoped and idempotent:
 *   - no match (finished, resumed-away, or never existed) → "not-running",
 *     nothing is aborted and no pane is touched;
 *   - a run whose lifecycle is already terminal (completed at the same
 *     moment, or a duplicate cancel) → "already-terminal", nothing aborted;
 *   - a live run → "cancelled": the state flips first, then the watcher is
 *     aborted so it closes exactly this run's identified surface.
 */
export function cancelRunByName(runs: Iterable<CancellableRun>, name: string): CancelOutcome {
	const match = Array.from(runs).filter((run) => run.name === name);
	if (match.length !== 1) return { status: "not-running" };

	const run = match[0];
	// No lifecycle (e.g. the run is between registration and watcher start):
	// nothing terminal to flip, so cancel nothing — idempotent no-op.
	if (!run.lifecycle) return { status: "not-running" };
	if (!run.lifecycle.cancel()) return { status: "already-terminal" };
	run.abortController?.abort(new Error("cancelled"));
	return { status: "cancelled", run };
}
