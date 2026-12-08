/**
 * Extensions that must be loaded into EVERY child pi process.
 *
 * Why this exists: a restricted sub-agent is launched with `--no-extensions`
 * (discovery disabled) plus one `-e` per extension backing an allowlisted
 * tool. Anything not named there is invisible to the child, so a process-wide
 * helper such as the RTK bash compactor silently disappears inside sub-agents
 * (and inside their own children). These files are re-enabled at that single
 * point — `buildSandboxArgs` in index.ts, the only place `--no-extensions` is
 * emitted — so every path (pane launch, RPC backend, resume, nested spawn)
 * gets them, and a launch can never add one twice.
 *
 * Deliberately explicit: one named file per entry, existence-checked, never a
 * directory scan or glob. Absent files add nothing, so a machine without them
 * launches exactly the same argv as before. Nothing here is loaded when
 * `--no-extensions` is not used: such a child keeps global discovery and would
 * otherwise load the same extension twice.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";

/**
 * Files to re-enable, relative to an agent config dir (`PI_CODING_AGENT_DIR`,
 * i.e. `~/.pi/agent` by default).
 *
 * `extensions/rtk.ts` is the Pi extension installed by
 * `rtk init -g --agent pi`; it rewrites bash commands through `rtk rewrite`
 * (fail-open tool_call hook).
 */
export const ALWAYS_ON_EXTENSION_FILES: readonly string[] = ["extensions/rtk.ts"];

/**
 * Absolute paths of the always-on extensions that exist, resolved in the
 * given order (first hit per file wins — e.g. a project-local `.pi/agent`
 * copy shadows the global one). Each file appears at most once.
 */
export function resolveAlwaysOnExtensions(
  agentDirs: readonly (string | null | undefined)[],
): string[] {
  const found: string[] = [];
  for (const relativePath of ALWAYS_ON_EXTENSION_FILES) {
    for (const dir of agentDirs) {
      if (!dir) continue;
      const candidate = join(dir, relativePath);
      if (existsSync(candidate)) {
        found.push(candidate);
        break;
      }
    }
  }
  return found;
}
