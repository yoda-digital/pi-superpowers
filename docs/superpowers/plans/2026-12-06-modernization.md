# Modernization (Pi 1.8, Superpowers 7.0.2) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Bring pi-superpowers 2.3.0 to Pi 1.8.0 and Superpowers 7.0.2, record subagent usage natively, make prompt mode configurable per model, and make CI notice upstream drift.

**Architecture:** No structural change. Pure logic stays in `extensions/lib/` (no runtime Pi imports, so `node --test` runs the shipped code); extension entry points do the Pi calls. Children stay isolated `pi` processes.

**Tech Stack:** TypeScript loaded by Pi (no build step), TypeBox 1.3 and `@earendil-works/pi-*` 1.8.0 as host-provided peers, Node >= 22.19 built-in test runner, bash scripts, GitHub Actions.

**Spec:** `docs/superpowers/specs/2026-12-06-modernization-design.md`

## Global Constraints

- Base is `origin/main` (`c0c75f4`); work on branch `feat/modernization-pi18-sp7`.
- Minimum Pi `1.8.0`; `engines.node` `>=22.19.0`.
- Host packages stay in `peerDependencies` with range `"*"`; never in `dependencies`.
- Never create a `node_modules` directory inside the package.
- `extensions/lib/**` has no runtime imports from Pi or TypeBox.
- No `any`, no weakening of `strict` in the typecheck.
- `skills/` is upstream text byte for byte; Pi-specific material lives in `references/*.md`.
- With no `subagents.json` prompt settings and no `PI_SUBAGENT_PROMPT_MODE`, prompt mode is `full`.
- Subagent usage must not be counted twice.
- No push, PR, publish, or change to the global Pi install. Pi 1.8.0 for checks lives at `/tmp/pi18` (`npm install -g --prefix /tmp/pi18 @earendil-works/pi-coding-agent@1.8.0 typescript`).
- `docs/` is gitignored: add files under it with `git add -f`.
- Typecheck command used throughout:
  `PATH=/tmp/pi18/bin:$PATH PI_PKG=/tmp/pi18/lib/node_modules/@earendil-works/pi-coding-agent npm run typecheck`
  (called **TYPECHECK-1.8** below). Passing output ends with `typecheck ok (1.8.0 declarations)`.

## Review Focus

1. `subagents.json` whose `promptMode` has the wrong shape (a string, an array, `null`, unknown mode names): ignored, reported through `loadSettings().error`, defaults apply. → Task 5.
2. A child assistant message without `provider`, `model` or a numeric `usage` (error turns, odd providers): no usage record, no throw. → Task 4.
3. A child that is aborted or times out after some turns: usage of the completed turns is still recorded. → Task 4.
4. Pi version strings the doctor may receive: `undefined`, `""`, `"1.8.0-beta.1"`, `"1.10.0"`, `"2.0.0"`. → Task 2.
5. Resuming a child session created before this change (meta has no `promptMode`), and one whose `byModel` entry changed since first dispatch. → Task 5.

## File Structure

| File | Change | Responsibility |
|---|---|---|
| `extensions/string-enum.ts` | create | Typed wrapper around pi-ai `StringEnum` |
| `extensions/subagent/index.ts`, `todo.ts`, `web.ts`, `ask.ts` | modify | Use the wrapper; usage and prompt-mode wiring (subagent) |
| `extensions/lib/doctor.ts` | modify | Pi version and prompt-mode lines |
| `extensions/lib/subagent-config.ts` | modify | `promptMode` settings, validation |
| `extensions/lib/subagent-child.ts` | modify | Prompt policy resolution, per-message usage records |
| `extensions/lib/subagent-run.ts` | modify | `promptMode` in child session meta |
| `extensions/superpowers.ts` | modify | Pass Pi version and prompt mode to the doctor |
| `skills/`, `UPSTREAM.json` | replace | Upstream v7.0.2 |
| `references/pi-tools.md`, `references/pi-sessions.md` | modify | 7.0.2 vocabulary |
| `scripts/sync-upstream.sh` | modify | `--check` mode |
| `.github/workflows/ci.yml` | modify | Matrix, schedule, drift job |
| `CHANGELOG.md` | create | Package changelog |
| `package.json`, `README.md` | modify | Metadata and docs |
| `docs/superpowers/notes/2026-12-06-pi18-verification.md` | create | What was checked on a real Pi 1.8, what is left to the owner |

