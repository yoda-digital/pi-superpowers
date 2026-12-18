/**
 * Tests for the subagent tool's child handling — the code
 * extensions/subagent/index.ts runs:
 *   - extensions/lib/subagent-child.ts   (argv, task text, event stream, output)
 *   - extensions/lib/subagent-config.ts  (settings, model tiers)
 *   - extensions/lib/subagent-run.ts     (process runner, session store)
 * The runner is driven end to end against tests/fixtures/fake-pi.mjs.
 */

import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  CHILD_ISOLATION_FLAGS,
  ChildEventCollector,
  PROMPT_MODE_ENV,
  buildChildArgs,
  buildChildTask,
  capText,
  failureLabel,
  failureText,
  childModelLabel,
  childNeedsWebTools,
  getFinalAnswer,
  getFinalOutput,
  isValidChildSessionId,
  newChildSessionId,
  resolvePromptMode,
  resolvePromptPolicy,
  shouldAppendSystemPrompt,
} from "../extensions/lib/subagent-child.ts";
import {
  DEFAULT_SETTINGS,
  MAX_TIMEOUT_MINUTES,
  TIERS,
  loadSettings,
  normalizeSettings,
  resolveModelChoice,
  settingsResultPrefix,
  subagentModelsRefusal,
} from "../extensions/lib/subagent-config.ts";
import {
  childProjectTrusted,
  childResumeRefusal,
  resumeAgentMissingMessage,
  childSessionDir,
  findChildSession,
  findChildSessionFile,
  isDirectory,
  isPathInside,
  pruneChildSessions,
  runPool,
  settleChildRun,
  recordChildStart,
  touchDir,
  runChildProcess,
  writeChildMeta,
  subagentCallOk,
} from "../extensions/lib/subagent-run.ts";

