/**
 * Tests for agent discovery (extensions/lib/agent-config.ts).
 *
 * agents.ts wires these helpers to Pi's runtime (getAgentDir, parseFrontmatter,
 * CONFIG_DIR_NAME). The helpers take those as parameters, so the tests run the
 * real discovery logic and inject only the frontmatter parser.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  agentOrigin,
  DEFAULT_AGENT_SCOPE,
  findNearestProjectAgentsDir,
  agentDiscoveryNotes,
  collectAgents,
  loadAgentsFromDir,
  mergeAgents,
  PACKAGE_AGENTS_DIR,
  parseToolList,
  projectAgentsAllowed,
} from "../extensions/lib/agent-config.ts";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Minimal stand-in for Pi's parseFrontmatter: flat `key: value` and `[a, b]` lists. */
function parseFrontmatter(content) {
  const match = content.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!match) return { frontmatter: {}, body: content };
  const frontmatter = {};
  for (const line of match[1].split("\n")) {
    const kv = line.match(/^(\w+):\s*(.*)$/);
    if (!kv) continue;
    let value = kv[2].trim();
    if (value.startsWith("[") && value.endsWith("]")) {
      value = value.slice(1, -1).split(",").map((s) => s.trim()).filter(Boolean);
    } else if (value === "true" || value === "false") {
      value = value === "true";
    }
    frontmatter[kv[1]] = value;
  }
  return { frontmatter, body: match[2] };
}

function writeAgent(dir, file, fields, body = "System prompt body.") {
  const fm = Object.entries(fields).map(([k, v]) => `${k}: ${v}`).join("\n");
  writeFileSync(join(dir, file), `---\n${fm}\n---\n${body}\n`);
}

let tempDir;
beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "sp-agents-"));
});
afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------

describe("parseToolList", () => {
  it("accepts comma-separated strings and arrays", () => {
    assert.deepEqual(parseToolList("read, bash ,grep"), ["read", "bash", "grep"]);
    assert.deepEqual(parseToolList(["read", "bash"]), ["read", "bash"]);
  });

  it("drops empty and non-string entries", () => {
    assert.deepEqual(parseToolList(["read", 3, "", " ls "]), ["read", "ls"]);
    assert.deepEqual(parseToolList("read,,"), ["read"]);
  });

  it("returns undefined when nothing usable remains", () => {
    assert.equal(parseToolList(""), undefined);
    assert.equal(parseToolList([]), undefined);
    assert.equal(parseToolList(42), undefined);
    assert.equal(parseToolList({ a: 1 }), undefined);
  });
});

