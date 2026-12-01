# Shared view probe — one TUI process

Probed the installed CLI only. No product code was changed. No API keys were set. The fresh `HOME` / `GROK_HOME` could not authenticate, so the run stopped. A local model was not configured. The user’s `~/.grok` was not read, copied, or resumed. No `session/new`. No sleep/wake and no second writer.

## Version

Command:

```sh
/Users/kalmbik61/.local/bin/grok --version
```

Result:

```text
grok 1.0.97 (945b2101f8a1)
```

## Isolation

Two short PTY runs, same command shape, both stopped without browser approval.

| Run | TUI PID | Leader socket directory (mode `0700`) | Lab root |
| --- | --- | --- | --- |
| A (screen captured) | 2394 | `/tmp/parley-grok-9952cba2` | `/tmp/parley-grok-lab-9952cba2` |
| B (filesystem recheck) | 3728 | `/tmp/parley-grok-f510b90e` | `/tmp/parley-grok-lab-f510b90e` |

Child environment, and nothing else: `HOME=<lab>/home`, `GROK_HOME=<lab>/profile`, `TMPDIR=<lab>/tmp`, `PATH=/usr/bin:/bin:/usr/sbin:/sbin`, `TERM=xterm-256color`, `LANG=en_US.UTF-8`, `LC_ALL=en_US.UTF-8`. `XAI_API_KEY`, `OPENAI_API_KEY`, and `ANTHROPIC_API_KEY` were unset. Working directory: `<lab>/project` (empty).

Exact step 1 command (run B; run A used the other socket path):

```sh
/Users/kalmbik61/.local/bin/grok --no-auto-update --leader-socket /tmp/parley-grok-f510b90e/leader.sock
```

Steps 2–7 were not started, so these commands were not run:

```sh
/Users/kalmbik61/.local/bin/grok agent --no-auto-update --leader --leader-socket /tmp/parley-grok-f510b90e/leader.sock stdio
```

Both PIDs were killed (TERM, then they exited). Only those PIDs. Both `/tmp/parley-grok-*` directories from these runs were removed. No other grok PID was signaled.

Conversation id: none. ACP method names: none. Path actually run for dialogs: fresh-home subscription TUI only. Local model: not run.

## Steps

### 1. TUI conversation — failed

The TUI stayed on browser sign-in. `GROK_HOME/sessions` contained only `session_search.sqlite` (no session directory and no conversation id). `HOME` stayed empty. `leader.sock` and `leader.sock.daemon` were absent for the whole wait (about 12s on run A, about 18s on run B). The PID did not change while it was alive. Run B could not open the sqlite file while the TUI held it (`sqlite3.OperationalError: unable to open database file`); the directory listing is what shows there was no conversation.

Redacted frame (run A, ANSI stripped; device code and URLs removed):

```text
Connecting…

Approve in your browser to finish signing in.
<device-code>
Make sure your browser shows this code.
Click to copy sign-in URL
Show full URL
Waiting for approval…

ctrl+q  quit
```

CLI text quoted above is the step 1 failure. There was no separate stderr error line. Sign-in was not approved.

### 2. Subscriber handshake and `session/load` or `session/resume` — failed

Not run. Step 1 produced no conversation id and no leader socket. No JSON-RPC `initialize`, no `authenticate`, no `session/load`, no `session/resume`.

### 3. `session/prompt` appears once in the TUI — failed

Not run. No subscriber and no conversation.

### 4. A different TUI phrase is delivered once — failed

Not run. Nothing was typed into the PTY.

### 5. `session/request_permission` with `type: 'diff'` — failed

Not run. No permission request, no option id, no file write.

### 6. `_x.ai/ask_user_question` and `_x.ai/exit_plan_mode` — failed

Not run. The subscription TUI never left sign-in, so it did not emit these dialogs. A local model was not configured in the temp `GROK_HOME` and was not started. The fresh home cannot authenticate; that is a stop, not a reason to switch models.

### 7. Stop the subscriber, TUI PID unchanged, reconnect with no new lines — failed

Not run. There was no stdio subscriber. The TUI was then killed. It was not reconnected.

### 8. Record — failed

PID, missing conversation id, and the step 1 frame are recorded above. No ACP method names were observed. There is no Parley view toggle in this probe.

## Tasks 3–5

Steps 2–7 failed (they were not started after step 1). Tasks 3–5 must not start. Do not substitute sleep/wake or a second writer.
