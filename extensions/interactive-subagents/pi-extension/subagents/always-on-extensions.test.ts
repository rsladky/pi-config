/**
 * Always-on extensions (currently only the RTK bash compactor installed by
 * `rtk init -g --agent pi`) must reach every sub-agent pi process: pane launch,
 * RPC backend, resume, and therefore nested agents — exactly once per launch,
 * and with no `-e` added when the file is absent.
 *
 * No tmux, no pi process, no model, no network: the pane command is asserted on
 * the argv built by the shared sandbox helper (`applySandboxToParts`, used by
 * both the launch and the resume path), the RPC command on the argv handed to
 * the RPC child factory.
 *
 * The pi peer packages are not installed locally; resolve them from the global
 * npm install with a temporary ESM hook (no installation):
 *   node --import <hook>/register.mjs --test pi-extension/subagents/always-on-extensions.test.ts
 */

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ALWAYS_ON_EXTENSION_FILES,
  resolveAlwaysOnExtensions,
} from "./always-on-extensions.ts";
import { __test__ } from "./index.ts";
import type { PiRpcChild } from "./rpc-surface.ts";
import type { PiRpcChildOptions } from "./rpc-surface.ts";
import { readSubagentLoadout, writeSubagentLoadout, type SubagentLoadout } from "./session.ts";

const RTK_RELATIVE = "extensions/rtk.ts";

/** Per-test sandbox: agent config dir (with or without rtk.ts) + session file. */
function withSandbox(withRtk: boolean, fn: (sb: Sandbox) => Promise<void> | void): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "pi-always-on-"));
  const agentDir = join(root, "agent");
  mkdirSync(join(agentDir, "extensions"), { recursive: true });
  if (withRtk) {
    writeFileSync(join(agentDir, "extensions", "rtk.ts"), "export default () => {};\n", "utf8");
  }
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir; // keeps the parent fallback deterministic
  const sb: Sandbox = {
    agentDir,
    rtkPath: join(agentDir, "extensions", "rtk.ts"),
    artifactDir: join(root, "artifacts"),
    sessionFile: join(root, "session.jsonl"),
  };
  mkdirSync(sb.artifactDir, { recursive: true });
  return Promise.resolve()
    .then(() => fn(sb))
    .finally(() => {
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous;
      rmSync(root, { recursive: true, force: true });
    });
}

interface Sandbox {
  agentDir: string;
  rtkPath: string;
  artifactDir: string;
  sessionFile: string;
}

/** A loadout with no model/identity, so the args are only the sandbox. */
function loadout(overrides: Partial<SubagentLoadout> = {}): SubagentLoadout {
  return {
    agent: "scout",
    toolAllowlist: "read,grep,find,ls",
    model: null,
    thinking: null,
    systemPromptMode: null,
    identity: null,
    spawnable: null,
    autoExit: true,
    cwd: null,
    agentDir: null,
    ...overrides,
  };
}

/** RPC Scout loadout: satisfies the role contract without a real model call. */
function rpcLoadout(sb: Sandbox, overrides: Partial<SubagentLoadout> = {}): SubagentLoadout {
  return loadout({
    agent: "scout",
    model: "opencode-go/mimo-v2.6-flash",
    agentDir: sb.agentDir,
    backend: "rpc",
    ...overrides,
  });
}

/** `applySandboxToParts` shell-escapes every arg; unquote for readable assertions. */
function unquote(args: string[]): string[] {
  return args.map((arg) => (arg.startsWith("'") && arg.endsWith("'") ? arg.slice(1, -1) : arg));
}

function rtkArgs(args: string[]): string[] {
  return args.filter((arg) => arg.replace(/^'|'$/g, "").endsWith("rtk.ts"));
}

/** The pane command (`phase 1: launch`) and the resume command share this builder. */
function paneParts(sb: Sandbox, build: SubagentLoadout): string[] {
  const parts = ["pi", "--session", sb.sessionFile];
  // Both the launch and the resume path also load subagent-done.ts explicitly.
  parts.push("-e", fileURLToPath(new URL("./subagent-done.ts", import.meta.url)));
  __test__.applySandboxToParts(parts, build, { artifactDir: sb.artifactDir, name: "scout" });
  return unquote(parts);
}

// ── The explicit, existence-checked list ─────────────────────────────────────

test("the always-on list is explicit and holds only the RTK extension", () => {
  assert.deepEqual([...ALWAYS_ON_EXTENSION_FILES], [RTK_RELATIVE]);
});

test("resolveAlwaysOnExtensions: nothing when rtk.ts is absent or no dir is known", () => {
  return withSandbox(false, (sb) => {
    assert.deepEqual(resolveAlwaysOnExtensions([sb.agentDir]), []);
    assert.deepEqual(resolveAlwaysOnExtensions([sb.agentDir, undefined, null]), []);
    assert.deepEqual(resolveAlwaysOnExtensions([]), []);
    assert.deepEqual(resolveAlwaysOnExtensions([null]), []);
  });
});