describe("loadAgentsFromDir", () => {
  it("loads name, description, tools, model, body and file path", () => {
    writeAgent(tempDir, "scout.md", { name: "scout", description: "Recon", tools: "read, bash", model: "x/y" }, "Body text");
    const [a, ...rest] = loadAgentsFromDir(tempDir, "user", parseFrontmatter);
    assert.equal(rest.length, 0);
    assert.equal(a.name, "scout");
    assert.equal(a.description, "Recon");
    assert.deepEqual(a.tools, ["read", "bash"]);
    assert.equal(a.model, "x/y");
    assert.equal(a.source, "user");
    assert.equal(a.filePath, join(tempDir, "scout.md"));
    assert.match(a.systemPrompt, /Body text/);
  });

  it("loads thinking, a tier name as model, and the contextFiles opt-out", () => {
    writeAgent(tempDir, "r.md", { name: "r", description: "d", model: "top", thinking: "high", contextFiles: "false" });
    const [a] = loadAgentsFromDir(tempDir, "user", parseFrontmatter);
    assert.equal(a.model, "top");
    assert.equal(a.thinking, "high");
    assert.equal(a.contextFiles, false);
  });

  it("only an explicit contextFiles: false opts out of context files", () => {
    writeAgent(tempDir, "r.md", { name: "r", description: "d", contextFiles: "true" });
    assert.equal(loadAgentsFromDir(tempDir, "user", parseFrontmatter)[0].contextFiles, undefined);
  });

  it("leaves tools and model undefined when absent", () => {
    writeAgent(tempDir, "a.md", { name: "a", description: "d" });
    const [a] = loadAgentsFromDir(tempDir, "project", parseFrontmatter);
    assert.equal(a.tools, undefined);
    assert.equal(a.model, undefined);
    assert.equal(a.source, "project");
  });

  it("skips files missing name or description, non-.md files and directories", () => {
    writeAgent(tempDir, "noname.md", { description: "d" });
    writeAgent(tempDir, "nodesc.md", { name: "n" });
    writeFileSync(join(tempDir, "plain.md"), "no frontmatter at all");
    writeAgent(tempDir, "notes.txt", { name: "t", description: "d" });
    mkdirSync(join(tempDir, "dir.md"));
    writeAgent(tempDir, "ok.md", { name: "ok", description: "d" });
    assert.deepEqual(loadAgentsFromDir(tempDir, "user", parseFrontmatter).map((a) => a.name), ["ok"]);
  });

  it("skips a file whose frontmatter does not parse and reports it as a warning (never throws)", () => {
    writeAgent(tempDir, "good.md", { name: "good", description: "d" });
    writeAgent(tempDir, "bad.md", { name: "bad", description: "Use when: reviewing code" });
    const throwing = (content) => {
      if (content.includes("Use when:")) throw new Error("Nested mappings are not allowed");
      return parseFrontmatter(content);
    };
    const warnings = [];
    const agents = loadAgentsFromDir(tempDir, "user", throwing, warnings);
    assert.deepEqual(agents.map((a) => a.name), ["good"]);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /bad\.md/);
    assert.match(warnings[0], /Nested mappings are not allowed/);
    // Without a warnings list it still does not throw.
    assert.deepEqual(loadAgentsFromDir(tempDir, "user", throwing).map((a) => a.name), ["good"]);
  });

  it("returns [] for a missing directory", () => {
    assert.deepEqual(loadAgentsFromDir(join(tempDir, "missing"), "user", parseFrontmatter), []);
  });
});

describe("mergeAgents", () => {
  const pk = (name) => ({ name, source: "package" });
  const u = (name) => ({ name, source: "user" });
  const p = (name) => ({ name, source: "project" });
  const names = (list) => list.map((a) => `${a.name}:${a.source}${a.overrides ? `>${a.overrides}` : ""}`).sort();

  it('"user" = package agents + user agents; "project" = project agents only', () => {
    const sources = { package: [pk("scout")], user: [u("mine")], project: [p("repo")] };
    assert.deepEqual(names(mergeAgents(sources, "user")), ["mine:user", "scout:package"]);
    assert.deepEqual(names(mergeAgents(sources, "project")), ["repo:project"]);
  });

  it('"both" = all three; the more specific source wins and says what it overrides', () => {
    const merged = mergeAgents(
      { package: [pk("scout"), pk("planner"), pk("shared")], user: [u("planner"), u("shared")], project: [p("shared"), p("repo")] },
      "both",
    );
    assert.deepEqual(names(merged), ["planner:user>package", "repo:project", "scout:package", "shared:project>user"]);
  });

  it("labels where an agent came from and what it overrides", () => {
    const [a] = mergeAgents({ package: [pk("scout")], user: [u("scout")], project: [] }, "both");
    assert.equal(agentOrigin(a), "user, overrides package");
    assert.equal(agentOrigin(pk("x")), "package");
  });

  it("does not mutate the input configs", () => {
    const user = [u("scout")];
    mergeAgents({ package: [pk("scout")], user, project: [] }, "both");
    assert.equal(user[0].overrides, undefined);
  });
});

