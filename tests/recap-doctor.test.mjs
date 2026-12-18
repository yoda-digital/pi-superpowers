/**
 * Tests for what keeps working state alive across compaction (todo and
 * subagent recaps) and for the /superpowers status report.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildDoctorReport, compareVersions, listPackageSkills } from "../extensions/lib/doctor.ts";
import { buildSubagentRecap, collectResumableChildren } from "../extensions/lib/subagent-run.ts";
import { buildTodoRecap } from "../extensions/lib/todo-state.ts";

const todo = (id, text, over = {}) => ({ id, text, done: false, inProgress: false, priority: "medium", createdAt: 0, ...over });
const subagentResult = (results) => ({ type: "message", message: { role: "toolResult", toolName: "subagent", details: { results } } });
const child = (id, agent, task, over = {}) => ({ id, agent, task, exitCode: 0, stopReason: "stop", ...over });

describe("buildTodoRecap", () => {
  it("lists only the open items, with progress", () => {
    const recap = buildTodoRecap([todo(1, "write test", { done: true }), todo(2, "implement", { inProgress: true }), todo(3, "review")]);
    assert.match(recap, /1\/3 done/);
    assert.match(recap, /\[~\] #2 .*implement/);
    assert.match(recap, /\[ \] #3 .*review/);
    assert.doesNotMatch(recap, /write test/);
  });

  it("is null when nothing is open", () => {
    assert.equal(buildTodoRecap([]), null);
    assert.equal(buildTodoRecap([todo(1, "x", { done: true })]), null);
  });
});

describe("collectResumableChildren", () => {
  it("reads subagent results from the branch, newest first, one row per child", () => {
    const entries = [
      subagentResult([child("impl-1", "general-purpose", "Implement task 1\\nmore")]),
      { type: "message", message: { role: "toolResult", toolName: "todo", details: { results: [child("x", "y", "z")] } } },
      subagentResult([child("rev-1", "general-purpose", "Review task 1", { stopReason: "error" })]),
      subagentResult([child("impl-1", "general-purpose", "Fix: findings")]), // a resume
      { type: "compaction" },
    ];
    const rows = collectResumableChildren(entries);
    assert.deepEqual(rows.map((r) => r.id), ["impl-1", "rev-1"]);
    assert.equal(rows[0].task, "Fix: findings");
    assert.equal(rows[1].failed, true);
  });

  it("marks a child failed by the same rule as the subagent result, aborted included", () => {
    const rows = collectResumableChildren([
      subagentResult([
        child("ok-1", "scout", "fine"),
        child("ab-1", "scout", "cancelled", { stopReason: "aborted" }),
        child("to-1", "scout", "slow", { timedOut: true }),
        child("sp-1", "scout", "no pi", { spawnError: "ENOENT" }),
        child("ex-1", "scout", "crash", { exitCode: 1 }),
      ]),
    ]);
    assert.deepEqual(Object.fromEntries(rows.map((r) => [r.id, r.failed])), {
      "ok-1": false, "ab-1": true, "to-1": true, "sp-1": true, "ex-1": true,
    });
  });

  it("caps the list and the task text", () => {
    const entries = Array.from({ length: 20 }, (_, i) => subagentResult([child(`c-${i}`, "scout", "t".repeat(500))]));
    const rows = collectResumableChildren(entries, 8);
    assert.equal(rows.length, 8);
    assert.equal(rows[0].id, "c-19");
    assert.ok(rows[0].task.length <= 101);
  });

  it("ignores malformed details and running placeholders without an id", () => {
    const rows = collectResumableChildren([subagentResult("nope"), subagentResult([{ agent: "a" }]), {}, null]);
    assert.deepEqual(rows, []);
  });
});

describe("buildSubagentRecap", () => {
  it("tells the model how to resume each child", () => {
    const recap = buildSubagentRecap([{ id: "impl-1", agent: "general-purpose", task: "Implement", failed: false }]);
    assert.match(recap, /resume/);
    assert.match(recap, /- impl-1 \(general-purpose\): Implement/);
    assert.equal(buildSubagentRecap([]), null);
  });
});

describe("buildDoctorReport", () => {
  const healthy = {
    packageVersion: "2.1.0",
    upstream: { ref: "v7.0.0", commit: "bb92a77741419a4ab5f06e711a283343f1ada0c3" },
    bootstrap: "x".repeat(7600),
    skillNames: ["brainstorming", "using-superpowers"],
    activeTools: ["read", "bash", "subagent", "todo", "ask_user", "web_search", "web_fetch", "web_verify", "web_watch"],
    tiers: { top: "ollama/big" },
    childSessions: 2,
    tavilyKey: true,
    sessionModel: "ollama/qwen",
  };

  it("reports the subagent prompt mode after the tiers line", () => {
    const base = healthy;
    const report = (input) => buildDoctorReport(input).lines;
    const has = (lines, line) => assert.ok(lines.includes(line), `${line}\n---\n${lines.join("\n")}`);
    has(report({ ...base, promptMode: { default: "full", byModel: {}, envLean: false } }), "✓ subagent prompt mode: full");
    has(report({ ...base, promptMode: { default: "full", byModel: { "ollama/q": "lean" }, envLean: false } }), "✓ subagent prompt mode: full; lean for ollama/q");
    has(report({ ...base, promptMode: { default: "full", byModel: {}, envLean: true } }), "! subagent prompt mode: lean for every model (PI_SUBAGENT_PROMPT_MODE=lean overrides subagents.json)");
    const lines = report({ ...base, promptMode: { default: "full", byModel: {}, envLean: false } });
    assert.ok(lines.findIndex((l) => l.includes("subagent prompt mode")) === lines.findIndex((l) => l.includes("subagent tiers")) + 1);
  });

  it("reports a healthy install with no problems", () => {
    const { lines, problems } = buildDoctorReport(healthy);
    assert.equal(problems, 0);
    assert.equal(lines[0], "pi-superpowers 2.1.0 (Superpowers v7.0.0 @ bb92a77)");
    assert.ok(lines.some((l) => l.startsWith("✓ bootstrap")));
    assert.ok(lines.some((l) => l.includes("cheap=(session: ollama/qwen)") && l.includes("top=ollama/big")));
    assert.ok(lines.some((l) => l === "✓ 2 resumable subagent sessions for this session"));
  });

  it("fails on a missing bootstrap, skills or broken settings, and warns with the fix otherwise", () => {
    const { lines, problems } = buildDoctorReport({
      ...healthy,
      bootstrap: null,
      skillNames: [],
      activeTools: ["read"],
      tiers: {},
      settingsError: "bad json",
      tavilyKey: false,
    });
    assert.equal(problems, 3);
    assert.ok(lines.some((l) => l.startsWith("! tools not active: subagent")));
    assert.ok(lines.some((l) => l.includes("/subagent-models")));
    assert.ok(lines.some((l) => l.includes("/web-key")));
  });

  it("shows settings warnings as ! lines without counting a problem", () => {
    const { lines, problems } = buildDoctorReport({ ...healthy, settingsWarnings: ["subagents.json: promptMode.default must be full or lean"] });
    assert.equal(problems, 0);
    assert.ok(lines.includes("! subagent settings: subagents.json: promptMode.default must be full or lean"), lines.join("\n"));
    assert.ok(!lines.some((l) => l.includes("ignored")));
  });

  it("reports the Pi version, and fails when it is older than required", () => {
    const ok = buildDoctorReport({ ...healthy, piVersion: "1.8.0" });
    assert.equal(ok.lines[1], "✓ Pi 1.8.0");
    assert.equal(ok.problems, 0);
    const old = buildDoctorReport({ ...healthy, piVersion: "1.1.0" });
    assert.equal(old.lines[1], "✗ Pi 1.1.0 is older than the required 1.8.0 — update Pi (pi update)");
    assert.equal(old.problems, 1);
  });

  it("warns, without failing, when the Pi version is unknown", () => {
    for (const v of [undefined, "", "garbage"]) {
      const r = buildDoctorReport({ ...healthy, piVersion: v });
      assert.ok(r.lines[1].startsWith("! Pi version unknown"));
      assert.equal(r.problems, 0);
    }
  });
});

describe("listPackageSkills", () => {
  it("lists directories holding a SKILL.md, sorted", () => {
    const dir = mkdtempSync(join(tmpdir(), "sp-skills-"));
    try {
      for (const d of ["b", "a", "empty"]) mkdirSync(join(dir, d));
      writeFileSync(join(dir, "a", "SKILL.md"), "");
      writeFileSync(join(dir, "b", "SKILL.md"), "");
      assert.deepEqual(listPackageSkills(dir), { names: ["a", "b"] });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports a missing skills directory instead of throwing, and the report fails on it", () => {
    const missing = join(tmpdir(), "sp-no-such-skills-dir", "skills");
    const listed = listPackageSkills(missing);
    assert.deepEqual(listed.names, []);
    assert.match(listed.error, /sp-no-such-skills-dir/);
    const { lines, problems } = buildDoctorReport({
      packageVersion: "2.1.0", bootstrap: "x", skillNames: listed.names, skillsError: listed.error,
      activeTools: [], tiers: {}, childSessions: 0, tavilyKey: true,
    });
    assert.ok(problems >= 1);
    assert.ok(lines.some((l) => l.startsWith("✗ skills directory cannot be read") && l.includes(missing)), lines.join("\n"));
  });
});

describe("compareVersions", () => {
  it("compares the numeric major.minor.patch prefix and ignores suffixes", () => {
    assert.ok(compareVersions("1.10.0", "1.8.0") > 0);
    assert.ok(compareVersions("1.1.0", "1.8.0") < 0);
    assert.equal(compareVersions("1.8.0", "1.8.0"), 0);
    assert.equal(compareVersions("1.8.0-beta.1", "1.8.0"), 0);
    assert.ok(compareVersions("2.0.0", "1.8.0") > 0);
  });
});
