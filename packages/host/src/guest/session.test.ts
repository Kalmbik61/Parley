import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { closeWorkDb, createGuestStore, createPendingSession, createWork, findGuestSession, readMap, updateMap, workDb, workPaths } from '@parley/core';
import { guestOwnerMethodSchemas, METHODS } from '@parley/protocol';
import type { GuestSessionCreate, SessionRef } from '@parley/protocol';
import type { HostContext } from '../context.js';
import type { ActivityService } from '../activity/activity-service.js';
import type { WorksService } from '../works/works-service.js';
import type { PtyHandle } from '../pty/pty-manager.js';
import { createPtyManager } from '../pty/pty-manager.js';
import { createSessionsService, type SessionsFeedOptions } from '../sessions/sessions-service.js';
import { createGuestAccess } from './access.js';
import type { GuestSessionRuntime } from './session.js';
import * as guestSessions from './session.js';

const exec = promisify(execFile);
let root: string;
let input: GuestSessionCreate;
let active: PtyHandle | undefined;
let readiness = true;
let failReap = false;
let invalidateOnStart = false;
let failure: 'prepare' | 'spawn' | undefined;
let service: ReturnType<typeof createSessionsService>;
let runtime: GuestSessionRuntime;
let feed: SessionsFeedOptions;
let pty: ReturnType<typeof createPtyManager>;
let access: ReturnType<typeof createGuestAccess>;
let unwatch: ReturnType<typeof vi.fn>;
beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'guest-session-')));
  const projectPath = path.join(root, 'project');
  await mkdir(projectPath);
  vi.stubEnv('PARLEY_HOME', path.join(root, 'home'));
  vi.stubEnv('PARLEY_CLAUDE_BIN', process.execPath);
  vi.stubEnv('PARLEY_SKILL_NAVIGATOR', '0');
  await exec('git', ['init', '-q', projectPath]);
  await writeFile(path.join(projectPath, 'tracked.txt'), 'committed\n');
  await exec('git', ['-C', projectPath, 'add', 'tracked.txt']);
  await exec('git', ['-C', projectPath, '-c', 'user.name=Synthetic', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Synthetic base']);
  const work = await createWork(projectPath, { title: 'Synthetic' });
  input = { projectPath, workId: work.work.id, provider: 'claude', role: { source: 'builtin', name: 'debugger' }, model: 'sonnet', effort: 'high', label: 'Guest work', prompt: 'Synthetic owner prompt' };
  const host = { version: 'test', log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }, broadcast: vi.fn(), busy: vi.fn(), onShutdown: vi.fn(), clients: () => [] } as unknown as HostContext;
  active = undefined; readiness = true; failure = undefined; failReap = false; invalidateOnStart = false;
  pty = createPtyManager(host);
  vi.spyOn(pty, 'get').mockImplementation(ref => active?.ref.sessionId === ref.sessionId ? active : undefined);
  vi.spyOn(pty, 'list').mockImplementation(() => active ? [active] : []);
  vi.spyOn(pty, 'start').mockImplementation((ref, launch) => {
    if (failure === 'spawn') throw new Error('Synthetic spawn failure');
    active = { ref, pid: process.pid, startedAt: Date.now(), provider: launch.provider ?? null, rows: 24, cols: 80, hasDraft: () => false, bracketedPaste: () => false };
    if (invalidateOnStart) readiness = false;
    return active;
  });
  const exits: Array<(ref: SessionRef, exit: { exitCode: number; reap?: { ok: false; error: string } }) => void> = [];
  const on = pty.on.bind(pty);
  vi.spyOn(pty, 'on').mockImplementation((event, listener) => {
    if (event === 'exit') exits.push(listener as never);
    return on(event as never, listener as never);
  });
  vi.spyOn(pty, 'stop').mockImplementation(async ref => {
    active = undefined;
    const exit = { exitCode: 0, ...(failReap ? { reap: { ok: false as const, error: 'Synthetic reap failure' } } : {}) };
    for (const listener of exits) listener(ref, exit);
    return exit;
  });
  // Synthetic profile tests G08 wiring only. No actual CLI or sandbox evidence is claimed.
  runtime = {
    containsSecret: () => false,
    isReady: () => readiness,
    waitUntilReady: async () => {},
    check: vi.fn(async () => readiness ? { available: true } : { available: false, reason: 'Synthetic isolated profile unavailable' }),
    prepareLaunch: vi.fn(async args => {
      if (failure === 'prepare') throw new Error('Synthetic preparation failure');
      return { command: '/synthetic/isolated-cli', args: args.args, env: {}, cwd: args.session.workspace!.path, runService: 'synthetic', attempt: 'synthetic', state: path.join(root, 'state'), proxy: {} as never, finish: async () => null };
    }),
  };
  feed = { guestRuntime: runtime, hooks: { url: () => 'http://127.0.0.1:12345/hooks', register: () => 'synthetic-hook', unregister: vi.fn() }, providerVersions: { ready: Promise.resolve(), get: () => '2.1.345', fresh: async () => '2.1.345' } };
  const works = { snapshot: () => ({ entries: [], branches: {} }), onChange: () => () => {} } as unknown as WorksService;
  unwatch = vi.fn();
  const activity = { markSeen: vi.fn(), get: () => undefined, onChange: () => () => {}, watchOwnRoot: vi.fn(() => unwatch) } as unknown as ActivityService;
  service = createSessionsService(host, works, pty, activity, feed);
  access = createGuestAccess({ sessions: service });
});
afterEach(async () => { access.stop(); closeWorkDb(); vi.restoreAllMocks(); vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); });
const choice = () => ({
  projectPath: input.projectPath, workId: input.workId, provider: input.provider,
  role: input.role, agent: input.agent, model: input.model, effort: input.effort,
});
const copies = () => readdir(path.join(workPaths(input.projectPath, input.workId).dir, 'agent-copies')).catch(() => []);

