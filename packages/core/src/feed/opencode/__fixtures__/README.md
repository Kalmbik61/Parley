# OpenCode 2.x synthetic fixtures

Handwritten synthetic examples use invented ids, paths and text, with only the
format fields needed by the parsers. No CLI run recordings are stored here.

| File | Behaviour |
| --- | --- |
| `events-turn.jsonl` | Session start, prompt, MCP tool lifecycle, usage and successful stop. |
| `events-more.jsonl` | Permission, tool failure (including completed execute with metadata.error), interrupted and failed execution, foreign-session and non-user events. |
| `messages-main.json` | Prompt, reasoning, text, tools, idle, streaming and unknown message types. |
| `messages-mail.json` | Execute results for check_inbox, wait_for, and read_room. |

Newest-first ordering, execute errors and model errors are handwritten directly
in `apply-opencode.test.ts`. Combined event lifecycles are in `events.test.ts`;
the host feed test defines its own small HTTP response.
