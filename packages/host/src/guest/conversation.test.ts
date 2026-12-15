import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { addSession, closeWorkDb, createGuestStore, createWork, registerPreparedGuestSession, updateMap } from '@parley/core';
import type { GuestSessionRef } from '@parley/core';
import { createGuestConversation } from './conversation.js';
import { guestTurnText } from './turns.js';
import type { GuestSend, GuestTurnInput } from './turns.js';
import { guestServerMessageSchema } from '@parley/protocol/remote';

let root: string;
let ref: GuestSessionRef;
const key = Buffer.alloc(32, 1).toString('base64url');
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'parley-conversation-'));
  vi.stubEnv('PARLEY_HOME', path.join(root, 'home'));
  const projectPath = path.join(root, 'project'); await mkdir(projectPath);
  const map = await createWork(projectPath, { title: 'Synthetic guest' });
  let sessionId = '';
  await updateMap(projectPath, map.work.id, m => { sessionId = addSession(m, { provider: 'claude', label: 'Synthetic', task: '' }).id; });
  ref = registerPreparedGuestSession({ projectPath, workId: map.work.id, sessionId });
});
afterEach(async () => { closeWorkDb(); vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); });
const sendMessage = (clientMsgId: string, text = 'same') => ({ type: 'chat.send' as const, clientMsgId, text, attachmentIds: [] });
const options = (send = vi.fn<GuestSend>(async () => 'submitted')) => ({ send, ownerName: () => 'Server owner', agentName: () => 'Server agent' });
const bind = (conversation: ReturnType<typeof createGuestConversation>) => {
  const store = createGuestStore(ref);
  const proof = store.issue({ guestName: 'Server guest', expiresAt: Date.now() + 60000, webOrigin: 'https://guest.example.test' });
  store.bind(proof, key); conversation.onBound(ref, proof, key);
  return { store, guest: { proof, guestKey: key } };
};

it('serializes equal messages from two authors and deduplicates after PTY delivery', async () => {
  const config = options(); const conversation = createGuestConversation(config);
  const { store, guest } = bind(conversation);
  const [owner, guestAck] = await Promise.all([conversation.request(ref, sendMessage('same-id')), conversation.request(ref, sendMessage('same-id'), guest)]);
  expect(owner.type).toBe('chat.ack'); expect(guestAck.type).toBe('chat.ack');
  expect(config.send).toHaveBeenCalledTimes(1);
  const first = config.send.mock.calls[0]!;
  conversation.onHook(ref, { hook_event_name: 'UserPromptSubmit', prompt_id: 'p-owner', prompt: guestTurnText(first[1]) });
  conversation.onHook(ref, { hook_event_name: 'Stop', prompt_id: 'wrong', last_assistant_message: 'secret' });
  expect(config.send).toHaveBeenCalledTimes(1);
  conversation.onHook(ref, { hook_event_name: 'Stop', prompt_id: 'p-owner', last_assistant_message: 'Owner final' });
  await vi.waitFor(() => expect(config.send).toHaveBeenCalledTimes(2));
  expect(config.send.mock.calls.map(call => call[1].author.name)).toEqual(['Server owner', 'Server guest']);
  expect(await conversation.request(ref, sendMessage('same-id'))).toEqual({ ...owner, delivery: 'done' });
  expect(config.send).toHaveBeenCalledTimes(2);
  expect(store.history().map(m => m.text)).not.toContain('secret');
});

it('holds admission through early private hooks and opens once after preparation and owner queue', async () => {
  const config = options(); const conversation = createGuestConversation(config);
  // Use the real identity with its G04 temporarily absent, as it is before registration.
  createGuestStore(ref).delete();
  conversation.onHook(ref, { hook_event_name: 'UserPromptSubmit', prompt_id: 'prep', prompt: 'Private setup' });
  ref = registerPreparedGuestSession(ref);
  const { store, guest } = bind(conversation);
  expect(store.state().state).toBe('pending');
  await conversation.request(ref, sendMessage('private-owner', 'Private queued'));
  expect(config.send).not.toHaveBeenCalled();
  conversation.onHook(ref, { hook_event_name: 'Stop', prompt_id: 'prep', last_assistant_message: 'Private result' });
  await vi.waitFor(() => expect(config.send).toHaveBeenCalledTimes(1));
  const input = config.send.mock.calls[0]![1];
  conversation.onHook(ref, { hook_event_name: 'UserPromptSubmit', prompt_id: 'owner-private', prompt: guestTurnText(input) });
  conversation.onHook(ref, { hook_event_name: 'Stop', prompt_id: 'owner-private', last_assistant_message: 'Private owner result' });
  await vi.waitFor(() => expect(store.state().state).toBe('shared'));
  conversation.onBound(ref, guest.proof, key);
  const history = await conversation.request(ref, { type: 'chat.history', afterSeq: 0, limit: 100 }, guest);
  expect(history).toMatchObject({ type: 'chat.history', messages: [{ author: { kind: 'system' } }] });
  expect(JSON.stringify(history)).not.toContain('Private');
});