---

### Task 1: Typecheck clean on Pi 1.8.0

Root cause: pi-ai 1.8 `StringEnum` returns a pi-schema `Schema<T>`; Pi's `ToolDefinition` infers parameters with TypeBox's `Static`, which yields `unknown` for it. The runtime schema is correct and must not change.

**Files:**
- Create: `extensions/string-enum.ts`
- Modify: `extensions/subagent/index.ts` (import at top; `:474`, `:496`), `extensions/todo.ts` (`:34`, `:37`, `:48`), `extensions/web.ts` (`:30-32`), `extensions/ask.ts` (`:72`)
- Test: `tests/integration.test.mjs`

**Interfaces:**
- Produces: `stringEnum<const T extends readonly string[]>(values: T, options?: { description?: string; default?: T[number] }): TUnsafe<T[number]>` exported from `extensions/string-enum.ts`.

- [ ] **Step 1: Confirm the failure.** Run TYPECHECK-1.8. Expected: 13 errors in `subagent/index.ts`, `todo.ts`, `web.ts`.

- [ ] **Step 2: Write the failing guard test** in `tests/integration.test.mjs`, new `describe("tool schemas")`:

```js
it("extensions build enum parameters through extensions/string-enum.ts only", () => {
  const offenders = listTsFiles(join(projectRoot, "extensions"))
    .filter((f) => !f.endsWith("string-enum.ts"))
    .filter((f) => /\bStringEnum\(/.test(readFileSync(f, "utf8")));
  assert.deepEqual(offenders, []);
});
```

`listTsFiles(dir)` is a small recursive helper in the test file. Run `npm test`; expected: this test fails listing four files.

- [ ] **Step 3: Implement `extensions/string-enum.ts`.** It calls pi-ai's `StringEnum(values, options)` and returns the same object typed as TypeBox's `TUnsafe<T[number]>` (`import type { TUnsafe } from "typebox"`). One cast at this boundary, with a comment naming the root cause above. No other behaviour.

- [ ] **Step 4: Replace every `StringEnum(` call** in the four extension files with `stringEnum(` and fix imports. Remove casts or `unknown` handling that this makes unnecessary; add none.

- [ ] **Step 5: Verify.** `npm test` → all pass (212). TYPECHECK-1.8 → `typecheck ok (1.8.0 declarations)`.

- [ ] **Step 6: Commit** — `fix: type enum tool parameters for Pi 1.8`

---

### Task 2: Doctor reports the Pi version

**Files:**
- Modify: `extensions/lib/doctor.ts`, `extensions/superpowers.ts`
- Test: `tests/recap-doctor.test.mjs`

**Interfaces:**
- Produces: `MIN_PI_VERSION = "1.8.0"`; `compareVersions(a: string, b: string): number` (negative, 0, positive; compares the numeric `major.minor.patch` prefix, ignores any `-suffix`); `DoctorInput.piVersion?: string`.

- [ ] **Step 1: Write failing tests** in `describe("buildDoctorReport")` and a new `describe("compareVersions")`:

```js
assert.ok(compareVersions("1.10.0", "1.8.0") > 0);
assert.ok(compareVersions("1.1.0", "1.8.0") < 0);
assert.equal(compareVersions("1.8.0", "1.8.0"), 0);
assert.equal(compareVersions("1.8.0-beta.1", "1.8.0"), 0);
assert.ok(compareVersions("2.0.0", "1.8.0") > 0);

// report lines, with `base` = a healthy DoctorInput
has(report({ ...base, piVersion: "1.8.0" }), "✓ Pi 1.8.0");
const old = buildDoctorReport({ ...base, piVersion: "1.1.0" });
assert.ok(old.lines.some((l) => l.startsWith("✗ Pi 1.1.0 is older than the required 1.8.0")));
assert.equal(old.problems, 1);
for (const v of [undefined, "", "garbage"]) {
  const r = buildDoctorReport({ ...base, piVersion: v });
  assert.ok(r.lines.some((l) => l.startsWith("! Pi version unknown")));
  assert.equal(r.problems, 0);
}
```

