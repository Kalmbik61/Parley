import { randomUUID } from 'node:crypto';
import type { FeedItem } from '@parley/protocol';

type Json = Record<string, unknown>;

/**
 * The items of one session's feed, kept from its deltas and one snapshot. Updates keep their place in a Map, so it stays
 * in feed order. `restarted` says that an incoming batch belongs to a feed that began anew.
 */
export function createFeedItems(restarted: (incoming: readonly FeedItem[], items: ReadonlyMap<string, FeedItem>) => boolean) {
  const items = new Map<string, FeedItem>();
  return {
    items: items as ReadonlyMap<string, FeedItem>,
    apply(upsert: readonly FeedItem[], removed: readonly string[]): void {
      if (restarted(upsert, items)) items.clear();
      for (const id of removed) items.delete(id);
      for (const item of upsert) items.set(item.id, item);
    },
    /** The feed as it stands: its order and values win, and an item a delta added meanwhile follows them. */
    prime(snapshot: readonly FeedItem[]): void {
      const later = restarted(snapshot, items) ? [] : [...items.values()];
      items.clear();
      for (const item of snapshot) items.set(item.id, item);
      for (const item of later) if (!items.has(item.id)) items.set(item.id, item);
    },
  };
}

/**
 * The hooks of a guest conversation, told from the ordinary feed of a session whose CLI has no such hooks (Kimi, Qwen,
 * OpenCode, Grok). The feed already puts each vendor's own journal into one shape: a `prompt` item opens a turn, `text`
 * items are what the agent said, and a `turn` item closes it. So the events are the Claude ones: `UserPromptSubmit` with
 * a `prompt_id` for each prompt, then `Stop` (or `StopFailure`) with the last thing the agent said.
 *
 * The id of a feed item is a counter of the feed, which starts again when the feed is read again (another transcript, a
 * new process). So the `prompt_id` told is not the item's id: it is a number of this reader under its own random scope, and
 * a prompt that shows up under a known id with other text is a new prompt of a feed that began anew.
 */
export function createFeedAnswers(deliver: (body: Json) => void, since?: number) {
  const scope = randomUUID();
  let sequence = 0;
  /** The feed id of each prompt told, with its text and the `prompt_id` it was told under. */
  const told = new Map<string, { text: string; promptId: string }>();
  const finished = new Set<string>();

  const scan = (): void => {
    let open: string | null = null;
    let text = '';
    let failed = false;
    for (const item of feed.items.values()) {
      if (item.kind === 'prompt') {
        text = ''; failed = false;
        // A resumed transcript retells what an earlier process heard: only this process's own prompts are turns.
        // A second of slack: vendor journals may keep whole seconds.
        // It is still known, untold: a feed read anew that reuses its id must look restarted.
        if (since !== undefined && Date.parse(item.at) < since - 1000) {
          if (told.get(item.id)?.text !== item.text) told.set(item.id, { text: item.text, promptId: `${scope}:${++sequence}` });
          open = null; continue;
        }
        let known = told.get(item.id);
        if (known?.text !== item.text) {
          known = { text: item.text, promptId: `${scope}:${++sequence}` };
          told.set(item.id, known);
          deliver({ hook_event_name: 'UserPromptSubmit', prompt_id: known.promptId, prompt: item.text });
        }
        open = known.promptId;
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
  /** A prompt under a known id with other text: the feed began anew, and what was held of the old one is gone. */
  const restarted = (upsert: readonly FeedItem[]): boolean =>
    upsert.some(item => item.kind === 'prompt' && told.get(item.id) !== undefined && told.get(item.id)!.text !== item.text);
  const feed = createFeedItems(restarted);
  return {
    /** A delta of the feed. */
    apply(upsert: readonly FeedItem[], removed: readonly string[]): void {
      feed.apply(upsert, removed);
      scan();
    },
    prime(snapshot: readonly FeedItem[]): void {
      feed.prime(snapshot);
      scan();
    },
  };
}