const FAKE_PI = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-pi.mjs");
const scratch = mkdtempSync(join(tmpdir(), "sp-subagent-test-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

const agent = (over = {}) => ({
  name: "scout",
  description: "Fast recon",
  tools: ["read", "grep"],
  systemPrompt: "You are a codebase scout.\n\n## Output format\n...",
  ...over,
});
const session = { dir: "/s", id: "scout-abcd1234" };
const base = { agent: agent(), choice: {}, promptMode: "full", session, projectTrusted: true, systemPromptFile: "/tmp/p.md" };

/** Value following a flag, or undefined when the flag is absent. */
const flag = (args, name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);

// ---------------------------------------------------------------------------
// Prompt mode and argv
// ---------------------------------------------------------------------------

describe("resolvePromptMode", () => {
  it('defaults to "full"', () => {
    assert.equal(resolvePromptMode({}), "full");
    assert.equal(resolvePromptMode({ [PROMPT_MODE_ENV]: "something-else" }), "full");
  });

  it(`is "lean" only when ${PROMPT_MODE_ENV}=lean (case/space-insensitive)`, () => {
    assert.equal(resolvePromptMode({ [PROMPT_MODE_ENV]: " LEAN " }), "lean");
  });
});

describe("buildChildArgs", () => {
  it("starts with the isolation flags and keeps no parent extensions, skills or themes", () => {
    const args = buildChildArgs(base);
    assert.deepEqual(args.slice(0, CHILD_ISOLATION_FLAGS.length), [...CHILD_ISOLATION_FLAGS]);
    for (const f of ["--no-extensions", "--no-skills", "--no-themes"]) assert.ok(args.includes(f), f);
  });

  it("persists the child session so it can be resumed (no --no-session)", () => {
    const args = buildChildArgs(base);
    assert.ok(!args.includes("--no-session"));
    assert.equal(flag(args, "--session-dir"), "/s");
    assert.equal(flag(args, "--session-id"), "scout-abcd1234");
  });

  it("never puts the task in argv (it goes to stdin)", () => {
    const args = buildChildArgs(base);
    assert.ok(!args.some((a) => a.startsWith("Task:")));
  });

  it("passes the parent's project-trust decision instead of a blanket --approve", () => {
    assert.ok(buildChildArgs(base).includes("--approve"));
    const untrusted = buildChildArgs({ ...base, projectTrusted: false });
    assert.ok(untrusted.includes("--no-approve"));
    assert.ok(!untrusted.includes("--approve"));
  });

  it("loads project context files (AGENTS.md) unless the agent opts out", () => {
    assert.ok(!buildChildArgs(base).includes("--no-context-files"));
    assert.ok(buildChildArgs({ ...base, agent: agent({ contextFiles: false }) }).includes("--no-context-files"));
  });

  it("passes model and thinking only when chosen", () => {
    assert.ok(!buildChildArgs(base).includes("--model"));
    const args = buildChildArgs({ ...base, choice: { model: "ollama/qwen", thinking: "high" } });
    assert.equal(flag(args, "--model"), "ollama/qwen");
    assert.equal(flag(args, "--thinking"), "high");
  });

  it("restricts tools to the agent's list, or leaves them all", () => {
    assert.equal(flag(buildChildArgs(base), "--tools"), "read,grep");
    assert.ok(!buildChildArgs({ ...base, agent: agent({ tools: undefined }) }).includes("--tools"));
  });

  it("full mode appends the agent body from a file, and refuses to drop it silently", () => {
    assert.equal(flag(buildChildArgs(base), "--append-system-prompt"), "/tmp/p.md");
    assert.throws(() => buildChildArgs({ ...base, systemPromptFile: undefined }), /systemPromptFile/);
    assert.equal(shouldAppendSystemPrompt(agent({ systemPrompt: "  \n" }), "full"), false);
  });

  it("lean mode appends nothing", () => {
    const args = buildChildArgs({ ...base, promptMode: "lean", systemPromptFile: undefined });
    assert.ok(!args.includes("--append-system-prompt"));
  });
});

describe("buildChildTask", () => {
  it("prefixes the task, with a role line in lean mode only", () => {
    assert.equal(buildChildTask(agent(), "map it", "full"), "Task: map it");
    assert.equal(buildChildTask(agent(), "map it", "lean"), "[Role: scout — Fast recon] Task: map it");
    assert.equal(buildChildTask(agent({ description: "" }), "t", "lean"), "Task: t");
  });
});

describe("web tools in children", () => {
  const WEB = "/pkg/extensions/web.ts";

  it("are needed when the agent lists a web_* tool or allows all tools", () => {
    assert.equal(childNeedsWebTools(agent({ tools: ["read", "web_search"] })), true);
    assert.equal(childNeedsWebTools(agent({ tools: undefined })), true);
    assert.equal(childNeedsWebTools(agent({ tools: ["read", "grep"] })), false);
  });

  it("load the web extension explicitly, after --no-extensions", () => {
    const args = buildChildArgs({ ...base, agent: agent({ tools: ["web_search"] }), webExtensionPath: WEB });
    assert.equal(flag(args, "-e"), WEB);
    assert.ok(args.indexOf("-e") > args.indexOf("--no-extensions"));
    assert.ok(!buildChildArgs({ ...base, webExtensionPath: WEB }).includes("-e"));
  });
});

describe("child session ids", () => {
  it("are derived from the agent name and valid for Pi", () => {
    assert.equal(newChildSessionId("Code Reviewer!", "1a2b"), "code-reviewer-1a2b");
    assert.equal(newChildSessionId("---", "ff"), "agent-ff");
    for (let i = 0; i < 20; i++) assert.ok(isValidChildSessionId(newChildSessionId("general-purpose")));
  });

  it("rejects ids that could escape the session directory", () => {
    for (const bad of ["../x", "a/b", "-a", "a-", "", "a b"]) assert.equal(isValidChildSessionId(bad), false, bad);
  });
});

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

describe("final output", () => {
  const text = (t) => ({ type: "text", text: t });

  it("is every text part of the last assistant message with text", () => {
    const msgs = [
      { role: "assistant", content: [text("first")] },
      { role: "assistant", content: [text("final"), { type: "toolCall" }, text("answer")] },
      { role: "assistant", content: [text("   ")] },
    ];
    assert.equal(getFinalAnswer(msgs), "final\n\nanswer");
    assert.equal(getFinalOutput(msgs), "final\n\nanswer");
  });

  it("labels the last tool output as such when the model never answered", () => {
    const msgs = [
      { role: "toolResult", content: [text("old")] },
      { role: "toolResult", content: [text("newest")] },
      { role: "assistant", content: [] },
    ];
    assert.equal(getFinalAnswer(msgs), "");
    assert.match(getFinalOutput(msgs), /ended without a final answer[\s\S]*newest$/);
    assert.ok(!getFinalOutput(msgs).includes("old"));
  });

  it("caps that fallback", () => {
    const out = getFinalOutput([{ role: "toolResult", content: [text("x".repeat(20000))] }]);
    assert.ok(out.length < 4200);
  });

  it("is empty when there is nothing", () => {
    assert.equal(getFinalOutput([]), "");
  });
});

describe("capText", () => {
  it("returns text within the cap unchanged", () => {
    assert.equal(capText("hello", 5), "hello");
  });

  it("cuts at the byte cap and says how many bytes were dropped", () => {
    const out = capText("a".repeat(100), 40);
    assert.equal(out, `${"a".repeat(40)}\n…[truncated 60 bytes]`);
  });

  it("never splits a multibyte character, and counts the dropped bytes exactly", () => {
    const text = "語".repeat(20); // 3 bytes each, 60 bytes
    const out = capText(text, 31);
    const [kept, marker] = out.split("\n…");
    assert.equal(kept, "語".repeat(10));
    assert.ok(!kept.includes("\uFFFD"));
    assert.equal(marker, "[truncated 30 bytes]");
  });

  it("is linear on large multibyte text", () => {
    const text = "語".repeat(51_200);
    const t0 = performance.now();
    for (let i = 0; i < 10; i++) capText(text, 50 * 1024);
    assert.ok(performance.now() - t0 < 200, "10 calls on 150 KB of CJK must be fast");
  });
});

describe("failure text", () => {
  const r = (over) => ({ exitCode: 1, stderr: "", output: "", ...over });

  it("says the child was killed by a signal, with what it had written", () => {
    const text = failureText(r({ exitSignal: "SIGKILL", stopReason: "toolUse", output: "partial answer" }));
    assert.match(text, /killed by SIGKILL/);
    assert.match(text, /partial answer/);
  });

  it("keeps the existing reasons: spawn error, timeout, error message, stderr", () => {
    assert.match(failureText(r({ spawnError: "ENOENT" })), /could not start the child process: ENOENT/);
    assert.match(failureText(r({ timedOut: true, exitSignal: "SIGTERM" })), /^timed out/);
    assert.equal(failureText(r({ errorMessage: "rate limited", stderr: "x" })), "rate limited");
    assert.equal(failureText(r({ stderr: " boom \n" })), "boom");
  });

  it("labels a failure 'failed' unless the model reported error or aborted", () => {
    assert.equal(failureLabel(r({ stopReason: "toolUse", exitSignal: "SIGKILL" })), "failed");
    assert.equal(failureLabel(r({ stopReason: "stop" })), "failed");
    assert.equal(failureLabel(r({})), "failed");
    assert.equal(failureLabel(r({ stopReason: "error" })), "error");
    assert.equal(failureLabel(r({ stopReason: "aborted" })), "aborted");
  });
});

describe("childModelLabel", () => {
  it("formats provider/model", () => {
    assert.equal(childModelLabel({ provider: "nalyk-ollama", model: "qwen" }), "nalyk-ollama/qwen");
    assert.equal(childModelLabel({ model: "qwen" }), "qwen");
    assert.equal(childModelLabel({}), undefined);
  });
});

const usage = (input, output, cost) => ({ input, output, cacheRead: 0, cacheWrite: 0, totalTokens: input + output, cost: { total: cost } });
const assistantEnd = (over) => ({ type: "message_end", message: { role: "assistant", content: [], ...over } });

describe("ChildEventCollector", () => {
  it("keeps one usage record per assistant message, with its own provider and model", () => {
    const c = new ChildEventCollector();
    c.handle(assistantEnd({ provider: "a", model: "m1", usage: usage(10, 5, 0.01) }));
    c.handle(assistantEnd({ provider: "b", model: "m2", usage: usage(20, 7, 0.02) }));
    assert.deepEqual(c.usageRecords.map((r) => [r.provider, r.model, r.usage.input]), [["a", "m1", 10], ["b", "m2", 20]]);
  });

  it("records nothing for messages without provider, model or numeric usage", () => {
    const c = new ChildEventCollector();
    c.handle(assistantEnd({ model: "m", usage: usage(1, 1, 0) })); // no provider
    c.handle(assistantEnd({ provider: "a", model: "m" })); // no usage
    c.handle(assistantEnd({ provider: "a", model: "m", usage: { input: "x", output: 1 } }));
    c.handle({ type: "message_end", message: { role: "toolResult", content: [] } });
    assert.deepEqual(c.usageRecords, []);
    assert.equal(c.usage.turns, 3); // existing aggregate unchanged
  });

  it("records the session id, usage, model, stop reason and a trimmed display list", () => {
    const c = new ChildEventCollector();
    c.handle({ type: "session", id: "scout-1" });
    c.handle({
      type: "message_end",
      message: {
        role: "assistant",
        provider: "p",
        model: "m",
        stopReason: "stop",
        usage: { input: 3, output: 2, cacheRead: 1, cacheWrite: 0, totalTokens: 6, cost: { total: 0.5 } },
        content: [{ type: "toolCall", name: "write", arguments: { path: "/a", content: "y".repeat(5000), nested: { a: 1 } } }],
      },
    });
    assert.equal(c.sessionId, "scout-1");
    assert.equal(c.model, "p/m");
    assert.equal(c.stopReason, "stop");
    assert.deepEqual({ ...c.usage }, { input: 3, output: 2, cacheRead: 1, cacheWrite: 0, cost: 0.5, contextTokens: 6, turns: 1 });
    const call = c.items[0];
    assert.equal(call.name, "write");
    assert.ok(call.args.content.length < 400, "long arguments are trimmed");
    assert.equal(call.args.nested, "…");
  });

  it("keeps at most 40 display items", () => {
    const c = new ChildEventCollector();
    for (let i = 0; i < 100; i++) c.handle({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: `t${i}` }] } });
    assert.equal(c.items.length, 40);
    assert.equal(c.items.at(-1).text, "t99");
  });

  it("ignores events it does not use", () => {
    const c = new ChildEventCollector();
    assert.equal(c.handle({ type: "message_update" }), false);
    assert.equal(c.handle({ type: "message_end", message: { role: "user", content: "hi" } }), false);
  });
});

