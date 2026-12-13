import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const NOTES = ".agents/notes.md";
const ARCHIVES = ".agents/notes";
const MAX_BYTES = 128 * 1024;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");

function stat(path: string) {
  try { return lstatSync(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export function git(root: string, ...args: string[]): string {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 16 * 1024 * 1024 }).trim();
}

export function notebookRoot(cwd: string): string {
  let checkout = resolve(cwd);
  while (!stat(join(checkout, ".git"))) {
    const parent = dirname(checkout);
    if (parent === checkout) throw new Error("Project notes require a Git worktree.");
    checkout = parent;
  }
  const main = git(checkout, "worktree", "list", "--porcelain", "-z").split("\0")[0];
  if (!main?.startsWith("worktree ")) throw new Error("Could not find the project's primary checkout.");
  return realpathSync.native(main.slice("worktree ".length));
}

function notesPath(root: string) {
  if (!stat(join(root, ".git"))) throw new Error("Project notes require a Git worktree.");
  const path = join(root, NOTES);
  const directory = stat(dirname(path));
  if (directory && !directory.isDirectory()) throw new Error(".agents must be a real directory, not a link.");
  const file = stat(path);
  if (file && (!file.isFile() || file.nlink !== 1)) throw new Error(`${NOTES} must be a regular, unlinked file.`);
  return { path, file };
}

export function readNotes(root: string) {
  const { path, file } = notesPath(root);
  if (file && file.size > MAX_BYTES) throw new Error(`${NOTES} exceeds 128 KiB. Shorten it in Neovim first.`);
  const markdown = file ? readFileSync(path, "utf8") : "";
  return { path, markdown, revision: file ? hash(markdown) : "missing" };
}

function ignoreLocal(root: string, path: string, rule = `/${path}`) {
  if (git(root, "ls-files", "--", path)) throw new Error(`${path} is tracked by Git. Remove it from the index yourself before using it for local notes.`);
  try { git(root, "check-ignore", "--", path); return; }
  catch { /* No effective ignore rule yet. */ }
  const exclude = git(root, "rev-parse", "--path-format=absolute", "--git-path", "info/exclude");
  const existing = stat(exclude);
  if (existing && (!existing.isFile() || existing.nlink !== 1)) throw new Error("Git info/exclude is not a regular, unlinked file.");
  if (!existing || !readFileSync(exclude, "utf8").split(/\r?\n/).includes(rule)) {
    mkdirSync(dirname(exclude), { recursive: true });
    appendFileSync(exclude, `\n${rule}\n`);
  }
  try { git(root, "check-ignore", "--", path); }
  catch { throw new Error(`Git still does not ignore ${path}. Check for an overriding ignore rule before using the notebook.`); }
}

export function writeNotes(root: string, revision: string, markdown: string): string {
  if (Buffer.byteLength(markdown, "utf8") > MAX_BYTES) throw new Error(`Notes cannot exceed 128 KiB.`);
  const checkRevision = () => {
    const current = readNotes(root);
    if (current.revision !== revision) throw new Error("Notes changed on disk. Read them again before making changes.");
    return current.path;
  };
  const path = checkRevision();
  ignoreLocal(root, NOTES);
  mkdirSync(dirname(path), { recursive: true });
  if (revision === "missing") {
    writeFileSync(checkRevision(), markdown, { flag: "wx" });
  } else {
    const temp = join(dirname(path), `.notes-${randomUUID()}.tmp`);
    writeFileSync(temp, markdown, { flag: "wx" });
    try { renameSync(temp, checkRevision()); }
    catch (error) { rmSync(temp, { force: true }); throw error; }
  }
  return path;
}

export function editNotes(root: string, revision: string, oldText: string, newText: string): string {
  const current = readNotes(root);
  if (current.revision !== revision) throw new Error("Notes changed on disk. Read them again before making changes.");
  const { markdown } = current;
  if (!oldText) return writeNotes(root, revision, markdown + newText);
  const at = markdown.indexOf(oldText);
  if (at < 0 || at !== markdown.lastIndexOf(oldText)) throw new Error("The text to replace must match exactly once in the saved notes.");
  const next = markdown.slice(0, at) + newText + markdown.slice(at + oldText.length);
  if (!next.trim()) throw new Error("Use /notes reset to clear the notebook.");
  return writeNotes(root, revision, next);
}

export function saveNotes(root: string): string | undefined {
  const { markdown, revision } = readNotes(root);
  if (!markdown.trim()) return;
  ignoreLocal(root, NOTES);
  const dir = join(root, ARCHIVES);
  const directory = stat(dir);
  if (directory && !directory.isDirectory()) throw new Error(`${ARCHIVES} must be a real directory, not a link.`);
  mkdirSync(dir, { recursive: true });
  for (let n = 1; ; n++) {
    const relative = `${ARCHIVES}/notes-${String(n).padStart(3, "0")}.md`;
    const archive = join(root, relative);
    if (stat(archive)) continue;
    ignoreLocal(root, relative, `/${ARCHIVES}/`);
    try { writeFileSync(archive, markdown, { flag: "wx", flush: true }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw error;
    }
    try { writeNotes(root, revision, ""); }
    catch (error) { throw new Error(`Archived to ${archive}, but the notebook could not be cleared: ${String(error)}`); }
    return archive;
  }
}

type RunCommand = (command: string, args: string[]) => Promise<string>;

export async function openNotes(root: string, pane: string, run: RunCommand, windows = process.platform === "win32"): Promise<void> {
  const { revision, path } = readNotes(root);
  if (revision === "missing") writeNotes(root, revision, "");
  else ignoreLocal(root, NOTES);
  const editor = ["nvim", "--cmd", "set autoread nomodeline", "--", path];
  let terminalError = "";
  // Windows Terminal also interprets semicolons in command-line arguments.
  if (windows && !root.includes(";")) {
    try {
      await run("wt.exe", ["-w", "new", "new-tab", "--startingDirectory", root, ...editor]);
      return;
    } catch (error) { terminalError = ` (${String(error)})`; }
  }
  if (!/^%\d+$/.test(pane)) throw new Error(`Open this file with Neovim: ${path}${terminalError}`);
  const mux = (args: string[]) => run("tmux", args);
  const session = (await mux(["display-message", "-p", "-t", pane, "#{session_id}"])).trim();
  if (!/^\$\d+$/.test(session)) throw new Error("Could not identify Pi's tmux/psmux session.");
  const name = `notes-${hash(realpathSync.native(root)).slice(0, 10)}`;
  const list = await mux(["list-windows", "-t", session, "-F", "#{window_index} #{window_name}"]);
  const existing = list.split(/\r?\n/).map((line) => /^(\d+) (.+)$/.exec(line)).find((line) => line?.[2] === name);
  if (existing) await mux(["select-window", "-t", `${session}:${existing[1]}`]);
  else await mux(["new-window", "-t", `${session}:`, "-n", name, "-c", root, "--", ...editor]);
}
