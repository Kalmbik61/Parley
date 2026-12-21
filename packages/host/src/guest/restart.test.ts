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
