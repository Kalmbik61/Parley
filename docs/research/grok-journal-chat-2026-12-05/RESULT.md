# Grok Chat without leader mode: the TUI journal is enough

Live probes of the installed CLI, 2026-12-05, `grok 1.0.97 (945b2101f8a1)`, macOS arm64, the
human's signed-in profile (`~/.grok`), a throwaway project folder. No product code was changed.
Probed by s-796 (lead). Cost: 12 short model turns on the SuperGrok subscription; money not measured.

## Question

xAI turned leader mode off remotely (`leader_mode: false` in the signed settings payload), so the
0.42.0 shared Chat + Terminal (TUI leader socket + ACP subscriber) cannot start. Can Parley still
show Chat for the one native TUI process, the way it does for Codex, Qwen and Kimi?

## Answer

Yes. The TUI persists the whole conversation as an append-only ACP update stream while it runs,
and it accepts prompts and dialog answers as ordinary keyboard input. Chat can read the journal
and type into the PTY; no leader socket and no ACP connection are needed.

## Measured facts

| # | Fact | Evidence |
|---|------|----------|
| 1 | Leader mode is still off: with `--leader-socket <path>` the TUI never creates the socket during a 21 s run with two finished turns. | `harness/probe.mjs` run, "leader socket never appeared" |
| 2 | The TUI writes `<GROK_HOME>/sessions/<encodeURIComponent(cwd)>/<session id>/updates.jsonl` and `events.jsonl`. `--session-id <uuid>` names the directory. The directory and both files existed before the first turn in the probes; **live check T7 (fact 22) found a launch form where `updates.jsonl` appears only with the first turn.** | `journals/*`, CLI README "Session Persistence" |
| 3 | Each `updates.jsonl` line is `{timestamp, timestamp_us, method, params: {sessionId, update, _meta}}`, the same `session/update` notification an ACP client receives. `turn_completed` and `hook_execution` arrive with method `_x.ai/session/update`. | `journals/two-turns/updates.jsonl` |
| 4 | Records land while the turn runs: `user_message_chunk` 170-260 ms after the turn starts, `turn_completed` about 20 ms after it ends, tool calls within 30-130 ms. | `journals/two-turns` timestamps vs `events.jsonl` |
| 5 | Text is written per finished block, not per token: one `agent_message_chunk` / `agent_thought_chunk` per block. A cancelled turn still flushes the partial block. | `journals/paste-cancel/updates.jsonl` |
| 6 | Text typed into the PTY plus Enter starts a turn; the exact text comes back as `user_message_chunk`. The TUI enables bracketed paste (`CSI ?2004h` at startup); a multi-line paste arrives verbatim with its newline. | `journals/paste-cancel`, `screens/pasted-multiline.txt` |
| 7 | A positional `[PROMPT]` argument starts the first turn. In an untrusted folder the TUI first shows a folder-trust dialog (`y` / `n`); the prompt runs after `y`. | `screens/folder-trust.txt`, `journals/two-turns` |
| 8 | `events.jsonl` carries turn and phase state: `turn_started`, `turn_ended {outcome}`, `phase_changed {phase: waiting_for_model, streaming_reasoning, streaming_text, tool_execution, permission_prompt}`, `permission_requested`, `permission_resolved {decision, wait_ms}`, `tool_started`, `tool_completed`, `mcp_server_connected {server_name}`, `yolo_toggled`. | `journals/interactions/events.jsonl` |
| 9 | File edits carry the diff: `tool_call_update.content[] = {type: 'diff', path, oldText, newText}`. | `journals/interactions/updates.jsonl` |
| 10 | A question is fully in the journal: `tool_call` with `_meta['x.ai/tool'].kind = 'ask_user'` and `rawInput.questions[{question, options[{label, description}]}]`. The TUI shows numbered options (`1`, `2`, `z` = type your own). Pressing the digit answers a single question at once. The receipt is `tool_call_update {status: 'completed', rawOutput.UserAnswered.answers[].picked}`. | `screens/question-dialog.txt`, `journals/interactions` |
| 11 | Plan review: `tool_call` with kind `exit_plan`; the plan text is `<session dir>/plan.md`. Keys: `a` approve, `s` request changes, `c` comment, `q` quit plan. The receipt is `tool_call_update {status: 'completed', rawOutput.PlanReady.plan_content}` plus `current_mode_update {currentModeId: 'default'}`. | `screens/plan-approval.txt`, `journals/interactions/plan.md` |
| 12 | A real permission prompt: `permission_requested` with no `permission_resolved` and `phase: permission_prompt`. The TUI menu has keyed options: `1` Always allow: <pattern>, `3` Yes, proceed, `4` No, reject, `5` Never allow: <pattern>, and one unkeyed "always-approve mode" row. Key `3` gave `permission_resolved {decision: 'allow', wait_ms: 16199}`. | `screens/permission-dialog.txt`, `journals/interactions/events.jsonl` |
| 13 | Auto-allowed tools also log `permission_requested` and `permission_resolved` with `wait_ms` 0-3. That includes `ask_user_question` and `exit_plan_mode`, which then wait for the human in their own dialog. | `journals/interactions/events.jsonl` |
| 14 | Ctrl+C during a turn cancels it: `turn_completed {stop_reason: 'cancelled'}` and `turn_ended {outcome: 'cancelled', cancellation_context.trigger: 'ctrl_c'}`. | `journals/paste-cancel` |
| 15 | Shift+Tab cycles modes: Normal, Plan, Auto-review, Always-Approve. `current_mode_update` is written at the next turn; `yolo_toggled` is written at once. The chosen mode is saved to the profile at once: `[ui] permission_mode` in `<GROK_HOME>/config.toml` changed from `"always-approve"` to `"ask"` during the cycling (file time 19:40Z, found later the same day). Parley must never press Shift+Tab on its own. | `screens/mode-*.txt`, `config.toml` before and after |
| 16 | `--rules <text>` reaches the system prompt of a new session: the text is in `<session dir>/system_prompt.txt` before the first turn. | probe 3 (`grep -c` of the marker gave 1; the file itself was not copied) |
| 17 | One slow MCP server keeps `mcp_init_completed` back for tens of seconds while the composer already accepts input. `mcp_server_connected` per server arrives early. | `journals/paste-cancel/events.jsonl` |

