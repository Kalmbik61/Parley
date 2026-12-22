import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { closeWorkDb, createPendingSession, findGuestSession, readMap, updateMap, viewMap, workPaths } from '@parley/core';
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
import { createGuestSession, restoreConversation, startFreshConversation, type GuestSessionRuntime } from './session.js';
import { trustedSecrets } from './trusted-secrets.js';
import { createTrustedGuestRuntime, routeGuestRuntime } from './trusted-runtime.js';
import { createConsentsService } from '../consents/consents-service.js';

const exec = promisify(execFile);
// Synthetic wiring only: the agent is a stub PTY; no sandbox probe may run for a trusted guest.
let root: string;
let projectPath: string;
let workId: string;
let active: PtyHandle | undefined;
let service: ReturnType<typeof createSessionsService>;
let runtime: GuestSessionRuntime;
let pty: ReturnType<typeof createPtyManager>;
let host: HostContext;

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'guest-trusted-')));
  projectPath = path.join(root, 'folder');
  await mkdir(projectPath);
  await exec('git', ['init', '-q', projectPath]);
  await writeFile(path.join(projectPath, 'note.txt'), 'original\n');
  await exec('git', ['-C', projectPath, 'add', 'note.txt']);
  await exec('git', ['-C', projectPath, '-c', 'user.name=Synthetic', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Synthetic base']);
  vi.stubEnv('PARLEY_HOME', path.join(root, 'home'));
  // Synthetic CLIs only: the tests must not depend on what the machine has installed.
  for (const cli of ['CLAUDE', 'CODEX']) vi.stubEnv(`PARLEY_${cli}_BIN`, process.execPath);
  // Grok is offered only after a version check and one ACP handshake, so its stub answers both.
  const grok = path.join(root, 'grok');
  await writeFile(grok, `#!${process.execPath}
if (process.argv.includes('--version')) console.log('grok 1.0.97 (945b2101f8a1)');
else process.stdin.once('data', () => console.log(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: 1 } })));
`, { mode: 0o700 });
  vi.stubEnv('PARLEY_GROK_BIN', grok);
  vi.stubEnv('PARLEY_SKILL_NAVIGATOR', '0');
  workId = (await createWork(projectPath, { title: 'Synthetic' })).work.id;
  host = { version: 'test', log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }, broadcast: vi.fn(), busy: vi.fn(), onShutdown: vi.fn(), clients: () => [] } as unknown as HostContext;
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
  service = buildService(runtime);
});
afterEach(async () => { closeWorkDb(); vi.restoreAllMocks(); vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); });

/** The sessions service over the given guest runtime and the stub PTY above; `activity` says whether the agent has spoken since its process began. */
function buildService(guestRuntime: GuestSessionRuntime, spoken?: () => string, consents?: SessionsFeedOptions['consents']): ReturnType<typeof createSessionsService> {
  const feed: SessionsFeedOptions = { guestRuntime, ...(consents === undefined ? {} : { consents }), hooks: { url: () => 'http://127.0.0.1:12345/hooks', register: () => 'synthetic-hook-token-0123456789', unregister: vi.fn() },
    // A known Claude version turns the hooks on; the other vendors stay unknown.
    providerVersions: { ready: Promise.resolve(), get: command => command === 'claude' ? '2.1.345' : null, fresh: async command => command === 'claude' ? '2.1.345' : null } };
  const works = { snapshot: () => ({ entries: [], branches: {} }), onChange: () => () => {} } as unknown as WorksService;
  const activity = { markSeen: vi.fn(), get: () => spoken === undefined ? undefined : { activity: { lastEventAt: spoken() } }, logFile: () => undefined, ownLogIndex: () => undefined,
    onChange: () => () => {}, watchOwnRoot: vi.fn(() => vi.fn()) } as unknown as ActivityService;
  return createSessionsService(host, works, pty, activity, feed);
}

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
  // The launch environment carries the hook token of this launch; the file lists it for the publish scan.
  expect((await readFile(path.join(attemptOf(session), 'own-secrets'), 'utf8')).split('\n')).toContain('synthetic-hook-token-0123456789');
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

it.each([['win32', false], ['linux', true]])('a trusted Grok guest on %s is offered: %s', async (platform, available) => {
  const real = process.platform;
  Object.defineProperty(process, 'platform', { value: platform });
  try {
    const result = await service.guestAvailability({ ...choice(), provider: 'grok' });
    expect(result.available).toBe(available);
    if (!available) expect(result).toMatchObject({ reason: 'Guest Chat for Grok is not available on Windows' });
  } finally { Object.defineProperty(process, 'platform', { value: real }); }
});

