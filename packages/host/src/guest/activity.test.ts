import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { addSession, closeWorkDb, createGuestStore, createWork, registerPreparedGuestSession, updateMap } from '@parley/core';
import type { GuestSessionRef } from '@parley/core';
import type { FeedItem } from '@parley/protocol';
import { GUEST_PAYLOAD_MAX_BYTES, guestServerMessageSchema, type GuestServerMessage } from '@parley/protocol/remote';
import type { Client } from '../client.js';
import { HostError } from '../errors.js';
import { createGuestActivity } from './activity.js';
import { createGuestConversation } from './conversation.js';
import { guestTurnText, type GuestSend } from './turns.js';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { fakeFeedDeps, hookRequest } from '../../test/feed-fakes.js';
import { createFeedService } from '../feed/feed-service.js';

const SECRET = 'sk-synthetic-0123456789abcdef';
const key = Buffer.alloc(32, 1).toString('base64url');
const at = '2026-01-01T00:00:00.000Z';
let root: string;
let ref: GuestSessionRef;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'parley-activity-'));
  vi.stubEnv('PARLEY_HOME', path.join(root, 'home'));
  const projectPath = path.join(root, 'project'); await mkdir(projectPath);
  const map = await createWork(projectPath, { title: 'Synthetic guest' });
  let sessionId = '';
  await updateMap(projectPath, map.work.id, m => { sessionId = addSession(m, { provider: 'claude', label: 'Synthetic', task: '' }).id; });
  ref = registerPreparedGuestSession({ projectPath, workId: map.work.id, sessionId });
});
afterEach(async () => { closeWorkDb(); vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); });

let seq = 0;
const prompt = (text: string): FeedItem => ({ kind: 'prompt', id: `prompt:${++seq}`, at, text, images: 0 });
const round = (id: string) => prompt(guestTurnText({ id, author: { kind: 'guest', name: 'Guest' }, text: 'Synthetic', attachmentIds: [] }));
const tool = (name: string, extra: Record<string, unknown> = {}): FeedItem =>
  ({ kind: 'tool', id: `tool:${++seq}`, at, toolUseId: `call-${seq}`, name, input: {}, status: 'done', ...extra }) as FeedItem;
const end = (): FeedItem => ({ kind: 'turn', id: `turn:${++seq}`, at, durationMs: 1 });

function setup(send: GuestSend = async () => 'submitted', provider: string | null = 'claude') {
  const feed = {
    items: [] as FeedItem[], client: undefined as Client | undefined,
    subscribe: vi.fn((_ref: unknown, client: Client) => { feed.client = client; }),
    unsubscribe: vi.fn(),
    snapshot: vi.fn(async () => ({ items: [...feed.items] }) as never),
    delta(upsert: FeedItem[], removed: string[] = []) { feed.client!.send({ event: 'feed.changed', data: { ref, upsert, removed } } as never); },
  };
  let running = true;
  const vendor = vi.fn(() => provider ?? undefined);
  const activity = createGuestActivity({ feed, containsSecret: (_target, bytes) => Buffer.from(bytes).includes(SECRET), provider: vendor, live: () => running });
  const conversation = createGuestConversation({ send, ownerName: () => 'Owner', agentName: () => 'Agent', hasRun: () => running, activity: target => activity.read(target) });
  const store = createGuestStore(ref);
  const bind = () => {
    const proof = store.issue({ guestName: 'Guest', expiresAt: Date.now() + 60000, webOrigin: 'https://guest.example.test' });
    store.bind(proof, key); conversation.onBound(ref, proof, key);
    return { proof, guestKey: key };
  };
  return { feed, activity, conversation, store, bind, vendor, stop: () => { running = false; }, start: () => { running = true; } };
}
let clientSeq = 0;
const message = (store: ReturnType<typeof createGuestStore>) =>
  store.append({ author: { kind: 'owner', name: 'Owner' }, clientMsgId: `c-${++clientSeq}`, text: 'Synthetic', attachmentIds: [] }).id;
