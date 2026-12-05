# Modernization: Pi 1.8 and Superpowers 7.0.2

Date: 2026-12-06
Status: awaiting owner approval
Base: `origin/main` at `c0c75f4` (package 2.3.0)
Branch: `feat/modernization-pi18-sp7`

## Why this document replaces the 2026-12-05 draft

The first draft was written against local `main`, which turned out to be 42
unpublished commits (Phases 1–3: workflow engine, scanner, budget, usage,
gallery) on a line that diverged from `origin/main` on 2026-08-21. The
published line (17 commits, 2.3.0) is what the owner's Pi actually loads
(`~/.pi/agent/git/github.com/yoda-digital/pi-superpowers`). The owner
delegated the choice of base; `origin/main` was chosen because it is the
running, published, CI-covered code and already contains most of what the
first draft proposed. Local `main` is preserved as the local branch
`archive/phases-1-3`.

## Intent and why

Three things moved since the package was last touched (2026-10-23):

1. Pi went from 1.1 to 1.8.0.
2. Superpowers went from 7.0.0 (vendored) to 7.0.2.
3. The libraries Pi supplies to extensions moved with it.

The owner wants the package current on all three, and wants home-grown
plumbing replaced by native Pi features where they now exist, without
re-architecting.

## Current state, measured on the base

- `npm test`: 211 pass, 0 fail.
- `npm run typecheck` against Pi 1.8.0 (installed to a temp prefix):
  **13 errors** in `extensions/subagent/index.ts`, `extensions/todo.ts`,
  `extensions/web.ts`. Cause: `StringEnum` from `@earendil-works/pi-ai` now
  returns a `@earendil-works/pi-schema` `Schema<T>`; inside a TypeBox
  `Type.Object`, the static type of those properties becomes `unknown`.
- CI's typecheck job installs the latest Pi on purpose. Its last run
  (2026-10-23) passed; it has not run since, so the breakage is invisible.
- `skills/` is upstream v7.0.0 (`UPSTREAM.json`); 7.0.2 changes 16 files,
  adds `subagent-driven-development/references/` and `scripts/sdd-repo`,
  and moves or drops files under `writing-skills/` and
  `systematic-debugging/`.
- Already in place on this base, so not part of this work: bootstrap in
  the system prompt on every run (`before_agent_start` section), skills
  registered by manifest only, agents loaded from the package,
  `general-purpose` agent, configurable model tiers
  (`~/.pi/agent/superpowers/subagents.json`), per-dispatch `model` and
  `thinking`, agent bodies sent via `--append-system-prompt`, correct
  SIGTERM→SIGKILL escalation, tests that import shipped code,
  `peerDependencies: "*"`, pinned upstream sync script, CI.
- Not verified: behaviour on a real Pi 1.8 process. The test suite drives a
  fake `pi` (`tests/fixtures/fake-pi.mjs`).

## Goals

1. Typecheck clean and tests green against Pi 1.8.0, and against the
   latest Pi.
2. `skills/` is upstream v7.0.2 byte for byte (plus the existing overlay of
   `references/*.md`), with the Pi tool mapping updated for what 7.0.2
   changed.
3. Subagent usage recorded through `pi.appendUsage()` (Pi 1.8), so the
   native footer, session stats and `/session` per-model breakdown count
   it with the right provider and model.
4. Prompt mode (`full` / `lean`) selectable per model in `subagents.json`,
   not only process-wide through an environment variable.
5. A package changelog Pi can show after updates; version and engine
   metadata that match reality.
6. CI that notices upstream drift without waiting for a push.
7. Verified on a real Pi 1.8, not only against the fake.

## Non-goals

- Porting Phases 1–3 from `archive/phases-1-3` (workflow engine, review
  verdict contract, scanner, budget, usage dashboard, gallery). That is a
  separate project with its own design; nothing here depends on it.
- `feat/self-contained-runtime` (a September spec for an SDK-based
  executor). Untouched.
- Re-architecture: children stay isolated `pi` processes.
- Supporting Pi older than 1.8.
- Editing skill text. Pi-specific guidance stays in `references/`.

## Anti-goals

- Changing subagent behaviour on a machine that has no `subagents.json`
  prompt settings and no `PI_SUBAGENT_PROMPT_MODE`. Today that means
  `full`; it must still mean `full`.
- Counting subagent usage twice.
- A `node_modules` directory inside the package (it would bypass Pi's
  module mapping; `scripts/typecheck.sh` exists to avoid exactly that).

## Constraints

- Host packages are peers with range `"*"` (Pi `docs/packages.md`); a peer
  range cannot enforce a minimum version.
