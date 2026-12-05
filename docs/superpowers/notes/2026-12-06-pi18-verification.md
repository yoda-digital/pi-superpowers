# Pi 1.8 verification — 2026-12-06

Branch feat/modernization-pi18-sp7 at 49c18ed. Pi 1.8.0 at /tmp/pi18, source /tmp/pi-v1.8.0.
Every pi command ran with a fresh `PI_CODING_AGENT_DIR` (mktemp). Global Pi and ~/.pi untouched.

## Step 1 — Runtime audit

| # | Change | Result |
|---|--------|--------|
| 1 | `before_agent_start` fires for custom-message runs; event is a union on `messageType` (CHANGELOG.md:622) | not affected: `extensions/superpowers.ts:37-41` uses only `event.systemPromptOptions`, which is on the shared base (`src/core/extensions/types.ts:962-968`); the bootstrap belongs in the prompt for both kinds of run. No other `before_agent_start` handler in `extensions/`. |
| 2 | Session busy while a run starts (CHANGELOG.md:623) | not affected: only uses are `pi.sendMessage` without `triggerTurn` in `session_compact` (`extensions/todo.ts:237`, `extensions/subagent/index.ts:536`); no `sendUserMessage`, no `ctx.isIdle`. |
| 3 | `SessionManager.open` default directory for new sessions (CHANGELOG.md:16) | not affected: children always get explicit `--session-dir`/`--session-id` (`extensions/lib/subagent-child.ts:109`); `findChildSession`/`findChildSessionFile` read our own dirs (`extensions/lib/subagent-run.ts:188-224`); we never call `SessionManager.open` or `/new` in a child. |
| 4 | `render()` returns `readonly string[]` (CHANGELOG.md:185) | not affected: the only embedded render is `this.editor.render()` (`extensions/ask.ts:217`); pi-tui `Editor.render` still returns `string[]` (`packages/tui/src/components/editor.ts:527`) and `renderAsk` only reads `editorLines` (`extensions/lib/ask-view.ts:252,283`). Typecheck on 1.8 clean. |
| 5 | Tool args / details JSON-typed, readonly arrays (0.86) | not affected: tool args are copied, never mutated (`extensions/lib/subagent-child.ts:214-223` builds a new object); `params` only read (`extensions/todo.ts:260`). Typecheck on 1.8 clean. |

No fixes needed.

## Step 2 — Load check without credentials

```
$ pi --version
1.8.0
$ pi install "$PWD"
Installing /home/nalyk/gits/pi-superpowers...
Installed /home/nalyk/gits/pi-superpowers
exit=0
$ pi list
User packages:
  ../../home/nalyk/gits/pi-superpowers
    /home/nalyk/gits/pi-superpowers
exit=0
```

No warnings or errors. `pi list` does not load extension code, so extension loading
itself needs a session; it moves to the Step 4 checklist (`/superpowers` item).

## Step 3 — Full local gate

| Check | Result |
|---|---|
| `npm test` | tests 227, pass 227, fail 0, exit 0 |
| TYPECHECK-1.8 | `typecheck ok (1.8.0 declarations)`, exit 0 |
| typecheck vs `latest` (fresh prefix) | `latest` resolved to 1.8.0 on 2026-12-06; `typecheck ok (1.8.0 declarations)`, exit 0 |
| `SUPERPOWERS_SRC=upstream-superpowers npm run check-upstream` | `skills match obra/superpowers v7.0.2 (22f0b463e7a5e579904dd6211a520321035526f7)`, exit 0 |

## Step 4 — Owner checklist (no provider authorized; all **not run**)

- [ ] **not run** — `/superpowers` reports no `✗` line and shows `✓ Pi 1.8.0` (also proves the extensions load).
- [ ] **not run** — Bootstrap present in the system prompt on prompt 1 and prompt 2 of one session.
- [ ] **not run** — One `subagent` dispatch with default settings (full), one with `promptMode.byModel` set to `lean` for that model; the second child's prompt has the `[Role: …]` prefix and no appended system prompt.
- [ ] **not run** — `resume` of the first child works.
- [ ] **not run** — Footer session cost after a dispatch equals parent cost plus the child cost shown in the tool result (no double count).
- [ ] **not run** — `npm run eval`.