// ---------------------------------------------------------------------------
// Settings and model tiers
// ---------------------------------------------------------------------------

describe("settings", () => {
  it("default to no tiers, 4 concurrent, 8 tasks, 60 minutes, 14 days", () => {
    assert.deepEqual(normalizeSettings(undefined), DEFAULT_SETTINGS);
  });

  it("keep valid fields and drop malformed ones", () => {
    const s = normalizeSettings({ tiers: { cheap: " a/b ", mid: 3, top: "" , bogus: "x" }, concurrency: 0, timeoutMinutes: 0, maxParallelTasks: "9" });
    assert.deepEqual(s.tiers, { cheap: "a/b" });
    assert.equal(s.concurrency, 4);
    assert.equal(s.timeoutMinutes, 0, "0 disables the timeout");
    assert.equal(s.maxParallelTasks, 8);
  });

  it("load from a file, report a broken file, and treat a missing one as defaults", () => {
    const good = join(scratch, "good.json");
    writeFileSync(good, JSON.stringify({ tiers: { top: "x/y" }, concurrency: 1 }));
    assert.deepEqual(loadSettings(good).settings.tiers, { top: "x/y" });
    assert.equal(loadSettings(good).settings.concurrency, 1);

    const bad = join(scratch, "bad.json");
    writeFileSync(bad, "{ nope");
    const r = loadSettings(bad);
    assert.ok(r.error);
    assert.deepEqual(r.settings, DEFAULT_SETTINGS);

    assert.deepEqual(loadSettings(join(scratch, "missing.json")), { settings: DEFAULT_SETTINGS });
  });

  it("promptMode: defaults to full, keeps valid entries, reports each invalid part", () => {
    assert.deepEqual(normalizeSettings({}).promptMode, { default: "full", byModel: {} });
    assert.deepEqual(
      normalizeSettings({ promptMode: { default: "lean", byModel: { "ollama/q": "lean", "x/y": "full" } } }).promptMode,
      { default: "lean", byModel: { "ollama/q": "lean", "x/y": "full" } });
    for (const bad of ["lean", ["lean"], null, 7, { default: "LEAN" }, { default: "brief" }, { byModel: ["a"] }, { byModel: { "a/b": "fast" } }]) {
      const problems = [];
      assert.deepEqual(normalizeSettings({ promptMode: bad }, problems).promptMode, { default: "full", byModel: {} });
      assert.ok(problems.length >= 1, JSON.stringify(bad));
    }
    // one bad entry does not discard the good ones
    const p = [];
    assert.deepEqual(normalizeSettings({ promptMode: { byModel: { "a/b": "lean", "c/d": "nope" } } }, p).promptMode.byModel, { "a/b": "lean" });
    assert.match(p[0], /c\/d/);
    // loadSettings surfaces it
    const file = join(scratch, "prompt-mode.json");
    writeFileSync(file, JSON.stringify({ promptMode: { default: "brief" } }));
    assert.match(loadSettings(file).warnings[0], /promptMode\.default/);
  });

  it("timeoutMinutes: clamped to what setTimeout can hold, with a warning", () => {
    assert.equal(MAX_TIMEOUT_MINUTES, Math.floor((2 ** 31 - 1) / 60_000));
    const problems = [];
    assert.equal(normalizeSettings({ timeoutMinutes: 36000 }, problems).timeoutMinutes, MAX_TIMEOUT_MINUTES);
    assert.equal(problems.length, 1);
    assert.match(problems[0], /timeoutMinutes/);
  });

  it("a clamped timeoutMinutes says it was clamped; the prefix never claims a default for it", () => {
    const file = join(scratch, "prefix-clamp.json");
    writeFileSync(file, JSON.stringify({ timeoutMinutes: 36000, concurrency: 0 }));
    const prefix = settingsResultPrefix(loadSettings(file));
    assert.match(prefix, new RegExp(`timeoutMinutes 36000[^;]*clamped to the maximum \\(${MAX_TIMEOUT_MINUTES} minutes\\)`));
    assert.match(prefix, /concurrency[^;]*default 4 used/);
    assert.doesNotMatch(prefix, /default used for those parts/);
  });

  it("timeoutMinutes: a value in (0, 1) is invalid, not 'no timeout'", () => {
    const problems = [];
    assert.equal(normalizeSettings({ timeoutMinutes: 0.5 }, problems).timeoutMinutes, DEFAULT_SETTINGS.timeoutMinutes);
    assert.equal(problems.length, 1);
    assert.match(problems[0], /timeoutMinutes/);
  });

  it("every invalid numeric setting falls back to its default with a warning; valid ones, and 0 where allowed, do not warn", () => {
    const problems = [];
    const s = normalizeSettings({ concurrency: 0, maxParallelTasks: "9", sessionRetentionDays: -1, timeoutMinutes: "60" }, problems);
    assert.equal(s.concurrency, DEFAULT_SETTINGS.concurrency);
    assert.equal(s.maxParallelTasks, DEFAULT_SETTINGS.maxParallelTasks);
    assert.equal(s.sessionRetentionDays, DEFAULT_SETTINGS.sessionRetentionDays);
    assert.equal(s.timeoutMinutes, DEFAULT_SETTINGS.timeoutMinutes);
    assert.equal(problems.length, 4);
    for (const field of ["concurrency", "maxParallelTasks", "sessionRetentionDays", "timeoutMinutes"]) {
      assert.ok(problems.some((p) => p.startsWith(field)), field);
    }
    const quiet = [];
    normalizeSettings({ concurrency: 2, maxParallelTasks: 3, timeoutMinutes: 0, sessionRetentionDays: 0 }, quiet);
    assert.deepEqual(quiet, []);
    const file = join(scratch, "numeric-warn.json");
    writeFileSync(file, JSON.stringify({ concurrency: "2" }));
    const r = loadSettings(file);
    assert.equal(r.error, undefined);
    assert.match(r.warnings[0], /concurrency/);
  });

  it("invalid promptMode parts are non-fatal warnings, not an error", () => {
    const file = join(scratch, "prompt-mode-warn.json");
    writeFileSync(file, JSON.stringify({ tiers: { top: "x/y" }, promptMode: { default: "brief" } }));
    const r = loadSettings(file);
    assert.equal(r.error, undefined);
    assert.equal(r.warnings.length, 1);
    assert.deepEqual(r.settings.tiers, { top: "x/y" });
  });

  it("subagent result prefix: 'ignored' only for an unreadable file, warnings never claim it", () => {
    const bad = join(scratch, "prefix-bad.json");
    writeFileSync(bad, "{ nope");
    assert.match(settingsResultPrefix(loadSettings(bad)), /settings ignored/);
    const warnFile = join(scratch, "prefix-warn.json");
    writeFileSync(warnFile, JSON.stringify({ promptMode: { default: "brief" } }));
    const prefix = settingsResultPrefix(loadSettings(warnFile));
    assert.match(prefix, /promptMode\.default/);
    assert.doesNotMatch(prefix, /ignored/);
    assert.equal(settingsResultPrefix(loadSettings(join(scratch, "missing.json"))), "");
  });

  it("/subagent-models refuses only an unreadable file, not promptMode warnings", () => {
    const bad = join(scratch, "models-bad.json");
    writeFileSync(bad, "{ nope");
    assert.match(subagentModelsRefusal(bad, loadSettings(bad)), /Fix or delete it first/);
    const warnFile = join(scratch, "models-warn.json");
    writeFileSync(warnFile, JSON.stringify({ promptMode: { default: "brief" } }));
    assert.equal(subagentModelsRefusal(warnFile, loadSettings(warnFile)), undefined);
  });

  it("the tier names are cheap, mid, top", () => {
    assert.deepEqual([...TIERS], ["cheap", "mid", "top"]);
  });
});

