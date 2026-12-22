/**
 * What the people of a session link see of the conversation. A security boundary: the feed holds commands, file contents,
 * paths, cards, mail and the prompts Parley typed, so an item leaves only as far as a rule here names it. A kind, a status
 * or a program-typed prompt that no rule knows is not shown.
 */
import { randomUUID } from 'node:crypto';
import { isPointerText, linkMessage, linkMessages, turnActive } from '@parley/core';
import type { LinkMessage, LinkPerson, SessionActivity, ShareLink } from '@parley/core';
import type { FeedItem, SessionRef } from '@parley/protocol';
import {
  GUEST_ACTIVITY_NAME_MAX, GUEST_PAYLOAD_MAX_BYTES, LINK_FEED_MAX_ITEMS, LINK_TEXT_MAX_BYTES, parseGuestTurn,
  type GuestServerMessage, type LinkAgentState, type LinkFeedItem, type LinkWaiting,
} from '@parley/protocol/remote';
import type { FeedService } from '../feed/feed-service.js';
import { protectedSuffixLength } from '../guest/redact.js';
import type { FeedMirror, MirroredFeed } from './feed-mirror.js';

const HISTORY_MAX_ITEMS = 2_000;
const MASK = '•••';
/** A start of a key this long is held back even in a finished text: an answer cut off in the middle leaves one there. */
const CUT_KEY_MIN = 8;
const WAITING_TEXT_MAX_BYTES = 12_000;
/** What `waiting` may take of a message, so that the longest item still fits beside it. */
const WAITING_MAX_BYTES = 18_000;
const WAITING_MAX = 100;
/** A sent message the feed has not shown yet stays in `waiting` this long. */
const SENT_SHOWN_MS = 60_000;

/** What Parley and the CLIs type at the start of a prompt. */
const PROGRAM_HEAD = /^\s*(?:You continue (?:session s-\d+ after |this conversation as @)|Your brief changed \(revision |You are inside Parley;|Owner preparation:\n|This session is being continued from a previous conversation|# AGENTS\.md instructions for |\[Request interrupted by user)/;
/** Wrappers of the CLIs, wherever they stand: a prompt that carries one is not only what a person wrote. */
const PROGRAM_TAG = /<\/?(?:command-(?:name|message|args)|local-command-[a-z-]+|bash-(?:input|stdout|stderr)|task-notification|system-reminder|channel(?=\s+source=)|teammate-message|cross-session-message|agent-message|environment_context|user_instructions|user_shell_command|subagent_notification|turn_aborted|skill(?=>\s*<name>)|ide_[a-z_]+|new-diagnostics|[a-z-]+-hook)\b/i;
/** What Qwen Code appends to a prompt that names files with `@`. */
const FILE_CONTENTS = '--- Content from referenced files ---';
/** A slash command or a shell line. A path (`/Users/a/b`) has a second slash and is neither. */
const COMMAND = /^\s*(?:\/[^\s/]+(?:\s|$)|!(?![\s!]))/;
/** Claude Code wraps a long paste in tags of its own. */
const PASTED = /\n*<pasted_content id="([0-9a-f]+)">\n([\s\S]*?)\n<\/pasted_content id="\1">\n*/g;
/** Errors that are notes of the feed about itself, not the end of a turn. */
const FEED_NOTES: ReadonlySet<string> = new Set(['history-record-too-large', 'history-item-too-large', 'kimi-native-history']);
const STEP = new Map<string, 'running' | 'done' | 'failed'>([['running', 'running'], ['done', 'done'], ['failed', 'failed'], ['rejected', 'failed']]);

type Unnumbered<T> = T extends unknown ? Omit<T, 'n'> : never;
type Shown = Unnumbered<Exclude<LinkFeedItem, { kind: 'gone' }>>;
/** `person` — whose message it is: `self` differs from one reader to another. */
interface Found { view: Shown; person?: string | undefined }
/** `rev` 0 — never shown; shown and then hidden or removed — `found` is `null`. */
interface Entry { n: number; rev: number; json: string; found: Found | null }
interface Earlier { id: string; item: FeedItem; provider: string }
interface Epoch {
  id: string; mirror: number; earlier: Promise<Earlier[]>; entries: Map<string, Entry>; rev: number; nextN: number;
  /** What the entries were made of. */
  synced?: string;
}
interface LinkState {
  epoch?: Epoch;
  /** Every key value seen: one replaced meanwhile may still stand in an older message. */
  keys: Set<string>;
  /** Ids of the messages that have shown up in the conversation. */
  arrived: Set<string>;
  /** Ids of the messages seen on their way, and when a sent one was first seen so. */
  pending: Set<string>;
  sentSince: Map<string, number>;
}
interface Query { epoch?: string | undefined; after: number }

const unavailable: GuestServerMessage = { type: 'guest.error', code: 'unavailable' };
const jsonBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value));