- Modules under `extensions/lib/` have no runtime imports from Pi so tests
  run the real code. Keep that property.
- No push, publish, PR, or change to the owner's global Pi (currently
  1.1.0) without explicit authorization.

## Approaches considered

**A. Compatibility only**: fix the typecheck, sync skills. Cheapest;
leaves usage accounting on the older aggregate path and prompt mode as a
process-wide switch.

**B. Compatibility plus the native features that fit** (chosen by the
owner): A, plus `appendUsage`, per-model prompt mode, package changelog,
drift-aware CI.

**C. B plus re-architecture** onto virtual models or in-process codemode
subagents. Deferred; each needs its own spike.

A second engineer (Codex CLI, read-only, four rounds with web research)
reviewed the hypotheses. That review ran against local `main`; its
findings about Pi 1.8 and Superpowers 7.0.2 carry over, its findings about
our code were re-checked on this base. What survives:

- Per-model prompt policy belongs in configuration, not in agent
  frontmatter and not keyed on tier (the same agent runs on different
  models; tiers are not a compatibility signal).
- `pi.appendUsage()` must be called per child assistant message with that
  message's own provider/model/usage, not from an aggregate.
- `registerToolRenderer` and explicit `blockedKind` add nothing here.
- The August 2026 report that long prompts break Qwen tool calling on
  Ollama was one manual test that changed two variables; its cause was
  never isolated. `lean` stays as a documented workaround, not a claim
  about any model.

## Design

### 1. Pi 1.8 compatibility

- Make `npm run typecheck` pass against 1.8.0. The fix must keep the
  JSON Schema sent to the model unchanged for the enum parameters
  (`{ type: "string", enum: [...] }`, which is why `StringEnum` is used)
  and restore precise parameter types in `execute()`. How (typing through
  `pi-schema`'s `Static`, narrowing at the boundary, or another schema
  construction) is the builder's call; no `any`, no weakening of
  `strict`.
- `scripts/typecheck.sh` keeps working with `PI_PKG` so a pinned version
  can be checked without touching the global install.
- Review against the 0.84→1.8 breaking-change list for runtime (not
  type-level) effects on code the fake `pi` cannot exercise:
  `before_agent_start` now also fires for extension-triggered runs and its
  event is a union (1.2); session busy semantics (1.2); `SessionManager`
  default-directory change for new sessions (1.8) versus our child
  `--session-dir/--session-id` and `resume`; `render()` returning
  `readonly string[]` (1.6). Fix what is affected; record what was checked
  and found unaffected.
