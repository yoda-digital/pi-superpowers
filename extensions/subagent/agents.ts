/**
 * Agent discovery and configuration
 *
 * Standalone extension version — adapted from Pi's example extension.
 * Discovers agent definitions from this package's agents/ directory, the user
 * directory (~/.pi/agent/agents/) and the nearest project directory
 * (.pi/agents/), parses frontmatter, and returns typed configs. The logic
 * lives in ../lib/agent-config.ts; this file only binds it to Pi's runtime.
 */

import * as path from "node:path";
import { CONFIG_DIR_NAME, getAgentDir, parseFrontmatter } from "@earendil-works/pi-coding-agent";
import {
	type AgentConfig,
	agentOrigin,
	type AgentScope,
	collectAgents,
	findNearestProjectAgentsDir,
	PACKAGE_AGENTS_DIR,
} from "../lib/agent-config.ts";

export {
	type AgentConfig,
	agentOrigin,
	type AgentScope,
	type AgentSource,
	DEFAULT_AGENT_SCOPE,
	projectAgentsAllowed,
} from "../lib/agent-config.ts";

export interface AgentDiscoveryResult {
	agents: AgentConfig[];
	projectAgentsDir: string | null;
	/** "<path>: <message>" for each agent file that could not be parsed. */
	warnings: string[];
	/** Project agents not loaded because `loadProject` was false. */
	skippedProjectAgents: string[];
}

export function getUserAgentsDir(): string {
	return path.join(getAgentDir(), "agents");
}

/** `loadProject: false` leaves the project's agents out (see projectAgentsAllowed). */
export function discoverAgents(cwd: string, scope: AgentScope, opts: { loadProject: boolean }): AgentDiscoveryResult {
	const projectAgentsDir = findNearestProjectAgentsDir(cwd, CONFIG_DIR_NAME);
	const collected = collectAgents({
		dirs: { package: PACKAGE_AGENTS_DIR, user: getUserAgentsDir(), project: projectAgentsDir },
		scope,
		parseFrontmatter,
		loadProject: opts.loadProject,
	});
	return { ...collected, projectAgentsDir };
}

export function formatAgentList(agents: AgentConfig[], maxItems: number): { text: string; remaining: number } {
	if (agents.length === 0) return { text: "none", remaining: 0 };
	const listed = agents.slice(0, maxItems);
	const remaining = agents.length - listed.length;
	return {
		text: listed.map((a) => `${a.name} (${agentOrigin(a)}): ${a.description}`).join("; "),
		remaining,
	};
}