describe("resolvePromptPolicy", () => {
  it("stored > env > byModel (exact) > default", () => {
    const pm = { default: "full", byModel: { "ollama/q": "lean" } };
    assert.deepEqual(resolvePromptPolicy({ env: {}, promptMode: pm }), { mode: "full", source: "default" });
    assert.deepEqual(resolvePromptPolicy({ env: {}, promptMode: pm, model: "ollama/q" }), { mode: "lean", source: "model" });
    assert.deepEqual(resolvePromptPolicy({ env: {}, promptMode: pm, model: "Ollama/Q" }), { mode: "full", source: "default" }); // exact match
    assert.deepEqual(resolvePromptPolicy({ env: { PI_SUBAGENT_PROMPT_MODE: "lean" }, promptMode: pm, model: "x/y" }), { mode: "lean", source: "env" });
    assert.deepEqual(resolvePromptPolicy({ env: {}, promptMode: { default: "lean", byModel: { "x/y": "full" } }, model: "x/y" }), { mode: "full", source: "model" });
    // resume: stored mode wins over env and over a changed byModel entry
    assert.deepEqual(resolvePromptPolicy({ env: { PI_SUBAGENT_PROMPT_MODE: "lean" }, promptMode: pm, model: "x/y", stored: "full" }), { mode: "full", source: "resume" });
    assert.deepEqual(resolvePromptPolicy({ env: {}, promptMode: pm, model: "ollama/q", stored: "full" }), { mode: "full", source: "resume" });
    // resume of a pre-change session (nothing stored) resolves afresh
    assert.deepEqual(resolvePromptPolicy({ env: {}, promptMode: pm, model: "ollama/q", stored: undefined }), { mode: "lean", source: "model" });
  });
});

