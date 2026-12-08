import { test } from "node:test";
import { strict as assert } from "node:assert";
import { RunLifecycle, cancelRunByName, resolveExitOutcome, type CancellableRun } from "./lifecycle.ts";

// Node's setTimeout wraps delays beyond this bound around to ~1 ms.
const MAX_TIMER_DELAY_MS = 2_147_483_647;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** A run whose lifecycle and abort we can observe (no tmux, no model). */
function fakeRun(name: string, timeoutMs = 10_000): {
  run: CancellableRun;
  lifecycle: RunLifecycle;
  abortReasons: unknown[];
} {
  const abortReasons: unknown[] = [];
  const lifecycle = new RunLifecycle({
    timeoutMs,
    onTimeout: () => {},
  });
  const run: CancellableRun = {
    name,
    lifecycle,
    abortController: { abort: (reason?: unknown) => abortReasons.push(reason ?? null) },
  };
  return { run, lifecycle, abortReasons };
}

// ── RunLifecycle: the timeout wins ────────────────────────────────────────

test("timeout: a running lifecycle left alone fires once, state is timeout, timer never refires", async () => {
  let fires = 0;
  const lifecycle = new RunLifecycle({ timeoutMs: 20, onTimeout: () => { fires++; } });
  lifecycle.arm();
  assert.equal(lifecycle.endState, "running");
  await sleep(80);
  assert.equal(lifecycle.endState, "timeout");
  assert.equal(fires, 1);
  // Late complete/cancel after the timeout must not overwrite it.
  assert.equal(lifecycle.complete(), false);
  assert.equal(lifecycle.cancel(), false);
  assert.equal(lifecycle.endState, "timeout");
  assert.equal(fires, 1);
});

test("arm is a no-op when already armed or already terminal", async () => {
  let fires = 0;
  const lifecycle = new RunLifecycle({ timeoutMs: 20, onTimeout: () => { fires++; } });
  lifecycle.arm();
  lifecycle.arm(); // second arm must not stack a second timer
  lifecycle.complete();
  lifecycle.arm(); // arming after completion must not resurrect the timer
  await sleep(80);
  assert.equal(fires, 0);
  assert.equal(lifecycle.endState, "completed");
});

test("constructor rejects negative or non-finite timeouts; 0 is the documented opt-out", () => {
  for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY, "20" as any]) {
    assert.throws(() => new RunLifecycle({ timeoutMs: bad, onTimeout: () => {} }));
  }
  assert.equal(new RunLifecycle({ timeoutMs: 0, onTimeout: () => {} }).timeoutMsValue, 0);
});

test("timeoutMs 0 never fires: arming is a no-op and the run still completes", async () => {
  let fires = 0;
  const lifecycle = new RunLifecycle({ timeoutMs: 0, onTimeout: () => { fires++; } });
  lifecycle.arm();
  await sleep(60);
  assert.equal(lifecycle.endState, "running");
  assert.equal(fires, 0);
  assert.equal(lifecycle.complete(), true);
  assert.equal(lifecycle.endState, "completed");
});

// ── Race: success vs timeout, cancel vs timeout ──────────────────────────

test("success before the deadline cancels the timer — no timeout fires afterwards", async () => {
  let fires = 0;
  const lifecycle = new RunLifecycle({ timeoutMs: 20, onTimeout: () => { fires++; } });
  lifecycle.arm();
  assert.equal(lifecycle.complete(), true); // poll reported an exit first
  assert.equal(lifecycle.endState, "completed");
  await sleep(80); // the deadline passes — nothing may fire
  assert.equal(fires, 0);
  assert.equal(lifecycle.complete(), false); // second completion is a no-op
});

test("cancel before the deadline cancels the timer — no timeout fires afterwards", async () => {
  let fires = 0;
  const lifecycle = new RunLifecycle({ timeoutMs: 20, onTimeout: () => { fires++; } });
  lifecycle.arm();
  assert.equal(lifecycle.cancel(), true);
  assert.equal(lifecycle.endState, "cancelled");
  await sleep(80);
  assert.equal(fires, 0);
  assert.equal(lifecycle.cancel(), false); // duplicate cancel is a no-op
});

test("release: dispose() drops the timer without changing the state", async () => {
  let fires = 0;
  const lifecycle = new RunLifecycle({ timeoutMs: 20, onTimeout: () => { fires++; } });
  lifecycle.arm();
  lifecycle.dispose(); // e.g. shutdown cleanup
  await sleep(80);
  assert.equal(fires, 0);
  assert.equal(lifecycle.endState, "running"); // dispose is not terminal
  assert.equal(lifecycle.complete(), true); // still transitionable afterwards
});

test("timeout state is recorded BEFORE the onTimeout callback runs (abort handler can trust it)", () => {
  let seenByCallback: string | null = null;
  const lifecycle = new RunLifecycle({
    timeoutMs: 5,
    onTimeout: () => { seenByCallback = lifecycle.endState; },
  });
  lifecycle.arm();
  return new Promise<void>((resolve, reject) => {
    const deadline = setTimeout(() => reject(new Error("timeout never fired")), 1000);
    const check = () => {
      if (seenByCallback !== null) {
        clearTimeout(deadline);
        assert.equal(seenByCallback, "timeout");
        resolve();
      } else {
        setTimeout(check, 2);
      }
    };
    check();
  });
});

// ── cancelRunByName: parent-scoped, idempotent, never touches other runs ──

test("cancel by name: the target is cancelled and aborted exactly once", () => {
  const target = fakeRun("scout");
  target.lifecycle.arm();
  const outcome = cancelRunByName([target.run], "scout");
  assert.deepEqual(outcome, { status: "cancelled", run: target.run });
  assert.equal(target.lifecycle.endState, "cancelled");
  assert.equal(target.abortReasons.length, 1);
  assert.match(String(target.abortReasons[0]), /cancelled/);
});