- [ ] **Step 2: Run** `npm test` → the new tests fail.

- [ ] **Step 3: Implement** in `doctor.ts`. The Pi line is the second line of the report, after the package line. The `✗` line ends with `— update Pi (pi update)`.

- [ ] **Step 4: Wire it** in `extensions/superpowers.ts`: read `VERSION` from the existing dynamic `import("@earendil-works/pi-coding-agent")` and pass it as `piVersion`.

- [ ] **Step 5: Verify.** `npm test` passes; TYPECHECK-1.8 passes.

- [ ] **Step 6: Commit** — `feat: /superpowers checks the Pi version`

---

### Task 3: Superpowers 7.0.2

**Files:**
- Replace: `skills/`, `UPSTREAM.json` (via script)
- Modify: `references/pi-tools.md`, `references/pi-sessions.md`, `README.md`
- Test: `tests/integration.test.mjs`

- [ ] **Step 1: Update the tests first** in `describe("skills")` and `describe("references/pi-tools.md")`:

```js
assert.equal(JSON.parse(read("UPSTREAM.json")).ref, "v7.0.2");
for (const f of [
  "skills/subagent-driven-development/references/fix-loop.md",
  "skills/subagent-driven-development/scripts/sdd-repo",
  "skills/writing-skills/references/bulletproofing.md",
]) assert.ok(existsSync(join(projectRoot, f)), f);
for (const f of [
  "skills/systematic-debugging/test-pressure-1.md",
  "skills/systematic-debugging/CREATION-LOG.md",
  "skills/writing-skills/persuasion-principles.md",
]) assert.ok(!existsSync(join(projectRoot, f)), f);
// helper scripts keep their executable bit
assert.ok(statSync(join(projectRoot, "skills/subagent-driven-development/scripts/task-brief")).mode & 0o100);
// mapping covers 7.0.2's helper conventions
assert.match(read("references/pi-tools.md"), /-C <dir>/);
```

Keep the existing 15-skill list assertion and the overlay-equality assertion. Change the test title to name v7.0.2. Run `npm test` → these fail.

- [ ] **Step 2: Sync.** `bash scripts/sync-upstream.sh v7.0.2` (a local clone works: `SUPERPOWERS_SRC=upstream-superpowers` after `git -C upstream-superpowers fetch --tags`). Expected output: `Synced 15 skills from obra/superpowers v7.0.2 (<commit>)`.

- [ ] **Step 3: Revise `references/pi-tools.md`.** Read the 7.0.2 `RELEASE-NOTES.md` sections for v7.0.1 and v7.0.2 and the changed skills, then:
  - Under **Skills**, replace the bundled-scripts sentence with: scripts are run by absolute path from the working tree, `bash <skill-dir>/scripts/<name>`; they act on the repository of the current directory; pass `-C <dir>` to act on another repository or worktree; never `cd` into the skill directory.
  - Add that a skill's `references/` files are read on demand with `read`, relative to the skill directory.
  - Check every row of the Subagents table against the wording 7.0.2 skills use (`Subagent (general-purpose):`, model-by-capability phrases, resume/fix-loop wording); fix any that no longer match.
  - Leave sections unaffected by 7.0.2 as they are.

- [ ] **Step 4: Revise `references/pi-sessions.md`** only where `skills/diagnosing-superpowers` 7.0.2 (`SKILL.md`, `references/session-discovery.md`) asks for something the guide does not cover. If nothing changed, leave the file and say so in the commit body.

- [ ] **Step 5: Re-run the sync** so the overlay copies the revised references into `skills/using-superpowers/references/` (the existing overlay-equality test enforces this).

- [ ] **Step 6: README.** Update the upstream version and anything the skill tree change invalidates.

