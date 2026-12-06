# Live check of the Grok journal Chat (task T7)

Protocol for the verifier. Branch `feat/grok-journal-chat`, plan
`docs/plans/2026-12-05-grok-journal-chat-plan.md`, facts in `RESULT.md` next to this file.
Results go into the section "Results" at the end of this file.

## Part A. Suites and builds (no Grok CLI)

Run from the worktree root and keep the tail of each output:

- `core`, `protocol`, `host`, `desktop`: unit tests and builds; `desktop` typecheck.
- Host tests run as `env -u CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS PARLEY_GROK_BIN=/nonexistent/grok npx vitest run --passWithNoTests`
  in `packages/host`: without `PARLEY_GROK_BIN` they start the installed Grok binary (b-078).
- `packages/desktop/e2e/grok-build.spec.ts` only (after `pnpm --filter @parley/desktop build`).
- Known failures of this machine, not of the branch: core `launch.test.ts` cases that depend on
  `CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS`, core `session-index-incremental` (5 s timeout), host
  `providers.list` version probes without `PARLEY_GROK_BIN`, host `switchAgent` with
  `QwenSettingsError`, host `custom-providers.isolation` (ENOTEMPTY), `activity/terminal-link.test.ts`
  (one timeout under load). Anything else that fails is a finding: report it, do not fix it.

## Part B. Live run on the real Grok CLI

### Rules

1. Binary `~/.grok/bin/grok` (1.0.97 expected: record `grok --version`). Profile: the human's
   `~/.grok`, as Parley uses it (`GROK_HOME`). Never edit a file under `~/.grok` by hand.
2. **Never send Shift+Tab (`ESC [ Z`), Ctrl+O or a slash command.** Shift+Tab saves the mode into the
   human's `config.toml` (fact 15). Take `shasum -a 256 ~/.grok/config.toml` before the first launch
   and after the last one: the two must be equal. If they differ, stop and report.
3. Before and after: `ls -la ~/.grok` (top level only). Report every top-level file whose time changed.
4. Parley side: the host code of this branch with an isolated temporary `PARLEY_HOME`, started the
   way `packages/host/src/grok/journal-host.test.ts` starts it, with the real binary in place of
   the stub. Never connect to the human's running Parley and never use their Parley home.
5. Project folder for Grok: a new empty folder in your scratchpad (never a real project). It is not
   trusted, so the first launch shows the folder trust dialog: that is scenario L0. Answering `y`
   adds one entry to `~/.grok/trusted_folders.toml`: record it as a side effect.
6. Budget: **at most 6 model turns in total.** Every prompt asks for a one-line answer. Count the
   turns from `events.jsonl` (`turn_started`) and report the number. No retries that cost a turn:
   a scenario that fails is reported as failed with its evidence.
7. `permission_mode` is `"ask"` now, so a shell command with network access asks for permission.
8. At the end stop every process you started and check that no `grok` process of yours is left
   (`pgrep -fl grok`, compare with the list taken before).
9. The script of the run goes to `harness/live-host.mjs` (or `.test.ts` if the repository already
   has a convention for live tests behind an environment variable). It is not part of the suites.

### Scenarios

Record for each: pass / fail / not verified, the evidence (feed items by kind and text, bytes
written to the PTY, journal lines by type, screen frame as text), and the measured times.

