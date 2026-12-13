/**
 * Strict per-role contracts for the pane-free RPC backend.
 *
 * Only three support profiles may run without a pane: Scout, Researcher
 * (`researcher` and its regional fallback `researcher-regional`) and Tester.
 * Each role gets a closed tool allowlist that is re-checked BOTH when a run is
 * first spawned and when a finished session is reopened, using the persisted
 * loadout. A tampered or stale loadout therefore cannot widen access.
 *
 * The Tester additionally needs a linked Git worktree (a `git worktree add`
 * checkout, not the main checkout): the working tools include shell/edit, so
 * the process must at least start in the assigned worktree. This is a launch
 * precondition, NOT a sandbox — the tools are not confined by it.
 *
 * Pure module: no pi/TUI imports, so tests can exercise it directly.
 */

import { spawnSync } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import type { BackgroundConfig } from "./limits.ts";

export type RpcRole = "scout" | "researcher" | "tester";

/** Human label used in refusal messages. */
export const RPC_ROLE_LABEL: Record<RpcRole, string> = {
	scout: "Scout",
	researcher: "Researcher",
	tester: "Tester",
};

/**
 * Closed tool allowlists. Anything outside the role's set is refused before a
 * process starts — including `ask_question` and the spawning tools.
 */
export const RPC_ROLE_TOOLS: Record<RpcRole, readonly string[]> = {
	scout: ["read", "grep", "find", "ls"],
	researcher: ["web_search", "web_fetch"],
	tester: ["read", "grep", "find", "ls", "edit", "write", "bash"],
};

/**
 * Map an agent profile name to its RPC role. `researcher-regional` is the
 * documented fallback and follows the Researcher contract exactly.
 */
export function rpcRoleForAgent(agent: string | null | undefined): RpcRole | null {
	if (agent === "scout") return "scout";
	if (agent === "researcher" || agent === "researcher-regional") return "researcher";
	if (agent === "tester") return "tester";
	return null;
}

/**
 * Which `background` switch selects this agent. Researcher-regional has no
 * key of its own: it follows `background.researcher`.
 */
export function shouldUseRpcBackend(
	agent: string | null | undefined,
	config: BackgroundConfig,
): boolean {
	const role = rpcRoleForAgent(agent);
	if (!role) return false;
	return role === "researcher" ? config.researcher : config[role];
}

function parseToolList(raw: string | null | undefined): string[] {
	return (raw ?? "")
		.split(",")
		.map((tool) => tool.trim())
		.filter(Boolean);
}

function formatAllowed(role: RpcRole): string {
	return RPC_ROLE_TOOLS[role].join(", ");
}

// ── Linked-worktree verification (Tester) ────────────────────────────────────

export type WorktreeCheck =
	| { ok: true; gitDir: string; commonDir: string }
	| { ok: false; reason: string };

const GIT_TIMEOUT_MS = 5_000;

function runGit(cwd: string, args: string[]): { ok: true; value: string } | { ok: false; reason: string } {
	const result = spawnSync("git", args, {
		cwd,
		encoding: "utf8",
		timeout: GIT_TIMEOUT_MS,
		windowsHide: true,
		shell: false,
		stdio: ["ignore", "pipe", "pipe"],
	});
	if (result.error) {
		return { ok: false, reason: `git ${args.join(" ")} could not run: ${result.error.message}` };
	}
	if (result.status !== 0) {
		const detail = (result.stderr || result.stdout || "").trim().split("\n")[0];
		return {
			ok: false,
			reason: `git ${args.join(" ")} failed${detail ? `: ${detail}` : ""}`,
		};
	}
	const value = (result.stdout ?? "").trim();
	if (!value) return { ok: false, reason: `git ${args.join(" ")} returned no path` };
	return { ok: true, value };
}

function canonicalPath(cwd: string, value: string): string | null {
	try {
		return realpathSync.native(resolve(cwd, value));
	} catch {
		return null;
	}
}

/**
 * Verify that `cwd` is a linked Git worktree: `git rev-parse --git-dir` and
 * `--git-common-dir` must name different directories. The main checkout (and a
 * plain directory) is refused. This matches the Tester profile's own check.
 */