- [ ] **Step 7: Verify.** `npm test` passes. `git status --short skills | wc -l` is non-zero and `git diff --stat` touches only `skills/`, `UPSTREAM.json`, `references/`, `README.md`, `tests/`.

- [ ] **Step 8: Commit** — `feat: vendor Superpowers v7.0.2`

---

### Task 4: Subagent usage through `pi.appendUsage()`

**Files:**
- Modify: `extensions/lib/subagent-child.ts` (`ChildEventCollector`), `extensions/subagent/index.ts` (`DispatchContext`, `runChild`, tool `execute`, remove `toPiUsage` at `:264-275` and its use at `:634`)
- Test: `tests/subagent.test.mjs`

**Interfaces:**
- Produces, in `subagent-child.ts`:
  `interface ChildUsageRecord { provider: string; model: string; usage: Record<string, unknown> }` and
  `ChildEventCollector.usageRecords: ChildUsageRecord[]` — one entry per assistant `message_end` whose `provider` and `model` are non-empty strings and whose `usage` is an object with finite numeric `input` and `output`. Other messages add nothing.
- Produces, in `index.ts`: `DispatchContext.recordUsage(agentName: string, records: ChildUsageRecord[]): void`.

- [ ] **Step 1: Write failing tests** in `describe("ChildEventCollector")`:

```js
it("keeps one usage record per assistant message, with its own provider and model", () => {
  const c = new ChildEventCollector();
  c.handle(assistantEnd({ provider: "a", model: "m1", usage: usage(10, 5, 0.01) }));
  c.handle(assistantEnd({ provider: "b", model: "m2", usage: usage(20, 7, 0.02) }));
  assert.deepEqual(c.usageRecords.map((r) => [r.provider, r.model, r.usage.input]), [["a", "m1", 10], ["b", "m2", 20]]);
});
it("records nothing for messages without provider, model or numeric usage", () => {
  const c = new ChildEventCollector();
  c.handle(assistantEnd({ model: "m", usage: usage(1, 1, 0) }));            // no provider
  c.handle(assistantEnd({ provider: "a", model: "m" }));                    // no usage
  c.handle(assistantEnd({ provider: "a", model: "m", usage: { input: "x", output: 1 } }));
  c.handle({ type: "message_end", message: { role: "toolResult", content: [] } });
  assert.deepEqual(c.usageRecords, []);
  assert.equal(c.usage.turns, 3);                                           // existing aggregate unchanged
});
```

and in `describe("runChildProcess")`, using the fake `pi` fixture's existing abort scenario (add a fixture mode if none emits an assistant message before hanging):

```js
it("an aborted child still yields the usage of its completed turns", async () => {
  // run fake-pi in a mode that emits one assistant message_end, then waits; abort it
  assert.equal(outcome.aborted, true);
  assert.equal(collector.usageRecords.length, 1);
});
```

`assistantEnd` and `usage` are local test helpers building `{ type: "message_end", message: { role: "assistant", content: [], ... } }` and `{ input, output, cacheRead: 0, cacheWrite: 0, totalTokens, cost: { total } }`.

- [ ] **Step 2: Run** `npm test` → new tests fail.

- [ ] **Step 3: Implement `usageRecords`** in `ChildEventCollector.handle`, storing the message's `usage` object as received.

- [ ] **Step 4: Wire the entry point.** In the tool's `execute`, build `recordUsage` so that each record becomes
  `pi.appendUsage({ kind: "subagent", provider, model, usage, note: agentName })`.
  In `runChild`, call `dc.recordUsage(agent.name, collector.usageRecords)` exactly once per child run, on every path that reaches the process (success, non-zero exit, timeout, abort) — a `finally` around the run. The `usage` value is typed as pi-ai's `Usage` at this call; that is the one cast, justified by the collector's validation.

- [ ] **Step 5: Remove double counting.** Delete `toPiUsage` and the `usage` property on the tool result. Keep `totalUsage` if the result footer still uses it.

- [ ] **Step 6: Verify.** `npm test` passes; TYPECHECK-1.8 passes; `grep -n "toPiUsage" -r extensions` prints nothing.

