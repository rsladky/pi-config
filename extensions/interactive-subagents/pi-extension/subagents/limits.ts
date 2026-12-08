import { readSubagentConfigFile } from "./status.ts";

/**
 * Delegation ceilings for the interactive-subagents extension.
 *
 * Three limits, all with fork defaults:
 *   - maxRootActive:      concurrently active subagents a root session may keep (3)
 *   - maxSubagentActive:  concurrently active children a sub-agent may keep (2)
 *   - maxDepth:           delegation levels beyond the root (2)
 *
 * The same config.json / config.json.example pair that configures `status`
 * also carries these under a `limits` object. A missing `limits` section means
 * the defaults; a present one is validated strictly (like `status`).
 */
export interface DelegationLimits {
	/** Concurrently active subagents allowed in a root (top-level) session. */
	maxRootActive: number;
	/** Concurrently active child subagents allowed per authorized sub-agent. */
	maxSubagentActive: number;
	/** Maximum delegation depth beyond the root. Root spawns are level 1. */
	maxDepth: number;
	/**
	 * Total wall-clock minutes a single subagent run may take before it is
	 * timed out — waiting (ask_question parking, idle) included. Applies to
	 * both fresh spawns and resumed sessions. `0` disables the timeout: a worker
	 * runs until it finishes or is cancelled.
	 */
	workerTimeoutMinutes: number;
}

export const DEFAULT_DELEGATION_LIMITS: DelegationLimits = {
	maxRootActive: 3,
	maxSubagentActive: 2,
	maxDepth: 2,
	workerTimeoutMinutes: 0,
};

export interface BackgroundConfig {
	/** Opt-in pane-free RPC backend per support role. */
	scout: boolean;
	/** Also selects `researcher-regional`; there is no separate key. */
	researcher: boolean;
	tester: boolean;
}

export const DEFAULT_BACKGROUND_CONFIG: BackgroundConfig = {
	scout: false,
	researcher: false,
	tester: false,
};

const BACKGROUND_KEYS = ["scout", "researcher", "tester"] as const;

/** Validate the optional background section independently of the other config sections. */
export function parseBackgroundConfig(rawConfig: unknown, source = "config.json"): BackgroundConfig {
	if (rawConfig == null || typeof rawConfig !== "object" || Array.isArray(rawConfig)) {
		invalidLimits(source, "root must be an object");
	}
	const background = (rawConfig as Record<string, unknown>).background;
	if (background === undefined) return { ...DEFAULT_BACKGROUND_CONFIG };
	if (background == null || typeof background !== "object" || Array.isArray(background)) {
		invalidLimits(source, "background must be an object");
	}
	const value = background as Record<string, unknown>;
	const unsupportedKeys = Object.keys(value).filter(
		(key) => !(BACKGROUND_KEYS as readonly string[]).includes(key),
	);
	if (unsupportedKeys.length > 0) {
		invalidLimits(source, `background has unsupported key(s): ${unsupportedKeys.join(", ")}`);
	}
	for (const key of BACKGROUND_KEYS) {
		if (value[key] !== undefined && typeof value[key] !== "boolean") {
			invalidLimits(source, `background.${key} must be a boolean`);
		}
	}
	return {
		scout: value.scout === true,
		researcher: value.researcher === true,
		tester: value.tester === true,
	};
}

export function loadBackgroundConfig(configPath?: string, examplePath?: string): BackgroundConfig {
	const { sourcePath, rawConfig } = readSubagentConfigFile(configPath, examplePath);
	let parsed: unknown;
	try {
		parsed = JSON.parse(rawConfig) as unknown;
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		throw new Error(`Invalid JSON in subagent config ${sourcePath}: ${detail}`);
	}
	return parseBackgroundConfig(parsed, sourcePath);
}

const LIMITS_KEYS = ["maxRootActive", "maxSubagentActive", "maxDepth", "workerTimeoutMinutes"] as const;

function invalidLimits(source: string, message: string): never {
	throw new Error(`Invalid subagent delegation limits in ${source}: ${message}`);
}

function requireLimit(value: unknown, source: string, fieldName: string, min = 1): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) {
		invalidLimits(source, `${fieldName} must be an integer >= ${min}`);
	}
	return value;
}