describe("resolveModelChoice", () => {
  const parent = { parentModel: "ollama/big", parentThinking: "medium", tiers: { cheap: "ollama/small", top: "ollama/best" } };

  it("config-driven lean is prompt-only: without lean the parent model is inherited", () => {
    assert.deepEqual(resolveModelChoice({ parentModel: "ollama/q", tiers: {} }), { model: "ollama/q", thinking: undefined, source: "parent" });
  });

  it("inherits the parent model and its thinking level by default", () => {
    assert.deepEqual(resolveModelChoice(parent), { model: "ollama/big", thinking: "medium", source: "parent" });
  });

  it("maps a dispatch tier to its model, without the parent's thinking level", () => {
    assert.deepEqual(resolveModelChoice({ ...parent, requested: "cheap" }), { model: "ollama/small", thinking: undefined, source: "dispatch" });
  });

  it("an explicit provider/id passes through", () => {
    assert.equal(resolveModelChoice({ ...parent, requested: "other/model" }).model, "other/model");
  });

  it("an unset tier falls back to the parent model and says so", () => {
    const c = resolveModelChoice({ ...parent, requested: "mid" });
    assert.equal(c.model, "ollama/big");
    assert.equal(c.thinking, "medium", "it is the parent's model, so the parent's level applies");
    assert.match(c.note, /tier "mid" is not configured/);
  });

  it("dispatch beats agent; agent beats parent; explicit thinking always wins", () => {
    assert.equal(resolveModelChoice({ ...parent, requested: "top", agentModel: "cheap" }).model, "ollama/best");
    assert.equal(resolveModelChoice({ ...parent, agentModel: "cheap" }).model, "ollama/small");
    assert.equal(resolveModelChoice({ ...parent, agentModel: "cheap", agentThinking: "low" }).thinking, "low");
    assert.equal(resolveModelChoice({ ...parent, requestedThinking: "high", agentThinking: "low" }).thinking, "high");
  });

  it("lean mode without an explicit choice lets the child pick from settings.json", () => {
    assert.deepEqual(resolveModelChoice({ ...parent, lean: true }), { source: "child-default", thinking: undefined });
    assert.equal(resolveModelChoice({ ...parent, lean: true, requested: "top" }).model, "ollama/best");
  });

  it("with no parent model and nothing chosen, the child uses its default", () => {
    assert.equal(resolveModelChoice({ tiers: {} }).model, undefined);
    assert.equal(resolveModelChoice({ tiers: {} }).source, "child-default");
  });
});

// ---------------------------------------------------------------------------
// Runner, against a fake `pi`
// ---------------------------------------------------------------------------

describe("recordChildStart", () => {
  it("writes the child's meta when the run is still wanted", () => {
    let written = 0;
    recordChildStart(undefined, () => written++);
    recordChildStart(new AbortController().signal, () => written++);
    assert.equal(written, 2);
  });

  it("writes no meta for a child cancelled before it starts", () => {
    let written = 0;
    assert.throws(() => recordChildStart(AbortSignal.abort(), () => written++), /Subagent was aborted/);
    assert.equal(written, 0);
  });
});

describe("settleChildRun", () => {
  const harness = (recordUsage) => {
    const calls = { cleanup: 0, record: 0 };
    const opts = {
      cleanup: () => calls.cleanup++,
      recordUsage: () => {
        calls.record++;
        recordUsage();
      },
    };
    return { calls, opts };
  };
  const stale = () => {
    throw new Error("stale extension context");
  };

  it("returns the run's result and cleans up when recordUsage throws", async () => {
    const { calls, opts } = harness(stale);
    assert.equal(await settleChildRun(async () => "done", opts), "done");
    assert.deepEqual(calls, { cleanup: 1, record: 1 });
  });

  it("propagates the run's own error, not recordUsage's", async () => {
    const { calls, opts } = harness(stale);
    await assert.rejects(settleChildRun(async () => { throw new Error("Subagent was aborted"); }, opts), /aborted/);
    assert.deepEqual(calls, { cleanup: 1, record: 1 });
  });

  it("cleans up before recording usage", async () => {
    const order = [];
    await settleChildRun(async () => 1, { cleanup: () => order.push("cleanup"), recordUsage: () => order.push("record") });
    assert.deepEqual(order, ["cleanup", "record"]);
  });
});