const request = { type: 'chat.history' as const, afterSeq: 0, limit: 100, includeActivity: true as const };
const page = (response: GuestServerMessage) => {
  guestServerMessageSchema.parse(response);
  return response as Extract<GuestServerMessage, { type: 'chat.history' }>;
};

it('gives the guest tool names and states, never the input, the response or the ids', async () => {
  const { feed, conversation, store, bind } = setup();
  const guest = bind();
  const id = message(store);
  feed.items = [round(id), tool('Bash', { input: { command: `cat /synthetic/private/notes ${SECRET}` }, response: { text: SECRET, size: 1, truncated: false },
    patch: [{ lines: ['/synthetic/private/notes'] }] }), end()];
  const response = await conversation.request(ref, request, guest);
  expect(page(response).activity).toEqual([{ replyTo: id, working: false, steps: [{ name: 'Bash', status: 'done' }] }]);
  const json = JSON.stringify(response);
  for (const hidden of ['cat ', '/synthetic', SECRET, 'call-', 'tool:', 'prompt:']) expect(json).not.toContain(hidden);
});

it('shows the work of shared rounds only, not of the preparation or of the owner prompts in the terminal', async () => {
  const { feed, conversation, store, bind } = setup();
  const preparation = message(store);
  const guest = bind();
  const shared = message(store);
  const next = message(store);
  feed.items = [
    round(preparation), tool('Glob'), end(),
    round(shared), tool('Bash'), end(), tool('Background'),
    prompt('owner in the terminal'), tool('Read'), end(),
    // Without an end of turn the next prompt closes the round.
    round(next), tool('Edit'), prompt('owner again'), tool('Write'),
    round(next), tool('Grep'), { kind: 'mail', id: 'mail:m-1', at, via: 'pointer', toolUseId: null, letters: [] }, tool('Fetch'),
  ];
  expect(page(await conversation.request(ref, request, guest)).activity).toEqual([
    { replyTo: shared, working: false, steps: [{ name: 'Bash', status: 'done' }] },
    { replyTo: next, working: false, steps: [{ name: 'Edit', status: 'done' }, { name: 'Grep', status: 'done' }] },
  ]);
});

it('keeps only top-level steps, shortens names and replaces what is not a plain name', async () => {
  const { feed, conversation, store, bind } = setup();
  const guest = bind();
  const id = message(store);
  feed.items = [round(id), tool('mcp__parley__report'), tool('Ba\u0007sh', { status: 'rejected' }),
    tool('Run `ls /synthetic/private`'), tool(SECRET), tool(`mcp__x__${SECRET}`), tool('a'.repeat(80)),
    tool('Read', { agentId: 'sub' }),
    { kind: 'agent', id: 'agent:1', at, toolUseId: 'a1', agentId: null, agentType: null, description: 'private', prompt: 'private',
      model: null, background: false, status: 'running', toolCount: 1, children: [] },
  ];
  expect(page(await conversation.request(ref, request, guest)).activity![0]!.steps).toEqual([
    { name: 'Parley', status: 'done' }, { name: 'Bash', status: 'failed' }, { name: 'Tool', status: 'done' }, { name: 'Tool', status: 'done' },
    { name: 'Tool', status: 'done' }, { name: 'a'.repeat(64), status: 'done' }, { name: 'Agent', status: 'running' },
  ]);
});

it.each(['grok', null])('never takes a call title of %s for a tool name', async provider => {
  const { feed, activity, store } = setup(undefined, provider);
  const id = message(store);
  feed.items = [round(id), tool('whoami'), tool('Read /synthetic/private'), tool('mcp__parley__report')];
  expect((await activity.read(ref)).get(id)!.steps.map(step => step.name)).toEqual(['Tool', 'Tool', 'Parley']);
});

it('leaves the field out unless asked, without touching the feed', async () => {
  const { feed, conversation, store, bind } = setup();
  const guest = bind();
  feed.items = [round(message(store)), tool('Bash')];
  const response = await conversation.request(ref, { type: 'chat.history', afterSeq: 0, limit: 100 }, guest);
  expect(response).not.toHaveProperty('activity');
  expect(feed.subscribe).not.toHaveBeenCalled();
});

