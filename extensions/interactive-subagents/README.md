# pi-interactive-subagents

Async subagents for [pi](https://github.com/badlogic/pi-mono), running in tmux panes. Spawn a sub-agent, keep working in the main session, and get the result steered back when it finishes. Fully non-blocking.

**tmux-only fork**, with an opt-in pane-free RPC backend for the Scout, Researcher and Tester support roles. See [Acknowledgements](#acknowledgements) for the upstream project, which also supports cmux, zellij, and WezTerm.

## How it works

`subagent()` returns immediately. The sub-agent runs in its own tmux pane. Workers (and agents launched directly by the orchestrator) split to the right of their parent. A scout or researcher launched by a worker splits **above that worker**, in its column; multiple children stack above the same worker. On psmux, which ignores `split-window -b` for vertical splits, the extension corrects the position after splitting. Splits target the spawning pi pane, not the focused pane, and never steal keyboard focus. A live widget above the input tracks every running sub-agent, and when one finishes, its result is steered into the main session as a notification that triggers a new turn.

```
╭─ Subagents ──────────────────────────── 2 running ─╮
│ 00:23  scout      active · bash 7m                 │
│ 00:45  scout-2    waiting 2m                       │
╰────────────────────────────────────────────────────╯
```

Spawn several in parallel — they run concurrently and steer results back independently as each finishes.

The extension does **not** apply a window-wide tmux layout when panes spawn or exit: this preserves each worker's column and its vertical children. Column widths may become uneven. If the terminal is too short to fit another stacked pane, tmux rejects the split instead of moving the child to another column. Resuming a finished scout or researcher under a worker uses the same placement rule. The opt-in [`layout.managed`](#managed-psmux-layout-opt-in) mode is the deliberate exception: it maintains one explicit layout instead.

If your shell startup is slow and launch commands get dropped before the prompt is ready, raise the delay:

```bash
export PI_SUBAGENT_SHELL_READY_DELAY_MS=2500   # default: 500
```

## Tools

| Tool | Description |
| --- | --- |
| `subagent` | Spawn a sub-agent in a dedicated tmux pane (async) |
| `subagent_message` | Message a sub-agent by name — steers it if running, resumes its session if finished |
| `subagents_list` | List available agent definitions |
| `subagent_cancel` | Cancel one of your own running subagents by name (idempotent, parent-scoped) |
| `ask_question` | *(sub-agent sessions only)* Ask the orchestrator a question and wait for the reply |

There is also a `/subagent <agent> <task>` command for spawning directly.

### Spawning

```typescript
subagent({ agent: "scout", task: "Analyze the auth module" });
subagent({ agent: "worker", name: "dark-mode", task: "Implement the dark mode toggle" });
```

| Parameter | Type | Default | Description |
| --------- | ---- | ------- | ----------- |
| `agent` | string | required | Which agent to spawn (must be known and permitted) |
| `task` | string | required | Task prompt |
| `name` | string | agent name | Display name for the pane and widget. Must be unique — duplicates are auto-suffixed (`scout`, `scout-2`, …) |
| `model` | string | agent's model | Override the model for this spawn |
| `cwd` | string | agent's `cwd` | Working directory (see [Role folders](#role-folders)) |

### Messaging

`subagent_message` is addressed **by name only**. Names are unique per session and persist after a sub-agent finishes, so the same name works either way:

```typescript
subagent_message({ name: "scout", message: "Also check the auth middleware" });
```

- **Running** — the message is typed into the live pane (newlines flattened) and picked up at the next turn boundary. The call returns immediately; the eventual completion still arrives as a steer message.
- **Finished** — the session is resumed with the message as the follow-up task, like a fresh spawn: fire-and-forget, always autonomous, result steered back later. The resumed run reclaims its original name.

Every spawn records name → session file in `artifacts/<sessionId>/subagent-registry.json`, so names stay addressable across pi restarts. A nested sub-agent that spawns children gets its own registry keyed by its own session id. Resume is refused with a clear error (listing known names) if the name isn't registered, the session file is gone, or the session predates sandboxed resume.

**Resume replays the original sandbox.** At spawn time the fully-resolved loadout — tool allowlist, backing extensions, model, thinking level, system prompt, spawn whitelist, cwd — is snapshotted to `<session>.loadout.json`. Resume rebuilds the exact same restricted process from that snapshot rather than relaunching unrestricted.

### ask_question

A sub-agent can ask its orchestrator a single freeform question when requirements are ambiguous or a decision materially affects the work. The session **stays open** (parked as `waiting`) instead of exiting; the parent is notified with the sub-agent's name, replies via `subagent_message({ name, message })`, and the reply arrives as the sub-agent's next turn. Parallel questions are supported — each waiting sub-agent has its own name.

If the reply arrives while the sub-agent is still mid-turn, it is absorbed into the current turn — either way the question is marked answered and the session exits normally when the work is done. If the parent never replies, the pane stays open until a human closes it. Only available inside sub-agent sessions.

## Bundled agents

| Agent | Model | Tools | Role |
| ----- | ----- | ----- | ---- |
| **scout** | `openai/gpt-6-luna` | `read`, `grep`, `find`, `ls` | Fast read-only codebase recon |
| **researcher** | `openai/gpt-6-luna` | `web_search`, `web_fetch`, `safe_bash` | Web research, synthesized into a sourced brief |
| **worker** | `openai/gpt-6-sol` | `read`, `write`, `edit`, `bash`, `web_search`, `web_fetch` + spawning | General implementer; may spawn `scout` and `researcher` |

All three are autonomous (`auto-exit: true`) and carry their identity in the system prompt (`system-prompt: append`).

## Custom agents

Place a `.md` file in `.pi/agents/` (project) or `~/.pi/agent/agents/` (global). Discovery priority: **project > global > package-bundled** — a project-local file overrides a bundled agent with the same name.

```markdown
---
name: my-agent
description: Does something specific
model: openai/gpt-6-luna
thinking: medium
tools: read, edit, write, safe_bash, web_search
session-mode: lineage-only
auto-exit: true
---

You are a specialized agent that does X...
```

### Frontmatter reference

| Field | Type | Description |
| ----- | ---- | ----------- |
| `name` | string | Agent name (used in `agent: "my-agent"`) |
| `description` | string | Shown in `subagents_list` |
| `model` | string | Default model |
| `thinking` | string | `minimal`, `low`, `medium`, or `high` |
| `tools` | string | Strict tool allowlist. Built-ins: `read`, `write`, `edit`, `bash`, `grep`, `find`, `ls`. Extension-backed: `web_search`, `web_fetch`, `safe_bash`, `video_extract`, `youtube_search`, `google_image_search`. Only the extensions backing the listed tools are loaded into the child |
| `subagent_agents` | string | Comma-separated agent names this agent may spawn. **Presence of this field grants the spawning toolset** (`subagent`, `subagent_message`, `subagents_list`) and restricts spawn targets to the list. Omit it and the agent cannot spawn at all |
| `skills` | string | Comma-separated skill names to auto-load |
| `session-mode` | string | `standalone` (default), `lineage-only`, or `fork` — see below |
| `system-prompt` | string | `append` or `replace`: pass the body as the child's `--append-system-prompt` / `--system-prompt`. Omit and the body is prepended to the task prompt instead |
| `auto-exit` | boolean | Auto-shutdown when the agent finishes (see below) |
| `interactive` | boolean | Whether stall/recovery transitions wake the parent (see below) |
| `cwd` | string | Default working directory |
| `disable-model-invocation` | boolean | Hide from `subagents_list`; still spawnable by explicit name |
| `cli` | string | `claude` runs the agent via the Claude Code CLI instead of pi |

### session-mode

- `standalone` — fresh session, no lineage link to the caller (default)
- `lineage-only` — fresh session with `parentSession` linkage for discovery/fork UX, but no copied turns
- `fork` — child session seeded with the caller's conversation context

### auto-exit

With `auto-exit: true`, the session shuts down when the agent's turn ends — the agent just writes its final message and stops (there is no "done" tool). The last assistant message becomes the summary returned to the parent. Recommended for all autonomous agents.

Notes:

- **Manual input does not strand an auto-exit sub-agent.** If a human types into the pane, the session still closes once that turn completes normally — only an escape/abort leaves it open.
- **Auto-exit is suppressed while work is in flight:** the session parks as `waiting` instead of exiting when an `ask_question` is still unanswered, or when the agent's own child sub-agents are still running (a worker can stop after dispatching children and stays open until the last result returns).

### interactive

Controls whether `stalled`/`recovered` status transitions send a steer message to the parent session. Defaults to the inverse of `auto-exit`: autonomous agents get stall pings; user-driven agents stay quiet (the user is already working in that pane — the widget still updates). Set explicitly to override.

## Tool access control

Access is **whitelist-only**. Every sub-agent process is launched with `--no-extensions` (extension discovery disabled) and `--tools <allowlist>`; only the extensions backing the listed tools are loaded back in explicitly. There is no default toolset and no deny-list — an agent gets exactly what its frontmatter lists. The restriction survives resume via the loadout snapshot.

Spawns must name a known agent at **every** depth. A top-level session may spawn anything discoverable; a sub-agent may only spawn the agents in its `subagent_agents` list (enforced via `PI_SUBAGENT_ALLOWED`). There is no agentless spawn route, so a child can never escalate to a full-toolset profile by omitting its agent.

Extensions can register additional tools for sub-agents at runtime via `registerToolExtension(name, path)` on the `__pi_interactive_subagents` process global.

A small **always-on** list is re-enabled in every restricted child, on top of the per-tool extensions: `extensions/rtk.ts` under the agent config dir (`rtk init -g --agent pi`), the RTK bash compactor. It registers no tool, so it does not widen any allowlist, and it is added once per launch, resolved from the agent dir at launch time (never persisted in the loadout). Pane launch, RPC launch, resume and nested children all use the same builder. If the file is absent, the argv is exactly as before; if RTK is missing from the child's `PATH`, its hook fails open. On Windows a new `PATH` entry only reaches panes after the terminal multiplexer server is restarted.

## Role folders

`cwd` starts a sub-agent in a directory with its own config, so role-specific setups (CLAUDE.md, skills, extensions) apply:

```
project/
└── agents/
    ├── game-designer/   ← CLAUDE.md, .pi/…
    └── sre/             ← CLAUDE.md, .pi/…
```

```typescript
subagent({ agent: "worker", cwd: "agents/sre", task: "Review the deployment pipeline" });
```

Set a per-agent default with `cwd:` in frontmatter.

## Status widget & configuration

The widget tracks each sub-agent from a runtime activity snapshot written by the child: `starting`, `active` (turn/provider/tool work), `waiting` (open for input or another stage), `stalled` (no valid snapshot for too long), or `running` (fallback). Sub-agent sessions also show their own tools widget — toggle it with `Ctrl+Alt+O`. Completion messages expand with `Ctrl+O`.

Status display is configured via `config.json` in the extension directory (copy `config.json.example`; it's gitignored):

```json
{
  "status": { "enabled": true },
  "layout": { "managed": false },
  "background": { "scout": false, "researcher": false, "tester": false },
  "limits": {
    "maxRootActive": 3,
    "maxSubagentActive": 2,
    "maxDepth": 2,
    "workerTimeoutMinutes": 0
  }
}
```

### Managed psmux layout (opt-in)

Set `layout.managed` to `true` (default `false`) to stop opening ad-hoc splits and let the extension maintain one explicit window layout instead. It requires the native Windows psmux server and its `tmux` alias; when psmux is unavailable, the spawn is refused and no legacy split is opened as a fallback. `layout.managed` must be a boolean and unknown `layout` keys are rejected.

While it is active:

- While no visible worker exists, the root pane (where pi runs) keeps the whole window, including while support agents run over RPC. The first visible worker splits it 50/50. From then on the root stays the full-height left half and every further worker stacks in the right column.
- When the last visible worker exits, is cancelled, or its pane is removed, the root takes the whole width back. There is no placeholder pane to keep the split alive.
- `fast-coder`, `coder`, `complex-coder`, `complex-coder-regional`, `worker`, `debugger` and `tester` may open panes. A nested manager (for example, `coder` spawning `debugger`) inherits the root's window and owner, so children join the same stack. Profiles with `cli: claude` are refused in managed mode.
- `scout`, `researcher` and `researcher-regional` require their RPC switches in managed mode. `tester` gets a dedicated pane by default; `background.tester: true` opts it back into RPC.
- Resume, close, timeout and cancel all use the same managed backend and root target. Timeout and cancel close the run's own pane and re-lay out the column; when that closes the last visible pane the root simply regains the full width. A close that cannot be verified is reported in the result instead of silently succeeding. A pane that disappears on its own is audited instead of polled forever, and its column is re-laid out; an empty column ends as the full-width root.
- Start in a window with only the Pi pane (or reload the same managed session). A manual pane, a different owner, a changed root, or fewer than 10 lines per visible pane causes a refusal. If an operation fails after changing the window, the manager attempts rollback and reports whether restoration was verified. An already-killed pane cannot be restored.
- Reloading (`/reload`, `/resume`) reuses the verified root instead of splitting again. A window still holding the placeholder layout of an earlier version is migrated to the full-width root only when that placeholder is positively identified next to this session's root; any manual or unknown pane, or an ambiguous layout, refuses and is left untouched.
- The manager never steals focus. It refuses to kill the focused pane; move focus back to the Pi pane before cancelling a worker.
- Concurrent Pi processes in the same window are serialized by a host-local lock file. If a stale lock is reported, first confirm no manager is operating on that window, then remove only the exact file identified in the error. The manager never removes stale locks automatically.

Turning the option back off restores the previous tmux behavior exactly: new panes use ordinary splits, and already-open managed panes are left as they are. A session that started before the option was enabled has no inherited root target; it never adopts existing panes and refuses to open a pane instead of guessing.

### Pane-free RPC support roles (opt-in)

Set `background.scout`, `background.researcher` or `background.tester` to `true` to run that support role through `pi --mode rpc`, without a pane, tmux, shell, or launch script. Each key defaults to `false` and must be a boolean; unknown `background` keys and non-object sections are rejected. `researcher-regional` has no key of its own and follows `background.researcher`. Enabling a role never changes the layout of pane runs.

Role allowlists are closed and are enforced both when a run starts and when a finished session is resumed from its loadout:

| Role | Tools |
| ---- | ----- |
| `scout` | `read`, `grep`, `find`, `ls` |
| `researcher`, `researcher-regional` | `web_search`, `web_fetch` |
| `tester` | `read`, `grep`, `find`, `ls`, `edit`, `write`, `bash` |

Every RPC profile must declare an explicit `opencode-go/...` model. A profile with skills, nested-spawn grants, `cli: claude`, no explicit tool allowlist, or a tool outside its role's set is refused explicitly rather than silently opening a pane. For example, the package-bundled `researcher` profile (an OpenAI model plus `safe_bash`) is not RPC-compatible as-is; a project/global `researcher.md` with the web-only allowlist and an OpenCode Go model is required.

RPC runs start with a fresh prompt and a persistent session in the usual per-session name registry. Steering uses the native RPC `steer` command. Finished sessions normally reuse their original backend. Exception: if `background.tester` is now `false`, a finished RPC tester resumes in a pane with its original session file and loadout. An already running tester does not move. Widget state, active/depth limits, total timeout, cancellation, and one automatic result message use the same lifecycle as pane runs.

The child receives native argv (never shell-escaped command strings), a minimal environment allowlist, `--no-extensions`, and only extensions backing its role allowlist. `ask_question` and `subagent-done.ts` are not loaded; dialogs from any explicitly allowlisted extension are cancelled so a run cannot park.

**Tester worktree.** In either backend, `tester` requires `cwd` to be a linked Git worktree: `git rev-parse --git-dir` and `git rev-parse --git-common-dir` must resolve to different directories. This is checked before launch and before resume. It is a launch precondition, **not a sandbox** — the tester's `edit`, `write` and `bash` tools are not confined to that worktree.

### Delegation ceilings

The `limits` section caps how much a session may delegate (the values above are the defaults; each must be an integer ≥ 1, and a missing `limits` section means the defaults):

| Key | Default | Meaning |
| --- | ------- | ------- |
| `maxRootActive` | 3 | Concurrently active subagents a root session may keep |
| `maxSubagentActive` | 2 | Concurrently active children a sub-agent may keep |
| `maxDepth` | 2 | Delegation levels beyond the root (root spawns are level 1) |
| `workerTimeoutMinutes` | 0 | Total wall-clock minutes per subagent run before it is timed out — waiting (ask_question parking, idle) included. Applies to fresh spawns and resumed sessions alike. `0` disables the limit: a worker runs until it finishes or is cancelled |

One guard covers every path that opens a **new** pane: the `subagent` tool, the `/subagent` command, and resuming a finished subagent via `subagent_message`. Steering a subagent that is already active never hits it. The active count is reserved atomically before the pane is created, so parallel spawns cannot oversubscribe the ceiling; the reservation is released when the child registers or its launch fails. A spawn beyond a ceiling is refused with a readable message — nothing is queued. Depth is enforced on resume too: a level-2 sub-agent cannot spawn or resume further children, since a resumed child runs at its spawner's depth + 1, like a fresh spawn.

### Timeout

No total wall-clock limit applies by default (`limits.workerTimeoutMinutes: 0`): a productive worker is never killed mid-task, and a long run ends when it finishes. Set a positive value to re-enable a **total** limit for fresh spawns and resumes alike; the clock then includes waiting, so an agent parked on `ask_question` or idle burns it too. When the limit is reached, closing the run's pane is requested (a no-op if it is already gone) and a steer message with a distinct `⏱ timed out` status notifies the orchestrator. First writer wins: a run completing at the same moment as the deadline — or whose exit result lands right after the abort — is never misreported as a success; the first terminal state always stands. The session file is preserved, so a timed-out subagent can be resumed with `subagent_message` for more time.

`subagent_cancel`, and an enabled timeout, only ever ask to close the identified pane of that run. Any sub-agents the run had **spawned keep running**: they are tracked by that subagent's own session, not by yours, so you cannot cancel them by name from the parent — their panes are never swept here (no unidentified pane is ever killed). Close their panes manually if needed. Under Windows, killing a pane terminates the pane's process tree on a best-effort basis only.

### Cancelling

```typescript
subagent_cancel({ name: "scout" });
```

`subagent_cancel` is **parent-scoped and idempotent**: it only ever touches the named entry among *your own* running subagents (panes this spawner created — never another session's panes), and cancelling a name that isn't running, or a run that just finished, is a friendly no-op rather than an error. On success the run's pane close is requested (a no-op if it is already gone), the session file is preserved (resumable via `subagent_message`), and a cancellation confirmation arrives automatically as a steer message. Sub-agents of the cancelled run keep running and cannot be cancelled from here — they are not in your running map. The tool is granted only to agents that can spawn (`subagent_agents` in frontmatter), so read-only support agents like scout and researcher never receive it.

## Requirements

- [pi](https://github.com/badlogic/pi-mono)
- [tmux](https://github.com/tmux/tmux) (except for the opt-in RPC support roles)

```bash
tmux new -A -s 'Π' 'pi'
```

## Acknowledgements

Forked from [HazAT/pi-interactive-subagents](https://github.com/HazAT/pi-interactive-subagents), which originated the subagent architecture, the multi-multiplexer surface layer, and the status widget; its supervision features were inspired by [RepoPrompt](https://repoprompt.com/).

## License

MIT
