import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { keyHint } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { Static } from "typebox/type";
import { Box, Text, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { dirname, join, resolve } from "node:path";
import { resolveSubagentCwd } from "./paths.ts";
import { resolveAlwaysOnExtensions } from "./always-on-extensions.ts";
import { fileURLToPath } from "node:url";
import {
  readdirSync,
  readFileSync,
  writeFileSync,
  existsSync,
  mkdirSync,
  copyFileSync,
  unlinkSync,
} from "node:fs";
import { homedir } from "node:os";
import {
  isMuxAvailable,
  muxSetupHint,
  sendCommand,
  sendLongCommand,
  pollForExit,
  closeSubagentSurface,
  createSubagentSurface,
  initializeManagedSurfaceLayout,
  isPsmuxAvailable,
  resolveManagedWindow,
  shellEscape,
  readScreen,
  type ManagedSurfaceContext,
} from "./tmux.ts";
import {
  VISIBLE_SUBAGENTS,
  loadManagedLayoutConfig,
  managedLayoutEnvironment,
  managedTargetFromEnvironment,
  type ManagedLayoutTarget,
} from "./managed-layout.ts";

import {
  countSessionEntryLines,
  findLastAssistantMessage,
  getNewEntries,
  getSessionId,
  readNameRegistry,
  readSubagentLoadout,
  registerName,
  resolveNameInRegistry,
  seedSubagentSessionFile,
  summarizeSessionStats,
  writeSubagentLoadout,
  type SessionStats,
  type SubagentLoadout,
} from "./session.ts";
import {
  type StatusSnapshot,
  type SubagentStatusState,
  advanceStatusState,
  capStatusLines,
  classifyStatus,
  createStatusState,
  forceStatusAfterInterrupt,
  formatStatusAggregate,
  formatTransitionLine,
  observeStatus,
  loadStatusConfig,
} from "./status.ts";
import {
  getSubagentActivityFile,
  readSubagentActivityFile,
  type ActivityReadResult,
  type SubagentActivityState,
} from "./activity.ts";
import {
  DelegationSlots,
  NameReservations,
  currentDelegationDepth,
  loadBackgroundConfig,
  loadDelegationLimits,
} from "./limits.ts";
import { RunLifecycle, cancelRunByName, resolveExitOutcome, type CancellableRun } from "./lifecycle.ts";
import { PiRpcChild, type PiRpcChildOptions, type RpcRecord } from "./rpc-surface.ts";
import {
  assertRpcRoleContract,
  assertTesterWorktree,
  shouldUseRpcBackend as roleShouldUseRpcBackend,
} from "./rpc-roles.ts";

/** Absolute path to `pi-extension/subagents`. https://github.com/nodejs/node/issues/37845 */
const SUBAGENTS_DIR = dirname(fileURLToPath(import.meta.url));

// Survive /reload: clear timers and abort poll loops from the previous module load.
// /reload re-imports this file, giving fresh module-level state, but closures from
// the old module keep running. See https://github.com/HazAT/pi-interactive-subagents/issues/5
const WIDGET_INTERVAL_KEY = Symbol.for("pi-subagents/widget-interval");
const STATUS_INTERVAL_KEY = Symbol.for("pi-subagents/status-interval");
const POLL_ABORT_KEY = Symbol.for("pi-subagents/poll-abort-controller");

{
  const prevInterval = (globalThis as any)[WIDGET_INTERVAL_KEY];
  if (prevInterval) {
    clearInterval(prevInterval);
    (globalThis as any)[WIDGET_INTERVAL_KEY] = null;
  }
  const prevStatusInterval = (globalThis as any)[STATUS_INTERVAL_KEY];
  if (prevStatusInterval) {
    clearInterval(prevStatusInterval);
    (globalThis as any)[STATUS_INTERVAL_KEY] = null;
  }
  const prevAbort = (globalThis as any)[POLL_ABORT_KEY] as AbortController | undefined;
  if (prevAbort) prevAbort.abort();
  (globalThis as any)[POLL_ABORT_KEY] = new AbortController();
}

function getModuleAbortSignal(): AbortSignal {
  return ((globalThis as any)[POLL_ABORT_KEY] as AbortController).signal;
}

const SubagentParams = Type.Object({
  agent: Type.String({
    description:
      "Which agent to spawn (e.g. 'worker', 'scout', 'researcher'). This loads the agent's " +
      "fixed profile — its model, tool loadout, and system prompt. Must be one of the available agents.",
  }),
  task: Type.String({ description: "Task/prompt for the sub-agent" }),
  name: Type.Optional(
    Type.String({
      description:
        "Optional cosmetic label for the subagent's pane and widget row. Defaults to the agent name. " +
        "Has no effect on which agent runs — use `agent` for that.",
    }),
  ),
  model: Type.Optional(Type.String({ description: "Model override (overrides agent default)" })),
  cwd: Type.Optional(
    Type.String({
      description:
        "Working directory for the sub-agent. The agent starts in this folder and picks up its local .pi/ config, CLAUDE.md, skills, and extensions. Use for role-specific subfolders.",
    }),
  ),
});

type SubagentSessionMode = "standalone" | "lineage-only" | "fork";

interface AgentDefaults {
  model?: string;
  tools?: string;
  skills?: string;
  thinking?: string;
  /**
   * If set (non-empty), this agent is granted the full subagent spawning
   * toolset and may only spawn the listed agents. Presence of this field —
   * not the `tools` list — is what grants spawning. Enforced in the child via
   * the PI_SUBAGENT_ALLOWED env var.
   */
  subagentAgents?: string[];
  autoExit?: boolean;
  interactive?: boolean;
  systemPromptMode?: "append" | "replace";
  sessionMode?: SubagentSessionMode;
  cwd?: string;
  cli?: string;
  body?: string;
  disableModelInvocation?: boolean;
}

type AgentSource = "package" | "global" | "project";

interface AgentDefinition extends AgentDefaults {
  name: string;
  description?: string;
  disableModelInvocation: boolean;
}

interface ListedAgentDefinition extends AgentDefinition {
  source: AgentSource;
}

/**
 * The full subagent lifecycle/spawning toolset registered by this extension.
 * An agent is granted these (and this extension is loaded into its child
 * process) only when its frontmatter declares a non-empty `subagent_agents`.
 */
const SPAWNING_TOOLS = [
  "subagent",
  "subagent_message",
  "subagents_list",
  "subagent_cancel",
] as const;

/** Built-in tools pi provides natively — no extension needs to be loaded. */
const BUILTIN_TOOLS = new Set(["read", "write", "edit", "bash", "grep", "find", "ls"]);

/** Resolve the global agent config directory, respecting PI_CODING_AGENT_DIR. */
function getAgentConfigDir(): string {
  return process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
}

// ── Runtime tool-extension registration ─────────────────────────────────────
// `getToolExtensionPath` otherwise only knows a closed set of tool names. Other
// pi extensions that bundle a tool for subagents (e.g. a project-local
// extension exposing a bespoke tool) register its name → extension-file path
// here at load/session_start time so a child process can be launched with
// `--no-extensions` + an explicit `-e <path>` for it. Mirrors the legacy
// `subagents` extension's `registerToolExtension` hook.
const EXTRA_TOOL_EXTENSIONS = new Map<string, string>();

/** Register (or re-register) a custom tool's backing extension file. */
export function registerToolExtension(name: string, extensionPath: string): void {
  if (BUILTIN_TOOLS.has(name)) {
    throw new Error(`Cannot register custom tool "${name}": shadows a built-in pi tool`);
  }
  if ((SPAWNING_TOOLS as readonly string[]).includes(name)) {
    throw new Error(`Cannot register custom tool "${name}": shadows a spawning tool`);
  }
  const existing = EXTRA_TOOL_EXTENSIONS.get(name);
  if (existing === extensionPath) return; // idempotent / reload-safe
  if (existing !== undefined) {
    throw new Error(
      `Tool extension already registered for "${name}": ${existing} (refusing to overwrite with ${extensionPath})`,
    );
  }
  EXTRA_TOOL_EXTENSIONS.set(name, extensionPath);
}

// Expose registration on a process-global so project-local extensions loaded
// via jiti (separate module instances) can reach this shared map. Set at module
// load so it's available before any `session_start` listener runs.
(globalThis as any).__pi_interactive_subagents = {
  registerToolExtension,
};

/**
 * Map a custom (non-built-in) tool name to the pi-extension file that
 * registers it. Used to build the child's `--extension` whitelist after
 * `--no-extensions` disables global discovery. Returns undefined for built-in
 * tools and for unknown names (which simply won't be granted).
 */
function getToolExtensionPath(tool: string): string | undefined {
  if (BUILTIN_TOOLS.has(tool)) return undefined;
  // The four spawning tools are registered by THIS extension.
  if ((SPAWNING_TOOLS as readonly string[]).includes(tool)) {
    return fileURLToPath(import.meta.url);
  }
  const extBase = join(getAgentConfigDir(), "extensions");
  const map: Record<string, string> = {
    web_search: join(extBase, "web-search", "index.ts"),
    web_fetch: join(extBase, "web-fetch", "index.ts"),
    video_extract: join(extBase, "video-extract", "index.ts"),
    youtube_search: join(extBase, "youtube-search", "index.ts"),
    google_image_search: join(extBase, "google-image-search", "index.ts"),
    safe_bash: join(SUBAGENTS_DIR, "tools", "safe-bash.ts"),
  };
  // Prefer the built-in path, but fall back to a runtime-registered extension
  // when that path no longer exists on disk (e.g. a built-in tool extension
  // was disabled/removed but a project-local extension re-registered it).
  const builtin = map[tool];
  if (builtin && existsSync(builtin)) return builtin;
  return EXTRA_TOOL_EXTENSIONS.get(tool);
}

/**
 * When this process was spawned as a restricted subagent, the parent pins the
 * set of agents it may itself spawn via PI_SUBAGENT_ALLOWED. `null` means no
 * restriction (top-level session, or an unrestricted child).
 */
const SUBAGENT_ALLOWLIST: Set<string> | null = (() => {
  const raw = process.env.PI_SUBAGENT_ALLOWED;
  if (!raw) return null;
  const list = raw.split(",").map((s) => s.trim()).filter(Boolean);
  return list.length > 0 ? new Set(list) : null;
})();

function getBundledAgentsDir(): string {
  return join(SUBAGENTS_DIR, "../../agents");
}

function getFrontmatterValue(frontmatter: string, key: string): string | undefined {
  const match = frontmatter.match(new RegExp(`^${key}:\\s*(.+)$`, "m"));
  return match ? match[1].trim() : undefined;
}

function parseOptionalBoolean(value: string | undefined): boolean | undefined {
  return value != null ? value === "true" : undefined;
}

/** Parse a comma-separated frontmatter value into a trimmed list (or undefined). */
function parseCommaList(value: string | undefined): string[] | undefined {
  if (value == null) return undefined;
  const list = value.split(",").map((s) => s.trim()).filter(Boolean);
  return list.length > 0 ? list : undefined;
}

function parseSessionMode(value: string | undefined): SubagentSessionMode | undefined {
  if (value === "standalone" || value === "lineage-only" || value === "fork") {
    return value;
  }
  return undefined;
}

function parseAgentDefinition(content: string, fallbackName: string): AgentDefinition | null {
  const match = content.match(/^---\n([\s\S]*?)\n---/);
  if (!match) return null;

  const frontmatter = match[1];
  const body = content.replace(/^---\n[\s\S]*?\n---\n*/, "").trim();
  const systemPromptMode = getFrontmatterValue(frontmatter, "system-prompt");

  return {
    name: getFrontmatterValue(frontmatter, "name") ?? fallbackName,
    description: getFrontmatterValue(frontmatter, "description"),
    model: getFrontmatterValue(frontmatter, "model"),
    tools: getFrontmatterValue(frontmatter, "tools"),
    systemPromptMode:
      systemPromptMode === "replace"
        ? "replace"
        : systemPromptMode === "append"
          ? "append"
          : undefined,
    skills: getFrontmatterValue(frontmatter, "skill") ?? getFrontmatterValue(frontmatter, "skills"),
    thinking: getFrontmatterValue(frontmatter, "thinking"),
    subagentAgents: parseCommaList(getFrontmatterValue(frontmatter, "subagent_agents")),
    autoExit: parseOptionalBoolean(getFrontmatterValue(frontmatter, "auto-exit")),
    interactive: parseOptionalBoolean(getFrontmatterValue(frontmatter, "interactive")),
    sessionMode: parseSessionMode(getFrontmatterValue(frontmatter, "session-mode")),
    cwd: getFrontmatterValue(frontmatter, "cwd"),
    cli: getFrontmatterValue(frontmatter, "cli"),
    body: body || undefined,
    disableModelInvocation:
      getFrontmatterValue(frontmatter, "disable-model-invocation")?.toLowerCase() === "true",
  };
}

function discoverAgentDefinitions(): ListedAgentDefinition[] {
  const agents = new Map<string, ListedAgentDefinition>();
  const dirs: Array<{ path: string; source: AgentSource }> = [
    { path: getBundledAgentsDir(), source: "package" },
    { path: join(getAgentConfigDir(), "agents"), source: "global" },
    { path: join(process.cwd(), ".pi", "agents"), source: "project" },
  ];

  for (const { path: dir, source } of dirs) {
    if (!existsSync(dir)) continue;
    for (const file of readdirSync(dir).filter((entry) => entry.endsWith(".md"))) {
      const parsed = parseAgentDefinition(
        readFileSync(join(dir, file), "utf8"),
        file.replace(/\.md$/, ""),
      );
      if (!parsed) continue;
      agents.set(parsed.name, { ...parsed, source });
    }
  }

  // When this process is itself a restricted subagent, only expose the agents
  // it is permitted to spawn (PI_SUBAGENT_ALLOWED). Top-level sessions see all.
  const all = [...agents.values()];
  return SUBAGENT_ALLOWLIST ? all.filter((a) => SUBAGENT_ALLOWLIST.has(a.name)) : all;
}

function resolveSubagentPaths(
  params: Static<typeof SubagentParams>,
  agentDefs: AgentDefaults | null,
): { effectiveCwd: string | null; localAgentDir: string | null; effectiveAgentDir: string } {
  const rawCwd = params.cwd ?? agentDefs?.cwd ?? null;
  const cwdIsFromAgent = !params.cwd && agentDefs?.cwd != null;
  const cwdBase = cwdIsFromAgent ? getAgentConfigDir() : process.cwd();
  const effectiveCwd = rawCwd ? resolveSubagentCwd(rawCwd, cwdBase) : null;
  const localAgentDir = effectiveCwd ? join(effectiveCwd, ".pi", "agent") : null;
  const effectiveAgentDir =
    localAgentDir && existsSync(localAgentDir) ? localAgentDir : getAgentConfigDir();
  return { effectiveCwd, localAgentDir, effectiveAgentDir };
}

function getDefaultSessionDirFor(cwd: string, agentDir: string): string {
  const safePath = `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
  const sessionDir = join(agentDir, "sessions", safePath);
  if (!existsSync(sessionDir)) {
    mkdirSync(sessionDir, { recursive: true });
  }
  return sessionDir;
}

function resolveEffectiveSessionMode(
  params: Static<typeof SubagentParams>,
  agentDefs: AgentDefaults | null,
): SubagentSessionMode {
  return agentDefs?.sessionMode ?? "standalone";
}

function resolveLaunchBehavior(
  params: Static<typeof SubagentParams>,
  agentDefs: AgentDefaults | null,
): {
  sessionMode: SubagentSessionMode;
  seededSessionMode: "lineage-only" | "fork" | null;
  inheritsConversationContext: boolean;
  taskDelivery: "direct" | "artifact";
} {
  const sessionMode = resolveEffectiveSessionMode(params, agentDefs);
  const inheritsConversationContext = sessionMode === "fork";
  return {
    sessionMode,
    seededSessionMode: sessionMode === "standalone" ? null : sessionMode,
    inheritsConversationContext,
    taskDelivery: inheritsConversationContext ? "direct" : "artifact",
  };
}

/**
 * Decide whether a subagent is interactive (user-driven, long-running).
 *
 * Resolution order:
 *   1. Explicit `interactive` frontmatter field on the agent.
 *   2. Default: the inverse of `auto-exit`. Agents that auto-exit are
 *      autonomous (scout, researcher) and the parent session should be
 *      woken on stall/recovery transitions. Agents that don't auto-exit are
 *      driven by the user in their own pane (worker) and stall pings are noise.
 */
function resolveEffectiveInteractive(
  _params: Static<typeof SubagentParams>,
  agentDefs: AgentDefaults | null,
): boolean {
  if (agentDefs?.interactive != null) return agentDefs.interactive;
  return !(agentDefs?.autoExit ?? false);
}

function loadAgentDefaults(agentName: string): AgentDefaults | null {
  const configDir = getAgentConfigDir();
  const paths = [
    join(process.cwd(), ".pi", "agents", `${agentName}.md`),
    join(configDir, "agents", `${agentName}.md`),
    join(getBundledAgentsDir(), `${agentName}.md`),
  ];

  for (const p of paths) {
    if (!existsSync(p)) continue;
    const parsed = parseAgentDefinition(readFileSync(p, "utf8"), agentName);
    if (parsed) return parsed;
  }

  return null;
}

function formatElapsed(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}m ${s}s`;
}

/** Compact token count: 850, 3.2k, 45k. */
function formatTokens(n: number): string {
  return n < 1000 ? String(n) : n < 10000 ? `${(n / 1000).toFixed(1)}k` : `${Math.round(n / 1000)}k`;
}

/**
 * Known context-window sizes by model id substring, used for the context-usage
 * gauge. Unknown models fall back to a window-less "Nk ctx" label.
 */
function contextWindowFor(model: string | null | undefined): number | undefined {
  if (!model) return undefined;
  const m = model.toLowerCase();
  if (m.includes("claude")) return 200_000;
  if (m.includes("gpt-4.1") || m.includes("gpt-4o")) return 128_000;
  if (m.includes("gemini")) return 1_000_000;
  return undefined;
}

/** Context-usage gauge: "18.0%/200k" when window known, else "37k ctx". */
function formatContextUsage(tokens: number, contextWindow: number | undefined): string {
  if (!contextWindow) return `${formatTokens(tokens)} ctx`;
  const pct = (tokens / contextWindow) * 100;
  const maxStr =
    contextWindow >= 1_000_000
      ? `${(contextWindow / 1_000_000).toFixed(1)}M`
      : `${Math.round(contextWindow / 1000)}k`;
  return `${pct.toFixed(1)}%/${maxStr}`;
}

/**
 * Build the dim usage line for a completed subagent, mirroring the format of
 * the in-process subagents extension: "↑in ↓out R… W… $cost · ctx".
 * `theme.fg` is applied by the caller; this returns plain segments joined.
 */
function formatUsageSegments(stats: SessionStats): string[] {
  const segs: string[] = [];
  if (stats.inputTokens) segs.push(`↑${formatTokens(stats.inputTokens)}`);
  if (stats.outputTokens) segs.push(`↓${formatTokens(stats.outputTokens)}`);
  if (stats.cacheReadTokens) segs.push(`R${formatTokens(stats.cacheReadTokens)}`);
  if (stats.cacheWriteTokens) segs.push(`W${formatTokens(stats.cacheWriteTokens)}`);
  if (stats.cost) segs.push(`$${stats.cost.toFixed(3)}`);
  return segs;
}

/** ANSI colors for widget status icons (raw, since the widget bypasses theme). */
const ICON_GREEN = "\x1b[38;2;126;186;103m";
const ICON_YELLOW = "\x1b[38;2;214;181;94m";
const ICON_RED = "\x1b[38;2;224;108;117m";
const ICON_DIM = "\x1b[38;2;128;128;128m";

/** Map a live status kind to a colored single-char icon for the widget. */
function widgetIcon(kind: StatusSnapshot["kind"]): string {
  switch (kind) {
    case "active":
    case "running":
      return `${ICON_YELLOW}⟳${RST}`;
    case "stalled":
      return `${ICON_RED}⟳${RST}`;
    case "waiting":
    case "starting":
    default:
      return `${ICON_DIM}○${RST}`;
  }
}

/**
 * Wait long enough for a freshly created pane to finish shell startup.
 *
 * Some environments do extra shell-init work before the prompt is ready
 * (for example direnv/devenv), so the delay is configurable for users who hit
 * dropped commands. Keep the historical default at 500ms.
 */
function getShellReadyDelayMs(): number {
  const raw = process.env.PI_SUBAGENT_SHELL_READY_DELAY_MS?.trim();
  const parsed = raw ? Number.parseInt(raw, 10) : Number.NaN;
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 500;
}

function muxUnavailableResult() {
  return {
    content: [
      {
        type: "text" as const,
        text: `Subagents require tmux. ${muxSetupHint()}`,
      },
    ],
    details: { error: "tmux not available" },
  };
}

/**
 * Build the internal artifact directory path for the current session.
 * Used by the subagents extension to stash task files, system prompts, and
 * launch scripts for sub-agents. Path convention:
 *   <sessionDir>/artifacts/<session-id>/
 */
function getArtifactDir(sessionDir: string, sessionId: string): string {
  return join(sessionDir, "artifacts", sessionId);
}

const statusConfig = loadStatusConfig();

// Delegation limits also carry the per-worker total timeout. Loaded once at
// module level: fresh spawns and resumes share the same wall-clock limit.
const delegationLimitsConfig = loadDelegationLimits();
const backgroundConfig = loadBackgroundConfig();
/** Total per-worker limit in minutes (waiting included); 0 disables it. */
const WORKER_TIMEOUT_MINUTES = delegationLimitsConfig.workerTimeoutMinutes;
const WORKER_TIMEOUT_MS = WORKER_TIMEOUT_MINUTES > 0 ? WORKER_TIMEOUT_MINUTES * 60_000 : 0;

// ── Managed psmux layout (opt-in) ──
// `layout.managed: false` (the default) leaves every pane path exactly as it
// was. When opted in, a pane is allocated in the validated managed layout or
// refused: there is no fallback to a legacy split. The root target is
// propagated to nested managers so children join the same window and owner.

const managedLayoutConfig = loadManagedLayoutConfig();

interface ManagedLayoutRuntime {
  /** While true, every pane path is either managed or refused. */
  active: boolean;
  context?: ManagedSurfaceContext;
  /** Initialization or conflict refusal; pane paths surface it instead of falling back. */
  refusal?: string;
}

const LEGACY_LAYOUT: ManagedLayoutRuntime = { active: false };
let managedLayoutRuntime: ManagedLayoutRuntime = LEGACY_LAYOUT;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Resolve this process's managed context once per session. The root keeps the
 * whole window while no visible worker exists; a nested manager inherits the
 * same target through the environment and never re-initializes the window.
 */
function resolveManagedLayoutRuntime(sessionId: string): ManagedLayoutRuntime {
  try {
    const inherited = managedTargetFromEnvironment();
    if (inherited) return { active: true, context: { target: inherited } };
    if (!managedLayoutConfig.managed) return LEGACY_LAYOUT;
    if (!isPsmuxAvailable()) {
      return {
        active: true,
        refusal:
          "the managed layout requires the native Windows psmux server and its tmux alias; no legacy pane was opened",
      };
    }
    const rootPaneId = process.env.TMUX_PANE;
    if (!rootPaneId) {
      return {
        active: true,
        refusal: "TMUX_PANE is not set, so the managed window is unknown; no legacy pane was opened",
      };
    }
    const target: ManagedLayoutTarget = {
      window: resolveManagedWindow(rootPaneId),
      owner: `pi-${sessionId.replace(/\s+/g, "-")}`,
      rootPaneId,
    };
    initializeManagedSurfaceLayout(target);
    return { active: true, context: { target } };
  } catch (error) {
    return { active: true, refusal: errorText(error) };
  }
}

/**
 * Refusal for a pane path in managed mode; undefined means the pane may be
 * allocated. Only visible agents get a pane, and only through the managed
 * allocator: scouts and researchers must use their RPC backend.
 */
function managedPaneRefusal(agent: string | undefined): string | undefined {
  if (!managedLayoutRuntime.active) return undefined;
  if (managedLayoutRuntime.refusal) {
    return `Managed layout is active but unusable: ${managedLayoutRuntime.refusal}`;
  }
  if (agent && VISIBLE_SUBAGENTS.has(agent)) return undefined;
  const who = agent ? `agent "${agent}"` : "an unnamed agent";
  return (
    `Managed layout is active: ${who} cannot have a pane (visible agents: ` +
    `${[...VISIBLE_SUBAGENTS].join(", ")}). Scouts and researchers must use their pane-free RPC ` +
    `backend (background.scout/researcher in config.json). No legacy pane was opened.`
  );
}

/**
 * Close through the backend and target that opened the pane; never falls back.
 * Managed failures are reported, while the legacy close stays best-effort and
 * silent exactly as before (opt-out is unchanged).
 */
function closeSubagentPane(surface: string, managed?: ManagedSurfaceContext): string | undefined {
  try {
    closeSubagentSurface(surface, managed);
    return undefined;
  } catch (error) {
    return managed ? errorText(error) : undefined;
  }
}

/** Close the run's own pane through its recorded backend. */
function closeRunningPane(running: RunningSubagent): string | undefined {
  return running.surface ? closeSubagentPane(running.surface, running.managedLayout) : undefined;
}

function formatWidgetRightLabel(snapshot: StatusSnapshot): string {
  if (snapshot.kind === "starting") return " starting… ";
  if (snapshot.kind === "running") return ` running ${snapshot.elapsedText} `;
  if (snapshot.kind === "active") {
    const label = snapshot.activityLabel ?? snapshot.activeScope;
    const duration = snapshot.activeDurationText ? ` ${snapshot.activeDurationText}` : "";
    return label ? ` active · ${label}${duration} ` : " active ";
  }
  if (snapshot.kind === "waiting") {
    const duration = snapshot.waitingDurationText ? ` ${snapshot.waitingDurationText}` : "";
    const detail = snapshot.statusLabel ? ` · ${snapshot.statusLabel}` : "";
    return ` waiting${duration}${detail} `;
  }

  const detail = snapshot.statusLabel ? ` · ${snapshot.statusLabel}` : "";
  const duration = snapshot.snapshotProblemText ? ` ${snapshot.snapshotProblemText}` : "";
  return ` stalled${detail}${duration} `;
}

function resolveResultPresentation(
  result: Pick<
    SubagentResult,
    "exitCode" | "elapsed" | "summary" | "sessionFile" | "sessionId" | "errorMessage" | "status" | "backend"
  >,
  name: string,
): string {
  // Name is the persistent handle: the same name steers a running subagent or
  // resumes a finished one, so follow-ups always reference it.
  const sessionRef = `\n\nFollow up with subagent_message({ name: "${name}", message: "…" })`;

  if (result.backend === "rpc" && (result.status === "timeout" || result.status === "cancelled")) {
    const outcome = result.status === "timeout"
      ? `timed out after ${formatElapsed(result.elapsed)} — the per-worker limit is ${WORKER_TIMEOUT_MINUTES}m`
      : `was cancelled after ${formatElapsed(result.elapsed)}`;
    return `Sub-agent "${name}" ${outcome}. Its RPC process was stopped; the session file is preserved and can be resumed in the same RPC backend with subagent_message.${sessionRef}`;
  }

  if (result.status === "timeout") {
    return (
      `Sub-agent "${name}" timed out after ${formatElapsed(result.elapsed)} — the per-worker ` +
      `limit is ${WORKER_TIMEOUT_MINUTES}m (limits.workerTimeoutMinutes in the extension ` +
      `config), waiting time included. Closing its pane was requested (a no-op if it is ` +
      `already gone); the session file is preserved, so you can resume it with a follow-up ` +
      `instruction. Any sub-agents it had spawned were NOT cancelled and cannot be cancelled ` +
      `from here — they are tracked only by that subagent's own session. A pane close ` +
      `terminates its process tree on a best-effort basis only (notably under Windows).${sessionRef}`
    );
  }

  if (result.status === "cancelled") {
    return (
      `Sub-agent "${name}" was cancelled after ${formatElapsed(result.elapsed)}. Closing its ` +
      `pane was requested (a no-op if it is already gone); the session file is preserved and ` +
      `can be resumed with subagent_message. Any sub-agents it had spawned keep running — ` +
      `they are not in your running map and cannot be cancelled from here.${sessionRef}`
    );
  }

  if (result.errorMessage) {
    // Auto-retry exhausted or other agent-loop error. The subagent did not
    // produce a usable result — surface the underlying provider/network
    // failure so the orchestrator can decide whether to retry, resume, or
    // change approach instead of silently treating the run as completed.
    return (
      `Sub-agent "${name}" failed after ${formatElapsed(result.elapsed)} ` +
      `(provider/agent error — auto-retry exhausted).\n\n` +
      `Error: ${result.errorMessage}\n\n` +
      `The subagent did not produce a result. You can retry by spawning a new ` +
      `subagent or resume the session with subagent_message.${sessionRef}`
    );
  }

  return result.exitCode !== 0
    ? `Sub-agent "${name}" failed (exit code ${result.exitCode}).\n\n${result.summary}${sessionRef}`
    : `Sub-agent "${name}" completed (${formatElapsed(result.elapsed)}).\n\n${result.summary}${sessionRef}`;
}

/** Append the managed cleanup refusal instead of hiding it as a success. */
function withCleanupNote(presentation: string, cleanupError?: string): string {
  return cleanupError
    ? `${presentation}\n\nManaged layout cleanup failed: ${cleanupError}`
    : presentation;
}

/**
 * Result from running a single subagent.
 */
interface SubagentResult {
  name: string;
  backend?: "rpc";
  task: string;
  summary: string;
  sessionFile?: string;
  /** Canonical session header id, used for follow-ups via subagent_message. */
  sessionId?: string;
  claudeSessionId?: string;
  exitCode: number;
  elapsed: number;
  error?: string;
  /** Provider/agent error message when auto-retry exhausted (overload, rate limit, etc.). */
  errorMessage?: string;
  /** Aggregate usage/model/tool stats parsed from the completed session file. */
  stats?: SessionStats;
  /** How the run ended, when it was not a plain completion. */
  status?: "timeout" | "cancelled";
  /** Managed close/reconcile conflict; never triggers a legacy close fallback. */
  cleanupError?: string;
}

/**
 * State for a launched (but not yet completed) subagent.
 */
interface RunningSubagent {
  id: string;
  name: string;
  task: string;
  agent?: string;
  surface?: string;
  /** Explicit root target reused by every managed cleanup path. */
  managedLayout?: ManagedSurfaceContext;
  /** Pane-free RPC process and the fresh prompt for this run. */
  rpc?: PiRpcChild;
  rpcPrompt?: string;
  startTime: number;
  sessionFile: string;
  launchScriptFile?: string;
  activityFile?: string;
  activity?: SubagentActivityState;
  activityRead?: {
    ok: boolean;
    reason?: "missing" | "invalid" | "wrong-id";
    error?: string;
  };
  abortController?: AbortController;
  /** Total-timeout/cancel race state for this run (see lifecycle.ts). */
  lifecycle?: RunLifecycle;
  cli?: string;
  sentinelFile?: string;
  statusState: SubagentStatusState;
  /**
   * When true, status transitions (stalled/recovered) do not wake the parent
   * session via a steer message. The widget still updates locally. Used for
   * long-running agents where the user drives the conversation in the
   * subagent's pane (e.g. planner).
   */
  interactive: boolean;
}

/** All currently running subagents, keyed by id. */
const runningSubagents = new Map<string, RunningSubagent>();

// Delegation ceilings (config.json `limits`; defaults 3 active at the root, 2
// active per authorized sub-agent, depth 2 beyond the root). One shared guard
// covers every path that opens a new pane — the `subagent` tool call, the
// /subagent command pre-check, and resuming a finished subagent. Steering a
// pane that is already active never goes through it. Slots are reserved
// synchronously (before any await or tmux split) so simultaneous spawns cannot
// oversubscribe, and released when the child registers in runningSubagents or
// its launch fails.
const delegationSlots = new DelegationSlots({
  limits: delegationLimitsConfig,
  getRunningCount: () => runningSubagents.size,
  getDepth: () => currentDelegationDepth(),
});

/** Names with a resume currently in flight (held from the resume guard until
 * the run transfers into runningSubagents, released in the resume finally). */
const resumeNameReservations = new NameReservations();

// When this extension is loaded inside a subagent that itself spawns children
// (e.g. a worker delegating to scout/researcher), `subagent-done.ts` runs in the
// same process and needs to know whether this session still has children in
// flight — so it can suppress auto-exit and keep the session open until they all
// report back. Expose a live count through a process-global symbol that both
// modules share. (subagent-done.ts reads it; if absent it assumes zero.)
const RUNNING_CHILDREN_COUNT_KEY = Symbol.for("pi-subagents/running-children-count");
(globalThis as any)[RUNNING_CHILDREN_COUNT_KEY] = () => runningSubagents.size;

// ── Widget management ──

/** Latest ExtensionContext from session_start, used for widget updates. */
let latestCtx: ExtensionContext | null = null;
/** Latest ExtensionAPI, used to deliver ask_question notifications from the watcher. */
let latestPi: ExtensionAPI | null = null;

/** Interval timer for widget re-renders. */
let widgetInterval: ReturnType<typeof setInterval> | null = null;

/** Interval timer for status transition checks. */
let statusInterval: ReturnType<typeof setInterval> | null = null;

function formatElapsedMMSS(startTime: number): string {
  const seconds = Math.floor((Date.now() - startTime) / 1000);
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

const ACCENT = "\x1b[38;2;77;163;255m";
const RST = "\x1b[0m";

/**
 * Build a bordered content line: │left          right│
 * Left content is truncated if needed, right is preserved, padded to fill width.
 */
function borderLine(left: string, right: string, width: number): string {
  if (width <= 0) return "";
  if (width === 1) return `${ACCENT}│${RST}`;

  // width = total visible chars for the whole line including │ and │
  const contentWidth = Math.max(0, width - 2); // space inside the two │ chars
  const rightVis = visibleWidth(right);

  // If the status chunk alone is too wide, prefer preserving it in compact form
  // rather than overflowing the terminal.
  if (rightVis >= contentWidth) {
    const truncRight = truncateToWidth(right, contentWidth);
    const rightPad = Math.max(0, contentWidth - visibleWidth(truncRight));
    return `${ACCENT}│${RST}${truncRight}${" ".repeat(rightPad)}${ACCENT}│${RST}`;
  }

  const maxLeft = Math.max(0, contentWidth - rightVis);
  const truncLeft = truncateToWidth(left, maxLeft);
  const leftVis = visibleWidth(truncLeft);
  const pad = Math.max(0, contentWidth - leftVis - rightVis);
  return `${ACCENT}│${RST}${truncLeft}${" ".repeat(pad)}${right}${ACCENT}│${RST}`;
}

/**
 * Build the bordered top line: ╭─ Title ──── info ─╮
 * All chars are accounted for within `width`.
 */
function borderTop(title: string, info: string, width: number): string {
  if (width <= 0) return "";
  if (width === 1) return `${ACCENT}╭${RST}`;

  // ╭─ Title ───...─── info ─╮
  // overhead: ╭─ (2) + space around title (2) + space around info (2) + ─╮ (2) = but we simplify
  const inner = Math.max(0, width - 2); // inside ╭ and ╮
  const titlePart = `─ ${title} `;
  const infoPart = ` ${info} ─`;
  const fillLen = Math.max(0, inner - titlePart.length - infoPart.length);
  const fill = "─".repeat(fillLen);
  const content = `${titlePart}${fill}${infoPart}`.slice(0, inner).padEnd(inner, "─");
  return `${ACCENT}╭${content}╮${RST}`;
}

/**
 * Build the bordered bottom line: ╰──────────────────╯
 */
function borderBottom(width: number): string {
  if (width <= 0) return "";
  if (width === 1) return `${ACCENT}╰${RST}`;

  const inner = Math.max(0, width - 2);
  return `${ACCENT}╰${"─".repeat(inner)}╯${RST}`;
}

function renderSubagentWidgetLines(agents: RunningSubagent[], width: number): string[] {
  const count = agents.length;
  const title = "Subagents";
  const info = `${count} running`;

  const lines: string[] = [borderTop(title, info, width)];

  for (const agent of agents) {
    const elapsed = formatElapsedMMSS(agent.startTime);
    const agentTag = agent.agent ? ` (${agent.agent})` : "";
    const snapshot = classifyStatus(agent.statusState, Date.now());
    const icon = widgetIcon(snapshot.kind);
    const left = ` ${icon} ${elapsed}  ${agent.name}${agentTag} `;
    const right = statusConfig.enabled
      ? formatWidgetRightLabel(snapshot)
      : agent.cli === "claude"
        ? " running… "
        : " starting… ";

    lines.push(borderLine(left, right, width));
  }

  lines.push(borderBottom(width));
  return lines;
}

function stopWidgetRefresh() {
  if (!widgetInterval) return;
  clearInterval(widgetInterval);
  widgetInterval = null;
  (globalThis as any)[WIDGET_INTERVAL_KEY] = null;
}

/**
 * Refresh the subagent widget from the latest session context. The captured
 * ctx is invalidated by `/reload` and session replacement, so a tick that
 * lands in that window must drop the context instead of crashing the session.
 */
function updateWidget() {
  const ctx = latestCtx;
  if (!ctx) return;
  try {
    if (!ctx.hasUI) return;

    if (runningSubagents.size === 0) {
      ctx.ui.setWidget("subagent-status", undefined);
      stopWidgetRefresh();
      return;
    }

    ctx.ui.setWidget(
      "subagent-status",
      (_tui: any, _theme: any) => {
        return {
          invalidate() {},
          render(width: number) {
            return renderSubagentWidgetLines(Array.from(runningSubagents.values()), width);
          },
        };
      },
      { placement: "aboveEditor" },
    );
  } catch {
    // Stale ctx after /reload: forget it and stop refreshing. The reload's own
    // session_start installs a fresh context.
    latestCtx = null;
    stopWidgetRefresh();
  }
}

/**
 * Build the positional prompt args for a Pi CLI subagent launch.
 *
 * In artifact-backed launches (lineage-only, standalone), Pi's buildInitialMessage()
 * concatenates @file content with messages[0] into one initial prompt. That breaks
 * /skill: expansion because the message no longer starts with "/skill:". Only
 * messages[1..] are sent as separate follow-up prompts where /skill: is recognized.
 *
 * When there are skill prompts AND artifact-backed delivery, we prepend an empty
 * first positional message so that /skill: args land in messages[1..] and arrive
 * as standalone prompts in the child session.
 */
const SUBAGENT_CONTROL_TOOLS = ["ask_question"] as const;

/**
 * Build the child --tools allowlist.
 *
 * Pi 0.70+ applies --tools to built-in, extension, and custom tools. If a
 * subagent definition restricts tools to e.g. "read,bash,write", the child
 * control tools from subagent-done.ts would otherwise be hidden, leaving a
 * manually resumed or user-touched subagent unable to call ask_question.
 */
function buildSubagentToolAllowlist(
  effectiveTools?: string,
  opts?: { grantSpawning?: boolean; includeControlTools?: boolean },
): string | null {
  const requested = (effectiveTools ?? "")
    .split(",")
    .map((tool) => tool.trim())
    .filter(Boolean);

  const grantSpawning = opts?.grantSpawning ?? false;

  // No explicit tool restriction and no spawning grant → don't pass --tools at
  // all (the child keeps its default toolset).
  if (requested.length === 0 && !grantSpawning) return null;

  const allow = new Set(requested);
  if (grantSpawning) {
    for (const tool of SPAWNING_TOOLS) allow.add(tool);
  }
  if (opts?.includeControlTools !== false) {
    for (const tool of SUBAGENT_CONTROL_TOOLS) allow.add(tool);
  }

  return [...allow].join(",");
}

/**
 * Apply a loadout snapshot's sandbox to a pi command's `parts` array: model,
 * identity (system prompt), and the default-deny tool/extension restriction
 * (`--no-extensions` + `--tools` + one `-e` per tool-backing extension + the
 * always-on extensions, see `always-on-extensions.ts`).
 *
 * This is the single source of truth for reconstructing a subagent's sandbox,
 * used both by the initial `launchSubagent` and by the `subagent_message`
 * resume path so the two can never drift. Env vars (PI_SUBAGENT_AGENT /
 * PI_SUBAGENT_ALLOWED / PI_CODING_AGENT_DIR) and cwd are the caller's
 * responsibility since they differ slightly between launch and resume.
 */
function buildSandboxArgs(
  loadout: SubagentLoadout,
  opts: { artifactDir: string; name: string },
): string[] {
  const args: string[] = [];
  if (loadout.model) {
    args.push("--model", loadout.thinking ? `${loadout.model}:${loadout.thinking}` : loadout.model);
  }

  if (loadout.identity) {
    const flag = loadout.systemPromptMode === "replace" ? "--system-prompt" : "--append-system-prompt";
    const spTimestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const spSafeName = opts.name
      .toLowerCase()
      .replace(/[^a-z0-9\s-]/g, "")
      .replace(/\s+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "");
    const spPath = join(opts.artifactDir, `context/${spSafeName || "subagent"}-sysprompt-${spTimestamp}.md`);
    mkdirSync(dirname(spPath), { recursive: true });
    writeFileSync(spPath, loadout.identity, "utf8");
    args.push(flag, spPath);
  }

  // Default-deny: only tool-backing extensions explicitly named by the loadout.
  if (loadout.toolAllowlist) {
    args.push("--no-extensions", "--tools", loadout.toolAllowlist);
    const extPaths = new Set<string>();
    for (const tool of loadout.toolAllowlist.split(",")) {
      const extPath = getToolExtensionPath(tool);
      if (extPath && existsSync(extPath)) extPaths.add(extPath);
    }
    // Always-on extensions (e.g. the RTK bash compactor) are re-enabled here
    // because `--no-extensions` would hide them from every child. The Set makes
    // a duplicate impossible; this branch is the only place `--no-extensions`
    // is emitted, so an unrestricted child (global discovery) never gets them
    // a second time.
    for (const extPath of resolveAlwaysOnExtensions([
      loadout.agentDir,
      getAgentConfigDir(),
    ])) {
      extPaths.add(extPath);
    }
    for (const extPath of extPaths) args.push("-e", extPath);
  }
  return args;
}

function applySandboxToParts(
  parts: string[],
  loadout: SubagentLoadout,
  opts: { artifactDir: string; name: string },
): void {
  for (const arg of buildSandboxArgs(loadout, opts)) parts.push(shellEscape(arg));
}

function buildPiPromptArgs(params: {
  effectiveSkills?: string;
  taskDelivery: "direct" | "artifact";
  taskArg: string;
}): string[] {
  const skillPrompts = (params.effectiveSkills ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((skill) => `/skill:${skill}`);

  const needsSeparator = params.taskDelivery === "artifact" && skillPrompts.length > 0;

  return [
    ...(needsSeparator ? [""] : []),
    ...skillPrompts,
    params.taskArg,
  ];
}

function activityLabel(activity: SubagentActivityState): string | undefined {
  if (activity.phase !== "active") return undefined;
  if (activity.activeScope === "tool") return activity.toolName ?? "tool";
  if (activity.activeScope === "provider") return "provider";
  if (activity.activeScope === "streaming") return "streaming";
  return activity.activeScope;
}

function observeRunningSubagent(running: RunningSubagent, observedAt = Date.now()) {
  if (running.cli === "claude" || running.rpc) return;

  const activityFile = running.activityFile;
  const read: ActivityReadResult = activityFile
    ? readSubagentActivityFile(activityFile, running.id)
    : { ok: false, reason: "missing" };

  running.activityRead = read.ok
    ? { ok: true }
    : { ok: false, reason: read.reason, error: read.error };

  if (read.ok) {
    running.activity = read.activity;
    running.statusState = observeStatus(running.statusState, {
      snapshot: "present",
      updatedAt: read.activity.updatedAt,
      sequence: read.activity.sequence,
      phase: read.activity.phase,
      active: read.activity.phase === "active",
      activeScope: read.activity.activeScope,
      activeSince: read.activity.activeSince,
      waitingSince: read.activity.waitingSince,
      latestEvent: read.activity.latestEvent,
      activityLabel: activityLabel(read.activity),
    }, observedAt);
    return;
  }

  running.statusState = observeStatus(running.statusState, {
    snapshot: read.reason,
    snapshotError: read.error,
  }, observedAt);
}

/**
 * Names claimed by spawns that are mid-launch but not yet registered in
 * `runningSubagents`. Parallel `subagent` tool calls run their synchronous
 * prefix (name defaulting) before any of them finishes `launchSubagent` and
 * registers, so without this they'd all see an empty map and pick the same
 * name. Reserved synchronously when a default name is chosen and released once
 * the subagent registers (or its launch fails).
 */
const reservedNames = new Set<string>();

/**
 * Return `base`, or `base-2`, `base-3`, … so the result is unique within this
 * spawner session. Considers (a) currently-running subagents, (b) names
 * reserved by parallel in-flight spawns, and (c) every name already recorded in
 * the spawner's persistent registry — so a defaulted name never collides with a
 * finished subagent either. This lets `subagent_message({ name })` address any
 * subagent of this session unambiguously, running or finished.
 *
 * `registryNames` is the set of names already taken in the registry (empty when
 * there is no session file / artifact dir yet).
 */
function uniqueRunningName(base: string, registryNames?: Set<string>): string {
  const taken = new Set(Array.from(runningSubagents.values()).map((r) => r.name));
  for (const reserved of reservedNames) taken.add(reserved);
  if (registryNames) for (const n of registryNames) taken.add(n);
  if (!taken.has(base)) return base;
  let n = 2;
  while (taken.has(`${base}-${n}`)) n++;
  return `${base}-${n}`;
}

function resolveRunningByName(name: string):
  | { running: RunningSubagent }
  | { error: string } {
  const requestedName = name.trim();
  if (!requestedName) {
    return { error: "Provide the exact display name of a running subagent." };
  }

  const matches = Array.from(runningSubagents.values()).filter((running) => running.name === requestedName);
  if (matches.length === 1) return { running: matches[0] };
  if (matches.length === 0) {
    const names = Array.from(runningSubagents.values()).map((r) => r.name);
    const hint = names.length
      ? ` Currently running: ${[...new Set(names)].join(", ")}.`
      : " No subagents are currently running.";
    return { error: `No running subagent named "${requestedName}".${hint}` };
  }

  const candidates = matches.map((running) => `${running.name} [${running.id}]`).join(", ");
  return { error: `Ambiguous subagent name "${requestedName}". Matches: ${candidates}` };
}

/**
 * Type a follow-up message into a running subagent's live pane. Newlines are
 * collapsed to spaces because each newline submits a turn in the child's TUI
 * editor; a multi-line message would otherwise fire as several partial turns.
 */
function steerSubagent(
  running: RunningSubagent,
  message: string,
  send: (surface: string, command: string) => void = sendCommand,
): { ok: true } | { error: string } {
  const flattened = message.replace(/\s*\n\s*/g, " ").trim();
  try {
    send(running.surface, flattened);
    return { ok: true };
  } catch (error: any) {
    return {
      error:
        `Failed to deliver message to subagent "${running.name}" via tmux: ` +
        `${error?.message ?? String(error)}`,
    };
  }
}

function handleSubagentSteer(
  params: { name?: string; message?: string },
  send: (surface: string, command: string) => void = sendCommand,
) {
  const message = params.message?.trim();
  if (!message) {
    const err = "`message` is required to steer a running subagent.";
    return { content: [{ type: "text" as const, text: err }], details: { error: err } };
  }

  const resolved = resolveRunningByName(params.name ?? "");
  if ("error" in resolved) {
    return {
      content: [{ type: "text" as const, text: resolved.error }],
      details: { error: resolved.error },
    };
  }

  const running = resolved.running;
  const now = Date.now();
  observeRunningSubagent(running, now);

  const steer = steerSubagent(running, message, send);
  if ("error" in steer) {
    return {
      content: [{ type: "text" as const, text: steer.error }],
      details: { error: steer.error, id: running.id, name: running.name },
    };
  }

  running.statusState = forceStatusAfterInterrupt(running.statusState, now);
  updateWidget();

  return {
    content: [{
      type: "text" as const,
      text:
        `Message delivered to running subagent "${running.name}". It picks this up at its next ` +
        `turn boundary. If it exits, its result still arrives as a steer message.`,
    }],
    details: { id: running.id, name: running.name, status: "steered" },
  };
}

async function handleRpcSubagentSteer(running: RunningSubagent, message: string) {
  const trimmed = message.trim();
  if (!trimmed) {
    const error = "`message` is required to steer a running subagent.";
    return { content: [{ type: "text" as const, text: error }], details: { error } };
  }
  try {
    await running.rpc!.steer(trimmed);
  } catch (error: any) {
    const text = `Failed to deliver message to RPC subagent "${running.name}": ${error?.message ?? String(error)}`;
    return { content: [{ type: "text" as const, text }], details: { error: text } };
  }
  running.statusState = forceStatusAfterInterrupt(running.statusState, Date.now());
  updateWidget();
  return {
    content: [{ type: "text" as const, text: `Message delivered to running RPC subagent "${running.name}". Its single result still arrives automatically.` }],
    details: { id: running.id, name: running.name, status: "steered" },
  };
}

function startStatusRefresh(pi: ExtensionAPI) {
  if (!statusConfig.enabled || statusInterval) return;

  statusInterval = setInterval(() => {
    if (runningSubagents.size === 0) {
      if (statusInterval) {
        clearInterval(statusInterval);
        statusInterval = null;
        (globalThis as any)[STATUS_INTERVAL_KEY] = null;
      }
      return;
    }

    const transitionLines: string[] = [];
    const now = Date.now();
    let shouldRefreshWidget = false;

    for (const running of runningSubagents.values()) {
      observeRunningSubagent(running, now);
      const { nextState, snapshot, transition } = advanceStatusState(running.statusState, now);
      if (nextState.currentKind !== running.statusState.currentKind) {
        shouldRefreshWidget = true;
      }
      running.statusState = nextState;

      // Interactive subagents (long-running, user-driven) intentionally don't
      // wake the parent session on stalled/recovered transitions — the user is
      // working in the subagent's pane, and a steer message here would burn an
      // orchestrator turn on a no-op "still waiting" ping. Widget still updates.
      if (transition && !running.interactive) {
        transitionLines.push(formatTransitionLine(running.name, snapshot, transition));
      }
    }

    if (shouldRefreshWidget) updateWidget();

    if (transitionLines.length > 0) {
      const capped = capStatusLines(transitionLines, statusConfig.lineLimit);
      pi.sendMessage(
        {
          customType: "subagent_status",
          content: formatStatusAggregate(transitionLines, statusConfig.lineLimit),
          display: true,
          details: { lines: capped.visibleLines, overflow: capped.overflow },
        },
        { triggerTurn: true, deliverAs: "steer" },
      );
    }
  }, 1000);

  (globalThis as any)[STATUS_INTERVAL_KEY] = statusInterval;
}

// Resuming a finished session is always autonomous: the relaunched agent runs
// its follow-up task to completion and the harness delivers the result as a
// steer message (fire-and-forget). An interactive resume would park the pane
// waiting for the user, contradicting that result-delivery model.
function resolveResumeLaunchBehavior(): { autoExit: boolean; interactive: boolean } {
  return { autoExit: true, interactive: false };
}

function shouldUseRpcBackend(
  agent: string | null | undefined,
  config = backgroundConfig,
): boolean {
  return roleShouldUseRpcBackend(agent, config);
}

function shouldResumeOverRpc(loadout: Pick<SubagentLoadout, "agent" | "backend">, config = backgroundConfig): boolean {
  return loadout.backend === "rpc" && (loadout.agent !== "tester" || config.tester);
}

type RpcChildFactory = (options: PiRpcChildOptions) => PiRpcChild;

function observeRpcRecord(
  running: RunningSubagent | undefined,
  state: SubagentStatusState,
  record: RpcRecord,
  sequence: number,
): SubagentStatusState {
  let phase: "active" | "waiting" | null = null;
  let activeScope: string | undefined;
  let activityLabel: string | undefined;
  if (record.type === "agent_start") [phase, activeScope] = ["active", "agent"];
  else if (record.type === "turn_start") [phase, activeScope] = ["active", "turn"];
  else if (record.type === "message_update") [phase, activeScope] = ["active", "streaming"];
  else if (record.type === "tool_execution_start" || record.type === "tool_execution_update") {
    phase = "active";
    activeScope = "tool";
    activityLabel = typeof record.toolName === "string" ? record.toolName : "tool";
  } else if (record.type === "tool_execution_end") [phase, activeScope] = ["active", "turn"];
  else if (record.type === "agent_settled" || record.type === "extension_ui_request") phase = "waiting";
  if (!phase) return state;

  const now = Date.now();
  const next = observeStatus(state, {
    snapshot: "present",
    updatedAt: now,
    sequence,
    phase,
    active: phase === "active",
    activeScope,
    activityLabel,
    latestEvent: record.type,
  }, now);
  if (running) running.statusState = next;
  return next;
}

/** Start one native-argv RPC process. The session path is shared by spawn and resume. */
function createRpcRunning(params: {
  id: string;
  name: string;
  task: string;
  startTime: number;
  sessionFile: string;
  loadout: SubagentLoadout;
  prompt: string;
  artifactDir: string;
  factory?: RpcChildFactory;
}): RunningSubagent {
  // Strict role contract, re-checked on every spawn AND resume from the
  // persisted loadout. Nothing is constructed before this passes.
  const role = assertRpcRoleContract(params.loadout);
  const args = [
    "--session", params.sessionFile,
    "--name", params.name,
    ...(role === "researcher" ? ["--no-context-files", "--no-skills", "--no-prompt-templates"] : []),
    ...(params.loadout.agentDir ? ["--agent-dir", params.loadout.agentDir] : []),
    ...buildSandboxArgs(params.loadout, { artifactDir: params.artifactDir, name: params.name }),
  ];
  let running: RunningSubagent | undefined;
  let child: PiRpcChild;
  let statusState = createStatusState({ source: "pi", startTimeMs: params.startTime });
  let sequence = 0;
  child = (params.factory ?? ((options) => new PiRpcChild(options)))({
    args,
    cwd: params.loadout.cwd ?? undefined,
    onEvent(record) {
      statusState = observeRpcRecord(running, statusState, record, ++sequence);
    },
    onUiRequest(request) {
      // RPC support roles have no ask_question tool. Cancel dialogs from any
      // explicitly allowlisted extension rather than parking the run forever.
      if (request.method === "confirm") child.respondUi(request.id, { confirmed: false });
      else if (["select", "input", "editor"].includes(request.method)) {
        child.respondUi(request.id, { cancelled: true });
      }
    },
  });
  running = {
    id: params.id,
    name: params.name,
    task: params.task,
    agent: params.loadout.agent ?? undefined,
    rpc: child,
    rpcPrompt: params.prompt,
    startTime: params.startTime,
    sessionFile: params.sessionFile,
    interactive: false,
    statusState,
  };
  runningSubagents.set(params.id, running);
  return running;
}

export const __test__ = {
  borderLine,
  getShellReadyDelayMs,
  renderSubagentWidgetLines,
  loadAgentDefaults,
  discoverAgentDefinitions,
  resolveEffectiveSessionMode,
  resolveLaunchBehavior,
  resolveEffectiveInteractive,
  buildSubagentToolAllowlist,
  applySandboxToParts,
  buildPiPromptArgs,
  formatWidgetRightLabel,
  observeRunningSubagent,
  getToolExtensionPath,
  resolveRunningByName,
  uniqueRunningName,
  reservedNames,
  steerSubagent,
  handleSubagentSteer,
  handleRpcSubagentSteer,
  resolveResultPresentation,
  resolveResumeLaunchBehavior,
  shouldUseRpcBackend,
  shouldResumeOverRpc,
  assertRpcRoleContract,
  buildSandboxArgs,
  createRpcRunning,
  launchSubagent,
  watchSubagent,
  watchAndReportSubagent,
  runningSubagents,
  formatElapsed,
  formatTokens,
  formatContextUsage,
  contextWindowFor,
  formatUsageSegments,
  widgetIcon,
  updateWidget,
  setLatestContext: (ctx: ExtensionContext | null) => { latestCtx = ctx; },
};

function startWidgetRefresh() {
  if (widgetInterval) return;
  updateWidget(); // immediate first render
  widgetInterval = setInterval(() => {
    updateWidget();
  }, 1000);
  (globalThis as any)[WIDGET_INTERVAL_KEY] = widgetInterval;
}

/**
 * Launch a subagent: creates the multiplexer pane, builds the command, and
 * sends it. Returns a RunningSubagent — does NOT poll.
 *
 * Call watchSubagent() on the returned object to observe completion.
 */
async function launchSubagent(
  params: typeof SubagentParams.static,
  ctx: { sessionManager: { getSessionFile(): string | null; getSessionId(): string; getSessionDir(): string }; cwd: string },
  options?: { surface?: string; rpcFactory?: RpcChildFactory },
): Promise<RunningSubagent> {
  const startTime = Date.now();
  const id = Math.random().toString(16).slice(2, 10);

  const agentDefs = params.agent ? loadAgentDefaults(params.agent) : null;
  const effectiveModel = params.model ?? agentDefs?.model;
  const effectiveTools = agentDefs?.tools;
  const effectiveSkills = agentDefs?.skills;
  const effectiveThinking = agentDefs?.thinking;
  const effectiveInteractive = resolveEffectiveInteractive(params, agentDefs);
  const useRpc = options?.rpcFactory !== undefined || shouldUseRpcBackend(params.agent);
  if (useRpc && agentDefs?.cli === "claude") {
    throw new Error("RPC support roles support only the Pi backend, not cli: claude; no pane was opened.");
  }
  if (useRpc && effectiveSkills) {
    throw new Error("RPC support roles do not yet expand agent skills; refusing rather than changing the prompt contract.");
  }
  if (managedLayoutRuntime.active) {
    if (agentDefs?.cli === "claude") {
      throw new Error("Managed layout supports Pi agents only; no pane was opened for cli: claude.");
    }
    if (options?.surface) {
      throw new Error("A pre-created surface cannot be combined with the managed layout; no pane was opened.");
    }
    // A managed pane is never a legacy split: either the visible allocator
    // opens it or the spawn is refused here, before anything is created.
    const managedRefusal = useRpc ? undefined : managedPaneRefusal(params.agent);
    if (managedRefusal) throw new Error(managedRefusal);
  }

  const sessionFile = ctx.sessionManager.getSessionFile();
  if (!sessionFile) throw new Error("No session file");
  const sessionId = ctx.sessionManager.getSessionId();
  const artifactDir = getArtifactDir(ctx.sessionManager.getSessionDir(), sessionId);

  const { effectiveCwd, localAgentDir, effectiveAgentDir } = resolveSubagentPaths(params, agentDefs);
  if (!useRpc && params.agent === "tester") assertTesterWorktree(effectiveCwd);
  const targetCwdForSession = effectiveCwd ?? ctx.cwd;
  const sessionDir = getDefaultSessionDirFor(targetCwdForSession, effectiveAgentDir);

  // Generate a deterministic session file path for this subagent.
  // This eliminates race conditions when multiple agents launch simultaneously —
  // each agent knows exactly which file is theirs.
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 23) + "Z";
  const uuid = [
    id,
    Math.random().toString(16).slice(2, 10),
    Math.random().toString(16).slice(2, 10),
    Math.random().toString(16).slice(2, 6),
  ].join("-");
  const subagentSessionFile = join(sessionDir, `${timestamp}_${uuid}.jsonl`);

  // All fallible preparation below happens BEFORE the pane is created, so a
  // failure during preparation leaves no orphan pane. The pane is created right
  // before the launch command is sent; from that point any error closes the
  // pane (per-path try/catch below), so a failed launch never leaves an
  // uncounted idle pane behind.
  const surfacePreCreated = !!options?.surface;

  const launchBehavior = resolveLaunchBehavior(params, agentDefs);

  if (useRpc && launchBehavior.inheritsConversationContext) {
    throw new Error("RPC support roles cannot fork the parent transcript; use a standalone session.");
  }
  if (launchBehavior.seededSessionMode) {
    seedSubagentSessionFile({
      mode: launchBehavior.seededSessionMode,
      parentSessionFile: sessionFile,
      childSessionFile: subagentSessionFile,
      childCwd: targetCwdForSession,
    });
  }

  const activityFile = getSubagentActivityFile(artifactDir, id);
  mkdirSync(dirname(activityFile), { recursive: true });
  const { inheritsConversationContext } = launchBehavior;

  // Build the task message
  // Only full-context fork mode inherits prior conversation state.
  // Blank-session modes need the wrapper instructions and artifact-backed handoff.
  const modeHint = agentDefs?.autoExit
    ? "Complete your task autonomously. When you are finished, simply stop — your session ends automatically."
    : "Complete your task. The user can interact with you at any time, and the session ends when the user exits the pane.";
  const summaryInstruction = agentDefs?.autoExit
    ? "Your FINAL assistant message should summarize what you accomplished."
    : "Your FINAL assistant message (before the user exits) should summarize what you accomplished.";
  // An agent with a non-empty subagent_agents list is granted the spawning
  // toolset and may only spawn the listed agents (enforced via PI_SUBAGENT_ALLOWED).
  const grantSpawning = !!(agentDefs?.subagentAgents && agentDefs.subagentAgents.length > 0);
  const identity = agentDefs?.body ?? null;
  const systemPromptMode = agentDefs?.systemPromptMode;
  const identityInSystemPrompt = systemPromptMode && identity;
  const roleBlock = identity && !identityInSystemPrompt ? `\n\n${identity}` : "";
  const fullTask = inheritsConversationContext
    ? params.task
    : `${roleBlock}\n\n${modeHint}\n\n${params.task}\n\n${summaryInstruction}`;
  // ── Claude Code CLI path ──
  if (agentDefs?.cli === "claude") {
    const sentinelFile = `/tmp/pi-claude-${id}-done`;
    const pluginDir = join(SUBAGENTS_DIR, "plugin");

    const cmdParts: string[] = [];
    cmdParts.push(`PI_CLAUDE_SENTINEL=${shellEscape(sentinelFile)}`);
    cmdParts.push("claude");
    cmdParts.push("--dangerously-skip-permissions");

    if (existsSync(pluginDir)) {
      cmdParts.push("--plugin-dir", shellEscape(pluginDir));
    }

    if (effectiveModel) {
      cmdParts.push("--model", shellEscape(effectiveModel));
    }

    const sp = agentDefs.body;
    if (sp) {
      cmdParts.push("--append-system-prompt", shellEscape(sp));
    }

    // Always pass the task as the prompt — even for resumed sessions,
    // the caller's task is the follow-up instruction.
    cmdParts.push(shellEscape(params.task));

    const cdPrefix = effectiveCwd ? `cd ${shellEscape(effectiveCwd)} && ` : "";
    const command = `${cdPrefix}${cmdParts.join(" ")}; echo '__SUBAGENT_DONE_'$?'__'`;

    const launchScriptName = `${(params.name || "subagent")
      .toLowerCase()
      .replace(/[^a-z0-9\s-]/g, "")
      .replace(/\s+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "") || "subagent"}-${id}.sh`;
    const launchScriptFile = join(artifactDir, "subagent-scripts", launchScriptName);

    const surface =
      options?.surface ?? createSubagentSurface(params.name, params.agent, managedLayoutRuntime.context);
    try {
      if (!surfacePreCreated) {
        await new Promise<void>((resolve) => setTimeout(resolve, getShellReadyDelayMs()));
      }
      sendLongCommand(surface, command, {
        scriptPath: launchScriptFile,
        scriptPreamble: [
          `# Claude Code subagent launch script for ${params.name}`,
          `# Generated: ${new Date().toISOString()}`,
          `# Surface: ${surface}`,
        ].join("\n"),
      });
    } catch (err) {
      // Launch failed after the pane existed — close it through the same
      // backend so no orphan, uncounted pane is left behind.
      const cleanupError = closeSubagentPane(surface, managedLayoutRuntime.context);
      throw cleanupError ? new Error(`${errorText(err)}; pane close failed: ${cleanupError}`) : err;
    }

    const running: RunningSubagent = {
      id,
      name: params.name,
      task: params.task,
      agent: params.agent,
      surface,
      startTime,
      sessionFile: subagentSessionFile,
      launchScriptFile,
      cli: "claude",
      sentinelFile,
      interactive: effectiveInteractive,
      statusState: createStatusState({
        source: "claude",
        startTimeMs: startTime,
      }),
    };

    runningSubagents.set(id, running);
    return running;
  }

  if (useRpc) {
    if (grantSpawning) {
      throw new Error("RPC support roles cannot spawn nested agents; no process was started.");
    }
    const toolAllowlist = buildSubagentToolAllowlist(effectiveTools, { includeControlTools: false });
    if (!toolAllowlist) {
      throw new Error("RPC support roles require an explicit tools allowlist; no process was started.");
    }
    const resolvedAgentDir =
      localAgentDir && existsSync(localAgentDir)
        ? localAgentDir
        : process.env.PI_CODING_AGENT_DIR ?? null;
    const loadout: SubagentLoadout = {
      agent: params.agent ?? null,
      toolAllowlist,
      model: effectiveModel ?? null,
      thinking: effectiveThinking ?? null,
      systemPromptMode: systemPromptMode ?? null,
      identity: identityInSystemPrompt ? identity : null,
      spawnable: null,
      autoExit: true,
      cwd: effectiveCwd ?? null,
      agentDir: resolvedAgentDir,
      backend: "rpc",
    };
    writeSubagentLoadout(subagentSessionFile, loadout);
    return createRpcRunning({
      id,
      name: params.name,
      task: params.task,
      startTime,
      sessionFile: subagentSessionFile,
      loadout,
      prompt: fullTask,
      artifactDir,
      factory: options?.rpcFactory,
    });
  }

  // ── Pi CLI path ──

  // Build pi command
  const parts: string[] = ["pi"];
  parts.push("--session", shellEscape(subagentSessionFile));

  const subagentDonePath = join(SUBAGENTS_DIR, "subagent-done.ts");
  parts.push("-e", shellEscape(subagentDonePath));

  // Resolve the config dir the child sees: a target-local .pi/agent/ wins,
  // else the propagated global dir. Captured once so the launch env and the
  // resume snapshot agree.
  const resolvedAgentDir =
    localAgentDir && existsSync(localAgentDir)
      ? localAgentDir
      : process.env.PI_CODING_AGENT_DIR ?? null;

  // Default-deny model: when an agent restricts its tools (or is granted the
  // spawning toolset), we disable global extension discovery and re-enable only
  // the extensions backing the whitelisted tools. Bare/fork spawns with no tool
  // restriction keep their full default toolset and all global extensions.
  const toolAllowlist = buildSubagentToolAllowlist(effectiveTools, {
    grantSpawning,
    includeControlTools: params.agent !== "tester",
  });

  // Snapshot the fully-resolved sandbox beside the session file so a later
  // `subagent_message({ name })` resume can replay the exact same
  // restriction instead of relaunching pi with all global extensions + tools.
  const loadout: SubagentLoadout = {
    agent: params.agent ?? null,
    toolAllowlist,
    model: effectiveModel ?? null,
    thinking: effectiveThinking ?? null,
    systemPromptMode: systemPromptMode ?? null,
    identity: identityInSystemPrompt ? identity : null,
    spawnable: agentDefs?.subagentAgents ?? null,
    autoExit: agentDefs?.autoExit ?? false,
    cwd: effectiveCwd ?? null,
    agentDir: resolvedAgentDir,
  };
  writeSubagentLoadout(subagentSessionFile, loadout);

  // Apply model, identity, and the default-deny tool/extension restriction via
  // the shared helper (same code path resume uses — they can't drift).
  applySandboxToParts(parts, loadout, { artifactDir, name: params.name });

  let launchScriptFile: string;

  // Create the pane. Everything from here on runs with the pane open, so any
  // error closes it — a failed launch never leaves an uncounted idle pane.
  const surface =
    options?.surface ?? createSubagentSurface(params.name, params.agent, managedLayoutRuntime.context);
  try {
    if (!surfacePreCreated) {
      await new Promise<void>((resolve) => setTimeout(resolve, getShellReadyDelayMs()));
    }

    // Build env prefix: subagent identity + config dir propagation + spawn allowlist
    const envParts: string[] = [];

    if (resolvedAgentDir) {
      envParts.push(`PI_CODING_AGENT_DIR=${shellEscape(resolvedAgentDir)}`);
    }

    if (grantSpawning && agentDefs?.subagentAgents) {
      envParts.push(`PI_SUBAGENT_ALLOWED=${shellEscape(agentDefs.subagentAgents.join(","))}`);
    }
    envParts.push(`PI_SUBAGENT_DEPTH=${Math.max(0, Number(process.env.PI_SUBAGENT_DEPTH) || 0) + 1}`);
    envParts.push(`PI_SUBAGENT_NAME=${shellEscape(params.name)}`);
    if (params.agent) {
      envParts.push(`PI_SUBAGENT_AGENT=${shellEscape(params.agent)}`);
    }
    if (agentDefs?.autoExit) {
      envParts.push(`PI_SUBAGENT_AUTO_EXIT=1`);
    }
    envParts.push(`PI_SUBAGENT_SESSION=${shellEscape(subagentSessionFile)}`);
    envParts.push(`PI_SUBAGENT_ID=${shellEscape(id)}`);
    envParts.push(`PI_SUBAGENT_ACTIVITY_FILE=${shellEscape(activityFile)}`);
    envParts.push(`PI_SUBAGENT_SURFACE=${shellEscape(surface)}`);
    if (managedLayoutRuntime.context) {
      for (const [key, value] of Object.entries(
        managedLayoutEnvironment(managedLayoutRuntime.context.target),
      )) {
        envParts.push(`${key}=${shellEscape(value)}`);
      }
    }
    const envPrefix = envParts.join(" ") + " ";

    // Pass task and skill prompts to the sub-agent.
    // Only full-context fork mode gets a direct task argument because it already
    // inherits the parent conversation. Blank-session modes use artifact-backed
    // handoff so the wrapper instructions arrive as the initial user message.
    let taskArg: string;
    if (launchBehavior.taskDelivery === "direct") {
      taskArg = fullTask;
    } else {
      const timestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
      const safeName = params.name
        .toLowerCase()
        .replace(/[^a-z0-9\s-]/g, "") // strip everything except alphanumeric, spaces, hyphens
        .replace(/\s+/g, "-") // spaces to hyphens
        .replace(/-+/g, "-") // collapse multiple hyphens
        .replace(/^-|-$/g, ""); // trim leading/trailing hyphens
      const artifactName = `context/${safeName || "subagent"}-${timestamp}.md`;
      const artifactPath = join(artifactDir, artifactName);
      mkdirSync(dirname(artifactPath), { recursive: true });
      writeFileSync(artifactPath, fullTask, "utf8");
      taskArg = `@${artifactPath}`;
    }

    for (const promptArg of buildPiPromptArgs({
      effectiveSkills,
      taskDelivery: launchBehavior.taskDelivery,
      taskArg,
    })) {
      parts.push(shellEscape(promptArg));
    }

    // Resolve cwd — param overrides agent default, supports absolute and relative paths.
    // This was already computed above so session placement, PI_CODING_AGENT_DIR, and cd agree.
    const cdPrefix = effectiveCwd ? `cd ${shellEscape(effectiveCwd)} && ` : "";

    const piCommand = cdPrefix + envPrefix + parts.join(" ");
    const command = `${piCommand}; echo '__SUBAGENT_DONE_'$?'__'`;
    const launchScriptName = `${(params.name || "subagent")
      .toLowerCase()
      .replace(/[^a-z0-9\s-]/g, "")
      .replace(/\s+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "") || "subagent"}-${id}.sh`;
    launchScriptFile = join(artifactDir, "subagent-scripts", launchScriptName);
    sendLongCommand(surface, command, {
      scriptPath: launchScriptFile,
      scriptPreamble: [
        `# Subagent launch script for ${params.name}`,
        `# Generated: ${new Date().toISOString()}`,
        `# Session: ${subagentSessionFile}`,
        `# Surface: ${surface}`,
      ].join("\n"),
    });
  } catch (err) {
    // Launch failed after the pane existed — close it through the backend that
    // opened it so no orphan, uncounted pane (an idle shell) is left behind.
    const cleanupError = closeSubagentPane(surface, managedLayoutRuntime.context);
    throw cleanupError ? new Error(`${errorText(err)}; pane close failed: ${cleanupError}`) : err;
  }

  const running: RunningSubagent = {
    id,
    name: params.name,
    task: params.task,
    agent: params.agent,
    surface,
    managedLayout: managedLayoutRuntime.context,
    startTime,
    sessionFile: subagentSessionFile,
    launchScriptFile,
    activityFile,
    interactive: effectiveInteractive,
    statusState: createStatusState({
      source: "pi",
      startTimeMs: startTime,
    }),
  };

  runningSubagents.set(id, running);
  return running;
}

/**
 * Watch a launched subagent until it exits. Polls for completion, extracts
 * the summary from the session file, cleans up the surface,
 * and removes the entry from runningSubagents.
 */
const CLAUDE_SESSIONS_DIR = join(
  process.env.HOME ?? "/tmp",
  ".pi", "agent", "sessions", "claude-code",
);

function copyClaudeSession(sentinelFile: string): string | null {
  try {
    const transcriptFile = sentinelFile + ".transcript";
    if (!existsSync(transcriptFile)) return null;
    const transcriptPath = readFileSync(transcriptFile, "utf-8").trim();
    if (!transcriptPath || !existsSync(transcriptPath)) return null;
    mkdirSync(CLAUDE_SESSIONS_DIR, { recursive: true });
    const filename = transcriptPath.split("/").pop() ?? `claude-${Date.now()}.jsonl`;
    const dest = join(CLAUDE_SESSIONS_DIR, filename);
    copyFileSync(transcriptPath, dest);
    return filename;
  } catch {
    return null;
  }
}

/**
 * Detect an `ask_question` signal from a still-running subagent and notify the
 * orchestrator without ending the subagent. Each subagent has its own
 * `${sessionFile}.ask` file and its own watcher, so parallel questions from
 * multiple subagents are delivered independently. The file is deleted after
 * delivery so it fires once per question (a subagent may ask again later).
 */
function deliverPendingQuestion(running: RunningSubagent): void {
  const askFile = `${running.sessionFile}.ask`;
  let payload: any = null;
  try {
    if (!existsSync(askFile)) return;
    payload = JSON.parse(readFileSync(askFile, "utf-8"));
  } catch {
    // Malformed/partway-written file — drop it and move on.
  }
  try {
    unlinkSync(askFile);
  } catch {}
  if (!payload?.question) return;

  const name = running.name; // unique per session (deduped at spawn) — targets the reply
  const sessionId = existsSync(running.sessionFile) ? getSessionId(running.sessionFile) : null;
  const elapsed = Math.floor((Date.now() - running.startTime) / 1000);
  const replyHint = `\n\nReply with subagent_message({ name: "${name}", message: "…" }) — the same name works whether it is still running or has since exited. It stays open until you reply.`;

  latestPi?.sendMessage(
    {
      customType: "subagent_question",
      content: `Sub-agent "${name}" asks (${formatElapsed(elapsed)}):\n\n${payload.question}${replyHint}`,
      display: true,
      details: {
        name,
        agent: running.agent,
        question: payload.question,
        ...(sessionId ? { sessionId } : {}),
      },
    },
    { triggerTurn: true, deliverAs: "steer" },
  );
}

/** Build the timeout/cancelled result for a run that ended non-organically. */
function terminalSubagentResult(
  running: RunningSubagent,
  endState: "timeout" | "cancelled",
  cleanupError?: string,
): SubagentResult {
  const elapsed = Math.floor((Date.now() - running.startTime) / 1000);
  const cleanup = cleanupError ? { cleanupError } : {};
  if (endState === "timeout") {
    return {
      name: running.name,
      task: running.task,
      summary: "Subagent timed out.",
      exitCode: 1,
      elapsed,
      error: "timeout",
      status: "timeout",
      sessionFile: running.sessionFile,
      backend: running.rpc ? "rpc" : undefined,
      ...cleanup,
    };
  }
  return {
    name: running.name,
    task: running.task,
    summary: "Subagent cancelled.",
    exitCode: 1,
    elapsed,
    error: "cancelled",
    status: "cancelled",
    sessionFile: running.sessionFile,
    backend: running.rpc ? "rpc" : undefined,
    ...cleanup,
  };
}

async function watchSubagent(
  running: RunningSubagent,
  watcher: AbortController,
  sessionSignal = getModuleAbortSignal(),
): Promise<SubagentResult> {
  const { name, task, surface, startTime, sessionFile } = running;

  // Total per-worker timeout (waiting included), armed from launch. The
  // lifecycle records "timeout" BEFORE the abort fires, so the catch path can
  // distinguish a timeout from a cancel or a shutdown abort. First terminal
  // writer wins: a poll success landing at the same moment as the timer can
  // never be overwritten, and an already-terminal run never re-arms.
  const lifecycle = new RunLifecycle({
    timeoutMs: WORKER_TIMEOUT_MS,
    onTimeout: () => watcher.abort(new Error("timeout")),
  });
  running.lifecycle = lifecycle;
  lifecycle.arm();
  const signal = AbortSignal.any([watcher.signal, sessionSignal]);
  const abortRpc = () => running.rpc?.abort();
  if (running.rpc) {
    if (signal.aborted) abortRpc();
    else signal.addEventListener("abort", abortRpc, { once: true });
  }

  try {
    let result: { exitCode: number; errorMessage?: string; summary?: string; aborted?: boolean };
    if (running.rpc) {
      const run = await running.rpc.run(running.rpcPrompt ?? task);
      let summary = run.text;
      if (!run.aborted) {
        try {
          const last = await running.rpc.send({ type: "get_last_assistant_text" }) as { text?: string | null };
          if (typeof last.text === "string" && last.text.trim()) summary = last.text;
        } catch {
          // The streamed final text remains a valid fallback during shutdown races.
        }
      }
      result = { exitCode: 0, summary, aborted: run.aborted };
    } else {
      result = await pollForExit(surface!, signal, {
        interval: 1000,
        sessionFile,
        sentinelFile: running.sentinelFile,
        // Managed panes are audited: a pane that vanished (manual close) ends
        // the poll instead of hanging, and its close is reconciled below.
        missingSurface: running.managedLayout ? "error" : undefined,
        onTick() {
          if (signal.aborted) return;
          observeRunningSubagent(running);
          deliverPendingQuestion(running);
        },
      });
    }
    if (result.aborted) lifecycle.cancel();

    const elapsed = Math.floor((Date.now() - startTime) / 1000);

    // First terminal writer wins: a timeout or cancel may have fired while the
    // poll's final I/O (sidecar read / screen capture) was in flight. A poll
    // result that lands after that must NOT be reported as a success — it is
    // discarded in favor of the recorded terminal state. (The close is
    // best-effort: the pane may already be gone.)
    const exitOutcome = resolveExitOutcome(lifecycle, signal);
    if (exitOutcome.outcome === "terminal") {
      const cleanupError = closeRunningPane(running);
      runningSubagents.delete(running.id);
      return terminalSubagentResult(running, exitOutcome.endState, cleanupError);
    }

    if (running.cli === "claude") {
      // Claude Code result extraction
      let summary = "";

      if (running.sentinelFile) {
        try {
          summary = readFileSync(running.sentinelFile, "utf-8").trim();
        } catch {}
      }

      if (!summary) {
        summary = readScreen(surface!, 200)
          .replace(/__SUBAGENT_DONE_\d+__/, "")
          .trimEnd();
      }

      if (!summary) {
        summary = result.exitCode !== 0
          ? `Claude Code exited with code ${result.exitCode}`
          : "Claude Code exited without output";
      }

      // Copy Claude session transcript
      let sessionId: string | null = null;
      if (running.sentinelFile) {
        sessionId = copyClaudeSession(running.sentinelFile);
        try { unlinkSync(running.sentinelFile); } catch {}
        try { unlinkSync(running.sentinelFile + ".transcript"); } catch {}
      }

      const cleanupError = closeRunningPane(running);
      runningSubagents.delete(running.id);

      return {
        name, task, summary, exitCode: result.exitCode, elapsed,
        ...(sessionId ? { claudeSessionId: sessionId } : {}),
        ...(cleanupError ? { cleanupError } : {}),
      };
    }

    // Pi subagent result extraction
    let summary: string;
    if (running.rpc) {
      summary = result.summary?.trim() || "Sub-agent exited without output";
    } else if (existsSync(sessionFile)) {
      const allEntries = getNewEntries(sessionFile, 0);
      summary =
        findLastAssistantMessage(allEntries) ??
        (result.errorMessage
          ? `Subagent error: ${result.errorMessage}`
          : result.exitCode !== 0
            ? `Sub-agent exited with code ${result.exitCode}`
            : "Sub-agent exited without output");
    } else {
      summary = result.errorMessage
        ? `Subagent error: ${result.errorMessage}`
        : result.exitCode !== 0
          ? `Sub-agent exited with code ${result.exitCode}`
          : "Sub-agent exited without output";
    }

    const stats = existsSync(sessionFile) ? summarizeSessionStats(sessionFile) : null;
    const subagentSessionId = existsSync(sessionFile) ? getSessionId(sessionFile) : null;

    const cleanupError = closeRunningPane(running);
    runningSubagents.delete(running.id);

    return {
      name,
      task,
      backend: running.rpc ? "rpc" : undefined,
      summary,
      sessionFile,
      ...(subagentSessionId ? { sessionId: subagentSessionId } : {}),
      exitCode: result.exitCode,
      elapsed,
      ...(result.errorMessage ? { errorMessage: result.errorMessage } : {}),
      ...(stats ? { stats } : {}),
      ...(cleanupError ? { cleanupError } : {}),
    };
  } catch (err: any) {
    const endState = lifecycle.endState;
    lifecycle.dispose();
    const cleanupError = closeRunningPane(running);
    runningSubagents.delete(running.id);

    if (endState === "timeout" || endState === "cancelled") {
      return terminalSubagentResult(running, endState, cleanupError);
    }

    // Module-level abort (session shutdown / reload) is a cancellation, not a
    // success and not a generic poll error.
    if (signal.aborted) {
      return terminalSubagentResult(running, "cancelled", cleanupError);
    }
    return {
      name,
      task,
      summary: `Subagent error: ${err?.message ?? String(err)}`,
      exitCode: 1,
      elapsed: Math.floor((Date.now() - startTime) / 1000),
      error: err?.message ?? String(err),
      ...(running.rpc ? { backend: "rpc" as const, errorMessage: err?.message ?? String(err) } : {}),
      ...(cleanupError ? { cleanupError } : {}),
    };
  } finally {
    if (running.rpc) {
      signal.removeEventListener("abort", abortRpc);
      await running.rpc.stop();
    }
  }
}

function watchAndReportSubagent(
  running: RunningSubagent,
  sessionSignal: AbortSignal,
  onResult: (result: SubagentResult) => void,
  onError: (error: any) => void,
): Promise<void> {
  const watcher = new AbortController();
  running.abortController = watcher;
  // Cleanup can outlive the session. Guard delivery using the original session
  // signal, not the per-run signal (cancel and timeout still report normally).
  return watchSubagent(running, watcher, sessionSignal)
    .then((result) => {
      if (!sessionSignal.aborted) onResult(result);
    })
    .catch((error) => {
      if (!sessionSignal.aborted) onError(error);
    })
    .catch((error) => console.error("Could not report subagent result:", error));
}

export default function subagentsExtension(pi: ExtensionAPI) {
  // Capture the UI context for widget updates
  pi.on("session_start", (_event, ctx) => {
    latestCtx = ctx;
    latestPi = pi;
    // Managed layout is resolved once per session: the root owns the full
    // window until a visible worker splits it, a nested manager inherits the
    // target. A refusal is reported here and repeated by every pane-opening
    // path — nothing falls back to a legacy split.
    managedLayoutRuntime = resolveManagedLayoutRuntime(ctx.sessionManager.getSessionId());
    if (managedLayoutRuntime.refusal) {
      ctx.ui.notify(
        `Managed subagent layout unavailable: ${managedLayoutRuntime.refusal}`,
        "error",
      );
    }
    // pi runs multiple sessions in one process. A prior session's shutdown
    // aborts the shared module poll-abort controller; install a fresh one so
    // subagents spawned in this session aren't watched against a dead signal.
    // See https://github.com/HazAT/pi-interactive-subagents/issues/5
    const prevAbort = (globalThis as any)[POLL_ABORT_KEY] as AbortController | undefined;
    if (!prevAbort || prevAbort.signal.aborted) {
      (globalThis as any)[POLL_ABORT_KEY] = new AbortController();
    }
  });

  // Clean up on session shutdown
  pi.on("session_shutdown", (_event, _ctx) => {
    // The captured ctx dies with this session (including /reload), so the timer
    // restarting from it would only throw.
    latestCtx = null;
    latestPi = null;
    stopWidgetRefresh();
    if (statusInterval) {
      clearInterval(statusInterval);
      statusInterval = null;
      (globalThis as any)[STATUS_INTERVAL_KEY] = null;
    }
    const moduleAbort = (globalThis as any)[POLL_ABORT_KEY] as AbortController | undefined;
    if (moduleAbort) moduleAbort.abort();
    for (const [_id, agent] of runningSubagents) {
      agent.abortController?.abort();
    }
    runningSubagents.clear();
    delegationSlots.reset();
    resumeNameReservations.reset();
  });

  // The spawning tools are always registered here. Whether a child process can
  // actually see/use them is governed by the parent's `--tools` allowlist and
  // by which extensions are loaded into the child (default-deny --no-extensions
  // + explicit -e). See launchSubagent().

  // ── subagent tool ──
  pi.registerTool({
      name: "subagent",
      label: "Subagent",
      description:
        "Spawn a sub-agent asynchronously in its configured pane or RPC backend. " +
        "This is a fire-and-forget async tool: the call returns immediately with only an acknowledgement. " +
        "When the sub-agent finishes, the harness AUTOMATICALLY delivers its result as a steer message that wakes you up and starts a new turn — you do not need to do anything to receive it. " +
        "DO NOT write polling loops, sleep/wait commands, tail/watch scripts, or repeatedly read session/log files to detect completion. DO NOT call subagents_list or any other tool to 'check' status. All of that is wasted work — the harness handles delivery for you. " +
        "DO NOT fabricate, assume, or summarize results after calling this tool. " +
        "After spawning, either end your turn immediately, or work on other independent tasks (including spawning more subagents in parallel). The harness will wake you with the result when it is ready.",
      promptSnippet:
        "Spawn a sub-agent asynchronously in its configured pane or RPC backend. " +
        "This is a fire-and-forget async tool: the call returns immediately with only an acknowledgement. " +
        "When the sub-agent finishes, the harness AUTOMATICALLY delivers its result as a steer message that wakes you up and starts a new turn — you do not need to do anything to receive it. " +
        "DO NOT write polling loops, sleep/wait commands, tail/watch scripts, or repeatedly read session/log files to detect completion. DO NOT call subagents_list or any other tool to 'check' status. All of that is wasted work — the harness handles delivery for you. " +
        "DO NOT fabricate, assume, or summarize results after calling this tool. " +
        "After spawning, either end your turn immediately, or work on other independent tasks (including spawning more subagents in parallel). The harness will wake you with the result when it is ready.",
      parameters: SubagentParams,

      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        // Prevent self-spawning (e.g. planner spawning another planner)
        const currentAgent = process.env.PI_SUBAGENT_AGENT;
        if (params.agent && currentAgent && params.agent === currentAgent) {
          return {
            content: [
              {
                type: "text",
                text: `You are the ${currentAgent} agent — do not start another ${currentAgent}. You were spawned to do this work yourself. Complete the task directly.`,
              },
            ],
            details: { error: "self-spawn blocked" },
          };
        }

        // Strict whitelist at every depth. The caller's permitted set is:
        //   • a restricted subagent (PI_SUBAGENT_ALLOWED) → only its pinned agents;
        //   • a top-level session → every discoverable agent, i.e. exactly what
        //     `subagents_list` shows.
        // Every spawn must name an agent in that set. The lone exception is a
        // top-level `fork: true` clone, which has no role and inherits the
        // caller's own already-trusted toolset. Without this guard a missing or
        // unknown `agent` silently launches an unrestricted, full-toolset child.
        const permittedAgents = SUBAGENT_ALLOWLIST
          ? [...SUBAGENT_ALLOWLIST]
          : discoverAgentDefinitions().map((a) => a.name);
        const permittedSet = new Set(permittedAgents);
        const permittedList = permittedAgents.join(", ") || "(none)";

        if (!params.agent) {
          return {
            content: [
              {
                type: "text",
                text:
                  `You must specify which agent to spawn via the "agent" field. ` +
                  `Available agents: ${permittedList}.`,
              },
            ],
            details: { error: "agent required" },
          };
        } else if (!permittedSet.has(params.agent)) {
          return {
            content: [
              {
                type: "text",
                text:
                  `You may not spawn the "${params.agent}" agent — it is not ` +
                  `${SUBAGENT_ALLOWLIST ? "in your allowlist" : "a known agent"}. ` +
                  `Available agents: ${permittedList}.`,
              },
            ],
            details: {
              error: SUBAGENT_ALLOWLIST ? "agent not in allowlist" : "unknown agent",
            },
          };
        }

        // RPC support roles need no multiplexer; every other backend keeps the guard.
        if (!shouldUseRpcBackend(params.agent) && !isMuxAvailable()) {
          return muxUnavailableResult();
        }

        // Managed layout: a pane is either allocated by the managed allocator
        // or refused. Support roles must stay pane-free through their RPC
        // backend; conflicts and unusable psmux never open a legacy pane.
        const managedRefusal = shouldUseRpcBackend(params.agent)
          ? undefined
          : managedPaneRefusal(params.agent);
        if (managedRefusal) {
          return {
            content: [{ type: "text" as const, text: managedRefusal }],
            details: { error: "managed layout refusal" },
          };
        }

        if (!ctx.sessionManager.getSessionFile()) {
          return {
            content: [
              {
                type: "text",
                text: "Error: no session file. Start pi with a persistent session to use subagents.",
              },
            ],
            details: { error: "no session file" },
          };
        }

        // This spawner session's artifact dir hosts its persistent name
        // registry (artifacts/<parentSessionId>/subagent-registry.json).
        const parentArtifactDir = getArtifactDir(
          ctx.sessionManager.getSessionDir(),
          ctx.sessionManager.getSessionId(),
        );

        // Delegation ceiling: reserve a slot synchronously — before any await
        // or tmux split — so simultaneous parallel spawns each either get a
        // distinct slot or a readable refusal. Refusal is returned directly;
        // nothing is queued.
        const slot = delegationSlots.tryReserve();
        if (!slot.ok) {
          return {
            content: [{ type: "text" as const, text: slot.refusal }],
            details: { error: "delegation limit reached" },
          };
        }

        // Default the cosmetic pane label to the agent name when omitted,
        // disambiguating against running subagents, in-flight reservations, and
        // every name already in the registry — so names stay unique across the
        // whole session, running or finished. The name is reserved inside the
        // try below so the single finally protects both reservations.
        const sessionSignal = getModuleAbortSignal();
        let reservedName: string | null = null;
        let running;
        try {
          if (!params.name?.trim()) {
            const registryNames = new Set(Object.keys(readNameRegistry(parentArtifactDir)));
            params.name = uniqueRunningName(params.agent, registryNames);
            reservedName = params.name;
            reservedNames.add(reservedName);
          }
          // Launch the subagent (creates pane, sends command).
          running = await launchSubagent(params, ctx);
        } finally {
          // One finally owns both in-flight reservations: the cosmetic name
          // once the child registers in runningSubagents (or the launch
          // fails), and the delegation slot in every case — release() is
          // idempotent and reset-safe, and on success the running map is the
          // single source of truth for the active count.
          if (reservedName) reservedNames.delete(reservedName);
          slot.release();
        }

        // Persist name → session so subagent_message({ name }) can resume this
        // subagent after it finishes (and after a pi restart). Done at launch,
        // not completion, so the handle exists even if the parent dies mid-run.
        registerName(parentArtifactDir, running.name, {
          sessionFile: running.sessionFile,
          sessionId: getSessionId(running.sessionFile),
        });

        // Launch may have finished while the parent was shutting down.
        if (!sessionSignal.aborted) {
          startWidgetRefresh();
          startStatusRefresh(pi);
        }

        // Fire-and-forget: start watching in background
        void watchAndReportSubagent(
          running,
          sessionSignal,
          (result) => {
            updateWidget(); // reflect removal from Map immediately

            const presentation = withCleanupNote(
              resolveResultPresentation(result, running.name),
              result.cleanupError,
            );

            pi.sendMessage(
              {
                customType: "subagent_result",
                content: presentation,
                display: true,
                details: {
                  name: running.name,
                  task: running.task,
                  agent: running.agent,
                  exitCode: result.exitCode,
                  elapsed: result.elapsed,
                  sessionFile: result.sessionFile,
                  ...(result.status ? { status: result.status } : {}),
                  ...(result.sessionId ? { sessionId: result.sessionId } : {}),
                  ...(result.errorMessage ? { errorMessage: result.errorMessage } : {}),
                  ...(result.claudeSessionId ? { claudeSessionId: result.claudeSessionId } : {}),
                  ...(result.stats ? { stats: result.stats } : {}),
                  ...(result.cleanupError ? { cleanupError: result.cleanupError } : {}),
                },
              },
              { triggerTurn: true, deliverAs: "steer" },
            );
          },
          (err) => {
            updateWidget();
            pi.sendMessage(
              {
                customType: "subagent_result",
                content: `Sub-agent "${running.name}" error: ${err?.message ?? String(err)}`,
                display: true,
                details: { name: running.name, task: running.task, error: err?.message },
              },
              { triggerTurn: true, deliverAs: "steer" },
            );
          },
        );

        // Return immediately
        return {
          content: [
            {
              type: "text",
              text:
                `Sub-agent "${params.name}" launched and is now running in the background. ` +
                `Do NOT generate or assume any results — you have no idea what the sub-agent will do or produce. ` +
                `The results will be delivered to you automatically as a steer message when the sub-agent finishes. ` +
                `Until then, move on to other work or tell the user you're waiting.`,
            },
          ],
          details: {
            id: running.id,
            name: params.name,
            task: params.task,
            agent: params.agent,
            sessionFile: running.sessionFile,
            launchScriptFile: running.launchScriptFile,
            status: "started",
          },
        };
      },

      renderCall(args, theme) {
        const partialArgs = args as Record<string, unknown>;
        const agentName =
          typeof partialArgs.agent === "string" && partialArgs.agent ? partialArgs.agent : "";
        const name =
          typeof partialArgs.name === "string" && partialArgs.name
            ? partialArgs.name
            : agentName || "(unnamed)";
        const task = typeof partialArgs.task === "string" ? partialArgs.task : "";
        // Only show the agent tag separately when a distinct cosmetic name was given.
        const agent =
          agentName && name !== agentName ? theme.fg("dim", ` (${agentName})`) : "";
        const cwdHint = typeof partialArgs.cwd === "string" && partialArgs.cwd
          ? theme.fg("dim", ` in ${partialArgs.cwd}`)
          : "";
        let text =
          "○ " +
          theme.fg("toolTitle", theme.bold(name)) +
          agent +
          cwdHint;

        // Show a one-line task preview. renderCall is called repeatedly as the
        // LLM generates tool arguments, so args.task grows token by token.
        // We keep it compact here — Ctrl+O on renderResult expands the full content.
        if (task) {
          const firstLine = task.split("\n").find((l: string) => l.trim()) ?? "";
          const preview = firstLine.length > 100 ? firstLine.slice(0, 100) + "…" : firstLine;
          if (preview) {
            text += "\n" + theme.fg("toolOutput", preview);
          }
          const totalLines = task.split("\n").length;
          if (totalLines > 1) {
            text += theme.fg("muted", ` (${totalLines} lines)`);
          }
        }

        return new Text(text, 0, 0);
      },

      renderResult(result, _opts, theme) {
        const details = result.details as any;
        const name = details?.name ?? "(unnamed)";

        // "Started" result — tool returned immediately
        if (details?.status === "started") {
          return new Text(
            theme.fg("accent", "⟳") +
              " " +
              theme.fg("toolTitle", theme.bold(name)) +
              theme.fg("dim", " — started"),
            0,
            0,
          );
        }

        // Fallback (shouldn't happen)
        const text = typeof result.content[0]?.text === "string" ? result.content[0].text : "";
        return new Text(theme.fg("dim", text), 0, 0);
      },
    });

  // ── subagents_list tool ──
  pi.registerTool({
      name: "subagents_list",
      label: "List Subagents",
      description:
        "List all available subagent definitions. " +
        "Scans project-local .pi/agents/ and global ~/.pi/agent/agents/. " +
        "Project-local agents override global ones with the same name.",
      promptSnippet:
        "List all available subagent definitions. " +
        "Scans project-local .pi/agents/ and global ~/.pi/agent/agents/. " +
        "Project-local agents override global ones with the same name.",
      parameters: Type.Object({}),

      async execute() {
        const list = discoverAgentDefinitions().filter((agent) => !agent.disableModelInvocation);

        if (list.length === 0) {
          return {
            content: [{ type: "text", text: "No subagent definitions found." }],
            details: { agents: [] },
          };
        }

        const lines = list.map((a) => {
          const badge = a.source === "project" ? " (project)" : "";
          const desc = a.description ? ` — ${a.description}` : "";
          const model = a.model ? ` [${a.model}]` : "";
          return `• ${a.name}${badge}${model}${desc}`;
        });

        return {
          content: [{ type: "text", text: lines.join("\n") }],
          details: { agents: list },
        };
      },

      renderResult(result, _opts, theme) {
        const details = result.details as any;
        const agents = details?.agents ?? [];
        if (agents.length === 0) {
          return new Text(theme.fg("dim", "No subagent definitions found."), 0, 0);
        }
        const lines = agents.map((a: any) => {
          const badge = a.source === "project" ? theme.fg("accent", " (project)") : "";
          const desc = a.description ? theme.fg("dim", ` — ${a.description}`) : "";
          const model = a.model ? theme.fg("dim", ` [${a.model}]`) : "";
          return `  ${theme.fg("toolTitle", theme.bold(a.name))}${badge}${model}${desc}`;
        });
        return new Text(lines.join("\n"), 0, 0);
      },
    });



  // ── subagent_message tool ──
  pi.registerTool({
      name: "subagent_message",
      label: "Message Subagent",
      description:
        "Send a message to a subagent by name. Names are unique within your session and persist after a subagent finishes, " +
        "so the SAME name works whether the subagent is running or finished: if it is still running, your message steers its live session; " +
        "if it has finished, your message resumes that session and continues it. " +
        "`name` and `message` are both required. " +
        "Steering a running subagent returns immediately with a local acknowledgement and does NOT, by itself, emit a new result. " +
        "Resuming is a fire-and-forget async call: when the resumed sub-agent finishes, the harness AUTOMATICALLY delivers its result as a steer message that wakes you up. " +
        "DO NOT poll, sleep, tail logs, or read session files to detect completion — the harness handles delivery. " +
        "DO NOT fabricate or assume results. After calling, either end your turn or work on other independent tasks.",
      promptSnippet:
        "Message a subagent by name: steers it if running, resumes it if finished (same name either way). " +
        "`name` and `message` are required. Steering returns immediately; resuming delivers its result later as a steer message. " +
        "Do not poll or fabricate results.",
      parameters: Type.Object({
        name: Type.String({
          description:
            "Exact display name of the subagent. Steers it if it is still running; resumes its session if it has finished.",
        }),
        message: Type.String({
          description:
            "The message to deliver: a follow-up instruction for a running subagent, or the next task for a resumed session.",
        }),
      }),

      renderCall(args, theme) {
        const target = args.name ?? "(unknown)";
        return new Text(
          "○ " + theme.fg("toolTitle", theme.bold(target)) + theme.fg("dim", " — message"),
          0,
          0,
        );
      },

      renderResult(result, _opts, theme) {
        const details = result.details as any;

        if (details?.status === "steered") {
          return new Text(
            theme.fg("success", "✓") +
              " " +
              theme.fg("toolTitle", theme.bold(details.name ?? "subagent")) +
              theme.fg("dim", " — message delivered"),
            0,
            0,
          );
        }

        if (details?.status === "started") {
          return new Text(
            theme.fg("accent", "⟳") +
              " " +
              theme.fg("toolTitle", theme.bold(details.name ?? "Resume")) +
              theme.fg("dim", " — resumed"),
            0,
            0,
          );
        }

        // Fallback / error
        const text = typeof result.content[0]?.text === "string" ? result.content[0].text : "";
        return new Text(theme.fg("dim", text), 0, 0);
      },

      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        const requestedName = params.name?.trim();
        if (!requestedName) {
          const err = "Provide the subagent's `name` to steer (if running) or resume (if finished).";
          return { content: [{ type: "text" as const, text: err }], details: { error: err } };
        }

        // ── Steer a running subagent ──
        // A name that matches a currently-running subagent always steers it.
        const runningMatch = Array.from(runningSubagents.values()).find((r) => r.name === requestedName);
        if (runningMatch) {
          return runningMatch.rpc
            ? handleRpcSubagentSteer(runningMatch, params.message)
            : handleSubagentSteer({ name: requestedName, message: params.message });
        }

        // ── Resume a finished session by name ──
        const message = params.message;
        const name = requestedName; // identity preservation: the resumed run reclaims its name
        const { autoExit, interactive } = resolveResumeLaunchBehavior();
        const startTime = Date.now();
        const id = Math.random().toString(16).slice(2, 10);

        // Resolve the name to its session file via this session's registry.
        const parentArtifactDir = getArtifactDir(
          ctx.sessionManager.getSessionDir(),
          ctx.sessionManager.getSessionId(),
        );
        const entry = resolveNameInRegistry(parentArtifactDir, requestedName);
        if (!entry) {
          const known = Object.keys(readNameRegistry(parentArtifactDir));
          const err =
            `No subagent named "${requestedName}" in this session. ` +
            (known.length > 0
              ? `Known subagents: ${known.join(", ")}.`
              : "No subagents have been spawned in this session yet.");
          return { content: [{ type: "text" as const, text: err }], details: { error: err } };
        }

        const sessionPath = entry.sessionFile;
        if (!sessionPath || !existsSync(sessionPath)) {
          const err =
            `Subagent "${requestedName}" is registered but its session file is gone ` +
            `(${sessionPath}). It cannot be resumed. Spawn a fresh subagent instead.`;
          return { content: [{ type: "text" as const, text: err }], details: { error: err } };
        }

        // Guard: never resume a session that is still running — two processes
        // mutating the same .jsonl corrupts it. Steer it by name instead.
        for (const r of runningSubagents.values()) {
          if (resolve(r.sessionFile) === resolve(sessionPath)) {
            return r.rpc
              ? handleRpcSubagentSteer(r, params.message)
              : handleSubagentSteer({ name: r.name, message: params.message });
          }
        }

        // Reconstruct the sandbox from the snapshot written at spawn time.
        // Without it we cannot safely resume: relaunching bare would load every
        // global extension + the full toolset. Refuse rather than escalate.
        const loadout = readSubagentLoadout(sessionPath);
        if (!loadout) {
          const err =
            `Cannot safely resume "${requestedName}": no sandbox snapshot found for this session ` +
            `(it predates sandboxed resume, or its .loadout.json sidecar was removed). ` +
            `Resuming would relaunch with all global extensions and the full toolset, so this is refused. ` +
            `Re-run the task as a fresh subagent instead.`;
          return { content: [{ type: "text" as const, text: err }], details: { error: err } };
        }

        const useRpc = shouldResumeOverRpc(loadout);
        if (!useRpc && !isMuxAvailable()) {
          return muxUnavailableResult();
        }

        // A tester can move from RPC to a pane without changing its sandbox.
        // In managed mode, every resumed pane still uses the managed allocator.
        if (!useRpc) {
          const managedRefusal = managedPaneRefusal(loadout.agent ?? undefined);
          if (managedRefusal) {
            return {
              content: [{ type: "text" as const, text: managedRefusal }],
              details: { error: "managed layout refusal" },
            };
          }
        }

        const resumedSessionId = entry.sessionId ?? getSessionId(sessionPath) ?? requestedName;

        // Record entry count before resuming so we can extract new messages.
        // Count lines cheaply (no per-line JSON.parse) so resuming a large
        // transcript doesn't block the UI.
        const entryCountBefore = countSessionEntryLines(sessionPath);

        // Resuming opens a NEW pane, so the same guards as a fresh spawn apply
        // — plus one specific to resume: two simultaneous resumes of the same
        // name would open two panes writing the same session file (corrupting
        // it). The name is reserved for the whole launch; the reservation is
        // held until the resumed run transfers into runningSubagents and
        // released in the finally below (or on failure). Everything from here
        // to the first await is synchronous, so concurrent calls cannot
        // interleave between the checks and the reservations. Steering a pane
        // that is already active never reaches this point. Refusals are
        // returned directly; nothing is queued.
        const nameSlot = resumeNameReservations.tryReserve(name);
        if (!nameSlot.ok) {
          return {
            content: [{ type: "text" as const, text: nameSlot.refusal }],
            details: { error: "resume already in flight" },
          };
        }

        // Delegation ceiling: the resumed child runs at this spawner's depth + 1,
        // exactly like a fresh spawn.
        const slot = delegationSlots.tryReserve();
        if (!slot.ok) {
          nameSlot.release();
          return {
            content: [{ type: "text" as const, text: slot.refusal }],
            details: { error: "delegation limit reached" },
          };
        }

        let surface: string | undefined;
        let running: RunningSubagent;
        let launchScriptFile: string | undefined;
        try {
          if (useRpc) {
            running = createRpcRunning({
              id,
              name,
              task: message,
              startTime,
              sessionFile: sessionPath,
              loadout,
              prompt: message,
              artifactDir: parentArtifactDir,
            });
          } else {
          if (loadout.backend === "rpc") assertRpcRoleContract(loadout);
          else if (loadout.agent === "tester") assertTesterWorktree(loadout.cwd);
          surface = createSubagentSurface(
            name,
            loadout.agent ?? undefined,
            managedLayoutRuntime.context,
          );
          await new Promise<void>((resolve) => setTimeout(resolve, getShellReadyDelayMs()));

          // Build pi resume command
          const parts = ["pi", "--session", shellEscape(sessionPath)];

          // Load subagent-done extension so the agent can self-terminate if needed
          const subagentDonePath = join(SUBAGENTS_DIR, "subagent-done.ts");
          parts.push("-e", shellEscape(subagentDonePath));

          const sessionId = ctx.sessionManager.getSessionId();
          const artifactDir = getArtifactDir(ctx.sessionManager.getSessionDir(), sessionId);
          const activityFile = getSubagentActivityFile(artifactDir, id);
          mkdirSync(dirname(activityFile), { recursive: true });

          // Replay the model, identity, and default-deny tool/extension sandbox.
          applySandboxToParts(parts, loadout, { artifactDir, name });

          let resumeMsgFile: string | undefined;
          if (params.message) {
            const msgTimestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
            resumeMsgFile = join(
              artifactDir,
              "subagent-resume",
              `${name
                .toLowerCase()
                .replace(/[^a-z0-9\s-]/g, "")
                .replace(/\s+/g, "-")
                .replace(/-+/g, "-")
                .replace(/^-|-$/g, "") || "resume"}-${msgTimestamp}.md`,
            );
            mkdirSync(dirname(resumeMsgFile), { recursive: true });
            writeFileSync(resumeMsgFile, message, "utf8");
            parts.push(shellEscape(`@${resumeMsgFile}`));
          }

          // Build env prefix — replay the snapshot's config dir + spawn whitelist
          // so the resumed process resolves the same agents/extensions and keeps
          // the same nested-spawn restriction it originally ran with.
          const resumeEnvParts: string[] = [];
          const resumeAgentDir = loadout.agentDir ?? process.env.PI_CODING_AGENT_DIR ?? null;
          if (resumeAgentDir) {
            resumeEnvParts.push(`PI_CODING_AGENT_DIR=${shellEscape(resumeAgentDir)}`);
          }
          if (loadout.spawnable && loadout.spawnable.length > 0) {
            resumeEnvParts.push(`PI_SUBAGENT_ALLOWED=${shellEscape(loadout.spawnable.join(","))}`);
          }
          if (loadout.agent) {
            resumeEnvParts.push(`PI_SUBAGENT_AGENT=${shellEscape(loadout.agent)}`);
          }
          resumeEnvParts.push(`PI_SUBAGENT_DEPTH=${Math.max(0, Number(process.env.PI_SUBAGENT_DEPTH) || 0) + 1}`);
          resumeEnvParts.push(`PI_SUBAGENT_NAME=${shellEscape(name)}`);
          resumeEnvParts.push(`PI_SUBAGENT_SESSION=${shellEscape(sessionPath)}`);
          resumeEnvParts.push(`PI_SUBAGENT_ID=${shellEscape(id)}`);
          resumeEnvParts.push(`PI_SUBAGENT_ACTIVITY_FILE=${shellEscape(activityFile)}`);
          if (autoExit) {
            resumeEnvParts.push(`PI_SUBAGENT_AUTO_EXIT=1`);
          }
          if (managedLayoutRuntime.context) {
            for (const [key, value] of Object.entries(
              managedLayoutEnvironment(managedLayoutRuntime.context.target),
            )) {
              resumeEnvParts.push(`${key}=${shellEscape(value)}`);
            }
          }
          const resumeEnvPrefix = resumeEnvParts.join(" ") + " ";

          // Resume in the subagent's original cwd so its tools (safe_bash, edits)
          // operate where they did before.
          const resumeCdPrefix = loadout.cwd ? `cd ${shellEscape(loadout.cwd)} && ` : "";

          const command = `${resumeCdPrefix}${resumeEnvPrefix}${parts.join(" ")}; echo '__SUBAGENT_DONE_'$?'__'`;
          launchScriptFile = join(
            artifactDir,
            "subagent-scripts",
            `${name
              .toLowerCase()
              .replace(/[^a-z0-9\s-]/g, "")
              .replace(/\s+/g, "-")
              .replace(/-+/g, "-")
              .replace(/^-|-$/g, "") || "resume"}-resume-${Date.now()}.sh`,
          );
          sendLongCommand(surface, command, {
            scriptPath: launchScriptFile,
            scriptPreamble: [
              `# Subagent resume script for ${name}`,
              `# Generated: ${new Date().toISOString()}`,
              `# Session: ${sessionPath}`,
              `# Surface: ${surface}`,
              ...(resumeMsgFile ? [`# Resume message file: ${resumeMsgFile}`] : []),
            ].join("\n"),
          });

          // Register as a running subagent for widget tracking. From this point
          // the run counts via runningSubagents.
          running = {
            id,
            name,
            task: message,
            surface,
            managedLayout: managedLayoutRuntime.context,
            startTime,
            sessionFile: sessionPath,
            launchScriptFile,
            activityFile,
            interactive,
            statusState: createStatusState({
              source: "pi",
              startTimeMs: startTime,
            }),
          };
          runningSubagents.set(id, running);
          }
        } catch (err) {
          // Launch failed after the pane existed — close that pane through the
          // same backend so no orphan, uncounted process is left behind. The
          // error propagates as the tool error; the finally below frees both
          // reservations.
          if (surface !== undefined) {
            const cleanupError = closeSubagentPane(surface, managedLayoutRuntime.context);
            if (cleanupError) {
              throw new Error(`${errorText(err)}; pane close failed: ${cleanupError}`);
            }
          }
          throw err;
        } finally {
          // One finally owns both in-flight reservations: the name once the
          // resumed run has transferred into runningSubagents (or the launch
          // failed), and the delegation slot in every case. Both releases are
          // idempotent and reset-safe.
          nameSlot.release();
          slot.release();
        }
        startWidgetRefresh();
        startStatusRefresh(pi);

        // Fire-and-forget watcher
        void watchAndReportSubagent(
          running,
          getModuleAbortSignal(),
          (result) => {
            updateWidget();

            const allEntries = running.rpc ? [] : getNewEntries(sessionPath, entryCountBefore);
            const summary = running.rpc
              ? result.summary
              : findLastAssistantMessage(allEntries) ??
                (result.status === "timeout"
                  ? "Subagent timed out."
                  : result.status === "cancelled"
                    ? "Subagent cancelled."
                    : result.errorMessage
                      ? `Subagent error: ${result.errorMessage}`
                      : result.exitCode !== 0
                        ? `Resumed session exited with code ${result.exitCode}`
                        : "Resumed session exited without new output");
            const presentation = withCleanupNote(
              resolveResultPresentation(
                { ...result, summary, sessionFile: sessionPath, sessionId: resumedSessionId },
                name,
              ),
              result.cleanupError,
            );

            pi.sendMessage(
              {
                customType: "subagent_result",
                content: presentation,
                display: true,
                details: {
                  name,
                  task: message,
                  exitCode: result.exitCode,
                  elapsed: result.elapsed,
                  sessionFile: sessionPath,
                  sessionId: resumedSessionId,
                  ...(result.status ? { status: result.status } : {}),
                  ...(result.errorMessage ? { errorMessage: result.errorMessage } : {}),
                  ...(result.cleanupError ? { cleanupError: result.cleanupError } : {}),
                },
              },
              { triggerTurn: true, deliverAs: "steer" },
            );
          },
          (err) => {
            updateWidget();
            pi.sendMessage(
              {
                customType: "subagent_result",
                content: `Resume error: ${err?.message ?? String(err)}`,
                display: true,
                details: { name, error: err?.message },
              },
              { triggerTurn: true, deliverAs: "steer" },
            );
          },
        );

        return {
          content: [{ type: "text", text: `Session "${name}" resumed.` }],
          details: {
            id,
            name,
            sessionId: resumedSessionId,
            sessionFile: sessionPath,
            launchScriptFile,
            status: "started",
          },
        };
      },
    });

  // ── subagent_cancel tool ──
  // Parent-scoped: it only ever touches entries in THIS session's running map
  // (surfaces this spawner created), never another spawner's panes. Idempotent:
  // cancelling a name that isn't running, or is already terminal, is a no-op.
  // Granted only to agents that can spawn (SPAWNING_TOOLS), so read-only
  // support agents (scout, researcher) never receive it.
  pi.registerTool({
      name: "subagent_cancel",
      label: "Cancel Subagent",
      description:
        "Cancel one of YOUR OWN running subagents by name. Idempotent: a name that is not " +
        "running (finished, resumed-away, or never spawned) is a no-op, not an error. Only the " +
        "named subagent's pane close is requested — unrelated panes are never touched. Any " +
        "sub-agents it had spawned keep running: they are not in your running map and cannot " +
        "be cancelled from here. Under Windows, closing a pane terminates its process tree on a " +
        "best-effort basis only. A cancellation confirmation arrives automatically as a steer " +
        "message; do not poll for it.",
      promptSnippet:
        "Cancel one of your own running subagents by name. Idempotent no-op when not running. " +
        "Only the named pane is asked to close; its own children keep running and cannot be " +
        "cancelled from here.",
      parameters: Type.Object({
        name: Type.String({
          description: "Exact display name of the running subagent to cancel.",
        }),
      }),

      renderCall(args, theme) {
        const target = args.name ?? "(unknown)";
        return new Text(
          "○ " + theme.fg("toolTitle", theme.bold(target)) + theme.fg("dim", " — cancel"),
          0,
          0,
        );
      },

      renderResult(result, _opts, theme) {
        const details = result.details as any;
        if (details?.status === "cancelled") {
          return new Text(
            theme.fg("success", "✓") +
              " " +
              theme.fg("toolTitle", theme.bold(details.name ?? "subagent")) +
              theme.fg("dim", " — cancellation requested"),
            0,
            0,
          );
        }
        const text = typeof result.content[0]?.text === "string" ? result.content[0]?.text : "";
        return new Text(theme.fg("dim", text), 0, 0);
      },

      async execute(_toolCallId, params) {
        const requestedName = params.name?.trim();
        if (!requestedName) {
          const err = "Provide the exact `name` of the running subagent to cancel.";
          return { content: [{ type: "text" as const, text: err }], details: { error: err } };
        }

        const resolved = resolveRunningByName(requestedName);
        if ("error" in resolved) {
          // Idempotent: nothing with that name is running here — nothing to
          // abort, no pane to close. The resolve error already lists the
          // running names for context.
          return {
            content: [{ type: "text" as const, text: `Nothing to cancel. ${resolved.error}` }],
            details: { status: "noop", requestedName },
          };
        }

        const outcome = cancelRunByName([resolved.running], requestedName);
        // outcome cannot be "not-running" here: the run was just resolved
        // by name from the live map. "already-terminal" covers a run whose
        // lifecycle already completed, timed out, or was cancelled — including
        // a duplicate cancel of the same name.
        if (outcome.status === "already-terminal") {
          return {
            content: [
              {
                type: "text" as const,
                text:
                  `Sub-agent "${requestedName}" already finished or is already being cancelled — ` +
                  `nothing to cancel. Its result arrives as a steer message.`,
              },
            ],
            details: { status: "noop", name: requestedName },
          };
        }

        // The lifecycle flipped to "cancelled" and the watcher stops exactly
        // this run. The session file is preserved for resume.
        return {
          content: [
            {
              type: "text" as const,
              text: resolved.running.rpc
                ? `Sub-agent "${requestedName}" cancelled. Its RPC process was asked to stop; a confirmation arrives automatically as a steer message. Its session file is preserved for resume.`
                : `Sub-agent "${requestedName}" cancelled. Closing its pane was requested (a no-op ` +
                  `if it is already gone) and a confirmation arrives automatically as a steer message — ` +
                  `do not poll for it. Its session file is preserved and can be resumed with ` +
                  `subagent_message. Any sub-agents it had spawned keep running — they are not in ` +
                  `your running map and cannot be cancelled from here. Under Windows, closing a pane ` +
                  `terminates its process tree on a best-effort basis only.`,
            },
          ],
          details: { status: "cancelled", name: requestedName, id: resolved.running.id },
        };
      },
    });

  // /subagent command — spawn a subagent by name
  pi.registerCommand("subagent", {
    description: "Spawn a subagent: /subagent <agent> <task>",
    handler: async (args, ctx) => {
      const trimmed = args.trim();
      if (!trimmed) {
        ctx.ui.notify("Usage: /subagent <agent> [task]", "warning");
        return;
      }

      const spaceIdx = trimmed.indexOf(" ");
      const agentName = spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx);
      const task = spaceIdx === -1 ? "" : trimmed.slice(spaceIdx + 1).trim();

      const defs = loadAgentDefaults(agentName);
      if (!defs) {
        ctx.ui.notify(
          `Agent "${agentName}" not found in ~/.pi/agent/agents/ or .pi/agents/`,
          "error",
        );
        return;
      }

      // Delegation ceiling pre-check (read-only): the `subagent` tool reserves
      // the real slot atomically when it actually opens the pane. This only
      // fails fast, readably, and without queuing the doomed tool call.
      const ceiling = delegationSlots.check();
      if (!ceiling.ok) {
        ctx.ui.notify(ceiling.refusal, "warning");
        return;
      }

      const taskText = task || `You are the ${agentName} agent. Wait for instructions.`;
      const displayName = agentName[0].toUpperCase() + agentName.slice(1);
      const toolCall = `Use subagent with agent: "${agentName}", name: "${displayName}", task: ${JSON.stringify(taskText)}`;
      pi.sendUserMessage(toolCall);
    },
  });

  // ── subagent_result message renderer ──
  pi.registerMessageRenderer("subagent_result", (message, options, theme) => {
    const details = message.details as any;
    if (!details) return undefined;

    return {
      render(width: number): string[] {
        const name = details.name ?? "subagent";
        const exitCode = details.exitCode ?? 0;
        const errorMessage = typeof details.errorMessage === "string" ? details.errorMessage : "";
        const timedOut = details.status === "timeout";
        const failed = exitCode !== 0 || !!errorMessage || timedOut;
        const elapsed = details.elapsed != null ? formatElapsed(details.elapsed) : "?";
        const bgFn = failed
          ? (text: string) => theme.bg("toolErrorBg", text)
          : (text: string) => theme.bg("toolSuccessBg", text);
        const stats = (details.stats ?? null) as SessionStats | null;
        const icon = timedOut
          ? theme.fg("warning", "⏱")
          : failed
            ? theme.fg("error", "✗")
            : theme.fg("success", "✓");
        const agentTag = details.agent ? theme.fg("dim", ` (${details.agent})`) : "";
        const modelTag = stats?.model ? theme.fg("dim", ` (${stats.model})`) : "";
        const titleSegment = `${icon} ${theme.fg("toolTitle", theme.bold(name))}${agentTag}${modelTag} ${theme.fg("dim", "—")} `;

        // Success: icon already conveys "completed", so show "N tools · duration"
        // like the in-process extension. Failure: surface the failure reason.
        let header: string;
        if (failed) {
          const reason = timedOut
            ? "timed out"
            : errorMessage
              ? "failed (provider/agent error)"
              : `failed (exit ${exitCode})`;
          header = `${titleSegment}${theme.fg("error", reason)} ${theme.fg("dim", `· ${elapsed}`)}`;
        } else {
          const toolPart = stats ? `${stats.toolCount} tools · ${elapsed}` : elapsed;
          header = `${titleSegment}${theme.fg("dim", toolPart)}`;
        }

        // Usage line: ↑in ↓out R… W… $cost · context-gauge (color-coded by %).
        let usageLine: string | null = null;
        if (stats) {
          const segs = formatUsageSegments(stats).map((s) => theme.fg("dim", s));
          if (stats.contextTokens > 0) {
            const window = contextWindowFor(stats.model);
            const ctxStr = formatContextUsage(stats.contextTokens, window);
            const pct = window ? (stats.contextTokens / window) * 100 : 0;
            const coloredCtx =
              pct > 90 ? theme.fg("error", ctxStr) : pct > 70 ? theme.fg("warning", ctxStr) : theme.fg("dim", ctxStr);
            segs.push(coloredCtx);
          }
          if (segs.length > 0) usageLine = segs.join(theme.fg("dim", " "));
        }

        const rawContent = typeof message.content === "string" ? message.content : "";

        // Clean summary (remove follow-up ref and leading label for display)
        const summary = rawContent
          .replace(/\n\nFollow up with subagent_message[\s\S]+$/, "")
          .replace(`Sub-agent "${name}" completed (${elapsed}).\n\n`, "")
          .replace(`Sub-agent "${name}" failed (exit code ${exitCode}).\n\n`, "")
          .replace(
            new RegExp(
              `^Sub-agent "${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}" failed after ${elapsed} \\(provider/agent error — auto-retry exhausted\\)\\.\\n\\n`,
            ),
            "",
          );

        // Build content for the box
        const contentLines = [header];
        if (usageLine) contentLines.push(usageLine);

        if (options.expanded) {
          // Full view: complete summary + session info
          if (summary) {
            for (const line of summary.split("\n")) {
              contentLines.push(line.slice(0, width - 6));
            }
          }
          if (details.name || details.sessionFile) {
            contentLines.push("");
            if (details.name) {
              contentLines.push(
                theme.fg(
                  "dim",
                  `Follow up:  subagent_message({ name: "${details.name}", message: "…" })`,
                ),
              );
            }
            if (details.sessionFile) {
              contentLines.push(theme.fg("muted", `Session file: ${details.sessionFile}`));
            }
          }
        } else {
          // Collapsed: preview + expand hint
          if (summary) {
            const previewLines = summary.split("\n").slice(0, 5);
            for (const line of previewLines) {
              contentLines.push(theme.fg("dim", line.slice(0, width - 6)));
            }
            const totalLines = summary.split("\n").length;
            if (totalLines > 5) {
              contentLines.push(theme.fg("muted", `… ${totalLines - 5} more lines`));
            }
          }
          contentLines.push(theme.fg("muted", keyHint("app.tools.expand", "to expand")));
        }

        // Render via Box for background + padding, with blank line above for separation
        const box = new Box(1, 1, bgFn);
        box.addChild(new Text(contentLines.join("\n"), 0, 0));
        return ["", ...box.render(width)];
      },
    };
  });

  // ── subagent_status message renderer ──
  pi.registerMessageRenderer("subagent_status", (message, options, theme) => {
    const details = message.details as any;
    const lines = Array.isArray(details?.lines) ? details.lines : [];
    const overflow = typeof details?.overflow === "number" ? details.overflow : 0;
    if (lines.length === 0 && overflow === 0) return undefined;

    return {
      render(width: number): string[] {
        const lineWidth = Math.max(0, width - 6);
        const contentLines = [
          `${theme.fg("accent", "•")} ${theme.fg("toolTitle", theme.bold("Subagent status"))}`,
          ...lines.map((line: string) => theme.fg("dim", truncateToWidth(line, lineWidth))),
        ];

        if (overflow > 0) {
          contentLines.push(theme.fg("muted", `+${overflow} more running.`));
        }
        if (!options.expanded) {
          contentLines.push(theme.fg("muted", keyHint("app.tools.expand", "to expand")));
        }

        const box = new Box(1, 1, (text: string) => theme.bg("customMessageBg", text));
        box.addChild(new Text(contentLines.join("\n"), 0, 0));
        return ["", ...box.render(width)];
      },
    };
  });

  // ── subagent_question message renderer ──
  pi.registerMessageRenderer("subagent_question", (message, options, theme) => {
    const details = message.details as any;
    if (!details) return undefined;

    return {
      render(width: number): string[] {
        const name = details.name ?? "subagent";
        const agentTag = details.agent ? theme.fg("dim", ` (${details.agent})`) : "";
        const bgFn = (text: string) => theme.bg("toolSuccessBg", text);

        const icon = theme.fg("accent", "?");
        const header = `${icon} ${theme.fg("toolTitle", theme.bold(name))}${agentTag} ${theme.fg("dim", "— asks a question")}`;

        const contentLines = [header];

        if (options.expanded) {
          contentLines.push("");
          contentLines.push(details.question ?? "");
          contentLines.push("");
          contentLines.push(
            theme.fg("dim", `Reply: subagent_message({ name: "${name}", message: "…" })`),
          );
        } else {
          const preview = (details.question ?? "").split("\n")[0].slice(0, width - 10);
          contentLines.push(theme.fg("dim", preview));
          contentLines.push(theme.fg("muted", keyHint("app.tools.expand", "to expand")));
        }

        const box = new Box(1, 1, bgFn);
        box.addChild(new Text(contentLines.join("\n"), 0, 0));
        return ["", ...box.render(width)];
      },
    };
  });

}
// test
