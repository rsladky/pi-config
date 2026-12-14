import { isAbsolute, resolve } from "node:path";

// `C:\dir` or `C:/dir`; node:path only reports these as absolute on Windows.
const WINDOWS_DRIVE_PATH = /^[A-Za-z]:[\\/]/;

/** Resolve a child cwd against its base without treating Windows drive paths as relative. */
export function resolveSubagentCwd(rawCwd: string, cwdBase: string): string {
  // Preserve POSIX absolute paths (including MSYS paths) as in the original launcher.
  return rawCwd.startsWith("/") || WINDOWS_DRIVE_PATH.test(rawCwd) || isAbsolute(rawCwd)
    ? rawCwd
    : resolve(cwdBase, rawCwd);
}
