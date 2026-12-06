# Changelog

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
