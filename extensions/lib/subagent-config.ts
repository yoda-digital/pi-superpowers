/**
 * Subagent settings and model selection.
 *
 * No runtime imports from Pi, so the tests exercise this exact code.
 *
 * Superpowers skills choose a model per dispatch by capability: a cheap/fast
 * model for mechanical work, a standard one for most tasks and reviews, the
 * most capable one for architecture and final reviews. Pi has no such tiers,
 * so this package maps three aliases to concrete models you already run:
 *
 *     ~/.pi/agent/superpowers/subagents.json
 *     {
 *       "tiers": { "cheap": "ollama/qwen3:8b", "mid": "ollama/qwen3:32b", "top": "ollama/qwen3:32b" },
 *       "concurrency": 2,
 *       "timeoutMinutes": 60,
 *       "promptMode": { "default": "full", "byModel": { "ollama/qwen3:8b": "lean" } }
 *     }
 *
 * An unset tier falls back to the parent session's model, so a single-model
 * setup works without any configuration.
 */

import { readFileSync } from "node:fs";

export const TIERS = ["cheap", "mid", "top"] as const;
export type Tier = (typeof TIERS)[number];

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

/** "full": the agent's markdown body is appended to the child's system prompt; "lean": a one-line role prefix only. */
export type PromptMode = "full" | "lean";

export function isPromptMode(value: unknown): value is PromptMode {
	return value === "full" || value === "lean";
}

export interface PromptModeSettings {
	default: PromptMode;
	/** Keyed by the resolved "provider/id", matched exactly. */
	byModel: Record<string, PromptMode>;
}

export interface SubagentSettings {
	tiers: Partial<Record<Tier, string>>;
	/** Children running at once in parallel mode. */
	concurrency: number;
	/** Tasks accepted by one parallel call. */
	maxParallelTasks: number;
	/** Wall-clock limit per child; 0 disables it. */
	timeoutMinutes: number;
	/** Child sessions (kept for `resume`) older than this are deleted at session start. 0 keeps them. */
	sessionRetentionDays: number;
	/** Prompt mode per child model. */
	promptMode: PromptModeSettings;
}

export const DEFAULT_SETTINGS: SubagentSettings = {
	tiers: {},
	concurrency: 4,
	maxParallelTasks: 8,
	timeoutMinutes: 60,
	sessionRetentionDays: 14,
	promptMode: { default: "full", byModel: {} },
};

function defaultSettings(): SubagentSettings {
	return { ...DEFAULT_SETTINGS, tiers: {}, promptMode: { default: "full", byModel: {} } };
}

const PROMPT_MODE_VALUES = 'must be "full" or "lean"';

function normalizePromptMode(raw: unknown, problems: string[]): PromptModeSettings {
	const result: PromptModeSettings = { default: "full", byModel: {} };
	if (raw === undefined) return result;
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		problems.push('promptMode must be an object like { "default": "full", "byModel": { "provider/id": "lean" } }, default "full" used');
		return result;
	}
	const obj = raw as Record<string, unknown>;
	if (obj.default !== undefined) {
		if (isPromptMode(obj.default)) result.default = obj.default;
		else problems.push(`promptMode.default ${PROMPT_MODE_VALUES}, default "full" used`);
	}
	if (obj.byModel !== undefined) {
		if (!obj.byModel || typeof obj.byModel !== "object" || Array.isArray(obj.byModel)) {
			problems.push('promptMode.byModel must be an object mapping "provider/id" to "full" or "lean", ignored');
		} else {
			for (const [model, mode] of Object.entries(obj.byModel as Record<string, unknown>)) {
				if (isPromptMode(mode)) result.byModel[model] = mode;
				else problems.push(`promptMode.byModel[${JSON.stringify(model)}] ${PROMPT_MODE_VALUES}, entry ignored`);
			}
		}
	}
	return result;
}