/**
 * Parse the `limits` section of the extension config.
 *
 * `rawConfig` is the parsed config.json root. When `limits` is absent the
 * defaults apply; when present it must be an object containing only the known
 * keys, each an integer >= 1. Invalid input throws (fail closed).
 */
export function parseDelegationLimits(rawConfig: unknown, source = "config.json"): DelegationLimits {
	if (rawConfig == null || typeof rawConfig !== "object" || Array.isArray(rawConfig)) {
		invalidLimits(source, "root must be an object");
	}
	const config = rawConfig as Record<string, unknown>;
	if (config.limits === undefined) {
		return { ...DEFAULT_DELEGATION_LIMITS };
	}
	if (config.limits == null || typeof config.limits !== "object" || Array.isArray(config.limits)) {
		invalidLimits(source, "limits must be an object");
	}
	const limits = config.limits as Record<string, unknown>;

	const unsupportedKeys = Object.keys(limits).filter((key) => !(LIMITS_KEYS as readonly string[]).includes(key));
	if (unsupportedKeys.length > 0) {
		invalidLimits(source, `limits has unsupported key(s): ${unsupportedKeys.join(", ")}`);
	}

	return {
		maxRootActive:
			limits.maxRootActive === undefined
				? DEFAULT_DELEGATION_LIMITS.maxRootActive
				: requireLimit(limits.maxRootActive, source, "limits.maxRootActive"),
		maxSubagentActive:
			limits.maxSubagentActive === undefined
				? DEFAULT_DELEGATION_LIMITS.maxSubagentActive
				: requireLimit(limits.maxSubagentActive, source, "limits.maxSubagentActive"),
		maxDepth:
			limits.maxDepth === undefined
				? DEFAULT_DELEGATION_LIMITS.maxDepth
				: requireLimit(limits.maxDepth, source, "limits.maxDepth"),
		workerTimeoutMinutes:
			limits.workerTimeoutMinutes === undefined
				? DEFAULT_DELEGATION_LIMITS.workerTimeoutMinutes
				: requireLimit(limits.workerTimeoutMinutes, source, "limits.workerTimeoutMinutes", 0),
	};
}

/**
 * Load delegation limits from the extension's config.json, falling back to
 * config.json.example (same resolution as the status config). Throws when
 * neither file exists or the JSON/limits section is invalid.
 */
export function loadDelegationLimits(
	configPath?: string,
	examplePath?: string,
): DelegationLimits {
	const { sourcePath, rawConfig } = readSubagentConfigFile(configPath, examplePath);

	let parsed: unknown;
	try {
		parsed = JSON.parse(rawConfig) as unknown;
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		throw new Error(`Invalid JSON in subagent config ${sourcePath}: ${detail}`);
	}

	return parseDelegationLimits(parsed, sourcePath);
}

/**
 * Delegation depth of THIS process: 0 at the root, incremented once per spawn
 * (children and resumed sessions both run at parent depth + 1 — see the
 * PI_SUBAGENT_DEPTH propagation in index.ts). Unset or malformed → 0.
 */
export function currentDelegationDepth(env: { PI_SUBAGENT_DEPTH?: string | undefined } = process.env): number {
	const raw = env.PI_SUBAGENT_DEPTH?.trim();
	if (!raw) return 0;
	const parsed = Number(raw);
	return Number.isInteger(parsed) && parsed > 0 ? parsed : 0;
}

/** Which active ceiling applies at a given depth: root vs. any sub-agent. */
export function activeLimitFor(depth: number, limits: DelegationLimits): number {
	return depth === 0 ? limits.maxRootActive : limits.maxSubagentActive;
}

export interface DelegationCheckParams {
	/** Depth of the spawning process (0 = root session). */
	depth: number;
	/** Subagents this process currently keeps active (running map size). */
	runningCount: number;
	/** Slots reserved by in-flight spawns, held before registration. */
	reservedCount: number;
	limits: DelegationLimits;
}

export type DelegationCheck = { ok: true } | { ok: false; refusal: string };

function formatActiveRefusal(params: DelegationCheckParams, active: number, limit: number): string {
	const scope =
		params.depth === 0
			? "this root session"
			: "this sub-agent";
	const limitKey = params.depth === 0 ? "limits.maxRootActive" : "limits.maxSubagentActive";
	return (
		`Delegation ceiling reached: ${scope} allows at most ${limit} concurrently active ` +
		`subagent(s) (${limitKey} in the extension config), and ${active} are already active. ` +
		`Wait for a running subagent to finish before spawning or resuming another. ` +
		`Nothing was queued.`
	);
}

