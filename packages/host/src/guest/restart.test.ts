import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { addSession, closeWorkDb, createGuestStore, createWork, findGuestSession, registerPreparedGuestSession, updateMap } from '@parley/core';
import type { SessionRef } from '@parley/protocol';
import { restartGuestSession } from './session.js';

let root: string;
let ref: SessionRef;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'guest-restart-'));
  vi.stubEnv('PARLEY_HOME', path.join(root, 'home'));
  const projectPath = path.join(root, 'project');
  await mkdir(projectPath);
  const map = await createWork(projectPath, { title: 'Synthetic' });
  let sessionId = '';
  await updateMap(projectPath, map.work.id, current => {
    const session = addSession(current, { provider: 'claude', label: 'Synthetic', task: '' });
    sessionId = session.id;
  });
  ref = { projectPath, workId: map.work.id, sessionId };
  registerPreparedGuestSession(ref);
});
afterEach(async () => { vi.unstubAllEnvs(); closeWorkDb(); await rm(root, { recursive: true, force: true }); });

const markTrusted = (trusted: boolean) => updateMap(ref.projectPath, ref.workId, map => {
  const session = map.sessions.find(s => s.id === ref.sessionId)!;
  session.guestLaunch = { version: 1, mode: 'here', copyId: `guest-${'0'.repeat(8)}-0000-4000-8000-${'0'.repeat(12)}`, ...(trusted ? { trusted: true as const } : {}) };
});
const deps = (live = false) => {
  let running = live;
  return {
    check: vi.fn(async () => {}), live: () => running, ready: () => true, waitUntilReady: vi.fn(async () => {}),
    launch: vi.fn(async () => { running = true; return 'started'; }),
  };
};

it('relaunches the agent of a trusted guest in an open round with resume', async () => {
  await markTrusted(true);
  const d = deps();
  expect(await restartGuestSession(ref, d)).toEqual(ref);
  expect(d.launch).toHaveBeenCalledWith(ref, 'resume');
  expect(d.waitUntilReady).toHaveBeenCalledOnce();
});

it('refuses a sandboxed guest, a live agent, a revoked round and a held start', async () => {
  await markTrusted(false);
  await expect(restartGuestSession(ref, deps())).rejects.toMatchObject({ code: 'conflict' });
  await markTrusted(true);
  const running = deps(true);
  await expect(restartGuestSession(ref, running)).rejects.toMatchObject({ code: 'conflict' });
  expect(running.launch).not.toHaveBeenCalled();
  const held = { ...deps(), launch: vi.fn(async () => 'held') };
  await expect(restartGuestSession(ref, held)).rejects.toMatchObject({ code: 'conflict' });
  createGuestStore(findGuestSession(ref)!).revoke();
  const revoked = deps();
  await expect(restartGuestSession(ref, revoked)).rejects.toMatchObject({ code: 'conflict' });
  expect(revoked.launch).not.toHaveBeenCalled();
});

it('ends the turn the dead process held, so the next message is delivered after restart', async () => {
  await markTrusted(true);
  const prepared = findGuestSession(ref)!;
  const send = vi.fn(async () => 'submitted' as const);
  const { createGuestConversation } = await import('./conversation.js');
  const { guestTurnText } = await import('./turns.js');
  const conversation = createGuestConversation({ send, ownerName: () => 'Owner', agentName: () => 'Agent' });
  const store = createGuestStore(prepared);
  const key = Buffer.alloc(32, 1).toString('base64url');
  const proof = store.issue({ guestName: 'Ann', expiresAt: Date.now() + 60000, webOrigin: 'https://guest.example.test' });
  store.bind(proof, key); conversation.onBound(prepared, proof, key);
  const guest = { proof, guestKey: key };
  await conversation.request(prepared, { type: 'chat.send', clientMsgId: 'g-1', text: 'first', attachmentIds: [] }, guest);
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  conversation.onHook(prepared, { hook_event_name: 'UserPromptSubmit', prompt_id: 'p-1', prompt: guestTurnText(send.mock.calls[0]![1]) });
  // The agent dies with no Stop; the owner restarts it.
  await restartGuestSession(ref, deps());
  expect(store.turns().map(t => t.outcome)).toEqual(['interrupted']);
  await conversation.request(prepared, { type: 'chat.send', clientMsgId: 'g-2', text: 'second', attachmentIds: [] }, guest);
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
});

it('opens the round for a bound guest once a restart has ended the private preparation', async () => {
  await markTrusted(true);
  const prepared = findGuestSession(ref)!;
  const { createGuestConversation } = await import('./conversation.js');
  const conversation = createGuestConversation({ send: vi.fn(async () => 'submitted' as const), ownerName: () => 'Owner', agentName: () => 'Agent' });
  conversation.onHook(prepared, { hook_event_name: 'UserPromptSubmit', prompt_id: 'prep', prompt: 'Private setup' });
  const store = createGuestStore(prepared);
  const key = Buffer.alloc(32, 1).toString('base64url');
  const proof = store.issue({ guestName: 'Ann', expiresAt: Date.now() + 60000, webOrigin: 'https://guest.example.test' });
  store.bind(proof, key); conversation.onBound(prepared, proof, key);
  expect(store.state().state).toBe('pending');
  // The agent dies during the preparation; the owner restarts it, and the new process speaks.
  await restartGuestSession(ref, deps());
  conversation.onReady(prepared);
  expect(store.state().state).toBe('shared');
});