it('subscribes again after the feed did not know the session', async () => {
  const { feed, conversation, store, bind } = setup();
  const guest = bind();
  feed.items = [round(message(store)), tool('Bash')];
  const unknown = () => new HostError('not_found', 'synthetic');
  feed.subscribe.mockImplementationOnce(() => { throw unknown(); });
  feed.snapshot.mockImplementationOnce(async () => { throw unknown(); });
  // First `subscribe` refuses, then `snapshot` does.
  for (let call = 0; call < 2; call++) expect(page(await conversation.request(ref, request, guest)).activity).toEqual([]);
  expect(page(await conversation.request(ref, request, guest)).activity![0]!.steps).toHaveLength(1);
});

it('takes one snapshot for many requests and follows the deltas, a feed read anew included', async () => {
  const { feed, activity, conversation, store, bind } = setup();
  const guest = bind();
  const id = message(store);
  const first = round(id);
  feed.items = [first];
  await Promise.all(Array.from({ length: 10 }, () => conversation.request(ref, request, guest)));
  for (let call = 0; call < 10; call++) await conversation.request(ref, request, guest);
  expect(feed.snapshot).toHaveBeenCalledTimes(1);
  expect(feed.subscribe).toHaveBeenCalledTimes(1);
  const bash = tool('Bash');
  feed.delta([bash, tool('Read')]);
  feed.delta([], [bash.id]);
  expect(page(await conversation.request(ref, request, guest)).activity![0]!.steps).toEqual([{ name: 'Read', status: 'done' }]);
  // The same prompt id with other text: the feed began anew, and the steps held of the old one go.
  feed.delta([{ ...first, text: guestTurnText({ id, author: { kind: 'guest', name: 'Guest' }, text: 'Another transcript', attachmentIds: [] }) } as FeedItem]);
  expect(page(await conversation.request(ref, request, guest)).activity).toEqual([]);
  activity.drop(ref);
  expect(feed.unsubscribe).toHaveBeenCalledTimes(1);
  await conversation.request(ref, request, guest);
  expect(feed.snapshot).toHaveBeenCalledTimes(2);
});

it('says a round is working only while it is open, its delivery unfinished and the process alive', async () => {
  const send = vi.fn<GuestSend>(async () => 'submitted');
  const { feed, conversation, store, bind, stop } = setup(send);
  const guest = bind();
  await conversation.request(ref, { type: 'chat.send', clientMsgId: 'live', text: 'Synthetic', attachmentIds: [] }, guest);
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  const { id } = send.mock.calls[0]![1];
  feed.items = [round(id)];
  expect(page(await conversation.request(ref, request, guest)).activity).toEqual([{ replyTo: id, working: true, steps: [] }]);
  // The turn ended in the feed before the delivery said so.
  feed.delta([end()]);
  expect(page(await conversation.request(ref, request, guest)).activity).toEqual([]);
  // An open round of a message that is not on its way to the agent.
  feed.delta([round(message(store))]);
  expect(page(await conversation.request(ref, request, guest)).activity).toEqual([]);
  feed.delta([round(id)]);
  expect(page(await conversation.request(ref, request, guest)).activity).toEqual([{ replyTo: id, working: true, steps: [] }]);
  stop();
  expect(page(await conversation.request(ref, request, guest)).activity).toEqual([]);
});

