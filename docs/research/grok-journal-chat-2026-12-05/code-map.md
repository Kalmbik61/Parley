# Code map for the Grok journal Chat plan

Read-only reconnaissance at commit 211efff3e (PR #290 head), 2026-12-05. Line numbers are from
that commit: confirm them before relying on one. Abbreviations: **H** = `packages/host/src`,
**C** = `packages/core/src`, **P** = `packages/protocol/src`, **D** = `packages/desktop/src/renderer`,
**FS** = `H/feed/feed-service.ts`.

## How the other native TUI providers do it

There is no formal "file tail source" interface. Each provider is a set of explicit branches in FS.

| Provider | Source | Tail | Reducer | FS functions |
|---|---|---|---|---|
| Qwen | transcript from the `SessionStart` hook | `createQwenTail` (`H/feed/qwen-source.ts:19`) | `feedFromQwenTranscript`, `applyQwenRecords` (`C/feed/qwen/apply-qwen.ts`) | `seedQwen` FS:1777, `pollQwen` FS:1849 |
| Codex | rollout journal | `createRolloutTail` (`H/feed/codex-source.ts:19`) | `feedFromCodexRollout`, `applyCodexRecords` (`C/feed/codex/apply-codex.ts`) | `seedCodex` FS:1697, `pollCodex` FS:1927 |
| Kimi | `wire.jsonl` at a path derived from the binding (`H/kimi/native-wire.ts:80-84`) | `createWireTail` (`native-wire.ts:129`) | `projectKimiWire` (`native-wire.ts:273`) | `seedKimiNative` FS:2990, `nativeKimiEvent` FS:3061-3160 |

Kimi is the closest model for Grok: the path comes from `WorkSession.kimiNativeBinding {cwd, home}`
(`C/work/types.ts:337`; Grok has `grokBinding {cwd, home, replayRequired?}` at `:329`), and
`createKimiNativeSession` (`H/kimi/native-session.ts`) polls every 120 ms, pushes events to the
feed, activity, pending requests and readiness. It is wired at `H/host.ts:889-900`.

## What can be reused for Grok

- `H/feed/grok-feed.ts`: `grokPrompt` (:115), `grokUpdate` (:122-172, a pure reducer for
  `agent_message_chunk`, `tool_call`, `tool_call_update`, with diffs and `eventId` dedup),
  `putGrokItems` (:105), `GrokFeedRun` (:15-25). Every other `sessionUpdate` kind returns `undefined`.
- Frame type `GrokSessionUpdate {sessionId, phase: 'history' | 'live', update, meta?}`
  (`H/grok/transport.ts:67-74`). A journal line maps to it from `params`.
- FS wrapper `grokUpdate` (about 3336-3374): a live `user_message_chunk` with no active prompt
  opens a turn ("A turn typed in the Terminal arrives as updates"); `turn_completed` closes it
  (`closeGrokTurn` 2905-2922). Test: `H/feed/feed-service-grok.test.ts:48-75`.
- `decodeGrokReplay` / `finishGrokReplay` (grok-feed.ts:283-466) need a provider `turnCount` from
  ACP `session/load`. The journal has none, so they do not fit a journal seed.
- The item cache `readGrokFeed` / `writeGrokFeed` and `feed-history.ts` `captured()` (369-374) keep
  ended conversations readable.

## Places that must change (plug-point checklist)

1. **Launch and binding.** Unix TUI start `H/sessions/sessions-service.ts:1740-1757`; the id is
   known before launch; `grokBinding` is stored by `startSession` (:1813-1814); `deferFirst` is
   skipped for Grok (:1829). `prepareGrokTerminal`: `H/grok/native-terminal.ts:30-60`. Launch plan:
   `C/work/launch.ts:681` (`grokContext`), `:759-764` (`grokAcp`), `:775` (`deferredPrompt`).
2. **Source path.** `<grokBinding.home>/sessions/<dir of cwd>/<providerSessionId>/`. `logIndex`
   does not index Grok (`H/activity/log-index.ts:141-142`).
3. **Tail and projection.** New module; polling, not `fs.watch` (`H/activity/codex-log-poll.ts:1-7`).
4. **Feed service.** No `byFamily` gate includes Grok, so explicit branches are needed: a slot in
   `SessionFeed` (FS:443-512); `seed()` (FS:1588 calls the archive-only `seedGrok` :2847);
   `seedAside` (FS:2418-2459); poll gate (FS:858-859, :3784); activity-idle early return for Grok
   (FS:2571); PTY-exit early return (FS:2758); `checkInterrupts` skip (FS:2792); `decide` Grok
   branch, ACP only (FS:3825); `interrupt` throws for Grok (FS:3915); `agentSnapshot` (FS:2504);
   pending-card hold in `trim` (FS:876-881); archive save in `flush` (FS:972); `evictable`
   (FS:2629-2630).
5. **Cards.** Kimi pattern: request records plus screen-verified menus
   (`H/kimi/native-session.ts:149-215, 555-660`, `H/kimi/native-screen.ts:163, 183`,
   `H/feed/kimi-interactions.ts:118`). `FeedDecisions = 'window' | 'terminal'` (`P/feed.ts:67`,
   `setDecisions` FS:1091). `decide` at FS:3816.
6. **Send path.** `H/pty/send.ts:107-113` sends every Grok request to ACP `grokSubmit`; readiness
   for others at :134-135; steer policy at :77; typing primitive `H/pty/type-and-submit.ts:43`.
7. **PTY.** Input ownership `H/pty/pty-manager.ts:129-133`, :429, :436, :461. `program-status.ts`
   has no Grok entry.
8. **Activity.** `activityService.grokActivity` (`H/activity/activity-service.ts:1892-1903, 2031`);
   `eventsFor` and `nativeDriven` already treat Grok like Kimi (:756, :1361).
9. **Wake.** `InputMode` and `inputModeOf` (`H/wake/wake-service.ts:162-170`, :1773); readiness at
   :963 and :1797-1799; attempt at :1106-1120; early `busy` return when `grokOwnedByTerminal`
   (:1600-1603); resume with letters in argv (:859-903). Predicates in `H/host.ts:1000-1009`;
   `grokReadyChanged` at `host.ts:911`.
10. **Features.** `GROK_CHAT_FEATURE` (`P/grok.ts:5`) is advertised only when a `grok.getState`
    handler exists (`H/server.ts:373`); `HOST_FEATURES` at `H/server.ts:128`.
11. **Renderer.** `D/lib/feed-view.ts:49, 85`; `D/layout/SurfaceLayer.tsx:130-135`;
    `D/chat/ChatToolbar.tsx:280`; `D/chat/ChatView.tsx:226-253, 554-557, 640-642, 692-705, 736, 762`;
    `D/layout/bodies/TerminalBody.tsx:47-48`; `D/chat/chat-outbox.ts:255-264, 310-315`;
    `D/palette/actions.ts:395`.

## Tests and stubs

- Launch lifecycle: `H/sessions/sessions-service.test.ts:3612-3772`
  (`describe('native Grok launch lifecycle')`), an inline stub that writes an argv trace.
- Desktop e2e stub `packages/host/test/stub-grok.mjs`: the TUI branch (:37-87) stores turns in
  `$GROK_HOME/e2e-<id>.json`; lines 74-80 are where journal appends would go. It ignores a
  positional prompt today.
- `packages/desktop/e2e/grok-build.spec.ts` still expects `grok.getState`, `grok.roomActions` and
  ACP cards. PR #290 did not update it.

## Known gaps in PR #290 found during this reconnaissance

- The Parley session layer (`grokContext`) is not delivered to the Unix TUI: its only consumer is
  the ACP submit at `H/grok/sessions.ts:336`.
- `grok` was removed from the method handler deps on every platform (`H/host.ts`, about 1444), so
  win32 Grok has an ACP child and no Chat. Parley builds only for macOS (`electron-builder.yml`),
  so this has no shipped effect.
- Mail to a live terminal-only Grok session waits until the session sleeps.
