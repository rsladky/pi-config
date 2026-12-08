import { test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_DELEGATION_LIMITS,
  DelegationSlots,
  NameReservations,
  activeLimitFor,
  checkDelegationLimit,
  currentDelegationDepth,
  loadBackgroundConfig,
  loadDelegationLimits,
  parseBackgroundConfig,
  parseDelegationLimits,
  type DelegationCheckParams,
} from "./limits.ts";

// ── Config contract ──────────────────────────────────────────────────────────

test("missing limits section yields the fork defaults (3 root / 2 subagent / depth 2 / no timeout)", () => {
  assert.deepEqual(parseDelegationLimits({ status: { enabled: true } }), {
    maxRootActive: 3,
    maxSubagentActive: 2,
    maxDepth: 2,
    workerTimeoutMinutes: 0,
  });
  assert.deepEqual(DEFAULT_DELEGATION_LIMITS, {
    maxRootActive: 3,
    maxSubagentActive: 2,
    maxDepth: 2,
    workerTimeoutMinutes: 0,
  });
});

test("each limits key is independently optional and overridable", () => {
  assert.deepEqual(parseDelegationLimits({ limits: { maxDepth: 1 } }), {
    maxRootActive: 3,
    maxSubagentActive: 2,
    maxDepth: 1,
    workerTimeoutMinutes: 0,
  });
  assert.deepEqual(
    parseDelegationLimits({ limits: { maxRootActive: 5, maxSubagentActive: 1, maxDepth: 4, workerTimeoutMinutes: 45 } }),
    { maxRootActive: 5, maxSubagentActive: 1, maxDepth: 4, workerTimeoutMinutes: 45 },
  );
  // 0 is an explicit opt-out, not an invalid value.
  assert.equal(parseDelegationLimits({ limits: { workerTimeoutMinutes: 0 } }).workerTimeoutMinutes, 0);
});

test("invalid limits fail closed", () => {
  const cases: Array<[unknown, RegExp]> = [
    [{ limits: { nope: 3 } }, /unsupported key\(s\): nope/],
    [{ limits: { maxRootActive: 0 } }, /maxRootActive must be an integer >= 1/],
    [{ limits: { maxSubagentActive: 1.5 } }, /maxSubagentActive must be an integer >= 1/],
    [{ limits: { maxDepth: "2" } }, /maxDepth must be an integer >= 1/],
    [{ limits: { workerTimeoutMinutes: -1 } }, /workerTimeoutMinutes must be an integer >= 0/],
    [{ limits: { workerTimeoutMinutes: 2.5 } }, /workerTimeoutMinutes must be an integer >= 0/],
    [{ limits: { workerTimeoutMinutes: "20" } }, /workerTimeoutMinutes must be an integer >= 0/],
    [{ limits: 3 }, /limits must be an object/],
    ["nope", /root must be an object/],
  ];
  for (const [raw, pattern] of cases) {
    assert.throws(() => parseDelegationLimits(raw), pattern);
  }
});

test("background roles are opt-in, false by default, and strictly validated", () => {
  const off = { scout: false, researcher: false, tester: false };
  assert.deepEqual(parseBackgroundConfig({}), off);
  assert.deepEqual(parseBackgroundConfig({ background: {} }), off);
  assert.deepEqual(parseBackgroundConfig({ background: { scout: true } }), { ...off, scout: true });
  assert.deepEqual(parseBackgroundConfig({ background: { researcher: true, tester: true } }), {
    ...off,
    researcher: true,
    tester: true,
  });
  for (const [raw, pattern] of [
    [{ background: { scout: "true" } }, /background\.scout must be a boolean/],
    [{ background: { researcher: 1 } }, /background\.researcher must be a boolean/],
    [{ background: { tester: null } }, /background\.tester must be a boolean/],
    [{ background: { worker: true } }, /unsupported key\(s\): worker/],
    [{ background: { "researcher-regional": true } }, /unsupported key\(s\): researcher-regional/],
    [{ background: true }, /background must be an object/],
  ] as Array<[unknown, RegExp]>) {
    assert.throws(() => parseBackgroundConfig(raw), pattern);
  }
});