it('counts the steps over the limit and drops the oldest rounds, not messages, when the page does not fit', async () => {
  const { feed, conversation, store, bind } = setup();
  const guest = bind();
  const ids = Array.from({ length: 16 }, () => message(store));
  feed.items = ids.flatMap(id => [round(id), ...Array.from({ length: 63 }, () => tool('n'.repeat(64))), end()]);
  const response = page(await conversation.request(ref, request, guest));
  expect(Buffer.byteLength(JSON.stringify(response))).toBeLessThanOrEqual(GUEST_PAYLOAD_MAX_BYTES);
  expect(response.messages.map(item => item.id)).toEqual(expect.arrayContaining(ids));
  const shown = response.activity!.map(item => item.replyTo);
  expect(shown.length).toBeGreaterThan(0);
  expect(shown.length).toBeLessThan(ids.length);
  expect(shown).toEqual(ids.slice(-shown.length));
  expect(response.activity![0]).toMatchObject({ skipped: 3 });
  expect(response.activity![0]!.steps).toHaveLength(60);
});

it('parses the feed once per change, not on every poll', async () => {
  const { feed, activity, store, vendor } = setup();
  feed.items = [round(message(store)), tool('Bash')];
  for (let call = 0; call < 5; call++) await activity.read(ref);
  expect(vendor).toHaveBeenCalledTimes(1);
  feed.delta([tool('Read')]);
  expect([...(await activity.read(ref)).values()][0]!.steps).toHaveLength(2);
  expect(vendor).toHaveBeenCalledTimes(2);
});

it('holds one snapshot and no subscription without a process, and follows it once it starts', async () => {
  const { feed, activity, store, stop, start } = setup();
  const id = message(store);
  const names = async () => (await activity.read(ref)).get(id)!.steps.map(step => step.name);
  stop();
  feed.items = [round(id), tool('Bash')];
  for (let call = 0; call < 3; call++) expect(await names()).toEqual(['Bash']);
  expect(feed.snapshot).toHaveBeenCalledTimes(1);
  expect(feed.subscribe).not.toHaveBeenCalled();
  feed.items.push(tool('Read'));
  start();
  expect(await names()).toEqual(['Bash', 'Read']);
  expect(feed.subscribe).toHaveBeenCalledTimes(1);
  // A process gone without the exit event lets the subscription go all the same.
  stop();
  expect(await names()).toEqual(['Bash', 'Read']);
  expect(feed.unsubscribe).toHaveBeenCalledTimes(1);
  activity.drop(ref);
  expect(feed.unsubscribe).toHaveBeenCalledTimes(1);
});

it.each(['snapshot', 'delta'] as const)('ends a round at a mail pointer of the real feed, read by %s', async source => {
  const fakes = fakeFeedDeps([{ ref, provider: 'claude' }]);
  const service = createFeedService(fakes.deps, { batchMs: 5, imagesDir: path.join(root, 'images') });
  try {
    const activity = createGuestActivity({ feed: service, containsSecret: () => false, provider: () => 'claude', live: () => true });
    const names = async () => (await activity.read(ref)).get('msg-1')?.steps.map(step => step.name);
    if (source === 'delta') await activity.read(ref);
    const hook = (body: Record<string, unknown>) => service.onHook(hookRequest({ session_id: 'synthetic', ...body }, ref));
    const use = (name: string) => hook({ hook_event_name: 'PreToolUse', tool_name: name, tool_use_id: `use-${name}`, tool_input: {} });
    hook({ hook_event_name: 'UserPromptSubmit', prompt: guestTurnText({ id: 'msg-1', author: { kind: 'guest', name: 'Guest' }, text: 'Synthetic', attachmentIds: [] }) });
    use('Bash');
    const journal = readFileSync(fileURLToPath(new URL('../../../core/src/feed/fixtures/mail/claude-inline.transcript.jsonl', import.meta.url)), 'utf8');
    const delivery = journal.split('\n').filter(line => line.includes('"UserPromptSubmit"'))
      .map(line => (JSON.parse(line) as { attachment?: { content?: string[] } }).attachment?.content?.[0]).find(Boolean)!;
    service.delivered(ref, delivery, at);
    use('Read');
    await vi.waitFor(async () => expect((await service.snapshot(ref)).items.filter(item => item.kind === 'tool')).toHaveLength(2));
    await vi.waitFor(async () => expect(await names()).toEqual(['Bash']));
  } finally { await service.stop(); }
});