it('keeps out the secrets of cloud and database variables and of well-known key shapes, and nothing else', () => {
  const secrets = trustedSecrets({
    AWS_SECRET_ACCESS_KEY: 'aws-synthetic-secret-0123456789', AWS_ACCESS_KEY_ID: 'AKIASYNTHETIC012345', STRIPE_SECRET_KEY: 'stripe-synthetic-0123456789',
    DEPLOY_PRIVATE_KEY: 'private-synthetic-0123456789', DATABASE_URL: 'postgres://synthetic-user:synthetic-pass@db.example.test/app',
    SENTRY_DSN: 'https://synthetic-key-0123456789@sentry.example.test/1', CUSTOM_NAME: 'ghp_syntheticSyntheticSynthetic01',
    OTHER_NAME: 'https://user:synthetic-pass@host.example.test/x',
    LANG: 'en_US.UTF-8-synthetic-long', EDITOR: 'a-long-synthetic-editor-name', PUBLIC_URL: 'https://example.test/public-address',
  });
  expect(secrets.sort()).toEqual([
    'AKIASYNTHETIC012345', 'aws-synthetic-secret-0123456789', 'ghp_syntheticSyntheticSynthetic01', 'https://synthetic-key-0123456789@sentry.example.test/1',
    'https://user:synthetic-pass@host.example.test/x', 'postgres://synthetic-user:synthetic-pass@db.example.test/app', 'private-synthetic-0123456789',
    'stripe-synthetic-0123456789',
  ].sort());
});

it('creating a trusted guest passes the real waitUntilReady and invite checks once the ordinary session has spoken', async () => {
  const session = (ref: SessionRef) => viewMap(ref.projectPath, ref.workId, map => map.sessions.find(row => row.id === ref.sessionId));
  let lastEventAt = new Date(0).toISOString();
  const activity = { get: () => ({ activity: { lastEventAt } }), logFile: () => null } as unknown as ActivityService;
  const trusted = createTrustedGuestRuntime({ pty, activity, feed: { subscribe: () => {}, unsubscribe: () => {}, snapshot: async () => ({ items: [] }) } as never,
    sender: async () => ({ inserted: false, submitted: false, reason: 'blocked' }), canDeliver: () => true, session, deliver: () => {} });
  service = buildService(routeGuestRuntime(runtime, trusted, ref => session(ref)?.guestLaunch?.trusted === true), () => lastEventAt);
  // The stub process starts now; the first hook of the ordinary session arrives a moment later.
  setTimeout(() => { lastEventAt = new Date(Date.now() + 60_000).toISOString(); }, 150);
  const ref = await service.createGuest({ ...choice('here'), label: 'Trusted', prompt: '' });
  expect(trusted.isReady(ref)).toBe(true);
  await service.verifyGuest(ref);
  expect((await card(ref)).guestLaunch).toMatchObject({ trusted: true });
});

it('a trusted Codex guest held for the folder trust leaves no consent card behind', async () => {
  const consents = createConsentsService({
    home: path.join(root, 'home'), host: { broadcast: vi.fn(), log: host.log }, trust: { grant: async () => {} },
    continueLaunch: async () => {}, refuseLaunch: async () => {}, isLive: async () => false,
    switchAgent: async () => undefined, tellRequester: async () => {}, noticeFailure: () => {},
  });
  try {
    service = buildService(runtime, undefined, consents);
    await expect(service.createGuest({ projectPath, workId, provider: 'codex', trusted: true, mode: 'here', label: 'Trusted', prompt: '' }))
      .rejects.toMatchObject({ data: { reason: expect.stringContaining('waits for a decision') } });
    expect(consents.list()).toEqual([]);
    expect((await readMap(projectPath, workId)).sessions).toEqual([]);
  } finally { consents.stop(); }
});

