import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  addLinkMessage, addSession, claimLinkMessage, closeWorkDb, createSessionLink, createWork, enterSessionLink, feedFromTranscript,
  LIMIT_RETURN_TEXT, limitReturnText, pointerText, readBrief, settleLinkMessage, updateMap,
} from '@parley/core';
import type { LinkTarget, SessionActivity } from '@parley/core';
import type { FeedItem, SessionRef } from '@parley/protocol';
import { GUEST_PAYLOAD_MAX_BYTES, guestServerMessageSchema, type GuestServerMessage, type LinkFeedItem } from '@parley/protocol/remote';
import type { Client } from '../client.js';
import { guestTurnText } from '../guest/turns.js';
import { transcriptNote } from '../sessions/sessions-service.js';
import { createFeedMirror } from './feed-mirror.js';
import { createLinkView } from './view.js';

/** Synthetic: stands for anything private a feed item may carry. */
const PRIVATE = 'private-synthetic-marker';
/** Synthetic launch key. */
const KEY = 'sk-synthetic-0123456789abcdef';
const T0 = Date.parse('2026-01-01T00:00:00.000Z');
const time = (minutes: number) => new Date(T0 + minutes * 60_000).toISOString();

let root: string;
let target: LinkTarget;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'parley-link-view-'));
  vi.stubEnv('PARLEY_HOME', path.join(root, 'home'));
  const projectPath = path.join(root, 'project'); await mkdir(projectPath);
  const map = await createWork(projectPath, { title: 'Synthetic' });
  let sessionId = '';
  await updateMap(projectPath, map.work.id, m => { sessionId = addSession(m, { provider: 'claude', label: 'Synthetic', task: '' }).id; });
  target = { projectPath, workId: map.work.id, sessionId };
});
afterEach(async () => { vi.useRealTimers(); closeWorkDb(); vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); });

let seq = 0;
const prompt = (text: string, extra: Record<string, unknown> = {}): FeedItem =>
  ({ kind: 'prompt', id: `prompt:${++seq}`, at: time(seq), text, images: 0, ...extra }) as FeedItem;
const text = (value: string, extra: Record<string, unknown> = {}): FeedItem =>
  ({ kind: 'text', id: `text:${++seq}`, at: time(seq), messageId: null, text: value, streaming: false, ...extra }) as FeedItem;
const tool = (name: string, extra: Record<string, unknown> = {}): FeedItem =>
  ({ kind: 'tool', id: `tool:${++seq}`, at: time(seq), toolUseId: `call-${seq}`, name, input: {}, status: 'done', ...extra }) as FeedItem;
const item = (kind: string, extra: Record<string, unknown>): FeedItem => ({ kind, id: `${kind}:${++seq}`, at: time(seq), ...extra }) as FeedItem;

interface Segment { id: string; provider?: string; endedAt: string; pages: FeedItem[][]; unavailable?: true; fails?: true }