/** setTimeout holds at most 2^31-1 ms; Node turns a longer delay into 1 ms, which would kill every child at once. */
export const MAX_TIMEOUT_MS = 2 ** 31 - 1;
export const MAX_TIMEOUT_MINUTES = Math.floor(MAX_TIMEOUT_MS / 60_000);

/**
 * A whole number setting. Absent: the fallback, silently. Anything else that is
 * not a number >= 1 (or 0 when allowed) is reported and falls back;
 * each message states its own outcome (default used, or clamped); a value
 * above `max` is reported and clamped. Fractions above 1 round down.
 */
function positiveInt(
	field: string,
	value: unknown,
	fallback: number,
	problems: string[],
	{ allowZero = false, max, unit }: { allowZero?: boolean; max?: number; unit?: string } = {},
): number {
	if (value === undefined) return fallback;
	const valid = typeof value === "number" && Number.isFinite(value) && (value >= 1 || (allowZero && value === 0));
	if (!valid) {
		problems.push(`${field} must be a whole number ${allowZero ? ">= 0 (0 disables it)" : ">= 1"}, got ${JSON.stringify(value)}, default ${fallback} used`);
		return fallback;
	}
	const n = Math.floor(value as number);
	if (max !== undefined && n > max) {
		problems.push(`${field} ${n} is above the maximum, clamped to the maximum (${max}${unit ? ` ${unit}` : ""})`);
		return max;
	}
	return n;
}

/**
 * Validate a parsed settings object; unknown or malformed fields fall back to defaults.
 * Invalid numeric fields and promptMode parts are also reported through `problems`, one message each.
 */
export function normalizeSettings(raw: unknown, problems: string[] = []): SubagentSettings {
	const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
	const tiers: Partial<Record<Tier, string>> = {};
	const rawTiers = obj.tiers && typeof obj.tiers === "object" ? (obj.tiers as Record<string, unknown>) : {};
	for (const tier of TIERS) {
		const value = rawTiers[tier];
		if (typeof value === "string" && value.trim()) tiers[tier] = value.trim();
	}
	return {
		tiers,
		concurrency: positiveInt("concurrency", obj.concurrency, DEFAULT_SETTINGS.concurrency, problems),
		maxParallelTasks: positiveInt("maxParallelTasks", obj.maxParallelTasks, DEFAULT_SETTINGS.maxParallelTasks, problems),
		timeoutMinutes: positiveInt("timeoutMinutes", obj.timeoutMinutes, DEFAULT_SETTINGS.timeoutMinutes, problems, {
			allowZero: true,
			max: MAX_TIMEOUT_MINUTES,
			unit: "minutes",
		}),
		sessionRetentionDays: positiveInt("sessionRetentionDays", obj.sessionRetentionDays, DEFAULT_SETTINGS.sessionRetentionDays, problems, {
			allowZero: true,
		}),
		promptMode: normalizePromptMode(obj.promptMode, problems),
	};
}

/** What loadSettings found: the settings to use, plus what was wrong with the file. */
export interface LoadedSettings {
	settings: SubagentSettings;
	/** The file could not be read as JSON; every setting is the default. */
	error?: string;
	/** Parts of a readable file that were invalid and fell back to defaults; everything else applies. */
	warnings?: string[];
}

/**
 * Read the settings file. A missing file means defaults; an unparsable one is
 * reported through `error` (fatal: nothing applies), invalid parts of a
 * readable one through `warnings` (non-fatal: the rest applies).
 */