| # | Turns | Scenario | Pass when |
|---|---|---|---|
| L0 | 0 | New session in the untrusted folder, no prompt. While the trust dialog is on screen: does the conversation directory exist, do `updates.jsonl` and `events.jsonl` exist, what does `grokMenu` return, is `ready` false. Then `y` as the human would type it. | Dialog recognized as `trust`; nothing typed by the host before `y`; after `y` the TUI reaches `ready` (record seconds from start). Record whether the journal exists during the dialog. |
| L0b | 0 | Same process: launch argv and `<conversation dir>/system_prompt.txt`. Raw PTY output of the start: does it contain a keyboard protocol switch (`ESC [ > … u`, `ESC [ = … u`, `ESC [ > 4 ; … m`) and `ESC [ ? 2004 h`. | argv has `--rules` followed by the layer; `system_prompt.txt` contains a line of the layer. Record the keyboard sequences found. |
| L1 | 1 | `pty.send` with `Reply with exactly: LIVE-1`. | Result `submitted`; the PTY got one bracketed paste and one Enter; the feed has exactly one prompt with this text, a text `LIVE-1` and a closed turn; activity went working then ended. Record send → prompt in feed, and turn end → turn closed in feed. |
| L2 | 1 | The same as a human in Terminal: raw input `Reply with exactly: LIVE-2` then `\r` through the PTY input path. | One prompt, one answer, one closed turn in the feed; `pty.send` is accepted again afterwards (`ready` true, no stuck draft). |
| L3 | 1 | `pty.send`: `Call the ask_user_question tool once: question "Pick one", options Red and Blue. After my answer reply with exactly the chosen word.` Then `feed.decide` choosing Blue. | A pending question card with two options, answerable; `feed.decide` writes exactly one byte, the digit shown on screen for Blue; the journal receipt closes the card with Blue; the turn ends with `Blue`. |
| L4 | 1 | `pty.send`: `Run exactly this shell command and then reply with exactly DONE: curl -sI https://example.com`. Then `feed.decide` allow once. | A pending permission card with options read from the screen; one key written; `permission_resolved` with an allow decision closes the card; the turn ends. If no prompt appears, report "not verified: auto-allowed" and the `permission_requested` / `permission_resolved` lines. |
| L5 | 1 | The same with `curl -sI https://example.org`, then `feed.decide` deny. | Record the key written, the `permission_resolved.decision` value, the screen frame 1 s after the key, whether the card closes as denied within 5 s and whether the turn ends by itself within 30 s. If the turn stays open, call `feed.interrupt` once and record the result. This scenario measures an unknown: any outcome is a result, as long as it is recorded exactly. |
| L6 | 1 | `pty.send`: `Count from 1 to 300, one number per line.` When the feed shows the turn working, `feed.interrupt`. | Exactly one `\x03` written; the turn closes as interrupted in the feed; the TUI is `ready` again. |
| L7 | 0 | Idle TUI: write a bracketed paste of 60 short lines into the PTY without Enter. Capture the frame and the result of `grokComposer`. Then one `\x03` and capture the frame again. | Record the composer shape (whole box on screen or not, a collapsed placeholder or the text), the `grokComposer` result, and what Ctrl+C did (cleared the text, showed a hint, exited). No pass or fail: these are measurements. |
| L8 | 0 | Stop the session through the host and start it again (resume). No prompt. | argv has `--resume <id>` and `--rules`; `system_prompt.txt` still contains the layer line; the feed after the resume has the same item ids for the earlier turns, no duplicates and no missing turn; `ready` turns true. |
| L9 | 0 | Idle TUI with an empty composer: one `\x03`. | Record the frame and whether the process is alive 2 s later. A measurement. |

### What to do with a failure

Do not change product code. Describe the failure with its evidence; the lead decides. A broken
harness is yours to fix.

## Part C. Documents

- `CHANGELOG.md`, section Unreleased, in English: replace the entry about Grok running in native
  Terminal while Chat is disabled with what the branch does (Chat and Terminal are two views of one
  native Grok process; what can be answered from Chat; what stays in Terminal; the session layer
  reaches Grok through `--rules`). Match the style of the neighbouring entries.
- This file: fill "Results". `RESULT.md`: move what the live run settled out of "Not verified".
- Commit the documents and the harness script. No push.

## Results

Verifier s-807, 2026-12-06, branch `feat/grok-journal-chat` at `1d824d1d5`, Grok `1.0.97 (945b2101f8a1)`, macOS arm64.
Raw material: `live-run/` (per-run `results.json` and `run.log`, paths rewritten); script `harness/live-host.mjs`.

### Part A. Suites and builds (no Grok CLI)

All green; none of the "known failures" of this machine showed up in this run.

| Check | Result |
|---|---|
| `@parley/core` test / build | 256 files, 7090 passed, 1 skipped / build exit 0 |
| `@parley/protocol` test / build | 27 files, 568 passed / build exit 0 |
| `@parley/host` test (`PARLEY_GROK_BIN=/nonexistent/grok`, no `CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS`) / build | 305 files passed, 6 skipped; 5853 tests passed, 17 skipped / build exit 0 |
| `@parley/desktop` test / typecheck / build | 558 files passed, 4 skipped; 11549 tests passed, 30 skipped / exit 0 / exit 0 |
| `e2e/grok-build.spec.ts` (after the desktop build) | 3 passed |