function setup(overrides: { showHistory?: boolean; now?: number; keys?: string[] } = {}) {
  const feed = {
    items: [] as FeedItem[], client: undefined as Client | undefined,
    subscribe: vi.fn((_ref: SessionRef, client: Client) => { feed.client = client; }),
    unsubscribe: vi.fn(),
    snapshot: vi.fn(async () => ({ items: [...feed.items] }) as never),
    delta(upsert: FeedItem[], removed: string[] = []) { feed.client!.send({ event: 'feed.changed', data: { ref: target, upsert, removed } } as never); },
  };
  const segments: Segment[] = [];
  const history = {
    history: vi.fn(async () => ({ segments: segments.map(({ id, provider, endedAt }) => ({ id, provider: provider ?? 'claude', model: null, endedAt })) })),
    historyPage: vi.fn(async (_ref: SessionRef, id: string, before?: string) => {
      const segment = segments.find(value => value.id === id)!;
      if (segment.fails) throw new Error('synthetic');
      if (segment.unavailable) return { items: [], before: null, unavailable: true as const };
      // The newest page first; `before` asks for the one preceding it.
      const index = before === undefined ? segment.pages.length - 1 : Number(before);
      return { items: segment.pages[index]!, before: index > 0 ? String(index - 1) : null };
    }),
  };
  const state = { running: true, activity: undefined as SessionActivity | undefined, keys: overrides.keys ?? [KEY], keysFail: false, provider: 'claude' as string | undefined, owner: 'Owner', agent: 'Agent' };
  const mirror = createFeedMirror({ feed, live: () => state.running });
  const view = createLinkView({
    mirror, history,
    secrets: async () => { if (state.keysFail) throw new Error('synthetic'); return state.keys; },
    provider: () => state.provider,
    names: () => ({ owner: state.owner, agent: state.agent }),
    agent: () => ({ running: state.running, activity: state.activity }),
  });
  const link = createSessionLink(target, {
    rights: 'write', maxPeople: 4, expiresAt: Number.MAX_SAFE_INTEGER, browser: null, webOrigin: 'https://guest.example.test', accessEpoch: '',
    showHistory: overrides.showHistory ?? true,
  }, overrides.now);
  const enter = (name: string, byte: number) => {
    const key = Buffer.alloc(32, byte).toString('base64url');
    return { key, person: enterSessionLink(link.linkId, key, name).person };
  };
  const guest = enter('Guest', 1);
  const read = async (query: { epoch?: string; after: number } = { after: 0 }, person = guest.person) => {
    const response = await view.read(link, person, query);
    expect(Buffer.byteLength(JSON.stringify(response))).toBeLessThanOrEqual(GUEST_PAYLOAD_MAX_BYTES);
    return guestServerMessageSchema.parse(response) as Extract<GuestServerMessage, { type: 'link.feed' }>;
  };
  const readError = () => view.read(link, guest.person, { after: 0 });
  /** Follows `more` to the end, as the page does. */
  const readAll = async () => {
    const items = new Map<number, LinkFeedItem>();
    let response = await read();
    let requests = 1;
    for (;;) {
      for (const value of response.items) items.set(value.n, value);
      if (!response.more) break;
      response = await read({ epoch: response.epoch, after: response.rev });
      requests += 1;
    }
    return { items: [...items.values()].sort((a, b) => a.n - b.n), requests, last: response };
  };
  let messages = 0;
  const send = (value: string, author = guest, now?: number) =>
    addLinkMessage(link.linkId, author.key, { clientMsgId: `c-${++messages}`, text: value, attachmentIds: [] }, now);
  return { feed, history, segments, state, mirror, view, link, guest, enter, read, readError, readAll, send };
}
const shown = (items: LinkFeedItem[]) => items.map(value => value.kind === 'message' ? `${value.author.kind}: ${value.text}`
  : value.kind === 'tool' ? `tool ${value.name} ${value.status}` : value.kind === 'end' ? `end ${value.outcome}` : 'gone');
const frame = (id: string, value: string, name = 'Guest', extra: Record<string, unknown> = {}) =>
  guestTurnText({ id, author: { kind: 'guest', name }, text: value, attachmentIds: [], ...extra });

it('shows messages, the answers of the agent, tool names with states and how a turn ended', async () => {
  const { feed, readAll } = setup();
  feed.items = [prompt('Question', { images: 2 }), text('Answer'), text('   '), tool('Bash'), tool('Read', { status: 'rejected' }), tool('Edit', { status: 'running' }),
    item('turn', { durationMs: 1 }), prompt('Again'), item('turn', { durationMs: null, interrupted: true }),
    item('error', { error: 'api_error', message: PRIVATE }),
    item('error', { error: 'api_error', message: PRIVATE, retry: { delayMs: 1, attempt: 1, maxAttempts: 2 } }),
    item('error', { error: 'history-record-too-large', message: PRIVATE })];
  const { items, last } = await readAll();
  expect(shown(items)).toEqual(['owner: Question', 'agent: Answer', 'tool Bash done', 'tool Read failed', 'tool Edit running', 'owner: Again', 'end interrupted', 'end failed']);
  expect(items[0]).toMatchObject({ author: { kind: 'owner', name: 'Owner' }, files: 2, at: time(seq - 11) });
  expect(items[1]).toMatchObject({ author: { kind: 'agent', name: 'Agent' }, files: 0 });
  expect(items[1]).not.toHaveProperty('streaming');
  expect(last.rights).toBe('write');
  expect(JSON.stringify(items)).not.toContain(PRIVATE);
});

