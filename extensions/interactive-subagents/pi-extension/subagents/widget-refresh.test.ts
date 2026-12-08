/**
 * A captured ExtensionContext becomes invalid when Pi replaces or reloads the
 * session. The widget refresh timer used to keep calling it and crashed the
 * whole process with "This extension ctx is stale after session replacement or
 * reload" (crashes.json, updateWidget). These tests pin the fail-safe behaviour:
 * a stale or throwing context is dropped, the refresh loop stops, and nothing
 * is thrown to the caller.
 */

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { __test__ } from "./index.ts";

/** The exact shape Pi throws once a ctx is stale. */
function staleContext(): never {
  throw new Error("This extension ctx is stale after session replacement or reload.");
}

test("a stale captured ctx is dropped instead of crashing the session", () => {
  __test__.setLatestContext({
    get hasUI(): boolean {
      return staleContext();
    },
    ui: { setWidget: staleContext },
  } as never);

  assert.doesNotThrow(() => __test__.updateWidget());
  // Dropped: a following tick is a no-op, so the loop cannot throw again.
  assert.doesNotThrow(() => __test__.updateWidget());
});

test("an invalid ctx during setWidget is also swallowed and forgotten", () => {
  __test__.setLatestContext({
    hasUI: true,
    ui: { setWidget: staleContext },
  } as never);

  assert.doesNotThrow(() => __test__.updateWidget());
  assert.doesNotThrow(() => __test__.updateWidget());
});

test("no captured context at all is a silent no-op", () => {
  __test__.setLatestContext(null);
  assert.doesNotThrow(() => __test__.updateWidget());
});