- [ ] **Step 7: Commit** — `feat: record subagent usage with pi.appendUsage`

---

### Task 5: Prompt mode per model

**Files:**
- Modify: `extensions/lib/subagent-config.ts`, `extensions/lib/subagent-child.ts`, `extensions/lib/subagent-run.ts` (`ChildSessionMeta`), `extensions/lib/doctor.ts`, `extensions/subagent/index.ts`, `extensions/superpowers.ts`, `README.md`
- Test: `tests/subagent.test.mjs`, `tests/recap-doctor.test.mjs`

**Interfaces:**
- `subagent-config.ts`:
  - `type PromptMode = "full" | "lean"` moves here; `subagent-child.ts` re-exports it.
  - `SubagentSettings.promptMode: { default: PromptMode; byModel: Record<string, PromptMode> }`; `DEFAULT_SETTINGS.promptMode = { default: "full", byModel: {} }`.
  - `normalizeSettings(raw: unknown, problems?: string[]): SubagentSettings` pushes one message per invalid `promptMode` part; `loadSettings` joins them into `error` (a parse failure still wins).
- `subagent-child.ts`:
  - `resolvePromptPolicy(input: { env: Record<string, string | undefined>; promptMode: SubagentSettings["promptMode"]; model?: string; stored?: PromptMode }): { mode: PromptMode; source: "resume" | "env" | "model" | "default" }`
    Precedence: `stored` → env `PI_SUBAGENT_PROMPT_MODE=lean` → `byModel[model]` (exact string) → `promptMode.default`.
  - `resolvePromptMode(env)` stays (env parsing only).
- `subagent-run.ts`: `ChildSessionMeta.promptMode?: PromptMode`.
- `doctor.ts`: `DoctorInput.promptMode?: { default: PromptMode; byModel: Record<string, PromptMode>; envLean: boolean }`.

- [ ] **Step 1: Write failing tests.**

`describe("settings")`:

```js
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
writeFileSync(file, JSON.stringify({ promptMode: { default: "brief" } }));
assert.match(loadSettings(file).error, /promptMode\.default/);
```

New `describe("resolvePromptPolicy")`:

```js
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
```

`describe("child session store")`: a meta written with `promptMode: "lean"` is read back with it; a meta file without the field reads back with `promptMode === undefined`.

`describe("resolveModelChoice")`: add the config-lean case — `lean` is not passed, so a parent on `ollama/q` with no dispatch or agent model resolves to `{ model: "ollama/q", source: "parent" }` (prompt-only semantics).

`describe("buildDoctorReport")`:

```js
has(report({ ...base, promptMode: { default: "full", byModel: {}, envLean: false } }), "✓ subagent prompt mode: full");
has(report({ ...base, promptMode: { default: "full", byModel: { "ollama/q": "lean" }, envLean: false } }), "✓ subagent prompt mode: full; lean for ollama/q");
has(report({ ...base, promptMode: { default: "full", byModel: {}, envLean: true } }), "! subagent prompt mode: lean for every model (PI_SUBAGENT_PROMPT_MODE=lean overrides subagents.json)");
```

- [ ] **Step 2: Run** `npm test` → new tests fail.

- [ ] **Step 3: Implement settings and policy** in `subagent-config.ts` and `subagent-child.ts` per the Interfaces block. Problem messages name the path, e.g. `promptMode.default must be "full" or "lean"`, `promptMode.byModel["c/d"] must be "full" or "lean"`.

- [ ] **Step 4: Persist the mode.** Add `promptMode` to `ChildSessionMeta`; write it at first dispatch; pass it through `ChildRequest.resume`.

- [ ] **Step 5: Rewire `runChild`** (`extensions/subagent/index.ts:356-370`, `:409-440`, `:597`) as two steps:
  1. `resolveModelChoice({ ..., lean: resolvePromptMode(process.env) === "lean" })` — only the environment variable keeps the wider `child-default` behaviour.
  2. `resolvePromptPolicy({ env: process.env, promptMode: dc.settings.promptMode, model: choice.model, stored: req.resume?.promptMode })` — its `mode` drives `shouldAppendSystemPrompt`, `buildChildArgs` and `buildChildTask`.
  Remove `DispatchContext.promptMode`.