it('lets nothing private of any kind of item out', async () => {
  const { feed, readAll } = setup({ keys: [] });
  const file = `/synthetic/${PRIVATE}/notes`;
  const child = tool('Read', { agentId: 'sub', input: { file_path: file } });
  const card = { cardId: 'c', state: 'pending', toolUseId: null, toolName: PRIVATE, toolInput: { command: file } };
  feed.items = [
    tool('Bash', { input: { command: `cat ${file}` }, response: { text: PRIVATE, size: 1, truncated: false, images: [{ path: file, mime: 'image/png' }] },
      patch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: [`+${PRIVATE}`] }], mcp: { progress: { progress: 1, message: PRIVATE } } }),
    item('mail', { via: 'check_inbox', toolUseId: PRIVATE, letters: [{ id: 'm-1', from: PRIVATE, fromLabel: PRIVATE, kind: 'note', room: { id: 'r-1', title: PRIVATE }, at: time(1), text: PRIVATE }] }),
    item('permission', { ...card, suggestions: [file], notified: false, permissionPreview: [{ type: 'diff', path: file, oldText: null, newText: PRIVATE }] }),
    item('question', { ...card, questions: [{ question: PRIVATE, header: PRIVATE, options: [{ label: PRIVATE, description: PRIVATE }], multiSelect: false }] }),
    item('plan', { ...card, plan: PRIVATE, planFilePath: file }),
    item('agent', { toolUseId: PRIVATE, agentId: 'sub', agentType: PRIVATE, description: PRIVATE, prompt: PRIVATE, model: PRIVATE, background: false,
      status: 'done', toolCount: 1, children: [child], result: PRIVATE, transcriptPath: file }),
    child,
    item('notice', { notice: { type: 'agent-reported', agentItemId: PRIVATE, agentId: PRIVATE, status: PRIVATE, summary: PRIVATE } }),
    item('error', { error: PRIVATE, message: PRIVATE }),
    prompt(frame('msg-1', 'Visible', 'Guest', { materials: [{ path: file }] })),
    // A kind no rule knows, with every field a shown kind has.
    item('thinking', { text: PRIVATE, name: PRIVATE, status: 'done', interrupted: true }),
    tool('Odd', { status: PRIVATE }),
    tool(`cat ${file}`),
  ];
  const { items } = await readAll();
  expect(shown(items)).toEqual(['tool Bash done', 'tool Agent done', 'end failed', 'guest: Visible', 'tool Tool done']);
  const json = JSON.stringify(items);
  for (const hidden of [PRIVATE, '/synthetic', 'call-', 'tool:', 'prompt:']) expect(json).not.toContain(hidden);
});

it('takes tool names from the title of Grok, or of an unknown vendor, only in the MCP form', async () => {
  const { feed, state, segments, readAll } = setup();
  state.provider = 'grok';
  segments.push({ id: 'seg-1', provider: 'grok', endedAt: time(500), pages: [[tool('whoami')]] });
  feed.items = [tool('uptime'), tool('mcp__parley__report'), tool('Ba\u0007sh')];
  expect(shown((await readAll()).items)).toEqual(['tool Tool done', 'tool Tool done', 'tool Parley done', 'tool Tool done']);
});

it('keeps the titles of an earlier Grok conversation hidden after the provider changed', async () => {
  const { segments, readAll } = setup();
  segments.push({ id: 'seg-1', provider: 'grok', endedAt: time(500), pages: [[tool('whoami')]] });
  expect(shown((await readAll()).items)).toEqual(['tool Tool done']);
});

