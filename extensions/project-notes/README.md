# Project notes

This extension works without `project-plan`. Use these commands from the main Pi session inside a Git worktree:

- `/notes` opens the primary Git worktree's `.agents/notes.md` in Neovim. On Windows it opens a separate Windows Terminal window. If Windows Terminal is unavailable, it opens or reuses a dedicated tmux/psmux window; without a multiplexer it reports the path to open manually.
- `/notes save` archives the saved content to `.agents/notes/notes-001.md`, `notes-002.md`, etc., without overwriting an existing archive. It clears the notebook only after a successful archive and only if the saved contents haven't changed. An empty notebook is not archived.
- `/notes reset` empties the saved notebook after confirmation, without archiving it.

Linked worktrees share one notebook. Git ignores the notebook and archives via local `info/exclude` rules, without modifying `.gitignore`. The extension refuses to edit an already tracked notebook.

Save with `:w` before asking Pi to read, edit or archive the notebook. Use `:checktime` if the Neovim buffer hasn't refreshed. The `plan_notes` tool lets Pi edit only the notebook, against the saved revision it last read. It is available in the main session in normal mode, during planning, and during orchestration, including while an amendment is pending. Notes are not part of the approved plan.

Tests from the repository root: `node --test extensions/project-notes/*.test.ts`.