it('keeps unknown delivery across restart without replaying the accepted id', async () => {
  const send = vi.fn(async () => 'unknown' as const);
  const conversation = createGuestConversation({ ...options(), send });
  const { guest } = bind(conversation);
  const ack = await conversation.request(ref, sendMessage('lost-ack'), guest);
  closeWorkDb();
  const replacement = createGuestConversation({ ...options(), send });
  replacement.onBound(ref, guest.proof, key);
  expect(await replacement.request(ref, sendMessage('lost-ack'), guest)).toEqual({ ...ack, delivery: 'unknown' });
  expect(send).toHaveBeenCalledTimes(1);
  expect(replacement.currentTurn(ref)).toMatchObject({ outcome: 'unknown' });
});

it('bounds history by actual escaped JSON bytes and rechecks admission after acceptance', async () => {
  const conversation = createGuestConversation(options()); const { store, guest } = bind(conversation);
  for (let i = 0; i < 10; i++) store.append({ author: { kind: 'owner', name: 'Owner' }, clientMsgId: `message-${i}`, text: '\u0001'.repeat(9000), attachmentIds: [] });
  const history = await conversation.request(ref, { type: 'chat.history', afterSeq: 0, limit: 100 }, guest);
  expect(history.type).toBe('chat.history');
  expect(Buffer.byteLength(JSON.stringify(history))).toBeLessThanOrEqual(60000);
  expect(history).toMatchObject({ hasMore: true });
  store.revoke();
  expect(await conversation.request(ref, { type: 'chat.history', afterSeq: 0, limit: 100 }, guest)).toEqual({ type: 'guest.error', code: 'unavailable' });
});

it('projects history messages without queue state while preserving delivery and reply targets', async () => {
  const conversation = createGuestConversation(options()); const { store, guest } = bind(conversation);
  const original = store.append({ author: { kind: 'owner', name: 'Owner' }, clientMsgId: 'original', text: 'Original', attachmentIds: [] });
  const reply = store.append({ author: { kind: 'guest', name: 'Guest' }, clientMsgId: 'reply', text: 'Reply', attachmentIds: [], replyTo: original.id, queued: true }, guest.proof, guest.guestKey);
  const history = await conversation.request(ref, { type: 'chat.history', afterSeq: original.seq - 1, limit: 100 }, guest);
  expect(history).toEqual({ type: 'chat.history', messages: [
    { type: 'chat.message', id: original.id, seq: original.seq, author: original.author, text: original.text, attachmentIds: [] },
    { type: 'chat.message', id: reply.id, seq: reply.seq, author: reply.author, text: reply.text, attachmentIds: [], replyTo: original.id, delivery: 'queued' },
  ], nextSeq: reply.seq, hasMore: false });
  expect(guestServerMessageSchema.safeParse(history).success).toBe(true);
});

it('waits from SessionStart until the authenticated private prompt has stopped', async () => {
  const config = options(); const conversation = createGuestConversation(config);
  createGuestStore(ref).append({ author: { kind: 'owner', name: 'Owner' }, clientMsgId: 'owner-preparation', text: 'private', attachmentIds: [] });
  conversation.onHook(ref, { hook_event_name: 'SessionStart' });
  const { store } = bind(conversation);
  await conversation.request(ref, sendMessage('early-owner'));
  expect(store.state().state).toBe('pending');
  expect(config.send).not.toHaveBeenCalled();
  conversation.onHook(ref, { hook_event_name: 'UserPromptSubmit', prompt_id: 'setup', prompt: 'private' });
  conversation.onHook(ref, { hook_event_name: 'Stop', prompt_id: 'setup', last_assistant_message: 'private final' });
  await vi.waitFor(() => expect(config.send).toHaveBeenCalledTimes(1));
});

