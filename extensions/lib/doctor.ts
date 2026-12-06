/**
 * The /superpowers status report: what is installed, what is active, what is
 * missing, and what to do about it.
 *
 * No runtime imports from Pi, so the tests exercise this exact code.
 */

import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

/** The oldest Pi this package supports. */
export const MIN_PI_VERSION = "1.8.0";

function parseVersion(v: string): number[] {
	const m = /^(\d+)\.(\d+)\.(\d+)/.exec(v.trim());
	return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [0, 0, 0];
}

/** Negative, 0 or positive. Compares the numeric major.minor.patch prefix; any -suffix is ignored. */
export function compareVersions(a: string, b: string): number {
	const pa = parseVersion(a);
	const pb = parseVersion(b);
	for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i];
	return 0;
}

export interface DoctorInput {
	packageVersion?: string;
	/** The running Pi's version (VERSION from pi-coding-agent). */
	piVersion?: string;
	upstream?: { ref?: string; commit?: string };
	/** Bootstrap section text, or null when using-superpowers cannot be read. */
	bootstrap: string | null;
	skillNames: string[];
	/** Why the package's skills directory could not be listed (e.g. a partial install). */
	skillsError?: string;
	activeTools: string[];
	tiers: Partial<Record<"cheap" | "mid" | "top", string>>;
	settingsError?: string;
	/** Invalid parts of a readable subagents.json; the rest applies. */
	settingsWarnings?: string[];
	/** Child sessions kept for resume under the current parent session. */
	childSessions: number;
	tavilyKey: boolean;
	sessionModel?: string;
	/** Subagent prompt mode from subagents.json, and whether PI_SUBAGENT_PROMPT_MODE=lean overrides it. */
	promptMode?: { default: "full" | "lean"; byModel: Record<string, "full" | "lean">; envLean: boolean };
}

/** Skill directories (those holding a SKILL.md) under `dir`, sorted. Never throws: a missing directory is reported. */
export function listPackageSkills(dir: string): { names: string[]; error?: string } {
	try {
		return { names: readdirSync(dir).filter((d) => existsSync(join(dir, d, "SKILL.md"))).sort() };
	} catch (err) {
		return { names: [], error: `${dir}: ${(err as Error).message}` };
	}
}

const PACKAGE_TOOLS = ["subagent", "todo", "ask_user", "web_search", "web_fetch", "web_verify", "web_watch"] as const;

/** One line per check, prefixed ✓ (fine), ! (works, with a caveat) or ✗ (broken), then fixes. */
export function buildDoctorReport(input: DoctorInput): { lines: string[]; problems: number } {
	const lines: string[] = [];
	let problems = 0;
	const ok = (text: string) => lines.push(`✓ ${text}`);
	const warn = (text: string) => lines.push(`! ${text}`);
	const fail = (text: string) => {
		problems++;
		lines.push(`✗ ${text}`);
	};

	const up = input.upstream?.ref ? ` (Superpowers ${input.upstream.ref}${input.upstream.commit ? ` @ ${input.upstream.commit.slice(0, 7)}` : ""})` : "";
	lines.push(`pi-superpowers ${input.packageVersion ?? "?"}${up}`);

	if (!input.piVersion || !/^\d+\.\d+\.\d+/.test(input.piVersion.trim())) warn(`Pi version unknown (this package needs Pi ${MIN_PI_VERSION} or newer)`);
	else if (compareVersions(input.piVersion, MIN_PI_VERSION) < 0) fail(`Pi ${input.piVersion} is older than the required ${MIN_PI_VERSION} — update Pi (pi update)`);
	else ok(`Pi ${input.piVersion}`);

	if (input.bootstrap) ok(`bootstrap in the system prompt (${Math.round(input.bootstrap.length / 1000)}k chars, every run)`);
	else fail("bootstrap missing: skills/using-superpowers/SKILL.md cannot be read — reinstall the package");

	const n = input.skillNames.length;
	if (input.skillsError) fail(`skills directory cannot be read: ${input.skillsError} — reinstall the package`);
	else if (n > 0 && input.skillNames.includes("using-superpowers")) ok(`${n} skills: ${input.skillNames.join(", ")}`);
	else fail(`skills not found in the package (${n})`);

	const inactive = PACKAGE_TOOLS.filter((t) => !input.activeTools.includes(t));
	if (inactive.length === 0) ok(`tools active: ${PACKAGE_TOOLS.join(", ")}`);
	else warn(`tools not active: ${inactive.join(", ")} (disabled by --tools/defaultTools, or an extension failed to load)`);

	if (input.settingsError) fail(`subagent settings ignored: ${input.settingsError}`);
	for (const w of input.settingsWarnings ?? []) warn(`subagent settings: ${w}`);
	const tierText = (["cheap", "mid", "top"] as const)
		.map((t) => `${t}=${input.tiers[t] ?? `(session: ${input.sessionModel ?? "?"})`}`)
		.join(", ");
	const anyTier = Object.keys(input.tiers).length > 0;
	(anyTier ? ok : warn)(`subagent tiers: ${tierText}${anyTier ? "" : " — map them with /subagent-models"}`);
	if (input.promptMode) {
		const pm = input.promptMode;
		if (pm.envLean) {
			warn("subagent prompt mode: lean for every model (PI_SUBAGENT_PROMPT_MODE=lean overrides subagents.json)");
		} else {
			const exceptions = (["lean", "full"] as const)
				.map((mode) => {
					const models = Object.keys(pm.byModel).filter((m) => pm.byModel[m] === mode);
					return models.length ? `; ${mode} for ${models.join(", ")}` : "";
				})
				.join("");
			ok(`subagent prompt mode: ${pm.default}${exceptions}`);
		}
	}
	ok(`${input.childSessions} resumable subagent session${input.childSessions === 1 ? "" : "s"} for this session`);

	if (input.tavilyKey) ok("Tavily key configured (web tools ready)");
	else warn("no Tavily key: web tools will refuse — run /web-key");

	return { lines, problems };
}
