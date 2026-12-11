# Grok Build ACP evidence lab

This lab exercises the released macOS arm64 executable, `grok 1.0.92 (b06756fd6256)`.
It does not implement a Grok ACP server. The CLI itself produces the `from-cli`
frames. The clean probe uses no credentials. The custom model probe uses a fake
key, an OpenAI-compatible server bound to loopback, and a tiny stdio MCP server.
The model text and tool selections are scripted. The fixture runs did not use a subscription model.

## Reproduce

Use Python 3 and a separate copy of the pinned Grok executable. The probe does
not install or update Grok. The upstream macOS arm64 release artifact is
[`grok-1.0.92-macos-aarch64.gz`](https://x.ai/cli/grok-1.0.92-macos-aarch64.gz),
as published by the [official installer](https://x.ai/cli/install.sh).
The unpacked binary used here had SHA-256
`8b5f67b24f2cc9a4341d8e2eb7f67e3228d7d647ed04752a4f932f7133e5ab08`.
`codesign --verify --strict` passed with Developer ID X.AI Corporation,
team `5Y6N3AJ54S`. The test copy is at
`/private/tmp/grok-1.0.92.yto0Nu/grok` on the test machine while that temporary
directory exists. No system installation is needed.

From the repository root, using an absolute path to that executable:

```sh
PYTHONDONTWRITEBYTECODE=1 python3 tools/grok-mock-lab/probe.py /absolute/path/to/grok > /tmp/grok-clean.jsonl

# macOS, allow loopback only. In a managed shell this needs permission to bind locally.
sandbox-exec -p '(version 1) (allow default) (deny network*) (allow network* (local ip "localhost:*")) (allow network* (remote ip "localhost:*"))' \
  env PYTHONDONTWRITEBYTECODE=1 python3 tools/grok-mock-lab/probe.py --custom /absolute/path/to/grok > /tmp/grok-custom.jsonl
```

Both runs spawn `grok --no-auto-update agent --no-leader stdio` with an
allowlisted child environment and newly made HOME, GROK_HOME, TMPDIR and project.
Neither invokes `grok login` nor the ACP `grok.com` authentication method.
The custom run configures `[model.lab]` with `base_url`, `api_backend =
"chat_completions"` and an `env_key`, all described in the
[official settings reference](https://docs.x.ai/build/settings/reference#modelid).
The probe writes test files and CLI logs under disposable scratch. The
script asserts expected outcomes and emits frames to stdout even on a failed run
for diagnosis. Use captures from successful runs as fixtures.

Fixtures use a JSONL envelope with `connection`, `direction` (`to-cli` or
`from-cli`) and the existing JSON-RPC `message`. Scratch paths, the vendor build path, binary-side UUIDs, hostname, time fields and the loopback port are normalized. Model labels,
method names, error codes, option IDs, relations among identifiers, and relative
frame order are kept. Fixture order across unrelated notifications and metadata
such as token totals are not golden comparisons.

## Authentication and transport

- **Clean profile, real CLI.** `initialize` negotiates protocol 1. It advertises
  load, list, resume, close, HTTP/SSE MCP, image and embedded context. The only
  auth method is `grok.com` and `_meta.defaultAuthMethodId` is null. Treat
  `session/new`'s `-32000 Authentication required` as authoritative, even
  after `_x.ai/session/setup` emits a provisional session ID. The session list
  is empty. Loading or resuming the probe's unknown UUID returns
  `FS_NOT_FOUND` in error data.
- **Custom model, real CLI.** The documented custom-model config adds
  `xai.api_key` to the handshake and makes it the default. An explicit
  `authenticate` with `methodId: "xai.api_key", _meta: {headless: true}`
  succeeds with the local test key. This is not evidence for a hosted API
  key or for subscription authentication. A local model is only a fixture
  path, not a fallback for a Parley subscription session.
- **Signed-in subscription, independently verified by integration lead s-705.**
  In a blank project after official CLI OAuth, with no API key, the handshake
  advertised `cached_token` and `grok.com`. A direct `session/new` worked with
  the saved login. Its `configOptions` contained `model` and
  `reasoning_effort` with no `modes` block. A reply streamed and ended with
  `end_turn`. A new process accepted `session/resume` on the saved ID. These
  are lead observations, not account captures in the fixture directory.
  The documented [ACP auth example](https://docs.x.ai/build/cli/headless-scripting#acp)
  calls `authenticate(cached_token)` when advertised. The direct-session
  observation does not establish that explicit cached auth RPC, refresh,
  device flow, expiry or quota shapes. An exploratory request to the
  unadvertised `cached_token` in the clean, network-denied profile tried
  OIDC discovery and returned a network error. Do not interpret it as an
  expired cache or request it unconditionally.

### Terminal and Chat

Clean CLI help distinguishes no-leader ACP stdio, a Unix-socket shared
leader (`agent --leader stdio --leader-socket PATH`, `agent leader`), and
`agent serve` (a WebSocket server with a client secret). The native TUI
exposes `--resume <ID>` and a leader socket option. No-leader ACP owned
the session for all fixtures. Reopening an ID after that process exits
does not demonstrate a simultaneous native TUI observer, nor does the
existence of a shared leader prove exclusive input or delivery of reverse
requests to the right client. Do not launch a second writer on the same
ID. The proven path is one ACP owner with Chat interaction. Keep a separate
sign-in Terminal and leave a shared live TUI unverified until the same-ID,
live-update and input-handoff smoke succeeds.


## Observed wire shapes

[`clean-macos-arm64.jsonl`](fixtures/clean-macos-arm64.jsonl) has the complete
18-frame keyless exchange. The recording of the scripted-inference run is not
kept in the repository; `packages/host/src/feed/feed-service-grok.test.ts`
rebuilds the same sequence of frames by hand. The table lists what the run
showed. Its restart was a new process using the same disposable home and
session ID.

| Scenario | Observed with the local model |
| --- | --- |
| First two turns and MCP | Pass the stdio server under `session/new.params.mcpServers`. The CLI reports MCP status, exposes model-side `search_tool` then `use_tool`, and asks permission for the invocation. `allow-once` yields `lab-mcp-ok` in the first turn. This tests the MCP transport, not Parley's session authority or a Grok subscription model choosing the tool. |
| Prompt lifecycle | `session/update.agent_message_chunk` precedes completion, and tools emit `tool_call` and `tool_call_update` with the same tool ID. The private `_x.ai/session/prompt_complete` and the prompt RPC result both carry the same prompt ID on this version. Close a turn once. `session/cancel` is a notification. Cancelling active inference settles with `stopReason: "cancelled"` and `cancellationCategory: "MidTurnAbort"`. |
| Write permission | Reply to `session/request_permission` with the original RPC ID and `{outcome: {outcome: "selected", optionId}}`. Use the supplied option ID, not the label or a fabricated default. One reject leaves `deny.txt` absent and reports `PermissionRejected`. One allow writes `allow.txt` with the expected content. `allow_always` was offered but not selected. |
| Question | The reverse request is `_x.ai/ask_user_question`, with `sessionId`, `toolCallId` and structured questions. `{outcome: "accepted", answers: {[question]: value}, annotations: {}}` works for a selected label and free text. A completed tool update contains the answer. The mirrored tool update is not a second request. |
| Draft, return, accept | The lab seeds two Markdown revisions in the scratch plan file. The real blocking request is `_x.ai/exit_plan_mode` with `planContent`. An earlier empty-plan probe returned null. `{outcome: "cancelled", feedback: "..."}` delivered the note in the tool output to the model and left Plan active. `{outcome: "approved"}` emitted mode `default`. This did not test a model authoring the plan or an independent `session/update.plan` progress event. |
| Mode and resume | `session/set_mode` with `plan` or `default` acknowledges with `{}` and changes are observable in `session/update.update.currentModeId` on a `current_mode_update`. `session/set_config_option` for `mode` returns `-32602`. The custom model advertised only Model in `configOptions`, no mode list. Close the session, exit and start a new process, resume by ID, then send another prompt. Resume did not establish fresh Chat history replay or a native TUI-driven mode switch. |

The reverse requests are JSON-RPC requests on a connection, not global event IDs.
A prompt can also cause normal tool notifications, so use the real reverse
request to create a pending action and bind it to that connection and session.
Room proposals remain a separate Parley action.

## Claude Code parity

This baseline is Parley's existing Claude transcript and hook fixture replay,
not a new run against a Claude account. All 147 baseline tests passed across `packages/core/src/feed/{from-transcript,reduce}.test.ts` and
`packages/host/src/hooks/{pending,decisions}.test.ts`.

| Scenario | Claude Code baseline | Grok evidence |
| --- | --- | --- |
| Two turns and reopen | Transcript reducer preserves separate user turns and tool identity rather than duplicating them on replay. | See custom model run and fresh-process resume. Validate Parley replay and dedup separately. |
| Permission denied and allowed | `p2-permissions` holds a matching tool card and applies a decision to the pending hook. | See `session/request_permission`, dynamic option IDs and the two scratch file outcomes. |
| Structured question | `p4-questions-plan` captures `AskUserQuestion`, options and answers, including a decision made elsewhere. | Use the native reverse request, not its mirrored tool card. |
| Plan preview and mode | `p4-questions-plan` captures `ExitPlanMode` plan text separately from a regular permission. | Treat progress, the approval request and current-mode updates independently. |
| First-turn MCP and room addressing | Claude mail fixtures cover inline mail and public/actor identity. `packages/desktop/e2e/room-decision.spec.ts` defines the room proposal contract separately. | Local MCP is a fixed marker, not the Parley room tool. Verify Parley actor identity, one delivery and room privacy independently. |
| Cancel or late click | Pending-hook tests exercise per-request settlement and expiry. | The model cancellation is observed in ACP. Stale clicks, competing views and exact-once decisions are Parley's responsibility. |

## Minimal account smoke (human-run)

Use a disposable project and separate Grok profile. In a user-controlled terminal
with no API-key or custom-model variables, run the official `grok login --oauth`
(or `--device-auth` where appropriate). Do not export the login terminal output,
codes or cache files. Record the result of each entitlement tested, not merely
the plan name.

1. In the same profile, run the pinned ACP CLI with no API-key fallback. Record
   the sanitized handshake, whether `cached_token` is advertised, its auth result,
   and one successful model turn. Capture expiry and quota errors only if seen.
2. Use the same test project for Claude and Grok. Prompt for a harmless Parley
   MCP read on turn one, then send another message. Test deny and allow on
   separate scratch writes. Check one option and a free-text question answer.
3. Turn on Plan, request a draft, return it with one note and accept the revised
   plan. Look for the note at the model and one acknowledged mode change in
   both directions. Cancel an active prompt, then reopen the same session ID.
4. Compare the same ID, history, mode and pending decision from Chat and Terminal.
   Check that only one surface can submit input at a time. In a test room,
   verify a real addressed request, a room proposal and a private message
   separately. Keep anonymized wire exchanges and screenshots only.
