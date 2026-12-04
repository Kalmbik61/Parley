# Codex question delivery: bounded live investigation

**Update:** the authorized continuation confirmed and repaired an async queue
parser/navigation defect. See [ACTIVE-RESULT.md](ACTIVE-RESULT.md). The original
failed investigation below is retained as evidence of what was known then.

Date: 2026-12-04. Session: s-764. Branch: `fix/codex-question-delivery`.
Base HEAD, origin/master and v0.42.0 all resolved to
`e1f65cc4a183998c6597d7593b891da11042f3a5`.

## Finding

The reported failure was **not reproduced sufficiently to justify a repair**.
No production code changed. Two short model probe turns were used, with no retry
turns. The asynchronous editor did not appear after the first turn; the synchronous
editor in the second turn accepted a custom answer. This does not establish the
cause of the historical `feed.decide applied:false` responses.

### Live evidence

`capture.mjs` runs the installed `codex-cli 0.166.0` in node-pty and reads the
rendered viewport using @xterm/headless, the same terminal engine as the host.
The `.txt` files preserve viewport text and blank rows (120x40 or 80x24); they
are not reconstructed fixtures. Inputs are recorded in `actions-*.jsonl`;
`probe-*.json` records CLI arguments and dimensions. All work used this worktree.

1. **120x40, asynchronous, gpt-6.1-sol low.** Prompt: “Call
   request_user_input_async once asking which color I prefer (red, green, blue),
   then stop. Do not call any other tools.” The completed screen contains two
   identical question/option blocks followed by the normal composer, without
   `Queued follow-up inputs`. Shift+Left left that screen unchanged:
   `shift-left-after-turn-120x40.txt`. The first Enter arrived with bulk input
   and did not submit it; a later Enter submitted the only turn. The viewport
   reported 6 seconds, 66.2K input tokens, 57 output tokens. The capture was
   taken after completion, so it cannot exclude a transient queue during the turn.
2. **80x24, synchronous fallback, gpt-6.1-sol medium (selected by /plan).**
   Prompt: “Call request_user_input once asking which color I prefer (red, green,
   blue), then stop. Do not call any other tools.” `question-80x24.txt` shows
   `Question 1/1 (1 unanswered)`, Red/Green/Blue and `None of the above`.
   Three down arrows selected the last option. Tab opened `Add notes` with
   `tab or esc to clear notes | enter to submit answer`. A 420-character draft
   wrapped over six rows (`question-notes-long-80x24.txt`); no length error
   appeared. It was cleared, not submitted. A short `purple please` draft was
   submitted with Enter: `question-answered-80x24.txt` shows
   `Questions 1/1 answered`, `answer: None of the above`, `note: purple please`.
   The displayed 1m55s includes time waiting for manual capture/input.

The synchronous title, labels, selected index, notes placeholder and footer match
existing parser/delivery assumptions. Replay through the actual `typeOwnAnswer`
function returns `done` using Tab, the text and Enter. The completed async screen
is refused by `submitCodexFollowUp` without writing into the ordinary composer.
That refusal is correct for this observed screen, not proof of the historical bug.

Startup inside the sandbox failed with `Operation not permitted` before any model
turn. The authorized runtime escalation allowed the probes to start. Update
prompts were skipped. Hooks were disabled and project documents suppressed with
per-process CLI overrides; no user config file was edited. These differences from
a Parley-managed session limit the reproduction. The abandoned startup harness
and both live probes were terminated.

### Hypotheses and limits

- Async `Other (write an answer)` / optional-input placeholder mismatch remains
  plausible from the brief, but no live async editor confirmed it.
- Async footer variants, clipped options and `Answer too long` remain unverified.
- The question may cease being actionable when the async turn finishes. The
  post-turn capture is consistent with this hypothesis but does not prove timing
  or upstream lifecycle behavior. Duplicate transcript blocks are observed;
  their cause was not established.
- A generic failure of synchronous 0.166.0 notes entry is not supported by the
  live capture and replay. Other prompts, lengths and layouts are not excluded.

## Validation

Regression fixtures copied byte-for-byte to
`packages/core/src/feed/codex/__fixtures__/prompts/question-probe-2026-12-04-*.txt`.
Four added tests characterize the observed screens and native answer sequence;
there is no failing regression or red-to-green repair claim.

- Host: `codex-follow-up.test.ts`, `terminal-answer.test.ts`: **33 passed**.
- Core: `terminal-prompt.test.ts`, `apply-terminal-prompt.test.ts`,
  `apply-codex.test.ts`: **108 passed**.
- `pnpm --filter @parley/host... build`: core, protocol and host **Done**, exit 0.
- ESLint on all three changed TypeScript files: exit 0, no output.
- `node --check capture.mjs`: exit 0.

Command outputs are retained in `host-tests.log`, `core-tests.log`, `build.log`,
`lint.log` (empty on success). No additional model turns were used for testing.

## Not verified

Async collapsed/open editor, free-text-only editor, selected Other, placeholder
replacement, multi-question footer navigation, option clipping, async long-answer
rejection, and an answer sent from the actual Parley Chat with an `answered`
card: not verified because the async editor was not reproduced and the two-probe
budget was exhausted. The historic host-log events and live rollout records were
not correlated; those runtime files are outside the authorized worktree scope.
The synchronous answer was sent by the capture harness, not by Chat. The replay
checks the delivery function but does not substitute for that end-to-end check.

## Impact card

- **Goal:** identify the cause of lost Codex questions/answers and validate a focused repair.
- **Behaviour:** no production behavior change; preserve live captures and add regression coverage.
- **Numbers:** 2 model probe turns; 7 fixture snapshots; 4 added tests; 141 targeted tests passed.
- **Screens:** live text viewports in this directory and the fixture directory above; PNG screenshots not measured (terminal text was the diagnostic input).
- **For the human:** the synchronous custom-answer path worked in this probe; the original complaint remains unresolved.
- **Risk:** no runtime change; asynchronous assumptions remain unverified, so no speculative repair was made.
- **Cost:** dependency installation reused the offline cache; exactly 2 probe turns. Combined token/cost totals not measured; first-turn display reported 66.2K input/57 output. No push.
- **Verdict:** investigation evidence delivered; repair not validated. Report status: failed for the requested repair, per the brief's stop-with-facts condition.