it('owner creation follows sessions-service, snapshots HEAD once, preserves choice and registers G04 after isolated PTY start', async () => {
  await writeFile(path.join(input.projectPath, 'tracked.txt'), 'owner uncommitted\n');
  await writeFile(path.join(input.projectPath, 'untracked.txt'), 'owner untracked\n');
  const baseCommit = (await exec('git', ['-C', input.projectPath, 'rev-parse', 'HEAD'])).stdout.trim();
  expect(await access.owner('guest.sessions.availability', choice())).toEqual({ available: true, baseCommit });
  const { ref } = await access.owner('guest.sessions.create', input) as { ref: SessionRef };
  const session = (await readMap(input.projectPath, input.workId)).sessions.find(s => s.id === ref.sessionId)!;
  expect(session).toMatchObject({ provider: 'claude', role: input.role, model: 'sonnet', effort: 'high', task: input.prompt, lifecycle: 'active', guest: { state: 'prepared' }, guestLaunch: { version: 1 } });
  expect(await readFile(path.join(session.workspace!.path, 'tracked.txt'), 'utf8')).toBe('committed\n');
  await expect(readFile(path.join(session.workspace!.path, 'untracked.txt'))).rejects.toThrow();
  expect(await readFile(path.join(input.projectPath, 'tracked.txt'), 'utf8')).toBe('owner uncommitted\n');
  expect(findGuestSession(ref)).not.toBeNull();
  const store = createGuestStore(findGuestSession(ref)!);
  expect(store.history()).toMatchObject([{ author: { kind: 'owner' }, text: input.prompt }]);
  expect(store.history(0, 100, 'guest')).toEqual([]);
  expect(await copies()).toEqual([session.guestLaunch!.copyId]);
  expect(pty.start).toHaveBeenCalledOnce();
  expect(pty.start).toHaveBeenCalledWith(ref, expect.objectContaining({ command: '/synthetic/isolated-cli', cwd: session.workspace!.path, killGroup: true }));
  expect(runtime.check).toHaveBeenCalledWith(expect.objectContaining({ phase: 'launch', role: expect.objectContaining({ readOnly: false }) }));
  await service.verifyGuest(ref);
  await mkdir(path.join(root, 'home', 'desktop'), { recursive: true });
  await writeFile(path.join(root, 'home', 'desktop', 'ui.json'), JSON.stringify({ remoteAccess: true }));
  const events: Array<{ event: string; data: Record<string, unknown> }> = [];
  const bridge = { id: 'bridge', role: 'guest', send: (message: unknown) => { events.push(message as never); return true; }, close: vi.fn() } as never;
  access.attach(bridge);
  await access.bridge('guest.bridge.status', { available: true, relaySupported: true }, bridge);
  const invite = { ref, guestName: 'Guest', expiresAt: Date.now() + 60000, webOrigin: 'https://guest.example.test' };
  const pending = access.owner('guest.invite.create', invite);
  await vi.waitFor(() => expect(events.at(-1)?.event).toBe('guest.route.register'));
  const route = events.at(-1)!.data;
  const proof = { admissionId: route.admissionId, generation: route.generation, guestKey: Buffer.alloc(32, 1).toString('base64url') };
  await access.bridge('guest.route.registered', { requestId: route.requestId, admissionId: route.admissionId, generation: route.generation, routeId: route.routeId, url: 'https://guest.example.test/#synthetic-secret' }, bridge);
  expect(await pending).toMatchObject({ admissionId: route.admissionId });
  const bound = await access.bridge('guest.admission.bind', proof, bridge);
  expect(bound).toMatchObject({ ok: true, firstBinding: true });
  const publicData = JSON.stringify({ events, bound });
  for (const privateValue of [input.projectPath, input.prompt, session.guestLaunch!.copyId, 'guestLaunch', 'workspace']) expect(publicData).not.toContain(privateValue);
  readiness = false;
  expect(await access.bridge('guest.admission.check', proof, bridge)).toMatchObject({ ok: false });
  await expect(access.validateDelivery('guest.admission.bind', proof, bound, bridge)).rejects.toThrow();
  await expect(service.verifyGuest(ref)).rejects.toThrow();
});
it.each(['prepare', 'spawn'] as const)('cleans only this attempt after %s failure and never registers G04', async stage => {
  const rootCopies = path.join(workPaths(input.projectPath, input.workId).dir, 'agent-copies');
  await mkdir(path.join(rootCopies, 'unrelated'), { recursive: true });
  await writeFile(path.join(rootCopies, 'unrelated', 'keep'), 'keep');
  failure = stage;
  await expect(service.createGuest(input)).rejects.toThrow('Synthetic');
  if (stage === 'spawn') expect(unwatch).toHaveBeenCalledOnce();
  const preparedRef = vi.mocked(runtime.prepareLaunch).mock.calls[0]?.[0].ref;
  if (preparedRef) expect(service.ownTokenRun(preparedRef)).toBe(false);
  expect((await readMap(input.projectPath, input.workId)).sessions).toEqual([]);
  expect(await copies()).toEqual(['unrelated']);
  expect(await readFile(path.join(rootCopies, 'unrelated', 'keep'), 'utf8')).toBe('keep');
});
it.each([false, true])('rolls back only its prepared instance after a journal failure when reap failure is %s', async reapFailure => {
  workDb().exec(`CREATE TRIGGER synthetic_preparation_failure BEFORE INSERT ON guest_messages
    BEGIN SELECT RAISE(ABORT, 'synthetic preparation write failure'); END`);
  failReap = reapFailure;
  if (reapFailure) {
    await expect(service.createGuest(input)).rejects.toMatchObject({ data: { reason: 'cleanup_incomplete' } });
    const session = (await readMap(input.projectPath, input.workId)).sessions[0]!;
    expect(findGuestSession({ ...input, sessionId: session.id })).not.toBeNull();
    expect(await copies()).toEqual([session.guestLaunch!.copyId]);
  } else {
    await expect(service.createGuest(input)).rejects.toThrow('synthetic preparation write failure');
    expect((await readMap(input.projectPath, input.workId)).sessions).toEqual([]);
    expect(await copies()).toEqual([]);
    expect(workDb().prepare('SELECT 1 FROM guest_sessions').all()).toEqual([]);
  }
});
it('rejects unavailable combinations and archived projects before creating resources', async () => {
  readiness = false;
  expect(await service.guestAvailability(choice())).toEqual({ available: false, reason: 'Synthetic isolated profile unavailable' });
  await expect(service.createGuest(input)).rejects.toThrow();
  readiness = true;
  expect(await service.guestAvailability({ ...choice(), role: { source: 'builtin', name: 'missing' } })).toMatchObject({ available: false });
  expect(await service.guestAvailability({ ...choice(), model: 'missing-model' })).toMatchObject({ available: false });
  expect(await service.guestAvailability({ ...choice(), agent: 'missing-agent' })).toMatchObject({ available: false });
  await updateMap(input.projectPath, input.workId, map => { map.work.status = 'archived'; });
  expect(await service.guestAvailability(choice())).toMatchObject({ available: false, reason: 'The workspace is archived' });
  expect(await copies()).toEqual([]);
  expect(pty.start).not.toHaveBeenCalled();
});
it('does not admit a stopped agent, a changed copy or an ordinary session', async () => {
  const ref = await service.createGuest(input);
  active = undefined;
  await expect(service.verifyGuest(ref)).rejects.toThrow();
  await updateMap(ref.projectPath, ref.workId, map => { map.sessions[0]!.workspace!.path = root; });
  await expect(service.launch(ref, 'resume')).rejects.toThrow();
});
it('strict owner inputs reject internal launch fields and public create cannot pass them through', () => {
  for (const extra of [{ workspace: { kind: 'clone', path: root } }, { guest: { state: 'prepared' } }, { guestLaunch: { version: 1 } }, { copyId: 'injected' }]) {
    expect(guestOwnerMethodSchemas['guest.sessions.availability'].safeParse({ ...choice(), ...extra }).success).toBe(false);
    expect(guestOwnerMethodSchemas['guest.sessions.create'].safeParse({ ...input, ...extra }).success).toBe(false);
    const parsed = METHODS['sessions.create'].parse({ projectPath: input.projectPath, workId: input.workId, provider: 'claude', label: '', task: '', parent: null, ...extra });
    expect(Object.keys(extra).some(key => key in parsed)).toBe(false);
  }
});