function runFake(mode, over = {}) {
  const events = [];
  const promise = runChildProcess({
    command: process.execPath,
    args: [FAKE_PI, "--session-id", "fake-1", ...(over.args ?? [])],
    cwd: over.cwd ?? scratch,
    env: { ...process.env, FAKE_PI_MODE: mode, PI_SUPERPOWERS_CHILD: "1" },
    stdin: over.stdin ?? "Task: hello",
    signal: over.signal,
    timeoutMs: over.timeoutMs,
    killGraceMs: over.killGraceMs ?? 200,
    onEvent: (e) => events.push(e),
  });
  return promise.then((outcome) => {
    const c = new ChildEventCollector();
    for (const e of events) c.handle(e);
    return { outcome, events, c };
  });
}

describe("runChildProcess", () => {
  it("delivers the task on stdin and reads the JSON event stream", async () => {
    const { outcome, c } = await runFake("ok");
    assert.equal(outcome.exitCode, 0);
    assert.equal(c.sessionId, "fake-1");
    const report = JSON.parse(c.output);
    assert.equal(report.stdinHead, "Task: hello");
    assert.equal(report.child, "1", "children are marked so they skip the bootstrap");
    assert.equal(c.usage.turns, 2);
    assert.deepEqual(c.items[0], { type: "toolCall", name: "read", args: { path: "/x" } });
  });

  it("passes a task far larger than the 128 KiB argv limit", async () => {
    const big = `Task: ${"z".repeat(600 * 1024)}`;
    const { outcome, c } = await runFake("ok", { stdin: big });
    assert.equal(outcome.exitCode, 0);
    assert.equal(JSON.parse(c.output).stdinLength, big.length);
  });

  it("runs in the requested cwd", async () => {
    const dir = mkdtempSync(join(scratch, "cwd-"));
    const { c } = await runFake("ok", { cwd: dir });
    assert.equal(JSON.parse(c.output).cwd, dir);
  });

  it("returns every text part of a multi-part final message", async () => {
    const { c } = await runFake("multi-text");
    assert.equal(c.output, "part one\n\npart two");
  });

  it("does not split records on U+2028 / U+2029", async () => {
    const { c } = await runFake("unicode-sep");
    assert.equal(c.output, "line sep end");
  });

  it("reassembles records and multi-byte characters split across chunks", async () => {
    const { c } = await runFake("split-writes");
    assert.equal(c.output, "héllo wörld");
  });

  it("reports a model error through the stop reason (JSON mode still exits 0)", async () => {
    const { outcome, c } = await runFake("model-error");
    assert.equal(outcome.exitCode, 0);
    assert.equal(c.stopReason, "error");
    assert.equal(c.errorMessage, "provider exploded");
  });

  it("labels tool output when the child never answered", async () => {
    const { c } = await runFake("no-answer");
    assert.match(c.output, /ended without a final answer[\s\S]*tool says hi/);
  });

  it("keeps the exit code and stderr of a failing child", async () => {
    const { outcome } = await runFake("exit-code");
    assert.equal(outcome.exitCode, 3);
    assert.match(outcome.stderr, /boom on stderr/);
  });

  it("reports a spawn failure instead of swallowing it", async () => {
    const outcome = await runChildProcess({
      command: join(scratch, "no-such-binary"),
      args: [],
      cwd: scratch,
      env: process.env,
      stdin: "x",
      onEvent: () => {},
    });
    assert.match(outcome.spawnError, /ENOENT/);
  });

  it("times out a hung child", async () => {
    const { outcome } = await runFake("hang", { timeoutMs: 300 });
    assert.equal(outcome.timedOut, true);
    assert.equal(outcome.exitSignal, "SIGTERM");
  });

  it("a timeout beyond setTimeout's maximum does not kill the child at once", async () => {
    const { outcome } = await runFake("ok", { timeoutMs: 2_160_000_000 });
    assert.equal(outcome.timedOut, false);
    assert.equal(outcome.exitCode, 0);
  });

  it("escalates to SIGKILL when the child ignores SIGTERM", async () => {
    const { outcome } = await runFake("ignore-term", { timeoutMs: 300, killGraceMs: 300 });
    assert.equal(outcome.timedOut, true);
    assert.equal(outcome.exitSignal, "SIGKILL");
  });

  it("an aborted child still yields the usage of its completed turns", async () => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 400);
    const { outcome, c } = await runFake("turn-then-hang", { signal: ac.signal });
    assert.equal(outcome.aborted, true);
    assert.equal(c.usageRecords.length, 1);
  });

  it("does not start a child when cancellation arrives before spawn", async () => {
    const outcome = await runChildProcess({
      command: join(scratch, "no-such-binary"),
      args: [],
      cwd: scratch,
      env: process.env,
      stdin: "unused",
      signal: AbortSignal.abort(),
      onEvent: () => assert.fail("a cancelled child must not emit events"),
    });
    assert.equal(outcome.aborted, true);
    assert.equal(outcome.spawnError, undefined);
  });

  it("sends one SIGTERM when the timeout and an abort both fire", async () => {
    const log = join(scratch, "term-count.log");
    rmSync(log, { force: true });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 250);
    const events = [];
    const outcome = await runChildProcess({
      command: process.execPath,
      args: [FAKE_PI],
      cwd: scratch,
      env: { ...process.env, FAKE_PI_MODE: "count-term", FAKE_PI_TERM_LOG: log },
      stdin: "Task: hello",
      signal: ac.signal,
      timeoutMs: 100,
      killGraceMs: 600,
      onEvent: (e) => events.push(e),
    });
    assert.equal(outcome.timedOut, true);
    assert.equal(outcome.aborted, true);
    assert.equal(outcome.exitSignal, "SIGKILL");
    assert.equal(readFileSync(log, "utf8"), "TERM\n");
  });

  it("stops the child on abort", async () => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 200);
    const { outcome } = await runFake("hang", { signal: ac.signal });
    assert.equal(outcome.aborted, true);
    assert.notEqual(outcome.exitSignal, null);
  });
});