- [ ] **Step 6: Doctor line.** Add it after the tiers line; wire `promptMode` from `loadSettings` and the env in `extensions/superpowers.ts`.

- [ ] **Step 7: README.** Rewrite the lean-mode section (`README.md:~200-212`) and the settings example (`:~161-173`): per-model `promptMode` first with the JSON block from the spec; then the environment variable as a global override that additionally lets the child pick its own default model; then a three-item checklist to try before `lean` on a local model (server-side context size, since Pi sends none to Ollama's `/v1` endpoint; the model's chat template / tool-call parser; `compat` flags in `models.json`). Update the troubleshooting line at `:~290`.

- [ ] **Step 8: Verify.** `npm test` passes; TYPECHECK-1.8 passes.

- [ ] **Step 9: Commit** — `feat: subagent prompt mode per model`

---

### Task 6: Metadata and changelog

**Files:**
- Create: `CHANGELOG.md`
- Modify: `package.json`, `README.md`
- Test: `tests/integration.test.mjs`

- [ ] **Step 1: Write failing tests** in `describe("package manifest")`:

```js
assert.equal(pkg.version, "2.4.0");
assert.equal(pkg.engines.node, ">=22.19.0");
assert.ok(pkg.files.includes("CHANGELOG.md"));
assert.match(read("CHANGELOG.md"), /^## \[2\.4\.0\] - \d{4}-\d{2}-\d{2}$/m);
assert.match(read("README.md"), /Pi (>=|≥) ?1\.8/);
```

- [ ] **Step 2: Run** `npm test` → fail.

- [ ] **Step 3: Write `CHANGELOG.md`.** Newest first. `## [2.4.0] - <today>` lists: requires Pi 1.8.0 and Node 22.19 (first line, marked as a requirement change); Superpowers v7.0.2; usage through `appendUsage`; per-model prompt mode; `/superpowers` Pi-version check; typed enum parameters. Then short `## [2.3.0]`, `## [2.2.0]`, `## [2.1.0]` entries taken from `git log` subjects (`c788651..c0c75f4`), three lines each at most.

- [ ] **Step 4: Update `package.json`** (version, engines, files) and the README requirements.

- [ ] **Step 5: Verify.** `npm test` passes.

- [ ] **Step 6: Commit** — `chore: 2.4.0 — changelog, Pi 1.8 and Node 22.19 floors`

---

### Task 7: CI notices drift

**Files:**
- Modify: `scripts/sync-upstream.sh`, `.github/workflows/ci.yml`, `package.json` (script `check-upstream`)
- Test: `tests/integration.test.mjs`

**Interfaces:**
- Produces: `bash scripts/sync-upstream.sh --check` — builds the vendored tree for the ref in `UPSTREAM.json` plus the `references/*.md` overlay in a temp dir and compares it with `skills/` (contents and executable bits). Exit 0 printing `skills match obra/superpowers <ref> (<commit>)`; exit 1 printing the differing paths. Writes nothing in the repo. Honours `SUPERPOWERS_SRC`.

- [ ] **Step 1: Write failing tests** in a new `describe("CI")`:

```js
const ci = read(".github/workflows/ci.yml");
assert.match(ci, /schedule:/);
assert.match(ci, /pi: \[\s*["']?1\.8\.0["']?,\s*["']?latest["']?\s*\]/);
assert.match(ci, /pi-coding-agent@\$\{\{ matrix\.pi \}\}/);
assert.match(ci, /sync-upstream\.sh --check/);
assert.equal(pkg.scripts["check-upstream"], "bash scripts/sync-upstream.sh --check");
```

- [ ] **Step 2: Run** `npm test` → fail.

- [ ] **Step 3: Implement `--check`** in `scripts/sync-upstream.sh`, sharing the fetch-and-overlay code with the write path. Compare with `diff -r` plus a comparison of the sorted lists of executable files.