it('hides what Parley and the CLI typed, not what a person wrote', async () => {
  const { feed, readAll } = setup();
  let briefed = '';
  await updateMap(target.projectPath, target.workId, m => { briefed = addSession(m, { provider: 'claude', label: 'Synthetic', task: PRIVATE }).id; });
  const brief = await readBrief(target.projectPath, target.workId, briefed);
  expect(brief).toContain(PRIVATE);
  const pasted = (value: string) => `\n\n<pasted_content id="0a1b">\n${value}\n</pasted_content id="0a1b">\n`;
  const hidden = [
    brief, pasted(brief), `${PRIVATE} instructions\n\n${brief}`, brief.replaceAll('\n', '\r\n'),
    pointerText([{ roomId: null, from: 's-01', to: [] } as never], []), limitReturnText([], []), pasted(LIMIT_RETURN_TEXT),
    transcriptNote('s-01', PRIVATE, PRIVATE, 'limit'),
    `You continue session s-01 after its previous agent (${PRIVATE}) stopped`,
    `Your brief changed (revision abc is outdated): ${PRIVATE}. Call get_map for the current state before continuing.\n\nQuestion`,
    `You are inside Parley; coordinate through the tools of the parley MCP server. ${PRIVATE}`,
    `/compact keep ${PRIVATE}`, '/clear', '/synthetic-plugin:cancel now', '  /model opus', pasted('/model opus'), `!cat ${PRIVATE}`,
    `<command-name>/x</command-name>${PRIVATE}`, `<local-command-stdout>${PRIVATE}</local-command-stdout>`, `<bash-input>${PRIVATE}</bash-input>`,
    `<task-notification>${PRIVATE}</task-notification>`, `Question\n<system-reminder>\n${PRIVATE}\n</system-reminder>`,
    `<channel source="parley">${PRIVATE}</channel>`, `<environment_context>${PRIVATE}</environment_context>`,
    `This session is being continued from a previous conversation that ran out of context. ${PRIVATE}`,
    `# AGENTS.md instructions for /synthetic\n${PRIVATE}`, `[Request interrupted by user] ${PRIVATE}`, `Owner preparation:\n${PRIVATE}`,
    `<user_shell_command>${PRIVATE}</user_shell_command>`, `<subagent_notification>${PRIVATE}</subagent_notification>`,
    `<turn_aborted>${PRIVATE}</turn_aborted>`, `<skill>\n<name>x</name>\n${PRIVATE}\n</skill>`, `<user-prompt-submit-hook>${PRIVATE}</user-prompt-submit-hook>`,
    `<ide_selection>${PRIVATE}</ide_selection>\nQuestion`, `Look at @notes\n--- Content from referenced files ---\n${PRIVATE}`,
    // A guest frame that does not parse would carry the paths of its materials.
    `${frame('msg-1', PRIVATE)} trailing`,
    '',
  ];
  const visible = ['/Users/synthetic/app.ts is broken', 'What does /compact do?', '!!! urgent', '# Heading', pasted('A long paste')];
  feed.items = [...hidden, ...visible].map(value => prompt(value));
  const { items } = await readAll();
  expect(shown(items)).toEqual(['owner: /Users/synthetic/app.ts is broken', 'owner: What does /compact do?', 'owner: !!! urgent', 'owner: # Heading', 'owner: A long paste']);
});

it('hides the summary a compacted Claude transcript replays as a prompt', async () => {
  const { feed, readAll } = setup();
  const record = (content: string, extra: Record<string, unknown>) =>
    ({ type: 'user', uuid: `u-${++seq}`, timestamp: time(seq), message: { role: 'user', content }, ...extra });
  feed.items = [...feedFromTranscript([
    record(`This session is being continued from a previous conversation that ran out of context. Summary: read ${PRIVATE}`,
      { isCompactSummary: true, isVisibleInTranscriptOnly: true }),
    record('Next question', {}),
  ]).items];
  expect(feed.items).toHaveLength(2);
  expect(shown((await readAll()).items)).toEqual(['owner: Next question']);
});

it('names the authors of guest messages by this link and marks the own ones', async () => {
  const { feed, enter, send, read, guest } = setup();
  const other = enter('Other', 2);
  const mine = send('Mine'), theirs = send('Theirs', other);
  feed.items = [prompt(frame(mine.id, 'Mine', 'Forged')), prompt(frame(theirs.id, 'Theirs', 'Forged')), prompt(frame('msg-old', 'Old', 'Earlier')),
    prompt(guestTurnText({ id: 'msg-owner', author: { kind: 'owner', name: 'Forged' }, text: 'Own', attachmentIds: ['a'] }))];
  const authors = async (person: typeof guest.person) => (await read({ after: 0 }, person)).items.map(value => value.kind === 'message' && value.author);
  expect(await authors(guest.person)).toEqual([
    { kind: 'guest', name: 'Guest', self: true }, { kind: 'guest', name: 'Other' }, { kind: 'guest', name: 'Earlier' }, { kind: 'owner', name: 'Owner' },
  ]);
  expect((await authors(other.person)).slice(0, 2)).toEqual([{ kind: 'guest', name: 'Guest' }, { kind: 'guest', name: 'Other', self: true }]);
  expect((await read()).items[3]).toMatchObject({ files: 1 });
});

