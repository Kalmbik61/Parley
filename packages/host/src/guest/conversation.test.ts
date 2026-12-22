import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { addSession, closeWorkDb, createGuestStore, createWork, registerPreparedGuestSession, updateMap, workPaths } from '@parley/core';
import type { GuestSessionRef } from '@parley/core';
import { createGuestConversation } from './conversation.js';
import * as guestAttachments from './attachments.js';
import { GUEST_DEFER_LIMIT_MS, GUEST_DEFER_RETRY_MS, guestTurnText } from './turns.js';
import type { GuestSend, GuestTurnInput } from './turns.js';
import { protectedSuffixLength } from './redact.js';
import { GUEST_ATTACHMENT_MAX_BYTES, GUEST_CHUNK_MAX_BYTES, guestServerMessageSchema } from '@parley/protocol/remote';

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
afterEach(async () => { vi.useRealTimers(); closeWorkDb(); vi.restoreAllMocks(); vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); });
const sendMessage = (clientMsgId: string, text = 'same') => ({ type: 'chat.send' as const, clientMsgId, text, attachmentIds: [] });
const options = (send = vi.fn<GuestSend>(async () => 'submitted')) => ({ send, ownerName: () => 'Server owner', agentName: () => 'Server agent' });
const bind = (conversation: ReturnType<typeof createGuestConversation>, ttlMs = 60000) => {
  const store = createGuestStore(ref);
  const proof = store.issue({ guestName: 'Server guest', expiresAt: Date.now() + ttlMs, webOrigin: 'https://guest.example.test' });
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

async function prepareAttachmentAttempt() {
  const copyId = `guest-${randomUUID()}`;
  const attempt = path.join(workPaths(ref.projectPath, ref.workId).dir, 'agent-copies', copyId, '1');
  await mkdir(path.join(attempt, 'clone'), { recursive: true }); await mkdir(path.join(attempt, 'state'));
  await updateMap(ref.projectPath, ref.workId, map => {
    const session = map.sessions.find(value => value.id === ref.sessionId)!;
    session.guest = { state: 'prepared' }; session.guestLaunch = { version: 1, copyId, base: 'a'.repeat(40) };
    session.workspace = { kind: 'clone', path: path.join(attempt, 'clone'), sha: 'a'.repeat(40), branch: `parley/guest/${copyId}` };
  });
  return attempt;
}
type Guest = ReturnType<typeof bind>['guest'];
async function uploadAttachment(conversation: ReturnType<typeof createGuestConversation>, id: string, bytes: Buffer, guest?: Guest) {
  expect(await conversation.request(ref, { type: 'attachment.start', attachmentId: id, mime: 'text/plain', size: bytes.length }, guest)).toMatchObject({ type: 'attachment.ack', index: 0 });
  let count = 0;
  for (let offset = 0; offset < bytes.length; offset += GUEST_CHUNK_MAX_BYTES) {
    expect(await conversation.request(ref, { type: 'attachment.chunk', attachmentId: id, index: count, data: bytes.subarray(offset, offset + GUEST_CHUNK_MAX_BYTES).toString('base64') }, guest)).toMatchObject({ type: 'attachment.ack', index: ++count });
  }
  expect(await conversation.request(ref, { type: 'attachment.complete', attachmentId: id }, guest)).toMatchObject({ type: 'attachment.ack', index: count });
}

it.each([
  ['preparation', false], ['preparation', true], ['shared', false], ['shared', true],
] as const)('refuses an owner draft crossing %s before append (attachment: %s)', async (phase, withFile) => {
  const config = options();
  let changePhase = () => {};
  if (withFile) {
    const create = guestAttachments.createGuestAttachmentStore;
    vi.spyOn(guestAttachments, 'createGuestAttachmentStore').mockImplementation((...args) => {
      const attachments = create(...args);
      return { ...attachments, publish: async (ids, append, guest) => {
        await Promise.resolve();
        return attachments.publish(ids, () => { changePhase(); return append(); }, guest);
      } };
    });
  }
  const conversation = createGuestConversation({ ...config, containsSecret: () => false,
    ownerName: () => { if (!withFile) changePhase(); return 'Server owner'; } });
  const store = createGuestStore(ref);
  if (phase === 'shared') bind(conversation);
  if (withFile) await uploadAttachment(conversation, 'private-draft', Buffer.from('synthetic private file'));
  changePhase = () => { if (phase === 'preparation') bind(conversation); else store.revoke(); };
  const message = { ...sendMessage('phase-draft', 'Synthetic private draft'), attachmentIds: withFile ? ['private-draft'] : [] };
  expect(await conversation.request(ref, message, undefined, phase)).toEqual({ type: 'guest.error', code: 'unavailable' });
  expect(store.history().some(row => row.text === message.text)).toBe(false);
  expect(store.history(0, 100, 'guest').some(row => row.attachmentIds.includes('private-draft'))).toBe(false);
  expect(store.queue()).toEqual([]);
  expect(config.send).not.toHaveBeenCalled();
  if (phase === 'preparation') {
    const admission = store.currentAdmission()!;
    expect(await conversation.request(ref, { type: 'attachment.get', attachmentId: 'private-draft' }, { proof: admission, guestKey: key }))
      .toEqual({ type: 'guest.error', code: 'unavailable' });
  }
});

it.each([
  ['preparation', false], ['preparation', true], ['shared', false], ['shared', true],
] as const)('accepts an owner draft in its %s phase (attachment: %s)', async (phase, withFile) => {
  const config = options();
  const conversation = createGuestConversation({ ...config, containsSecret: () => false, canSend: () => false });
  const store = createGuestStore(ref);
  if (phase === 'shared') bind(conversation);
  if (withFile) await uploadAttachment(conversation, 'phase-file', Buffer.from('synthetic phase file'));
  const message = { ...sendMessage('phase-match'), attachmentIds: withFile ? ['phase-file'] : [] };
  expect(await conversation.request(ref, message, undefined, phase)).toMatchObject({ type: 'chat.ack', delivery: 'queued' });
  expect(store.history().find(row => row.text === message.text)).toMatchObject({ author: { kind: 'owner', name: 'Server owner' }, attachmentIds: message.attachmentIds });
  expect(store.history(0, 100, 'guest').some(row => row.text === message.text)).toBe(phase === 'shared');
  if (phase === 'shared') {
    store.revoke();
    const history = store.history();
    expect(await conversation.request(ref, message, undefined, phase)).toEqual({ type: 'guest.error', code: 'unavailable' });
    expect(store.history()).toEqual(history);
    expect(config.send).not.toHaveBeenCalled();
  }
});

it('publishes attachment ids once and gives only the CLI verified Host locators', async () => {
  await prepareAttachmentAttempt();
  const config = { ...options(), containsSecret: () => false };
  const conversation = createGuestConversation(config);
  const { store, guest } = bind(conversation);
  expect(await conversation.request(ref, { type: 'guest.hello', protocol: 1 }, guest)).toMatchObject({ features: ['chat', 'attachments'] });
  const bytes = Buffer.from('synthetic attachment\n'.repeat(4000));
  await uploadAttachment(conversation, 'material', bytes, guest);
  expect(await conversation.request(ref, { type: 'attachment.get', attachmentId: 'material' })).toEqual({ type: 'guest.error', code: 'unavailable' });
  const message = { ...sendMessage('with-file', '/exit @untrusted'), attachmentIds: ['material'] };
  const ack = await conversation.request(ref, message, guest);
  expect(ack.type).toBe('chat.ack');
  await vi.waitFor(() => expect(config.send).toHaveBeenCalledTimes(1));
  const input = config.send.mock.calls[0]![1];
  const locator = input.materials![0]!;
  expect(await readFile(locator.path)).toEqual(bytes);
  const envelope = guestTurnText(input);
  // eslint-disable-next-line no-control-regex -- Verify terminal input escapes every control character.
  expect(envelope).not.toMatch(/[\x00-\x1f\x7f-\x9f/@]/);
  expect(JSON.parse(envelope).materials).toEqual([locator]);
  expect(JSON.stringify(store.history())).not.toContain(locator.path);
  const replay = await conversation.request(ref, message, guest);
  expect(replay).toMatchObject({ type: 'chat.ack', id: (ack as { id: string }).id });
  expect(store.history().filter(row => row.attachmentIds.includes('material'))).toHaveLength(1);
  expect(config.send).toHaveBeenCalledTimes(1);
  conversation.onHook(ref, { hook_event_name: 'UserPromptSubmit', prompt_id: 'with-file', prompt: envelope });
  conversation.onHook(ref, { hook_event_name: 'Stop', prompt_id: 'with-file', last_assistant_message: `Received ${locator.path}` });
  const history = await conversation.request(ref, { type: 'chat.history', afterSeq: 0, limit: 100 }, guest);
  expect(guestServerMessageSchema.safeParse(history).success).toBe(true);
  expect(JSON.stringify(history)).not.toContain('guest-input');
  expect(JSON.stringify(history)).not.toContain('guest-attachments');
  expect(JSON.stringify(history)).not.toContain(locator.path);
  expect(await conversation.request(ref, { ...sendMessage('path'), text: locator.path }, guest)).toEqual({ type: 'guest.error', code: 'bad_request' });
});

it('refuses foreign or incomplete materials before acceptance and keeps a plain fixture capability', async () => {
  const config = { ...options(), containsSecret: () => false };
  const conversation = createGuestConversation(config); const { store, guest } = bind(conversation);
  await uploadAttachment(conversation, 'owner-draft', Buffer.from('owner material'));
  const foreign = { ...sendMessage('foreign'), attachmentIds: ['owner-draft'] };
  expect(await conversation.request(ref, foreign, guest)).toEqual({ type: 'guest.error', code: 'unavailable' });
  await conversation.request(ref, { type: 'attachment.start', attachmentId: 'incomplete', mime: 'text/plain', size: 8 }, guest);
  expect(await conversation.request(ref, { ...sendMessage('incomplete'), attachmentIds: ['incomplete'] }, guest)).toEqual({ type: 'guest.error', code: 'unavailable' });
  expect(store.history().filter(row => row.author.kind === 'guest')).toEqual([]);
  expect(config.send).not.toHaveBeenCalled();
  const fixture = createGuestConversation(options());
  expect(await fixture.request(ref, { type: 'guest.hello', protocol: 1 })).toMatchObject({ features: ['chat'] });
  expect(await fixture.request(ref, { type: 'attachment.start', attachmentId: 'fixture', mime: 'text/plain', size: 1 })).toEqual({ type: 'guest.error', code: 'unavailable' });
});

it('rechecks a queued attachment before PTY and records a proved refusal when its copy disappears', async () => {
  const attempt = await prepareAttachmentAttempt(); let ready = false;
  const config = { ...options(), containsSecret: () => false, canSend: () => ready };
  const conversation = createGuestConversation(config); const { store, guest } = bind(conversation);
  await uploadAttachment(conversation, 'queued', Buffer.from('queued material'), guest);
  const message = { ...sendMessage('queued-file'), attachmentIds: ['queued'] };
  const ack = await conversation.request(ref, message, guest);
  expect(ack.type).toBe('chat.ack'); expect(config.send).not.toHaveBeenCalled();
  await rm(attempt, { recursive: true }); ready = true; conversation.onReady(ref);
  await vi.waitFor(() => expect(store.history().find(row => row.id === (ack as { id: string }).id)?.delivery).toBe('refused'));
  expect(config.send).not.toHaveBeenCalled();
  expect(await conversation.request(ref, message, guest)).toEqual({ ...ack, delivery: 'refused' });
});

it('allows delivery only for the proved live turn and rechecks guest revocation', async () => {
  const config = options(); const conversation = createGuestConversation(config); const { store, guest } = bind(conversation);
  const ack = await conversation.request(ref, sendMessage('gated'), guest);
  const id = (ack as { id: string }).id;
  expect(conversation.canDeliver(ref, id)).toBe(true);
  expect(conversation.canDeliver(ref, 'another-turn')).toBe(false);
  store.revoke();
  expect(conversation.canDeliver(ref, id)).toBe(false);
  const restarted = createGuestConversation(options());
  expect(restarted.canDeliver(ref, id)).toBe(false);
});

it('lets a pasted turn reach Enter after its own link ends, but not after access closes for everyone', async () => {
  const config = options(); const conversation = createGuestConversation(config); const { store, guest } = bind(conversation);
  const ack = await conversation.request(ref, sendMessage('pasted'), guest);
  const id = (ack as { id: string }).id;
  store.revokeAdmission(guest.proof.admissionId);
  // Before the paste the author's link decides; after it, the round does (lifecycle interrupts the turn).
  expect(conversation.canDeliver(ref, id)).toBe(false);
  expect(conversation.canDeliver(ref, id, true)).toBe(true);
  store.revoke();
  expect(conversation.canDeliver(ref, id, true)).toBe(false);
});

it('blocks an owner turn after guest revocation and at session close', async () => {
  const conversation = createGuestConversation(options()); const { store } = bind(conversation);
  const ack = await conversation.request(ref, sendMessage('owner-gated'));
  const id = (ack as { id: string }).id;
  expect(conversation.canDeliver(ref, id)).toBe(true);
  store.revoke(); expect(conversation.canDeliver(ref, id)).toBe(false);
  store.beginResultCapture(path.join(root, 'synthetic-copy'));
  expect(conversation.canDeliver(ref, id)).toBe(false);
});

it('returns an explicit quota refusal before accepting bytes and releases reservation on cancel', async () => {
  const conversation = createGuestConversation({ ...options(), containsSecret: () => false });
  const { store, guest } = bind(conversation);
  for (let index = 0; index < 8; index++) {
    expect(await conversation.request(ref, { type: 'attachment.start', attachmentId: `reserved-${index}`, mime: 'text/plain', size: GUEST_ATTACHMENT_MAX_BYTES }, guest)).toMatchObject({ type: 'attachment.ack', index: 0 });
  }
  const overflow = { type: 'attachment.start' as const, attachmentId: 'overflow', mime: 'text/plain' as const, size: 1 };
  expect(await conversation.request(ref, overflow, guest)).toEqual({ type: 'guest.error', code: 'too_large' });
  expect(store.attachment('overflow')).toBeNull();
  expect(await conversation.request(ref, { type: 'attachment.cancel', attachmentId: 'reserved-0' }, guest)).toMatchObject({ type: 'attachment.ack', index: 0 });
  expect(await conversation.request(ref, overflow, guest)).toMatchObject({ type: 'attachment.ack', index: 0 });
});

it('rejects a protected secret in chat or uploaded bytes before journal acceptance', async () => {
  const marker = 'synthetic-input-secret';
  const config = { ...options(), containsSecret: (_ref: GuestSessionRef, bytes: Uint8Array) => Buffer.from(bytes).includes(marker) };
  const conversation = createGuestConversation(config); const { store, guest } = bind(conversation);
  expect(await conversation.request(ref, sendMessage('secret-text', marker), guest)).toEqual({ type: 'guest.error', code: 'bad_request' });
  expect(await conversation.request(ref, { type: 'attachment.start', attachmentId: 'secret-file', mime: 'text/plain', size: marker.length }, guest)).toMatchObject({ type: 'attachment.ack' });
  expect(await conversation.request(ref, { type: 'attachment.chunk', attachmentId: 'secret-file', index: 0, data: Buffer.from(marker).toString('base64') }, guest)).toEqual({ type: 'guest.error', code: 'bad_request' });
  expect(await conversation.request(ref, { type: 'attachment.complete', attachmentId: 'secret-file' }, guest)).toEqual({ type: 'guest.error', code: 'unavailable' });
  expect(JSON.stringify(store.history())).not.toContain(marker);
  expect(store.attachment('secret-file')).toBeNull();
  expect(config.send).not.toHaveBeenCalled();
});

const display = (conversation: ReturnType<typeof createGuestConversation>, promptId: string, messageId: string, index: number, delta: string, extra: Record<string, unknown> = {}) =>
  conversation.onHook(ref, { hook_event_name: 'MessageDisplay', prompt_id: promptId, message_id: messageId, index, delta, final: false, ...extra });
const readHistory = async (conversation: ReturnType<typeof createGuestConversation>, guest?: Guest, afterSeq = 0) => {
  const page = await conversation.request(ref, { type: 'chat.history', afterSeq, limit: 100, includePreview: true }, guest);
  if (page.type !== 'chat.history') throw new Error(`Expected chat.history, got ${JSON.stringify(page)}`);
  expect(guestServerMessageSchema.safeParse(page).success).toBe(true);
  return page;
};
const startSharedTurn = async (conversation: ReturnType<typeof createGuestConversation>, config: { send: ReturnType<typeof vi.fn> }, guest?: Guest, promptId = 'p1') => {
  const ack = await conversation.request(ref, sendMessage(`client-${promptId}`, `Question ${promptId}`), guest);
  if (ack.type !== 'chat.ack') throw new Error('Expected chat.ack');
  await vi.waitFor(() => expect(config.send.mock.calls.at(-1)?.[1].id).toBe(ack.id));
  const input = config.send.mock.calls.at(-1)![1];
  conversation.onHook(ref, { hook_event_name: 'UserPromptSubmit', prompt_id: promptId, prompt: guestTurnText(input) });
  return { id: ack.id, seq: ack.seq, input };
};

it('grows one bound preview for both owner and guest before Stop and keeps only the confirmed final', async () => {
  const config = options(); const conversation = createGuestConversation(config); const { guest } = bind(conversation);
  const turn = await startSharedTurn(conversation, config, guest);
  display(conversation, 'p1', 'msg-1', 0, 'First ');
  display(conversation, 'p1', 'msg-1', 1, 'second');
  for (const side of [undefined, guest]) {
    const page = await readHistory(conversation, side);
    expect(page.preview).toEqual({ replyTo: turn.id, text: 'First second' });
    expect(JSON.stringify(page)).not.toContain('prompt_id');
    expect(JSON.stringify(page)).not.toContain('msg-1');
  }
  expect((await conversation.request(ref, { type: 'chat.history', afterSeq: 0, limit: 100 }, guest))).not.toHaveProperty('preview');
  expect((await conversation.request(ref, { type: 'guest.resume', afterSeq: 0 }, guest))).not.toHaveProperty('preview');
  display(conversation, 'p1', 'msg-1', 2, ' final', { final: true });
  expect((await readHistory(conversation, guest)).preview?.text).toBe('First second final');
  conversation.onHook(ref, { hook_event_name: 'Stop', prompt_id: 'p1', last_assistant_message: 'First second final' });
  display(conversation, 'p1', 'msg-1', 3, ' LATE');
  for (const side of [undefined, guest]) {
    const page = await readHistory(conversation, side);
    expect(page).not.toHaveProperty('preview');
    expect(page.messages.filter(item => item.author.kind === 'agent')).toEqual([
      expect.objectContaining({ author: { kind: 'agent', name: 'Server agent' }, replyTo: turn.id, text: 'First second final' }),
    ]);
  }
});

it('orders fragments from index 0, ignores duplicates and never stitches across a gap', async () => {
  const config = options(); const conversation = createGuestConversation(config); const { guest } = bind(conversation);
  await startSharedTurn(conversation, config, guest);
  display(conversation, 'p1', 'msg-1', 1, 'B');
  expect((await readHistory(conversation, guest)).preview).toBeUndefined();
  display(conversation, 'p1', 'msg-1', 0, 'A');
  expect((await readHistory(conversation, guest)).preview?.text).toBe('AB');
  display(conversation, 'p1', 'msg-1', 1, 'DUPLICATE');
  display(conversation, 'p1', 'msg-1', 3, 'D');
  display(conversation, 'p1', 'msg-1', 4, 'E');
  await new Promise(resolve => setTimeout(resolve, 20));
  expect((await readHistory(conversation, guest)).preview?.text).toBe('AB');
  display(conversation, 'p1', 'msg-1', 2, 'C');
  expect((await readHistory(conversation, guest)).preview?.text).toBe('ABCDE');
});

it('returns preview on an empty tail page once the source is loaded and keeps older pages without preview', async () => {
  const config = options(); const conversation = createGuestConversation(config); const { guest } = bind(conversation);
  const turn = await startSharedTurn(conversation, config, guest);
  display(conversation, 'p1', 'msg-1', 0, 'Growing');
  expect(await readHistory(conversation, guest, turn.seq)).toMatchObject({
    messages: [], nextSeq: turn.seq, hasMore: false, preview: { replyTo: turn.id, text: 'Growing' },
  });
  const older = await conversation.request(ref, { type: 'chat.history', afterSeq: 0, limit: 1, includePreview: true }, guest);
  expect(older).toMatchObject({ type: 'chat.history', hasMore: true });
  expect(older).not.toHaveProperty('preview');
});

it('never buffers fragments before UserPromptSubmit or binds unknown, foreign or ambiguous prompts', async () => {
  const config = options(); const conversation = createGuestConversation(config);
  createGuestStore(ref).delete();
  display(conversation, 'early', 'msg-0', 0, 'EARLY');
  ref = registerPreparedGuestSession(ref);
  const { store, guest } = bind(conversation);
  const ack = await conversation.request(ref, sendMessage('m1', 'Question'), guest);
  if (ack.type !== 'chat.ack') throw new Error('Expected chat.ack');
  await vi.waitFor(() => expect(config.send).toHaveBeenCalledTimes(1));
  const input = config.send.mock.calls[0]![1];
  display(conversation, 'p1', 'msg-1', 0, 'TOO EARLY');
  expect((await readHistory(conversation, guest)).preview).toBeUndefined();
  conversation.onHook(ref, { hook_event_name: 'UserPromptSubmit', prompt_id: 'p1', prompt: guestTurnText(input) });
  display(conversation, 'p1', 'msg-1', 0, 'TOO EARLY');
  expect((await readHistory(conversation, guest)).preview?.text).toBe('TOO EARLY');
  display(conversation, 'foreign', 'msg-1', 1, ' FOREIGN');
  expect((await readHistory(conversation, guest)).preview?.text).toBe('TOO EARLY');
  conversation.onHook(ref, { hook_event_name: 'UserPromptSubmit', prompt_id: 'conflict', prompt: guestTurnText(input) });
  display(conversation, 'p1', 'msg-1', 1, ' AFTER CONFLICT');
  expect((await readHistory(conversation, guest)).preview).toBeUndefined();
  expect(store.history().some(row => row.text.includes('AFTER CONFLICT'))).toBe(false);
});

it('switches message_id across a tool call without leaking tool fields, subagents or late old fragments', async () => {
  const config = options(); const conversation = createGuestConversation(config); const { guest } = bind(conversation);
  await startSharedTurn(conversation, config, guest);
  display(conversation, 'p1', 'msg-1', 0, 'Checking ');
  conversation.onHook(ref, { hook_event_name: 'PreToolUse', prompt_id: 'p1', tool_name: 'Bash', tool_input: { command: 'synthetic-tool-secret' } });
  display(conversation, 'p1', 'sub-msg', 0, 'SUBAGENT', { agent_id: 'agent-1' });
  display(conversation, 'p1', 'sub-msg-2', 0, 'SUBAGENT2', { agent_type: 'Explore' });
  display(conversation, 'p1', 'think-msg', 0, 'THINKING', { block_type: 'thinking' });
  expect((await readHistory(conversation, guest)).preview?.text).toBe('Checking ');
  display(conversation, 'p1', 'msg-2', 0, 'Done');
  display(conversation, 'p1', 'msg-1', 1, ' LATE');
  display(conversation, 'p1', 'msg-2', 1, '!');
  const page = await readHistory(conversation, guest);
  expect(page.preview?.text).toBe('Done!');
  expect(JSON.stringify(page)).not.toContain('synthetic-tool-secret');
});

it('hides preview for private preparation, interrupt and revocation at both boundaries', async () => {
  const config = options(); const conversation = createGuestConversation(config);
  const store = createGuestStore(ref);
  store.append({ author: { kind: 'owner', name: 'Owner' }, clientMsgId: 'owner-preparation', text: 'private setup', attachmentIds: [] });
  conversation.onHook(ref, { hook_event_name: 'SessionStart' });
  conversation.onHook(ref, { hook_event_name: 'UserPromptSubmit', prompt_id: 'prep', prompt: 'private setup' });
  display(conversation, 'prep', 'msg-prep', 0, 'PRIVATE PREVIEW');
  const { guest } = bind(conversation);
  expect((await readHistory(conversation, guest)).preview).toBeUndefined();
  conversation.onHook(ref, { hook_event_name: 'Stop', prompt_id: 'prep', last_assistant_message: 'private done' });
  await startSharedTurn(conversation, config, guest);
  display(conversation, 'p1', 'msg-1', 0, 'Shared draft');
  expect((await readHistory(conversation)).preview?.text).toBe('Shared draft');
  conversation.interrupt(ref);
  display(conversation, 'p1', 'msg-1', 1, ' after interrupt');
  expect((await readHistory(conversation)).preview).toBeUndefined();
  await startSharedTurn(conversation, config, guest, 'p2');
  display(conversation, 'p2', 'msg-2', 0, 'Second draft');
  expect((await readHistory(conversation)).preview?.text).toBe('Second draft');
  store.revoke();
  expect((await readHistory(conversation)).preview).toBeUndefined();
  expect(await conversation.request(ref, { type: 'chat.history', afterSeq: 0, limit: 100, includePreview: true }, guest)).toEqual({ type: 'guest.error', code: 'unavailable' });
});

it('holds back split secrets and attachment paths until safe or redacted while showing safe text', async () => {
  const secret = 'SYNTHETIC_SPLIT_SECRET';
  const longSecret = 'M'.repeat(1500);
  const attempt = await prepareAttachmentAttempt();
  const config = { ...options(), containsSecret: (_ref: GuestSessionRef, bytes: Uint8Array) => Buffer.from(bytes).includes(secret),
    protectedSuffix: (_ref: GuestSessionRef, bytes: Uint8Array) => protectedSuffixLength([Buffer.from(secret), Buffer.from(longSecret)], bytes) };
  const conversation = createGuestConversation(config); const { store, guest } = bind(conversation);
  await startSharedTurn(conversation, config, guest);
  display(conversation, 'p1', 'msg-1', 0, `Key: ${secret.slice(0, 12)}`);
  expect((await readHistory(conversation, guest)).preview?.text).toBe('Key: ');
  display(conversation, 'p1', 'msg-1', 1, secret.slice(12));
  expect((await readHistory(conversation, guest)).preview).toBeUndefined();
  conversation.onHook(ref, { hook_event_name: 'Stop', prompt_id: 'p1', last_assistant_message: `Key: ${secret}` });
  await startSharedTurn(conversation, config, guest, 'p2');
  const root = path.join(attempt, 'guest-input');
  display(conversation, 'p2', 'msg-2', 0, `Saved to ${root.slice(0, 20)}`);
  expect((await readHistory(conversation, guest)).preview?.text).toBe('Saved to ');
  display(conversation, 'p2', 'msg-2', 1, `${root.slice(20)}/report.txt`);
  expect((await readHistory(conversation, guest)).preview?.text).toBe('Saved to [guest material]/report.txt');
  expect(JSON.stringify(store.history())).not.toContain(root);
  conversation.onHook(ref, { hook_event_name: 'Stop', prompt_id: 'p2', last_assistant_message: 'Saved' });
  await startSharedTurn(conversation, config, guest, 'p3');
  display(conversation, 'p3', 'msg-3', 0, `Key: ${secret.slice(0, 8)}`);
  display(conversation, 'p3', 'msg-3', 2, secret.slice(16));
  expect((await readHistory(conversation, guest)).preview?.text).toBe('Key: ');
  display(conversation, 'p3', 'msg-3', 1, secret.slice(8, 16));
  expect((await readHistory(conversation, guest)).preview).toBeUndefined();
  conversation.onHook(ref, { hook_event_name: 'StopFailure', prompt_id: 'p3' });
  await startSharedTurn(conversation, config, guest, 'p4');
  display(conversation, 'p4', 'msg-4', 0, `Safe ${longSecret.slice(0, 1100)}`);
  expect((await readHistory(conversation, guest)).preview).toBeUndefined();
});

it('omits preview for unpaired surrogates until paired, bounds retired message ids and stops when the runtime ends', async () => {
  let live = true;
  const config = { ...options(), hasRun: () => live };
  const conversation = createGuestConversation(config); const { guest } = bind(conversation);
  await startSharedTurn(conversation, config, guest);
  display(conversation, 'p1', 'msg-1', 0, 'Emoji: \uD83D');
  expect((await readHistory(conversation, guest)).preview).toBeUndefined();
  display(conversation, 'p1', 'msg-1', 1, '\uDE00');
  expect((await readHistory(conversation, guest)).preview?.text).toBe('Emoji: 😀');
  for (let index = 2; index <= 34; index++) display(conversation, 'p1', `msg-${index}`, 0, `part ${index}`);
  expect((await readHistory(conversation, guest)).preview).toBeUndefined();
  display(conversation, 'p1', 'msg-1', 2, ' resurrected');
  expect((await readHistory(conversation, guest)).preview).toBeUndefined();
  display(conversation, 'p1', 'msg-fresh', 0, 'fresh');
  live = false;
  expect((await readHistory(conversation, guest)).preview).toBeUndefined();
});

it('omits oversized preview without changing history and skips preview when the frame is full', async () => {
  const config = options(); const conversation = createGuestConversation(config); const { store, guest } = bind(conversation);
  const turn = await startSharedTurn(conversation, config, guest);
  display(conversation, 'p1', 'msg-1', 0, 'x'.repeat(20000));
  const oversized = await readHistory(conversation, guest);
  expect(oversized).not.toHaveProperty('preview');
  expect(oversized.messages.at(-1)).toMatchObject({ id: turn.id, delivery: 'submitted' });
  conversation.onHook(ref, { hook_event_name: 'Stop', prompt_id: 'p1', last_assistant_message: 'ok' });
  display(conversation, 'p1', 'msg-1', 1, 'late');
  const next = await startSharedTurn(conversation, config, guest, 'p2');
  display(conversation, 'p2', 'msg-2', 0, 'v'.repeat(2000));
  for (let i = 0; i < 4; i++) store.append({ author: { kind: 'owner', name: 'Owner' }, clientMsgId: `pad-${i}`, text: 'y'.repeat(14500), attachmentIds: [] });
  const paged = await conversation.request(ref, { type: 'chat.history', afterSeq: 0, limit: 2, includePreview: true }, guest);
  expect(paged).toMatchObject({ type: 'chat.history', hasMore: true });
  expect(paged).not.toHaveProperty('preview');
  const full = await readHistory(conversation, guest);
  expect(full.hasMore).toBe(false);
  expect(full).not.toHaveProperty('preview');
  expect(Buffer.byteLength(JSON.stringify(full))).toBeLessThanOrEqual(60000);
  expect(Buffer.byteLength(JSON.stringify(full)) + 2000).toBeGreaterThan(60000);
  expect(full.messages.some(item => item.id === next.id)).toBe(true);
});

it.each([false, true])('rejects owner continuation after revoke (attachment: %s)', async withFile => {
 const config = options(); const conversation = createGuestConversation({ ...config, containsSecret: () => false, canSend: () => false });
 const store = createGuestStore(ref);
 if (withFile) await uploadAttachment(conversation, 'blocked-file', Buffer.from('synthetic file'));
 store.revoke(); const history = store.history();
 expect(await conversation.request(ref, { ...sendMessage('revoked-owner'), attachmentIds: withFile ? ['blocked-file'] : [] }, undefined, 'continuation')).toEqual({ type: 'guest.error', code: 'unavailable' });
 expect(store.history()).toEqual(history); expect(config.send).not.toHaveBeenCalled();
 expect(await conversation.request(ref, {type: 'attachment.start', attachmentId: 'late-upload', mime: 'text/plain', size: 1})).toEqual({type: 'guest.error', code: 'unavailable'});
});

it('reports the agent state in chat.history only when asked', async () => {
  let running = true;
  let status: 'ready' | 'working' | 'stopped' | undefined;
  const config = options();
  const conversation = createGuestConversation({ ...config, hasRun: () => running, agentState: () => status });
  const { guest } = bind(conversation);
  const read = (extra: { includeAgent?: true } = { includeAgent: true }) => conversation.request(ref, { type: 'chat.history', afterSeq: 0, limit: 100, ...extra }, guest);
  expect(await read({})).not.toHaveProperty('agent');
  expect(await read()).toMatchObject({ agent: 'ready' });
  // Claude в PTY своего состояния не отдаёт: ход в очереди и живой процесс.
  await conversation.request(ref, sendMessage('working', 'Question'), guest);
  await vi.waitFor(() => expect(config.send).toHaveBeenCalledTimes(1));
  expect(await read()).toMatchObject({ agent: 'working' });
  conversation.onHook(ref, { hook_event_name: 'UserPromptSubmit', prompt_id: 'turn', prompt: guestTurnText(config.send.mock.calls[0]![1]) });
  conversation.onHook(ref, { hook_event_name: 'Stop', prompt_id: 'turn', last_assistant_message: 'Answer' });
  const done = await read();
  expect(done).toMatchObject({ agent: 'ready' });
  expect(guestServerMessageSchema.safeParse(done).success).toBe(true);
  running = false;
  expect(await read()).toMatchObject({ agent: 'stopped' });
  // Состояние структурного адаптера важнее вывода из очереди.
  for (const value of ['ready', 'working', 'stopped'] as const) {
    status = value;
    expect(await read()).toMatchObject({ agent: value });
  }
});

it('lets a second guest join a shared round at once and marks own messages only on request', async () => {
  const config = options(); const conversation = createGuestConversation(config);
  const { store, guest } = bind(conversation);
  expect(store.state().state).toBe('shared');
  const otherKey = Buffer.alloc(32, 2).toString('base64url');
  const proof = store.issue({ guestName: 'Second guest', expiresAt: Date.now() + 60000, webOrigin: 'https://guest.example.test' });
  store.bind(proof, otherKey);
  const second = { proof, guestKey: otherKey };
  await conversation.request(ref, sendMessage('first-busy', 'Busy turn'), guest);
  expect(store.turns()).toHaveLength(1);
  // The running turn of the first guest does not hold the second guest at the door.
  conversation.onBound(ref, proof, otherKey);
  await conversation.request(ref, sendMessage('second-1', 'Hello from second'), second);
  const page = await conversation.request(ref, { type: 'chat.history', afterSeq: 0, limit: 100, includeParticipant: true }, second);
  expect(guestServerMessageSchema.parse(page)).toMatchObject({ type: 'chat.history' });
  const messages = (page as Extract<typeof page, { type: 'chat.history' }>).messages;
  expect(messages.filter(m => m.author.kind === 'system').map(m => m.text)).toEqual(['Server guest joined', 'Second guest joined']);
  expect(messages.filter(m => m.author.self === true).map(m => m.text)).toEqual(['Hello from second']);
  expect(messages.find(m => m.text === 'Busy turn')!.author).toEqual({ kind: 'guest', name: 'Server guest' });
  const plain = await conversation.request(ref, { type: 'chat.history', afterSeq: 0, limit: 100 }, second);
  expect((plain as Extract<typeof plain, { type: 'chat.history' }>).messages.some(m => 'self' in m.author)).toBe(false);
  const ownerPage = await conversation.request(ref, { type: 'chat.history', afterSeq: 0, limit: 100, includeParticipant: true });
  expect((ownerPage as Extract<typeof ownerPage, { type: 'chat.history' }>).messages.some(m => 'self' in m.author)).toBe(false);
});

it('keeps a deferred message queued, tries it again after a pause, and refuses it once the agent refuses input for too long', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const send = vi.fn<GuestSend>().mockResolvedValueOnce('deferred').mockResolvedValueOnce('submitted').mockResolvedValue('deferred');
  const conversation = createGuestConversation(options(send));
  const { store, guest } = bind(conversation, 10 * GUEST_DEFER_LIMIT_MS);
  await conversation.request(ref, sendMessage('g-1', 'one'), guest);
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  expect(store.turns()).toEqual([]);
  expect(store.history().filter(m => m.author.kind === 'guest').map(m => m.delivery)).toEqual(['queued']);
  // Events of the agent within the pause do not retry it.
  conversation.onReady(ref); conversation.onReady(ref);
  await vi.advanceTimersByTimeAsync(10);
  expect(send).toHaveBeenCalledTimes(1);
  // The pause ends: the same message goes, with no other event.
  await vi.advanceTimersByTimeAsync(GUEST_DEFER_RETRY_MS);
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
  expect(send.mock.calls[1]![1].text).toBe('one');
  expect(store.turns().map(t => t.outcome)).toEqual(['submitted']);
  conversation.onHook(ref, { hook_event_name: 'UserPromptSubmit', prompt_id: 'p-1', prompt: guestTurnText(send.mock.calls[1]![1]) });
  conversation.onHook(ref, { hook_event_name: 'Stop', prompt_id: 'p-1', last_assistant_message: 'done' });
  // A message the agent keeps refusing is refused after the limit, and the one behind it gets its turn.
  await conversation.request(ref, sendMessage('g-2', 'two'), guest);
  await conversation.request(ref, sendMessage('g-3', 'three'), guest);
  for (let waited = 0; waited <= GUEST_DEFER_LIMIT_MS + GUEST_DEFER_RETRY_MS; waited += GUEST_DEFER_RETRY_MS) await vi.advanceTimersByTimeAsync(GUEST_DEFER_RETRY_MS);
  await vi.waitFor(() => expect(store.history().filter(m => m.author.kind === 'guest').map(m => m.delivery).slice(1, 2)).toEqual(['refused']));
  expect(send.mock.calls.map(call => call[1].text)).toContain('three');
});

it('opens the round for the other bound guests when the last one to ask was revoked during preparation', async () => {
  const conversation = createGuestConversation(options());
  createGuestStore(ref).delete();
  conversation.onHook(ref, { hook_event_name: 'UserPromptSubmit', prompt_id: 'prep', prompt: 'Private setup' });
  ref = registerPreparedGuestSession(ref);
  const store = createGuestStore(ref);
  const bobKey = Buffer.alloc(32, 2).toString('base64url');
  const bob = store.issue({ guestName: 'Bob', expiresAt: Date.now() + 60000, webOrigin: 'https://guest.example.test' });
  store.bind(bob, bobKey); conversation.onBound(ref, bob, bobKey);
  const ann = store.issue({ guestName: 'Ann', expiresAt: Date.now() + 60000, webOrigin: 'https://guest.example.test' });
  store.bind(ann, key); conversation.onBound(ref, ann, key);
  expect(store.state().state).toBe('pending');
  store.revokeAdmission(ann.admissionId);
  conversation.onHook(ref, { hook_event_name: 'Stop', prompt_id: 'prep', last_assistant_message: 'Private result' });
  await vi.waitFor(() => expect(store.state().state).toBe('shared'));
});