test("cancel is idempotent: a second cancel of the same name aborts nothing", () => {
  const target = fakeRun("scout");
  assert.equal(cancelRunByName([target.run], "scout").status, "cancelled");
  assert.equal(cancelRunByName([target.run], "scout").status, "already-terminal");
  assert.equal(target.abortReasons.length, 1); // still exactly one abort
});

test("cancel only touches the named run — sibling runs keep their timer and are never aborted", () => {
  const a = fakeRun("scout");
  const b = fakeRun("scout-2");
  a.lifecycle.arm();
  b.lifecycle.arm();
  const outcome = cancelRunByName([a.run, b.run], "scout");
  assert.equal(outcome.status, "cancelled");
  assert.equal(a.abortReasons.length, 1);
  assert.equal(b.abortReasons.length, 0); // foreign pane untouched
  assert.equal(b.lifecycle.endState, "running"); // its timer still armed
  b.lifecycle.complete();
  assert.equal(b.lifecycle.endState, "completed");
});

test("a run that completed at the same moment is reported as already-terminal, not cancelled", () => {
  const target = fakeRun("worker");
  target.lifecycle.arm();
  target.lifecycle.complete(); // poll won the race just before the cancel landed
  const outcome = cancelRunByName([target.run], "worker");
  assert.deepEqual(outcome, { status: "already-terminal" });
  assert.equal(target.abortReasons.length, 0); // nothing aborted, no pane closed
  assert.equal(target.lifecycle.endState, "completed");
});

test("an unknown name is a no-op — no aborts, nothing terminal", () => {
  const a = fakeRun("scout");
  a.lifecycle.arm();
  assert.deepEqual(cancelRunByName([a.run], "ghost"), { status: "not-running" });
  assert.equal(a.abortReasons.length, 0);
  assert.equal(a.lifecycle.endState, "running");
});

test("a run without a lifecycle or abort controller still transitions safely", () => {
  const run: CancellableRun = { name: "bare", lifecycle: null, abortController: null };
  assert.equal(cancelRunByName([run], "bare").status, "not-running"); // nothing to flip
  const lifecycle = new RunLifecycle({ timeoutMs: 60_000, onTimeout: () => {} });
  const partial: CancellableRun = { name: "no-abort", lifecycle };
  const outcome = cancelRunByName([partial], "no-abort");
  assert.equal(outcome.status, "cancelled"); // missing abortController is tolerated
  assert.equal(lifecycle.endState, "cancelled");
});

// ── resolveExitOutcome: a poll exit result that lands after an abort ───────
// pollForExit can return a sentinel/sidecar result even though the watcher
// was aborted mid-I/O (readScreenAsync resolved just after the timeout
// fired). watchSubagent routes every exit result through resolveExitOutcome;
// these tests pin that contract without tmux.

test("an exit result that lands after the timeout fired is reported as timeout, not success", async () => {
  let fires = 0;
  const lifecycle = new RunLifecycle({ timeoutMs: 15, onTimeout: () => { fires++; } });
  lifecycle.arm();
  await sleep(60); // the abort fired while the poll's final I/O was in flight
  assert.equal(fires, 1);
  // The poll now returns with an exit/sentinel result anyway — too late.
  assert.deepEqual(resolveExitOutcome(lifecycle), { outcome: "terminal", endState: "timeout" });
  assert.equal(lifecycle.endState, "timeout"); // unchanged by the late result
});

test("an exit result that lands after a cancel is reported as cancelled, not success", () => {
  const lifecycle = new RunLifecycle({ timeoutMs: 60_000, onTimeout: () => {} });
  lifecycle.arm();
  assert.equal(lifecycle.cancel(), true); // subagent_cancel fired mid-I/O
  assert.deepEqual(resolveExitOutcome(lifecycle), { outcome: "terminal", endState: "cancelled" });
});

test("an exit result that lands before any abort is a plain success", () => {
  const lifecycle = new RunLifecycle({ timeoutMs: 60_000, onTimeout: () => {} });
  lifecycle.arm();
  assert.deepEqual(resolveExitOutcome(lifecycle), { outcome: "success" });
  assert.equal(lifecycle.endState, "completed");
});

test("a shutdown during final I/O discards a late exit result", () => {
  const lifecycle = new RunLifecycle({ timeoutMs: 60_000, onTimeout: () => {} });
  lifecycle.arm();
  const signal = AbortSignal.any([new AbortController().signal, AbortSignal.abort()]);
  assert.deepEqual(resolveExitOutcome(lifecycle, signal), { outcome: "terminal", endState: "cancelled" });
});

// ── Node timer bound ─────────────────────────────────────────────────────
// setTimeout wraps delays beyond 2^31-1 ms around to ~1 ms, so an oversized
// workerTimeoutMinutes must be clamped, never fire immediately.

test("a timeout beyond Node's 2^31-1 ms setTimeout bound never wraps around to an immediate fire", async () => {
  const beyond = MAX_TIMER_DELAY_MS + 5_000; // would wrap to ~1 ms unclamped
  let fires = 0;
  const lifecycle = new RunLifecycle({ timeoutMs: beyond, onTimeout: () => { fires++; } });
  lifecycle.arm();
  await sleep(250); // far beyond the wrapped ~1 ms delay
  assert.equal(fires, 0, "an oversized limit must not fire immediately");
  assert.equal(lifecycle.endState, "running");
  // Still fully transitionable by the other writers.
  assert.equal(lifecycle.complete(), true);
});