it('opens shared input on SessionStart when preparation is empty', async () => {
  const config = options(); const conversation = createGuestConversation(config);
  conversation.onHook(ref, { hook_event_name: 'SessionStart' });
  const { store, guest } = bind(conversation);
  expect(store.state().state).toBe('shared');
  expect(await conversation.request(ref, sendMessage('first-empty'), guest)).toMatchObject({ type: 'chat.ack' });
  expect(config.send).toHaveBeenCalledTimes(1);
});

it('rejects a single escaped message that cannot fit a history frame before durable acceptance', async () => {
  const conversation = createGuestConversation(options()); const { store, guest } = bind(conversation);
  expect(await conversation.request(ref, sendMessage('oversized', '\u0001'.repeat(16384)), guest)).toEqual({ type: 'guest.error', code: 'too_large' });
  expect(store.history()).toHaveLength(1);
});

it('stores and delivers the final page at exactly 60000 bytes with hasMore false', async () => {
  const conversation = createGuestConversation(options()); const { store, guest } = bind(conversation);
  for (let i = 0; i < 3; i++) store.append({ author: { kind: 'owner', name: 'Owner' }, clientMsgId: `m-${i}`, text: 'x'.repeat(16000), attachmentIds: [] });
  const history = await conversation.request(ref, { type: 'chat.history', afterSeq: 0, limit: 100 }, guest);
  if (history.type !== 'chat.history') throw new Error('Expected chat history');
  const rows = history.messages;
  const last = { type: 'chat.message', id: 'x'.repeat(36), seq: 5, author: { kind: 'owner', name: 'Owner' }, text: '', attachmentIds: [] };
  const overhead = Buffer.byteLength(JSON.stringify({ type: 'chat.history', messages: [...rows, last], nextSeq: 5, hasMore: false }));
  store.append({ author: last.author as { kind: 'owner'; name: string }, clientMsgId: 'last', text: 'x'.repeat(60000 - overhead), attachmentIds: [] });
  const page = await conversation.request(ref, { type: 'chat.history', afterSeq: 0, limit: 100 }, guest);
  expect(page).toMatchObject({ hasMore: false, nextSeq: 5 });
  expect(Buffer.byteLength(JSON.stringify(page))).toBe(60000);
  expect(guestServerMessageSchema.safeParse(page).success).toBe(true);
});

it.each(['Stop', 'StopFailure'])('releases a proved %s without final text and does not duplicate private prompts', async event => {
  const config = options(); const conversation = createGuestConversation(config);
  conversation.onHook(ref, { hook_event_name: 'UserPromptSubmit', prompt_id: 'setup', prompt: 'private' });
  conversation.onHook(ref, { hook_event_name: 'UserPromptSubmit', prompt_id: 'setup', prompt: 'private' });
  const { store } = bind(conversation);
  await conversation.request(ref, sendMessage('queued'));
  expect(config.send).not.toHaveBeenCalled();
  conversation.onHook(ref, { hook_event_name: event, prompt_id: 'setup' });
  await vi.waitFor(() => expect(config.send).toHaveBeenCalledTimes(1));
  expect(store.history().filter(m => m.text === 'private')).toHaveLength(1);
});

it('continues the queue after a proved refusal without retrying that record', async () => {
  let attempts = 0;
  const send = vi.fn<GuestSend>(async () => ++attempts === 1 ? 'refused' : 'submitted');
  const conversation = createGuestConversation({ ...options(), send }); const { store } = bind(conversation);
  const ack = await conversation.request(ref, sendMessage('refused'));
  await conversation.request(ref, sendMessage('second'));
  expect(send).toHaveBeenCalledTimes(2);
  expect(store.history().find(m => m.id === (ack.type === 'chat.ack' ? ack.id : ''))?.queueState).toBe('cancelled');
  expect(await conversation.request(ref, sendMessage('refused'))).toEqual({ ...ack, delivery: 'refused' });
  expect(send).toHaveBeenCalledTimes(2);
});

