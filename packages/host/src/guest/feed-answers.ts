import type { FeedItem } from '@parley/protocol';

type Json = Record<string, unknown>;

/**
 * The hooks of a guest conversation, told from the ordinary feed of a session whose CLI has no such hooks (Kimi, Qwen,
 * OpenCode, Grok). The feed already puts each vendor's own journal into one shape: a `prompt` item opens a turn, `text`
 * items are what the agent said, and a `turn` item closes it. So the events are the Claude ones: `UserPromptSubmit` with
 * a `prompt_id` for each prompt, then `Stop` (or `StopFailure`) with the last thing the agent said.
 */
export function createFeedAnswers(deliver: (body: Json) => void) {
  // Updates keep their place in a Map, so it stays in feed order.
  const items = new Map<string, FeedItem>();
  const started = new Set<string>();
  const finished = new Set<string>();

  const scan = (): void => {
    let open: string | null = null;
    let text = '';
    let failed = false;
    for (const item of items.values()) {
      if (item.kind === 'prompt') {
        open = item.id; text = ''; failed = false;
        if (!started.has(item.id)) { started.add(item.id); deliver({ hook_event_name: 'UserPromptSubmit', prompt_id: item.id, prompt: item.text }); }
      } else if (open !== null && !finished.has(open)) {
        if (item.kind === 'text' && item.text !== '') text = item.text;
        // An API error that is only being retried is not an ending.
        else if (item.kind === 'error' && item.retry === undefined) failed = true;
        else if (item.kind === 'turn') {
          finished.add(open);
          deliver(item.interrupted === true || (failed && text === '')
            ? { hook_event_name: 'StopFailure', prompt_id: open, error: item.interrupted === true ? 'interrupted' : 'provider' }
            : { hook_event_name: 'Stop', prompt_id: open, last_assistant_message: text });
        }
      }
    }
  };
  return {
    /** A delta of the feed. */
    apply(upsert: readonly FeedItem[], removed: readonly string[]): void {
      for (const id of removed) items.delete(id);
      for (const item of upsert) items.set(item.id, item);
      scan();
    },
    /** The feed as it stands: its order and values win, and an item a delta added meanwhile follows them. */
    prime(snapshot: readonly FeedItem[]): void {
      const later = [...items.values()];
      items.clear();
      for (const item of snapshot) items.set(item.id, item);
      for (const item of later) if (!items.has(item.id)) items.set(item.id, item);
      scan();
    },
  };
}
