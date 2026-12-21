import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { closeWorkDb, createGuestStore, createWork, findGuestSession, readMap, updateMap, workPaths } from '@parley/core';
import type { WorkSession } from '@parley/core';
import type { GuestSessionChoice, SessionRef } from '@parley/protocol';
import type { HostContext } from '../context.js';
import type { ActivityService } from '../activity/activity-service.js';
import type { WorksService } from '../works/works-service.js';
import type { PtyHandle } from '../pty/pty-manager.js';
import { createPtyManager } from '../pty/pty-manager.js';
import { createSessionsService, type SessionsFeedOptions } from '../sessions/sessions-service.js';
import type { GuestSessionRuntime } from './session.js';
import { verifyPreparedGuestRecovery } from './session.js';
import { createGuestLifecycle, guestCopyPath } from './lifecycle.js';

// Synthetic wiring only: the agent is a stub PTY, its edit is a file the test writes into the folder.
let root: string;
let projectPath: string;
let workId: string;
let active: PtyHandle | undefined;
let service: ReturnType<typeof createSessionsService>;
let runtime: GuestSessionRuntime;
let pty: ReturnType<typeof createPtyManager>;

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'guest-here-')));
  projectPath = path.join(root, 'folder');
  await mkdir(projectPath);
  await writeFile(path.join(projectPath, 'note.txt'), 'original\n');
  vi.stubEnv('PARLEY_HOME', path.join(root, 'home'));
  vi.stubEnv('PARLEY_CLAUDE_BIN', process.execPath);
  vi.stubEnv('PARLEY_SKILL_NAVIGATOR', '0');
  workId = (await createWork(projectPath, { title: 'Synthetic' })).work.id;
  const host = { version: 'test', log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }, broadcast: vi.fn(), busy: vi.fn(), onShutdown: vi.fn(), clients: () => [] } as unknown as HostContext;
  active = undefined;
  pty = createPtyManager(host);
  vi.spyOn(pty, 'on').mockImplementation(() => () => {});
  vi.spyOn(pty, 'get').mockImplementation(ref => active?.ref.sessionId === ref.sessionId ? active : undefined);
  vi.spyOn(pty, 'list').mockImplementation(() => active ? [active] : []);
  vi.spyOn(pty, 'start').mockImplementation((ref, launch) => {
    active = { ref, pid: process.pid, startedAt: Date.now(), provider: launch.provider ?? null, rows: 24, cols: 80, hasDraft: () => false, bracketedPaste: () => false };
    return active;
  });
  vi.spyOn(pty, 'stop').mockImplementation(async () => { active = undefined; return { exitCode: 0 }; });
  runtime = {
    containsSecret: () => false,
    isReady: () => true,
    waitUntilReady: async () => {},
    check: vi.fn(async () => ({ available: true })),
    prepareLaunch: vi.fn(async args => ({ command: '/synthetic/isolated-cli', args: args.args, env: {}, cwd: args.session.workspace?.path ?? args.ref.projectPath,
      runService: 'synthetic', attempt: 'synthetic', state: path.join(root, 'state'), proxy: {} as never, finish: async () => null })),
  };
  const feed: SessionsFeedOptions = { guestRuntime: runtime, hooks: { url: () => 'http://127.0.0.1:12345/hooks', register: () => 'synthetic-hook', unregister: vi.fn() },
    providerVersions: { ready: Promise.resolve(), get: () => '2.1.345', fresh: async () => '2.1.345' } };
  const works = { snapshot: () => ({ entries: [], branches: {} }), onChange: () => () => {} } as unknown as WorksService;
  const activity = { markSeen: vi.fn(), get: () => undefined, logFile: () => undefined, ownLogIndex: () => undefined, onChange: () => () => {}, watchOwnRoot: vi.fn(() => vi.fn()) } as unknown as ActivityService;
  service = createSessionsService(host, works, pty, activity, feed);
});
afterEach(async () => { closeWorkDb(); vi.restoreAllMocks(); vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); });

const choice = (mode?: 'copy' | 'here'): GuestSessionChoice => ({ projectPath, workId, provider: 'claude', role: { source: 'builtin', name: 'debugger' }, model: 'sonnet', effort: 'high', ...(mode === undefined ? {} : { mode }) });
const card = async (ref: SessionRef): Promise<WorkSession> => (await readMap(projectPath, workId)).sessions.find(s => s.id === ref.sessionId)!;
const copies = () => path.join(workPaths(projectPath, workId).dir, 'agent-copies');
const lifecycle = () => createGuestLifecycle({
  refs: () => [], copyPath: guestCopyPath, cleanup: () => {}, stopWriters: async () => {}, interrupt: () => 'not-active', canContinue: () => false,
});