export function loadSettings(filePath: string): LoadedSettings {
	let text: string;
	try {
		text = readFileSync(filePath, "utf8");
	} catch {
		return { settings: defaultSettings() };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (err) {
		return {
			settings: defaultSettings(),
			error: `${filePath}: ${err instanceof Error ? err.message : String(err)}`,
		};
	}
	const problems: string[] = [];
	const settings = normalizeSettings(parsed, problems);
	return problems.length ? { settings, warnings: problems.map((p) => `${filePath}: ${p}`) } : { settings };
}

/** The line put before a subagent result when the settings file had a problem, or "". */
export function settingsResultPrefix(loaded: LoadedSettings): string {
	if (loaded.error) return `[warning: subagent settings ignored — ${loaded.error}]\n\n`;
	if (loaded.warnings?.length) return `[warning: subagent settings: ${loaded.warnings.join("; ")}]\n\n`;
	return "";
}

/** Why /subagent-models must not rewrite the file, or undefined when it may. Only an unreadable file blocks it. */
export function subagentModelsRefusal(filePath: string, loaded: LoadedSettings): string | undefined {
	return loaded.error ? `Cannot read ${filePath}: ${loaded.error}. Fix or delete it first.` : undefined;
}

export function isTier(value: string): value is Tier {
	return (TIERS as readonly string[]).includes(value);
}

export function isThinkingLevel(value: string): value is ThinkingLevel {
	return (THINKING_LEVELS as readonly string[]).includes(value);
}

export interface ModelChoice {
	/** "provider/id" to pass to the child, or undefined to let the child use its settings.json default. */
	model?: string;
	thinking?: string;
	/** Where the model came from, for the result footer. */
	source: "dispatch" | "agent" | "parent" | "child-default";
	/** Set when a tier was requested but is not configured. */
	note?: string;
}

export interface ModelRequest {
	/** `model` passed to this dispatch: a tier name or "provider/id". */
	requested?: string;
	/** `thinking` passed to this dispatch. */
	requestedThinking?: string;
	/** The agent definition's `model` frontmatter: a tier name or "provider/id". */
	agentModel?: string;
	/** The agent definition's `thinking` frontmatter. */
	agentThinking?: string;
	parentModel?: string;
	parentThinking?: string;
	tiers: Partial<Record<Tier, string>>;
	/**
	 * PI_SUBAGENT_PROMPT_MODE=lean only: without an explicit choice, the child resolves its own model.
	 * A lean mode chosen in subagents.json is prompt-only and must not set this.
	 */
	lean?: boolean;
}

/**
 * Decide which model and thinking level a child runs with.
 *
 * Precedence: dispatch `model` > agent `model` > parent session model. Tier
 * aliases resolve through settings; an unset tier falls back to the parent
 * model and says so. Thinking: dispatch `thinking` > agent `thinking` > the
 * parent's level, which is inherited only when the child runs the parent's
 * model (a level chosen for one model can be wrong for another).
 */
export function resolveModelChoice(req: ModelRequest): ModelChoice {
	const notes: string[] = [];
	const resolveAlias = (value: string): string | undefined => {
		if (!isTier(value)) return value;
		const mapped = req.tiers[value];
		if (!mapped) notes.push(`tier "${value}" is not configured; using the parent session's model`);
		return mapped;
	};

	let model: string | undefined;
	let source: ModelChoice["source"];
	const requested = req.requested?.trim();
	const agentModel = req.agentModel?.trim();
	if (requested) {
		model = resolveAlias(requested);
		source = model ? "dispatch" : "parent";
	} else if (agentModel) {
		model = resolveAlias(agentModel);
		source = model ? "agent" : "parent";
	} else {
		source = "parent";
	}

	if (!model) {
		if (req.lean && source === "parent" && !requested && !agentModel) {
			return { source: "child-default", thinking: req.requestedThinking || req.agentThinking || undefined };
		}
		model = req.parentModel;
		if (!model) source = "child-default";
	}

	const usesParentModel = model !== undefined && model === req.parentModel;
	const thinking =
		req.requestedThinking?.trim() ||
		req.agentThinking?.trim() ||
		(usesParentModel && !req.lean ? req.parentThinking : undefined) ||
		undefined;

	return { model, thinking, source, ...(notes.length ? { note: notes.join("; ") } : {}) };
}