it('fails closed without G09, Chat or a known version', async () => {
  delete feed.guestRuntime;
  expect(await service.guestAvailability(choice())).toMatchObject({ available: false, reason: 'The isolated interactive guest adapter is not ready' });
  await expect(service.createGuest(input)).rejects.toThrow();
  feed.guestRuntime = runtime;
  feed.providerVersions!.fresh = async () => null;
  feed.providerVersions!.get = () => null;
  expect(await service.guestAvailability(choice())).toMatchObject({ available: false });
  expect(await copies()).toEqual([]);
  expect(pty.start).not.toHaveBeenCalled();
});
it('rechecks readiness after profile preparation before the shared PTY can start', async () => {
  const prepare = runtime.prepareLaunch;
  runtime.prepareLaunch = async args => { const result = await prepare(args); readiness = false; return result; };
  await expect(service.createGuest(input)).rejects.toThrow();
  expect(pty.start).not.toHaveBeenCalled();
  expect((await readMap(input.projectPath, input.workId)).sessions).toEqual([]);
  expect(await copies()).toEqual([]);
  expect(unwatch).toHaveBeenCalledOnce();
});
it('waits for sandbox finish and releases its feed observer on stop', async () => {
  const prepare = runtime.prepareLaunch;
  let release = () => {};
  const finished = new Promise<null>(resolve => { release = () => resolve(null); });
  const finish = vi.fn(() => finished);
  runtime.prepareLaunch = async args => ({ ...await prepare(args), finish });
  const ref = await service.createGuest(input);
  let stopped = false;
  const stopping = service.stop(ref).then(() => { stopped = true; });
  await vi.waitFor(() => expect(finish).toHaveBeenCalledOnce());
  expect(stopped).toBe(false);
  release();
  await stopping;
  expect(unwatch).toHaveBeenCalledOnce();
});
it('stops a guest that is still being prepared before any PTY starts', async () => {
  const prepare = runtime.prepareLaunch;
  runtime.prepareLaunch = async args => { const run = await prepare(args); await service.stop(args.ref); return run; };
  await expect(service.createGuest(input)).rejects.toMatchObject({ data: { reason: 'Guest startup was stopped' } });
  expect(pty.start).not.toHaveBeenCalled();
  expect(await copies()).toEqual([]);
  expect(unwatch).toHaveBeenCalledOnce();
});
it('detects closure while the asynchronous invitation check is running', async () => {
  const ref = await service.createGuest(input);
  const check = runtime.check;
  runtime.check = async args => {
    const result = await check(args);
    if (args.phase === 'invite') await updateMap(ref.projectPath, ref.workId, map => { map.sessions[0]!.lifecycle = 'closed'; });
    return result;
  };
  await expect(service.verifyGuest(ref)).rejects.toThrow();
});