it('filters a launch secret before persistence and bounds an escaped agent final', async () => {
  let input: GuestTurnInput | undefined;
  const marker = 'synthetic-protected-marker';
  const conversation = createGuestConversation({ ...options(), send: async (_ref, value) => { input = value; return 'submitted'; }, containsSecret: (_ref, bytes) => Buffer.from(bytes).includes(marker) });
  const { store, guest } = bind(conversation);
  await conversation.request(ref, sendMessage('secret-response'));
  conversation.onHook(ref, { hook_event_name: 'UserPromptSubmit', prompt_id: 'secret', prompt: guestTurnText(input!) });
  conversation.onHook(ref, { hook_event_name: 'Stop', prompt_id: 'secret', last_assistant_message: `answer ${marker}` });
  expect(JSON.stringify(store.history())).not.toContain(marker);
  const page = await conversation.request(ref, { type: 'chat.history', afterSeq: 0, limit: 100 }, guest);
  expect(JSON.stringify(page)).toContain('withheld');
  await conversation.request(ref, sendMessage('long-response'));
  conversation.onHook(ref, { hook_event_name: 'UserPromptSubmit', prompt_id: 'long', prompt: guestTurnText(input!) });
  conversation.onHook(ref, { hook_event_name: 'Stop', prompt_id: 'long', last_assistant_message: '\u0001'.repeat(16384) });
  const afterSeq = store.history().at(-2)!.seq;
  const final = await conversation.request(ref, { type: 'chat.history', afterSeq, limit: 100 }, guest);
  expect(guestServerMessageSchema.safeParse(final).success).toBe(true);
  expect(JSON.stringify(final)).toContain('truncated');
});

it('keeps accepted input queued until activity confirms the native composer is ready', async () => {
  let ready = false;
  const config = options(); const conversation = createGuestConversation({ ...config, canSend: () => ready });
  const { store } = bind(conversation);
  const ack = await conversation.request(ref, sendMessage('wait-ready'));
  expect(config.send).not.toHaveBeenCalled();
  expect(store.queue()).toMatchObject([{ queueState: 'queued' }]);
  ready = true; conversation.onReady(ref);
  await vi.waitFor(() => expect(config.send).toHaveBeenCalledTimes(1));
  expect(await conversation.request(ref, sendMessage('wait-ready'))).toEqual({ ...ack, delivery: 'submitted' });
  expect(config.send).toHaveBeenCalledTimes(1);
});

it('keeps the persisted preparation private even before its first submit hook arrives', () => {
  const store = createGuestStore(ref);
  store.append({ author: { kind: 'owner', name: 'Owner' }, clientMsgId: 'owner-preparation', text: 'private initial task', attachmentIds: [] });
  const conversation = createGuestConversation(options()); bind(conversation);
  expect(store.state().state).toBe('pending');
  conversation.onHook(ref, { hook_event_name: 'UserPromptSubmit', prompt_id: 'setup', prompt: 'Owner preparation:\nprivate initial task' });
  conversation.onHook(ref, { hook_event_name: 'Stop', prompt_id: 'setup', last_assistant_message: 'private initial answer' });
  expect(store.state().state).toBe('shared');
  expect(store.history().filter(m => m.author.kind === 'owner')).toHaveLength(1);
  expect(store.history(0, 100, 'guest')).toHaveLength(1);
});

it('marks a proved StopFailure interrupted without publishing its partial text', async () => {
  let input: GuestTurnInput | undefined;
  const conversation = createGuestConversation({ ...options(), send: async (_ref, value) => { input = value; return 'submitted'; } });
  const { store } = bind(conversation);
  const ack = await conversation.request(ref, sendMessage('failure'));
  conversation.onHook(ref, { hook_event_name: 'UserPromptSubmit', prompt_id: 'failed', prompt: guestTurnText(input!) });
  conversation.onHook(ref, { hook_event_name: 'StopFailure', prompt_id: 'failed', last_assistant_message: 'unconfirmed partial' });
  expect(JSON.stringify(store.history())).not.toContain('unconfirmed partial');
  expect(await conversation.request(ref, sendMessage('failure'))).toEqual({ ...ack, delivery: 'interrupted' });
});
