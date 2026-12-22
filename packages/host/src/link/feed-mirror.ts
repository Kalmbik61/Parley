import { FEED_MAIL_FEATURE, refKey } from '@parley/protocol';
import type { FeedItem, SessionRef } from '@parley/protocol';
import type { Client } from '../client.js';
import type { FeedService } from '../feed/feed-service.js';
import { createFeedItems } from '../guest/feed-answers.js';

export interface MirroredFeed {
  /** In feed order. */
  items: ReadonlyMap<string, FeedItem>;
  /** Grows with every change of the items. */
  revision: number;
  /** Changes when the feed began anew: another process or conversation, so the old ids mean nothing. */
  epoch: number;
}

/**
 * The ordinary feed of the shared sessions, kept once for the view of the people and for the queue of their messages. A
 * running session costs one subscription and one snapshot, then deltas; a stopped one a single snapshot and no
 * subscription, which would hold its feed in memory.
 */
export function createFeedMirror(options: {
  feed: Pick<FeedService, 'subscribe' | 'unsubscribe' | 'snapshot'>;
  /** Whether the session has a process now. */
  live(ref: SessionRef): boolean;
  changed?: (ref: SessionRef) => void;
}) {
  interface State extends MirroredFeed { ref: SessionRef; feed: ReturnType<typeof createFeedItems>; ready: Promise<void>; subscribed: boolean }
  const states = new Map<string, State>();
  let epochs = 0;
  const listener: Client = {
    // Mail items too: a mail pointer is typed by Parley, and the feed shows it as the letters it brought.
    id: 'session-link', name: 'session-link', features: new Set([FEED_MAIL_FEATURE]),
    send(message) {
      if ('event' in message && message.event === 'feed.changed') {
        const data = message.data as { ref: SessionRef; upsert: FeedItem[]; removed: string[] };
        const state = states.get(refKey(data.ref));
        if (state === undefined) return true;
        state.feed.apply(data.upsert, data.removed);
        state.revision += 1;
        options.changed?.(state.ref);
      }
      return true;
    },
    writableLength: () => 0,
    close: () => undefined,
  };
  const drop = (ref: SessionRef): void => {
    const state = states.get(refKey(ref));
    if (state === undefined) return;
    states.delete(refKey(ref));
    if (state.subscribed) options.feed.unsubscribe(state.ref, listener);
  };
  const open = (ref: SessionRef, subscribed: boolean): State => {
    const feed = createFeedItems((incoming, items) => {
      // A prompt under a known id with other text: the feed began anew.
      const anew = incoming.some(item => {
        const held = items.get(item.id);
        return item.kind === 'prompt' && held?.kind === 'prompt' && held.text !== item.text;
      });
      if (anew) state.epoch = ++epochs;
      return anew;
    });
    const state: State = { ref, feed, items: feed.items, revision: 0, epoch: ++epochs, ready: Promise.resolve(), subscribed };
    states.set(refKey(ref), state);
    state.ready = (async () => {
      if (subscribed) options.feed.subscribe(ref, listener);
      feed.prime((await options.feed.snapshot(ref, undefined, undefined, listener)).items);
      state.revision += 1;
    })();
    return state;
  };
  return {
    /** `null` — the feed does not know the session yet; the next call asks again. */
    async read(ref: SessionRef): Promise<MirroredFeed | null> {
      const running = options.live(ref);
      // A start makes the held snapshot old: the running process is followed by deltas.
      if (states.get(refKey(ref))?.subscribed === !running) drop(ref);
      const state = states.get(refKey(ref)) ?? open(ref, running);
      try { await state.ready; }
      catch {
        if (states.get(refKey(ref)) === state) drop(ref);
        return null;
      }
      return state;
    },
    /** The process exited, or nobody follows the session any more. */
    drop,
  };
}
export type FeedMirror = ReturnType<typeof createFeedMirror>;
