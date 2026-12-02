# Native context management in Chat

Baseline: Parley 0.41.0, Codex 0.166.0 and Kimi Code 2.8.1.

## Codex activity

The rollout reader projects completed ContextCompaction items into a compact notice. Sampled local rollouts contain the completion and summary, without a matching start item. Parley's default Codex approvals mode does not register its hooks. Show a live, session-specific “Compacting context” indication in Chat during native automatic and manual compaction, including default configuration. Use verified native evidence, do not require new hook trust or display the private summary. Scope: Codex PTY/feed or activity projection, Chat presentation/strings when needed and focused tests. A normal paragraph quoting the indicator cannot trigger it. Restore normal activity on success, interruption, replacement, or exit. Reopening Chat should reflect the current state. Keep the existing completion notice once.

## Kimi cache expiry question

Stock Kimi's CacheHintDialogComponent renders a native menu after an idle session's cached context expires. It is distinct from the model-switch confirmation. It shows the idle time and token count, a cost explanation and four choices in order: Compact and continue, Start a new session, Continue as-is, Don't ask me again. Escape cancels separately. Project the visible prompt through the existing Kimi question card, independent of a model or wire request. Scope: Kimi native screen, native session and existing feed question plumbing, plus focused tests. Bind each explicit answer to the owning PTY, native session, exact menu instance and observed highlight. Recheck the selected row before confirming. Close obsolete cards on terminal choice, replacement and exit. Preserve /new binding, existing startup trust and ordinary Kimi requests. Test all options, raw input during a response, interrupted or ambiguous screens and stale clicks. Use a disposable stock CLI for evidence where feasible.

## Verification

Run the changed suites and repository typecheck, review the full diff and exercise the stock CLI screen shapes or the normal host/Chat route for each case. Record the limits of any simulated input.

## Stock CLI observations

- Codex 0.166.0 showed the same live status for a manual `/compact` and an automatic compaction triggered by the local model's reported usage. Its animation alternates between `•` and `◦`. With the test model responding after 4.5 seconds, the host reported one continuous compacting interval in both cases. The automatic turn switched back to working and the manual command finished. The probes used a 60-column terminal for the manual command and an 80-column terminal with a custom status line for the automatic turn.
- Kimi Code 2.8.1 reopened a disposable session with 83 tokens. A loopback server and a test cache-expiry rule triggered its stock question. The host exposed all four choices in the feed. Continue returned to the composer, the new-session choice created a second native session ID, compact recorded `full_compaction.begin`, and the fourth choice saved `cache_expiry_hint = false` in the disposable profile. At 64 columns Kimi shortened the cost explanation. At 48 columns it also shortened the title. All four option labels remained visible.

### Narrow Kimi terminals

Extend the cache-hint recognizer and native question projection for these measured 48- and 64-column layouts. Require the complete action labels, native frame, help row and active highlight. Preserve the visible title, including its ellipsis when the token count is hidden. Present the full known cost explanation and option descriptions in Chat through the existing structured question schema. Verify the three common widths against the stock captures and reject a missing or truncated action label.

### Readability in Chat

An Electron check at a 1,150-pixel window width showed that the toolbar label can be clipped when the side panels are open. Show the same eligible Codex status in the Chat pane immediately above the composer, with a visible localized label, accessible status semantics, and a small progress indicator respecting reduced motion. Keep one visible label inside Chat and retain the existing Terminal and sidebar indicators. Check that completion clears the row, a reused session can display it, and another session's activity cannot trigger it.
