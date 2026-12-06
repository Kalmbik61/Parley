# Confirmed async question delivery repair

The human authorized two additional short model probe turns and read-only access
to Codex rollouts and the host log. The automatic approval rejection was not
bypassed: no additional prompt was submitted until direct human approval arrived.

## Cause and repair

A real Codex 0.166.0 queue with two questions reproduces silent delivery refusal:

1. Its second-page footer is `enter submit   ⌃] skip   ⇧→ prev question`.
   `readCodexFollowUpScreen` only accepted `⇧→ main prompt`, so it returned null.
2. The free-text page also has a blank row after `2 of 2`. After reading the
   position, the parser treated this as an empty title and returned null.
3. Even after repairing parsing, `submitCodexFollowUp` could only navigate forward.
   Answering the first question while the second page was open still returned false.

The focused repair accepts the observed previous-question footer, skips blank
rows after the position, and exposes backward navigation. Delivery searches
available directions while verifying the pending question and options, and visits
each position/direction at most once. No question identity, draft, full-echo or
native-receipt checks were relaxed. Only two production files changed:

- `packages/core/src/feed/codex/follow-up-screen.ts`
- `packages/host/src/feed/codex-follow-up.ts`

These defects explain a reproducible failure of later-page delivery and backward
navigation. They are not asserted to explain every historical user report.
The earlier two slow `feed.decide applied:false` host events were identified by
the task giver as Qwen events; they are not evidence for this Codex repair.

## Captures and provenance

`capture-active.mjs` drives node-pty and saves @xterm/headless viewport text.
Metadata, actions, selected captures and test logs are in `active/`. Raw screen
text was copied unchanged to `packages/core/src/feed/codex/__fixtures__/prompts/`
as `follow-up-0.166-*.txt` (15 snapshots). Blank terminal rows are preserved.

The first additional probe used the default launcher, whose selected release had
changed to **0.174.0**. Its header and a separate version check establish that
version; it is retained separately in `active-0.174/` and is not presented as
0.166 evidence. The launcher symlink was observed pointing to the new release.
No update command, config edit or symlink change was performed by this work.

The second/final additional probe pinned the existing executable:
`/Users/kalmbik61/.codex/packages/standalone/releases/0.166.0-aarch64-apple-darwin/bin/codex`.
Both `--version` and `active/ready-80x24.txt` confirm 0.166.0. One tool call asked
“Which color do you prefer?” (red/green/blue) and “Any shade details?” (free text),
then ran `sleep 45`. The PTY started at 80x24 and was resized to 120x40 and back
within the same turn, preserving the two-turn budget.

Key 0.166 captures:

- `active/async-collapsed-80x24.txt`: active queue while the turn is running.
- `active/async-open-80x24.txt`, `active/async-open-120x40.txt`: first page.
- `active/async-other-120x40.txt`, `active/async-typed-120x40.txt`: Other selected,
  then the short draft `purple please`.
- `active/async-free-80x24.txt`, `active/async-free-typed-80x24.txt`: second page,
  blank after its position, previous-question footer, and `very light purple`.
- `active/async-long-80x24.txt`: 1400 pasted characters become
  `[Pasted Content 1400 chars]`; the draft was cleared without submitting it.
- `active/async-free-submitted-80x24.txt`, `active/async-all-submitted-80x24.txt`:
  the two short answers queued for delivery.
- `active/async-after-sleep-80x24.txt`: turn completion after native replies.

Live placeholders are exactly `Other` and `Type your answer`, matching the
existing implementation. Binary strings `Other (write an answer)` and
`Type your answer (optional)` did not describe this observed editor and were not
used to justify a code change. No clipping or `Answer too long` message was
observed for these short options and the long paste placeholder.

## Native receipt and tests

The source rollout is
`rollout-2026-12-04T12-57-46-01a2407d-0a17-7492-813b-d2e30e115d7b.jsonl`.
`active/native-records.jsonl` preserves only the six relevant records: question
call, `function_call_output {"accepted":true}`, and two reply messages with their
corresponding item-completed events. Session instructions and unrelated runtime
content are excluded. The test fixture is
`packages/core/src/feed/fixtures/codex-follow-up-0.166.rollout.jsonl`.

The accepted output acknowledges creation of the questions. Actual answers arrive
in `<send_user_message_question_reply>` messages keyed by `questionItemId`.
Replaying these real records confirms pending after accepted, then answered with
both exact answers. No production receipt change was needed.

Evidence of causal separation:

- `active/core-red.log`: second-page parsing/draft tests returned null before repair.
- `active/host-red.log`: both forward free-text delivery and backward selection failed.
- `active/host-parser-only.log`: forward delivery passed after parsing repair;
  backward selection alone still failed, confirming the independent navigation gap.
- `active/core-green.log`: 115 core tests passed across four files.
- `active/host-green.log`: 301 host tests passed, including 264 feed-service tests.
- `active/host-navigation-final.log`: the final delivery suite passed 18 tests after
  adding a bounded-navigation safety case (302 distinct host tests across the runs).
- `active/build.log`: core, protocol and host Done, exit 0.
- `active/lint.log`: changed TypeScript ESLint exit 0, no output.
- `node --check capture-active.mjs`: exit 0.

## Not verified

The patched build was not used for a fresh Chat-to-Codex live turn: both additional
probe turns were consumed capturing the live editor. Manual native submission,
replay of the repaired delivery function, real reply-record settlement, and
existing feed-service integration tests passed; they are not a substitute for a
new end-to-end Chat run. No installed host was replaced.

Long hidden pastes still fail safely because their complete contents cannot be
verified from the viewport. The added test verifies no Enter is sent in that
case. Long-option clipping and the actual native maximum-answer error were not
reproduced. Queues with more than two questions were not captured live.

## Impact card

- **Goal:** repair confirmed Codex async question delivery failures.
- **Behaviour:** later pages are parsed and an already-open later page can navigate
  back before sending the requested answer; full draft and receipt checks remain.
- **Numbers:** exactly 2 additional model turns in s-764; 15 new viewport fixtures, 6 real
  rollout records, 12 added tests; 115 core and 302 distinct host tests passed.
- **Screens:** live 0.166 captures at 80x24 and 120x40 under `active/`; incidental
  0.174 evidence kept separately. PNG screenshots not measured; terminal text is
  the parser's actual input.
- **For the human:** confirmed second-page/backward-navigation refusals are repaired
  in this branch; no installed application was changed.
- **Risk:** direct patched Chat delivery remains not verified; hidden long pastes
  still refuse submission instead of guessing their contents.
- **Cost:** two additional probe turns in this session, no further model runs. Displays reported
  approximately 202K input tokens for the 0.174 probe and 167K for pinned 0.166;
  total billed/cached cost and own-session usage not measured.
- **Verdict:** focused repair validated by failing-before/passing-after replay,
  real receipt correlation, targeted tests, build and lint. No push.

### Shared evidence directory

A lead-run driver also wrote `drive-active.mjs`, `driver-run.log`, `d-*.txt` and
interleaved entries in the 120x40 action log. These are separate from s-764's two
additional probes. Two other question-call rollouts (12:48 and 12:50) were observed
read-only; the task giver confirmed separate human authorization for his probes (message m-11155); their accounting is separate. They were
not used to validate this repair. Lead files remain uncommitted, with d-* captures
at their original `active/` paths and the complete mixed action log preserved as
`active/lead-mixed-actions-120x40.jsonl`. The committed 0.174 action log contains
only commands issued by s-764. This distinction prevents attributing another
session's probes to the stated two-turn budget or mixing capture provenance.