it('retains the failed creation record and copy when resolved stop reports reap.ok=false', async () => {
  failReap = true;
  invalidateOnStart = true;
  let error: unknown;
  try { await service.createGuest(input); } catch (caught) { error = caught; }
  expect(error).toMatchObject({ data: { reason: 'cleanup_incomplete' } });
  const sessions = (await readMap(input.projectPath, input.workId)).sessions;
  expect(sessions).toHaveLength(1);
  const ref = { projectPath: input.projectPath, workId: input.workId, sessionId: sessions[0]!.id };
  expect(service.ownReapFailure(ref)).toBe('Synthetic reap failure');
  expect(await copies()).toEqual([sessions[0]!.guestLaunch!.copyId]);
  expect(createGuestStore(findGuestSession(ref)!).state().state).toBe('closed');
  expect(sessions[0]!.guest?.state).toBe('closed');
  readiness = true;
  await expect(service.launch(ref, 'resume')).rejects.toThrow();
});

it('finishes creation on a live Codex PTY awaiting login/trust without Ready while public invite verification stays closed', async () => {
  vi.stubEnv('PARLEY_CODEX_BIN', process.execPath);
  input = { ...input, provider: 'codex', model: undefined, effort: undefined };
  feed.providerVersions = { ready: Promise.resolve(), get: () => '0.177.1', fresh: async () => '0.177.1' };
  runtime.isReady = () => false;
  expect(await service.guestAvailability(choice())).toMatchObject({ available: true });
  const ref = await service.createGuest(input);
  expect(findGuestSession(ref)).not.toBeNull();
  expect(pty.get(ref)).toBeDefined();
  await expect(service.verifyGuest(ref)).rejects.toMatchObject({ data: { reason: 'The isolated agent is not running' } });
  runtime.isReady = () => readiness;
  await expect(service.verifyGuest(ref)).resolves.toBeUndefined();
});