/** Replaces the known keys. `growing` — the text may go on, so an end that could begin a key is held back. */
function mask(raw: string, keys: ReadonlySet<string>, growing: boolean): string {
  const text = Buffer.from(raw).toString('utf8');
  const bytes = Buffer.from(text);
  let hold = protectedSuffixLength(keys, bytes);
  if (!growing && hold < CUT_KEY_MIN) hold = 0;
  const end = hold === 0 ? text.length : bytes.subarray(0, bytes.length - hold).toString('utf8').length;
  const ranges: [number, number][] = [];
  for (const key of keys) for (let at = text.indexOf(key); at !== -1; at = text.indexOf(key, at + 1)) ranges.push([at, at + key.length]);
  let out = '';
  let done = 0;
  // A key found whole is masked even where its own end could begin it again.
  for (const [from, to] of ranges.sort((a, b) => a[0] - b[0])) {
    if (from >= done) out += text.slice(done, Math.min(from, end)) + MASK;
    done = Math.max(done, to);
  }
  return out + text.slice(done, Math.max(done, end));
}

/** The text cut to `max` bytes as a JSON string. */
function fit(text: string, max: number): { text: string; cut?: true } {
  if (jsonBytes(text) <= max) return { text };
  let size = 2;
  let end = 0;
  for (const character of text) {
    size += jsonBytes(character) - 2;
    if (size > max) break;
    end += character.length;
  }
  return { text: text.slice(0, end), cut: true };
}

const label = (value: string, fallback: string, max: number, keys: ReadonlySet<string>): string =>
  Buffer.from(mask(value.replace(/[\p{Cc}\p{Cf}]/gu, ''), keys, false).trim().slice(0, max)).toString('utf8') || fallback;

/** As `stepName` of the guest activity. A title of Grok can be the command itself, so only the MCP form says a name. */
function toolName(raw: string, provider: string | undefined, keys: ReadonlySet<string>): string {
  let name = raw.replace(/[\p{Cc}\p{Cf}]/gu, '');
  if (name.startsWith('mcp__')) { const server = name.split('__')[1]!; name = server.charAt(0).toUpperCase() + server.slice(1); }
  else if (provider === undefined || provider === 'grok') return 'Tool';
  if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(name)) return 'Tool';
  if ([...keys].some(key => raw.includes(key) || name.includes(key))) return 'Tool';
  return name.slice(0, GUEST_ACTIVITY_NAME_MAX);
}

