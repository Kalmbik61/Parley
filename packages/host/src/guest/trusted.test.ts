import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { closeWorkDb, findGuestSession, readMap, workPaths } from '@parley/core';
import type { WorkSession } from '@parley/core';
import type { GuestSessionChoice, SessionRef } from '@parley/protocol';
import type { HostContext } from '../context.js';
import type { ActivityService } from '../activity/activity-service.js';
import type { WorksService } from '../works/works-service.js';
import type { PtyHandle } from '../pty/pty-manager.js';
import { createPtyManager } from '../pty/pty-manager.js';
import { createSessionsService, type SessionsFeedOptions } from '../sessions/sessions-service.js';
import { createWork } from '@parley/core';
import { createGuestLifecycle, guestCopyPath } from './lifecycle.js';
import { createGuestSession, type GuestSessionRuntime } from './session.js';
import { trustedSecrets } from './trusted-secrets.js';

const exec = promisify(execFile);
// Synthetic wiring only: the agent is a stub PTY; no sandbox probe may run for a trusted guest.
let root: string;
let projectPath: string;
let workId: string;
let active: PtyHandle | undefined;
let service: ReturnType<typeof createSessionsService>;
let runtime: GuestSessionRuntime;
let pty: ReturnType<typeof createPtyManager>;

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'guest-trusted-')));
  projectPath = path.join(root, 'folder');
  await mkdir(projectPath);
  await exec('git', ['init', '-q', projectPath]);
  await writeFile(path.join(projectPath, 'note.txt'), 'original\n');
  await exec('git', ['-C', projectPath, 'add', 'note.txt']);
  await exec('git', ['-C', projectPath, '-c', 'user.name=Synthetic', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Synthetic base']);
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
    check: vi.fn(async () => ({ available: false, reason: 'sandbox probes must not run for a trusted guest' })),
    prepareLaunch: vi.fn(async () => { throw new Error('the sandbox must not prepare a trusted guest'); }),
  };
  const feed: SessionsFeedOptions = { guestRuntime: runtime, hooks: { url: () => 'http://127.0.0.1:12345/hooks', register: () => 'synthetic-hook-token-0123456789', unregister: vi.fn() },
    providerVersions: { ready: Promise.resolve(), get: () => null, fresh: async () => null } };
  const works = { snapshot: () => ({ entries: [], branches: {} }), onChange: () => () => {} } as unknown as WorksService;
  const activity = { markSeen: vi.fn(), get: () => undefined, logFile: () => undefined, ownLogIndex: () => undefined, onChange: () => () => {}, watchOwnRoot: vi.fn(() => vi.fn()) } as unknown as ActivityService;
  service = createSessionsService(host, works, pty, activity, feed);
});
afterEach(async () => { closeWorkDb(); vi.restoreAllMocks(); vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); });

const choice = (mode?: 'copy' | 'here'): GuestSessionChoice => ({ projectPath, workId, provider: 'claude', trusted: true, ...(mode === undefined ? {} : { mode }) });
const card = async (ref: SessionRef): Promise<WorkSession> => (await readMap(projectPath, workId)).sessions.find(s => s.id === ref.sessionId)!;
const attemptOf = (session: WorkSession) => path.join(workPaths(projectPath, workId).dir, 'agent-copies', session.guestLaunch!.copyId, '1');

it('a trusted Claude guest in a copy starts as an ordinary session without the sandbox probes and publishes its branch on finish', async () => {
  expect(await service.guestAvailability(choice())).toMatchObject({ available: true });
  const ref = await service.createGuest({ ...choice(), label: 'Trusted', prompt: '' });
  const session = await card(ref);
  expect(session.guestLaunch).toMatchObject({ version: 1, trusted: true });
  expect(runtime.check).not.toHaveBeenCalled();
  expect(runtime.prepareLaunch).not.toHaveBeenCalled();
  const launch = vi.mocked(pty.start).mock.calls[0]![1];
  expect(launch).toMatchObject({ guest: true, killGroup: true, cwd: session.workspace!.path });
  expect(launch.args).toEqual(expect.arrayContaining(['--permission-mode', 'bypassPermissions']));
  expect(launch.args).not.toContain('--strict-mcp-config');
  expect((await stat(path.join(attemptOf(session), 'state'))).isDirectory()).toBe(true);
  // The launch environment carries the per-launch tokens; the file lists them for the publish scan.
  expect(await readFile(path.join(attemptOf(session), 'own-secrets'), 'utf8')).toMatch(/^[0-9a-f]{32,}$/m);
  await service.verifyGuest(ref);

  await writeFile(path.join(session.workspace!.path, 'note.txt'), 'edited by the trusted guest\n');
  const lifecycle = createGuestLifecycle({
    refs: () => [], copyPath: guestCopyPath, cleanup: () => {}, stopWriters: ref => service.stopGuestWriters(ref), interrupt: () => 'not-active', canContinue: () => false,
  });
  const status = await lifecycle.finish(ref);
  expect(status).toMatchObject({ state: 'closed', result: { state: 'published', cleanup: 'done' } });
  expect(pty.stop).toHaveBeenCalled();
  const branch = (await exec('git', ['-C', projectPath, 'branch', '--list', status.result.branch!])).stdout;
  expect(branch).toContain(status.result.branch);
});

it('a trusted Claude guest "here" runs in the project folder', async () => {
  const ref = await service.createGuest({ ...choice('here'), label: 'Trusted here', prompt: '' });
  const session = await card(ref);
  expect(session.guestLaunch).toMatchObject({ version: 1, mode: 'here', trusted: true });
  expect(session.workspace ?? null).toBeNull();
  expect(pty.start).toHaveBeenCalledWith(ref, expect.objectContaining({ guest: true, cwd: projectPath }));
  expect(runtime.prepareLaunch).not.toHaveBeenCalled();
  expect(await readdir(attemptOf(session))).toEqual(['own-secrets', 'state']);
  await service.verifyGuest(ref);
});

it.each([['held', 'waits for a decision'], ['queued', 'session limit']])('a trusted guest whose start is %s is refused with its reason and leaves nothing behind', async (outcome, reason) => {
  const deps = {
    check: async () => {}, live: () => false, ready: () => true, stop: async () => {}, reapFailure: () => null, waitUntilReady: async () => {},
    launch: async () => outcome,
  };
  await expect(createGuestSession({ ...choice('here'), label: 'Trusted', prompt: '' }, deps)).rejects.toMatchObject({ data: { reason: expect.stringContaining(reason) } });
  expect((await readMap(projectPath, workId)).sessions).toEqual([]);
  expect(findGuestSession({ projectPath, workId, sessionId: 's-01' })).toBeNull();
});

it('collects only provider keys and tokens of the launch environment for the publish scan', () => {
  expect(trustedSecrets({
    ANTHROPIC_API_KEY: 'sk-synthetic-0123456789abcdef', PARLEY_HOOK_TOKEN: 'hook-synthetic-0123456789', PATH: '/usr/bin:/bin:/usr/local/bin-long-path',
    SHORT_TOKEN: 'short', HOME: '/Users/synthetic-home-folder-long',
  }).sort()).toEqual(['hook-synthetic-0123456789', 'sk-synthetic-0123456789abcdef']);
});