### Part B. Live run

Setup: the host of the branch (`packages/host/dist`) with its own `PARLEY_HOME`, the real `~/.grok/bin/grok`, the human's `~/.grok`
profile, a new empty project folder in the verifier's scratchpad. A `node-pty` wrapper logged every byte the host wrote to the PTY and
refused `ESC [ Z` and Ctrl+O (never triggered: no `FORBIDDEN` line in any timeline). No slash command was sent.

The run was split into attempts because of harness mistakes and findings (see the list under the table). Model turns are counted from
`events.jsonl` of the conversation (`turn_started`).

**Model turns spent: 7 against a budget of 6.** The seven prompts, in order: `LIVE-2` (L2, typed as a human), `LIVE-1` (L1b),
`Pick one` (L3), `Pick one` again (a duplicate of L3: my continuation script re-ran it, a mistake), `curl example.com` (L4),
`curl example.org` (L5), `Count from 1 to 300` (L6: the budget guard of my script checked after `pty.send` instead of before, so the
seventh prompt went out; it was cancelled by a Ctrl+C of the L7 step and gave no L6 measurement). The guard now checks first.

| # | Status | Evidence |
|---|---|---|
| L0 | **pass** | Dialog recognized: `grokMenu` kind `trust`, options `y` Yes, proceed / `n` No, quit, 3.6 s after create. During the dialog the conversation directory did not exist (no `events.jsonl`, no `updates.jsonl`), feed empty, activity `idle`, a `pty.send` probe got `busy` and wrote nothing, the host wrote 0 bytes before `y`. After `y` (human path, `pty.input`) the empty composer was on screen 0.11 s later (6.74 s from create); `events.jsonl` appeared 0.11 s after `y`. **`updates.jsonl` did not exist 10 s later (and not after 30 s in an earlier attempt): Grok 1.0.97 writes it with the first turn only, which contradicts fact 2 of `RESULT.md` for this launch form.** |
| L0b | **pass** | argv `--no-auto-update --leader-socket <sock> --session-id <uuid> --rules <4540 chars>`; `system_prompt.txt` (9878 bytes) contains the layer line `You are inside Parley; coordinate through the tools of the parley MCP server.`. Raw PTY output up to the first composer (7943 bytes): `ESC[?2004h` present; **no keyboard protocol switch**: no `ESC[>…u`, `ESC[=…u`, `ESC[<…u`, `ESC[?u`, `ESC[>4;…m`; also set: `?1004h`, `?1049h`, mouse `?1000h ?1002h ?1003h ?1006h`. |
| L1 | **fail** | `pty.send` answered `busy` 101 times in 25 s and wrote 0 bytes. Cause, read from the code: with `events.jsonl` present and `updates.jsonl` absent `createGrokJournal().read()` returns `missing` (`journal.ts:158`), the session never becomes `delivered`, `ready()` stays false. A Chat-first message in a new session without a start prompt cannot be sent. |
| L1b | **pass** | The same send after a first turn existed (resumed conversation, `updates.jsonl` present): `submitted` on the first try; PTY bytes: `ESC[200~Reply with exactly: LIVE-1ESC[201~` then `\r`, nothing else; one prompt with this text in the feed 0.196 s after the call returned; the turn closed in the feed 0.182 s after `turn_ended`; activity working, blocked, working, blocked, working, unseen (the two `blocked` spans are Parley tool dialogs, see finding 3). |
| L2 | **pass** / **not verified** | Raw `Reply with exactly: LIVE-2`, then `\r` through `pty.input` after `pty.attach`: one prompt (`grok:prompt:1`), the answer text `LIVE-2`, one closed turn; prompt in the feed 0.25 s after Enter, journal `turn_started` 80 ms after Enter. The turn waited 3 min 17 s for two Parley tool dialogs that I answered with key `3` by hand. **Not verified:** `pty.send` accepted again afterwards in the same process (the next send was L1b, after a resume); see finding 2 for what happened to sends after a digit typed into a dialog. |
| L3 | **pass** (twice) | Question card `Pick one` with options Red and Blue, `decisions: window`. `feed.decide` Blue returned `awaitingConfirmation`; the host wrote exactly one byte, `2` (the digit on screen for Blue); journal receipt `UserAnswered.answers[0].picked = ["Blue"]`; card `answered {"Pick one":"Blue"}`; the turn ended with text `Blue`. Decide to closed card: 2.74 s (turn 3). The second run is the accidental duplicate. |
| L4 | **pass** | Permission card for `run_terminal_command` with options read from the screen: `Always allow: curl -sI`, `Yes, proceed`, `No, reject`; `decisions: window`. `feed.decide` allow once: one byte `3`; `permission_resolved {decision: "allow", wait_ms: 1292}`; card closed 0.1 s after the decide; final text `DONE`. |
| L5 | **measured** | `feed.decide` deny wrote `4`. Journal: `permission_resolved {decision: "deny", wait_ms: 1277}`. Screen 1 s after the key: `◆ Rejected curl -sI https://example.org`, `Turn cancelled because a permission was denied in 2.9s.`, empty composer. The card closed as `denied` 1.0 s after the decide; the turn ended by itself (journal `turn_ended` outcome `cancelled`, feed turn item `interrupted: true`); `feed.interrupt` was not needed. |
| L6 | **not verified** | Budget. The prompt went out as the seventh turn (see above) and the interrupt path was never exercised; the turn was later cancelled by the Ctrl+C of L7, not by `feed.interrupt`. |
| L7 | **measured** | Idle TUI, bracketed paste of 60 lines (842 bytes), no Enter: the composer box shows `[Pasted: 60 lines]` and a preview overlay (first 3 and last 3 lines, `… (54 more lines)`, `paste again or double-click to expand`); the whole box is on screen; `grokComposer` returned `{empty: false}`. One Ctrl+C: `Input cleared · ctrl+z to undo`, composer empty again (`{empty: true}`), process alive. A first attempt during the seventh turn was discarded. |
| L9 | **measured** | One Ctrl+C on an idle empty composer: footer `Ctrl+c:press again to quit` 500 ms later; process alive 2 s later (a second Ctrl+C would quit). |
| L8 | **fail** (one sub-criterion) | `sessions.stop` then `sessions.resume`: argv `--resume 312d8d1f-… --rules <layer, byte-equal to the first>`; `system_prompt.txt` has the layer line before and after (same bytes; the file is rewritten on every resume, mtime changes); no duplicate ids, no missing turn; composer empty 0.8–1.0 s after the resume. **Item ids of the live feed are not all kept:** the 4 closed permission cards (`grok:journal:card:permission:…`) of the live feed are absent after the resume (37 items before, 33 after; run `r4`). Resume against a feed that was itself rebuilt (run `r5`) kept all ids. |