// ---------------------------------------------------------------------------
// Session store
// ---------------------------------------------------------------------------

describe("child session store", () => {
  const root = join(scratch, "sessions");

  it("keeps one directory per parent session, with safe names", () => {
    assert.equal(childSessionDir(root, "abc-123"), join(root, "abc-123"));
    assert.equal(childSessionDir(root, "../evil"), join(root, ".._evil"));
    assert.equal(childSessionDir(root, undefined), join(root, "no-parent-session"));
  });

  it("finds a child in the current parent's directory first, then in any other", () => {
    const mine = childSessionDir(root, "parent-a");
    const other = childSessionDir(root, "parent-b");
    writeChildMeta(mine, { id: "impl-1", agent: "implementer", cwd: "/w", createdAt: "t" });
    writeChildMeta(other, { id: "impl-2", agent: "reviewer", cwd: "/w", createdAt: "t" });
    assert.equal(findChildSession(root, mine, "impl-1").meta.agent, "implementer");
    const found = findChildSession(root, mine, "impl-2");
    assert.equal(found.dir, other);
    assert.equal(found.meta.agent, "reviewer");
    assert.equal(findChildSession(root, mine, "nope-1"), null);
    assert.equal(findChildSession(root, mine, "../parent-b/impl-2"), null, "ids cannot traverse directories");
  });

  it("stores the prompt mode chosen at first dispatch; older metas have none", () => {
    const dir = childSessionDir(root, "parent-pm");
    writeChildMeta(dir, { id: "pm-1", agent: "implementer", cwd: "/w", createdAt: "t", promptMode: "lean" });
    writeChildMeta(dir, { id: "pm-2", agent: "implementer", cwd: "/w", createdAt: "t" });
    assert.equal(findChildSession(root, dir, "pm-1").meta.promptMode, "lean");
    assert.equal(findChildSession(root, dir, "pm-2").meta.promptMode, undefined);
  });

  it("locates the child's transcript file", () => {
    const dir = childSessionDir(root, "parent-a");
    writeFileSync(join(dir, "2026-10-10T10-00-00-000Z_impl-1.jsonl"), "");
    assert.equal(findChildSessionFile(dir, "impl-1"), join(dir, "2026-10-10T10-00-00-000Z_impl-1.jsonl"));
    assert.equal(findChildSessionFile(dir, "impl-9"), undefined);
  });

  it("refuses to resume a child that has a meta file but never wrote a session (it exited before its first prompt)", () => {
    const dir = childSessionDir(root, "parent-resume-check");
    const meta = { id: "impl-early-exit", agent: "implementer", cwd: scratch, createdAt: "2026-01-01T00:00:00Z" };
    writeChildMeta(dir, meta);
    const refusal = childResumeRefusal({ dir, meta });
    assert.match(refusal, /impl-early-exit/);
    assert.match(refusal, /never started|no session/);
    assert.match(refusal, /fresh/);
    writeFileSync(join(dir, "2026-10-10T10-00-00-000Z_impl-early-exit.jsonl"), "{}\n");
    assert.equal(childResumeRefusal({ dir, meta }), undefined);
  });

  it("reports a child that is still running (or starting up) as running, not as never started", () => {
    const dir = childSessionDir(root, "parent-resume-running");
    const meta = { id: "impl-starting", agent: "implementer", cwd: scratch, createdAt: "2026-01-01T00:00:00Z" };
    writeChildMeta(dir, meta);
    const refusal = childResumeRefusal({ dir, meta }, { running: true });
    assert.match(refusal, /still running|already running/);
    assert.doesNotMatch(refusal, /never started/);
    assert.match(childResumeRefusal({ dir, meta }, { running: false }), /never started/);
  });

  it("explains a resume of a project agent hidden in a headless untrusted run instead of calling it gone", () => {
    const meta = { id: "rev-1", agent: "proj-reviewer", cwd: scratch, createdAt: "t" };
    const hidden = resumeAgentMissingMessage(meta, { projectAgentHidden: true, available: "a (user)" });
    assert.doesNotMatch(hidden, /no longer exists/);
    assert.match(hidden, /project agents are not loaded/i);
    assert.match(hidden, /headless/);
    assert.match(hidden, /trust/);
    const gone = resumeAgentMissingMessage(meta, { projectAgentHidden: false, available: "a (user)" });
    assert.match(gone, /"proj-reviewer" no longer exists/);
    assert.match(gone, /a \(user\)/);
  });

  it("prunes parent directories older than the retention period", () => {
    const pruneRoot = join(scratch, "prune");
    const oldDir = join(pruneRoot, "old");
    const newDir = join(pruneRoot, "new");
    mkdirSync(oldDir, { recursive: true });
    mkdirSync(newDir, { recursive: true });
    const now = Date.now();
    const twentyDaysAgo = (now - 20 * 86400000) / 1000;
    utimesSync(oldDir, twentyDaysAgo, twentyDaysAgo);
    assert.equal(pruneChildSessions(pruneRoot, 0, now), 0, "0 keeps everything");
    assert.equal(pruneChildSessions(pruneRoot, 14, now), 1);
    assert.deepEqual(readdirSync(pruneRoot), ["new"]);
  });

  it("a resume touches the parent directory, so a child in regular use is not pruned", () => {
    const pruneRoot = join(scratch, "prune-touch");
    const dir = join(pruneRoot, "parent");
    mkdirSync(dir, { recursive: true });
    const now = Date.now();
    const old = (now - 20 * 86400000) / 1000;
    utimesSync(dir, old, old);
    touchDir(dir, new Date(now));
    assert.equal(pruneChildSessions(pruneRoot, 14, now), 0);
  });
});