it('a restart of a trusted agent held for the folder trust leaves no consent card behind', async () => {
  const consents = createConsentsService({
    home: path.join(root, 'home'), host: { broadcast: vi.fn(), log: host.log }, trust: { grant: async () => {} },
    continueLaunch: async () => {}, refuseLaunch: async () => {}, isLive: async () => false,
    switchAgent: async () => undefined, tellRequester: async () => {}, noticeFailure: () => {},
  });
  try {
    service = buildService(runtime, undefined, consents);
    const ref = await service.createGuest({ ...choice('here'), label: 'Trusted', prompt: '' });
    // The agent is gone, and its next start (Codex in an untrusted folder) waits for a decision.
    await updateMap(projectPath, workId, map => { map.sessions.find(s => s.id === ref.sessionId)!.provider = 'codex'; });
    active = undefined;
    await expect(service.restartGuest(ref)).rejects.toMatchObject({ code: 'conflict' });
    expect(consents.list()).toEqual([]);
  } finally { consents.stop(); }
});

// Every provider keeps its own conversation fields in the session record; a resumed round must use none of them.
const conversations = {
  claude: { providerSessionId: '11111111-1111-4111-8111-111111111111' },
  codex: { providerSessionId: '22222222-2222-4222-8222-222222222222', codexThreadBinding: { threadId: '22222222-2222-4222-8222-222222222222', source: 'mcp' }, codexHistoryThreadId: '22222222-2222-4222-8222-222222222222' },
  kimi: { providerSessionId: 'kimi-old', kimiNativeBinding: { cwd: '/synthetic/old-copy', home: '/synthetic/home' }, kimiTerminal: { archive: '33333333-3333-4333-8333-333333333333', cwd: '/synthetic/old-copy', home: '/synthetic/home' }, kimiChatCheckpoint: { archive: '33333333-3333-4333-8333-333333333333', priorArchive: '44444444-4444-4444-8444-444444444444', cwd: '/synthetic/old-copy', home: '/synthetic/home' } },
  qwen: { providerSessionId: 'qwen-old', qwenTranscript: { path: '/synthetic/old-copy/qwen.jsonl', cwd: '/synthetic/old-copy' } },
  grok: { providerSessionId: 'grok-old', grokBinding: { cwd: '/synthetic/old-copy', home: '/synthetic/home' } },
  opencode: { providerSessionId: 'ses_old' },
} as const;

it.each(Object.entries(conversations))('starts a new %s conversation: its id and bindings go, the old one stays in the history, a failed resume puts them back', async (provider, fields) => {
  const id = await createPendingSession(projectPath, workId, { provider, label: 'Trusted', task: '' });
  const ref = { projectPath, workId, sessionId: id };
  await updateMap(projectPath, workId, map => { Object.assign(map.sessions.find(row => row.id === id)!, fields); });
  const before = await card(ref);
  const saved = await startFreshConversation(ref);
  const row = await card(ref);
  expect(row.providerSessionId).toBeNull();
  for (const key of ['codexThreadBinding', 'codexHistoryThreadId', 'kimiNativeBinding', 'kimiTerminal', 'kimiChatCheckpoint', 'qwenTranscript', 'grokBinding'] as const) expect(row).not.toHaveProperty(key);
  expect(row.previousConversations).toEqual([expect.objectContaining({ provider, providerSessionId: fields.providerSessionId, boundary: 'rotation' })]);
  await restoreConversation(ref, saved);
  expect(await card(ref)).toEqual(before);
});

it('resuming a finished trusted guest launches a new conversation without the owner preparation', async () => {
  const ref = await service.createGuest({ ...choice(), label: 'Trusted', prompt: 'Synthetic owner preparation' });
  const first = vi.mocked(pty.start).mock.calls[0]![1].args;
  expect(first.join('\n')).toContain('Synthetic owner preparation');
  const oldId = (await card(ref)).providerSessionId!;
  expect(first).toContain(oldId);
  const lifecycle = createGuestLifecycle({
    refs: () => [], copyPath: guestCopyPath, cleanup: () => {}, stopWriters: ref => service.stopGuestWriters(ref), interrupt: () => 'not-active', canContinue: () => false,
  });
  await writeFile(path.join((await card(ref)).workspace!.path, 'note.txt'), 'edited\n');
  await lifecycle.finish(ref);
  vi.mocked(pty.start).mockClear();
  await service.resumeGuest(ref);
  const args = vi.mocked(pty.start).mock.calls[0]![1].args;
  expect(args.join('\n')).not.toContain('Synthetic owner preparation');
  expect(args).not.toContain(oldId);
  expect(args).not.toContain('--resume');
  const row = await card(ref);
  expect(row.providerSessionId).not.toBe(oldId);
  expect(row.previousConversations).toEqual([expect.objectContaining({ providerSessionId: oldId, boundary: 'rotation' })]);
});