describe("collectAgents", () => {
  let dirs;
  beforeEach(() => {
    dirs = { package: join(tempDir, "pkg"), user: join(tempDir, "user"), project: join(tempDir, "proj") };
    for (const d of Object.values(dirs)) mkdirSync(d);
    writeAgent(dirs.package, "reviewer.md", { name: "reviewer", description: "package reviewer" });
    writeAgent(dirs.project, "reviewer.md", { name: "reviewer", description: "repo reviewer" });
  });
  const collect = (over = {}) =>
    collectAgents({ dirs: { package: dirs.package, user: dirs.user, project: dirs.project }, scope: "both", parseFrontmatter, loadProject: true, ...over });

  it("lets a project agent override a package agent when project agents may load", () => {
    const r = collect();
    assert.equal(r.agents.find((a) => a.name === "reviewer").source, "project");
    assert.deepEqual(r.skippedProjectAgents, []);
  });

  it("does not load project agents when they may not (headless, untrusted), so nothing is shadowed, and says which were skipped", () => {
    const r = collect({ loadProject: false });
    assert.equal(r.agents.find((a) => a.name === "reviewer").source, "package");
    assert.ok(r.agents.every((a) => a.source !== "project"));
    assert.deepEqual(r.skippedProjectAgents, ["reviewer"]);
  });

  it("reports nothing skipped when the scope excludes project agents anyway", () => {
    assert.deepEqual(collect({ loadProject: false, scope: "user" }).skippedProjectAgents, []);
  });

  it("collects parse warnings from every layer instead of throwing", () => {
    writeAgent(dirs.user, "broken.md", { name: "broken", description: "x" });
    const r = collect({
      parseFrontmatter: (c) => {
        if (c.includes("name: broken")) throw new Error("boom");
        return parseFrontmatter(c);
      },
    });
    assert.equal(r.warnings.length, 1);
    assert.match(r.warnings[0], /broken\.md: boom/);
  });
});

describe("projectAgentsAllowed", () => {
  it("allows project agents when the project is trusted or a UI can confirm them; refuses headless untrusted", () => {
    assert.equal(projectAgentsAllowed({ hasUI: true, projectTrusted: false }), true);
    assert.equal(projectAgentsAllowed({ hasUI: false, projectTrusted: true }), true);
    assert.equal(projectAgentsAllowed({ hasUI: false, projectTrusted: false }), false);
  });
});

describe("agentDiscoveryNotes", () => {
  it("is empty when nothing was skipped", () => {
    assert.equal(agentDiscoveryNotes({ warnings: [], skippedProjectAgents: [], projectAgentsDir: null }), "");
  });

  it("names each unreadable agent file with its error, and the project agents skipped and why", () => {
    const text = agentDiscoveryNotes({
      warnings: ["/u/agents/bad.md: Nested mappings are not allowed"],
      skippedProjectAgents: ["reviewer", "repo"],
      projectAgentsDir: "/p/.pi/agents",
    });
    assert.match(text, /\/u\/agents\/bad\.md: Nested mappings are not allowed/);
    assert.match(text, /reviewer, repo/);
    assert.match(text, /\/p\/\.pi\/agents/);
    assert.match(text, /not trusted/);
    assert.ok(text.endsWith("\n\n"));
  });
});

describe("package agents", () => {
  it("are read from the package's own agents/ directory", () => {
    assert.equal(PACKAGE_AGENTS_DIR, join(projectRoot, "agents"));
  });
});

describe("findNearestProjectAgentsDir", () => {
  it("walks up from cwd to the nearest <configDir>/agents", () => {
    const agentsDir = join(tempDir, ".pi", "agents");
    const deep = join(tempDir, "src", "nested");
    mkdirSync(agentsDir, { recursive: true });
    mkdirSync(deep, { recursive: true });
    assert.equal(findNearestProjectAgentsDir(deep, ".pi"), agentsDir);
  });

  it("returns null when there is none", () => {
    assert.equal(findNearestProjectAgentsDir(tempDir, ".definitely-not-a-config-dir"), null);
  });
});

describe("default agent scope", () => {
  it('is "both"', () => {
    assert.equal(DEFAULT_AGENT_SCOPE, "both");
  });
});

describe("shipped agent definitions", () => {
  const agents = loadAgentsFromDir(PACKAGE_AGENTS_DIR, "package", parseFrontmatter);

  it("all load", () => {
    assert.deepEqual(
      agents.map((a) => a.name).sort(),
      ["debugger", "general-purpose", "implementer", "planner", "researcher", "reviewer", "scout"],
    );
  });

  it("general-purpose allows every tool (Superpowers templates need edit, write and bash)", () => {
    assert.equal(agents.find((a) => a.name === "general-purpose").tools, undefined);
  });

  it("each carries a real system prompt body", () => {
    for (const a of agents) assert.ok(a.systemPrompt.trim().length > 200, `${a.name} body too short`);
  });

  it("none pins a model (agents inherit the parent session's model)", () => {
    for (const a of agents) assert.equal(a.model, undefined, `${a.name} pins a model`);
  });
});