## Measured on the 44 journals already on this machine (metadata only, no content read)

| # | Fact |
|---|------|
| 18 | `_meta.eventId` is not unique within a journal. After the process restarts (a resumed conversation) the counter starts again and collides with earlier records of different content. One journal has 6 such pairs, for example the same id on an early `agent_thought_chunk` and a later `tool_call_update`, and on an early `tool_call` and a later `hook_execution`. A reader that drops records by `eventId` loses real frames after a resume. |
| 19 | `_meta.promptIndex` of `user_message_chunk` and `turn_number` of `turn_started` stay continuous across restarts: 0..16 and 0..13 in the two longest journals. |
| 20 | No journal has two `agent_message_chunk` records in a row: one record is one finished block. |
| 21 | Within one process the `eventId` numbers are not in write order (324 backward steps in 44 files), so the order of lines, not the id, is the order of the conversation. |
| 22 | Live check T7, host launch (`--no-auto-update --leader-socket … --session-id … --rules …`, no start prompt, no `--no-memory`): `events.jsonl` appears 0.11 s after the folder trust `y`; `updates.jsonl` is absent 10 s later and appears with the first turn. | `live-run/r1-L0-L2` |
| 23 | `--rules` is also applied on `--resume`: argv `--resume <id> --rules <layer>`, `system_prompt.txt` keeps the layer line, same bytes, rewritten on every resume. | `live-run/r5-L7-L9-L8` L8 |
| 24 | Startup output has `ESC[?2004h` and no keyboard protocol switch (no `ESC[>…u`, `ESC[=…u`, `ESC[<…u`, `ESC[?u`, `ESC[>4;…m`). It also sets `?1004h`, `?1049h` and mouse `?1000h ?1002h ?1003h ?1006h`. | `live-run/r1-L0-L2` L0b |
| 25 | An MCP tool call asks with `Allow (<server>) <Tool>?` and keys `2` Always allow, `3` Yes (preselected, Enter takes it), `4` No, reject (type to add feedback), `5` Never allow, plus the unkeyed always-approve row; there is no command body. `permission_requested` / `permission_resolved` carry `tool_name: use_tool`. | `live-run/r1-L0-L2`, `r2-L1b` |
| 26 | A shell command asks with `Always allow: <pattern>` / `Yes, proceed` / `No, reject`; key `3` allows once (`permission_resolved {decision: 'allow'}`), key `4` denies: the TUI ends the turn itself (`Turn cancelled because a permission was denied in 2.9s.`, `turn_ended` outcome `cancelled`), `permission_resolved {decision: 'deny'}`. | `live-run/r4-L3-L4-L5-L6` L4, L5 |
| 27 | A bracketed paste of 60 lines becomes `[Pasted: 60 lines]` in the composer with a preview overlay; Ctrl+C clears it (`Input cleared · ctrl+z to undo`) and the process stays. Ctrl+C on an idle empty composer shows `Ctrl+c:press again to quit` and the process stays. | `live-run/r5-L7-L9-L8` L7, L9 |
| 28 | About 4.5 s after a turn the empty composer can show a grey suggestion (`Tab/→:accept suggestion`). | `live-run/r2-L1b` frames |
| 29 | A cold rebuild of the feed from the journal has no closed permission cards: the live feed had 4 of them, the rebuilt one none. | `live-run/r4-L3-L4-L5-L6` L8 |