export function createLinkView(options: {
  mirror: Pick<FeedMirror, 'read'>;
  history: Pick<FeedService, 'history' | 'historyPage'>;
  /** The values of the launch keys; a rejection shows no text at all. */
  secrets(ref: SessionRef): Promise<readonly string[]>;
  provider(ref: SessionRef): string | undefined;
  names(ref: SessionRef): { owner: string; agent: string };
  agent(ref: SessionRef): { running: boolean; activity: SessionActivity | undefined };
}) {
  const links = new Map<string, LinkState>();

  /** The conversations before the live one, newest first until the limit; what cannot be read is left out. */
  const earlier = async (ref: SessionRef, since: number | null): Promise<Earlier[]> => {
    const { segments } = await options.history.history(ref);
    let found: Earlier[] = [];
    for (let index = segments.length - 1; index >= 0 && found.length < HISTORY_MAX_ITEMS; index -= 1) {
      const segment = segments[index]!;
      if (since !== null && !(Date.parse(segment.endedAt) >= since)) continue;
      const part: FeedItem[] = [];
      let before: string | undefined;
      try {
        do {
          const page = await options.history.historyPage(ref, segment.id, before);
          if (page.unavailable) break;
          part.unshift(...page.items);
          before = page.before ?? undefined;
          // Pages go back in time: one wholly before the start of the link ends the search.
          if (since !== null && page.items.length > 0 && page.items.every(item => Date.parse(item.at) < since)) break;
        } while (before !== undefined && found.length + part.length < HISTORY_MAX_ITEMS);
      } catch { /* The pages read so far stay. */ }
      found = [...part.slice(-(HISTORY_MAX_ITEMS - found.length)).map(item => ({ id: `h:${segment.id}:${item.id}`, item, provider: segment.provider })), ...found];
    }
    return found;
  };

  /** A prompt: a message of a person of a link, or of the owner, or nothing when a program typed it. */
  const message = (link: ShareLink, item: Extract<FeedItem, { kind: 'prompt' }>, at: string, names: { owner: string }, keys: ReadonlySet<string>): Found | null => {
    const show = (kind: 'owner' | 'guest', name: string, raw: string, files: number, person?: string): Found | null => {
      const value = fit(mask(raw, keys, false), LINK_TEXT_MAX_BYTES);
      if (value.text.trim() === '' && files === 0) return null;
      return { view: { kind: 'message', at, author: { kind, name: label(name, kind === 'owner' ? 'Owner' : 'Guest', 128, keys) }, ...value, files: Math.min(files, 16) }, person };
    };
    const frame = parseGuestTurn(item.text);
    if (frame !== null) {
      const known = linkMessage(frame.id);
      const own = known?.linkId === link.linkId ? known : null;
      return show(frame.author.kind, own?.name ?? (frame.author.kind === 'owner' ? names.owner : frame.author.name), frame.text, frame.attachmentIds.length, own?.personId);
    }
    let text = item.text.replace(/\r\n?/g, '\n');
    const unwrapped = text.replace(PASTED, '\n$2\n');
    if (unwrapped !== text) text = unwrapped.trim();
    if (
      // A frame that does not parse would show the paths of its materials.
      text.includes('"parley.guest.turn"')
      // The launch brief, wherever it stands: a session layer can come before it.
      || text.includes('# Workspace ') && text.includes('\nBrief revision: ')
      || text.includes(FILE_CONTENTS)
      || isPointerText(text) || PROGRAM_HEAD.test(text) || PROGRAM_TAG.test(text) || COMMAND.test(text)
    ) return null;
    return show('owner', names.owner, text, item.images);
  };

  /** The white list. */
  const project = (link: ShareLink, item: FeedItem, provider: string | undefined, names: { owner: string; agent: string }, keys: ReadonlySet<string>): Found | null => {
    const time = Date.parse(item.at);
    if (!Number.isFinite(time) || link.visibleFrom !== null && !(time >= Date.parse(link.visibleFrom))) return null;
    const at = new Date(time).toISOString();
    switch (item.kind) {
      case 'prompt':
        return message(link, item, at, names, keys);
      case 'text': {
        // Claude Code writes a failed request into the answer, details included.
        if (/^\s*API Error:/.test(item.text)) return null;
        const value = fit(mask(item.text, keys, item.streaming || item.truncated === true), LINK_TEXT_MAX_BYTES);
        if (value.text.trim() === '') return null;
        return { view: {
          kind: 'message', at, author: { kind: 'agent', name: label(names.agent, 'Agent', 128, keys) }, ...value, files: 0,
          ...(item.truncated === true ? { cut: true as const } : {}), ...(item.streaming ? { streaming: true as const } : {}),
        } };
      }
      case 'tool':
      case 'agent': {
        const status = STEP.get(item.status);
        if (status === undefined || item.kind === 'tool' && item.agentId !== undefined) return null;
        return { view: { kind: 'tool', at, name: item.kind === 'agent' ? 'Agent' : toolName(item.name, provider, keys), status } };
      }
      case 'turn':
        return item.interrupted === true ? { view: { kind: 'end', at, outcome: 'interrupted' } } : null;
      case 'error':
        return item.retry === undefined && !FEED_NOTES.has(item.error) ? { view: { kind: 'end', at, outcome: 'failed' } } : null;
      default:
        return null;
    }
  };

  /** Brings the entries of an epoch up to the feed: what differs gets a new revision. */
  const sync = (link: ShareLink, ref: SessionRef, state: LinkState, epoch: Epoch, history: readonly Earlier[], feed: MirroredFeed): void => {
    const names = options.names(ref);
    const provider = options.provider(ref);
    const basis = JSON.stringify([feed.revision, state.keys.size, provider, names.owner, names.agent]);
    if (epoch.synced === basis) return;
    const present = new Set<string>();
    const put = (id: string, item: FeedItem, vendor: string | undefined) => {
      present.add(id);
      const frame = item.kind === 'prompt' ? parseGuestTurn(item.text) : null;
      if (frame !== null) state.arrived.add(frame.id);
      let entry = epoch.entries.get(id);
      if (entry === undefined) epoch.entries.set(id, entry = { n: epoch.nextN++, rev: 0, json: '', found: null });
      const found = project(link, item, vendor, names, state.keys);
      const json = found === null ? '' : JSON.stringify(found);
      if (entry.json === json) return;
      entry.json = json;
      entry.found = found;
      entry.rev = ++epoch.rev;
    };
    for (const { id, item, provider: vendor } of history) put(id, item, vendor);
    for (const [id, item] of feed.items) put(id, item, provider);
    for (const [id, entry] of epoch.entries) {
      if (present.has(id)) continue;
      if (entry.rev === 0) epoch.entries.delete(id);
      else if (entry.found !== null) { entry.json = ''; entry.found = null; entry.rev = ++epoch.rev; }
    }
    epoch.synced = basis;
  };

  /** The messages of the link that are not in the conversation yet, or never will be. */
  const waiting = (link: ShareLink, person: LinkPerson, state: LinkState): LinkWaiting[] => {
    const messages = linkMessages(link.linkId);
    const lastSent = new Map(messages.flatMap((value, index) => value.state === 'sent' ? [[value.personId, index] as const] : []));
    const now = Date.now();
    const found: { message: LinkMessage; state: LinkWaiting['state'] }[] = [];
    for (const [index, value] of messages.entries()) {
      if (state.arrived.has(value.id)) continue;
      if (value.state === 'queued' || value.state === 'sending') {
        state.pending.add(value.id);
        found.push({ message: value, state: value.state });
      } else if (value.state === 'sent') {
        let since = state.sentSince.get(value.id);
        if (since === undefined) state.sentSince.set(value.id, since = state.pending.has(value.id) ? now : value.at);
        if (now - since < SENT_SHOWN_MS) found.push({ message: value, state: 'sending' });
      } else if (value.personId === person.personId && !((lastSent.get(value.personId) ?? -1) > index)) {
        found.push({ message: value, state: value.state });
      }
    }
    let textLeft = WAITING_TEXT_MAX_BYTES;
    const all = found.map(({ message: value, state: delivery }, index): LinkWaiting => {
      const text = fit(mask(value.text, state.keys, false), Math.floor(textLeft / (found.length - index)) + 2);
      textLeft -= jsonBytes(text.text) - 2;
      const own = value.personId === person.personId;
      return { id: value.id, at: new Date(value.at).toISOString(), name: label(value.name, 'Guest', 64, state.keys), ...(own ? { self: true as const } : {}), ...text, state: delivery };
    });
    // Too many to carry: the reader's own newest first, then those next in line.
    const kept = new Set<LinkWaiting>();
    let size = 0;
    for (const value of [...all.filter(item => item.self).reverse(), ...all.filter(item => !item.self)]) {
      size += jsonBytes(value);
      if (size > WAITING_MAX_BYTES || kept.size === WAITING_MAX) break;
      kept.add(value);
    }
    return all.filter(value => kept.has(value));
  };

  const agentState = (ref: SessionRef, feed: MirroredFeed): LinkAgentState => {
    const { running, activity } = options.agent(ref);
    if (!running) return 'stopped';
    const items = [...feed.items.values()];
    if (activity?.activity === 'blocked' || items.some(item => (item.kind === 'permission' || item.kind === 'question' || item.kind === 'plan') && item.state === 'pending')) return 'waiting';
    return turnActive(items) || activity?.activity === 'working' && !activity.heldByBackground ? 'working' : 'ready';
  };

  const answer = (link: ShareLink, person: LinkPerson, query: Query, ref: SessionRef, state: LinkState, epoch: Epoch, feed: MirroredFeed): GuestServerMessage => {
    const after = query.epoch === epoch.id ? query.after : 0;
    // A reader that begins anew has nothing to take back.
    const changed = [...epoch.entries.values()].filter(entry => entry.rev > after && (entry.found !== null || after > 0)).sort((a, b) => a.rev - b.rev);
    const response = {
      type: 'link.feed' as const, epoch: epoch.id, rev: epoch.rev, more: false, agent: agentState(ref, feed), rights: person.rights,
      items: [] as LinkFeedItem[], waiting: waiting(link, person, state),
    };
    let size = jsonBytes(response);
    let last = after;
    for (const { n, rev, found } of changed) {
      let value: LinkFeedItem = { kind: 'gone', n };
      if (found !== null) {
        value = { ...found.view, n };
        if (value.kind === 'message' && found.person === person.personId) value = { ...value, author: { ...value.author, self: true } };
      }
      size += jsonBytes(value) + 1;
      if (response.items.length === LINK_FEED_MAX_ITEMS || size > GUEST_PAYLOAD_MAX_BYTES) {
        response.more = true;
        response.rev = last;
        break;
      }
      response.items.push(value);
      last = rev;
    }
    return response;
  };

  return {
    async read(link: ShareLink, person: LinkPerson, query: Query): Promise<GuestServerMessage> {
      const ref: SessionRef = { projectPath: link.projectPath, workId: link.workId, sessionId: link.sessionId };
      const state: LinkState = links.get(link.linkId) ?? { keys: new Set(), arrived: new Set(), pending: new Set(), sentSince: new Map() };
      links.set(link.linkId, state);
      try {
        // Again when the feed begins anew while the earlier conversations or the keys are being read.
        for (let attempt = 0; attempt < 3; attempt += 1) {
          const feed = await options.mirror.read(ref);
          if (feed === null) break;
          let epoch = state.epoch;
          if (epoch?.mirror !== feed.epoch) {
            const since = link.visibleFrom === null ? null : Date.parse(link.visibleFrom);
            epoch = state.epoch = { id: randomUUID(), mirror: feed.epoch, earlier: earlier(ref, since), entries: new Map(), rev: 0, nextN: 1 };
          }
          let history: Earlier[];
          try { history = await epoch.earlier; }
          catch (error) {
            if (state.epoch === epoch) delete state.epoch;
            throw error;
          }
          for (const key of await options.secrets(ref)) if (key !== '') state.keys.add(key);
          // The link ended meanwhile.
          if (links.get(link.linkId) !== state) break;
          if (state.epoch !== epoch || feed.epoch !== epoch.mirror) continue;
          sync(link, ref, state, epoch, history, feed);
          return answer(link, person, query, ref, state, epoch, feed);
        }
        return unavailable;
      } catch {
        return unavailable;
      }
    },
    /** The link ended. */
    drop(linkId: string): void {
      links.delete(linkId);
    },
  };
}
export type LinkView = ReturnType<typeof createLinkView>;
