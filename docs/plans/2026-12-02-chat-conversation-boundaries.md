# Chat conversation boundaries

An open Parley session can host several provider conversations. In the reported takeover, messages from the previous provider became local bubbles below the new provider's transcript. In the Codex case the same live CLI process opened another root rollout while the saved provider session ID and the host feed stayed on the previous root.

## Desktop prompt ownership

Scope is the Chat outbox, its UI store, the feed list and associated tests. Use the active provider conversation and agent identity when reconciling local deliveries. A confirmed prompt evicted from authoritative history must not reappear at the bottom. A replacement conversation must not inherit old local receipts, pending deliveries or reused feed IDs. Keep current conversation inputs and in-flight completion races correct, including a prompt submitted just after native /new, before the map update. Preserve genuine unconfirmed deliveries and place retained local messages at their logical turn if subsequent feed items exist. Check takeover, ring eviction, normal confirmation, repeated text and current unsent work. Use synthetic fixtures.

## Host conversation ownership

The lead owns the additive conversation identity on root feed snapshots and deltas. This part is senior-only because the first empty replacement delta can release a pending terminal write across conversations. The desktop task consumes that identity. Either the new feed or the work map can arrive first.

Scope is Codex binding, feed replacement and their tests in core and host. Detect a new native root conversation within the same PTY. Use a validated provider or process signal attributable to the managed launch. Do not select logs by newest timestamp or cwd. Check actual CLI evidence, including the no-MCP-call path. A child/guardian thread, neighboring session or stale process cannot claim ownership. The next snapshot and existing subscriber should see only the new conversation in its native order even with colliding feed IDs and delayed reads. Preserve existing resume and stored data. Repeated unchanged signals should cause no map writes. Check current live data read-only and regressions with synthetic fixtures.

## Verification

In the tested native CLI (0.166.0), a PTY can hold both root rollout descriptors after a switch. Before the first turn its new writer lock exists and its title contains the new root's abbreviated UUID. Verify that the active root is selected even with retained descriptors, and that the old conversation disappears during the empty interval.

Start with failing regressions in each affected layer, then run the relevant suites and builds. The installed running host, user conversations and release channel are outside the write scope.

Use the desktop Electron e2e harness with a temporary Parley home and project. Drive the normal Chat composer against a disposable managed Codex CLI or a faithful PTY stub. Open a first conversation, start a second within the same process and submit its first message. Verify the old prompt and old answer disappear, the new prompt and answer occur once in order, and reopening Chat keeps the second conversation. Own only the relevant desktop e2e fixture/spec if fixture changes are necessary.