- [ ] **Step 4: Verify the script both ways.**
  `SUPERPOWERS_SRC=upstream-superpowers bash scripts/sync-upstream.sh --check` → exit 0, `skills match obra/superpowers v7.0.2 (…)`.
  Then `echo x >> skills/brainstorming/SKILL.md` and rerun → exit 1 naming that file; `git checkout skills/brainstorming/SKILL.md`; `git status --short` clean.

- [ ] **Step 5: Update `ci.yml`.** Add `schedule: - cron: "17 5 * * 1"` under `on:`. Typecheck job: `strategy: { fail-fast: false, matrix: { pi: ["1.8.0", latest] } }`, installing `@earendil-works/pi-coding-agent@${{ matrix.pi }}`; keep the comment explaining why `latest` is tested. New job `upstream`: checkout, then `bash scripts/sync-upstream.sh --check`. Keep `permissions: contents: read`, the concurrency group and timeouts.

- [ ] **Step 6: Verify.** `npm test` passes. `python3 -c "import yaml,sys; yaml.safe_load(open('.github/workflows/ci.yml'))"` exits 0.

- [ ] **Step 7: Commit** — `ci: Pi version matrix, weekly run, upstream drift check`

---

### Task 8: Verification on a real Pi 1.8

Nothing here uses the global Pi or the owner's agent directory. `PI18=/tmp/pi18/bin/pi`; `export PI_CODING_AGENT_DIR="$(mktemp -d)"` for every command.

**Files:**
- Create: `docs/superpowers/notes/2026-12-06-pi18-verification.md`
- Modify: whatever the audit finds, each fix with a test in the owning test file

- [ ] **Step 1: Runtime audit.** For each item, read the Pi 1.8.0 source/docs (`/tmp/pi-v1.8.0`) and our code, and record in the notes file "affected: fix in <commit>" or "not affected: <one-line reason with file:line>":
  1. `before_agent_start` also fires for extension-triggered runs and its event is a union on `messageType` (1.2) — `extensions/superpowers.ts` handler and any other `before_agent_start` user.
  2. The session counts as busy while a run starts (1.2) — any `pi.sendMessage` / `pi.sendUserMessage` / `ctx.isIdle` use in `extensions/`.
  3. `SessionManager` default-directory change for new sessions (1.8) — child `--session-dir` / `--session-id`, `findChildSession`, resume.
  4. `render()` returns `readonly string[]` (1.6) — every component in `extensions/` that calls another component's `render()`.
  5. Tool-call arguments / tool-result details are JSON-typed with readonly arrays (0.86) — places that mutate them.

- [ ] **Step 2: Load check without credentials.** `$PI18 install "$PWD"` then `$PI18 list`. Expected: the package is listed and neither command prints an extension warning or error. Record the exact output in the notes. If loading extensions requires starting a session, record that and move the check to Step 4.

- [ ] **Step 3: Full local gate.** `npm test`; TYPECHECK-1.8; `npm run typecheck` with `PI_PKG` pointing at a `latest` install in another temp prefix; `SUPERPOWERS_SRC=upstream-superpowers npm run check-upstream`. Record the four results.

- [ ] **Step 4: Credentialed checks — only if the owner has authorized a provider and model for this.** Otherwise write them into the notes file as an owner checklist and mark each **not run**:
  - `/superpowers` reports no `✗` line and shows `✓ Pi 1.8.0`.
  - Bootstrap present in the system prompt on prompt 1 and prompt 2 of one session.
  - One `subagent` dispatch with default settings (full), one with `promptMode.byModel` set to `lean` for that model; the second child's prompt has the `[Role: …]` prefix and no appended system prompt.
  - `resume` of the first child works.
  - Footer session cost after a dispatch equals the parent's cost plus the child's cost shown in the tool result (no double count).
  - `npm run eval`.

- [ ] **Step 5: Commit** — `git add -f docs/superpowers/notes/2026-12-06-pi18-verification.md` plus any fixes — `docs: Pi 1.8 verification notes`

- [ ] **Step 6: Report.** State per spec goal (1–7) what was verified, with the command output that shows it, and what was not run and why. Do not push.