## Not verified

- Questions with several entries (`Tab: next answer`), `multiSelect`, and the free-text option `z`.
- Plan review with feedback (`s`, `c`) and permission answers other than `3` (allow) and `4` (deny): `1`, `5` and the always-approve row.
- Typing a prompt while a turn is running (the queue behaviour).
- Ctrl+C through the host (`feed.interrupt`) during a turn: not measured in the live check (turn budget), see `live-check.md` L6.
- A cwd whose path has characters that `encodeURIComponent` and Grok may encode differently
  (space, `!`, `'`, `(`, `)`, `*`, `~`, non-ASCII). Existing directories show `-`, `.` and `_` unescaped.
- `/new`, `/resume` and `/fork` inside the TUI, subagent sessions (`subagents/`), compaction records.
- Any other Grok version; Windows.

## Side effects of the probes on this machine

- One entry for the throwaway folder in `~/.grok/trusted_folders.toml`; three session directories
  for that folder under `~/.grok/sessions/`.
- Ctrl+O (expected: toggle auto-approve) copied the last answer to the system clipboard and wrote
  `~/.grok/last-copy.txt` (69 bytes).
- The Shift+Tab cycling changed the human's `~/.grok/config.toml`: `[ui] permission_mode` went from
  `"always-approve"` (read at 19:28Z, before the probes) to `"ask"` (the mode the cycling stopped on).
  Not noticed during the probes; found at 21:30Z. The live checks of 2026-12-06 ran in `"ask"`
  without any mode key; after them the lead set the line back to `"always-approve"` by hand
  (one line of `config.toml`, nothing else in the file changed).

## Files

- `journals/two-turns`, `journals/interactions`, `journals/paste-cancel`: real `updates.jsonl` and
  `events.jsonl`. Paths are rewritten to `/tmp/grok-probe/project` and `/Users/user`, hook run
  details are emptied, MCP server names are replaced, MCP start and failure events are dropped.
- `screens/*.txt`: 120x40 TUI frames rendered with `@xterm/headless`.
- `journals/mcp-permission`, `screens/mcp-permission-dialog*.txt`, `screens/composer-suggestion.txt`: from the T7 live run.
  One MCP tool permission (`use_tool` -> `parley__get_map`): the `tool_call` has `title: "use_tool"` and the real name only in
  `rawInput.tool_name`; the `tool_call_update` that renames it to `parley__get_map` is written when the permission is resolved,
  not when it is asked. The tool output is cut, paths are rewritten. The frames are the non-empty rows of the 120x40 screen as
  `pty.screenText` returned them, sampled every 500 ms.
- `harness/probe.mjs`, `harness/drive.mjs`: the PTY scripts. `drive.mjs` obeys control files
  (`ctl/send`, `ctl/shot`, `ctl/quit`) and logs new journal records.