it('still refuses an unready Claude PTY during internal creation verification', async () => {
  runtime.isReady = () => false;
  await expect(service.createGuest(input)).rejects.toMatchObject({ data: { reason: 'The isolated agent is not running' } });
  expect((await readMap(input.projectPath, input.workId)).sessions).toEqual([]);
  expect(await copies()).toEqual([]);
});
it('retains a failed creation before G04 as an owner-only closed instance', async () => {
  failReap = true;
  invalidateOnStart = true;
  await expect(service.createGuest(input)).rejects.toMatchObject({ data: { reason: 'cleanup_incomplete' } });
  const map = await readMap(input.projectPath, input.workId);
  const ref = { projectPath: input.projectPath, workId: input.workId, sessionId: map.sessions[0]!.id };
  const receipt = await readFile(path.join(path.dirname(path.dirname(map.sessions[0]!.workspace!.path)), 'guest-preparation.json'), 'utf8');
  expect(receipt).not.toContain(input.prompt);
  await guestSessions.recoverPreparedGuestSessions([{ projectPath: input.projectPath, map }]);
  const recovered = findGuestSession(ref)!;
  expect(recovered).not.toBeNull();
  expect(createGuestStore(recovered).state().state).toBe('closed');
  expect(() => createGuestStore(recovered).issue({ guestName: 'Guest', expiresAt: Date.now() + 10000, webOrigin: 'https://guest.example.test' })).toThrow();
  await expect(service.launch(ref, 'resume')).rejects.toThrow();
  await guestSessions.recoverPreparedGuestSessions([{ projectPath: input.projectPath, map }]);
  expect(findGuestSession(ref)).toEqual(recovered);
});
it('public launch cannot activate a valid pending guest marker without G04 registration', async () => {
  const original = await service.createGuest(input);
  const session = (await readMap(input.projectPath, input.workId)).sessions[0]!;
  const sessionId = await createPendingSession(input.projectPath, input.workId, {
    provider: session.provider, label: 'Synthetic pending guest', task: session.task, role: session.role,
    workspace: session.workspace, model: session.model, effort: session.effort,
  }, (map, id) => { const pending = map.sessions.find(s => s.id === id)!; pending.guest = { state: 'prepared' }; pending.guestLaunch = session.guestLaunch; });
  const ref = { ...original, sessionId };
  expect(findGuestSession(ref)).toBeNull();
  vi.mocked(pty.start).mockClear();
  await expect(service.launch(ref, 'launch')).rejects.toThrow();
  expect(pty.start).not.toHaveBeenCalled();
});