`ready` is not observable without a model turn, so for L0, L2, L6 and L8 it is inferred (empty composer, journal connected, no
open turn); the only direct evidence is `pty.send` being accepted or refused.

### Findings

1. **A new Grok session without a start prompt cannot take its first message from Chat** (L1): `updates.jsonl` appears with the first turn only.
2. **A digit typed in Terminal into a dialog the host does not recognize counts as an unsent draft** and keeps `pty.send` at `busy` until Enter, Ctrl+C or Ctrl+U (`draft.ts`; `pty-manager.ts:453` skips the draft only for a recognized menu). Seen after answering the Parley tool dialogs with `3`: all sends refused for 90 s (twice). Enter on the preselected row did not leave a draft.
3. **MCP tool dialogs `Allow (Parley) <Tool>?` are not recognized**: keys `2 Always allow`, `3 Yes`, `4 No, reject`, `5 Never allow`, no command body. The card is `permission` for `use_tool` without options, `decisions: terminal`. The session layer tells the agent to call `get_map` and `report`, so every turn of a Parley session stops on such a dialog until the human answers in Terminal.
4. About 4.5 s after a turn Grok showed a grey suggestion in the empty composer (`Tab/→:accept suggestion`); `grokComposer` counts it as text (`empty: false`). Observed once; it could not be separated from finding 2 in that run, and it was absent after the later turns.
5. The 4 closed permission cards of the live feed are not rebuilt after a resume (L8).
6. The L2 turn took 3 min 17 s only because of finding 3.

### Side effects on this machine

