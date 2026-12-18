# Changelog

## [2.4.4] - 2026-12-18

**Todo**
- A `todo` call that Pi rejects or does not run (invalid or truncated arguments, a response cut at the output token limit, an abort, a hook block, a throw) no longer crashes the TUI. Pi records such a call with empty details; the result renderer returned nothing for it, and Pi then failed at draw time with "Cannot read properties of undefined (reading 'render')". The row now shows Pi's message as an error.

## [2.4.3] - 2026-12-18

**Subagents**
- The recap of resumable subagents after compaction marks a child stopped by cancellation (`aborted`) as failed, by the same rule as the `subagent` result.

## [2.4.2] - 2026-12-18

Fixes from a full audit of the existing code.

**Todo**
- A failed `todo` call (for example invalid arguments from the model) no longer wipes the list on the next resume, branch switch or compaction, and no longer breaks every later `todo` call.

**Subagents**
- A malformed agent file (invalid YAML frontmatter) is skipped with a warning instead of breaking every dispatch.
- A model-chosen `cwd` reached through a symlink no longer inherits the parent's project trust; the check uses real paths.
- In a headless run of an untrusted project, project agents are not loaded, so they can neither run unconfirmed nor replace package agents. The result says which were skipped, and resume says why.
- In parallel mode, one task's error is that task's failed result. The other tasks' results and ids are kept, and no child is started after the call returns.
- A parallel call reports `ok: false` in its structured result when any task failed (it used to report `ok: true` whenever the call itself ran).
- `timeoutMinutes` is clamped to the largest value timers support (it used to kill every child after 1 ms). Invalid numeric settings are reported as warnings that say what was used.
- Resume refuses a subagent that never started instead of resuming into an empty session, and a child still starting reports "still running".
- Output over the cap is cut at a UTF-8 boundary with a visible `…[truncated N bytes]` marker, in linear time.
- A child killed by a signal says so.

**Web tools**
- Derived `web_watch` names include a short hash of the query, so different queries (including non-Latin ones) no longer share a baseline. Existing watches are migrated to the new name and keep their history.
- A watch called with a different query, or with a corrupt state file, moves the old file aside and says so, before any Tavily call. Only a missing file counts as a first run. State is written atomically.
- Concurrent calls on the same watch are serialised within one Pi process, without slowing the other tools in the turn. A queued call honours cancellation.
- A non-JSON, non-object or unreadable Tavily response raises an error naming the endpoint, not an "API error 200".
- An empty quoted key in `tavily.env` is a configuration error. `/web-key` writes the key atomically with mode 600.
- `/superpowers` reports a missing skills directory instead of throwing.

**ask_user**
- `recommended` points at the option the model meant when some labels are empty. Whitespace in labels is collapsed. An already-cancelled call never shows the card. Transcript previews no longer split emoji or overflow on wide text.

**Tooling**
- `npm run eval` tests this checkout, not the installed package, prints what it tests, handles a missing `pi`, and validates `--runs` and `--timeout-min`.
- `sync-upstream.sh` rejects unknown flags, takes at most one ref and verifies it before use.
- `typecheck.sh` prints the Pi it uses and fails clearly below 1.8.0.
- The CI upstream job sets up Node 22.

## [2.4.1] - 2026-12-06

- A subagent cancelled before its process starts is no longer spawned and then killed. If the cancel arrives while its prompt file is being written, it leaves no session record behind, so it no longer shows up as resumable.
- When a subagent's timeout and a cancel both fire, the child gets one SIGTERM instead of two, and no stray kill timer is left running.

## [2.4.0] - 2026-12-06

- **Requires Pi 1.8.0 and Node.js 22.19.** Older versions are no longer supported.
- Vendors Superpowers v7.0.2. The Pi tool mapping now covers its `-C <dir>` and absolute-path helper conventions.
- Subagent token usage is recorded with `pi.appendUsage`, so the footer, session stats and `/session` count it per provider and model. It is no longer returned on the tool result.
- Subagent prompt mode can be set per model in `~/.pi/agent/superpowers/subagents.json` (`promptMode.default`, `promptMode.byModel`) and is kept on resume. `PI_SUBAGENT_PROMPT_MODE=lean` still overrides it globally.
- `/superpowers` checks the Pi version and reports when it is below 1.8.0.
- Enum tool parameters are typed for Pi 1.8.
- CI runs the tests and the type check on pull requests and on `main`.
- CI type-checks against a Pi version matrix (1.8.0 and latest), runs weekly on a schedule, and checks for upstream drift (`npm run check-upstream`).

## [2.3.0] - 2026-10-10

- Multi-line paste in `ask_user` text fields.

## [2.2.0] - 2026-10-10

- `ask_user` renders as an interactive question card: number keys, arrows, multiple choice, "Something else" and notes.
- README section on asking questions.

## [2.1.0] - 2026-10-10

- Compaction recaps and tool contracts, so state survives compaction.
- `/superpowers` status command and skill-activation evals against a real Pi.
- `npm run typecheck` against the installed Pi; README rewritten to match the code.