export function verifyLinkedGitWorktree(cwd: string | null | undefined): WorktreeCheck {
	if (!cwd) {
		return { ok: false, reason: "no cwd was assigned" };
	}
	try {
		if (!statSync(cwd).isDirectory()) {
			return { ok: false, reason: `${cwd} is not a directory` };
		}
	} catch {
		return { ok: false, reason: `${cwd} does not exist` };
	}

	const gitDir = runGit(cwd, ["rev-parse", "--git-dir"]);
	if (!gitDir.ok) return { ok: false, reason: gitDir.reason };
	const commonDir = runGit(cwd, ["rev-parse", "--git-common-dir"]);
	if (!commonDir.ok) return { ok: false, reason: commonDir.reason };

	const resolvedGitDir = canonicalPath(cwd, gitDir.value);
	const resolvedCommonDir = canonicalPath(cwd, commonDir.value);
	if (!resolvedGitDir) return { ok: false, reason: `cannot resolve git dir ${gitDir.value}` };
	if (!resolvedCommonDir) return { ok: false, reason: `cannot resolve git common dir ${commonDir.value}` };
	if (resolvedGitDir === resolvedCommonDir) {
		return {
			ok: false,
			reason: `git-dir and git-common-dir are the same (${resolvedGitDir}); the main checkout is not allowed`,
		};
	}
	return { ok: true, gitDir: resolvedGitDir, commonDir: resolvedCommonDir };
}

export function assertTesterWorktree(cwd: string | null | undefined): void {
	if (!cwd) {
		throw new Error("Tester requires an explicit cwd pointing at a linked Git worktree; no process was started.");
	}
	const worktree = verifyLinkedGitWorktree(cwd);
	if (!worktree.ok) {
		throw new Error(`Tester cwd is not a verified linked Git worktree (${worktree.reason}); no process was started.`);
	}
}

// ── Contract enforcement ─────────────────────────────────────────────────────

export interface RpcRoleContractParams {
	agent: string | null | undefined;
	toolAllowlist: string | null | undefined;
	model: string | null | undefined;
	cwd: string | null | undefined;
	/** Persisted spawn whitelist; RPC support roles never spawn children. */
	spawnable?: string[] | null;
}

/**
 * Throw a readable refusal unless the loadout satisfies the role's contract.
 * Called before a process is constructed, for fresh spawns and resumes alike.
 * Returns the resolved role (for diagnostics).
 */
export function assertRpcRoleContract(params: RpcRoleContractParams): RpcRole {
	const role = rpcRoleForAgent(params.agent);
	if (!role) {
		throw new Error(
			`RPC backend supports only scout, researcher, researcher-regional and tester; ` +
				`refusing "${params.agent ?? "(none)"}" rather than opening a pane.`,
		);
	}
	const label = RPC_ROLE_LABEL[role];

	if (params.spawnable && params.spawnable.length > 0) {
		throw new Error(
			`RPC ${label} cannot spawn nested agents; refusing rather than launching the spawning toolset.`,
		);
	}

	if (!params.model?.trim()) {
		throw new Error(`RPC ${label} requires an explicit OpenCode Go model; no process was started.`);
	}
	if (!params.model.startsWith("opencode-go/")) {
		throw new Error(
			`RPC ${label} requires an explicit OpenCode Go model (opencode-go/...); no process was started.`,
		);
	}

	const tools = parseToolList(params.toolAllowlist);
	if (tools.length === 0) {
		throw new Error(`RPC ${label} requires an explicit tools allowlist; no process was started.`);
	}
	const allowed = new Set(RPC_ROLE_TOOLS[role]);
	const forbidden = tools.filter((tool) => !allowed.has(tool));
	if (forbidden.length > 0) {
		if (role === "scout") {
			throw new Error(
				`RPC Scout requires a read-only tools allowlist: ${formatAllowed(role)}. ` +
					`Refusing: ${forbidden.join(", ")}. No process was started.`,
			);
		}
		if (role === "researcher") {
			throw new Error(
				`RPC Researcher is web-only; allowed tools: ${formatAllowed(role)}. ` +
					`Refusing disk/shell access: ${forbidden.join(", ")}. No process was started.`,
			);
		}
		throw new Error(
			`RPC Tester requires only working tools: ${formatAllowed(role)}. ` +
				`Refusing: ${forbidden.join(", ")}. No process was started.`,
		);
	}

	if (role === "tester") assertTesterWorktree(params.cwd);

	return role;
}