test("loadBackgroundConfig reads the same config/example fallback", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-background-"));
  try {
    const configPath = join(dir, "config.json");
    const examplePath = join(dir, "config.json.example");
    writeFileSync(examplePath, JSON.stringify({ background: { scout: true, tester: true } }));
    assert.deepEqual(loadBackgroundConfig(configPath, examplePath), {
      scout: true,
      researcher: false,
      tester: true,
    });
    writeFileSync(configPath, JSON.stringify({ background: { scout: false } }));
    assert.deepEqual(loadBackgroundConfig(configPath, examplePath), {
      scout: false,
      researcher: false,
      tester: false,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("loadDelegationLimits reads config.json, falls back to the example, and errors when both are gone", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-limits-"));
  try {
    const configPath = join(dir, "config.json");
    const examplePath = join(dir, "config.json.example");

    // Neither file → error (mirrors status config resolution).
    assert.throws(() => loadDelegationLimits(configPath, examplePath), /Missing subagent status config/);

    // Example only → defaults (the shipped config.json.example shape).
    writeFileSync(examplePath, JSON.stringify({ status: { enabled: true } }));
    assert.deepEqual(loadDelegationLimits(configPath, examplePath), DEFAULT_DELEGATION_LIMITS);

    // Real config wins over the example.
    writeFileSync(configPath, JSON.stringify({ limits: { maxDepth: 7 } }));
    assert.equal(loadDelegationLimits(configPath, examplePath).maxDepth, 7);

    // Invalid JSON in the real config → error mentioning the source path.
    writeFileSync(configPath, "{oops");
    assert.throws(() => loadDelegationLimits(configPath, examplePath), new RegExp(configPath.replace(/\\/g, "\\\\")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── Depth computation ────────────────────────────────────────────────────────

test("currentDelegationDepth: root is 0, children read their propagated level, garbage is root", () => {
  assert.equal(currentDelegationDepth({}), 0);
  assert.equal(currentDelegationDepth({ PI_SUBAGENT_DEPTH: "" }), 0);
  assert.equal(currentDelegationDepth({ PI_SUBAGENT_DEPTH: "0" }), 0);
  assert.equal(currentDelegationDepth({ PI_SUBAGENT_DEPTH: "2" }), 2);
  assert.equal(currentDelegationDepth({ PI_SUBAGENT_DEPTH: "banana" }), 0);
  assert.equal(currentDelegationDepth({ PI_SUBAGENT_DEPTH: "-1" }), 0);
});

test("activeLimitFor: root uses maxRootActive, any sub-agent depth uses maxSubagentActive", () => {
  const limits = { maxRootActive: 3, maxSubagentActive: 2, maxDepth: 2 };
  assert.equal(activeLimitFor(0, limits), 3);
  assert.equal(activeLimitFor(1, limits), 2);
  assert.equal(activeLimitFor(2, limits), 2);
});

// ── The common guard: boundary behavior ───────────────────────────────────────

function checkAt(overrides: Partial<DelegationCheckParams>) {
  return checkDelegationLimit({
    depth: 0,
    runningCount: 0,
    reservedCount: 0,
    limits: DEFAULT_DELEGATION_LIMITS,
    ...overrides,
  });
}

test("root active boundary: limit-1 passes, exactly the limit is refused", () => {
  assert.deepEqual(checkAt({ runningCount: 2 }), { ok: true }); // 2 of 3 → one slot left
  const atLimit = checkAt({ runningCount: 3 });
  assert.equal(atLimit.ok, false);
  assert.match(atLimit.refusal, /at most 3 concurrently active/);
  assert.match(atLimit.refusal, /3 are already active/);
  assert.match(atLimit.refusal, /limits\.maxRootActive/);
  assert.match(atLimit.refusal, /Nothing was queued\./);
});

test("sub-agent active boundary: 1 of 2 passes, 2 of 2 is refused with the sub-agent wording", () => {
  assert.deepEqual(checkAt({ depth: 1, runningCount: 1 }), { ok: true });
  const atLimit = checkAt({ depth: 1, runningCount: 2 });
  assert.equal(atLimit.ok, false);
  assert.match(atLimit.refusal, /this sub-agent allows at most 2 concurrently active/);
  assert.match(atLimit.refusal, /limits\.maxSubagentActive/);
});

test("in-flight reservations count toward the active total (no oversubscription between check and split)", () => {
  // 2 running + 1 reserved = 3 of 3 at the root → refused even though the
  // running map alone would suggest one slot is free.
  const refused = checkAt({ runningCount: 2, reservedCount: 1 });
  assert.equal(refused.ok, false);
  assert.match(refused.refusal, /3 are already active/);
  assert.deepEqual(checkAt({ runningCount: 2, reservedCount: 0 }), { ok: true });
});

test("depth boundary: level 1 and 2 spawn fine, a level-3 spawn is refused even with free slots", () => {
  assert.deepEqual(checkAt({ depth: 0 }), { ok: true }); // root → level 1
  assert.deepEqual(checkAt({ depth: 1 }), { ok: true }); // level 1 → level 2
  const tooDeep = checkAt({ depth: 2 }); // level 2 → level 3 > maxDepth 2
  assert.equal(tooDeep.ok, false);
  assert.match(tooDeep.refusal, /at most 2 level\(s\) beyond the root/);
  assert.match(tooDeep.refusal, /would create level 3/);
  assert.match(tooDeep.refusal, /Nothing was queued\./);
});

test("depth refusal wins over the active count (readable either way, but never a pane)", () => {
  const refused = checkAt({ depth: 2, runningCount: 0 });
  assert.equal(refused.ok, false);
  assert.match(refused.refusal, /Delegation depth ceiling reached/);
});

// ── Atomic reservation: simultaneous spawns, failure and cancellation paths ──

test("simultaneous spawns: exactly the root limit reserve synchronously, the rest are refused", () => {
  const slots = new DelegationSlots({
    limits: DEFAULT_DELEGATION_LIMITS,
    getRunningCount: () => 0,
    getDepth: () => 0,
  });

  // All reservations happen before any await/split — a tight sync loop is the
  // worst case for racing spawns.
  const reserved = [];
  const refusals: string[] = [];
  for (let i = 0; i < 5; i++) {
    const slot = slots.tryReserve();
    if (slot.ok) reserved.push(slot);
    else refusals.push(slot.refusal);
  }
  assert.equal(reserved.length, 3); // exactly maxRootActive
  assert.equal(refusals.length, 2);
  assert.match(refusals[0], /Delegation ceiling reached/);
  assert.equal(slots.getReservedCount(), 3);
});

test("failure path: a slot released on launch failure is immediately reusable", () => {
  const slots = new DelegationSlots({
    limits: DEFAULT_DELEGATION_LIMITS,
    getRunningCount: () => 0,
    getDepth: () => 0,
  });

  const first = slots.tryReserve();
  assert.equal(first.ok, true);
  // Simulated launch throw → release, then the next spawn fits again.
  if (first.ok) first.release();
  assert.equal(slots.getReservedCount(), 0);

  const second = slots.tryReserve();
  assert.equal(second.ok, true);
});

test("double release is a no-op (cannot free more capacity than was reserved)", () => {
  const slots = new DelegationSlots({
    limits: { maxRootActive: 1, maxSubagentActive: 1, maxDepth: 2 },
    getRunningCount: () => 0,
    getDepth: () => 0,
  });

  const slot = slots.tryReserve();
  assert.equal(slot.ok, true);
  const refused = slots.tryReserve();
  assert.equal(refused.ok, false); // 1 of 1 taken

  if (slot.ok) {
    slot.release();
    slot.release(); // duplicate release must not underflow
  }
  assert.equal(slots.getReservedCount(), 0);

  const next = slots.tryReserve();
  assert.equal(next.ok, true); // freed exactly once
  if (next.ok) next.release(); // idempotent again — stays at zero
  assert.equal(slots.getReservedCount(), 0);
});

test("cancellation path: reset() drops every in-flight reservation at once", () => {
  const slots = new DelegationSlots({
    limits: DEFAULT_DELEGATION_LIMITS,
    getRunningCount: () => 0,
    getDepth: () => 0,
  });
  for (let i = 0; i < 3; i++) {
    const slot = slots.tryReserve();
    assert.equal(slot.ok, true);
  }
  assert.equal(slots.getReservedCount(), 3);

  slots.reset(); // e.g. session shutdown
  assert.equal(slots.getReservedCount(), 0);
  assert.equal(slots.tryReserve().ok, true);
});

test("regression: a late release after reset() cannot steal a slot from a newer batch of spawns", () => {
  const slots = new DelegationSlots({
    limits: { maxRootActive: 1, maxSubagentActive: 1, maxDepth: 2 },
    getRunningCount: () => 0,
    getDepth: () => 0,
  });

  const stale = slots.tryReserve(); // taken before the reset
  assert.equal(stale.ok, true);
  slots.reset(); // session shutdown while the launch was in flight

  // A new batch starts after the reset and takes the only slot.
  const fresh = slots.tryReserve();
  assert.equal(fresh.ok, true);
  assert.equal(slots.getReservedCount(), 1);

  // The stale launch now reports failure and releases — its token is no
  // longer in the set, so it must not free the fresh reservation or drive
  // the count negative.
  if (stale.ok) stale.release();
  assert.equal(slots.getReservedCount(), 1);
  assert.equal(slots.tryReserve().ok, false); // still full for the new batch

  if (fresh.ok) fresh.release();
  assert.equal(slots.getReservedCount(), 0);
  assert.equal(slots.tryReserve().ok, true);
});

test("regression: a late release after reset() with no new reservation is a harmless no-op", () => {
  const slots = new DelegationSlots({
    limits: DEFAULT_DELEGATION_LIMITS,
    getRunningCount: () => 0,
    getDepth: () => 0,
  });
  const stale = slots.tryReserve();
  assert.equal(stale.ok, true);
  slots.reset();
  if (stale.ok) stale.release();
  assert.equal(slots.getReservedCount(), 0); // never negative
  assert.equal(slots.tryReserve().ok, true);
});

// ── Concurrent resume of the same name ───────────────────────────────

test("regression: two simultaneous resumes of the same name — the second is refused until the first transfers", () => {
  const names = new NameReservations();

  const first = names.tryReserve("scout");
  assert.equal(first.ok, true);

  // A second resume of the same name while the first is still between the
  // guard and its registration in the running map would open a second pane
  // writing the same session file — refused, readably.
  const dup = names.tryReserve("scout");
  assert.equal(dup.ok, false);
  assert.match(dup.refusal, /already being resumed/);
  assert.match(dup.refusal, /"scout"/);

  // A different name is unaffected.
  assert.equal(names.tryReserve("scout-2").ok, true);
  assert.equal(names.has("scout"), true);
  assert.equal(names.has("scout-2"), true);

  // The first transfer completes (finally releases the name) — the name is
  // addressable again. Duplicate release is a no-op.
  if (first.ok) {
    first.release();
    first.release();
  }
  assert.equal(names.tryReserve("scout").ok, true);
});

test("name reservations are dropped wholesale on reset() (session shutdown)", () => {
  const names = new NameReservations();
  assert.equal(names.tryReserve("scout").ok, true);
  assert.equal(names.tryReserve("worker").ok, true);
  names.reset();
  assert.equal(names.has("scout"), false);
  assert.equal(names.has("worker"), false);
  assert.equal(names.tryReserve("scout").ok, true);
});

test("registration converts a reservation into a running entry without double counting", () => {
  let runningCount = 2; // two children already in the running map
  const slots = new DelegationSlots({
    limits: DEFAULT_DELEGATION_LIMITS,
    getRunningCount: () => runningCount,
    getDepth: () => 0,
  });

  const slot = slots.tryReserve(); // third child, before its pane exists
  assert.equal(slot.ok, true);
  assert.equal(slots.tryReserve().ok, false); // 2 running + 1 reserved = 3 of 3

  // The launch succeeded: the child registers in the running map, and the
  // reservation is released — the visible total must not change.
  if (slot.ok) slot.release();
  runningCount = 3;
  assert.equal(slots.tryReserve().ok, false); // still 3 of 3, no double count
});