it('masks the known launch keys in texts, names and tool names', async () => {
  const short = 'synthetic-second-key';
  const { feed, state, send, readAll, read } = setup({ keys: [KEY, short, ''] });
  state.owner = `Owner ${KEY}`;
  state.agent = `Agent ${short}`;
  send(`waiting ${KEY}`);
  feed.items = [prompt(`key ${KEY} and ${short}`), text(`${KEY}${KEY}`), tool(KEY), tool(`mcp__${short}__run`), prompt(frame('msg-1', KEY, short))];
  const { items } = await readAll();
  expect(shown(items)).toEqual(['owner: key ••• and •••', 'agent: ••••••', 'tool Tool done', 'tool Tool done', 'guest: •••']);
  const json = JSON.stringify(await read());
  expect(json).not.toContain(KEY);
  expect(json).not.toContain(short);
  expect((await read()).waiting[0]!.text).toBe('waiting •••');
});

it('holds back the start of a key while a streaming answer may still complete it', async () => {
  const { feed, read, state } = setup();
  const answer = text('', { streaming: true }) as FeedItem & { text: string };
  feed.items = [answer];
  await read();
  state.running = true;
  for (let length = 1; length <= KEY.length; length++) {
    feed.delta([{ ...answer, text: `Value: ${KEY.slice(0, length)}` } as FeedItem]);
    const value = (await read()).items[0] as Extract<LinkFeedItem, { kind: 'message' }>;
    expect(value.text).toBe(length === KEY.length ? 'Value: •••' : 'Value: ');
    expect(value.streaming).toBe(true);
  }
  // An answer cut off in the middle of a key stays cut after its turn ended.
  feed.delta([{ ...answer, text: `Value: ${KEY.slice(0, 12)}`, streaming: false } as FeedItem]);
  expect(shown((await read()).items)).toEqual(['agent: Value: ']);
  // An ordinary last letter that happens to start a key is not eaten once the answer is complete.
  feed.delta([{ ...answer, text: 'Yes', streaming: false } as FeedItem]);
  expect(shown((await read()).items)).toEqual(['agent: Yes']);
});

it('answers with an error, never a text, while the key values cannot be read', async () => {
  const { feed, state, readError, read } = setup();
  feed.items = [text('Answer')];
  state.keysFail = true;
  expect(await readError()).toEqual({ type: 'guest.error', code: 'unavailable' });
  state.keysFail = false;
  expect(shown((await read()).items)).toEqual(['agent: Answer']);
});

it('keeps masking a key that was replaced while the link lived', async () => {
  const { feed, state, read } = setup();
  feed.items = [text(KEY)];
  await read();
  state.keys = ['synthetic-new-key'];
  feed.delta([text(`${KEY} synthetic-new-key`)]);
  expect(shown((await read()).items)).toEqual(['agent: •••', 'agent: ••• •••']);
});

it('shows only what came after the link began, earlier conversations of that time included', async () => {
  const { feed, segments, history, readAll } = setup({ showHistory: false, now: T0 + 100 * 60_000 });
  const old = { ...text('Before the link'), at: time(99) };
  segments.push(
    { id: 'ended-before', endedAt: time(50), pages: [[text('Never read')]] },
    { id: 'spans', endedAt: time(120), pages: [[text('Never read')], [old], [old, { ...text('Carried'), at: time(101) }]] },
  );
  feed.items = [{ ...tool('Bash'), at: time(10) }, { ...text('Now'), at: time(130) }, { ...text('No time'), at: 'synthetic' }];
  expect(shown((await readAll()).items)).toEqual(['agent: Carried', 'agent: Now']);
  expect(history.historyPage.mock.calls.map(call => call[1])).toEqual(['spans', 'spans']);
});

it('reads earlier conversations newest first, at most 2000 items, and skips what is unavailable', async () => {
  const { feed, segments, history, readAll } = setup();
  const block = (label: string) => Array.from({ length: 100 }, (_, index) => ({ ...tool('Bash'), name: `${label}${index}` }) as FeedItem);
  segments.push(
    { id: 'too-old', endedAt: time(1), pages: [block('z')] },
    { id: 'long', endedAt: time(2), pages: Array.from({ length: 25 }, (_, page) => block(`p${page}-`)) },
    { id: 'broken', endedAt: time(3), pages: [], fails: true },
    { id: 'gone', endedAt: time(4), pages: [], unavailable: true },
    { id: 'newest', endedAt: time(5), pages: [block('n')] },
  );
  feed.items = [text('Live')];
  const { items } = await readAll();
  const names = items.map(value => value.kind === 'tool' ? value.name : '');
  expect(items).toHaveLength(2001);
  expect(names[0]).toBe('p6-0');
  expect(names.slice(-102, -100)).toEqual(['p24-99', 'n0']);
  expect(shown(items.slice(-1))).toEqual(['agent: Live']);
  expect(history.historyPage).not.toHaveBeenCalledWith(expect.anything(), 'too-old', undefined);
  // Read once for an epoch, not on every request.
  expect(history.history).toHaveBeenCalledTimes(1);
});

