import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { editNotes, git, notebookRoot, openNotes, readNotes, saveNotes, writeNotes } from "./notes.ts";

function fixture(t: TestContext) {
  const parent = mkdtempSync(join(tmpdir(), "pi project notes-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  git(parent, "init", "repo");
  return { parent, root: join(parent, "repo") };
}

test("only the notebook is ignored by Git", (t) => {
  const { root } = fixture(t);
  const initial = readNotes(root);
  assert.equal(initial.revision, "missing");
  editNotes(root, initial.revision, "", "draft → design\n");
  const saved = readNotes(root);
  assert.equal(saved.markdown, "draft → design\n");
  assert.equal(git(root, "check-ignore", "--", ".agents/notes.md"), ".agents/notes.md");
  assert.equal(git(root, "status", "--porcelain"), "");
  writeFileSync(join(root, ".agents", "other.md"), "not ignored\n");
  assert.equal(git(root, "status", "--porcelain", "--untracked-files=all"), "?? .agents/other.md");
  assert.throws(() => editNotes(root, saved.revision, saved.markdown, ""), /Use \/notes reset/);
  editNotes(root, saved.revision, "design", "DAG");
  const current = readNotes(root);
  assert.equal(current.markdown, "draft → DAG\n");
  writeNotes(root, current.revision, "");
  assert.equal(readNotes(root).markdown, "");
});

test("a saved Neovim edit invalidates an older write and reset", (t) => {
  const { root } = fixture(t);
  const path = writeNotes(root, "missing", "original\n");
  const { revision } = readNotes(root);
  writeFileSync(path, "saved elsewhere\n");
  assert.throws(() => editNotes(root, revision, "", "appended\n"), /changed on disk/);
  assert.throws(() => writeNotes(root, revision, ""), /changed on disk/);
  assert.equal(readFileSync(path, "utf8"), "saved elsewhere\n");
});

test("notes may not be redirected to another directory or edited while tracked", (t) => {
  const { root, parent } = fixture(t);
  const outside = join(parent, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "notes.md"), "outside\n");
  const agents = join(root, ".agents");
  symlinkSync(outside, agents, "junction");
  assert.throws(() => readNotes(root), /real directory/);
  assert.equal(readFileSync(join(outside, "notes.md"), "utf8"), "outside\n");
  rmSync(agents);
  const path = writeNotes(root, "missing", "local\n");
  git(root, "add", "-f", "--", ".agents/notes.md");
  assert.throws(() => editNotes(root, readNotes(root).revision, "", " extra"), /tracked by Git/);
  assert.equal(readFileSync(path, "utf8"), "local\n");
});

test("linked worktrees use the single notebook in the primary checkout", (t) => {
  const { root, parent } = fixture(t);
  git(root, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "base");
  const linked = join(parent, "linked");
  git(root, "worktree", "add", "-b", "linked", linked);
  const subdirectory = join(linked, "subdirectory");
  mkdirSync(subdirectory);
  assert.equal(notebookRoot(subdirectory), realpathSync.native(root));
  assert.throws(() => notebookRoot(parent), /require a Git worktree/);
});

test("saving numbers the archives without overwriting and clears only a non-empty notebook", (t) => {
  const { root } = fixture(t);
  assert.equal(saveNotes(root), undefined);
  writeNotes(root, "missing", "first sketch\r\n");
  const first = saveNotes(root);
  assert.equal(first, join(root, ".agents", "notes", "notes-001.md"));
  assert.equal(readFileSync(first!, "utf8"), "first sketch\r\n");
  assert.equal(readNotes(root).markdown, "");
  assert.equal(saveNotes(root), undefined);
  writeNotes(root, readNotes(root).revision, "second sketch\n");
  const second = saveNotes(root);
  assert.equal(second, join(root, ".agents", "notes", "notes-002.md"));
  assert.equal(readFileSync(second!, "utf8"), "second sketch\n");
  assert.equal(readFileSync(first!, "utf8"), "first sketch\r\n");
  assert.equal(readNotes(root).markdown, "");
  assert.equal(git(root, "status", "--porcelain"), "");
});

test("an archive failure preserves the current notebook", (t) => {
  const { root, parent } = fixture(t);
  const path = writeNotes(root, "missing", "keep me\n");
  const outside = join(parent, "outside");
  mkdirSync(outside);
  symlinkSync(outside, join(root, ".agents", "notes"), "junction");
  assert.throws(() => saveNotes(root), /real directory/);
  assert.equal(readFileSync(path, "utf8"), "keep me\n");
});

test("Windows Terminal opens a new OS window without involving the Pi pane", async (t) => {
  const { root } = fixture(t);
  const calls: string[][] = [];
  await openNotes(root, "%1", async (program, args) => { calls.push([program, ...args]); return ""; }, true);
  assert.deepEqual(calls, [["wt.exe", "-w", "new", "new-tab", "--startingDirectory", root,
    "nvim", "--cmd", "set autoread nomodeline", "--", readNotes(root).path]]);
});

test("when Windows Terminal fails, tmux opens or reuses its separate Neovim window", async (t) => {
  const { root } = fixture(t);
  const commands: string[][] = [];
  let windows = "0 pi\n";
  const run = async (program: string, args: string[]) => {
    if (program === "wt.exe") throw new Error("not available");
    assert.equal(program, "tmux");
    commands.push(args);
    if (args[0] === "display-message") return "$3\n";
    if (args[0] === "list-windows") return windows;
    if (args[0] === "new-window") windows += `2 ${args[args.indexOf("-n") + 1]}\n`;
    return "";
  };
  await openNotes(root, "%1", run, true);
  const spawn = commands[2];
  assert.deepEqual(spawn.slice(0, 3), ["new-window", "-t", "$3:"]);
  assert.deepEqual(spawn.slice(-6), ["--", "nvim", "--cmd", "set autoread nomodeline", "--", readNotes(root).path]);
  await openNotes(root, "%1", run, false);
  assert.deepEqual(commands.at(-1), ["select-window", "-t", "$3:2"]);
  assert.equal(commands.filter((args) => args[0] === "new-window").length, 1);
});