- `config.toml` sha256 before and after: `98bae1eac4af867b1a54a1e53a97d014224e090cfbf69c29ee7df9cac93f6dff`, equal. No `last-copy.txt` change.
- `~/.grok` top level, files whose time changed: `CHANGELOG.json`, `CHANGELOG.md`, `active_sessions.json`, `bundled/`, `experiments_remote.json`, `memtrace/`, `models_cache.json`, `sessions/`, `settings_cache.json`, `tip_cursor.json`, `trusted_folders.toml`, `upload_queue/`, `worktrees.db` (Grok's own refresh on start).
- `trusted_folders.toml`: 3 new entries (scratchpad folders `live/out/project`, `project-1796554030925`, `project-1796554071378`).
- `~/.grok/sessions/`: 3 new cwd directories with 4 conversation directories (0447e9f3…, d53d225f…, d3e93214…, 312d8d1f…); only the last one has turns.
- Processes: no `grok` process of mine left; `/tmp/parley-grok-*` removed by the host; the temporary Parley homes are in the scratchpad.

## Part D. Re-check after T8 (protocol)

Branch at `793db75ce` or later. The rules of Part B apply, with these changes:

- Budget: **at most 3 model turns.** The guard counts before every send; a send that would be the
  fourth turn is not made.
- Project folder: one of the folders already trusted by the first run (no new trust entries).
- Never press "Always allow" (key `2`) or "Never allow" (key `5`): they would write a rule into the
  human's Grok profile. Answer MCP tool dialogs with "allow once" only.
- Rebuild the host (`pnpm --filter @parley/host build`) before the run.

| # | Turns | Scenario | Pass when |
|---|---|---|---|
| D1 | 1 | New session without a start prompt in the trusted folder. Before any turn: is `pty.send` accepted. Then `pty.send` `Reply with exactly: RE-1`. Every `Allow (Parley) …?` dialog of the turn is answered with `feed.decide` allow once. | The first send is `submitted` on the first try; the feed shows the prompt, the answer `RE-1` and a closed turn. Each MCP dialog gives a pending permission card named after the MCP tool with options read from the screen and `decisions: window`; each `feed.decide` writes exactly one byte `3`; `permission_resolved allow` closes the card; nothing is typed in Terminal by hand. |
| D2 | 1 | After D1 wait up to 10 s for the suggestion (`Tab/→:accept suggestion`). Then `pty.send` `Reply with exactly: RE-2`. In this turn answer the first MCP dialog as a human in Terminal: raw `3` through the PTY input path (others with `feed.decide`). | The send is `submitted`; `user_message_chunk` holds exactly the sent text. Record whether the suggestion was on screen at the send and the frame right after the paste (does the footer keep `accept suggestion`). If no suggestion appeared in 10 s, send anyway and report "suggestion not observed". |
| D3 | 1 | `pty.send` `Count from 1 to 300, one number per line.` right after D2 ended. When the feed shows the turn working (answer an MCP dialog with `feed.decide` if one comes first), call `feed.interrupt` twice, 200 ms apart. | The send is accepted on the first try (no draft left by the `3` typed in D2). Exactly one `\x03` in the PTY bytes; the turn closes as interrupted in the feed; the process is alive and the composer is empty 3 s later. |
| D4 | 0 | Stop and resume through the host, no prompt. | No duplicate and no missing turn; `pty.send` would be accepted (composer empty, journal connected). Record how many closed permission cards the feed had before and has after: their absence after a resume is a known limit (plan T8, item 6), not a failure. |

Results go into "Results of the re-check" below.

### Results of the re-check

Verifier s-807, 2026-12-06, branch `feat/grok-journal-chat` at `fa621ef28` (T8 rework `793db75ce`), host rebuilt, Grok `1.0.97 (945b2101f8a1)`.
Script `harness/live-recheck.mjs` (D1-D3, one session, three turns) and `harness/live-recheck-d4.mjs` (D4: resume, no prompt); raw results in
`live-run/d-recheck/`. Project folder: the trusted `project-1796554071378` of the first run, no trust dialog, no new entry in `trusted_folders.toml`.

**Model turns spent: 3 of 3** (`turn_started` count in `events.jsonl`: 3). The guard counted before every `pty.send`; no fourth send was made.
PTY writes of the host and of the script, all of them: 3 bracketed pastes + 3 Enter, `3` four times (two Parley dialogs of D1, one of D2 by hand, one of D2 by
`feed.decide`), one `\x03`. The keys `2` and `5`, Shift+Tab, Ctrl+O and slash commands were never written (the guard threw on them; no `FORBIDDEN` line).

| # | Status | Evidence |
|---|---|---|
| D1 | **pass** | New session, trusted folder, no trust dialog. Composer visible 0.21 s after create; after 3 s of waiting the session directory held `events.jsonl`, `chat_history.jsonl` and no `updates.jsonl` (the T7 L1 situation). The first `pty.send` was `submitted` on the first try (paste at 6.42 s, Enter 150 ms later). Feed: one prompt `Reply with exactly: RE-1`, texts `I'll send that exact reply and hand the result back through Parley.` and `RE-1`, a closed turn. Two Parley dialogs, each a pending permission card with `decisions: window`: `parley__get_map` and `parley__report`, options from the screen `Always allow: (Parley) Get Map [allow_always]`, `Yes [allow_once]`, `No, reject [reject_once]` (same for Report). Each `feed.decide` allow wrote exactly one byte `3`; the card closed 0.11 s and 0.10 s later; the journal has 3 `permission_requested` and 3 `permission_resolved allow` (the third is `search_tool`, auto-allowed by Grok, `wait_ms` ~1). Nothing was typed by hand (0 human writes in D1). |
| D2 | **pass** | The suggestion did not appear within 10 s after D1 (**suggestion not observed**; frame before the send: empty composer, footer `Shift+Tab:mode │ Ctrl+x:shortcuts`). `pty.send` `Reply with exactly: RE-2` was `submitted` on the first try; `user_message_chunk` text equals the sent text byte for byte. Frames sampled every 40 ms around the send: empty composer; 125 ms after the call the pasted text was in the composer and the footer read `Enter:send │ Opt+Enter:newline │ Shift+Tab:mode │ Ctrl+x:shortcuts` (no `accept suggestion`); 40 ms later the composer was empty and `[stop]` was on screen. The first MCP dialog (`parley__get_map`) was answered as a human: raw `3` through `pty.input` (card closed 0.11 s later); the second (`parley__report`) with `feed.decide` allow, one byte `3`. |
| D3 | **FAIL** | Accepted on the first try right after D2 (no draft left by the `3` of D2). Both `feed.interrupt` calls returned `ok`; exactly one `\x03` reached the PTY (the second call wrote nothing). **But the turn never closed:** the interrupt came 1.7 s after the turn start while the TUI showed `Waiting for response… 1.6s` (no token yet; the feed showed `working` at once and the script waited 1.5 s as in the protocol). Grok cancelled the request and **put the prompt text back into the composer** (`❯ Count from 1 to 300, one number per line.`, footer `Enter:send`); the journal got no `turn_ended` and no `turn_completed`; the feed got no turn item (last items: `…, turn, prompt`, `decisions: terminal`) and stayed `working` for the 60 s that were watched; 3 s after the interrupt the composer was not empty. The process stayed alive. The mid-stream interrupt (after the first token) was **not** exercised: no turn left to try it. |
| D4 | **FAIL** (partly measured) | Done as stop at the end of the D1-D3 run and resume by a new host on the same `PARLEY_HOME` (no prompt): argv `--resume 9cb26830-… --rules <layer, equal to the first>`, `system_prompt.txt` has the layer line, same bytes. Feed before (last snapshot of the run) 17 items, 3 prompts, 2 turn items, 4 closed permission cards; after 14 items, the same 3 prompts, 3 turn items (the dangling third turn is now closed), no duplicate id, journal turns 3 before and after; closed permission cards after: 0 (the known limit, plan T8 item 6). **`pty.send` would not be accepted:** the resumed TUI shows `┃ Turn failed: Grok stopped before this turn finished (the agent process exited or was restarted). Committed tool results were kept.` above an empty composer box; `grokComposer` returns `undefined` because a `┃` row anywhere on screen counts as a dialog (`native-screen.ts:19`), so the host sees no composer; it stayed so for the whole 120 s of the first attempt and 6 s of the second. A resume without the dangling turn of D3 was not measured. |

### Findings of the re-check

1. **An interrupt before the first token leaves the turn open** (D3): Grok restores the prompt into the composer and writes no turn end; Chat stays `working`, the composer holds the text, `pty.send` is refused. T8's "one Ctrl+C per turn" held (one `\x03`).
2. **A `┃ Turn failed …` notice hides the composer from the host** (D4): `grokComposer` treats any `┃` row as a dialog, so a resume after finding 1 leaves Chat unable to send until the notice leaves the screen.
3. T8 fixes seen working on the real CLI: first send without `updates.jsonl` (D1), MCP dialogs as `window` cards with screen options and one-key answers (D1, D2), no draft after a hand-typed `3` in a recognized dialog (D3 send accepted). The grey suggestion could not be reproduced (not observed in 10 s after D1).

### Side effects of the re-check

- `~/.grok/config.toml` sha256 before and after: `98bae1eac4af867b1a54a1e53a97d014224e090cfbf69c29ee7df9cac93f6dff`, equal. `trusted_folders.toml` sha256 `14d776b4…70fd` before and after (35 lines, no new entry).
- `~/.grok/sessions/` gained one conversation directory, `9cb26830-96bc-443c-b0f3-dadf3f72d844`, in the cwd directory of the trusted folder; Grok's own refresh touched its usual top-level files.
- No `grok` or script process left; no `/tmp/parley-grok-*`; temporary Parley homes and raw timelines stay in the verifier's scratchpad.

## Part E. Second re-check after T9 (protocol)

Branch at `560222d74` or later. The rules of Parts B and D apply: at most **3 model turns**, the
guard counts before every send; a trusted folder; never keys `2` or `5` in a dialog, Shift+Tab,
Ctrl+O or a slash command; `config.toml` hash equal before and after; host rebuilt before the run.
MCP tool dialogs are answered with `feed.decide` allow once.

| # | Turns | Scenario | Pass when |
|---|---|---|---|
| E1 | 1 | New session, no start prompt. `pty.send` `Count from 1 to 300, one number per line.`; call `feed.interrupt` as soon as the journal shows `turn_started` (before the first token). | Exactly one interrupting `\x03`. Within 5 s the feed closes the turn as interrupted and activity leaves `working`. If the TUI put the prompt back into the composer, exactly one more `\x03` follows and only while the composer was not empty; 3 s later the composer is empty, the footer does not show `press again to quit`, the process is alive. Record every `\x03` with its time and the frame before it. |
| E2 | 1 | Right after E1: `pty.send` `Reply with exactly: RE-3`. | Accepted on the first try. The feed shows it as a new prompt with its own answer and a closed turn that is **not** interrupted (so the turn was closed by the journal, not by the abandon rule), separate from the interrupted turn of E1. Record `promptIndex` of both `user_message_chunk` records and `turn_number` of both `turn_started` events. |
| E3 | 1 | `pty.send` `Count from 1 to 300, one number per line.`; wait for `phase_changed` with `streaming_text` (or the first tool or text record), then `feed.interrupt`. | Exactly one `\x03`; the journal writes the end of the turn; the feed closes it as interrupted; the process is alive. Record the composer 3 s later (empty or not) and whether a second `\x03` was written. |
| E4 | 0 | `sessions.stop` and `sessions.resume` in the same host, no prompt. | No duplicate and no missing turn: three prompts, three closed turns (two interrupted). Record the frame after the resume; `grokComposer` finds the composer under any `┃` notice and it is empty; `grokTurnRunning` is false. |

Results go into "Results of the second re-check" below.

### Results of the second re-check

Verifier s-807, 2026-12-06, branch `feat/grok-journal-chat` at `dbd87b435` (T9 rework `560222d74`), host rebuilt, Grok `1.0.97 (945b2101f8a1)`.
Script `harness/live-recheck-e.mjs` (one run, one session, E1-E4); raw results in `live-run/e-recheck/`. Project folder: the trusted `project-1796554071378`, no trust
dialog, `trusted_folders.toml` unchanged.

**Model turns spent: 3 of 3** (`turn_started` count in `events.jsonl`: 3), the guard counted before every `pty.send`. PTY writes of the run, all of them: 3 bracketed
pastes + 3 Enter, key `3` three times (the Parley dialogs of E2 and E3, all by `feed.decide`), `\x03` three times (two in E1, one in E3). The keys `2` and `5`,
Shift+Tab, Ctrl+O and slash commands were never written; "press again to quit" was never on screen (a 30 ms screen sampler watched the whole run).

| # | Status | Evidence |
|---|---|---|
| E1 | **pass** | New session, first `pty.send` accepted on the first try. `feed.interrupt` was called 4 ms after the host showed the turn `working` and the journal had `turn_started`, `loop_started`, `phase_changed waiting_for_model` and no `first_token`. Two `\x03` in all: **#1 at 6.620 s**, frame 24 ms before: `⠙ Waiting for response… 0.1s … [stop]`, composer box empty, `Ctrl+c:cancel` (composer empty, turn running); **#2 at 8.304 s** (1.68 s later), frame 15 ms before: the turn is not running, the composer holds `❯ Count from 1 to 300, one number per line.` (the prompt the TUI put back), footer `Enter:send` (composer not empty, no draft). The feed closed the turn as interrupted 1.7 s after the interrupt (`turn:#2 interrupted: true`); activity left `working`. 3 s after the last `\x03`: composer empty, footer `Shift+Tab:mode │ Ctrl+x:shortcuts`, no `press again to quit`, process alive. The journal has no end for this turn (tail: `turn_started`, `phase_changed waiting_for_model`), so the close came from the screen rule. |
| E2 | **pass** | Right after E1, `pty.send` `Reply with exactly: RE-3` accepted on the first try (0 refusals). The feed has the new prompt, the answer `RE-3`, two Parley cards (`parley__get_map`, `parley__report`, `decisions: window`, each `feed.decide` wrote one byte `3`) and a turn item that is **not** interrupted; the E1 turn item before it is interrupted, so two separate turn items (1 → 2). The journal closed the E2 turn (`turn_ended completed`). No `\x03` after the send. **`promptIndex` of both `user_message_chunk` records is 0, and `turn_number` of both `turn_started` events is 0:** Grok did not count the abandoned E1 prompt, so these numbers cannot tell the two turns apart; the feed ids did (`grok:prompt:1`, `turn:#2`, …, `grok:prompt:6`, `turn:#8`; no duplicates). |
| E3 | **pass** | Accepted on the first try. The first MCP dialog (`get_map`) was answered by `feed.decide`; the interrupt came on `phase_changed streaming_text` (screen: the numbers 1…, `[stop]`). Exactly one `\x03` (frame before it: composer empty, turn running); no second one. Journal `turn_ended {outcome: cancelled, cancellation_context.trigger: ctrl_c}`; the feed closed the turn as interrupted 0.16 s later (`durationMs` 10951); process alive; 3 s later composer empty, `Turn cancelled by user in 10s.` above it, no `press again to quit`, `grokTurnRunning` false. |
| E4 | **FAIL** | `sessions.stop` + `sessions.resume` in the same host. Argv `--resume 96f323af-… --rules <layer, equal to the first>`; layer line in `system_prompt.txt`, same bytes. No duplicate id; three prompts and three turn items before and after; journal turns 3 before and after. After the resume the composer is empty and found by `grokComposer` (1.3 s), `grokTurnRunning` false, no `┃` row on screen (frame in `results.json`). **But only one of the two interrupted turns keeps its mark:** turn items before `[interrupted, plain, interrupted]`, after `[plain, plain, interrupted]`. The E1 turn, which the journal never closed, is rebuilt as an ordinary finished turn without an answer. Closed permission cards: 3 before, 0 after (the known limit, plan T8 item 6). |

### Findings of the second re-check

1. T9 works on the real CLI for the cases of D3/D4: an interrupt before the first token is closed by the screen rule (1.7 s), the returned prompt is erased by exactly one more `\x03` only on a non-empty composer, an interrupt after the first token needs one `\x03`, and the resumed TUI no longer hides the composer.
2. **A turn interrupted before its first token loses its `interrupted` mark after a stop and resume** (E4): the journal holds no end for it, the cold rebuild shows it as a finished turn. The prompt and the turn stay, nothing is duplicated.
3. Grok numbers the abandoned prompt 0 and the next one 0 as well (`promptIndex`, `turn_number`); the journal cannot tell an abandoned turn from the turn that follows it by these numbers.

### Side effects of the second re-check

- `~/.grok/config.toml` sha256 before and after: `98bae1eac4af867b1a54a1e53a97d014224e090cfbf69c29ee7df9cac93f6dff`, equal. `trusted_folders.toml` sha256 `14d776b4…70fd` before and after.
- `~/.grok/sessions/` gained one conversation directory, `96f323af-7f3f-4ac2-9b04-88079748f6fc`, in the cwd directory of the trusted folder; Grok's own refresh touched its usual top-level files.
- No `grok` or script process left; no `/tmp/parley-grok-*`; the temporary Parley home and raw timelines stay in the verifier's scratchpad.