test("resolveAlwaysOnExtensions: the path when rtk.ts exists, once, first dir wins", () => {
  return withSandbox(true, (sb) => {
    assert.deepEqual(resolveAlwaysOnExtensions([sb.agentDir]), [sb.rtkPath]);
    // A repeated dir must not produce a second entry.
    assert.deepEqual(resolveAlwaysOnExtensions([sb.agentDir, sb.agentDir]), [sb.rtkPath]);
    // A local agent dir without rtk.ts falls back to the next candidate.
    const empty = join(sb.artifactDir, "empty-agent");
    mkdirSync(empty, { recursive: true });
    assert.deepEqual(resolveAlwaysOnExtensions([empty, sb.agentDir]), [sb.rtkPath]);
  });
});

// ── Pane launch / resume command (shell-escaped parts) ──────────────────────

test("pane launch args are unchanged when rtk.ts is absent", () => {
  return withSandbox(false, (sb) => {
    const parts = paneParts(sb, loadout());
    assert.ok(parts.includes("--no-extensions"));
    assert.deepEqual(rtkArgs(parts), []);
    assert.equal(parts.filter((arg) => arg === "-e").length, 1, "only subagent-done.ts");
    // Only subagent-done.ts was loaded, exactly as before this change.
    assert.deepEqual(
      parts.filter((arg) => arg.endsWith(".ts")),
      [fileURLToPath(new URL("./subagent-done.ts", import.meta.url))],
    );
  });
});

test("pane launch args load rtk.ts exactly once", () => {
  return withSandbox(true, (sb) => {
    const parts = paneParts(sb, loadout());
    assert.ok(parts.includes("--no-extensions"));
    assert.deepEqual(rtkArgs(parts), [sb.rtkPath]);
    assert.equal(parts.filter((arg) => arg === "-e").length, 2, "subagent-done.ts + rtk.ts");
  });
});

test("pane resume replays the loadout and loads rtk.ts exactly once, never from the snapshot", () => {
  return withSandbox(true, (sb) => {
    writeSubagentLoadout(sb.sessionFile, loadout({ agentDir: sb.agentDir }));
    const snapshot = readFileSync(`${sb.sessionFile}.loadout.json`, "utf8");
    assert.equal(snapshot.includes("rtk"), false, "the extension is resolved per launch, not persisted");

    const replayed = readSubagentLoadout(sb.sessionFile);
    assert.ok(replayed);
    const parts = paneParts(sb, replayed);
    assert.deepEqual(rtkArgs(parts), [sb.rtkPath]);
    assert.equal(parts.filter((arg) => arg === "-e").length, 2);
  });
});

test("an unrestricted pane child (global extension discovery) never gets rtk.ts via -e", () => {
  return withSandbox(true, (sb) => {
    // toolAllowlist null → no `--no-extensions`: pi discovers extensions itself,
    // so adding -e rtk.ts here would load (and compress) twice.
    const parts = paneParts(sb, loadout({ toolAllowlist: null }));
    assert.equal(parts.includes("--no-extensions"), false);
    assert.deepEqual(rtkArgs(parts), []);
  });
});

// ── RPC backend command (native argv, no pane) ──────────────────────────────

function captureRpcArgs(sb: Sandbox, id: string, build: SubagentLoadout): string[] {
  const captured: { options?: PiRpcChildOptions } = {};
  __test__.createRpcRunning({
    id,
    name: id,
    task: "test",
    startTime: Date.now(),
    sessionFile: sb.sessionFile,
    loadout: build,
    prompt: "test",
    artifactDir: sb.artifactDir,
    // Never constructed: the factory only records the argv.
    factory: (options) => {
      captured.options = options;
      return { respondUi() {} } as unknown as PiRpcChild;
    },
  });
  __test__.runningSubagents.delete(id);
  assert.ok(captured.options?.args);
  return captured.options.args;
}

test("RPC launch args are unchanged when rtk.ts is absent", () => {
  return withSandbox(false, (sb) => {
    const args = captureRpcArgs(sb, "rpc-absent", rpcLoadout(sb));
    assert.ok(args.includes("--no-extensions"));
    assert.equal(args.includes("-e"), false);
    assert.deepEqual(rtkArgs(args), []);
  });
});

test("RPC launch and RPC resume args each load rtk.ts exactly once", () => {
  return withSandbox(true, (sb) => {
    // launchSubagent persists the loadout before createRpcRunning sees it.
    writeSubagentLoadout(sb.sessionFile, rpcLoadout(sb));

    const first = captureRpcArgs(sb, "rpc-first", rpcLoadout(sb));
    assert.deepEqual(rtkArgs(first), [sb.rtkPath]);
    assert.equal(first.filter((arg) => arg === "-e").length, 1, "built-in-only Scout loads only rtk.ts");

    const snapshot = readFileSync(`${sb.sessionFile}.loadout.json`, "utf8");
    assert.equal(snapshot.includes("rtk"), false, "the extension is resolved per launch, not persisted");

    // Resume: same session file, loadout replayed from the sidecar.
    const replayed = readSubagentLoadout(sb.sessionFile);
    assert.ok(replayed);
    const second = captureRpcArgs(sb, "rpc-resume", replayed);
    assert.deepEqual(rtkArgs(second), [sb.rtkPath]);
    assert.equal(second.filter((arg) => arg === "-e").length, 1);
  });
});