it('here: a folder without git runs the agent in place, Finish keeps the edit and removes only the attempt, Resume starts again in place', async () => {
  expect(await service.guestAvailability(choice())).toMatchObject({ available: false });
  expect(await service.guestAvailability(choice('here'))).toEqual({ available: true });
  const ref = await service.createGuest({ ...choice('here'), label: 'Guest here', prompt: 'Synthetic owner prompt' });
  const session = await card(ref);
  const copyId = session.guestLaunch!.copyId;
  expect(session.guestLaunch).toEqual({ version: 1, copyId, mode: 'here' });
  expect(session.workspace ?? null).toBeNull();
  expect(Object.keys(session)).not.toContain('mode');
  const attempt = path.join(copies(), copyId, '1');
  expect((await lstat(attempt)).mode & 0o777).toBe(0o700);
  expect(await readdir(path.join(copies(), copyId))).toEqual(['1', 'guest-preparation.json']);
  expect(vi.mocked(runtime.prepareLaunch).mock.calls[0]![0].session.workspace).toBeUndefined();
  expect(pty.start).toHaveBeenCalledWith(ref, expect.objectContaining({ cwd: projectPath }));
  expect(guestCopyPath(findGuestSession(ref)!)).toBe(path.join(attempt, 'clone'));
  expect((await verifyPreparedGuestRecovery(ref)).attempt).toBe(attempt);
  await service.verifyGuest(ref);

  // The agent edits the owner's folder directly; its run files live in the attempt.
  await writeFile(path.join(projectPath, 'note.txt'), 'edited by the guest agent\n');
  await mkdir(path.join(attempt, 'state'));
  const status = await lifecycle().finish(ref);
  expect(status).toMatchObject({ state: 'closed', result: { state: 'in-place', cleanup: 'done' } });
  expect(status.result.branch).toBeUndefined();
  expect(await readFile(path.join(projectPath, 'note.txt'), 'utf8')).toBe('edited by the guest agent\n');
  await expect(lstat(attempt)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readdir(path.join(copies(), copyId))).toEqual(['guest-preparation.json']);
  await pty.stop(ref);

  await service.resumeGuest(ref);
  const next = await card(ref);
  expect(next.guestLaunch).toMatchObject({ version: 1, mode: 'here' });
  expect(next.guestLaunch!.copyId).not.toBe(copyId);
  expect(next.workspace ?? null).toBeNull();
  expect(next.guest).toEqual({ state: 'prepared' });
  expect(active?.ref.sessionId).toBe(ref.sessionId);
  expect(pty.start).toHaveBeenLastCalledWith(ref, expect.objectContaining({ cwd: projectPath }));
  // The resumed round, with its workspace stored as null, finishes the same way.
  expect((await lifecycle().finish(ref)).result).toMatchObject({ state: 'in-place', cleanup: 'done' });
  expect(createGuestStore(findGuestSession(ref)!).state().previousResults.at(-1)).toMatchObject({ state: 'in-place' });
  await pty.stop(ref);
  await service.resumeGuest(ref);
  expect((await card(ref)).guest).toEqual({ state: 'prepared' });
});

it('here: a forged mode, base or workspace, or a replaced attempt, is refused', async () => {
  const ref = await service.createGuest({ ...choice('here'), label: 'Guest here', prompt: '' });
  const original = await card(ref);
  const copyId = original.guestLaunch!.copyId;
  const attempt = path.join(copies(), copyId, '1');
  const forge = async (change: (session: WorkSession) => void) => {
    await updateMap(projectPath, workId, map => { change(map.sessions.find(s => s.id === ref.sessionId)!); });
    await expect(service.verifyGuest(ref)).rejects.toThrow();
    expect(() => guestCopyPath(findGuestSession(ref)!)).toThrow();
    await expect(verifyPreparedGuestRecovery(ref)).rejects.toThrow();
    await expect(lifecycle().finish(ref)).rejects.toThrow();
    expect(createGuestStore(findGuestSession(ref)!).state().result.state).toBe('none');
    await updateMap(projectPath, workId, map => {
      const session = map.sessions.find(s => s.id === ref.sessionId)!;
      session.guestLaunch = original.guestLaunch!;
      delete session.workspace;
    });
  };
  await forge(session => { session.workspace = { kind: 'clone', path: path.join(attempt, 'clone'), sha: 'a'.repeat(40), branch: `parley/guest/${copyId}` }; });
  await forge(session => { session.guestLaunch = { version: 1, copyId, mode: 'here', base: 'a'.repeat(40) } as never; });
  await forge(session => { session.guestLaunch = { version: 1, copyId, base: 'a'.repeat(40) }; });
  await forge(session => { session.guestLaunch = { version: 1, copyId, mode: 'copy' } as never; });
  await service.verifyGuest(ref);
  // The attempt folder is Host-owned: a link in its place fails every check.
  await rm(attempt, { recursive: true });
  await symlink(projectPath, attempt);
  await expect(service.verifyGuest(ref)).rejects.toThrow();
  await expect(verifyPreparedGuestRecovery(ref)).rejects.toThrow();
});