describe("runPool", () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  it("turns one task's error into that task's result and keeps every sibling's result", async () => {
    const log = [];
    const results = await runPool([0, 1, 2, 3], 2, async (n) => {
      log.push(`start ${n}`);
      if (n === 0) {
        await sleep(5);
        throw new Error("EACCES writeChildMeta");
      }
      await sleep(20);
      log.push(`end ${n}`);
      return { n, ok: true };
    }, { onError: (err, n) => ({ n, ok: false, error: err.message }) });
    log.push("returned");
    assert.deepEqual(results, [
      { n: 0, ok: false, error: "EACCES writeChildMeta" },
      { n: 1, ok: true },
      { n: 2, ok: true },
      { n: 3, ok: true },
    ]);
    assert.equal(log.at(-1), "returned", "nothing starts or ends after the pool returns");
  });

  it("on abort, starts nothing more, waits for running tasks, then rejects", async () => {
    const ac = new AbortController();
    const log = [];
    const run = runPool([0, 1, 2, 3], 2, async (n) => {
      log.push(`start ${n}`);
      if (n === 0) {
        await sleep(5);
        ac.abort();
        throw new Error("Subagent was aborted");
      }
      await sleep(20);
      log.push(`end ${n}`);
      return n;
    }, { signal: ac.signal, onError: () => assert.fail("an abort is not a task result") });
    await assert.rejects(run, /aborted/);
    log.push("rejected");
    assert.deepEqual(log, ["start 0", "start 1", "end 1", "rejected"]);
  });

  it("returns [] for no items", async () => {
    assert.deepEqual(await runPool([], 4, async () => 1, { onError: () => 0 }), []);
  });
});

describe("path helpers", () => {
  it("isPathInside: the directory itself and descendants, not siblings or parents", () => {
    assert.equal(isPathInside("/w/app", "/w/app"), true);
    assert.equal(isPathInside("/w/app/src/x", "/w/app"), true);
    assert.equal(isPathInside("/w/app-other", "/w/app"), false);
    assert.equal(isPathInside("/w", "/w/app"), false);
    assert.equal(isPathInside("/w/app/../elsewhere", "/w/app"), false);
  });

  it("childProjectTrusted: a cwd that leaves the trusted project through a symlink is not trusted", () => {
    const proj = join(scratch, "trust-proj");
    const other = join(scratch, "trust-other");
    mkdirSync(join(proj, "src"), { recursive: true });
    mkdirSync(other, { recursive: true });
    symlinkSync(other, join(proj, "vendored"));
    assert.equal(childProjectTrusted(true, join(proj, "src"), proj), true);
    assert.equal(childProjectTrusted(true, proj, proj), true);
    assert.equal(childProjectTrusted(false, join(proj, "src"), proj), false, "an untrusted parent passes no trust");
    assert.equal(childProjectTrusted(true, join(proj, "vendored"), proj), false, "the symlink resolves outside the project");
    assert.equal(childProjectTrusted(true, join(proj, "missing"), proj), false, "an unresolvable path is not trusted");
  });

  it("childProjectTrusted: a trusted project reached through a symlink still covers its own subdirectories", () => {
    const real = join(scratch, "trust-real");
    mkdirSync(join(real, "pkg"), { recursive: true });
    const link = join(scratch, "trust-link");
    symlinkSync(real, link);
    assert.equal(childProjectTrusted(true, join(link, "pkg"), link), true);
    assert.equal(childProjectTrusted(true, join(real, "pkg"), link), true);
  });

  it("isDirectory: false for files and missing paths", () => {
    assert.equal(isDirectory(scratch), true);
    const f = join(scratch, "plain-file");
    writeFileSync(f, "x");
    assert.equal(isDirectory(f), false);
    assert.equal(isDirectory(join(scratch, "missing")), false);
  });
});

describe("subagentCallOk", () => {
  const okRun = { exitCode: 0, stopReason: "stop" };
  const failedRun = { exitCode: 1, stopReason: "stop" };
  it("is true only when the call did not error and every child succeeded", () => {
    assert.equal(subagentCallOk([okRun, okRun], false), true);
  });
  it("is false when any parallel child failed, even if the call itself did not error", () => {
    assert.equal(subagentCallOk([okRun, failedRun], false), false);
    assert.equal(subagentCallOk([failedRun, failedRun], false), false);
  });
  it("is false for an errored call", () => {
    assert.equal(subagentCallOk([], true), false);
  });
  it("counts timeouts, spawn errors and aborted children as failed", () => {
    assert.equal(subagentCallOk([{ ...okRun, timedOut: true }], false), false);
    assert.equal(subagentCallOk([{ ...okRun, spawnError: "ENOENT" }], false), false);
    assert.equal(subagentCallOk([{ ...okRun, stopReason: "aborted" }], false), false);
  });
});