- `engines.node` to `>=22.19.0` (Pi 1.8's own floor).
- `/superpowers` (doctor report) states the running Pi version and flags
  anything below 1.8.0 as a problem.

### 2. Superpowers 7.0.2

- `bash scripts/sync-upstream.sh v7.0.2`; `UPSTREAM.json` moves to the
  7.0.2 commit.
- Update tests that encode the 7.0.0 tree (e.g. the skill list and file
  expectations in `tests/integration.test.mjs`).
- Revise `references/pi-tools.md` and `references/pi-sessions.md` for what
  7.0.2 changed, at minimum: SDD and executing-plans helpers now act on the
  current repository and take `-C DIR`, and skills call them by absolute
  path; SDD moved its fix-loop, final-review and related guidance into
  `references/` read on demand; brainstorming's builder check and
  first-message behaviour. Check each mapping row still matches the
  wording 7.0.2 skills use.
- README: upstream version, skill list.

### 3. Usage through `pi.appendUsage()`

- For every child run, including failed, timed-out and aborted ones,
  append one usage record per child assistant message:
  `kind: "subagent"`, that message's `provider`, `model`, `usage`, and
  `note: <agent name>`.
- Stop returning aggregated `usage` on the tool result
  (`toPiUsage`, `extensions/subagent/index.ts:264-275,634`) so nothing is
  counted twice. Verify on a real Pi 1.8 that the footer total equals the
  sum of the children's costs.
- The per-result usage line shown in the tool output stays.
- The collector lives in `extensions/lib/` and stays Pi-free; the
  `appendUsage` call is made from the extension entry point.

### 4. Prompt mode per model

- `subagents.json` gains an optional block:

  ```json
  { "promptMode": { "default": "full", "byModel": { "provider/model-id": "lean" } } }
  ```

- Resolution, highest first: `PI_SUBAGENT_PROMPT_MODE` if set (existing
  behaviour, now documented as a global override) → `byModel` entry for
  the model the child will run → `promptMode.default` → `full`.
- Config-driven `lean` is **prompt-only** (author's call): it drops the
  agent body and adds the role prefix, and nothing else. Model and
  thinking are resolved exactly as in `full`, so the entry applies to the
  model it is keyed on. The environment variable keeps today's wider
  meaning (prompt change plus `child-default` model resolution,
  `subagent-config.ts:163-175`) for backward compatibility; the README
  states the difference. Resolution is therefore two steps: resolve the
  model without `lean`, then look up the mode.
- The lookup key is the resolved `ModelChoice.model`, matched as an exact
  string against the `provider/id` passed to `--model` (author's call; no
  canonicalisation, `extensions/lib/` stays Pi-free). `/superpowers` lists
  the `byModel` entries so a misspelt key is visible. When the choice is
  `child-default` (no model known before spawn), `default` applies.
- Resume (author's call): the mode chosen at first dispatch is stored in
  the child's session meta and reused on every `resume`, so a child never
  flips mode mid-session. Sessions created before this change have no
  stored mode and are resolved afresh, as today.
- Invalid values are ignored with the same `error` reporting
  `loadSettings` already uses.
- `/superpowers` reports the effective default and any per-model entries;
  `/subagent-models` is unchanged unless extending it is trivial
  (builder's call).
- README "lean mode" section rewritten: per-model first, env override
  second, and a short local-model checklist before reaching for `lean`
  (server-side context size — Pi does not send one to Ollama's `/v1`
  endpoint; chat template/tool-call parser; `compat` flags in
  `models.json`).

### 5. Package metadata and changelog

- `CHANGELOG.md` at the package root in Pi's heading format, with entries
  for this release and a brief back-fill for 2.1–2.3 from git history. No
  manifest key needed (root `CHANGELOG.md` is Pi's default).
- Version `2.4.0` (additive; minimum-Pi bump noted prominently). Add
  `CHANGELOG.md` to `files`.
- README requirements: Pi >= 1.8.0, Node >= 22.19.

### 6. CI

- Typecheck job becomes a matrix: Pi `1.8.0` (the documented minimum) and
  `latest`.
- Add a weekly `schedule` trigger so a new Pi release that breaks the
  package turns CI red without a push.
- Add a check that `skills/` equals upstream at the commit in
  `UPSTREAM.json` plus the `references/*.md` overlay (run the sync into a
  temp dir and diff). Whether it also reports a newer upstream tag as a
  non-failing notice is the builder's call.

### 7. Real-Pi verification

Done with a Pi 1.8.0 installed to a temporary prefix, never the global
install, and an isolated agent directory unless the owner authorizes using
their credentials:

- Extensions load on 1.8.0 with no warnings; `/superpowers` reports no
  problems.
- With a model available: bootstrap present on the first and second
  prompt; one `subagent` dispatch in `full` and one in `lean`; `resume`
  of a child session; footer cost matches the child's cost.
- `npm run eval` (skill-activation evals) after the 7.0.2 sync.

Anything here that needs model credentials and is not authorized is
handed to the owner as a checklist and reported as not run.

## Rejected adoptions

- `pi.registerToolRenderer()`: our tools register with their extension.
- Explicit `blockedKind`: Pi's confirm dialogs already default to
  `"permission"`.
- Per-call prompt-mode parameter: template dispatches already go to the
  body-light `general-purpose` agent; a second knob per call is not
  needed.
- Renaming tiers or restricting per-dispatch `model` to tiers: existing
  public behaviour, left alone.

## Left to the builder

The typing fix technique; test organisation; exact doctor and README
wording; CI action versions; changelog back-fill depth; whether
`/subagent-models` edits prompt mode.

## Owner-only

- Push, PR, release.
- Upgrading the global Pi to 1.8 (the published 2.4.0 will require it).
- Credentials for the real-Pi checks; the Ollama endpoint was unreachable
  on 2026-12-06 (Cloudflare 1033), so nothing was tested on Qwen.
- Publishing `archive/phases-1-3` to the remote as a backup: its 42
  commits exist only on this machine.
- Whether Phases 1–3 get ported onto this base later.

## Evidence base

- This repo at `origin/main` `c0c75f4`: test run and typecheck run on
  2026-12-06.
- Pi v1.8.0 source, docs and changelog at tag `v1.8.0`; npm package
  `@earendil-works/pi-coding-agent@1.8.0`.
- obra/superpowers v7.0.2 release notes and `skills/`.
- Ollama FAQ and OpenAI-compatibility docs; Ollama issues #14493, #16686;
  Pi issue #10741. None establishes the cause of the August failure.