it('answers with an error and asks again when the list of earlier conversations cannot be read', async () => {
  const { segments, history, readError, read } = setup();
  segments.push({ id: 'seg', endedAt: time(5), pages: [[text('Earlier')]] });
  history.history.mockImplementationOnce(async () => { throw new Error('synthetic'); });
  expect(await readError()).toEqual({ type: 'guest.error', code: 'unavailable' });
  expect(shown((await read()).items)).toEqual(['agent: Earlier']);
});

it('sends changes only, says what is gone and starts over with a new epoch', async () => {
  const { feed, state, read, view, link, history } = setup();
  const answer = text('Half', { streaming: true }), question = prompt('Question'), call = tool('Bash', { status: 'running' });
  feed.items = [question, answer, call];
  const first = await read();
  expect(first.items.map(value => value.n)).toEqual([1, 2, 3]);
  const same = await read({ epoch: first.epoch, after: first.rev });
  expect(same).toMatchObject({ epoch: first.epoch, rev: first.rev, more: false, items: [] });
  feed.delta([{ ...answer, text: 'Whole', streaming: false } as FeedItem]);
  const changed = await read({ epoch: first.epoch, after: same.rev });
  expect(changed.items).toEqual([expect.objectContaining({ n: 2, text: 'Whole' })]);
  // An item removed from the feed and one that no rule shows any more.
  feed.delta([item('notice', { id: call.id, notice: { type: 'session-end', reason: null } })], [question.id]);
  const gone = await read({ epoch: first.epoch, after: changed.rev });
  expect(gone.items.sort((a, b) => a.n - b.n)).toEqual([{ kind: 'gone', n: 1 }, { kind: 'gone', n: 3 }]);
  // A reader that begins anew needs no tombstones; a foreign epoch begins anew.
  expect((await read()).items).toEqual([expect.objectContaining({ n: 2 })]);
  expect((await read({ epoch: 'synthetic', after: gone.rev })).items).toHaveLength(1);
  // The same prompt id with other text: the feed began anew.
  feed.delta([question]);
  feed.delta([{ ...question, text: 'Another transcript' } as FeedItem]);
  const anew = await read({ epoch: first.epoch, after: gone.rev });
  expect(anew.epoch).not.toBe(first.epoch);
  expect(shown(anew.items)).toEqual(['owner: Another transcript']);
  // A process that exits makes the mirror read the feed again.
  state.running = false;
  feed.items = [text('Stopped')];
  const stopped = await read({ epoch: anew.epoch, after: anew.rev });
  expect(stopped.epoch).not.toBe(anew.epoch);
  view.drop(link.linkId);
  expect((await read({ epoch: stopped.epoch, after: stopped.rev })).epoch).not.toBe(stopped.epoch);
  expect(history.history).toHaveBeenCalledTimes(4);
});

it('takes one snapshot of the feed for many requests of many people', async () => {
  const { feed, read, enter, guest, history } = setup();
  const other = enter('Other', 2);
  feed.items = [text('Answer')];
  await Promise.all(Array.from({ length: 10 }, (_, index) => read({ after: 0 }, index % 2 ? other.person : guest.person)));
  for (let call = 0; call < 10; call++) await read();
  expect(feed.snapshot).toHaveBeenCalledTimes(1);
  expect(feed.subscribe).toHaveBeenCalledTimes(1);
  expect(history.history).toHaveBeenCalledTimes(1);
});

