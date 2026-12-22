import { FEED_MAIL_FEATURE, refKey } from '@parley/protocol';
import type { FeedItem, SessionRef } from '@parley/protocol';
import { GUEST_ACTIVITY_MAX_STEPS, GUEST_ACTIVITY_NAME_MAX, parseGuestTurn, type GuestActivity } from '@parley/protocol/remote';
import type { Client } from '../client.js';
import type { FeedService } from '../feed/feed-service.js';
import { createFeedItems } from './feed-answers.js';

/** One round as the feed shows it: `open` while no end of turn and no next prompt followed. */
export interface GuestRoundActivity { open: boolean; steps: GuestActivity['steps']; skipped: number }

/**
 * What the agent does on the rounds of a guest chat, for the guest: tool names and step states only. Nothing else of a feed
 * item (input, response, patch, path, ids) may leave here. A running session costs one subscription and one snapshot, then
 * deltas; a stopped one a single snapshot and no subscription, which would hold its feed in memory.
 */
export function createGuestActivity(options: {
  feed: Pick<FeedService, 'subscribe' | 'unsubscribe' | 'snapshot'>;
  containsSecret(ref: SessionRef, bytes: Uint8Array): boolean;
  /** Whether the session has a process now. */
  live(ref: SessionRef): boolean;
  /** From the card itself: the works list lags right after a start. */
  provider(ref: SessionRef): string | undefined;
}) {
  interface State {
    ref: SessionRef; feed: ReturnType<typeof createFeedItems>; ready: Promise<void>; subscribed: boolean;
    /** Parsed once per change of the feed: every poll of every guest reads it. */
    rounds?: Map<string, GuestRoundActivity> | undefined;
  }
  const states = new Map<string, State>();
  const listener: Client = {
    // Mail items too: a mail pointer ends a round.
    id: 'guest-activity', name: 'guest-activity', features: new Set([FEED_MAIL_FEATURE]),
    send(message) {
      if ('event' in message && message.event === 'feed.changed') {
        const data = message.data as { ref: SessionRef; upsert: FeedItem[]; removed: string[] };
        const state = states.get(refKey(data.ref));
        if (state === undefined) return true;
        state.feed.apply(data.upsert, data.removed);
        state.rounds = undefined;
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
    // A prompt under a known id with other text: the feed began anew.
    const feed = createFeedItems((incoming, items) => incoming.some(item => {
      const held = items.get(item.id);
      return item.kind === 'prompt' && held?.kind === 'prompt' && held.text !== item.text;
    }));
    const state: State = { ref, feed, ready: Promise.resolve(), subscribed };
    states.set(refKey(ref), state);
    state.ready = (async () => {
      if (subscribed) options.feed.subscribe(ref, listener);
      feed.prime((await options.feed.snapshot(ref, undefined, undefined, listener)).items);
    })();
    return state;
  };
  const stepName = (ref: SessionRef, raw: string, titled: boolean): string => {
    let name = raw.replace(/[\p{Cc}\p{Cf}]/gu, '');
    if (name.startsWith('mcp__')) { const server = name.split('__')[1]!; name = server.charAt(0).toUpperCase() + server.slice(1); }
    else if (titled) return 'Tool';
    if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(name)) return 'Tool';
    if ([raw, name].some(value => options.containsSecret(ref, Buffer.from(value)))) return 'Tool';
    return name.slice(0, GUEST_ACTIVITY_NAME_MAX);
  };
  /** The rounds by the id of their message. Work after a round (an owner's prompt, a background turn) belongs to none. */
  const rounds = (ref: SessionRef, items: Iterable<FeedItem>): Map<string, GuestRoundActivity> => {
    const found = new Map<string, GuestRoundActivity>();
    let current: GuestRoundActivity | undefined;
    // Grok names a call by its title, which can be the command itself (`whoami`), so only the MCP form says a name. An
    // unknown vendor is read the same way.
    const provider = options.provider(ref);
    const titled = provider === undefined || provider === 'grok';
    for (const item of items) {
      // A mail pointer is a prompt too: the Host typed it, and the feed shows it as the letters it brought.
      if (item.kind === 'prompt' || item.kind === 'turn' || (item.kind === 'mail' && item.via === 'pointer')) {
        if (current) current.open = false;
        current = undefined;
        const turn = item.kind === 'prompt' ? parseGuestTurn(item.text) : null;
        if (turn === null) continue;
        current = found.get(turn.id) ?? { open: true, steps: [], skipped: 0 };
        current.open = true;
        found.set(turn.id, current);
      } else if (current && (item.kind === 'agent' || (item.kind === 'tool' && item.agentId === undefined))) {
        current.steps.push({ name: item.kind === 'agent' ? 'Agent' : stepName(ref, item.name, titled), status: item.status === 'rejected' ? 'failed' : item.status });
        if (current.steps.length > GUEST_ACTIVITY_MAX_STEPS) { current.steps.shift(); current.skipped += 1; }
      }
    }
    return found;
  };
  return {
    /** Never fails: a feed that does not know the session yet gives nothing, and the next call subscribes again. */
    async read(ref: SessionRef): Promise<Map<string, GuestRoundActivity>> {
      const running = options.live(ref);
      // A start makes the held snapshot old: the running process is followed by deltas.
      if (states.get(refKey(ref))?.subscribed === !running) drop(ref);
      const state = states.get(refKey(ref)) ?? open(ref, running);
      try { await state.ready; }
      catch {
        if (states.get(refKey(ref)) === state) drop(ref);
        return new Map();
      }
      return state.rounds ??= rounds(ref, state.feed.items.values());
    },
    /** The process exited or the guest session closed. */
    drop,
  };
}