function formatDepthRefusal(params: DelegationCheckParams, childDepth: number): string {
	return (
		`Delegation depth ceiling reached: subagents may nest at most ` +
		`${params.limits.maxDepth} level(s) beyond the root (limits.maxDepth in the ` +
		`extension config); this spawn would create level ${childDepth}. ` +
		`Handle the task yourself instead. Nothing was queued.`
	);
}

/**
 * The common guard applied to every path that opens a new pane (subagent tool
 * call, /subagent command pre-check, resume of a finished subagent). Pure: it
 * only decides, never queues or mutates. Depth is checked before the active
 * count so an over-deep spawn is refused even when slots are free.
 */
export function checkDelegationLimit(params: DelegationCheckParams): DelegationCheck {
	const childDepth = params.depth + 1;
	if (childDepth > params.limits.maxDepth) {
		return { ok: false, refusal: formatDepthRefusal(params, childDepth) };
	}

	const active = params.runningCount + params.reservedCount;
	const limit = activeLimitFor(params.depth, params.limits);
	if (active >= limit) {
		return { ok: false, refusal: formatActiveRefusal(params, active, limit) };
	}
	return { ok: true };
}

/**
 * Atomic slot reservation around pane creation.
 *
 * `tryReserve()` is synchronous: callers must invoke it before any await or
 * tmux split, so simultaneous spawns each either get a distinct slot or a
 * readable refusal — they can never both see the same free count. Each
 * reservation owns a unique token; `release()` deletes exactly that token
 * (Set.delete is idempotent), so a late release — including one arriving
 * after `reset()` cleared the set — can neither drive the count negative nor
 * steal capacity from a newer batch of spawns. `reset()` drops every
 * in-flight reservation (session shutdown).
 */
export class DelegationSlots {
	private readonly reserved = new Set<symbol>();
	private readonly params: {
		limits: DelegationLimits;
		getRunningCount: () => number;
		getDepth: () => number;
	};

	constructor(params: {
		limits: DelegationLimits;
		getRunningCount: () => number;
		getDepth: () => number;
	}) {
		this.params = params;
	}

	getReservedCount(): number {
		return this.reserved.size;
	}

	/** Read-only check (no reservation) — used by the /subagent pre-check. */
	check(): DelegationCheck {
		return checkDelegationLimit({
			depth: this.params.getDepth(),
			runningCount: this.params.getRunningCount(),
			reservedCount: this.reserved.size,
			limits: this.params.limits,
		});
	}

	tryReserve(): { ok: true; release: () => void } | { ok: false; refusal: string } {
		const check = this.check();
		if (!check.ok) return check;

		const token = Symbol("delegation-slot");
		this.reserved.add(token);
		return {
			ok: true,
			release: () => {
				this.reserved.delete(token);
			},
		};
	}

	/** Drop every in-flight reservation (e.g. on session shutdown). */
	reset(): void {
		this.reserved.clear();
	}
}

/**
 * Reservation of a subagent name for a resume that is currently in flight.
 *
 * Two simultaneous resumes of the same name would open two panes writing the
 * same session .jsonl and corrupt it — the running map only sees the resumed
 * run after the shell-ready delay, so the name must be reserved synchronously
 * at the start of the resume and held until the run transfers into
 * `runningSubagents` (release happens in the resume path's finally, which also
 * covers launch failure). All reservations and releases are token-based Set
 * operations: idempotent and safe across `reset()`.
 */
export class NameReservations {
	private readonly names = new Set<string>();

	has(name: string): boolean {
		return this.names.has(name);
	}

	tryReserve(name: string): { ok: true; release: () => void } | { ok: false; refusal: string } {
		if (this.names.has(name)) {
			return {
				ok: false,
				refusal:
					`Subagent "${name}" is already being resumed — a second concurrent resume would open ` +
					`a second pane writing the same session file. Wait for the resumed session to start ` +
					`(you can then steer it by name), or retry after a failed launch reports back.`,
			};
		}
		this.names.add(name);
		return {
			ok: true,
			release: () => {
				this.names.delete(name);
			},
		};
	}

	/** Drop every in-flight name reservation (e.g. on session shutdown). */
	reset(): void {
		this.names.clear();
	}
}