it('gives a long conversation whole over several requests, each within the protocol', async () => {
  const { feed, send, readAll, enter } = setup();
  // Long waiting messages must leave room for the longest item.
  const other = enter('Other', 2);
  for (let count = 0; count < 50; count++) { send('\u0001'.repeat(500)); send('w'.repeat(2000), other); }
  const long = 'é'.repeat(30_000), escaped = '\u0001'.repeat(30_000);
  feed.items = [...Array.from({ length: 450 }, (_, index) => text(`short ${index}`)), prompt(long), text(escaped), text('x'.repeat(100_000))];
  const { items, requests, last } = await readAll();
  expect(items).toHaveLength(453);
  expect(requests).toBeGreaterThan(3);
  const tail = items.slice(-3) as Extract<LinkFeedItem, { kind: 'message' }>[];
  expect(tail.map(value => value.cut)).toEqual([true, true, true]);
  for (const value of tail) expect(Buffer.byteLength(JSON.stringify(value.text))).toBeLessThanOrEqual(40_000);
  expect(tail[0]!.text.length).toBeGreaterThan(19_000);
  expect(items[0]).not.toHaveProperty('cut');
  expect(Buffer.byteLength(last.waiting.map(value => value.text).join(''))).toBeLessThanOrEqual(12_000);
});

it('shows the messages that are not in the conversation yet, or never will be', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  const { feed, send, enter, read, guest } = setup();
  const other = enter('Other', 2);
  const settle = (value: ReturnType<typeof send>, state: 'sent' | 'unknown' | 'refused' | 'cancelled') => { claimLinkMessage(value.id); settleLinkMessage(value.id, state); };
  const theirsRefused = send('their refused', other);
  settle(theirsRefused, 'refused');
  settle(send('old failure'), 'refused');
  settle(send('delivered'), 'sent');
  settle(send('unknown'), 'unknown');
  settle(send('cancelled'), 'cancelled');
  const sending = send('sending', other);
  claimLinkMessage(sending.id);
  const queued = send('queued');
  const states = async (person = guest.person) => (await read({ after: 0 }, person)).waiting.map(value => `${value.name}${value.self ? '*' : ''} ${value.text} ${value.state}`);
  expect(await states()).toEqual(['Guest* delivered sending', 'Guest* unknown unknown', 'Guest* cancelled cancelled', 'Other sending sending', 'Guest* queued queued']);
  expect((await states(other.person))[0]).toBe('Other* their refused refused');
  const first = (await read()).waiting[0]!;
  expect(first).toMatchObject({ id: expect.any(String), at: time(0) });
  // In the feed — no longer waiting.
  feed.delta([prompt(frame(queued.id, 'queued'))]);
  expect(await states()).not.toContain('Guest* queued queued');
  // Sent but never seen in the feed: a minute at most.
  vi.setSystemTime(T0 + 61_000);
  expect(await states()).toEqual(['Guest* unknown unknown', 'Guest* cancelled cancelled', 'Other sending sending']);
  // Sent long after it was accepted: the minute starts when it was seen on its way.
  settleLinkMessage(sending.id, 'sent');
  expect(await states()).toContain('Other sending sending');
  vi.setSystemTime(T0 + 122_000);
  expect(await states()).not.toContain('Other sending sending');
});

it('keeps the own messages of the reader when not all the waiting ones fit', async () => {
  const { send, enter, read, guest } = setup();
  const other = enter('Other', 2);
  for (let count = 0; count < 99; count++) send('w'.repeat(200), other);
  const mine = send('Mine');
  const { waiting } = await read({ after: 0 }, guest.person);
  expect(waiting.length).toBeLessThan(100);
  expect(waiting.at(-1)).toMatchObject({ id: mine.id, self: true });
});

it('says what the agent is doing', async () => {
  const { feed, state, read } = setup();
  const value = async () => (await read()).agent;
  const activity = (extra: Partial<SessionActivity>) => { state.activity = { activity: 'idle', heldByBackground: false, ...extra } as SessionActivity; };
  feed.items = [prompt('Question'), item('turn', { durationMs: 1 })];
  expect(await value()).toBe('ready');
  activity({ activity: 'working' });
  expect(await value()).toBe('working');
  activity({ activity: 'working', heldByBackground: true });
  expect(await value()).toBe('ready');
  feed.delta([prompt('Next')]);
  expect(await value()).toBe('working');
  activity({ activity: 'blocked' });
  expect(await value()).toBe('waiting');
  activity({});
  const card = item('question', { cardId: 'c', state: 'pending', toolUseId: null, toolName: 'AskUserQuestion', toolInput: {}, questions: [] });
  feed.delta([card]);
  expect(await value()).toBe('waiting');
  feed.delta([{ ...card, state: 'answered' } as FeedItem]);
  expect(await value()).toBe('working');
  state.running = false;
  expect(await value()).toBe('stopped');
});
