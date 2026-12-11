# Synthetic Qwen Code examples

Handwritten JSONL examples contain invented ids, text, paths and round timestamps.
They remain small files because discovery, indexing, watchers and host feed integration
tests copy transcripts into temporary session directories and read them by path.

| File | Behaviour |
| --- | --- |
| `synthetic-main.jsonl` | Two prompts; hidden thinking and system records; plain and wrapped tools; success and error results; latest usage. |
| `synthetic-resume.jsonl` | Two runs in one transcript, with a completed shell call before the resumed prompt. |

Hook examples are defined directly in `work/events-qwen.test.ts`. These examples
exercise the consumed format fields; they are not recordings of a CLI run.
