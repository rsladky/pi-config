import { isAbsolute, resolve } from "node:path";

/** Resolve a child cwd against its base without treating Windows drive paths as relative. */
export function resolveSubagentCwd(rawCwd: string, cwdBase: string): string {
  // Preserve POSIX absolute paths (including MSYS paths) as in the original launcher.
  return rawCwd.startsWith("/") || isAbsolute(rawCwd) ? rawCwd : resolve(cwdBase, rawCwd);
}
