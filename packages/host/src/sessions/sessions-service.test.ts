import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  addSession,
  addRoom,
  agentFileText,
  agentsDir,
  findGuestSession,
  applyAgentSwitch,
  buildRoleCatalog,
  codexModelsFile,
  createPendingSession,
  createWork, addBacklogItem, boardTake, workDb, createTask, openTaskProject, readOpenRun, readTask, takeTask,
  createGuestStore,
  registerPreparedGuestSession,
  createWorktree,
  ownDenyRules,
  grantTrust,
  defaultSessionName,
  NEW_LABEL,
  parleyHome,
  plannedWorktree,
  querySpawnLimits,
  readMap,
  readTrialLedger,
  readStoredMap,
  saveConfig,
  setWorkStatus,
  SKILL_MD,
  SYSTEM,
  ENGINE,
  startAttempt,
  transitionSession,
  unresolvedIntents,
  updateMap,
  taskFilesDir,
  workPaths,
} from '@parley/core';
import type { OwnCliAdapter, RoleCatalog, RoomPlan, WorktreeInfo } from '@parley/core';
import { claudeTokenAdapter, clearSecret, codexOwnAdapter, OWN_ENV_ALLOW, PROVIDERS, writeClaudeToken, writeSecret } from '@parley/core';
import { METHODS, type EventData, type EventName, type SessionRef } from '@parley/protocol';
import { createActivityService } from '../activity/activity-service.js';
import type { ActivityService, SessionLive } from '../activity/activity-service.js';
import { createFeedService } from '../feed/feed-service.js';
import type { HostContext } from '../context.js';
import type { ProviderVersions } from '../providers/versions.js';
import { claimCopy, inspectCopy } from '../flow/git.js';
import { createGrokSessions } from '../grok/sessions.js';
import { createPtyManager } from '../pty/pty-manager.js';
import type { PtyManager } from '../pty/pty-manager.js';
import * as scheduledTrust from '../parley-agents/scheduled-session.js';
import { createWorksService } from '../works/works-service.js';
import type { WorksService } from '../works/works-service.js';
import { assistantSessionInput, atPrompt, busyError, createSessionsService, createSwitchLock, OWN_STARTS_STOP_MS, ScheduledBoardStartRefused } from './sessions-service.js';
import { createWorktreesService } from '../worktrees/worktrees-service.js';
import type { SessionsFeedOptions, SessionsService } from './sessions-service.js';
import type { OwnSandboxRun, OwnSandboxRunInput } from '../own-sandbox/run.js';
import { OWN_FIRST_TURN_MS } from '../own-sandbox/run-fault.js';
import { makeCopy } from '../agents-copy/own-copy.js';
import * as guestReaper from '../pty/own-reaper.js';

const STUB = fileURLToPath(new URL('../../test/stub-agent.mjs', import.meta.url));
const QWEN_STUB = fileURLToPath(new URL('../../test/stub-qwen-agent.mjs', import.meta.url));
const runGit = promisify(execFile);

/** Репозиторий с одним коммитом на ветке `main` — общая точка отсчёта тестов worktree. */
async function initGitProject(dir: string): Promise<void> {
  await runGit('git', ['init', '-b', 'main', dir]);
  await runGit('git', ['-C', dir, 'config', 'user.email', 'тест@parley']);
  await runGit('git', ['-C', dir, 'config', 'user.name', 'тест']);
  await writeFile(path.join(dir, 'README.md'), 'старт\n', 'utf8');
  await runGit('git', ['-C', dir, 'add', 'README.md']);
  await runGit('git', ['-C', dir, 'commit', '-m', 'первый']);
}

/**
 * `nudge` — подталкивание для ожидания, которое зависит от fs-наблюдателя: запись карты, сделанная сразу после
 * `works.start()`, уходит раньше, чем наблюдатель проекта включился, и событие теряется (под нагрузкой это
 * случалось). Холостая запись карты раз в секунду даёт сервису новое событие; сам запуск по-прежнему
 * определяется диффом снимков, так что проверяемое поведение то же.
 */
async function waitFor(
  check: () => boolean | Promise<boolean>,
  timeoutMs = 5000,
  nudge?: () => Promise<unknown>,
): Promise<void> {
  const started = Date.now();
  let nudgedAt = started;
  for (;;) {
    if (await check()) return;
    const now = Date.now();
    if (now - started > timeoutMs) throw new Error('не дождались условия');
    if (nudge !== undefined && now - nudgedAt >= 1000) {
      nudgedAt = now;
      await nudge();
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/**
 * Тесты файла ждут настоящий процесс стаба или автозапуск через наблюдатель карт; под нагрузкой машины (полный
 * прогон рядом с другими наборами) пять секунд по умолчанию — и для ожидания условия, и для самого теста — им
 * хватало не всегда. Это верхняя граница, а не пауза: условие проверяется как и прежде и не ослаблено.
 */
const REAL_PROCESS_WAIT_MS = 20_000;
vi.setConfig({ testTimeout: 30_000 });

let broadcasts: Array<{ event: EventName; data: unknown }>;

/** Минимальный `HostContext`: сервису сессий нужны только `log` и `broadcast`. */
function fakeHost(): HostContext {
  return {
    version: '0.0.0',
    startedAt: new Date().toISOString(),
    paths: { dir: '', socket: '', token: '', pid: '', log: '' },
    log: { info: () => {}, warn: () => {}, error: () => {} },
    clients: () => [],
    liveSessions: () => 0,
    broadcast: (event, data) => broadcasts.push({ event, data: data as EventData<EventName> }),
    onShutdown: () => {},
    shutdown: async () => {},
    busy: () => {},
  };
}

/** Заглушка `WorksService`: тестам вне autoLaunch она не нужна — `launch()` читает карту сам. */
function fakeWorks(): WorksService {
  return {
    start: async () => {},
    snapshot: () => ({ entries: [], branches: {} }),
    entry: () => undefined,
    firstReadDone: () => false,
    onChange: () => () => {},
    stop: async () => {},
  };
}

/** Заглушка `ActivityService`: сервису сессий из неё нужен только `markSeen`. */
function fakeActivity(): ActivityService {
  return {
    start: async () => {},
    get: () => undefined,
    markSeen: () => {},
    logFile: () => null,
    onChange: () => () => {},
    watchOwnRoot: () => () => {},
    ownLogIndex: () => undefined,
    stop: async () => {},
  };
}

let project = '';
let extraEnv: string[] = [];
let worksServices: WorksService[] = [];

function setEnv(key: string, value: string): void {
  process.env[key] = value;
  extraEnv.push(key);
}

beforeEach(async () => {
  project = await mkdtemp(path.join(tmpdir(), 'parley-sessions-project-'));
  broadcasts = [];
  // Настоящий бинарь в автотестах не запускается никогда — заглушка стоит
  // под именем claude через тот же оверрайд, что и в проде (`findRunnerBinary`).
  setEnv('PARLEY_CLAUDE_BIN', STUB);
  // Навигатор включён по умолчанию с 2026-10-06: тесты вне его блока проверяют запуск без него, а блок про навигатор
  // включает его сам.
  setEnv('PARLEY_SKILL_NAVIGATOR', '0');
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const key of extraEnv) delete process.env[key];
  extraEnv = [];
  await Promise.all(worksServices.map((service) => service.stop()));
  worksServices = [];
  // Процессы стаба после выхода ещё дописывают карту и журнал; повторы убирают гонку «каталог не пуст».
  await rm(project, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

it.each([true, false])('preserves an unfinished guest result on ordinary close and forced delete (registered: %s)', async registered => {
  const map = await createWork(project, { title: 'Synthetic guest' });
  let sessionId = '';
  await updateMap(project, map.work.id, current => { const session = addSession(current, { provider: 'claude', label: 'Guest', task: '' }); sessionId = session.id; session.guest = { state: 'prepared' }; });
  const target = { projectPath: project, workId: map.work.id, sessionId };
  const ref = registered ? registerPreparedGuestSession(target) : target;
  const pty = createPtyManager(fakeHost());
  const sessions = createSessionsService(fakeHost(), fakeWorks(), pty, fakeActivity());
  await expect(sessions.close(ref)).rejects.toMatchObject({ code: 'conflict' });
  await expect(sessions.delete(ref, true)).rejects.toMatchObject({ code: 'conflict' });
  if ('instanceId' in ref) expect(createGuestStore(ref).state().result.state).toBe('none');
  expect((await readMap(project, map.work.id)).sessions.find(s => s.id === sessionId)?.lifecycle).not.toBe('closed');
});

it('requires a successful fresh guest reaper after a closed checkpoint, even with no live PTY', async () => {
  const map = await createWork(project, { title: 'Synthetic guest' });
  const copyId = 'guest-11111111-1111-1111-1111-111111111111';
  const clone = path.join(workPaths(project, map.work.id).dir, 'agent-copies', copyId, '1', 'clone');
  let sessionId = '';
  await updateMap(project, map.work.id, current => {
    const session = addSession(current, { provider: 'claude', label: 'Guest', task: '' }); sessionId = session.id;
    session.guest = { state: 'prepared' }; session.guestLaunch = { version: 1, copyId, base: 'a'.repeat(40) };
    session.workspace = { kind: 'clone', path: clone, sha: 'a'.repeat(40), branch: `parley/guest/${copyId}` };
  });
  const ref = registerPreparedGuestSession({ projectPath: project, workId: map.work.id, sessionId });
  createGuestStore(ref).beginResultCapture(clone);
  const reaper = vi.spyOn(guestReaper, 'reapOwnSandbox').mockResolvedValue({ ok: false, error: 'Synthetic reap failure' });
  const sessions = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity());
  await expect(sessions.stopGuestWriters(ref)).rejects.toMatchObject({ code: 'conflict' });
  expect(sessions.ownReapFailure(ref)).toBe('Synthetic reap failure');
  reaper.mockResolvedValue({ ok: true, killed: 0, left: 0 });
  await expect(sessions.stopGuestWriters(ref)).resolves.toBeUndefined();
  expect(reaper).toHaveBeenCalledTimes(2);
  expect(sessions.ownReapFailure(ref)).toBeNull();
  const session = (await readMap(project, map.work.id)).sessions.find(s => s.id === sessionId)!;
  expect(session.lifecycle).toBe('pending');
  expect(session.guest).toEqual({ state: 'closed' });
});

it('closes a finished guest card with its preserved result and history', async () => {
  const map = await createWork(project, { title: 'Synthetic guest' });
  const copyId = 'guest-11111111-1111-1111-1111-111111111111';
  const clone = path.join(workPaths(project, map.work.id).dir, 'agent-copies', copyId, '1', 'clone');
  let sessionId = '';
  await updateMap(project, map.work.id, current => {
    const session = addSession(current, { provider: 'claude', label: 'Guest', task: '' }); sessionId = session.id;
    session.guest = { state: 'prepared' }; session.guestLaunch = { version: 1, copyId, base: 'a'.repeat(40) };
    session.workspace = { kind: 'clone', path: clone, sha: 'a'.repeat(40), branch: `parley/guest/${copyId}` };
  });
  const ref = registerPreparedGuestSession({ projectPath: project, workId: map.work.id, sessionId });
  createGuestStore(ref).beginResultCapture(clone);
  const captured = createGuestStore(ref).saveResultCapture('a'.repeat(40));
  createGuestStore(ref).saveResult({ ...captured, state: 'published', branch: 'guest/synthetic-result' });
  createGuestStore(ref).saveResultCleanup('done');
  const sessions = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity());
  await sessions.close(ref);
  const session = (await readMap(project, map.work.id)).sessions.find(s => s.id === sessionId)!;
  expect(session.lifecycle).toBe('closed');
  expect(session.guest).toEqual({ state: 'closed' });
  expect(findGuestSession(ref)).not.toBeNull();
  expect(createGuestStore(ref).state().result).toMatchObject({ state: 'published', branch: 'guest/synthetic-result' });
});

it('закрытие и удаление сессии освобождают её задачи; колонка прежняя', async () => {
  const { id: projectId } = await openTaskProject(workDb(), project);
  workDb().prepare("UPDATE task_projects SET mode = 'db', generation = 1 WHERE id = ?").run(projectId);
  const map = await createWork(project, { title: 'Tasks' });
  const sessions = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity());
  for (const end of ['close', 'delete'] as const) {
    let sessionId = '';
    await updateMap(project, map.work.id, current => { sessionId = addSession(current, { provider: 'claude', label: 'Author', task: '' }).id; });
    const ref = { projectPath: project, workId: map.work.id, sessionId };
    const command = (name: string) => ({ projectId, commandId: `${end}-${name}`, actor: 'human', generation: 1 });
    const { task } = await createTask(workDb(), command('create'), { title: 'Card' });
    await takeTask(workDb(), command('take'), task.id, ref);
    await sessions[end](ref);
    expect(readOpenRun(workDb(), task.id)).toBeNull();
    expect(readTask(workDb(), projectId, task.id)?.column).toBe('in-progress');
  }
});

async function tempArgsFile(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'parley-sessions-args-'));
  return path.join(dir, 'args.json');
}

/** Корень worktree отдельно от `project`: `<root>/<проект>-<хеш6>/…` не должен жить внутри самого репозитория. */
async function tempWorktreeRoot(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), 'parley-sessions-worktrees-'));
}

interface StubArgs {
  argv: string[];
  cwd: string;
  env: {
    PARLEY_WORK_DIR: string | null;
    PARLEY_SESSION_ID: string | null;
    HARNAS_WORK_DIR: string | null;
    HARNAS_SESSION_ID: string | null;
    CLAUDE_CODE_SESSION_ID: string | null;
    PARLEY_HOOK_TOKEN: string | null;
    PARLEY_HOOK_URL: string | null;
    PARLEY_AGENT_TOKEN: string | null;
  };
}

async function readArgs(file: string): Promise<StubArgs> {
  await waitFor(() => existsSync(file), REAL_PROCESS_WAIT_MS);
  return JSON.parse(await readFile(file, 'utf8')) as StubArgs;
}

describe('scheduled session host admission', () => {
  it('keeps the profile out of the public create schema and refuses a forged internal create', async () => {
    const { work } = await createWork(project, { title: 'Timers' });
    const params = { projectPath: project, workId: work.id, provider: 'claude', label: 'Timer', task: 'Check the files', parent: null };
    expect(METHODS['sessions.create'].parse({ ...params, scheduledAgent: true, launchBy: 'board' })).toEqual(params);
    const host = fakeHost();
    const service = createSessionsService(host, fakeWorks(), createPtyManager(host), fakeActivity());
    await expect(service.create({ ...params, scheduledAgent: true })).rejects.toThrow('schedule must start a Parley agent');
    expect((await readMap(project, work.id)).sessions).toEqual([]);
  });

  it.each([
    ['claude', false, false], ['codex', false, false], ['claude', true, false], ['claude', false, true],
  ] as const)('checks %s startup with no consent cards (worktree=%s, cancel during trust=%s)', async (provider, worktree, cancelDuringTrust) => {
    const override = `PARLEY_${provider.toUpperCase()}_BIN`;
    const legacyOverride = `HARNAS_${provider.toUpperCase()}_BIN`;
    const priorOverride = process.env[override];
    const priorLegacyOverride = process.env[legacyOverride];
    delete process.env[override];
    delete process.env[legacyOverride];
    const originalPath = process.env.PATH;
    const home = path.join(project, 'test-home');
    const originalHome = process.env.HOME;
    const originalCodexHome = process.env.CODEX_HOME;
    const treeRoot = path.join(originalHome!, 'schedule-worktrees');
    const bin = path.join(project, 'bin');
    await mkdir(bin);
    await mkdir(home);
    const binary = path.join(bin, provider);
    const argsFile = path.join(project, 'scheduled-args.json');
    await writeFile(binary, `#!/bin/sh
export STUB_ARGS_FILE=${JSON.stringify(argsFile)}
exec ${JSON.stringify(process.execPath)} ${JSON.stringify(STUB)} "$@"
`, { mode: 0o700 });
    process.env.PATH = `${bin}${path.delimiter}${originalPath ?? ''}`;
    process.env.HOME = home;
    process.env.CODEX_HOME = path.join(originalHome!, 'scheduled-codex');
    const host = fakeHost();
    const inspect = vi.fn<NonNullable<SessionsFeedOptions['projectMcp']>['inspect']>(async () => ({
      repo: project, enabled: ['allowed'], disabled: ['denied'],
      undecided: [{ name: 'new-server', command: 'stub', fingerprint: 'new' }], unmanaged: ['invalid'],
      approved: [{ name: 'claude-approved', file: path.join(project, '.mcp.json'), config: { command: 'stub' } }],
    }));
    const request = vi.fn();
    const requestProjectMcp = vi.fn();
    const pty = createPtyManager(host);
    const spawn = vi.spyOn(pty, 'start');
    const register = vi.fn(() => 'test-agent-channel');
    const stateFile = path.join(home, '.claude.json');
    let loseTrustAtSpawn = false;
    let timerAllowed = true;
    const cancel = vi.fn();
    const service = createSessionsService(host, fakeWorks(), pty, fakeActivity(), {
      consents: { request, requestProjectMcp }, projectMcp: { inspect },
      agent: { url: () => 'http://127.0.0.1:12345/agent', register, unregister: vi.fn() },
      spawnLimits: async () => {
        if (loseTrustAtSpawn) await rm(stateFile);
        return querySpawnLimits();
      },
      scheduledBoardStart: {
        allowed: async (_ref, profile) => timerAllowed && profile?.agent === 'scheduled' && profile.provider === provider,
        cancel,
      },
      providerVersions: {
        ready: Promise.resolve(), get: () => provider === 'claude' ? '2.1.345' : '0.177.1',
        fresh: async () => provider === 'claude' ? '2.1.345' : '0.177.1',
      },
    });
    try {
      const cwd = await realpath(project);
      const state = {
        projects: { [worktree ? path.dirname(cwd) : cwd]: { hasTrustDialogAccepted: true } },
        mcpServers: { 'native-server': { command: 'stub-native-server' } },
      };
      const profile = JSON.stringify(state);
      await writeFile(stateFile, profile);
      await mkdir(agentsDir(parleyHome()), { recursive: true });
      await writeFile(path.join(agentsDir(parleyHome()), 'scheduled.md'), agentFileText({
        name: 'Scheduled', description: 'Checks files', tools: [], instructions: 'Check the files.', mode: 'session',
      }));
      if (worktree) {
        await initGitProject(project);
        await saveConfig({ worktreeRoot: treeRoot });
      }
      const { work } = await createWork(project, { title: 'Timers' });
      const input = {
        projectPath: project, workId: work.id, provider, label: 'Timer', task: 'Check the files', parent: null,
        launchBy: 'board', deferLaunch: true, scheduledAgent: true, worktree, role: { source: 'parley', name: 'scheduled' },
      } as const;
      if (provider === 'codex') {
        await expect(service.create(input)).rejects.toThrow('Trust the project folder in Parley');
        expect((await readMap(project, work.id)).sessions).toEqual([]);
        await grantTrust(project, 'window');
      }
      if (worktree) {
        await expect(service.create(input)).rejects.toThrow('Trust the project folder in Parley or in this Claude Code profile');
        expect((await readMap(project, work.id)).sessions).toEqual([]);
        await grantTrust(project, 'window');
      }
      const ref = await service.create(input);
      try {
        expect((await readMap(project, work.id)).sessions[0]).toMatchObject({ origin: 'board', scheduledAgent: true });
        expect(await readFile(stateFile, 'utf8')).toBe(profile);
        if (cancelDuringTrust) {
          const checkTrust = scheduledTrust.scheduledLaunchTrust;
          vi.spyOn(scheduledTrust, 'scheduledLaunchTrust').mockImplementation(async (...args) => {
            const trust = await checkTrust(...args);
            if (args[4] !== undefined) timerAllowed = false;
            return trust;
          });
          spawn.mockImplementationOnce(() => { throw new Error('spawn after cancellation'); });
          await expect(service.launch(ref, 'launch', { by: 'board' })).rejects.toBeInstanceOf(ScheduledBoardStartRefused);
          expect(timerAllowed).toBe(false);
          expect(cancel).toHaveBeenCalledWith(ref, undefined);
          expect(spawn).not.toHaveBeenCalled();
          expect(request).not.toHaveBeenCalled();
          return;
        }
        expect(await service.launch(ref, 'launch', { by: 'board' })).toBe('started');
        const args = await readArgs(argsFile);
        expect(spawn.mock.lastCall?.[1].env?.CODEX_HOME).toBe(process.env.CODEX_HOME);
        expect(register.mock.calls).toEqual([[ref]]);
        if (provider === 'claude') {
          expect(inspect).toHaveBeenCalledOnce();
          expect(inspect.mock.lastCall?.[1]).toEqual({ configDir: undefined, includeApproved: true });
          expect(await realpath(inspect.mock.lastCall![0])).toBe(args.cwd);
          const settingsFile = args.argv[args.argv.indexOf('--settings') + 1]!;
          const settings = JSON.parse(await readFile(settingsFile, 'utf8'));
          expect(settings).toMatchObject({
            enabledMcpjsonServers: ['allowed'], disabledMcpjsonServers: ['denied', 'new-server', 'invalid'],
            permissions: { allow: expect.arrayContaining(['mcp__native-server__*', 'mcp__allowed__*', 'mcp__claude-approved__*']) },
          });
          expect(settings.permissions.allow).not.toContain('mcp__new-server__*');
          expect(settings.permissions.allow).not.toContain('mcp__denied__*');
        } else {
          expect(inspect).not.toHaveBeenCalled();
        }
        expect(requestProjectMcp).not.toHaveBeenCalled();
        expect(request).not.toHaveBeenCalled();
        if (worktree) {
          expect(JSON.parse(await readFile(stateFile, 'utf8'))).toEqual({
            ...state, projects: { ...state.projects, [cwd]: { hasTrustDialogAccepted: true } },
          });
          expect(args.cwd.startsWith(`${await realpath(treeRoot)}${path.sep}`)).toBe(true);
          await service.stop(ref);
          loseTrustAtSpawn = true;
          await expect(service.launch(ref, 'resume')).rejects.toThrow('could not confirm project folder trust');
          expect(await readFile(stateFile, 'utf8').catch(() => null)).toBeNull();
          loseTrustAtSpawn = false;
          await writeFile(stateFile, profile);
          const sibling = path.join(treeRoot, 'sibling');
          await runGit('git', ['-C', project, 'worktree', 'add', '-b', 'other', sibling]);
          const redirect = path.join(treeRoot, 'redirect');
          await symlink(sibling, redirect);
          await updateMap(project, work.id, (map) => { map.sessions[0]!.worktree!.path = redirect; });
          await expect(service.launch(ref, 'resume')).rejects.toThrow('could not be verified as a Git worktree');
          await updateMap(project, work.id, (map) => { map.sessions[0]!.worktree!.path = sibling; });
          await expect(service.launch(ref, 'resume')).rejects.toThrow('could not be verified as a Git worktree');
          expect(spawn).toHaveBeenCalledOnce();
          expect(existsSync(path.join(sibling, '.claude', 'skills'))).toBe(false);
        } else {
          expect(await readFile(stateFile, 'utf8')).toBe(profile);
        }
      } finally {
        await service.stop(ref);
      }
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
      if (originalHome === undefined) delete process.env.HOME;
      else process.env.HOME = originalHome;
      if (originalCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = originalCodexHome;
      if (priorOverride !== undefined) process.env[override] = priorOverride;
      if (priorLegacyOverride !== undefined) process.env[legacyOverride] = priorLegacyOverride;
      if (worktree) await rm(treeRoot, { recursive: true, force: true });
    }
  });

  it('refuses legacy scheduled sessions on resume before opening an approval card', async () => {
    const { work } = await createWork(project, { title: 'Timers' });
    const sessionId = await createPendingSession(project, work.id, {
      origin: 'board', provider: 'claude', label: 'Legacy', task: 'Check the files',
    });
    const ref = { projectPath: project, workId: work.id, sessionId };
    const request = vi.fn();
    const host = fakeHost();
    const service = createSessionsService(host, fakeWorks(), createPtyManager(host), fakeActivity(), {
      consents: { request }, legacyScheduledSession: candidate => candidate.sessionId === sessionId,
    });
    await expect(service.launch(ref, 'resume')).rejects.toThrow('no verified full-access consent');
    expect(request).not.toHaveBeenCalled();
  });
});

describe('Git connectivity after worktree sessions', () => {
  async function fixture(provider = 'codex', role = 'executor', withWorktree = true) {
    await initGitProject(project);
    const { work } = await createWork(project, { title: 'Git connectivity' });
    const sessionId = await createPendingSession(project, work.id, { provider, label: '', task: '', role: { source: 'builtin', name: role } });
    const ref = { projectPath: project, workId: work.id, sessionId };
    const info = plannedWorktree(project, work.id, sessionId, 'main', path.join(project, 'worktrees'));
    if (withWorktree) {
      await createWorktree(project, info);
      info.createdAt = new Date().toISOString();
      await updateMap(project, work.id, map => { map.sessions[0]!.worktree = info; });
    }
    return { ref, info };
  }

  async function withGitStub(info: WorktreeInfo, code: number, task: (marker: string) => Promise<void>) {
    const binary = (await runGit('which', ['git'])).stdout.trim();
    const dir = path.join(project, 'git-bin'); await mkdir(dir);
    const marker = path.join(project, 'fsck.jsonl');
    const stub = path.join(dir, 'git');
    await writeFile(stub, `#!/usr/bin/env node\nconst fs=require('node:fs');const cp=require('node:child_process');const args=process.argv.slice(2);if(args.includes('fsck')){fs.appendFileSync(${JSON.stringify(marker)},JSON.stringify({args,worktreeExists:fs.existsSync(${JSON.stringify(info.path)})})+'\\n');process.exit(${code});}const r=cp.spawnSync(${JSON.stringify(binary)},args,{stdio:'inherit'});process.exit(r.status??1);\n`);
    await chmod(stub, 0o755);
    const original = process.env.PATH;
    process.env.PATH = `${dir}${path.delimiter}${original ?? ''}`;
    try { await task(marker); } finally { process.env.PATH = original; }
  }

  function lifecyclePty(active: boolean): PtyManager {
    let exit: (ref: SessionRef, result: { exitCode: number }) => void;
    return {
      on(event: string, listener: typeof exit) { if (event === 'exit') exit = listener; return () => {}; },
      start(ref: SessionRef, launch: { provider: string }) {
        active = true;
        return { ref, pid: process.pid, startedAt: Date.now(), cols: 120, rows: 40, provider: launch.provider,
          hasDraft: () => false, bracketedPaste: () => false };
      },
      get: () => active ? {} : undefined,
      stop: async (ref: SessionRef) => { active = false; const result = { exitCode: 0 }; exit(ref, result); return result; },
    } as unknown as PtyManager;
  }

  it.each([['exit', 0], ['exit', 1], ['natural-exit', 0], ['natural-exit', 1], ['delete', 0], ['delete', 1], ['discard', 0], ['discard', 1]] as const)('%s waits for Git fsck and warns only on failure (%s)', async (action, code) => {
    const { ref, info } = await fixture();
    await withGitStub(info, code, async marker => {
      const host = fakeHost(); const warning = vi.spyOn(host.log, 'warn');
      const pty = lifecyclePty(action !== 'delete' && action !== 'discard');
      const sessions = createSessionsService(host, fakeWorks(), pty, fakeActivity());
      if (action === 'natural-exit') { await pty.stop(ref); await sessions.stop(ref); }
      else if (action === 'exit') await sessions.stop(ref);
      else if (action === 'discard') await createWorktreesService(sessions).discard(ref, true);
      else await sessions.delete(ref, true);
      const calls = (await readFile(marker, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
      expect(calls).toHaveLength(1);
      expect(calls[0].args).toEqual(expect.arrayContaining(['fsck', '--connectivity-only']));
      expect(calls[0].worktreeExists).toBe(action !== 'delete' && action !== 'discard');
      const notices = broadcasts.filter(item => item.event === 'host.notice' && (item.data as { kind: string }).kind === 'git-connectivity-failed');
      expect(notices).toHaveLength(code === 0 ? 0 : 1);
      expect(warning.mock.calls.some(([message]) => message === 'Git connectivity check failed')).toBe(code !== 0);
    });
  });

  it.each([['claude', 'executor', true], ['codex', 'executor', false]] as const)('leaves %s/%s worktree=%s unchanged', async (provider, role, withWorktree) => {
    const { ref, info } = await fixture(provider, role, withWorktree);
    await withGitStub(info, 1, async marker => {
      const sessions = createSessionsService(fakeHost(), fakeWorks(), lifecyclePty(true), fakeActivity());
      await sessions.stop(ref);
      expect(existsSync(marker)).toBe(false);
      expect(broadcasts.some(item => item.event === 'host.notice')).toBe(false);
    });
  });

  it.each([['exit', false], ['delete', false], ['exit', true]] as const)('uses the issued native-role grant after %s (initial readOnly=%s)', async (action, initiallyReadOnly) => {
    const { ref, info } = await fixture();
    setEnv('PARLEY_CODEX_BIN', STUB);
    await saveConfig({ codexWriteApprovals: 'terminal' });
    await updateMap(project, ref.workId, map => { map.sessions[0]!.role = { source: 'codex', name: 'changing' }; });
    let readOnly = initiallyReadOnly;
    const roleCatalog = async (): Promise<RoleCatalog> => ({ roles: [{ id: 'codex:changing', source: 'codex', provider: 'codex', name: 'Changing', description: '', path: '/fixture.toml', prompt: 'Role', readOnly, sandboxMode: readOnly ? 'read-only' : 'workspace-write' }], diagnostics: [], partial: false });
    await withGitStub(info, 1, async marker => {
      const sessions = createSessionsService(fakeHost(), fakeWorks(), lifecyclePty(false), fakeActivity(), { roleCatalog });
      expect(await sessions.launch(ref, 'launch')).toBe('started');
      readOnly = true;
      if (action === 'exit') await sessions.stop(ref);
      else await sessions.delete(ref, true);
      expect(existsSync(marker)).toBe(!initiallyReadOnly);
      if (!initiallyReadOnly) {
        const calls = (await readFile(marker, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
        expect(calls.at(-1).worktreeExists).toBe(action === 'exit');
        expect(broadcasts.some(item => item.event === 'host.notice' && (item.data as { kind: string }).kind === 'git-connectivity-failed')).toBe(true);
      }
    });
  });

  it('checks historical worktree grants conservatively after host restart, including current read-only roles', async () => {
    const { ref, info } = await fixture('codex', 'critic');
    await withGitStub(info, 1, async marker => {
      const sessions = createSessionsService(fakeHost(), fakeWorks(), lifecyclePty(false), fakeActivity());
      await createWorktreesService(sessions).discard(ref, true);
      const calls = (await readFile(marker, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
      expect(calls).toHaveLength(1);
      expect(calls[0].worktreeExists).toBe(false);
    });
  });
});

describe('create() + launch(): argv и окружение процесса', () => {
  it('журнал задач: взятая карточка получает отрезок на запуске, остановка его закрывает', async () => {
    setEnv('PARLEY_HOME', path.join(project, 'home'));
    const work = await createWork(project, { title: 'Работа', goal: '' });
    const service = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity());
    let sessionId = '';
    await updateMap(project, work.work.id, map => { sessionId = addSession(map, { provider: 'claude', label: 'one', task: 'x', parent: null }).id; });
    await addBacklogItem(project, { title: 'One' });
    await boardTake(project, 'b-001', `${work.work.id}/${sessionId}`);
    const ref = { projectPath: project, workId: work.work.id, sessionId };

    await service.launch(ref, 'launch');
    await service.stop(ref);

    expect(workDb().prepare("SELECT kind FROM task_events WHERE kind LIKE 'attempt-%' ORDER BY seq").all())
      .toEqual([{ kind: 'attempt-started' }, { kind: 'attempt-ended' }]);
  });

  it('сессия с задачей: settings/mcp-config/append-system-prompt есть, бриф — последним аргументом, канала нет', async () => {
    const work = await createWork(project, { title: 'Работа', goal: '' });
    const argsFile = await tempArgsFile();
    setEnv('STUB_ARGS_FILE', argsFile);

    const service = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity());
    const ref = await service.create({
      projectPath: project,
      workId: work.work.id,
      provider: 'claude',
      label: 'бэкенд',
      task: 'сделай штуку',
      parent: null,
    });

    const args = await readArgs(argsFile);
    expect(args.argv).toContain('--mcp-config');
    expect(args.argv).toContain('--append-system-prompt');
    const settingsIndex = args.argv.indexOf('--settings');
    expect(settingsIndex).toBeGreaterThan(-1);
    expect(args.argv[settingsIndex + 1]).toContain('settings.json');
    // Флаг канала звонка хост не передаёт никогда (спека 4.2, юридическая
    // граница) — сам текст флага в исходниках хоста не пишем даже в тесте,
    // приёмка куска ищет его строку.
    expect(args.argv.some((arg) => arg.startsWith('--dangerously'))).toBe(false);

    const briefFile = path.join(workPaths(project, work.work.id).briefs, `${ref.sessionId}.md`);
    const brief = await readFile(briefFile, 'utf8');
    expect(args.argv[args.argv.length - 1]).toBe(brief);

    await service.stop(ref);
  });

  it('окружение процесса: оба набора PARLEY_* и HARNAS_* (R3) есть, CLAUDE_CODE_SESSION_ID — нет, даже если задан у хоста', async () => {
    const work = await createWork(project, { title: 'Работа', goal: '' });
    const argsFile = await tempArgsFile();
    setEnv('STUB_ARGS_FILE', argsFile);
    // Метка родительской сессии Claude Code, унаследованная хостом от своего
    // логина — `agentEnv` (П0) обязана её вырезать.
    setEnv('CLAUDE_CODE_SESSION_ID', 'чужая-родительская-сессия');

    const service = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity());
    const ref = await service.create({
      projectPath: project,
      workId: work.work.id,
      provider: 'claude',
      label: 'бэкенд',
      task: 'сделай штуку',
      parent: null,
    });

    const args = await readArgs(argsFile);
    expect(args.env.PARLEY_WORK_DIR).toBe(workPaths(project, work.work.id).dir);
    expect(args.env.PARLEY_SESSION_ID).toBe(ref.sessionId);
    // Прежние имена — для старых скриптов и сборок: значения те же.
    expect(args.env.HARNAS_WORK_DIR).toBe(workPaths(project, work.work.id).dir);
    expect(args.env.HARNAS_SESSION_ID).toBe(ref.sessionId);
    expect(args.env.CLAUDE_CODE_SESSION_ID).toBeNull();

    await service.stop(ref);
  });

  it('быстрая сессия (без задачи и родителя): промпта в argv нет', async () => {
    const work = await createWork(project, { title: 'Работа', goal: '' });
    const argsFile = await tempArgsFile();
    setEnv('STUB_ARGS_FILE', argsFile);

    const service = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity());
    const ref = await service.create({
      projectPath: project,
      workId: work.work.id,
      provider: 'claude',
      label: NEW_LABEL,
      task: '',
      parent: null,
    });

    const args = await readArgs(argsFile);
    // Системная вставка — последняя пара флаг+значение: следом ничего не идёт,
    // значит стартового промпта в команде нет вовсе.
    expect(args.argv[args.argv.length - 2]).toBe('--append-system-prompt');

    await service.stop(ref);
  });

  it('быстрая сессия сохраняет ярлык из диалога; пустой ярлык оставляет имя по умолчанию по номеру', async () => {
    const work = await createWork(project, { title: 'Работа', goal: '' });
    setEnv('STUB_ARGS_FILE', await tempArgsFile());

    const service = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity());
    const named = await service.create({
      projectPath: project,
      workId: work.work.id,
      provider: 'claude',
      label: '  бэкенд ',
      task: '',
      parent: null,
    });
    const unnamed = await service.create({
      projectPath: project,
      workId: work.work.id,
      provider: 'claude',
      label: '',
      task: '',
      parent: null,
    });

    const map = await readMap(project, work.work.id);
    expect(map.sessions.find((s) => s.id === named.sessionId)?.label).toBe('бэкенд');
    expect(map.sessions.find((s) => s.id === unnamed.sessionId)?.label).toBe(defaultSessionName(unnamed.sessionId));

    await service.stop(named);
    await service.stop(unnamed);
  });
});

describe('create(): модель и усилие из диалога (дизайн комнат, 3.2)', () => {
  /** Запускает сессию провайдера и отдаёт argv стаба; `task: ''` — тихий старт, как у комнат. */
  async function launched(
    provider: string,
    choice: { model?: string; effort?: string },
    task = '',
  ): Promise<string[]> {
    const work = await createWork(project, { title: 'Работа', goal: '' });
    const argsFile = await tempArgsFile();
    setEnv('STUB_ARGS_FILE', argsFile);
    const service = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity());
    const ref = await service.create({
      projectPath: project,
      workId: work.work.id,
      provider,
      label: '',
      task,
      parent: null,
      ...choice,
    });
    const { argv } = await readArgs(argsFile);
    await service.stop(ref);
    return argv;
  }

  it('claude: --model и --effort доезжают до команды', async () => {
    const argv = await launched('claude', { model: 'opus', effort: 'high' });

    expect(argv[argv.indexOf('--model') + 1]).toBe('opus');
    expect(argv[argv.indexOf('--effort') + 1]).toBe('high');
  });

  it('claude с задачей: бриф по-прежнему последним аргументом, флаги перед ним', async () => {
    const argv = await launched('claude', { model: 'sonnet', effort: 'low' }, 'сделай штуку');

    expect(argv[argv.indexOf('--model') + 1]).toBe('sonnet');
    expect(argv[argv.indexOf('--effort') + 1]).toBe('low');
    expect(argv.at(-1)).toContain('сделай штуку');
  });

  it('без выбора флагов нет: сессия живёт на модели и усилии по умолчанию', async () => {
    const argv = await launched('claude', {});

    expect(argv).not.toContain('--model');
    expect(argv).not.toContain('--effort');
  });

  it('codex: --model и -c model_reasoning_effort в аргументах', async () => {
    setEnv('PARLEY_CODEX_BIN', STUB);
    const argv = await launched('codex', { model: 'gpt-6.1-sol', effort: 'medium' });

    expect(argv[argv.indexOf('--model') + 1]).toBe('gpt-6.1-sol');
    expect(argv).toContain('model_reasoning_effort="medium"');
  });

  it('codex: итоговые флаги запуска — свои настройки харнесса, без обходов; доверенный проект получает projects', async () => {
    setEnv('PARLEY_CODEX_BIN', STUB);
    // Доверие записано в `trust.json` домашней папки теста: сессия в нём стартует без экрана доверия Codex.
    setEnv('PARLEY_HOME', await mkdtemp(path.join(tmpdir(), 'parley-sessions-home-')));
    await grantTrust(project, 'window');
    const argv = await launched('codex', {});

    // Не считая бинаря и скрипта заглушки: то, что получил бы настоящий codex.
    const args = argv.slice(2);
    // Флага `-a on-request` больше нет: политика одобрений приходит ключами `-c` (`approval_policy`).
    expect(args[0]).toBe('--no-daemon');
    expect(args).not.toContain('-a');
    const overrides = args.flatMap((arg, index) => (args[index - 1] === '-c' ? [arg] : []));
    expect(overrides.map((override) => override.split('=')[0])).toEqual([
      'mcp_servers.parley',
      'developer_instructions',
      'sandbox_mode',
      'approval_policy',
      'projects',
      'project_doc_fallback_filenames',
      'tui.terminal_title',
      'tui.notifications',
      'tui.notification_method',
      'tui.notification_condition',
      'check_for_update_on_startup',
    ]);
    // Ключ доверия — realpath проекта (на macOS `/var` и `/private/var` — одна папка).
    expect(overrides.find((override) => override.startsWith('projects='))).toContain(await realpath(project));
    expect(args.join(' ')).not.toMatch(/never|dangerous|yolo|full-auto|danger-full|hooks/);
  });

  it('процесс стартует с provider из карты: codex — для разбора терминала, claude — без него', async () => {
    setEnv('PARLEY_CODEX_BIN', STUB);
    setEnv('STUB_ARGS_FILE', await tempArgsFile());
    const work = await createWork(project, { title: 'Работа', goal: '' });
    const pty = createPtyManager(fakeHost());
    const service = createSessionsService(fakeHost(), fakeWorks(), pty, fakeActivity());
    const create = (provider: string) =>
      service.create({ projectPath: project, workId: work.work.id, provider, label: '', task: '', parent: null });

    const codex = await create('codex');
    const claude = await create('claude');
    expect(pty.get(codex)?.provider).toBe('codex');
    expect(pty.get(claude)?.provider).toBe('claude');

    await service.stop(codex);
    await service.stop(claude);
  });

  it('claude: значение списка со скобками доезжает до команды как есть, одним аргументом', async () => {
    const argv = await launched('claude', { model: 'sonnet[1m]' });

    expect(argv[argv.indexOf('--model') + 1]).toBe('sonnet[1m]');
  });

  it('пустая model — «по умолчанию»: флага нет, как без выбора', async () => {
    const argv = await launched('claude', { model: '', effort: 'low' });

    expect(argv).not.toContain('--model');
    // Усилие — отдельный выбор и от пустой модели не зависит.
    expect(argv[argv.indexOf('--effort') + 1]).toBe('low');
  });

  it('модель не из списка провайдера — bad_request: процесс не запускается, записей в карте не появляется', async () => {
    const work = await createWork(project, { title: 'Работа', goal: '' });
    const argsFile = await tempArgsFile();
    setEnv('STUB_ARGS_FILE', argsFile);
    setEnv('PARLEY_CODEX_BIN', STUB);
    const service = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity());
    const worksDir = path.join(project, '.parley', 'works');
    const worksBefore = await readdir(worksDir);

    const create = (workId: string | null, provider: string, task: string, model: string) =>
      service.create({ projectPath: project, workId, provider, label: '', task, parent: null, model });
    // Все три пути создания: тихий старт, сессия с задачей (`pending`) и новая работа под быструю сессию.
    // Каждый вызов — уже под `rejects`: промис, созданный заранее, отклоняется, пока цикл ждёт
    // предыдущий, и vitest считает отказ необработанным (CI на медленном раннере).
    for (const attempt of [
      () => create(work.work.id, 'claude', '', 'gpt-6-sol'),
      () => create(work.work.id, 'claude', 'сделай штуку', 'sonnet[1M]'),
      () => create(null, 'codex', '', 'opus'),
    ]) {
      await expect(attempt()).rejects.toMatchObject({ name: 'HostError', code: 'bad_request' });
    }

    expect(existsSync(argsFile)).toBe(false);
    expect((await readMap(project, work.work.id)).sessions).toEqual([]);
    // Отказ раньше первой записи: новой работы под `workId: null` тоже не завели.
    expect(await readdir(worksDir)).toEqual(worksBefore);
  });

  describe('свои списки моделей из providers.json', () => {
    /** Свой дом харнесса с `providers.json`: реестр читается оттуда же, откуда и хост в бою. */
    async function withProviders(data: unknown): Promise<void> {
      const home = path.join(project, 'свой-дом-харнесса');
      await mkdir(home, { recursive: true });
      await writeFile(path.join(home, 'providers.json'), JSON.stringify(data), 'utf8');
      setEnv('PARLEY_HOME', home);
    }

    it('модель из своего списка доезжает до команды, а из встроенного, которого в нём нет, — bad_request', async () => {
      await withProviders({ claude: { models: [{ id: 'my-new-model', label: 'Моя новая' }] } });

      const argv = await launched('claude', { model: 'my-new-model' });
      expect(argv[argv.indexOf('--model') + 1]).toBe('my-new-model');
      await expect(launched('claude', { model: 'opus' })).rejects.toMatchObject({ code: 'bad_request' });
    });

    it('провайдер без списка — прежнее правило: любое значение идёт в команду, где шаблон принимает {model}', async () => {
      await withProviders({
        smart: { badge: 'Smart', command: 'smart', args: ['--m', '{model}', '{prompt}'] },
      });
      setEnv('PARLEY_SMART_BIN', STUB);

      const argv = await launched('smart', { model: 'что-то-своё' });
      expect(argv[argv.indexOf('--m') + 1]).toBe('что-то-своё');
    });
  });

  it('GLM rejects an unsupported model before launch', async () => {
    await expect(launched('glm', { model: 'glm-4', effort: 'high' })).rejects.toThrow();
  });

  it('уровень сверх прежних трёх доезжает до команды: claude --effort xhigh', async () => {
    const argv = await launched('claude', { model: 'opus', effort: 'xhigh' });

    expect(argv[argv.indexOf('--effort') + 1]).toBe('xhigh');
  });

  it('codex с каталогом из файла хоста: модель и уровень из каталога CLI доезжают до команды', async () => {
    setEnv('PARLEY_CODEX_BIN', STUB);
    // Свой дом: файл каталога не должен достаться другим тестам процесса.
    const home = await mkdtemp(path.join(tmpdir(), 'parley-sessions-home-'));
    setEnv('PARLEY_HOME', home);
    try {
      const models = [{ id: 'gpt-7-nova', label: 'GPT-7-Nova', efforts: [{ id: 'ultra', label: 'Ultra' }] }];
      await writeFile(codexModelsFile(), JSON.stringify({ fetchedAt: '2026-10-06T10:00:00.000Z', models }), 'utf8');

      const argv = await launched('codex', { model: 'gpt-7-nova', effort: 'ultra' });

      expect(argv[argv.indexOf('--model') + 1]).toBe('gpt-7-nova');
      expect(argv).toContain('model_reasoning_effort="ultra"');
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it('все пути создания пишут разрешённые model и effort в запись сессии (спека нормалайзера, 5.5); без выбора полей нет', async () => {
    const work = await createWork(project, { title: 'Работа', goal: '' });
    setEnv('STUB_ARGS_FILE', await tempArgsFile());
    const service = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity());
    const base = { projectPath: project, provider: 'claude', label: '' };
    const choice = { model: 'opus', effort: 'xhigh' };

    // Тихий старт, новая работа под быструю сессию, `pending` с задачей.
    const refs = [
      await service.create({ ...base, workId: work.work.id, task: '', parent: null, ...choice }),
      await service.create({ ...base, workId: null, task: '', parent: null, ...choice }),
      await service.create({ ...base, workId: work.work.id, task: 'сделай штуку', parent: null, ...choice }),
    ];
    for (const ref of refs) {
      const map = await readMap(ref.projectPath, ref.workId);
      expect(map.sessions.find((candidate) => candidate.id === ref.sessionId), ref.sessionId).toMatchObject(choice);
      await service.stop(ref);
    }

    const plain = await service.create({ ...base, workId: work.work.id, task: '', parent: null });
    const session = (await readMap(project, work.work.id)).sessions.find((candidate) => candidate.id === plain.sessionId);
    expect(session).toBeDefined();
    expect(Object.keys(session ?? {})).not.toContain('model');
    expect(Object.keys(session ?? {})).not.toContain('effort');
    await service.stop(plain);
  });

  it('пара не из каталога — bad_request до первой записи: ни сессии, ни процесса', async () => {
    const work = await createWork(project, { title: 'Работа', goal: '' });
    const argsFile = await tempArgsFile();
    setEnv('STUB_ARGS_FILE', argsFile);
    const service = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity());
    const create = (task: string, choice: { model?: string; effort: string }) =>
      service.create({ projectPath: project, workId: work.work.id, provider: 'claude', label: '', task, parent: null, ...choice });

    await expect(create('', { model: 'haiku', effort: 'high' })).rejects.toThrow(/haiku has no effort levels/);
    await expect(create('сделай штуку', { model: 'opus', effort: 'ultra' })).rejects.toThrow(/ultra is not a level of opus/);
    await expect(create('', { effort: 'ultra' })).rejects.toMatchObject({ name: 'HostError', code: 'bad_request' });

    expect(existsSync(argsFile)).toBe(false);
    expect((await readMap(project, work.work.id)).sessions).toEqual([]);
  });

  it('неизвестный провайдер — bad_request называет его и каталог get_map {field: "providers"}; записей и процесса нет', async () => {
    const work = await createWork(project, { title: 'Работа', goal: '' });
    const argsFile = await tempArgsFile();
    setEnv('STUB_ARGS_FILE', argsFile);
    const service = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity());
    const message = 'unknown provider gone; see get_map {field: "providers"}';

    // Создание: агент назвал провайдера по старой привычке.
    await expect(
      service.create({ projectPath: project, workId: work.work.id, provider: 'gone', label: '', task: 'сделай штуку', parent: null }),
    ).rejects.toMatchObject({ name: 'HostError', code: 'bad_request', message });
    // Запуск уже записанной сессии, чьего провайдера в реестре больше нет.
    const sessionId = await createPendingSession(project, work.work.id, { provider: 'gone', label: '', task: '' });
    await expect(service.launch({ projectPath: project, workId: work.work.id, sessionId }, 'launch')).rejects.toMatchObject({
      name: 'HostError',
      code: 'conflict',
      message: 'gone is not in Parley: continue the session on another provider',
    });

    expect(existsSync(argsFile)).toBe(false);
    expect((await readMap(project, work.work.id)).sessions.map((session) => session.id)).toEqual([sessionId]);
  });

  it.each(['constructor', 'toString', '__proto__'])(
    'имя из прототипа Object «%s» — тот же bad_request «неизвестный провайдер», не внутренняя ошибка',
    async (name) => {
      const work = await createWork(project, { title: 'Работа', goal: '' });
      const argsFile = await tempArgsFile();
      setEnv('STUB_ARGS_FILE', argsFile);
      const service = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity());

      await expect(
        service.create({ projectPath: project, workId: work.work.id, provider: name, label: '', task: 'сделай штуку', parent: null }),
      ).rejects.toMatchObject({
        name: 'HostError',
        code: 'bad_request',
        message: `unknown provider ${name}; see get_map {field: "providers"}`,
      });
      expect(existsSync(argsFile)).toBe(false);
      expect((await readMap(project, work.work.id)).sessions).toEqual([]);
    },
  );
});

describe('create(): карта после старта', () => {
  it('active, pid стаба, launchedBy host, providerSessionId — uuid из --session-id', async () => {
    const work = await createWork(project, { title: 'Работа', goal: '' });
    const argsFile = await tempArgsFile();
    setEnv('STUB_ARGS_FILE', argsFile);

    const service = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity());
    const ref = await service.create({
      projectPath: project,
      workId: work.work.id,
      provider: 'claude',
      label: 'бэкенд',
      task: 'сделай штуку',
      parent: null,
    });

    const args = await readArgs(argsFile);
    const uuidIndex = args.argv.indexOf('--session-id');
    const uuid = args.argv[uuidIndex + 1];

    const map = await readMap(project, work.work.id);
    const session = map.sessions.find((candidate) => candidate.id === ref.sessionId);
    expect(session?.lifecycle).toBe('active');
    expect(session?.launchedBy).toBe('host');
    expect(session?.pid).toBeGreaterThan(0);
    expect(session?.providerSessionId).toBe(uuid);

    await service.stop(ref);
  });
});

describe('время шагов в логе хоста', () => {
  it('create() пишет время шагов создания и запуска', async () => {
    const work = await createWork(project, { title: 'Работа', goal: '' });
    setEnv('STUB_ARGS_FILE', await tempArgsFile());
    const info = vi.fn();
    const host = { ...fakeHost(), log: { info, warn: () => {}, error: () => {} } };

    const service = createSessionsService(host, fakeWorks(), createPtyManager(fakeHost()), fakeActivity());
    const ref = await service.create({
      projectPath: project,
      workId: work.work.id,
      provider: 'claude',
      label: 'бэкенд',
      task: 'сделай штуку',
      parent: null,
    });

    const launchLine = info.mock.calls.find(([msg]) => msg === 'запуск сессии: время шагов')?.[1] as
      | { totalMs: number; steps: Record<string, number>; failed?: boolean; provider?: string }
      | undefined;
    expect(launchLine).toBeDefined();
    expect(launchLine?.totalMs).toEqual(expect.any(Number));
    expect(Object.keys(launchLine?.steps ?? {})).toEqual(expect.arrayContaining(['plan', 'spawn', 'startWrite']));
    expect(launchLine?.failed).toBeUndefined();
    expect(launchLine?.provider).toBe('claude');

    const createLine = info.mock.calls.find(([msg]) => msg === 'создание сессии: время шагов')?.[1] as
      | { sessionId?: string; totalMs: number; steps: Record<string, number> }
      | undefined;
    expect(createLine?.sessionId).toBe(ref.sessionId);
    expect(Object.keys(createLine?.steps ?? {})).toEqual(expect.arrayContaining(['record', 'launch']));

    await service.stop(ref);
  });
});

describe('launch(): лента вида «Chat» — адрес приёмника и токен по версии claude (Task 2c)', () => {
  const hookEnv = ['PARLEY_HOOK_TOKEN', 'PARLEY_HOOK_URL', 'PARLEY_HOOK_CAPABILITY'];
  let inheritedHooks: Array<string | undefined>;
  beforeEach(() => {
    inheritedHooks = hookEnv.map(name => process.env[name]);
    for (const name of hookEnv) delete process.env[name];
  });
  afterEach(() => {
    hookEnv.forEach((name, index) => {
      if (inheritedHooks[index] === undefined) delete process.env[name];
      else process.env[name] = inheritedHooks[index];
    });
  });
  const HOOK_URL = 'http://127.0.0.1:4321/hooks';

  /** Заглушка приёмника: выдаёт токены по порядку и пишет, кого зарегистрировали и сняли. */
  function fakeHooks() {
    const registered: Array<{ ref: SessionRef; providerSessionId: string | null; token: string }> = [];
    const unregistered: SessionRef[] = [];
    const hooks: NonNullable<SessionsFeedOptions['hooks']> = {
      url: () => HOOK_URL,
      register(ref, providerSessionId) {
        const token = `токен-${registered.length + 1}`;
        registered.push({ ref, providerSessionId, token });
        return token;
      },
      unregister(ref) {
        unregistered.push(ref);
      },
    };
    return { hooks, registered, unregistered };
  }

  /** Версии CLI по команде; `ready` — свой промис, чтобы проверить, что запуск его ждёт. */
  function fakeVersions(versions: Record<string, string | null>, ready: Promise<void> = Promise.resolve()): ProviderVersions {
    return { ready, get: (command) => versions[command] ?? null, fresh: async (command) => versions[command] ?? null };
  }

  interface Launched {
    args: StubArgs;
    settings: { hooks: Record<string, Array<{ hooks: Array<{ type: string; url?: string }> }>> } | null;
    ref: SessionRef;
    stop: () => Promise<void>;
  }

  /** Создаёт и запускает сессию; файл настроек — по `--settings` из argv, если он там есть. */
  async function launchWith(provider: string, feed: SessionsFeedOptions, extra: Partial<Record<string, string>> = {}): Promise<Launched> {
    const work = await createWork(project, { title: 'Работа', goal: '' });
    const argsFile = await tempArgsFile();
    setEnv('STUB_ARGS_FILE', argsFile);
    for (const [key, value] of Object.entries(extra)) if (value !== undefined) setEnv(key, value);
    const service = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity(), feed);
    const ref = await service.create({
      projectPath: project,
      workId: work.work.id,
      provider,
      label: 'бэкенд',
      task: '',
      parent: null,
    });
    const args = await readArgs(argsFile);
    const index = args.argv.indexOf('--settings');
    const settings =
      index === -1 ? null : (JSON.parse(await readFile(args.argv[index + 1] as string, 'utf8')) as Launched['settings']);
    return { args, settings, ref, stop: () => service.stop(ref) };
  }

  /** HTTP-хуки ленты в файле настроек: адреса всех `type: 'http'`. */
  function httpHookUrls(settings: Launched['settings']): string[] {
    if (settings === null) return [];
    return Object.values(settings.hooks).flatMap((groups) =>
      groups.flatMap((group) => group.hooks.filter((hook) => hook.type === 'http').map((hook) => hook.url ?? '')),
    );
  }

  it('claude 2.1.286: токен приёмника в окружении процесса, HTTP-хуки на адрес приёмника в файле настроек', async () => {
    const { hooks, registered } = fakeHooks();
    const launched = await launchWith('claude', { hooks, providerVersions: fakeVersions({ claude: '2.1.286' }) });

    expect(registered).toHaveLength(1);
    expect(registered[0]?.ref).toEqual(launched.ref);
    // providerSessionId — тот, что план передал в `--session-id`, и он же лёг в карту.
    const map = await readMap(project, launched.ref.workId);
    const session = map.sessions.find((candidate) => candidate.id === launched.ref.sessionId);
    expect(registered[0]?.providerSessionId).toBe(session?.providerSessionId);
    expect(registered[0]?.providerSessionId).not.toBeNull();
    expect(launched.args.env.PARLEY_HOOK_TOKEN).toBe(registered[0]?.token);

    const urls = httpHookUrls(launched.settings);
    expect(urls.length).toBeGreaterThan(0);
    expect(new Set(urls)).toEqual(new Set([HOOK_URL]));
    expect(launched.settings?.hooks.PermissionRequest).toBeDefined();

    await launched.stop();
  });

  it('qwen 0.27.2: hook token in the env, HTTP hooks to the receiver in its system settings file, token revoked on stop', async () => {
    const qwenArgs = await tempArgsFile();
    setEnv('PARLEY_QWEN_BIN', QWEN_STUB);
    setEnv('STUB_QWEN_ARGS_FILE', qwenArgs);
    setEnv('QWEN_CODE_SYSTEM_SETTINGS_PATH', path.join(project, 'no-admin-settings.json'));
    const { hooks, registered, unregistered } = fakeHooks();
    const work = await createWork(project, { title: 'Work', goal: '' });
    const service = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity(), {
      hooks, providerVersions: fakeVersions({ qwen: '0.27.2' }),
    });
    const ref = await service.create({ projectPath: project, workId: work.work.id, provider: 'qwen', label: 'qwen', task: '', parent: null });
    await vi.waitFor(async () => expect((await readFile(qwenArgs, 'utf8')).length).toBeGreaterThan(0));
    const started = JSON.parse(await readFile(qwenArgs, 'utf8')) as { argv: string[]; env: Record<string, string> };
    expect(registered).toHaveLength(1);
    expect(registered[0]?.ref).toEqual(ref);
    expect(started.env.PARLEY_HOOK_TOKEN).toBe(registered[0]?.token);
    expect(started.env.PARLEY_HOOK_URL).toBeUndefined();
    expect(started.argv).not.toContain('--yolo');
    const settings = JSON.parse(await readFile(started.env.QWEN_CODE_SYSTEM_SETTINGS_PATH as string, 'utf8')) as Launched['settings'];
    expect(new Set(httpHookUrls(settings))).toEqual(new Set([HOOK_URL]));
    await service.stop(ref);
    await vi.waitFor(() => expect(unregistered).toContainEqual(ref));
  });

  it('qwen: the brief is not an argument; it goes to deferFirst with the pid of the started process', async () => {
    const qwenArgs = await tempArgsFile();
    setEnv('PARLEY_QWEN_BIN', QWEN_STUB);
    setEnv('STUB_QWEN_ARGS_FILE', qwenArgs);
    setEnv('QWEN_CODE_SYSTEM_SETTINGS_PATH', path.join(project, 'no-admin-settings.json'));
    const deferred: Array<{ ref: SessionRef; pid: number; text: string }> = [];
    const work = await createWork(project, { title: 'Work', goal: '' });
    const pty = createPtyManager(fakeHost());
    const service = createSessionsService(fakeHost(), fakeWorks(), pty, fakeActivity(), {
      providerVersions: fakeVersions({ qwen: '0.27.2' }),
      deferFirst: (ref, pid, text) => deferred.push({ ref, pid, text }),
    });
    const ref = await service.create({ projectPath: project, workId: work.work.id, provider: 'qwen', label: 'qwen', task: 'run the e2e suite', parent: null });
    await vi.waitFor(async () => expect((await readFile(qwenArgs, 'utf8')).length).toBeGreaterThan(0));
    const started = JSON.parse(await readFile(qwenArgs, 'utf8')) as { argv: string[] };
    expect(started.argv).not.toContain('-i');
    expect(started.argv.join('\n')).not.toContain('run the e2e suite');
    expect(deferred).toHaveLength(1);
    expect(deferred[0]).toMatchObject({ ref, pid: pty.get(ref)?.pid });
    expect(deferred[0]?.text).toContain('run the e2e suite');
    await service.stop(ref);
  });

  it('claude 2.1.280 (ниже порога): ни токена, ни HTTP-хуков, прежние хуки на месте', async () => {
    const { hooks, registered } = fakeHooks();
    const launched = await launchWith('claude', { hooks, providerVersions: fakeVersions({ claude: '2.1.280' }) });

    expect(registered).toEqual([]);
    expect(launched.args.env.PARLEY_HOOK_TOKEN).toBeNull();
    expect(httpHookUrls(launched.settings)).toEqual([]);
    expect(launched.settings?.hooks.Stop).toBeDefined();

    await launched.stop();
  });

  it('версия claude не узнана (null): без токена и без HTTP-хуков', async () => {
    const { hooks, registered } = fakeHooks();
    const launched = await launchWith('claude', { hooks, providerVersions: fakeVersions({ claude: null }) });

    expect(registered).toEqual([]);
    expect(launched.args.env.PARLEY_HOOK_TOKEN).toBeNull();
    expect(httpHookUrls(launched.settings)).toEqual([]);

    await launched.stop();
  });

  it('мост пакета комнаты: только claude с регистрацией хуков и когда packetHook вернул адрес; иначе в файле моста нет', async () => {
    const packetHook = async () => ({ launcher: '/home/me/.parley/bin/parley-packet-hook', url: `${HOOK_URL}/packet` });
    const commandsOf = (settings: Launched['settings']): string[] =>
      (settings as unknown as { hooks: Record<string, { hooks: { type: string; command?: string; timeout?: number }[] }[]> } | null)
        ?.hooks['SessionStart']?.[0]?.hooks.filter((hook) => hook.type === 'command').map((hook) => `${hook.command}|${hook.timeout ?? ''}`) ?? [];

    const { hooks } = fakeHooks();
    const on = await launchWith('claude', { hooks, providerVersions: fakeVersions({ claude: '2.1.286' }), packetHook });
    expect(commandsOf(on.settings)).toHaveLength(2);
    expect(commandsOf(on.settings)[1]).toBe(`"/home/me/.parley/bin/parley-packet-hook" "${HOOK_URL}/packet" PARLEY_HOOK_TOKEN|2`);
    await on.stop();

    // Настройка выключена (packetHook ничего не вернул) — файл прежний.
    const off = await launchWith('claude', { hooks: fakeHooks().hooks, providerVersions: fakeVersions({ claude: '2.1.286' }), packetHook: async () => undefined });
    expect(commandsOf(off.settings)).toHaveLength(1);
    await off.stop();

    // Без регистрации хуков (версия не опознана) packetHook не зовётся и моста нет.
    let asked = 0;
    const noFeed = await launchWith('claude', { hooks: fakeHooks().hooks, providerVersions: fakeVersions({ claude: null }), packetHook: async () => { asked += 1; return packetHook(); } });
    expect(asked).toBe(0);
    expect(noFeed.settings === null || commandsOf(noFeed.settings).length <= 1).toBe(true);
    await noFeed.stop();
  });

  it('codex — вне режима parley и при «подходящей» версии — без токена', async () => {
    const { hooks, registered } = fakeHooks();
    const launched = await launchWith(
      'codex',
      { hooks, providerVersions: fakeVersions({ claude: '2.1.286', codex: '9.9.999' }) },
      { PARLEY_CODEX_BIN: STUB },
    );

    expect(registered).toEqual([]);
    expect(launched.args.env.PARLEY_HOOK_TOKEN).toBeNull();
    expect(launched.args.argv).not.toContain('--settings');

    await launched.stop();
  });

  const hookArgv = (argv: string[]): string[] => argv.filter((arg) => arg.startsWith('hooks.'));
  const codexHookCommand = async (): Promise<string> => '/home/me/.parley/bin/parley-codex-hook';

  it('codex ≥ 0.160 вне режима parley (умолчание auto): ни токена, ни адреса, ни hooks.* в argv', async () => {
    const { hooks, registered } = fakeHooks();
    const launched = await launchWith(
      'codex',
      { hooks, providerVersions: fakeVersions({ codex: '0.160.0' }), codexHookCommand },
      { PARLEY_CODEX_BIN: STUB },
    );

    expect(registered).toEqual([]);
    expect(launched.args.env.PARLEY_HOOK_TOKEN).toBeNull();
    expect(launched.args.env.PARLEY_HOOK_URL).toBeNull();
    expect(hookArgv(launched.args.argv)).toEqual([]);

    await launched.stop();
  });

  it('codex ≥ 0.160 в режиме parley: токен, адрес и 7 пар -c hooks.… в argv', async () => {
    const { hooks, registered } = fakeHooks();
    const launched = await launchWith(
      'codex',
      { hooks, providerVersions: fakeVersions({ codex: '0.160.0' }), codexHookCommand },
      { PARLEY_CODEX_BIN: STUB, PARLEY_CODEX_WRITE_APPROVALS: 'parley' },
    );

    expect(registered).toHaveLength(1);
    expect(launched.args.env.PARLEY_HOOK_TOKEN).toBe(registered[0]?.token);
    expect(launched.args.env.PARLEY_HOOK_URL).toBe(HOOK_URL);
    expect(hookArgv(launched.args.argv)).toHaveLength(7);
    expect(launched.args.argv.join(' ')).toContain('/home/me/.parley/bin/parley-codex-hook');

    await launched.stop();
  });

  it('codex 0.159 (ниже порога) даже в режиме parley — без токена и хуков', async () => {
    const { hooks, registered } = fakeHooks();
    const launched = await launchWith(
      'codex',
      { hooks, providerVersions: fakeVersions({ codex: '0.159.0' }), codexHookCommand },
      { PARLEY_CODEX_BIN: STUB, PARLEY_CODEX_WRITE_APPROVALS: 'parley' },
    );

    expect(registered).toEqual([]);
    expect(launched.args.env.PARLEY_HOOK_TOKEN).toBeNull();
    expect(hookArgv(launched.args.argv)).toEqual([]);

    await launched.stop();
  });

  it('без приёмника и версий (как в старых тестах) или приёмник не слушает — запуск прежний', async () => {
    const plain = await launchWith('claude', {});
    expect(plain.args.env.PARLEY_HOOK_TOKEN).toBeNull();
    expect(httpHookUrls(plain.settings)).toEqual([]);
    await plain.stop();

    const { hooks, registered } = fakeHooks();
    const closed = await launchWith('claude', {
      hooks: { ...hooks, url: () => null },
      providerVersions: fakeVersions({ claude: '2.1.286' }),
    });
    expect(registered).toEqual([]);
    expect(closed.args.env.PARLEY_HOOK_TOKEN).toBeNull();
    expect(httpHookUrls(closed.settings)).toEqual([]);
    await closed.stop();
  });

  it('запуск ждёт пробу версий (ready): версия, пришедшая позже, всё равно включает ленту', async () => {
    const { hooks, registered } = fakeHooks();
    const versions: Record<string, string | null> = {};
    let markReady!: () => void;
    const ready = new Promise<void>((resolve) => {
      markReady = resolve;
    });
    setTimeout(() => {
      versions.claude = '2.1.286';
      markReady();
    }, 100);
    const launched = await launchWith('claude', { hooks, providerVersions: fakeVersions(versions, ready) });

    expect(registered).toHaveLength(1);
    expect(launched.args.env.PARLEY_HOOK_TOKEN).toBe(registered[0]?.token);

    await launched.stop();
  });

  it('токен снимается по выходу процесса', async () => {
    const { hooks, registered, unregistered } = fakeHooks();
    const launched = await launchWith(
      'claude',
      { hooks, providerVersions: fakeVersions({ claude: '2.1.286' }) },
      { STUB_EXIT_AFTER_MS: '100' },
    );

    expect(registered).toHaveLength(1);
    await waitFor(() => unregistered.length > 0, REAL_PROCESS_WAIT_MS);
    expect(unregistered).toEqual([launched.ref]);
    // Обработчик выхода после снятия токена ещё записывает сессию в карту: тест не кончается раньше него.
    await waitFor(async () => {
      const map = await readMap(project, launched.ref.workId);
      return map.sessions.find((candidate) => candidate.id === launched.ref.sessionId)?.lifecycle !== 'active';
    }, REAL_PROCESS_WAIT_MS);
  });

  it('pty.start бросил — выданный токен снимается, ошибка доходит до вызывающего', async () => {
    const work = await createWork(project, { title: 'Работа', goal: '' });
    const { hooks, registered, unregistered } = fakeHooks();
    const pty = createPtyManager(fakeHost());
    const failing = {
      ...pty,
      start: () => {
        throw new Error('spawn не удался');
      },
    };
    const service = createSessionsService(fakeHost(), fakeWorks(), failing, fakeActivity(), {
      hooks,
      providerVersions: fakeVersions({ claude: '2.1.286' }),
    });

    await expect(
      service.create({ projectPath: project, workId: work.work.id, provider: 'claude', label: '', task: '', parent: null }),
    ).rejects.toThrow('spawn не удался');
    expect(registered).toHaveLength(1);
    expect(unregistered).toEqual([registered[0]?.ref]);
  });
});

describe('launch(): канал агента к браузеру — токен на каждый запуск у всех провайдеров (спека браузера 3.7; этап B2)', () => {
  const AGENT_URL = 'http://127.0.0.1:4321/agent/browser';

  function fakeAgent(url: string | null = AGENT_URL) {
    const registered: SessionRef[] = [];
    const unregistered: SessionRef[] = [];
    const agent: NonNullable<SessionsFeedOptions['agent']> = {
      url: () => url,
      register(ref) {
        registered.push(ref);
        return `${String(registered.length).padStart(2, '0')}${'a'.repeat(62)}`;
      },
      unregister(ref) {
        unregistered.push(ref);
      },
    };
    return { agent, registered, unregistered };
  }

  async function launchWith(provider: string, agent: NonNullable<SessionsFeedOptions['agent']>, extra: Record<string, string> = {}) {
    const work = await createWork(project, { title: 'Работа', goal: '' });
    const argsFile = await tempArgsFile();
    setEnv('STUB_ARGS_FILE', argsFile);
    for (const [key, value] of Object.entries(extra)) setEnv(key, value);
    const service = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity(), { agent });
    const ref = await service.create({ projectPath: project, workId: work.work.id, provider, label: 'бэкенд', task: '', parent: null });
    return { args: await readArgs(argsFile), ref, service };
  }

  it('claude: адрес и токен — в env сервера parley файла --mcp-config (0600), не в окружении процесса', async () => {
    const { agent, registered } = fakeAgent();
    const { args, ref, service } = await launchWith('claude', agent);
    expect(registered).toEqual([ref]);
    const file = args.argv[args.argv.indexOf('--mcp-config') + 1] as string;
    const env = (JSON.parse(await readFile(file, 'utf8')) as { mcpServers: { parley: { env: Record<string, string> } } }).mcpServers.parley.env;
    expect(env['PARLEY_AGENT_URL']).toBe(AGENT_URL);
    expect(env['PARLEY_AGENT_TOKEN']).toBe(`01${'a'.repeat(62)}`);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(args.env.PARLEY_AGENT_TOKEN).toBeNull();
    expect(args.argv.join('\n')).not.toContain(`01${'a'.repeat(62)}`);
    await service.stop(ref);
  });

  it('codex: тот же канал — в таблице env сервера `-c mcp_servers.parley`', async () => {
    const { agent } = fakeAgent();
    const { args, ref, service } = await launchWith('codex', agent, { PARLEY_CODEX_BIN: STUB });
    const override = args.argv.find((arg) => arg.startsWith('mcp_servers.parley=')) as string;
    expect(override).toContain(`PARLEY_AGENT_URL=${JSON.stringify(AGENT_URL)}`);
    expect(override).toContain(`PARLEY_AGENT_TOKEN=${JSON.stringify(`01${'a'.repeat(62)}`)}`);
    expect(args.env.PARLEY_AGENT_TOKEN).toBeNull();
    await service.stop(ref);
  });

  it('выход процесса снимает токен; эндпоинт не слушает — токена нет и в конфиге пусто', async () => {
    const live = fakeAgent();
    const launched = await launchWith('claude', live.agent);
    await launched.service.stop(launched.ref);
    await waitFor(() => live.unregistered.some((ref) => ref.sessionId === launched.ref.sessionId), REAL_PROCESS_WAIT_MS);

    const closed = fakeAgent(null);
    const plain = await launchWith('claude', closed.agent);
    expect(closed.registered).toEqual([]);
    const file = plain.args.argv[plain.args.argv.indexOf('--mcp-config') + 1] as string;
    expect(await readFile(file, 'utf8')).not.toContain('PARLEY_AGENT');
    await plain.service.stop(plain.ref);
  });

  it('pty.start бросил — выданный токен снимается, ошибка доходит до вызывающего', async () => {
    const work = await createWork(project, { title: 'Работа', goal: '' });
    const { agent, registered, unregistered } = fakeAgent();
    const pty = createPtyManager(fakeHost());
    const failing = {
      ...pty,
      start: () => {
        throw new Error('spawn не удался');
      },
    };
    const service = createSessionsService(fakeHost(), fakeWorks(), failing, fakeActivity(), { agent });
    await expect(
      service.create({ projectPath: project, workId: work.work.id, provider: 'claude', label: '', task: '', parent: null }),
    ).rejects.toThrow('spawn не удался');
    expect(registered).toHaveLength(1);
    expect(unregistered).toEqual([registered[0]]);
  });

  it('новый запуск той же сессии — новый вызов register: прежний токен реестр отзывает сам', async () => {
    const { agent, registered } = fakeAgent();
    const first = await launchWith('claude', agent);
    await first.service.stop(first.ref);
    await waitFor(async () => {
      const map = await readMap(project, first.ref.workId);
      return map.sessions.find((candidate) => candidate.id === first.ref.sessionId)?.lifecycle !== 'active';
    }, REAL_PROCESS_WAIT_MS);
    await first.service.launch(first.ref, 'resume');
    expect(registered).toHaveLength(2);
    expect(registered[1]).toEqual(first.ref);
    await first.service.stop(first.ref);
  });
});

describe('выход процесса', () => {
  it('STUB_EXIT_AFTER_MS=100: сессия засыпает (sleeping), код 3 в истории, приходит pty.exit', async () => {
    const work = await createWork(project, { title: 'Работа', goal: '' });
    setEnv('STUB_EXIT_AFTER_MS', '100');

    const service = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity());
    const ref = await service.create({
      projectPath: project,
      workId: work.work.id,
      provider: 'claude',
      label: 'бэкенд',
      task: 'сделай штуку',
      parent: null,
    });

    await waitFor(async () => (await readMap(project, work.work.id)).sessions.find((s) => s.id === ref.sessionId)?.lifecycle === 'sleeping');

    const map = await readMap(project, work.work.id);
    const session = map.sessions.find((candidate) => candidate.id === ref.sessionId);
    expect(session?.history.at(-1)).toMatchObject({ event: 'sleeping', exitCode: 3 });

    const exitEvent = broadcasts.find((b) => b.event === 'pty.exit');
    expect(exitEvent).toBeDefined();
    expect((exitEvent?.data as { ref: SessionRef }).ref).toEqual(ref);
  });

  /** Сторож тихих концовок — шпионы на трёх методах; сессии создаются заглушкой, которая живёт, пока её не остановят. */
  function endingsSpy() {
    return {
      exited: vi.fn<(ref: SessionRef, exit: { exitCode: number; signal?: number }, launch: { by: string; runMs: number } | null) => Promise<void>>().mockResolvedValue(undefined),
      stoppedByHuman: vi.fn<(ref: SessionRef) => Promise<void>>().mockResolvedValue(undefined),
      closedByHuman: vi.fn<(ref: SessionRef) => Promise<void>>().mockResolvedValue(undefined),
    };
  }
  const createLive = (sessions: SessionsService, workId: string, label: string): Promise<SessionRef> =>
    sessions.create({ projectPath: project, workId, provider: 'claude', label, task: 'т', parent: null });

  it('сам вышел (код 3): сторожу уходит exited с кодом, без причины запуска «wake»; Stop и Close молчат', async () => {
    const work = await createWork(project, { title: 'Работа', goal: '' });
    setEnv('STUB_EXIT_AFTER_MS', '100');
    const endings = endingsSpy();
    const sessions = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity(), { endings });
    const ref = await createLive(sessions, work.work.id, 'бэкенд');
    await waitFor(() => endings.exited.mock.calls.length > 0, REAL_PROCESS_WAIT_MS);
    expect(endings.exited).toHaveBeenCalledTimes(1);
    expect(endings.exited).toHaveBeenCalledWith(ref, expect.objectContaining({ exitCode: 3 }), { by: 'human', runMs: expect.any(Number) });
    expect(endings.stoppedByHuman).not.toHaveBeenCalled();
    expect(endings.closedByHuman).not.toHaveBeenCalled();
  }, REAL_PROCESS_WAIT_MS);

  it("stop(ref, 'human') — stoppedByHuman и ни одного exited; stop(ref) без причины — ничего", async () => {
    const work = await createWork(project, { title: 'Работа', goal: '' });
    const endings = endingsSpy();
    const sessions = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity(), { endings });
    const quiet = await createLive(sessions, work.work.id, 'a');
    await sessions.stop(quiet);
    expect(sessions.live(quiet)).toBe(false);
    expect(endings.exited).not.toHaveBeenCalled();
    expect(endings.stoppedByHuman).not.toHaveBeenCalled();

    const human = await createLive(sessions, work.work.id, 'b');
    await sessions.stop(human, 'human');
    expect(endings.stoppedByHuman).toHaveBeenCalledTimes(1);
    expect(endings.stoppedByHuman).toHaveBeenCalledWith(human);
    expect(endings.exited).not.toHaveBeenCalled();
  }, REAL_PROCESS_WAIT_MS);

  it("close(ref, 'human') — closedByHuman после записи closed, без exited и stoppedByHuman; close(ref) — ничего", async () => {
    const work = await createWork(project, { title: 'Работа', goal: '' });
    const lifecycles: Array<string | undefined> = [];
    const endings = endingsSpy();
    endings.closedByHuman.mockImplementation(async (ref) => {
      lifecycles.push((await readMap(project, work.work.id)).sessions.find((s) => s.id === ref.sessionId)?.lifecycle);
    });
    const sessions = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity(), { endings });
    const quiet = await createLive(sessions, work.work.id, 'a');
    await sessions.close(quiet);
    expect(endings.closedByHuman).not.toHaveBeenCalled();

    const human = await createLive(sessions, work.work.id, 'b');
    await sessions.close(human, 'human');
    expect(endings.closedByHuman).toHaveBeenCalledTimes(1);
    expect(endings.closedByHuman).toHaveBeenCalledWith(human);
    expect(lifecycles).toEqual(['closed']);
    expect(endings.exited).not.toHaveBeenCalled();
    expect(endings.stoppedByHuman).not.toHaveBeenCalled();
  }, REAL_PROCESS_WAIT_MS);

  it('stopAll (выключение хоста): сторожу не сообщается ничего', async () => {
    const work = await createWork(project, { title: 'Работа', goal: '' });
    const endings = endingsSpy();
    const pty = createPtyManager(fakeHost());
    const sessions = createSessionsService(fakeHost(), fakeWorks(), pty, fakeActivity(), { endings });
    const first = await createLive(sessions, work.work.id, 'a');
    const second = await createLive(sessions, work.work.id, 'b');
    await sessions.stopAll();
    expect(sessions.live(first)).toBe(false);
    expect(sessions.live(second)).toBe(false);
    expect(endings.exited).not.toHaveBeenCalled();
    expect(endings.stoppedByHuman).not.toHaveBeenCalled();
    expect(endings.closedByHuman).not.toHaveBeenCalled();
  }, REAL_PROCESS_WAIT_MS);
});

function service(options: Parameters<typeof createWorksService>[1] = {}): WorksService {
  const created = createWorksService(fakeHost(), options);
  worksServices.push(created);
  return created;
}

describe('legacy pending sessions', () => {
  it('does not auto-launch a stored legacy child when a map changes', async () => {
    await saveConfig({ autoLaunch: true });
    const work = await createWork(project, { title: 'Work', goal: '' });
    const parent = await createPendingSession(project, work.work.id, { provider: 'claude', label: 'Parent', task: '' });
    const works = service({ debounceMs: 30 });
    const pty = createPtyManager(fakeHost());
    const start = vi.spyOn(pty, 'start');
    createSessionsService(fakeHost(), works, pty, fakeActivity());
    await works.start();
    let childId = '';
    await updateMap(project, work.work.id, map => {
      const child = addSession(map, { provider: 'claude', label: 'Legacy child', task: 'Work', parent: null });
      child.parent = parent;
      childId = child.id;
    });
    await waitFor(() => works.entry(project, work.work.id)?.map.sessions.some(session => session.id === childId) === true);
    expect(start).not.toHaveBeenCalled();
    expect((await readMap(project, work.work.id)).sessions.find(session => session.id === childId)?.lifecycle).toBe('pending');
  });

  it.each(['', 'Implement the change'])('rejects nonnull parents before any effects (task=%s)', async task => {
    const work = await createWork(project, { title: 'Work', goal: '' });
    const parent = await createPendingSession(project, work.work.id, { provider: 'claude', label: 'Parent', task: '' });
    const before = await readMap(project, work.work.id);
    const files = await readdir(workPaths(project, work.work.id).dir);
    const pty = createPtyManager(fakeHost());
    const start = vi.spyOn(pty, 'start');
    const sessions = createSessionsService(fakeHost(), fakeWorks(), pty, fakeActivity());
    await expect(sessions.create({ projectPath: project, workId: work.work.id, provider: 'claude', label: 'Child', task, parent })).rejects.toThrow('Child sessions are no longer supported');
    expect(await readMap(project, work.work.id)).toEqual(before);
    expect(await readdir(workPaths(project, work.work.id).dir)).toEqual(files);
    expect(start).not.toHaveBeenCalled();
  });
});

describe('stop() / delete()', () => {
  it('stop(): сессия становится sleeping; delete() живой сессии останавливает процесс и убирает запись с диска', async () => {
    const work = await createWork(project, { title: 'Работа', goal: '' });
    const pty = createPtyManager(fakeHost());
    const service = createSessionsService(fakeHost(), fakeWorks(), pty, fakeActivity());

    const stopped = await service.create({
      projectPath: project,
      workId: work.work.id,
      provider: 'claude',
      label: 'a',
      task: 'т',
      parent: null,
    });
    await service.stop(stopped);
    const afterStop = await readMap(project, work.work.id);
    expect(afterStop.sessions.find((s) => s.id === stopped.sessionId)?.lifecycle).toBe('sleeping');

    const deleted = await service.create({
      projectPath: project,
      workId: work.work.id,
      provider: 'claude',
      label: 'b',
      task: 'т',
      parent: null,
    });
    expect(service.live(deleted)).toBe(true);
    await service.delete(deleted);
    expect(service.live(deleted)).toBe(false);

    const afterDelete = await readMap(project, work.work.id);
    expect(afterDelete.sessions.find((s) => s.id === deleted.sessionId)).toBeUndefined();
    const briefFile = path.join(workPaths(project, work.work.id).briefs, `${deleted.sessionId}.md`);
    expect(existsSync(briefFile)).toBe(false);
  });
});

describe('запуск без бинаря', () => {
  it('бинаря нет: host.notice(launch-failed), сессия остаётся pending, метод отвечает ошибкой', async () => {
    setEnv('PARLEY_CLAUDE_BIN', '/несуществующий/путь/до/claude');
    const work = await createWork(project, { title: 'Работа', goal: '' });
    const service = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity());

    await expect(
      service.create({
        projectPath: project,
        workId: work.work.id,
        provider: 'claude',
        label: 'a',
        task: 'т',
        parent: null,
      }),
    ).rejects.toThrow();

    const notice = broadcasts.find((b) => b.event === 'host.notice' && (b.data as { kind: string }).kind === 'launch-failed');
    expect(notice).toBeDefined();
    expect(notice?.data).toMatchObject({
      kind: 'launch-failed',
      text: expect.stringMatching(/^session s-\d+ failed to launch: /),
    });

    const map = await readMap(project, work.work.id);
    expect(map.sessions).toHaveLength(1);
    expect(map.sessions[0]?.lifecycle).toBe('pending');
  });
});

describe('stopAll()', () => {
  it('гасит все живые сессии — в картах sleeping', async () => {
    const workA = await createWork(project, { title: 'A', goal: '' });
    const workB = await createWork(project, { title: 'B', goal: '' });
    const pty = createPtyManager(fakeHost());
    const service = createSessionsService(fakeHost(), fakeWorks(), pty, fakeActivity());

    const refA = await service.create({
      projectPath: project,
      workId: workA.work.id,
      provider: 'claude',
      label: 'a',
      task: 'т',
      parent: null,
    });
    const refB = await service.create({
      projectPath: project,
      workId: workB.work.id,
      provider: 'claude',
      label: 'b',
      task: 'т',
      parent: null,
    });

    const started = Date.now();
    await service.stopAll();
    // Стаб не игнорирует SIGHUP — выходит почти сразу; добивание SIGKILL было
    // бы не раньше 3 с (grace по умолчанию).
    expect(Date.now() - started).toBeLessThan(2000);

    const mapA = await readMap(project, workA.work.id);
    const mapB = await readMap(project, workB.work.id);
    expect(mapA.sessions.find((s) => s.id === refA.sessionId)?.lifecycle).toBe('sleeping');
    expect(mapB.sessions.find((s) => s.id === refB.sessionId)?.lifecycle).toBe('sleeping');
  });
});

describe('закрытие по карте', () => {
  it('8: close_session в карте при живом PTY — процесс получил SIGHUP, карта остаётся closed', async () => {
    const work = await createWork(project, { title: 'Работа', goal: '' });
    const works = service({ debounceMs: 20 });
    const pty = createPtyManager(fakeHost());
    const sessions = createSessionsService(fakeHost(), works, pty, fakeActivity());
    await works.start();

    const ref = await sessions.create({
      projectPath: project,
      workId: work.work.id,
      provider: 'claude',
      label: 'a',
      task: 'т',
      parent: null,
    });
    expect(sessions.live(ref)).toBe(true);

    // Так карту меняет `close_session` агента: прямо в файле, мимо хоста.
    await updateMap(project, work.work.id, (map) => {
      transitionSession(map, ref.sessionId, 'closed');
    });

    await waitFor(() => broadcasts.some((b) => b.event === 'pty.exit'));
    const exit = broadcasts.find((b) => b.event === 'pty.exit')?.data as { ref: SessionRef; signal: number | null };
    expect(exit.ref).toEqual(ref);
    // SIGHUP — 1: хост гасит процесс той же дорогой, что и «Остановить».
    expect(exit.signal).toBe(1);
    expect(sessions.live(ref)).toBe(false);

    await new Promise((resolve) => setTimeout(resolve, 100));
    const map = await readMap(project, work.work.id);
    expect(map.sessions.find((s) => s.id === ref.sessionId)?.lifecycle).toBe('closed');
  });
});

describe('архив работы', () => {
  it('9: работа ушла в archived при живом PTY — процесс получил SIGHUP, сессия спит', async () => {
    const work = await createWork(project, { title: 'Работа', goal: '' });
    const works = service({ debounceMs: 20 });
    const pty = createPtyManager(fakeHost());
    const sessions = createSessionsService(fakeHost(), works, pty, fakeActivity());
    await works.start();

    const ref = await sessions.create({
      projectPath: project,
      workId: work.work.id,
      provider: 'claude',
      label: 'a',
      task: 'т',
      parent: null,
    });
    expect(sessions.live(ref)).toBe(true);

    await setWorkStatus(project, work.work.id, 'archived');

    await waitFor(() => broadcasts.some((b) => b.event === 'pty.exit'), REAL_PROCESS_WAIT_MS);
    const exit = broadcasts.find((b) => b.event === 'pty.exit')?.data as { ref: SessionRef; signal: number | null };
    expect(exit.ref).toEqual(ref);
    expect(exit.signal).toBe(1);
    expect(sessions.live(ref)).toBe(false);

    // Не `closed`: после Reopen сессию поднимает Resume.
    await waitFor(async () => (await readMap(project, work.work.id)).sessions[0]?.lifecycle === 'sleeping');
  });

  it('10: сессию архивной работы не поднять — conflict; после Reopen поднимается', async () => {
    const work = await createWork(project, { title: 'Работа', goal: '' });
    const service = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity());
    const ref = await service.create({
      projectPath: project,
      workId: work.work.id,
      provider: 'claude',
      label: 'a',
      task: 'т',
      parent: null,
    });
    await service.stop(ref);
    await setWorkStatus(project, work.work.id, 'archived');

    await expect(service.launch(ref, 'resume')).rejects.toMatchObject({ code: 'conflict' });
    expect(service.live(ref)).toBe(false);

    await setWorkStatus(project, work.work.id, 'active');
    await service.launch(ref, 'resume');
    expect(service.live(ref)).toBe(true);
    await service.stop(ref);
  });
});

describe('worktree (план, кусок 4.2)', () => {
  it('0: sessions.create({ worktree: true }) в проекте без git — bad_request с понятным текстом, записей нет', async () => {
    const work = await createWork(project, { title: 'Работа', goal: '' });
    const service = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity());

    await expect(
      service.create({
        projectPath: project,
        workId: work.work.id,
        provider: 'claude',
        label: 'a',
        task: 'т',
        parent: null,
        worktree: true,
      }),
    ).rejects.toMatchObject({
      code: 'bad_request',
      message: 'the project has no git — a worktree cannot be created',
    });
    expect((await readMap(project, work.work.id)).sessions).toEqual([]);
  });

  it('1: sessions.create({ worktree: true }) — cwd стаба и createdAt в карте', async () => {
    await initGitProject(project);
    const work = await createWork(project, { title: 'Работа', goal: '' });
    const argsFile = await tempArgsFile();
    setEnv('STUB_ARGS_FILE', argsFile);
    setEnv('PARLEY_WORKTREE_ROOT', await tempWorktreeRoot());

    const service = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity());
    const ref = await service.create({
      projectPath: project,
      workId: work.work.id,
      provider: 'claude',
      label: 'бэкенд',
      task: 'сделай штуку',
      parent: null,
      worktree: true,
    });

    const args = await readArgs(argsFile);
    const map = await readMap(project, work.work.id);
    const session = map.sessions.find((candidate) => candidate.id === ref.sessionId);
    expect(session?.worktree).not.toBeNull();
    expect(session?.worktree?.createdAt).not.toBeNull();
    // Путь сравнивается разрешённым симлинков: на macOS `/tmp` — симлинк на
    // `/private/tmp`, а PTY отдаёт `cwd` уже разрешённым (тот же приём, что и в
    // `worktree.test.ts` core про `baseCheckout`).
    expect(await realpath(args.cwd)).toBe(await realpath(session?.worktree?.path as string));
    expect(existsSync(session?.worktree?.path as string)).toBe(true);

    await service.stop(ref);
  });

  it('после создания копии зовётся клон, итог в карте', async () => {
    await initGitProject(project);
    const work = await createWork(project, { title: 'Работа', goal: '' });
    setEnv('STUB_ARGS_FILE', await tempArgsFile());
    setEnv('PARLEY_WORKTREE_ROOT', await tempWorktreeRoot());
    const record = { at: '2026-11-11T10:00:00.000Z', cloned: 1, first: 'node_modules' };
    const seen: { copyExisted: boolean; path: string }[] = [];
    const depsSeeder = {
      run: vi.fn(async (_ref: SessionRef, info: WorktreeInfo) => {
        seen.push({ copyExisted: existsSync(info.path), path: info.path });
        return record;
      }),
    };

    const service = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity(), { depsSeeder });
    const ref = await service.create({
      projectPath: project,
      workId: work.work.id,
      provider: 'claude',
      label: 'бэкенд',
      task: 'сделай штуку',
      parent: null,
      worktree: true,
    });

    expect(depsSeeder.run).toHaveBeenCalledTimes(1);
    // Клон зовётся после создания копии: каталог к этому моменту уже есть.
    expect(seen[0]?.copyExisted).toBe(true);
    const stored = (await readMap(project, work.work.id)).sessions.find((candidate) => candidate.id === ref.sessionId);
    expect(stored?.worktree?.seed).toEqual(record);
    expect(stored?.worktree?.path).toBe(seen[0]?.path);
    await service.stop(ref);
  });

  it('клон вернул null — ключа seed в карте нет', async () => {
    await initGitProject(project);
    const work = await createWork(project, { title: 'Работа', goal: '' });
    setEnv('STUB_ARGS_FILE', await tempArgsFile());
    setEnv('PARLEY_WORKTREE_ROOT', await tempWorktreeRoot());
    const depsSeeder = { run: vi.fn(async () => null) };

    const service = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity(), { depsSeeder });
    const ref = await service.create({
      projectPath: project,
      workId: work.work.id,
      provider: 'claude',
      label: 'бэкенд',
      task: 'сделай штуку',
      parent: null,
      worktree: true,
    });

    expect(depsSeeder.run).toHaveBeenCalledTimes(1);
    const stored = (await readMap(project, work.work.id)).sessions.find((candidate) => candidate.id === ref.sessionId);
    expect(stored?.worktree).not.toBeNull();
    expect(stored?.worktree !== null && stored?.worktree !== undefined && 'seed' in stored.worktree).toBe(false);
    await service.stop(ref);
  });

  it('первое создание — заметки нет', async () => {
    await initGitProject(project);
    const work = await createWork(project, { title: 'Работа', goal: '' });
    setEnv('STUB_ARGS_FILE', await tempArgsFile());
    setEnv('PARLEY_WORKTREE_ROOT', await tempWorktreeRoot());
    const depsSeeder = {
      run: vi.fn(async () => ({ at: '2026-11-11T10:00:00.000Z', cloned: 1, first: 'node_modules' })),
    };

    const service = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity(), { depsSeeder });
    const ref = await service.create({
      projectPath: project,
      workId: work.work.id,
      provider: 'claude',
      label: 'бэкенд',
      task: 'сделай штуку',
      parent: null,
      worktree: true,
    });

    const map = readStoredMap(project, work.work.id);
    expect(map.messages.filter((m) => m.from === SYSTEM && m.to.includes(ref.sessionId) && m.text.startsWith('Your worktree folder'))).toEqual([]);
    await service.stop(ref);
  });

  it('1б: sessions.create({ worktree: true }) — бриф на диске называет ветку и базу worktree (fix-guide, п. 3)', async () => {
    // Бриф пишется при создании записи, а план worktree — следом: без
    // перезаписи агент получил бы бриф без строки о своей ветке.
    await initGitProject(project);
    const work = await createWork(project, { title: 'Работа', goal: '' });
    setEnv('STUB_ARGS_FILE', await tempArgsFile());
    setEnv('PARLEY_WORKTREE_ROOT', await tempWorktreeRoot());

    const service = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity());
    const ref = await service.create({
      projectPath: project,
      workId: work.work.id,
      provider: 'claude',
      label: 'бэкенд',
      task: 'сделай штуку',
      parent: null,
      worktree: true,
    });

    const map = await readMap(project, work.work.id);
    const worktree = map.sessions.find((candidate) => candidate.id === ref.sessionId)?.worktree;
    const brief = await readFile(path.join(workPaths(project, work.work.id).briefs, `${ref.sessionId}.md`), 'utf8');
    expect(brief).toContain(`Worktree: branch \`${worktree?.branch}\` off base \`${worktree?.base}\``);

    await service.stop(ref);
  });

  it('1в: точный коммит базы попадает в план копии и в копию; человеку и агенту он недоступен', async () => {
    await initGitProject(project);
    const head = async () => (await runGit('git', ['-C', project, 'rev-parse', 'HEAD'])).stdout.trim();
    const base = await head();
    await runGit('git', ['-C', project, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'later']);
    expect(await head()).not.toBe(base);
    const { work } = await createWork(project, { title: 'Работа', goal: '' });
    setEnv('STUB_ARGS_FILE', await tempArgsFile());
    setEnv('PARLEY_WORKTREE_ROOT', await tempWorktreeRoot());
    const service = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity());
    const input = { projectPath: project, workId: work.id, provider: 'claude', label: 'этап', task: 'сделай штуку', parent: null, worktree: true, worktreeBase: base };
    const board = { ...input, launchBy: 'board', deferLaunch: true } as const;
    for (const refused of [input, { ...board, worktree: false }, { ...board, worktreeBase: 'main' }]) {
      await expect(service.create(refused)).rejects.toMatchObject({ code: 'bad_request' });
    }
    expect((await readMap(project, work.id)).sessions).toEqual([]);

    const ref = await service.create(board);
    const copy = (await readMap(project, work.id)).sessions[0]!.worktree!;
    expect(copy).toMatchObject({ base, branch: `parley/${work.id}/${ref.sessionId}`, createdAt: null });
    expect(await service.launch(ref, 'launch', { by: 'board' })).toBe('started');
    // Метку ставит движок; без неё копия для него чужая.
    await claimCopy(project, copy);
    expect(await inspectCopy(project, copy)).toEqual({ state: 'present', head: base, ownBranch: true, fromBase: true });
    await service.stop(ref);
  });

  it('2: историческая дочерняя сессия со своим worktree, запущенная явно, — каталог заведён до запуска стаба', async () => {
    await initGitProject(project);
    const work = await createWork(project, { title: 'Работа', goal: '' });
    const worktreeRootDir = await tempWorktreeRoot();
    let parentId = '';
    await updateMap(project, work.work.id, (map) => {
      parentId = addSession(map, { provider: 'claude', label: 'родитель', task: 'т' }).id;
    });

    const works = service({ debounceMs: 30 });
    const pty = createPtyManager(fakeHost());
    const sessions = createSessionsService(fakeHost(), works, pty, fakeActivity());
    await works.start();

    // Сохранённый исторический план worktree:
    // каталог на диске к этому моменту ещё не существует, `createdAt` — `null`.
    let childId = '';
    await updateMap(project, work.work.id, (map) => {
      const child = addSession(map, {
        provider: 'claude',
        label: 'дочерняя',
        task: 'т',
        parent: null,
      });
      child.parent = parentId;
      childId = child.id;
      child.worktree = plannedWorktree(project, work.work.id, child.id, 'main', worktreeRootDir);
    });

    await sessions.launch({ projectPath: project, workId: work.work.id, sessionId: childId }, 'launch');

    const map = await readMap(project, work.work.id);
    const child = map.sessions.find((s) => s.id === childId);
    expect(child?.worktree?.createdAt).not.toBeNull();
    expect(existsSync(child?.worktree?.path as string)).toBe(true);

    await sessions.stop({ projectPath: project, workId: work.work.id, sessionId: childId });
  });

  it('3: ветка уже существует — launch-failed, письмо от system родителю, сессия остаётся pending', async () => {
    await initGitProject(project);
    const work = await createWork(project, { title: 'Работа', goal: '' });
    const worktreeRootDir = await tempWorktreeRoot();
    let parentId = '';
    await updateMap(project, work.work.id, (map) => {
      parentId = addSession(map, { provider: 'claude', label: 'родитель', task: 'т' }).id;
    });

    let childId = '';
    await updateMap(project, work.work.id, (map) => {
      const child = addSession(map, {
        provider: 'claude',
        label: 'дочерняя',
        task: 'т',
        parent: null,
      });
      child.parent = parentId;
      childId = child.id;
      child.worktree = plannedWorktree(project, work.work.id, child.id, 'main', worktreeRootDir);
    });

    // Ветка плана уже занята — `git worktree add -b <ветка>` откажет.
    const branch = (await readMap(project, work.work.id)).sessions.find((s) => s.id === childId)
      ?.worktree?.branch as string;
    await runGit('git', ['-C', project, 'branch', branch]);

    const service = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity());
    const ref: SessionRef = { projectPath: project, workId: work.work.id, sessionId: childId };

    await expect(service.launch(ref, 'launch')).rejects.toThrow();

    const notice = broadcasts.find(
      (b) => b.event === 'host.notice' && (b.data as { kind: string }).kind === 'launch-failed',
    );
    expect(notice).toBeDefined();

    const map = readStoredMap(project, work.work.id);
    expect(map.sessions.find((s) => s.id === childId)?.lifecycle).toBe('pending');
    const letter = map.messages.find((m) => m.from === SYSTEM && m.to.includes(parentId));
    expect(letter).toBeDefined();
    expect(letter?.text).toMatch(/^worktree for S\d+ was not created: /);
    // Человеку — тот же текст уведомлением: письмо родителю и уведомление окна не расходятся.
    expect((notice?.data as { text: string }).text).toBe(letter?.text);
  });

  it('7: sessions.delete грязного worktree без force — conflict; с force — сессия и worktree убраны целиком', async () => {
    await initGitProject(project);
    const work = await createWork(project, { title: 'Работа', goal: '' });
    const worktreeRootDir = await tempWorktreeRoot();

    let sessionId = '';
    let info!: WorktreeInfo;
    await updateMap(project, work.work.id, (map) => {
      const created = addSession(map, { provider: 'claude', label: 'a', task: 'т' });
      sessionId = created.id;
      created.worktree = plannedWorktree(project, work.work.id, created.id, 'main', worktreeRootDir);
      info = created.worktree;
    });
    await createWorktree(project, info);
    await updateMap(project, work.work.id, (map) => {
      const session = map.sessions.find((candidate) => candidate.id === sessionId);
      if (session?.worktree !== null && session?.worktree !== undefined) {
        session.worktree.createdAt = new Date().toISOString();
      }
    });
    await writeFile(path.join(info.path, 'черновик.md'), 'незакоммиченное\n', 'utf8');

    const service = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity());
    const ref: SessionRef = { projectPath: project, workId: work.work.id, sessionId };

    await expect(service.delete(ref)).rejects.toMatchObject({ code: 'conflict' });
    expect(existsSync(info.path)).toBe(true);
    expect((await readMap(project, work.work.id)).sessions.some((s) => s.id === sessionId)).toBe(true);

    await service.delete(ref, true);
    expect(existsSync(info.path)).toBe(false);
    expect((await readMap(project, work.work.id)).sessions.some((s) => s.id === sessionId)).toBe(false);
  });

  it('8: sessions.delete с флагом вместо ветки в карте — bad_request, как merge/discard; worktree и запись на месте (долг 8.1)', async () => {
    await initGitProject(project);
    const work = await createWork(project, { title: 'Работа', goal: '' });
    const worktreeRootDir = await tempWorktreeRoot();

    let sessionId = '';
    let info!: WorktreeInfo;
    await updateMap(project, work.work.id, (map) => {
      const created = addSession(map, { provider: 'claude', label: 'a', task: 'т' });
      sessionId = created.id;
      created.worktree = plannedWorktree(project, work.work.id, created.id, 'main', worktreeRootDir);
      info = created.worktree;
    });
    await createWorktree(project, info);
    // Карту мог переписать агент: ветка стала флагом.
    await updateMap(project, work.work.id, (map) => {
      const session = map.sessions.find((candidate) => candidate.id === sessionId);
      if (session?.worktree !== null && session?.worktree !== undefined) {
        session.worktree.createdAt = new Date().toISOString();
        session.worktree.branch = '-c';
      }
    });

    const service = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity());
    const ref: SessionRef = { projectPath: project, workId: work.work.id, sessionId };

    await expect(service.delete(ref, true)).rejects.toMatchObject({ code: 'bad_request' });
    expect(existsSync(info.path)).toBe(true);
    expect((await readMap(project, work.work.id)).sessions.some((s) => s.id === sessionId)).toBe(true);
  });

  it('9: sessions.delete worktree с подложенным .git — bad_request worktree-corrupt; worktree и запись на месте (fix-final-a, C1)', async () => {
    await initGitProject(project);
    const work = await createWork(project, { title: 'Работа', goal: '' });
    const worktreeRootDir = await tempWorktreeRoot();

    let sessionId = '';
    let info!: WorktreeInfo;
    await updateMap(project, work.work.id, (map) => {
      const created = addSession(map, { provider: 'claude', label: 'a', task: 'т' });
      sessionId = created.id;
      created.worktree = plannedWorktree(project, work.work.id, created.id, 'main', worktreeRootDir);
      info = created.worktree;
    });
    await createWorktree(project, info);
    await updateMap(project, work.work.id, (map) => {
      const session = map.sessions.find((candidate) => candidate.id === sessionId);
      if (session?.worktree !== null && session?.worktree !== undefined) {
        session.worktree.createdAt = new Date().toISOString();
      }
    });
    // Агент заменил файл .git своей копии: gitdir — каталог внутри неё же.
    await mkdir(path.join(info.path, 'evil', '.git'), { recursive: true });
    await writeFile(path.join(info.path, '.git'), `gitdir: ${path.join(info.path, 'evil', '.git')}\n`, 'utf8');

    const service = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity());
    const ref: SessionRef = { projectPath: project, workId: work.work.id, sessionId };

    await expect(service.delete(ref, true)).rejects.toMatchObject({
      code: 'bad_request',
      data: { reason: 'worktree-corrupt' },
    });
    expect(existsSync(info.path)).toBe(true);
    expect((await readMap(project, work.work.id)).sessions.some((s) => s.id === sessionId)).toBe(true);
  });
});

describe('убранная копия', () => {
  /** Работа с одной сессией, чей worktree уже заведён на диске: возвращает ссылку и сведения копии. */
  async function sessionWithCopy(): Promise<{ ref: SessionRef; info: WorktreeInfo }> {
    await initGitProject(project);
    const work = await createWork(project, { title: 'Работа', goal: '' });
    const worktreeRootDir = await tempWorktreeRoot();
    let sessionId = '';
    let info!: WorktreeInfo;
    await updateMap(project, work.work.id, (map) => {
      const session = addSession(map, { provider: 'claude', label: 'копия', task: 'т' });
      sessionId = session.id;
      info = plannedWorktree(project, work.work.id, session.id, 'main', worktreeRootDir);
      session.worktree = info;
    });
    await createWorktree(project, info);
    await updateMap(project, work.work.id, (map) => {
      const session = map.sessions.find((candidate) => candidate.id === sessionId);
      if (session?.worktree) session.worktree.createdAt = new Date().toISOString();
    });
    return { ref: { projectPath: project, workId: work.work.id, sessionId }, info };
  }

  it('запуск поднимает копию по removedAt на прежней ветке', async () => {
    const { ref, info } = await sessionWithCopy();
    setEnv('STUB_ARGS_FILE', await tempArgsFile());
    await writeFile(path.join(info.path, 'новое.txt'), 'x\n', 'utf8');
    await runGit('git', ['-C', info.path, 'add', 'новое.txt']);
    await runGit('git', ['-C', info.path, 'commit', '-m', 'в копии']);
    await runGit('git', ['-C', project, 'worktree', 'remove', '--force', info.path]);
    await updateMap(ref.projectPath, ref.workId, (map) => {
      const session = map.sessions.find((candidate) => candidate.id === ref.sessionId);
      if (session?.worktree) session.worktree.removedAt = new Date().toISOString();
    });

    const service = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity());
    await service.launch(ref, 'launch');

    expect(existsSync(info.path)).toBe(true);
    expect(existsSync(path.join(info.path, 'новое.txt'))).toBe(true);
    const head = await runGit('git', ['-C', info.path, 'rev-parse', '--abbrev-ref', 'HEAD']);
    expect(head.stdout.trim()).toBe(info.branch);
    const stored = (await readMap(ref.projectPath, ref.workId)).sessions.find((s) => s.id === ref.sessionId);
    expect(stored?.worktree?.removedAt).toBeUndefined();
    await service.stop(ref);
  });

  it('подъём из ветки — заметка сессии', async () => {
    const { ref, info } = await sessionWithCopy();
    setEnv('STUB_ARGS_FILE', await tempArgsFile());
    await runGit('git', ['-C', project, 'worktree', 'remove', '--force', info.path]);
    await updateMap(ref.projectPath, ref.workId, (map) => {
      const session = map.sessions.find((candidate) => candidate.id === ref.sessionId);
      if (session?.worktree) session.worktree.removedAt = new Date().toISOString();
    });
    const depsSeeder = {
      run: vi.fn(async () => ({ at: '2026-11-11T10:00:00.000Z', cloned: 1, first: 'node_modules' })),
    };

    const service = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity(), { depsSeeder });
    await service.launch(ref, 'launch');

    const map = readStoredMap(ref.projectPath, ref.workId);
    const notes = map.messages.filter((m) => m.from === SYSTEM && m.to.includes(ref.sessionId) && m.kind === 'note');
    expect(notes).toHaveLength(1);
    expect(notes[0]?.text).toBe(
      `Your worktree folder was removed while this session was not running and is restored from branch \`${info.branch}\`. Its commits are intact. Dependencies: \`node_modules\` was cloned from the main checkout; lock files match, no install is needed.`,
    );
    await service.stop(ref);
  });

  it('запись без removedAt и без каталога поднимается', async () => {
    const { ref, info } = await sessionWithCopy();
    setEnv('STUB_ARGS_FILE', await tempArgsFile());
    await rm(info.path, { recursive: true, force: true });

    const service = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity());
    await service.launch(ref, 'launch');

    expect(existsSync(info.path)).toBe(true);
    await service.stop(ref);
  });

  it('sweepGuard не зовёт run у живой сессии', async () => {
    const { ref } = await sessionWithCopy();
    setEnv('STUB_ARGS_FILE', await tempArgsFile());
    const service = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity());
    await service.launch(ref, 'launch');
    const run = vi.fn(async () => 'ok');

    expect(await service.sweepGuard(ref, run)).toBeNull();
    expect(run).not.toHaveBeenCalled();
    await service.stop(ref);
  });

  it('запуск ждёт идущую уборку', async () => {
    const { ref, info } = await sessionWithCopy();
    setEnv('STUB_ARGS_FILE', await tempArgsFile());
    await rm(info.path, { recursive: true, force: true });
    const service = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity());
    const events: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const sweep = service.sweepGuard(ref, async () => {
      await gate;
      events.push('sweep-done');
    });
    const launched = service.launch(ref, 'launch').then(() => {
      events.push(existsSync(info.path) ? 'launched' : 'launched-without-copy');
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(events).toEqual([]);

    release();
    await Promise.all([sweep, launched]);
    expect(events).toEqual(['sweep-done', 'launched']);
    await service.stop(ref);
  });
});

describe('скилл parley при запуске сессии (кусок 10 плана комнат)', () => {
  const skillIn = (dir: string): string => path.join(dir, '.agents', 'skills', 'parley', 'SKILL.md');
  const aliasIn = (dir: string): string => path.join(dir, '.claude', 'skills', 'parley');
  const porcelain = async (dir: string): Promise<string> =>
    (await runGit('git', ['-C', dir, 'status', '--porcelain', '-uall'])).stdout;

  it('создание сессии кладёт скилл в проект: канонная копия, симлинк для Claude Code, строки в info/exclude', async () => {
    await initGitProject(project);
    const work = await createWork(project, { title: 'Работа', goal: '' });
    setEnv('STUB_ARGS_FILE', await tempArgsFile());

    const service = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity());
    const ref = await service.create({
      projectPath: project,
      workId: work.work.id,
      provider: 'claude',
      label: 'бэкенд',
      task: '',
      parent: null,
    });

    expect(await readFile(skillIn(project), 'utf8')).toBe(SKILL_MD);
    expect((await lstat(aliasIn(project))).isSymbolicLink()).toBe(true);
    expect(await readlink(aliasIn(project))).toBe(path.join('..', '..', '.agents', 'skills', 'parley'));
    const status = await porcelain(project);
    expect(status).not.toContain('.agents');
    expect(status).not.toContain('.claude');

    await service.stop(ref);
  });

  it('прежняя установка под именем harnas (учёт в .harnas) при запуске убирается, новый скилл встаёт на её место', async () => {
    await initGitProject(project);
    // Проект, каким его оставила прошлая сборка: каталог состояния `.harnas`, в нём учёт, на диске — папка и симлинк.
    const oldStub = 'заглушка прежней сборки\n';
    const legacyDir = path.join(project, '.agents', 'skills', 'harnas');
    const legacyLink = path.join(project, '.claude', 'skills', 'harnas');
    await mkdir(legacyDir, { recursive: true });
    await writeFile(path.join(legacyDir, 'SKILL.md'), oldStub, 'utf8');
    await mkdir(path.dirname(legacyLink), { recursive: true });
    await symlink(path.join('..', '..', '.agents', 'skills', 'harnas'), legacyLink);
    await mkdir(path.join(project, '.harnas'));
    await writeFile(
      path.join(project, '.harnas', 'skills-receipt.json'),
      JSON.stringify({
        version: 1,
        entries: {
          [legacyDir]: { kind: 'dir', sha256: createHash('sha256').update(oldStub).digest('hex') },
          [legacyLink]: { kind: 'symlink', target: '../../.agents/skills/harnas' },
        },
      }),
      'utf8',
    );
    const work = await createWork(project, { title: 'Работа', goal: '' });
    setEnv('STUB_ARGS_FILE', await tempArgsFile());

    const service = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity());
    const ref = await service.create({
      projectPath: project,
      workId: work.work.id,
      provider: 'claude',
      label: 'бэкенд',
      task: '',
      parent: null,
    });

    expect(existsSync(legacyDir)).toBe(false);
    expect(existsSync(legacyLink)).toBe(false);
    expect(await readFile(skillIn(project), 'utf8')).toBe(SKILL_MD);
    expect((await lstat(aliasIn(project))).isSymbolicLink()).toBe(true);
    // Проект остался при прежнем каталоге состояния: нового `.parley` рядом с `.harnas` не завелось.
    expect(existsSync(path.join(project, '.parley'))).toBe(false);
    const status = await porcelain(project);
    expect(status).not.toContain('.agents');
    expect(status).not.toContain('.claude');

    await service.stop(ref);
  });

  it('сессия со своим worktree: скилл и в worktree, где стартует стаб, и в проекте; git status обоих чист', async () => {
    await initGitProject(project);
    const work = await createWork(project, { title: 'Работа', goal: '' });
    const argsFile = await tempArgsFile();
    setEnv('STUB_ARGS_FILE', argsFile);
    setEnv('PARLEY_WORKTREE_ROOT', await tempWorktreeRoot());

    const service = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity());
    const ref = await service.create({
      projectPath: project,
      workId: work.work.id,
      provider: 'claude',
      label: 'бэкенд',
      task: 'сделай штуку',
      parent: null,
      worktree: true,
    });

    const args = await readArgs(argsFile);
    const worktree = (await readMap(project, work.work.id)).sessions.find((item) => item.id === ref.sessionId)
      ?.worktree?.path as string;
    expect(await realpath(args.cwd)).toBe(await realpath(worktree));
    // Скилл лежит уже к моменту старта процесса: агент видит его с первого хода.
    expect(await readFile(skillIn(worktree), 'utf8')).toBe(SKILL_MD);
    expect((await lstat(aliasIn(worktree))).isSymbolicLink()).toBe(true);
    expect(await readFile(skillIn(project), 'utf8')).toBe(SKILL_MD);
    for (const dir of [project, worktree]) {
      const status = await porcelain(dir);
      expect(status, dir).not.toContain('.agents');
      expect(status, dir).not.toContain('.claude');
    }

    await service.stop(ref);
  });

  it('agentSkills выключена: ни файла, ни учёта, сессия всё равно запускается', async () => {
    const work = await createWork(project, { title: 'Работа', goal: '' });
    const argsFile = await tempArgsFile();
    setEnv('STUB_ARGS_FILE', argsFile);
    setEnv('PARLEY_AGENT_SKILLS', '0');

    const service = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity());
    const ref = await service.create({
      projectPath: project,
      workId: work.work.id,
      provider: 'claude',
      label: 'бэкенд',
      task: 'сделай штуку',
      parent: null,
    });

    await readArgs(argsFile);
    expect(existsSync(path.join(project, '.agents'))).toBe(false);
    expect(existsSync(path.join(project, '.claude'))).toBe(false);
    expect(existsSync(path.join(project, '.parley', 'skills-receipt.json'))).toBe(false);
    expect(existsSync(path.join(project, 'PARLEY.md'))).toBe(true);
    expect(JSON.parse(await readFile(path.join(project, '.parley', 'parley-md-receipt.json'), 'utf8')).created).toBe(true);

    await service.stop(ref);
  });

  it('чужой скилл в проекте не тронут; сессия стартует, окно получает одно host.notice на два запуска', async () => {
    const work = await createWork(project, { title: 'Работа', goal: '' });
    const argsFile = await tempArgsFile();
    setEnv('STUB_ARGS_FILE', argsFile);
    await mkdir(path.dirname(skillIn(project)), { recursive: true });
    await writeFile(skillIn(project), 'скилл команды\n', 'utf8');

    const service = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity());
    const create = (label: string) =>
      service.create({
        projectPath: project,
        workId: work.work.id,
        provider: 'claude',
        label,
        task: 'сделай штуку',
        parent: null,
      });
    const first = await create('один');
    await readArgs(argsFile);
    const second = await create('два');

    expect(await readFile(skillIn(project), 'utf8')).toBe('скилл команды\n');
    expect(existsSync(aliasIn(project))).toBe(false);
    const notices = broadcasts.filter((item) => item.event === 'host.notice' && (item.data as { kind: string }).kind === 'skill-foreign');
    expect(notices).toHaveLength(1);
    expect(notices[0]?.data).toMatchObject({ kind: 'skill-foreign', ref: null });

    await service.stop(first);
    await service.stop(second);
  });
});

describe('модель и усилие из сохранённой карты', () => {
  it('сохранённая pending запускается с записанными моделью и усилием: флаги в argv стаба', async () => {
    const work = await createWork(project, { title: 'Работа', goal: '' });
    const argsFile = await tempArgsFile();
    setEnv('STUB_ARGS_FILE', argsFile);
    // Сохранённые параметры применяются при явном запуске.
    const sessionId = await createPendingSession(project, work.work.id, {
      provider: 'claude',
      label: 'бэкенд',
      task: 'сделай штуку',
      model: 'opus',
      effort: 'high',
    });
    const ref: SessionRef = { projectPath: project, workId: work.work.id, sessionId };

    const service = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity());
    await service.launch(ref, 'launch');

    const args = await readArgs(argsFile);
    expect(args.argv[args.argv.indexOf('--model') + 1]).toBe('opus');
    expect(args.argv[args.argv.indexOf('--effort') + 1]).toBe('high');

    await service.stop(ref);
  });
});

describe('lean: решение при создании и запуск по записи в карте (часть C, C2.2)', () => {
  const LEAN_FLAG = '--strict-mcp-config';

  it('все пути создания пишут явный lean в запись сессии; окно без поля — ключа нет', async () => {
    const work = await createWork(project, { title: 'Работа', goal: '' });
    setEnv('STUB_ARGS_FILE', await tempArgsFile());
    const service = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity());
    const base = { projectPath: project, provider: 'claude', label: '' };

    for (const lean of [true, false]) {
      // Тихий старт, новая работа под быструю сессию, `pending` с задачей.
      const refs = [
        await service.create({ ...base, workId: work.work.id, task: '', parent: null, lean }),
        await service.create({ ...base, workId: null, task: '', parent: null, lean }),
        await service.create({ ...base, workId: work.work.id, task: 'сделай штуку', parent: null, lean }),
      ];
      for (const ref of refs) {
        const map = await readMap(ref.projectPath, ref.workId);
        expect(map.sessions.find((candidate) => candidate.id === ref.sessionId)?.lean, `${ref.sessionId} lean=${lean}`).toBe(lean);
        await service.stop(ref);
      }
    }

    // Одиночная сессия из окна без поля (и старое окно): lean нет, как до этого куска, — настройка leanAgents
    // её не касается, даже включённая.
    await saveConfig({ leanAgents: true });
    const plain = [
      await service.create({ ...base, workId: work.work.id, task: '', parent: null }),
      await service.create({ ...base, workId: work.work.id, task: 'сделай штуку', parent: null }),
    ];
    for (const ref of plain) {
      const session = (await readMap(ref.projectPath, ref.workId)).sessions.find((candidate) => candidate.id === ref.sessionId);
      expect(session).toBeDefined();
      expect(Object.keys(session ?? {}), ref.sessionId).not.toContain('lean');
      await service.stop(ref);
    }
  });

  it('явный lean: true у одиночной сессии доезжает до argv; без поля и с lean: false — флага нет', async () => {
    const work = await createWork(project, { title: 'Работа', goal: '' });
    const service = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity());
    const argvOf = async (lean?: boolean): Promise<string[]> => {
      const argsFile = await tempArgsFile();
      setEnv('STUB_ARGS_FILE', argsFile);
      const ref = await service.create({
        projectPath: project,
        workId: work.work.id,
        provider: 'claude',
        label: '',
        task: '',
        parent: null,
        ...(lean === undefined ? {} : { lean }),
      });
      const { argv } = await readArgs(argsFile);
      await service.stop(ref);
      return argv;
    };

    expect(await argvOf(true)).toContain(LEAN_FLAG);
    expect(await argvOf(false)).not.toContain(LEAN_FLAG);
    expect(await argvOf()).not.toContain(LEAN_FLAG);
  });

  it('resume lean-сессии собирает запуск с теми же lean-флагами, что и первый запуск', async () => {
    const work = await createWork(project, { title: 'Работа', goal: '' });
    const argsFile = await tempArgsFile();
    setEnv('STUB_ARGS_FILE', argsFile);
    const service = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity());
    const ref = await service.create({
      projectPath: project,
      workId: work.work.id,
      provider: 'claude',
      label: '',
      task: 'сделай штуку',
      parent: null,
      lean: true,
    });
    const first = (await readArgs(argsFile)).argv;
    await service.stop(ref);
    expect(first).toContain(LEAN_FLAG);

    // Второй запуск перезапишет файл стаба: убираем первый, чтобы прочитать именно resume.
    await rm(argsFile);
    await service.launch(ref, 'resume');
    const resumed = (await readArgs(argsFile)).argv;
    await service.stop(ref);

    expect(resumed).toContain('--resume');
    expect(resumed).toContain(LEAN_FLAG);
  });

  it('сессия без lean в записи после resume по-прежнему без lean-флагов, даже при leanAgents: true', async () => {
    await saveConfig({ leanAgents: true });
    const work = await createWork(project, { title: 'Работа', goal: '' });
    const argsFile = await tempArgsFile();
    setEnv('STUB_ARGS_FILE', argsFile);
    const service = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity());
    const ref = await service.create({
      projectPath: project,
      workId: work.work.id,
      provider: 'claude',
      label: '',
      task: 'сделай штуку',
      parent: null,
    });
    await readArgs(argsFile);
    await service.stop(ref);

    await rm(argsFile);
    await service.launch(ref, 'resume');
    const resumed = (await readArgs(argsFile)).argv;
    await service.stop(ref);

    expect(resumed).toContain('--resume');
    expect(resumed).not.toContain(LEAN_FLAG);
  });

  it('pending с lean в записи запускается явно с lean-флагами', async () => {
    const work = await createWork(project, { title: 'Работа', goal: '' });
    const argsFile = await tempArgsFile();
    setEnv('STUB_ARGS_FILE', argsFile);
    // Сохранённое решение lean применяется при явном запуске.
    const sessionId = await createPendingSession(project, work.work.id, {
      provider: 'claude',
      label: 'бэкенд',
      task: 'сделай штуку',
      lean: true,
    });
    const ref: SessionRef = { projectPath: project, workId: work.work.id, sessionId };

    const service = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity());
    await service.launch(ref, 'launch');

    expect((await readArgs(argsFile)).argv).toContain(LEAN_FLAG);
    await service.stop(ref);
  });
});

describe('session layer warnings and final spawn budget', () => {
  const roomy = async () => ({ argMax: 1048576, pointerSize: 8 });
  const makeRef = async (projectPath = project, provider = 'claude'): Promise<SessionRef> => {
    const work = await createWork(projectPath, { title: 'Layer budget', goal: '' });
    const sessionId = await createPendingSession(projectPath, work.work.id, { provider, label: 'fixture', task: 'Use fixtures' });
    return { projectPath, workId: work.work.id, sessionId };
  };

  it('checks the final registered hook token and inherited env, refuses before PTY and unregisters', async () => {
    setEnv('PARLEY_HOME', path.join(project, 'home'));
    setEnv('P09_PRIVATE_ENV', 'private-environment-value'.repeat(3000));
    const host = fakeHost();
    const pty = createPtyManager(host);
    const start = vi.spyOn(pty, 'start');
    const unregister = vi.fn();
    const token = 'private-hook-token'.repeat(3000);
    const registered = vi.fn(() => token);
    const service = createSessionsService(host, fakeWorks(), pty, fakeActivity(), {
      hooks: { url: () => 'http://127.0.0.1:4321/hooks', register: registered, unregister },
      providerVersions: { ready: Promise.resolve(), get: () => '999.0.0' },
      spawnLimits: async () => { expect(registered).toHaveBeenCalledTimes(1); return { argMax: 50000, pointerSize: 8 }; },
    });
    const ref = await makeRef();
    await expect(service.launch(ref, 'launch')).rejects.toThrow('spawn-budget-too-large');
    expect(start).not.toHaveBeenCalled();
    expect(unregister).toHaveBeenCalledWith(ref);
    expect(JSON.stringify(broadcasts)).not.toContain('private-hook-token');
    expect(JSON.stringify(broadcasts)).not.toContain('private-environment-value');
    await service.stopAll();
  });

  it('the hook token is registered with the session agent revision from the launch environment', async () => {
    setEnv('PARLEY_HOME', path.join(project, 'home'));
    const host = fakeHost();
    const pty = createPtyManager(host);
    const registered = vi.fn(() => 'token');
    const service = createSessionsService(host, fakeWorks(), pty, fakeActivity(), {
      hooks: { url: () => 'http://127.0.0.1:4321/hooks', register: registered, unregister: vi.fn() },
      providerVersions: { ready: Promise.resolve(), get: () => '999.0.0' },
      spawnLimits: async () => ({ argMax: 50000, pointerSize: 8 }),
    });
    const ref = await makeRef();
    await updateMap(project, ref.workId, map => { map.sessions.find(item => item.id === ref.sessionId)!.agentRevision = 'rev-test'; });
    await service.launch(ref, 'launch').catch(() => {});
    expect(registered).toHaveBeenCalledTimes(1);
    expect((registered.mock.calls[0] as unknown[])[3]).toBe('rev-test');
    await service.stopAll();
  });

  it('an unknown native limit fails before PTY, without claiming a guessed budget', async () => {
    setEnv('PARLEY_HOME', path.join(project, 'home'));
    const host = fakeHost();
    const pty = createPtyManager(host);
    const start = vi.spyOn(pty, 'start');
    const service = createSessionsService(host, fakeWorks(), pty, fakeActivity(), { spawnLimits: async () => null });
    await expect(service.launch(await makeRef(), 'launch')).rejects.toThrow('spawn-budget-unavailable');
    expect(start).not.toHaveBeenCalled();
    await service.stopAll();
  });

  it('native E2BIG never forwards the native error text or final environment', async () => {
    setEnv('PARLEY_HOME', path.join(project, 'home'));
    const host = fakeHost();
    const pty = createPtyManager(host);
    vi.spyOn(pty, 'start').mockImplementation(() => { throw Object.assign(new Error('PRIVATE_NATIVE_COMMAND_AND_ENV'), { code: 'E2BIG' }); });
    const service = createSessionsService(host, fakeWorks(), pty, fakeActivity(), { spawnLimits: roomy });
    const error = await service.launch(await makeRef(), 'launch').catch((caught: unknown) => caught);
    expect(String(error)).toContain('spawn-budget-too-large');
    expect(String(error)).not.toContain('PRIVATE_NATIVE_COMMAND_AND_ENV');
    expect(JSON.stringify(broadcasts)).not.toContain('PRIVATE_NATIVE_COMMAND_AND_ENV');
    await service.stopAll();
  });

  it('logs each PARLEY warning attempt but notices once per host/project/code', async () => {
    setEnv('PARLEY_HOME', path.join(project, 'home'));
    await mkdir(path.join(project, 'PARLEY.md'));
    const host = fakeHost();
    const warn = vi.spyOn(host.log, 'warn');
    const pty = createPtyManager(host);
    vi.spyOn(pty, 'start').mockImplementation(() => { throw Object.assign(new Error('fixture'), { code: 'E2BIG' }); });
    const service = createSessionsService(host, fakeWorks(), pty, fakeActivity(), { spawnLimits: roomy });
    const ref = await makeRef();
    for (let i = 0; i < 2; i += 1) await service.launch(ref, 'launch').catch(() => {});
    expect(warn.mock.calls.filter((call) => JSON.stringify(call).includes('parley-md-unreadable'))).toHaveLength(2);
    expect(broadcasts.filter((item) => item.event === 'host.notice' && (item.data as { kind: string }).kind === 'parley-md-unreadable')).toHaveLength(1);
    const otherProject = await mkdtemp(path.join(tmpdir(), 'parley-layer-other-'));
    try {
      await mkdir(path.join(otherProject, 'PARLEY.md'));
      await service.launch(await makeRef(otherProject), 'launch').catch(() => {});
      expect(broadcasts.filter((item) => item.event === 'host.notice' && (item.data as { kind: string }).kind === 'parley-md-unreadable')).toHaveLength(2);
    } finally { await rm(otherProject, { recursive: true, force: true }); }
    await service.stopAll();
  });

  it('override gap notices are global for this host, not repeated per project', async () => {
    const home = path.join(project, 'home');
    setEnv('PARLEY_HOME', home);
    await mkdir(home);
    await writeFile(path.join(home, 'providers.json'), JSON.stringify({ codex: { args: ['{prompt}'] } }));
    setEnv('PARLEY_CODEX_BIN', STUB);
    const host = fakeHost();
    const warn = vi.spyOn(host.log, 'warn');
    const pty = createPtyManager(host);
    vi.spyOn(pty, 'start').mockImplementation(() => { throw Object.assign(new Error('fixture'), { code: 'E2BIG' }); });
    const service = createSessionsService(host, fakeWorks(), pty, fakeActivity(), { spawnLimits: roomy });
    const otherProject = await mkdtemp(path.join(tmpdir(), 'parley-layer-other-'));
    try {
      const gapWarnings = (): number => warn.mock.calls.filter((call) => JSON.stringify(call).includes('provider-override-gap')).length;
      // В журнал каждый запуск пишет все свои пробелы шаблона (`{developerInstructions}`, `{trust}`/`{approvals}`), второй проект — столько же.
      await service.launch(await makeRef(project, 'codex'), 'launch').catch(() => {});
      const perLaunch = gapWarnings();
      expect(perLaunch).toBeGreaterThan(0);
      await service.launch(await makeRef(otherProject, 'codex'), 'launch').catch(() => {});
      expect(gapWarnings()).toBe(2 * perLaunch);
      expect(broadcasts.filter((item) => item.event === 'host.notice' && (item.data as { kind: string }).kind === 'provider-override-gap')).toHaveLength(1);
    } finally { await rm(otherProject, { recursive: true, force: true }); }
    await service.stopAll();
  });
});

describe('PARLEY.md before every host launch', () => {
  it.each(['launch', 'new', 'resume'] as const)('accounts once before %s; deletion is preserved on another attempt', async (mode) => {
    setEnv('PARLEY_AGENT_SKILLS', '0');
    const work = await createWork(project, { title: 'Rules', goal: '' });
    const sessionId = await createPendingSession(project, work.work.id, { provider: 'claude', label: 'fixture', task: '' });
    const ref = { projectPath: project, workId: work.work.id, sessionId };
    const host = fakeHost();
    const pty = createPtyManager(host);
    const start = vi.spyOn(pty, 'start').mockImplementation(() => {
      expect(existsSync(path.join(project, 'PARLEY.md'))).toBe(true);
      throw Object.assign(new Error('fixture'), { code: 'E2BIG' });
    });
    const sessions = createSessionsService(host, fakeWorks(), pty, fakeActivity());
    await expect(sessions.launch(ref, mode)).rejects.toThrow('spawn-budget-too-large');
    expect(start).toHaveBeenCalledOnce();
    expect(broadcasts.filter((item) => item.event === 'host.notice' && (item.data as { kind: string }).kind === 'parley-md-created')).toHaveLength(1);
    await rm(path.join(project, 'PARLEY.md'));
    start.mockImplementation(() => { throw Object.assign(new Error('fixture'), { code: 'E2BIG' }); });
    await expect(sessions.launch(ref, mode)).rejects.toThrow('spawn-budget-too-large');
    expect(existsSync(path.join(project, 'PARLEY.md'))).toBe(false);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('an initial receipt permission failure leaves PARLEY.md absent and still reaches PTY', async () => {
    setEnv('PARLEY_AGENT_SKILLS', '0');
    const work = await createWork(project, { title: 'Rules', goal: '' });
    const sessionId = await createPendingSession(project, work.work.id, { provider: 'claude', label: 'fixture', task: '' });
    const ref = { projectPath: project, workId: work.work.id, sessionId };
    const host = fakeHost();
    const warning = vi.spyOn(host.log, 'warn');
    const pty = createPtyManager(host);
    const start = vi.spyOn(pty, 'start').mockImplementation(() => { throw Object.assign(new Error('fixture'), { code: 'E2BIG' }); });
    const sessions = createSessionsService(host, fakeWorks(), pty, fakeActivity());
    await chmod(path.join(project, '.parley'), 0o500);
    try {
      await expect(sessions.launch(ref, 'new')).rejects.toThrow('spawn-budget-too-large');
      expect(start).toHaveBeenCalledOnce();
      expect(warning.mock.calls.some(([message]) => message.includes('could not create PARLEY.md'))).toBe(true);
      expect(existsSync(path.join(project, 'PARLEY.md'))).toBe(false);
    } finally { await chmod(path.join(project, '.parley'), 0o700); }
  });

  it('broken accounting logs once per host/project and never prevents a PTY launch attempt', async () => {
    setEnv('PARLEY_AGENT_SKILLS', '0');
    const work = await createWork(project, { title: 'Rules', goal: '' });
    const sessionId = await createPendingSession(project, work.work.id, { provider: 'claude', label: 'fixture', task: '' });
    const ref = { projectPath: project, workId: work.work.id, sessionId };
    await mkdir(path.join(project, '.parley', 'parley-md-receipt.json'));
    const host = fakeHost();
    const warning = vi.spyOn(host.log, 'warn');
    const pty = createPtyManager(host);
    const start = vi.spyOn(pty, 'start').mockImplementation(() => { throw Object.assign(new Error('fixture'), { code: 'E2BIG' }); });
    const sessions = createSessionsService(host, fakeWorks(), pty, fakeActivity());
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(sessions.launch(ref, 'new')).rejects.toThrow('spawn-budget-too-large');
    }
    expect(start).toHaveBeenCalledTimes(2);
    expect(warning.mock.calls.filter(([message]) => message.includes('accounting'))).toHaveLength(1);
    expect(existsSync(path.join(project, 'PARLEY.md'))).toBe(false);
  });
});


describe('current role delivery and explicit session choices', () => {
  it.each([{ model: '', cleared: false }, { model: null, cleared: true }])('keeps legacy empty model omitted and exact null explicit ($cleared)', async ({ model, cleared }) => {
    setEnv('PARLEY_HOME', path.join(project, 'home'));
    const { work } = await createWork(project, { title: 'Roles', goal: '' });
    const argsFile = await tempArgsFile();
    setEnv('STUB_ARGS_FILE', argsFile);
    const service = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity());
    const ref = await service.create({ projectPath: project, workId: work.id, provider: 'claude', label: 'Plan', task: 'Plan', parent: null, role: { source: 'builtin', name: 'planner' }, model, ...(cleared ? { effort: null } : {}) });
    try {
      const stored = (await readMap(project, work.id)).sessions.find(item => item.id === ref.sessionId)!;
      expect(stored.role).toEqual({ source: 'builtin', name: 'planner' });
      expect(Object.hasOwn(stored, 'agent')).toBe(false);
      expect(Object.hasOwn(stored, 'model')).toBe(cleared);
      expect(Object.hasOwn(stored, 'effort')).toBe(cleared);
      const args = await readArgs(argsFile);
      expect(args.argv[args.argv.indexOf('--disallowedTools') + 1]).toBe('Edit,Write,NotebookEdit');
      if (cleared) {
        expect(args.argv).not.toContain('--model'); expect(args.argv).not.toContain('--effort');
      } else {
        expect(args.argv[args.argv.indexOf('--model') + 1]).toBe('opus');
        expect(args.argv[args.argv.indexOf('--effort') + 1]).toBe('high');
      }
    } finally { await service.stop(ref); }
  });
  it('rejects mandatory role channel gaps and alias conflicts before map or PTY mutation', async () => {
    const home = path.join(project, 'home'); setEnv('PARLEY_HOME', home);
    const { work } = await createWork(project, { title: 'Roles', goal: '' });
    const pty = createPtyManager(fakeHost()); const start = vi.spyOn(pty, 'start');
    const service = createSessionsService(fakeHost(), fakeWorks(), pty, fakeActivity());
    const input = { projectPath: project, workId: work.id, provider: 'claude', label: 'Plan', task: 'Plan', parent: null, role: { source: 'builtin' as const, name: 'planner' } };
    await expect(service.create({ ...input, agent: 'legacy' })).rejects.toThrow('agent-and-role-conflict');
    await mkdir(home, { recursive: true });
    await writeFile(path.join(home, 'providers.json'), JSON.stringify({ claude: { resumeArgs: ['--resume', '{providerSessionId}', '--append-system-prompt', '{systemPrompt}'] } }));
    await expect(service.create(input)).rejects.toThrow('role-permissions-unavailable');
    expect((await readMap(project, work.id)).sessions).toHaveLength(0);
    expect(start).not.toHaveBeenCalled();
  });
});


describe('removed role warning delivery', () => {
  it('logs each attempt but shows the safe warning once for each participant', async () => {
    setEnv('PARLEY_HOME', path.join(project, 'home'));
    const { work } = await createWork(project, { title: 'Roles', goal: '' });
    const host = fakeHost(); const warn = vi.fn(); host.log.warn = warn;
    const service = createSessionsService(host, fakeWorks(), createPtyManager(host), fakeActivity(), { roleCatalog: async () => buildRoleCatalog() });
    const sessionId = await createPendingSession(project, work.id, { provider: 'claude', label: 'Old role', task: 'Continue', role: { source: 'claude', name: 'removed' } });
    const ref = { projectPath: project, workId: work.id, sessionId };
    try {
      await service.launch(ref, 'new'); await service.stop(ref);
      await service.launch(ref, 'new'); await service.stop(ref);
      const notices = broadcasts.filter(item => item.event === 'host.notice' && (item.data as { kind: string }).kind === 'role-missing');
      expect(notices).toHaveLength(1);
      expect(notices[0]?.data).toMatchObject({ kind: 'role-missing', ref });
      expect(JSON.stringify(notices)).not.toContain('removed');
      expect(warn.mock.calls.filter(args => (args[1] as { code?: string } | undefined)?.code === 'role-missing')).toHaveLength(2);
    } finally { await service.stopAll(); }
  });
});

describe('participant native context launch binding', () => {
  it('forwards the actual LaunchPlan revision into the successful PID/start stamp', async () => {
    setEnv('PARLEY_SKILL_NAVIGATOR', '1'); setEnv('PARLEY_CODEX_BIN', STUB);
    const work = await createWork(project, { title: 'Bound native context', goal: '' });
    const argsFile = await tempArgsFile(); setEnv('STUB_ARGS_FILE', argsFile);
    const service = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity());
    let ref: SessionRef | undefined;
    try {
      ref = await service.create({ projectPath: project, workId: work.work.id, provider: 'codex', label: 'Context', task: 'Review', parent: null });
      // Навигатор при запуске читает каталог Codex тем же бинарём (`app-server`): заглушка успевает записать и этот вызов.
      await waitFor(async () => {
        try { return (JSON.parse(await readFile(argsFile, 'utf8')) as StubArgs).argv.some((arg) => arg.startsWith('mcp_servers.parley=')); } catch { return false; }
      }, REAL_PROCESS_WAIT_MS);
      const args = await readArgs(argsFile);
      const value = JSON.parse(await readFile(path.join(project, '.parley/local/native-context', work.work.id, `${ref.sessionId}.json`), 'utf8'));
      const session = (await readMap(project, work.work.id)).sessions.find(item => item.id === ref!.sessionId)!;
      expect(value.process).toEqual({ pid: session.pid, startedAtProcess: session.startedAtProcess });
      expect(value.process.pid).toBeGreaterThan(0); expect(value.process.startedAtProcess).toBeTypeOf('string');
      expect(args.argv.find(arg => arg.startsWith('mcp_servers.parley='))).toContain(`PARLEY_NATIVE_CONTEXT_REVISION=${JSON.stringify(value.revision)}`);
      expect(value.configArgs).toEqual([]);
    } finally {
      if (ref) await service.stop(ref);
      await rm(path.dirname(argsFile), { recursive: true, force: true });
    }
  });
});

describe('setChoice(): выбор модели и effort в записи сессии (спека нормалайзера, 5.5)', () => {
  it('значение пишет поле, null пишется как явный Default, undefined оставляет как было', async () => {
    const work = await createWork(project, { title: 'Работа', goal: '' });
    const sessionId = await createPendingSession(project, work.work.id, {
      provider: 'claude',
      label: 'бэкенд',
      task: 'т',
      model: 'opus',
      effort: 'high',
    });
    const ref: SessionRef = { projectPath: project, workId: work.work.id, sessionId };
    const service = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity());
    const session = async () =>
      (await readMap(project, work.work.id)).sessions.find((candidate) => candidate.id === sessionId);

    await service.setChoice(ref, { effort: 'xhigh' });
    expect(await session()).toMatchObject({ model: 'opus', effort: 'xhigh' });

    await service.setChoice(ref, { model: 'haiku', effort: null });
    const cleared = await session();
    expect(cleared?.model).toBe('haiku');
    expect(cleared?.effort).toBeNull();

    await service.setChoice(ref, { model: null });
    expect((await session())?.model).toBeNull();
  });

  it('сессии нет в карте — not_found', async () => {
    const work = await createWork(project, { title: 'Работа', goal: '' });
    const service = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity());

    await expect(
      service.setChoice({ projectPath: project, workId: work.work.id, sessionId: 's-99' }, { effort: 'low' }),
    ).rejects.toMatchObject({ name: 'HostError', code: 'not_found' });
  });
});

describe('atPrompt и busyError: агент у приглашения (спека нормалайзера, 5.7–5.8)', () => {
  const live = (activity: string): SessionLive =>
    ({ activity: { activity, tasks: [] }, metrics: null }) as unknown as SessionLive;

  it('idle и unseen — у приглашения; working, blocked и нет сведений — занят', () => {
    expect(atPrompt(live('idle'))).toBe(true);
    expect(atPrompt(live('unseen'))).toBe(true);
    expect(atPrompt(live('working'))).toBe(false);
    expect(atPrompt(live('blocked'))).toBe(false);
    expect(atPrompt(undefined)).toBe(false);
  });

  it('отказ «занят» — conflict с причиной busy и текстом для окна', () => {
    expect(busyError('Wait until the agent is idle')).toMatchObject({
      name: 'HostError',
      code: 'conflict',
      message: 'Wait until the agent is idle',
      data: { reason: 'busy' },
    });
  });

  it('createSwitchLock: вторая смена той же сессии, пока идёт первая, — busy; соседняя не ждёт; сбой замок снимает', async () => {
    const lock = createSwitchLock();
    const ref: SessionRef = { projectPath: '/p', workId: 'w-1', sessionId: 's-01' };
    let release: () => void = () => {};
    const first = lock(ref, () => new Promise<string>((resolve) => {
      release = () => resolve('первая');
    }));

    await expect(lock(ref, async () => 'вторая')).rejects.toMatchObject({
      name: 'HostError',
      code: 'conflict',
      data: { reason: 'busy' },
    });
    await expect(lock({ ...ref, sessionId: 's-02' }, async () => 'соседняя')).resolves.toBe('соседняя');
    // `pty.send` по `held` узнаёт, что смена идёт: клавиши смены в PTY, текст среди них не нужен.
    expect(lock.held(ref)).toBe(true);
    expect(lock.held({ ...ref, sessionId: 's-02' })).toBe(false);
    release();
    await expect(first).resolves.toBe('первая');
    expect(lock.held(ref)).toBe(false);
    await expect(lock(ref, async () => {
      throw new Error('сбой');
    })).rejects.toThrow('сбой');
    expect(lock.held(ref)).toBe(false);
    await expect(lock(ref, async () => 'после сбоя')).resolves.toBe('после сбоя');
  });
});

describe('setModel(): смена модели (спека нормалайзера, 5.8)', () => {
  let claudeRoot = '';

  beforeEach(async () => {
    claudeRoot = await mkdtemp(path.join(tmpdir(), 'parley-sessions-claude-'));
    // План resume ищет транскрипт Claude Code во временном корне, а не в ~/.claude.
    setEnv('PARLEY_CLAUDE_PROJECTS_DIR', claudeRoot);
  });

  afterEach(async () => {
    await rm(claudeRoot, { recursive: true, force: true });
  });

  /** Активность-подмена: сессия в заданном состоянии и с заданными субагентами. */
  function activityAt(state: string, tasks: Array<{ background: boolean }> = []): ActivityService {
    return {
      ...fakeActivity(),
      get: () => ({ activity: { activity: state, tasks }, metrics: null }),
    } as unknown as ActivityService;
  }

  /** Живая сессия claude на opus · xhigh; транскрипт разговора есть — resume пойдёт через `--resume`. */
  async function liveSession(
    activity: ActivityService,
  ): Promise<{ service: SessionsService; pty: PtyManager; ref: SessionRef; argsFile: string; uuid: string }> {
    const work = await createWork(project, { title: 'Работа', goal: '' });
    const argsFile = await tempArgsFile();
    setEnv('STUB_ARGS_FILE', argsFile);
    const pty = createPtyManager(fakeHost());
    const service = createSessionsService(fakeHost(), fakeWorks(), pty, activity);
    const ref = await service.create({
      projectPath: project,
      workId: work.work.id,
      provider: 'claude',
      label: '',
      task: '',
      parent: null,
      model: 'opus',
      effort: 'xhigh',
    });
    const { argv } = await readArgs(argsFile);
    const uuid = argv[argv.indexOf('--session-id') + 1] as string;
    await mkdir(path.join(claudeRoot, 'project'), { recursive: true });
    await writeFile(path.join(claudeRoot, 'project', `${uuid}.jsonl`), '{"type":"user"}\n', 'utf8');
    await rm(argsFile);
    return { service, pty, ref, argsFile, uuid };
  }

  const sessionOf = async (ref: SessionRef) =>
    (await readMap(ref.projectPath, ref.workId)).sessions.find((candidate) => candidate.id === ref.sessionId);

  it('реальная смена модели закрывает отрезок расхода привязкой reason model; та же модель — ничего не пишет (5.9)', async () => {
    const asked: unknown[] = [];
    const usage = {
      input: 100, output: 50, cacheRead: 0, cacheWrite: 0, totalInput: 100,
      source: 'native-index', observedAt: null, stale: false, completeness: 'complete', coverage: 'conversation',
    };
    const metered = {
      ...activityAt('idle'),
      usageResolver: () => ({
        whole: () => null,
        bounds: () => null,
        slice: async (_session: unknown, windows: unknown) => {
          asked.push(windows);
          return usage;
        },
        cost: async () => 0.42,
      }),
    } as unknown as ActivityService;
    const { service, ref, uuid } = await liveSession(metered);
    await service.stop(ref);
    const before = await sessionOf(ref);

    await service.setModel(ref, 'opus');
    expect((await sessionOf(ref))?.previousAgents).toBeUndefined();

    await service.setModel(ref, 'sonnet');
    const after = await sessionOf(ref);
    expect(after?.previousAgents).toHaveLength(1);
    expect(after?.previousAgents?.[0]).toMatchObject({
      provider: 'claude',
      model: 'opus',
      providerSessionId: uuid,
      startedAt: before?.startedAt ?? null,
      reason: 'model',
      carried: 'transcript',
      requestedBy: 'human',
      costUsd: 0.42,
      usage: { input: 100, output: 50 },
    });
    expect(after?.previousAgents?.[0]?.endedAt).toEqual(expect.any(String));
    expect(after?.providerSessionId).toBe(uuid);
    expect(asked).toHaveLength(1);
  });

  it('спящая сессия: только карта, процесс не поднимается; уровень, который есть у новой модели, остаётся', async () => {
    const { service, ref } = await liveSession(activityAt('idle'));
    await service.stop(ref);

    expect(await service.setModel(ref, 'sonnet')).toEqual({ model: 'sonnet', effort: 'xhigh', restarted: false });
    expect(service.live(ref)).toBe(false);
    expect(await sessionOf(ref)).toMatchObject({ model: 'sonnet', effort: 'xhigh', lifecycle: 'sleeping' });
  });

  it('сессия ещё ждёт запуска (pending) — только карта, restarted: false; у GLM своя пара моделей', async () => {
    const work = await createWork(project, { title: 'Работа', goal: '' });
    const sessionId = await createPendingSession(project, work.work.id, {
      provider: 'glm',
      label: 'бэкенд',
      task: 'сделай штуку',
    });
    const ref: SessionRef = { projectPath: project, workId: work.work.id, sessionId };
    const service = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity());

    expect(await service.setModel(ref, 'glm-5.3-flash[1m]')).toEqual({
      model: 'glm-5.3-flash[1m]',
      effort: null,
      restarted: false,
    });
    expect(await sessionOf(ref)).toMatchObject({ model: 'glm-5.3-flash[1m]', lifecycle: 'pending' });
    expect(service.live(ref)).toBe(false);
  });

  it('живая сессия у приглашения: карта, остановка и resume с --model и --effort из карты', async () => {
    const { service, ref, argsFile, uuid } = await liveSession(activityAt('idle'));

    expect(await service.setModel(ref, 'sonnet')).toEqual({ model: 'sonnet', effort: 'xhigh', restarted: true });

    const { argv } = await readArgs(argsFile);
    expect(argv[argv.indexOf('--resume') + 1]).toBe(uuid);
    expect(argv[argv.indexOf('--model') + 1]).toBe('sonnet');
    expect(argv[argv.indexOf('--effort') + 1]).toBe('xhigh');
    expect(await sessionOf(ref)).toMatchObject({ model: 'sonnet', effort: 'xhigh', lifecycle: 'active' });
    expect(service.live(ref)).toBe(true);
    await service.stop(ref);
  });

  it('у Haiku уровней нет: effort в карте — явный Default (null), resume без --effort; unseen — тоже у приглашения', async () => {
    const { service, ref, argsFile } = await liveSession(activityAt('unseen'));

    expect(await service.setModel(ref, 'haiku')).toEqual({ model: 'haiku', effort: null, restarted: true });

    const { argv } = await readArgs(argsFile);
    expect(argv[argv.indexOf('--model') + 1]).toBe('haiku');
    expect(argv).not.toContain('--effort');
    const session = await sessionOf(ref);
    expect(session?.model).toBe('haiku');
    expect(session?.effort).toBeNull();
    await service.stop(ref);
  });

  it('агент работает, ждёт ответа или идут фоновые задачи — conflict busy: процесс жив, карта прежняя', async () => {
    for (const activity of [activityAt('working'), activityAt('blocked'), activityAt('idle', [{ background: true }])]) {
      const { service, ref } = await liveSession(activity);

      await expect(service.setModel(ref, 'sonnet')).rejects.toMatchObject({
        name: 'HostError',
        code: 'conflict',
        data: { reason: 'busy' },
      });
      expect(service.live(ref)).toBe(true);
      expect(await sessionOf(ref)).toMatchObject({ model: 'opus', effort: 'xhigh' });
      await service.stop(ref);
    }
  });

  it('неотправленный текст в поле ввода (в том числе черновик хоста) — conflict busy: процесс тот же, карта прежняя', async () => {
    const { service, pty, ref } = await liveSession(activityAt('idle'));
    const pid = pty.get(ref)?.pid;
    // Указатель будильника — черновик хоста: `hasDraft` его учитывает, как и ввод человека.
    pty.setHostDraft(ref, true);

    await expect(service.setModel(ref, 'sonnet')).rejects.toMatchObject({
      name: 'HostError',
      code: 'conflict',
      message: 'The input field has unsent text; send or clear it first',
      data: { reason: 'busy' },
    });
    expect(pty.get(ref)?.pid).toBe(pid);
    expect(await sessionOf(ref)).toMatchObject({ model: 'opus', effort: 'xhigh' });
    await service.stop(ref);
  });

  it('сессия сейчас запускается — conflict busy: карта прежняя, а не запись «для неживой»', async () => {
    const { service, pty, ref } = await liveSession(activityAt('idle'));
    await service.stop(ref);

    // launch занимает ключ запуска синхронно; процесса ещё нет, и без проверки setModel счёл бы сессию неживой.
    const starting = service.launch(ref, 'resume');
    await expect(service.setModel(ref, 'sonnet')).rejects.toMatchObject({
      name: 'HostError',
      code: 'conflict',
      data: { reason: 'busy' },
    });
    await starting;
    expect(await sessionOf(ref)).toMatchObject({ model: 'opus', effort: 'xhigh' });
    expect(pty.get(ref)).toBeDefined();
    await service.stop(ref);
  });

  it('resume не поднялся — ошибка уходит вызывающему, а в карте уже новая модель', async () => {
    const { service, ref } = await liveSession(activityAt('idle'));
    setEnv('PARLEY_CLAUDE_BIN', path.join(project, 'нет-такого-claude'));

    await expect(service.setModel(ref, 'sonnet')).rejects.toThrow();
    expect(service.live(ref)).toBe(false);
    expect(await sessionOf(ref)).toMatchObject({ model: 'sonnet', effort: 'xhigh', lifecycle: 'sleeping' });
  });

  it('сессия не Claude Code или модель не из списка — bad_request, карта не меняется', async () => {
    const work = await createWork(project, { title: 'Работа', goal: '' });
    const codex = await createPendingSession(project, work.work.id, { provider: 'codex', label: 'a', task: 't' });
    const claude = await createPendingSession(project, work.work.id, {
      provider: 'claude',
      label: 'b',
      task: 't',
      model: 'opus',
    });
    const service = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity());
    const refOf = (sessionId: string): SessionRef => ({ projectPath: project, workId: work.work.id, sessionId });

    await expect(service.setModel(refOf(codex), 'gpt-6-sol')).rejects.toMatchObject({
      name: 'HostError',
      code: 'bad_request',
    });
    await expect(service.setModel(refOf(claude), 'gpt-6-sol')).rejects.toMatchObject({
      name: 'HostError',
      code: 'bad_request',
    });
    expect((await sessionOf(refOf(codex)))?.model).toBeUndefined();
    expect((await sessionOf(refOf(claude)))?.model).toBe('opus');
  });

  it('та же модель, что уже стоит, — без записи и без перезапуска: restarted false, процесс тот же', async () => {
    const { service, pty, ref } = await liveSession(activityAt('idle'));
    const pid = pty.get(ref)?.pid;
    const before = await sessionOf(ref);

    expect(await service.setModel(ref, 'opus')).toEqual({ model: 'opus', effort: 'xhigh', restarted: false });
    expect(pty.get(ref)?.pid).toBe(pid);
    expect(await sessionOf(ref)).toEqual(before);
    await service.stop(ref);
  });

  it('вторая смена, пока идёт первая, — conflict busy: перезапуск один; замок общий с sessions.setEffort', async () => {
    const { service, ref, argsFile } = await liveSession(activityAt('idle'));

    const first = service.setModel(ref, 'sonnet');
    await expect(service.setModel(ref, 'haiku')).rejects.toMatchObject({
      name: 'HostError',
      code: 'conflict',
      data: { reason: 'busy' },
    });
    // Обработчик sessions.setEffort идёт через тот же `exclusive` (Task 10).
    await expect(service.exclusive(ref, async () => 'effort')).rejects.toMatchObject({
      code: 'conflict',
      data: { reason: 'busy' },
    });
    await expect(first).resolves.toEqual({ model: 'sonnet', effort: 'xhigh', restarted: true });

    const { argv } = await readArgs(argsFile);
    expect(argv[argv.indexOf('--model') + 1]).toBe('sonnet');
    expect((await sessionOf(ref))?.model).toBe('sonnet');
    await expect(service.exclusive(ref, async () => 'свободно')).resolves.toBe('свободно');
    await service.stop(ref);
  });
});


describe('agent-created workspace peers', () => {
  it.each(['codex', 'claude'] as const)('enforces autonomous %s policy and TMPDIR at the actual spawn', async provider => {
    // The top-level beforeEach already stubs claude; codex needs the same override so the test passes where no Codex CLI is installed (CI).
    setEnv('PARLEY_CODEX_BIN', STUB);
    const work = await createWork(project, { title: 'Autonomous launch', goal: '' });
    const pty = createPtyManager(fakeHost()), spawn = vi.spyOn(pty, 'start');
    const service = createSessionsService(fakeHost(), fakeWorks(), pty, fakeActivity());
    const attempt = path.join(project, 'attempt');
    const clone = path.join(attempt, 'clone'); await mkdir(clone, { recursive: true }); await mkdir(path.join(clone, '.parley-tmp'));
    try {
      const worker = await service.create({ projectPath: project, workId: work.work.id, provider, label: 'Worker', task: 'Implement', parent: null, requestedBy: ENGINE,
        deferLaunch: true, workspace: { kind: 'clone', path: clone, branch: 'attempt', sha: 'a'.repeat(40) } });
      await service.launch(worker, 'launch', { by: ENGINE });
      const options = spawn.mock.calls.at(-1)![1];
      expect(options.cwd).toBe(clone);
      expect(options.env?.TMPDIR).toBe(path.join(clone, '.parley-tmp'));
      expect(options.env?.HOME).toBe(process.env.HOME);
      if (provider === 'claude') {
        expect(options.args).toEqual(expect.arrayContaining(['--permission-mode', 'auto']));
        expect(options.args).not.toContain('acceptEdits');
        const file = options.args[options.args.indexOf('--settings') + 1]!;
        expect(JSON.parse(await readFile(file, 'utf8')).sandbox).toEqual({ enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, autoAllowBashIfSandboxed: true });
        expect(file).toContain(`/settings/${worker.sessionId}.json`);
      } else expect(options.args).toEqual(expect.arrayContaining(['approval_policy="never"', 'sandbox_workspace_write.exclude_slash_tmp=true', 'sandbox_workspace_write.exclude_tmpdir_env_var=true']));
    } finally { await service.stopAll(); }
  });

  it('persists engine clone cwd and rejects ordinary clone assignment', async () => {
    const work = await createWork(project, { title: 'Engine clone', goal: '' });
    const service = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity());
    const workspace = { kind: 'clone' as const, path: path.join(project, 'clone'), branch: 'attempts/at-0001', sha: 'a'.repeat(40) };
    await mkdir(workspace.path);
    const input = { projectPath: project, workId: work.work.id, provider: 'claude', label: 'Worker', task: 'Implement', parent: null, workspace };
    await expect(service.create(input)).rejects.toMatchObject({ code: 'bad_request' });
    const ref = await service.create({ ...input, requestedBy: ENGINE, deferLaunch: true });
    const session = (await readMap(project, work.work.id)).sessions.find(row => row.id === ref.sessionId)!;
    expect(session.workspace).toEqual(workspace);
    expect(session.worktree).toBeNull();
    const argsFile = await tempArgsFile();
    setEnv('STUB_ARGS_FILE', argsFile);
    try {
      await service.launch(ref, 'launch', { by: ENGINE });
      expect(await realpath((await readArgs(argsFile)).cwd)).toBe(await realpath(workspace.path));
    } finally { await service.stopAll(); }
  });

  it('charges plan-namespaced engine identities to their own room creation budgets', async () => {
    setEnv('PARLEY_ROOM_NEW_SESSIONS', '1');
    const work = await createWork(project, { title: 'Two engine plans', goal: '' });
    const leads = await Promise.all([1, 2].map(i => createPendingSession(project, work.work.id, { provider: 'claude', label: `Lead ${i}`, task: 'Lead', parent: null, contextFrom: [] })));
    const roomIds: string[] = [];
    await updateMap(project, work.work.id, map => {
      map.plans = leads.map((lead, index) => {
        const room = addRoom(map, { title: `Plan ${index}`, creator: lead, members: [lead], lead, mode: 'autonomous' }); roomIds.push(room.id);
        const at = new Date().toISOString(), sha = 'a'.repeat(40);
        const plan: RoomPlan = {
          id: `pl-0${index + 1}`, roomId: room.id, rev: 1, mode: 'autonomous', status: 'active', goal: 'Implement', backlog: [], acceptedAt: at, completedAt: null, cancelledAt: null, completionSummary: null,
          items: [{ id: 1, title: 'Implement', owner: ENGINE, verifier: ENGINE, scope: 'src', after: [], criteria: ['Works'], status: 'ready', evidence: null, note: null, log: [] }],
          autonomous: { criteriaVersion: { 1: 1 }, checks: [], coverage: { 1: { 0: ['verifier'] } },
            budget: { limits: { attemptsPerItem: 3, repairWaves: 3, minutesPerAttempt: 30, sessions: 10, concurrent: 4 }, spent: { attempts: 0, repairWaves: 0, sessions: 0, verifiers: 0, minutes: 0, launches: 0 }, reservations: [] },
            integration: { branch: `integration/pl-0${index + 1}`, baseSha: sha, verifiedHead: sha, candidateHead: null, queue: [], suspended: null }, attempts: [], ops: [], halted: null, seq: { attempt: 0, receipt: 0, check: 0, op: 0 } },
        };
        return startAttempt(plan, { actor: ENGINE, rev: 1, now: at, item: 1, branch: 'attempt', baseSha: sha });
      });
    });
    const service = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity());
    const input = { projectPath: project, workId: work.work.id, provider: 'claude', task: 'Implement', parent: null, requestedBy: ENGINE, deferLaunch: true };
    for (const planId of ['pl-01', 'pl-02']) {
      await service.create({ ...input, label: `${planId}/at-0001/worker/op-0001` });
      await expect(service.create({ ...input, label: `${planId}/at-0001/worker/op-0001` })).rejects.toThrow();
    }
    await service.create({ ...input, label: 'pl-unknown/at-0001/worker/op-0001' });
    const map = await readMap(project, work.work.id);
    expect(map.resources?.spawnedByRoom).toEqual(Object.fromEntries(roomIds.map(id => [id, 1])));
    expect(map.resources?.spawned).toBe(3);
  });
  it('defers engine creation until its separately journaled launch', async () => {
    const work = await createWork(project, { title: 'Engine', goal: '' });
    const pty = createPtyManager(fakeHost());
    const start = vi.spyOn(pty, 'start');
    const service = createSessionsService(fakeHost(), fakeWorks(), pty, fakeActivity());
    const input = { projectPath: project, workId: work.work.id, provider: 'claude', label: 'at-0001 worker op-0001', task: 'Implement', parent: null, requestedBy: ENGINE, deferLaunch: true };
    try {
      const ref = await service.create(input);
      const pending = await readMap(project, work.work.id);
      expect(pending.sessions.find(row => row.id === ref.sessionId)?.lifecycle).toBe('pending');
      expect(start).not.toHaveBeenCalled();
      expect(pending.resources?.attempts ?? []).toEqual([]);
      expect(pending.resources?.spawned).toBe(1);
      await service.launch(ref, 'launch', { by: ENGINE });
      expect(start).toHaveBeenCalledTimes(1);
      expect((await readMap(project, work.work.id)).resources?.attempts.find(row => row.session === ref.sessionId)).toMatchObject({ actor: ENGINE, state: 'spent' });
    } finally { await service.stopAll(); }
  });

  it('refuses deferLaunch for ordinary callers and preserves engine creation limits', async () => {
    setEnv('PARLEY_WORK_NEW_SESSIONS', '1');
    const work = await createWork(project, { title: 'Engine', goal: '' });
    const caller = await createPendingSession(project, work.work.id, { provider: 'claude', label: 'Caller', task: 'Coordinate', parent: null, contextFrom: [] });
    const service = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity());
    const input = { projectPath: project, workId: work.work.id, provider: 'claude', label: 'Engine', task: 'Implement', parent: null, deferLaunch: true };
    await expect(service.create({ ...input, requestedBy: caller })).rejects.toThrow('engine');
    await service.create({ ...input, requestedBy: ENGINE });
    await expect(service.create({ ...input, requestedBy: ENGINE })).rejects.toThrow();
    expect((await readMap(project, work.work.id)).sessions).toHaveLength(2);
  });
  it('identifies the recorded peer after launch failure and releases its reserved slot', async () => {
    const work = await createWork(project, { title: 'Peers', goal: '' });
    const caller = await createPendingSession(project, work.work.id, { provider: 'claude', label: 'Caller', task: 'Coordinate', parent: null, contextFrom: [] });
    const pty = createPtyManager(fakeHost());
    vi.spyOn(pty, 'start').mockRejectedValueOnce(new Error('launch unavailable'));
    const service = createSessionsService(fakeHost(), fakeWorks(), pty, fakeActivity());
    await expect(service.create({ projectPath: project, workId: work.work.id, provider: 'claude', label: 'Peer', task: 'Implement', parent: null, requestedBy: caller }))
      .rejects.toThrow(/s-02.*launch unavailable.*get_map/s);
    const map = await readMap(project, work.work.id);
    expect(map.sessions.find(s => s.id === 's-02')).toMatchObject({ parent: null, lifecycle: 'pending' });
    expect(map.resources?.attempts.find(a => a.session === 's-02')).toMatchObject({ state: 'released' });
    expect(map.resources?.spawned).toBe(1);
  });

  it('charges the caller room creation budget without joining the new peer to it', async () => {
    setEnv('PARLEY_ROOM_NEW_SESSIONS', '1');
    const work = await createWork(project, { title: 'Peers', goal: '' });
    const caller = await createPendingSession(project, work.work.id, { provider: 'claude', label: 'Caller', task: 'Coordinate', parent: null, contextFrom: [] });
    let roomId = '';
    await updateMap(project, work.work.id, map => { roomId = addRoom(map, { title: 'Team', creator: caller, ownerId: caller, members: [caller] }).id; });
    const service = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity());
    const input = { projectPath: project, workId: work.work.id, provider: 'claude', label: 'Peer', task: 'Implement', parent: null, requestedBy: caller };
    try {
      const peer = await service.create(input);
      await expect(service.create(input)).rejects.toThrow();
      const map = await readMap(project, work.work.id);
      expect(map.resources?.spawnedByRoom[roomId]).toBe(1);
      expect(map.rooms[0]?.members).not.toContain(peer.sessionId);
      expect(map.sessions).toHaveLength(2);
    } finally { await service.stopAll(); }
  });

  it('admits only one concurrent request at the launch cap and writes no rejected peer', async () => {
    setEnv('PARLEY_WORK_LAUNCHES', '1');
    const work = await createWork(project, { title: 'Peers', goal: '' });
    const caller = await createPendingSession(project, work.work.id, { provider: 'claude', label: 'Caller', task: 'Coordinate', parent: null, contextFrom: [] });
    const service = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity());
    try {
      const results = await Promise.allSettled([1, 2].map(i => service.create({ projectPath: project, workId: work.work.id, provider: 'claude', label: `Peer ${i}`, task: 'Implement', parent: null, requestedBy: caller })));
      expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
      expect(results.filter(result => result.status === 'rejected')).toHaveLength(1);
      const map = await readMap(project, work.work.id);
      expect(map.sessions).toHaveLength(2);
      expect(map.resources?.spawned).toBe(1);
    } finally { await service.stopAll(); }
  });

  it('rejects archived workspaces and exhausted creation budgets atomically', async () => {
    setEnv('PARLEY_WORK_NEW_SESSIONS', '1');
    const work = await createWork(project, { title: 'Peers', goal: '' });
    const caller = await createPendingSession(project, work.work.id, { provider: 'claude', label: 'Caller', task: 'Coordinate', parent: null, contextFrom: [] });
    const service = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity());
    const input = { projectPath: project, workId: work.work.id, provider: 'claude', label: 'Peer', task: 'Implement', parent: null, requestedBy: caller };
    await updateMap(project, work.work.id, map => { map.work.status = 'archived'; });
    await expect(service.create(input)).rejects.toThrow('archived');
    await updateMap(project, work.work.id, map => {
      map.work.status = 'active';
      map.resources = { seq: 0, spawned: 1, spawnedByRoom: {}, attempts: [], recent: [{ kind: 'session', at: new Date().toISOString(), room: null }] };
    });
    await expect(service.create(input)).rejects.toThrow();
    expect((await readMap(project, work.work.id)).sessions).toHaveLength(1);
  });

  it('creates a cross-provider root and attributes its reserved launch to the caller', async () => {
    setEnv('PARLEY_CODEX_BIN', STUB);
    const work = await createWork(project, { title: 'Peers', goal: '' });
    const caller = await createPendingSession(project, work.work.id, { provider: 'claude', label: 'Caller', task: 'Coordinate', parent: null, contextFrom: [] });
    const service = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity());
    try {
      const ref = await service.create({ projectPath: project, workId: work.work.id, provider: 'codex', label: 'Peer', task: 'Implement', parent: null, requestedBy: caller });
      const map = await readMap(project, work.work.id);
      expect(map.sessions.find(s => s.id === ref.sessionId)).toMatchObject({ parent: null, provider: 'codex' });
      expect(map.resources?.spawned).toBe(1);
      expect(map.resources?.attempts.find(a => a.session === ref.sessionId)).toMatchObject({ actor: caller, state: 'spent' });
      expect(map.rooms).toHaveLength(0);
    } finally { await service.stopAll(); }
  });

  it('records the creating session for the sidebar only when an agent session asks', async () => {
    const work = await createWork(project, { title: 'Peers', goal: '' });
    const caller = await createPendingSession(project, work.work.id, { provider: 'claude', label: 'Caller', task: 'Coordinate', parent: null, contextFrom: [] });
    const service = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity());
    const input = { projectPath: project, workId: work.work.id, provider: 'claude', label: 'Peer', task: 'Implement', parent: null };
    try {
      const peer = await service.create({ ...input, requestedBy: caller });
      const manual = await service.create(input);
      const engine = await service.create({ ...input, requestedBy: ENGINE, deferLaunch: true });
      const sessions = (await readMap(project, work.work.id)).sessions;
      expect(sessions.find(s => s.id === peer.sessionId)).toMatchObject({ parent: null, createdBy: caller });
      expect(sessions.find(s => s.id === manual.sessionId)).toMatchObject({ parent: null });
      expect(sessions.find(s => s.id === manual.sessionId)?.createdBy ?? null).toBeNull();
      expect(sessions.find(s => s.id === engine.sessionId)?.createdBy ?? null).toBeNull();
    } finally { await service.stopAll(); }
  });

  it('rejects an absent caller without writing a new session', async () => {
    const work = await createWork(project, { title: 'Peers', goal: '' });
    const service = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity());
    await expect(service.create({ projectPath: project, workId: work.work.id, provider: 'claude', label: 'Peer', task: 'Implement', parent: null, requestedBy: 's-missing' })).rejects.toThrow('caller');
    expect((await readMap(project, work.work.id)).sessions).toHaveLength(0);
  });
});

describe("launchBy: 'board' (спека диспетчера доски, Р11; спека запуска рецепта, 3)", () => {
  it('deferLaunch: pending с origin board, без createdBy и без резерва; создание учтено; launch by board берёт резерв с актором board', async () => {
    const work = await createWork(project, { title: 'Board', goal: '' });
    const pty = createPtyManager(fakeHost());
    const start = vi.spyOn(pty, 'start');
    const service = createSessionsService(fakeHost(), fakeWorks(), pty, fakeActivity());
    try {
      const ref = await service.create({ projectPath: project, workId: work.work.id, provider: 'claude', label: 'b-012 · Executor · bd7-1', task: 'Started from the board', parent: null, launchBy: 'board', deferLaunch: true });
      const pending = await readMap(project, work.work.id);
      const session = pending.sessions.find(row => row.id === ref.sessionId)!;
      expect(session).toMatchObject({ lifecycle: 'pending', origin: 'board' });
      expect(session.createdBy ?? null).toBeNull();
      expect(start).not.toHaveBeenCalled();
      expect(pending.resources?.attempts ?? []).toEqual([]);
      expect(pending.resources?.spawned).toBe(1);
      expect(pending.resources?.recent).toEqual([expect.objectContaining({ kind: 'session', room: null })]);
      await service.launch(ref, 'launch', { by: 'board' });
      expect(start).toHaveBeenCalledTimes(1);
      expect((await readMap(project, work.work.id)).resources?.attempts.find(row => row.session === ref.sessionId)).toMatchObject({ actor: 'board', state: 'spent' });
    } finally { await service.stopAll(); }
  });

  it('без deferLaunch: резерв при создании с актором board, запуск сразу; origin board и без поля origin на входе', async () => {
    const work = await createWork(project, { title: 'Board', goal: '' });
    const service = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity());
    try {
      // Даже переданный обвязкой `origin` не перекрывает доску: отметка `board` — всегда.
      const ref = await service.create({ projectPath: project, workId: work.work.id, provider: 'claude', label: 'Board', task: 'Implement', parent: null, launchBy: 'board', origin: 'assistant' });
      const map = await readMap(project, work.work.id);
      expect(map.sessions.find(row => row.id === ref.sessionId)?.origin).toBe('board');
      expect(map.resources?.attempts.find(row => row.session === ref.sessionId)).toMatchObject({ actor: 'board', state: 'spent' });
    } finally { await service.stopAll(); }
  });

  it('исчерпан workNewSessions — ResourceDeniedError new-sessions/work, сессии в карте нет', async () => {
    setEnv('PARLEY_WORK_NEW_SESSIONS', '1');
    const work = await createWork(project, { title: 'Board', goal: '' });
    const service = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity());
    const input = { projectPath: project, workId: work.work.id, provider: 'claude', label: 'Board', task: 'Implement', parent: null, launchBy: 'board' as const, deferLaunch: true };
    await service.create(input);
    await expect(service.create(input)).rejects.toMatchObject({ name: 'ResourceDeniedError', code: 'new-sessions', scope: 'work', limit: 1 });
    expect((await readMap(project, work.work.id)).sessions).toHaveLength(1);
  });

  it('работа в архиве — отказ, сессии в карте нет', async () => {
    const work = await createWork(project, { title: 'Board', goal: '' });
    await updateMap(project, work.work.id, map => { map.work.status = 'archived'; });
    const service = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity());
    await expect(service.create({ projectPath: project, workId: work.work.id, provider: 'claude', label: 'Board', task: 'Implement', parent: null, launchBy: 'board', deferLaunch: true }))
      .rejects.toThrow('archived');
    expect((await readMap(project, work.work.id)).sessions).toHaveLength(0);
  });

  it('launchBy с requestedBy — bad_request; пустая задача — отказ; deferLaunch с requestedBy s-12 — отказ', async () => {
    const work = await createWork(project, { title: 'Board', goal: '' });
    const caller = await createPendingSession(project, work.work.id, { provider: 'claude', label: 'Caller', task: 'Coordinate', parent: null, contextFrom: [] });
    const service = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity());
    const input = { projectPath: project, workId: work.work.id, provider: 'claude', label: 'Board', task: 'Implement', parent: null };
    await expect(service.create({ ...input, launchBy: 'board', requestedBy: caller })).rejects.toMatchObject({ name: 'HostError', code: 'bad_request' });
    await expect(service.create({ ...input, launchBy: 'board', requestedBy: ENGINE, deferLaunch: true })).rejects.toMatchObject({ code: 'bad_request' });
    await expect(service.create({ ...input, launchBy: 'board', task: '  ' })).rejects.toMatchObject({ code: 'bad_request', message: 'Agent-created sessions require a workspace and task.' });
    await expect(service.create({ ...input, requestedBy: 's-12', deferLaunch: true })).rejects.toMatchObject({ code: 'bad_request', message: 'Only the engine may defer a session launch.' });
    expect((await readMap(project, work.work.id)).sessions).toHaveLength(1);
  });
});

describe('происхождение сессии при создании (спека запуска рецепта, 5.1)', () => {
  const START = { key: 'rk-1', row: 2, at: '2026-12-07T10:00:00.000Z' };

  it('агент → agent, рой (агента и человека) → swarm, движок → engine, человек — без поля', async () => {
    const work = await createWork(project, { title: 'Origins', goal: '' });
    const workId = work.work.id;
    const caller = await createPendingSession(project, workId, { provider: 'claude', label: 'Caller', task: 'Coordinate', parent: null, contextFrom: [] });
    const service = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity());
    const input = { projectPath: project, workId, provider: 'claude', label: 'Peer', task: 'Implement', parent: null };
    const swarm = { kind: 'create' as const, tag: 'Audit', objective: 'Implement' };
    try {
      const agent = await service.create({ ...input, requestedBy: caller });
      const agentSwarm = await service.create({ ...input, label: '', requestedBy: caller, swarm });
      const humanSwarm = await service.create({ ...input, label: '', swarm: { ...swarm, tag: 'Audit2' } });
      const engine = await service.create({ ...input, requestedBy: ENGINE, deferLaunch: true });
      const human = await service.create(input);
      const sessions = (await readMap(project, workId)).sessions;
      const of = (ref: SessionRef) => sessions.find(s => s.id === ref.sessionId)!;
      expect(of(agent).origin).toBe('agent');
      expect(of(agentSwarm).origin).toBe('swarm');
      expect(of(humanSwarm).origin).toBe('swarm');
      expect(of(engine).origin).toBe('engine');
      expect(of(human)).not.toHaveProperty('origin');
      expect(of(human)).not.toHaveProperty('recipeStart');
      // Создающая сессия заведена мимо `create` — её запись не меняется.
      expect(sessions.find(s => s.id === caller)).not.toHaveProperty('origin');
    } finally { await service.stopAll(); }
  });

  it('обвязка ассистента: assistant на ветке с задачей и на ветке пустой задачи (createNewSession + applyChoice)', async () => {
    const work = await createWork(project, { title: 'Assistant', goal: '' });
    const workId = work.work.id;
    const service = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity());
    const base = { projectPath: project, workId, provider: 'claude', label: 'Helper', parent: null } as const;
    try {
      const withTask = await service.create(assistantSessionInput({ ...base, task: 'Do it', lean: true }));
      const empty = await service.create(assistantSessionInput({ ...base, task: '' }));
      const sessions = (await readMap(project, workId)).sessions;
      for (const ref of [withTask, empty]) {
        const session = sessions.find(s => s.id === ref.sessionId)!;
        expect(session.origin, ref.sessionId).toBe('assistant');
        // Процесс уже запущен: поле легло до него, в той же записи, что выбор окна.
        expect(session.lifecycle, ref.sessionId).toBe('active');
      }
      expect(sessions.find(s => s.id === empty.sessionId)?.label).toBe('Helper');
    } finally { await service.stopAll(); }
  });

  it('workId: null без задачи: origin из входа обвязки записан, без него поля нет', async () => {
    const service = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity());
    const base = { projectPath: project, workId: null, provider: 'claude', label: '', task: '', parent: null };
    try {
      const marked = await service.create({ ...base, origin: 'board' });
      const plain = await service.create(base);
      expect(marked.workId).not.toBe(plain.workId);
      expect((await readMap(project, marked.workId)).sessions.find(s => s.id === marked.sessionId)?.origin).toBe('board');
      expect((await readMap(project, plain.workId)).sessions.find(s => s.id === plain.sessionId)).not.toHaveProperty('origin');
    } finally { await service.stopAll(); }
  });

  it('recipeStart из входа ложится в запись как есть (с задачей и без); без него ключа нет', async () => {
    const work = await createWork(project, { title: 'Recipe', goal: '' });
    const workId = work.work.id;
    const caller = await createPendingSession(project, workId, { provider: 'claude', label: 'Caller', task: 'Coordinate', parent: null, contextFrom: [] });
    const service = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity());
    const input = { projectPath: project, workId, provider: 'claude', label: 'Member', task: 'Implement', parent: null };
    try {
      const started = await service.create({ ...input, requestedBy: caller, recipeStart: START });
      const empty = await service.create({ ...input, task: '', origin: 'board', recipeStart: { ...START, row: 0 } });
      const plain = await service.create({ ...input, requestedBy: caller });
      const sessions = (await readMap(project, workId)).sessions;
      expect(sessions.find(s => s.id === started.sessionId)).toMatchObject({ origin: 'agent', recipeStart: START });
      expect(sessions.find(s => s.id === empty.sessionId)).toMatchObject({ origin: 'board', recipeStart: { ...START, row: 0 } });
      expect(sessions.find(s => s.id === plain.sessionId)).not.toHaveProperty('recipeStart');
    } finally { await service.stopAll(); }
  });
});

describe('лимиты созданий агентами — за сутки, а не за всё время', () => {
  const DAY = 24 * 60 * 60 * 1000;

  /** Работа, вызывающая сессия агента и сервис; у каждого теста свои. */
  async function setup() {
    const work = await createWork(project, { title: 'Day limit', goal: '' });
    const caller = await createPendingSession(project, work.work.id, { provider: 'claude', label: 'Caller', task: 'Coordinate', parent: null, contextFrom: [] });
    const service = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity());
    const input = { projectPath: project, workId: work.work.id, provider: 'claude', label: 'Peer', task: 'Implement', parent: null, requestedBy: caller };
    return { workId: work.work.id, caller, service, input };
  }

  /** `count` созданий сессий агентами «только что» в комнате `room`. */
  const created = (count: number, room: string | null = null) =>
    Array.from({ length: count }, () => ({ kind: 'session' as const, at: new Date().toISOString(), room }));

  /** Отказ создания как значение: само исключение, без `rejects`, чтобы проверить и поля, и текст. */
  const refusalOf = (run: Promise<unknown>) => run.then(() => undefined, (error: unknown) => error as { code: string; scope: string; used: number; limit: number; message: string });

  it('51-е создание агентом за сутки — отказ new-sessions с текстом про 24 часа', async () => {
    setEnv('PARLEY_WORK_NEW_SESSIONS', '50');
    const { workId, service, input } = await setup();
    await updateMap(project, workId, map => { map.resources = { seq: 0, spawned: 50, spawnedByRoom: {}, attempts: [], recent: created(50) }; });

    const refusal = await refusalOf(service.create(input));
    expect(refusal).toMatchObject({ code: 'new-sessions', scope: 'work', used: 50, limit: 50 });
    expect(refusal?.message).toBe('new-session limit reached: agents created 50 of 50 sessions in this workspace in the last 24 hours; wait or raise the limit in Settings');
    // Отказ ничего не записал: ни сессии, ни записи журнала.
    const map = await readMap(project, workId);
    expect(map.sessions).toHaveLength(1);
    expect(map.resources?.recent).toHaveLength(50);
  });

  it('через сутки создание снова проходит', async () => {
    setEnv('PARLEY_WORK_NEW_SESSIONS', '50');
    const { workId, service, input } = await setup();
    await updateMap(project, workId, map => { map.resources = { seq: 0, spawned: 50, spawnedByRoom: {}, attempts: [], recent: created(50) }; });
    expect((await refusalOf(service.create(input)))?.code).toBe('new-sessions');

    // Проходят сутки с минутой: записи журнала стареют. Часы процесса не трогаются — под ними идёт настоящий запуск.
    await updateMap(project, workId, map => {
      for (const entry of map.resources!.recent!) entry.at = new Date(Date.parse(entry.at) - DAY - 60_000).toISOString();
    });
    try {
      const ref = await service.create(input);
      const map = await readMap(project, workId);
      expect(map.sessions.some(row => row.id === ref.sessionId)).toBe(true);
      // Старые записи выброшены при записи новой, пожизненный счётчик вырос как раньше.
      expect(map.resources?.recent).toEqual([{ kind: 'session', at: expect.any(String), room: null }]);
      expect(map.resources?.spawned).toBe(51);
    } finally { await service.stopAll(); }
  });

  it('пожизненный spawned больше порога не мешает', async () => {
    setEnv('PARLEY_WORK_NEW_SESSIONS', '50');
    const { workId, service, input } = await setup();
    await updateMap(project, workId, map => { map.resources = { seq: 0, spawned: 500, spawnedByRoom: {}, attempts: [] }; });
    try {
      const ref = await service.create(input);
      const map = await readMap(project, workId);
      expect(map.sessions.some(row => row.id === ref.sessionId)).toBe(true);
      expect(map.resources?.spawned).toBe(501);
      expect(map.resources?.recent).toHaveLength(1);
    } finally { await service.stopAll(); }
  });

  it('комнатный порог считает сутки своей комнаты, а пожизненный spawnedByRoom растёт на единицу', async () => {
    setEnv('PARLEY_ROOM_NEW_SESSIONS', '2');
    const { workId, caller, service, input } = await setup();
    let roomId = '';
    await updateMap(project, workId, map => {
      roomId = addRoom(map, { title: 'Team', creator: caller, ownerId: caller, members: [caller] }).id;
      // Пожизненно в комнате создано семь сессий, за сутки — одна, в чужой комнате — ещё одна: порог 2 не достигнут.
      map.resources = { seq: 0, spawned: 9, spawnedByRoom: { [roomId]: 7 }, attempts: [], recent: [...created(1, roomId), ...created(1, 'r-other')] };
    });
    try {
      await service.create(input);
      const map = await readMap(project, workId);
      expect(map.resources?.spawnedByRoom[roomId]).toBe(8); // пожизненный счёт +1, а не «сутки + 1»
      expect(map.resources?.recent?.filter(entry => entry.room === roomId)).toHaveLength(2);

      const refusal = await refusalOf(service.create(input));
      expect(refusal).toMatchObject({ code: 'new-sessions', scope: 'room', used: 2, limit: 2 });
      expect(refusal?.message).toContain('sessions in this room in the last 24 hours');
    } finally { await service.stopAll(); }
  });
});

describe('опыт с пакетом состояния: розыгрыш и хранение плеча, установка моста (Э-1)', () => {
  const HOOK_URL = 'http://127.0.0.1:4321/hooks';
  const PACKET_BRIDGE = { launcher: '/home/me/.parley/bin/parley-packet-hook', url: `${HOOK_URL}/packet` };
  const hookEnv = ['PARLEY_HOOK_TOKEN', 'PARLEY_HOOK_URL', 'PARLEY_HOOK_CAPABILITY'];
  let inheritedHooks: Array<string | undefined>;
  beforeEach(async () => {
    inheritedHooks = hookEnv.map((name) => process.env[name]);
    for (const name of hookEnv) delete process.env[name];
    // Дом общий для тестов файла: список назначений прежних тестов не должен попасть в счёт этих.
    await rm(path.join(parleyHome(), 'trials'), { recursive: true, force: true });
  });
  afterEach(() => {
    hookEnv.forEach((name, index) => {
      if (inheritedHooks[index] === undefined) delete process.env[name];
      else process.env[name] = inheritedHooks[index];
    });
  });

  const hooks: NonNullable<SessionsFeedOptions['hooks']> = { url: () => HOOK_URL, register: () => 'token', unregister: () => {} };
  const versions = { ready: Promise.resolve(), get: () => '2.1.286', fresh: async () => '2.1.286' } as ProviderVersions;
  const trialOf = async (ref: SessionRef) =>
    (await readMap(ref.projectPath, ref.workId)).sessions.find((candidate) => candidate.id === ref.sessionId)?.trial;
  const sessionOf = async (ref: SessionRef) =>
    (await readMap(ref.projectPath, ref.workId)).sessions.find((candidate) => candidate.id === ref.sessionId)!;
  const enable = (trial: string, roomPacket = true) => saveConfig({ roomPacket, roomPacketTrial: trial });

  /** Источник случайности по списку: вызовы идут по порядку, каждый записан. */
  const draws = (...values: number[]) => {
    const asked: number[] = [];
    const random = (max: number): number => { asked.push(max); return values[asked.length - 1] ?? 0; };
    return { random, asked };
  };

  async function setup(feed: SessionsFeedOptions = {}) {
    const work = await createWork(project, { title: 'Работа', goal: '' });
    setEnv('STUB_ARGS_FILE', await tempArgsFile());
    const service = createSessionsService(fakeHost(), fakeWorks(), createPtyManager(fakeHost()), fakeActivity(), feed);
    return { workId: work.work.id, service };
  }

  it('опыт включён: пути окна (три вида создания) получают плечо и имя по подставленному источнику случайности', async () => {
    await enable('exp-a');
    const { random, asked } = draws(0, 1, 0, 1, 1, 0);
    const { workId, service } = await setup({ random });
    const base = { projectPath: project, provider: 'claude', label: '', parent: null };
    const refs = [
      await service.create({ ...base, workId: null, task: '' }),
      await service.create({ ...base, workId, task: '' }),
      await service.create({ ...base, workId, task: 'сделай штуку' }),
      await service.create({ ...base, workId: null, task: '' }),
      await service.create({ ...base, workId, task: '' }),
      await service.create({ ...base, workId, task: 'сделай штуку' }),
    ];
    try {
      const arms = [];
      for (const ref of refs) {
        const trial = await trialOf(ref);
        expect(trial, ref.sessionId).toMatchObject({ name: 'exp-a' });
        expect(Number.isFinite(Date.parse(trial!.at))).toBe(true);
        arms.push(trial!.arm);
        // В историю сессии назначение не пишется.
        expect(JSON.stringify((await sessionOf(ref)).history)).not.toContain('exp-a');
      }
      expect(arms).toEqual(['packet', 'control', 'packet', 'control', 'control', 'packet']);
      expect(asked).toEqual([2, 2, 2, 2, 2, 2]);
    } finally { await service.stopAll(); }
  });

  it('путь агента (create_session) и путь роя получают плечо; один розыгрыш на сессию', async () => {
    await enable('exp-a');
    const { random, asked } = draws(1, 0);
    const { workId, service } = await setup({ random });
    const caller = await createPendingSession(project, workId, { provider: 'claude', label: 'Caller', task: 'Coordinate', parent: null, contextFrom: [] });
    const agent = await service.create({ projectPath: project, workId, provider: 'claude', label: 'Peer', task: 'Implement', parent: null, requestedBy: caller });
    const swarm = await service.create({
      projectPath: project, workId, provider: 'claude', label: '', task: 'Check everything', parent: null,
      swarm: { kind: 'create', tag: 'Audit', objective: 'Check everything' },
    });
    try {
      expect(await trialOf(agent)).toMatchObject({ name: 'exp-a', arm: 'control' });
      expect(await trialOf(swarm)).toMatchObject({ name: 'exp-a', arm: 'packet' });
      // Создающая сессия без розыгрыша и без плеча: она заведена до включения плеча.
      expect((await sessionOf({ projectPath: project, workId, sessionId: caller })).trial).toBeUndefined();
      expect(asked).toEqual([2, 2]);
    } finally { await service.stopAll(); }
  });

  it('плеча нет: другой провайдер, опыт не идёт, roomPacket выключен, сессия создана до включения; розыгрыш не вызывается', async () => {
    const { random, asked } = draws(0, 0, 0, 0, 0);
    setEnv('PARLEY_CODEX_BIN', STUB);
    const { workId, service } = await setup({ random });
    const base = { projectPath: project, workId, label: '', task: '', parent: null };
    const refs: SessionRef[] = [];
    // До включения опыта.
    await saveConfig({ roomPacket: true, roomPacketTrial: '' });
    refs.push(await service.create({ ...base, provider: 'claude' }));
    // roomPacket выключен, имя задано.
    await enable('exp-a', false);
    refs.push(await service.create({ ...base, provider: 'claude' }));
    // Опыт идёт, но провайдер не claude.
    await enable('exp-a');
    refs.push(await service.create({ ...base, provider: 'codex' }));
    try {
      for (const ref of refs) expect(await sessionOf(ref), ref.sessionId).not.toHaveProperty('trial');
      expect(asked).toEqual([]);
      // Сессия, созданная до включения, плеча не получила и позже: имя опыта в записи появляется только при создании.
      await enable('exp-b');
      expect(await sessionOf(refs[0]!)).not.toHaveProperty('trial');
    } finally { await service.stopAll(); }
  });

  it('смена имени опыта: новые сессии получают новое имя, у прежних остаётся прежнее, время назначения не меняется', async () => {
    await enable('exp-a');
    const { random } = draws(0, 1, 0);
    const { workId, service } = await setup({ random });
    const base = { projectPath: project, workId, provider: 'claude', label: '', task: '', parent: null };
    const first = await service.create(base);
    const second = await service.create(base);
    const firstTrial = await trialOf(first);
    await enable('exp-b');
    const third = await service.create(base);
    // Заморозка набора: имя очищено — новые сессии плеча не получают, прежние сохраняют своё.
    await enable('');
    const fourth = await service.create(base);
    try {
      expect(await trialOf(first)).toEqual(firstTrial);
      expect((await trialOf(second))?.name).toBe('exp-a');
      expect(await trialOf(third)).toMatchObject({ name: 'exp-b', arm: 'packet' });
      expect(await sessionOf(fourth)).not.toHaveProperty('trial');
    } finally { await service.stopAll(); }
  });

  it('плечо сохраняется после возобновления, повторного чтения карты и смены провайдера туда и обратно; недопустимое значение при чтении отвергается', async () => {
    await enable('exp-a');
    const { random } = draws(1);
    const { workId, service } = await setup({ random });
    const ref = await service.create({ projectPath: project, workId, provider: 'claude', label: '', task: '', parent: null });
    const assigned = await trialOf(ref);
    expect(assigned).toMatchObject({ name: 'exp-a', arm: 'control' });
    try {
      // Возобновление: процесс остановлен и поднят снова.
      await service.stop(ref);
      await service.launch(ref, 'resume');
      expect(await trialOf(ref)).toEqual(assigned);
      // Повторное чтение карты.
      expect(await trialOf(ref)).toEqual(assigned);
      // Смена провайдера туда и обратно — настоящим `applyAgentSwitch`, как у оркестратора замены (`current.sessions = …`).
      const binding = (provider: string, endedAt: string) => ({
        provider, model: null, effort: null, providerSessionId: null, startedAt: null, endedAt,
        reason: 'manual' as const, requestedBy: 'human', carried: 'handover' as const,
      });
      await updateMap(project, workId, (map) => {
        map.sessions = applyAgentSwitch(map, ref.sessionId, { provider: 'codex' }, binding('claude', '2026-11-17T11:00:00.000Z'), 'rev-1').sessions;
      });
      const onCodex = await sessionOf(ref);
      expect(onCodex.provider).toBe('codex');
      expect(onCodex.previousAgents).toHaveLength(1);
      expect(onCodex.trial).toEqual(assigned);
      await updateMap(project, workId, (map) => {
        map.sessions = applyAgentSwitch(map, ref.sessionId, { provider: 'claude' }, binding('codex', '2026-11-17T12:00:00.000Z'), 'rev-2').sessions;
      });
      const back = await sessionOf(ref);
      expect(back.provider).toBe('claude');
      expect(back.previousAgents).toHaveLength(2);
      expect(back.trial).toEqual(assigned);
      // Запись с недопустимым значением не стирается при чтении: поле становится состоянием «назначение повреждено».
      await updateMap(project, workId, (map) => {
        Object.assign(map.sessions.find((candidate) => candidate.id === ref.sessionId)!, { trial: { ...assigned, arm: 'both' } });
      });
      expect(await trialOf(ref)).toEqual({ damaged: true });
    } finally { await service.stopAll(); }
  });

  it('список назначений: на всех путях создания (окно, агент, рой) — намерение до карты, подтверждение после; метка из карты, путь проекта, работа, номер создания и сессия', async () => {
    await enable('exp-a');
    const { random } = draws(0, 1, 0, 1, 0);
    const { workId, service } = await setup({ random });
    const base = { projectPath: project, provider: 'claude', label: '', parent: null };
    const caller = await createPendingSession(project, workId, { provider: 'claude', label: 'Caller', task: 'Coordinate', parent: null, contextFrom: [] });
    const refs = [
      await service.create({ ...base, workId: null, task: '' }),
      await service.create({ ...base, workId, task: '' }),
      await service.create({ ...base, workId, task: 'сделай штуку' }),
      await service.create({ ...base, workId, task: 'Implement', requestedBy: caller }),
      await service.create({ ...base, workId, task: 'Check everything', swarm: { kind: 'create', tag: 'Audit', objective: 'Check everything' } }),
    ];
    try {
      const ledger = readTrialLedger('exp-a')!;
      expect(ledger.unreadable).toEqual([]);
      expect(ledger.lines).toHaveLength(refs.length * 2);
      for (const ref of refs) {
        const tag = (await trialOf(ref))!.tag;
        const mine = ledger.lines.filter((line) => line.tag === tag);
        // Намерение стоит раньше подтверждения, отмены нет, подтверждение называет ту же сессию, что и карта.
        expect(mine.map((line) => line.kind), ref.sessionId).toEqual(['intent', 'confirm']);
        expect(mine[1]).toMatchObject({ projectPath: ref.projectPath, workId: ref.workId, sessionId: ref.sessionId });
        expect(mine[0]).toMatchObject({ name: 'exp-a', arm: (await trialOf(ref))!.arm });
      }
      expect(unresolvedIntents(ledger.lines)).toHaveLength(refs.length);
    } finally { await service.stopAll(); }
  });

  it('сбой записи намерения: сессия создаётся без плеча на всех путях, список не появляется, остальной запуск идёт', async () => {
    await enable('exp-a');
    const { random } = draws(0, 0, 0);
    const { workId, service } = await setup({ random });
    // Вместо каталога `trials` — файл: дозапись невозможна.
    await writeFile(path.join(parleyHome(), 'trials'), 'not a directory');
    const base = { projectPath: project, provider: 'claude', label: '', parent: null };
    const caller = await createPendingSession(project, workId, { provider: 'claude', label: 'Caller', task: 'Coordinate', parent: null, contextFrom: [] });
    const refs = [
      await service.create({ ...base, workId, task: '' }),
      await service.create({ ...base, workId, task: 'сделай штуку' }),
      await service.create({ ...base, workId, task: 'Implement', requestedBy: caller }),
    ];
    try {
      for (const ref of refs) expect(await sessionOf(ref), ref.sessionId).not.toHaveProperty('trial');
    } finally { await service.stopAll(); }
  });

  it('опыт не идёт: каталога trials нет, карта без следа', async () => {
    await saveConfig({ roomPacket: true, roomPacketTrial: '' });
    const { workId, service } = await setup();
    const ref = await service.create({ projectPath: project, workId, provider: 'claude', label: '', task: '', parent: null });
    try {
      expect(existsSync(path.join(parleyHome(), 'trials'))).toBe(false);
      expect((await readMap(project, workId)).work).not.toHaveProperty('trialTrace');
      expect(await sessionOf(ref)).not.toHaveProperty('trial');
    } finally { await service.stopAll(); }
  });

  const SETTINGS_PATH = (argv: string[]): string => argv[argv.indexOf('--settings') + 1]!;

  it('сбой шага после создания записи оставляет в карте сессию с плечом на трёх путях; повторное чтение карты его возвращает', async () => {
    await enable('exp-a');
    const { random } = draws(1, 0, 1);
    // Бинаря нет: запись создана, запуск падает после неё.
    setEnv('PARLEY_CLAUDE_BIN', '/несуществующий/путь/до/claude');
    const { workId, service } = await setup({ random });
    const base = { projectPath: project, provider: 'claude', label: '', parent: null };
    for (const input of [{ workId: null, task: '' }, { workId, task: '' }, { workId, task: 'сделай штуку' }]) {
      await expect(service.create({ ...base, ...input })).rejects.toThrow();
    }
    const maps = await Promise.all((await readdir(path.join(workPaths(project, workId).dir, '..'))).filter((name) => /^w-/.test(name))
      .map((name) => readMap(project, name)));
    const arms = maps.flatMap((map) => map.sessions.map((session) => session.trial?.arm)).sort();
    expect(arms).toEqual(['control', 'control', 'packet']);
    for (const map of maps) for (const session of map.sessions) expect(session.trial).toMatchObject({ name: 'exp-a' });
  });

  it('повреждённое назначение: контрольная сессия с испорченным временем, опыт заморожен, roomPacket включён — моста при запуске нет, и после цикла запись-чтение карты тоже', async () => {
    await saveConfig({ roomPacket: true, roomPacketTrial: '' });
    const { workId, service } = await setup({ hooks, providerVersions: versions, packetHook: async () => PACKET_BRIDGE });
    const id = await createPendingSession(project, workId, {
      provider: 'claude', label: 'Опыт', task: 'сделай штуку', parent: null, contextFrom: [],
      trial: { name: 'exp-a', arm: 'control', at: 'not-a-time', tag: '0123456789abcdef0123456789abcdef' },
    });
    const ref = { projectPath: project, workId, sessionId: id };
    // Любая запись карты стирать состояние не должна.
    await updateMap(project, workId, (map) => { map.work.goal = 'touched'; });
    expect((await sessionOf(ref)).trial).toEqual({ damaged: true });
    await service.launch(ref, 'new');
    const args = await readArgs(process.env['STUB_ARGS_FILE']!);
    const settings = JSON.parse(await readFile(SETTINGS_PATH(args.argv), 'utf8')) as { hooks: Record<string, { hooks: { type: string; command?: string }[] }[]> };
    expect(settings.hooks['SessionStart']?.[0]?.hooks.filter((hook) => hook.type === 'command')).toHaveLength(1);
    expect((await sessionOf(ref)).trial).toEqual({ damaged: true });
    await service.stopAll();
  });


  /** Файл настроек запуска `claude` со сценарием: плечо, `roomPacket`, имя опыта. Возвращает число команд в `SessionStart` и сам файл. */
  async function launchedSettings(arm: 'none' | 'packet' | 'control', roomPacket: boolean, trialName: string, packetHook: SessionsFeedOptions['packetHook']) {
    await saveConfig({ roomPacket, roomPacketTrial: trialName });
    const { workId, service } = await setup({ hooks, providerVersions: versions, ...(packetHook === undefined ? {} : { packetHook }) });
    const id = await createPendingSession(project, workId, {
      provider: 'claude', label: 'Опыт', task: 'сделай штуку', parent: null, contextFrom: [],
      ...(arm === 'none' ? {} : { trial: { name: 'exp-a', arm, at: '2026-11-17T10:00:00.000Z', tag: '0123456789abcdef0123456789abcdef' } }),
    });
    const ref = { projectPath: project, workId, sessionId: id };
    await service.launch(ref, 'new');
    const file = process.env['STUB_ARGS_FILE']!;
    const args = await readArgs(file);
    const text = await readFile(SETTINGS_PATH(args.argv), 'utf8');
    const settings = JSON.parse(text) as { hooks: Record<string, { hooks: { type: string; command?: string }[] }[]> };
    const commands = settings.hooks['SessionStart']?.[0]?.hooks.filter((hook) => hook.type === 'command').map((hook) => hook.command) ?? [];
    await service.stopAll();
    return { text, commands };
  }

  // Мост: сессия с плечом «контроль» — никогда; «пакет» — при включённом roomPacket; без плеча — при включённом roomPacket
  // и пустом имени опыта. Все двенадцать сочетаний.
  const ARMS = ['none', 'packet', 'control'] as const;
  const combos = ARMS.flatMap((arm) => [true, false].flatMap((roomPacket) => [true, false].map((running) => ({ arm, roomPacket, running }))));
  const bridgeExpected = ({ arm, roomPacket, running }: { arm: (typeof ARMS)[number]; roomPacket: boolean; running: boolean }): boolean =>
    roomPacket && arm !== 'control' && (arm === 'packet' || !running);

  it.each(combos)('мост в файле настроек: плечо $arm, roomPacket $roomPacket, опыт идёт $running', async (combo) => {
    // Как `packetHook` хоста: при выключенном roomPacket он ничего не возвращает.
    const packetHook = async () => (combo.roomPacket ? PACKET_BRIDGE : undefined);
    const { commands } = await launchedSettings(combo.arm, combo.roomPacket, combo.running ? 'exp-a' : '', packetHook);
    expect(commands.length).toBe(bridgeExpected(combo) ? 2 : 1);
    if (bridgeExpected(combo)) expect(commands[1]).toContain('parley-packet-hook');
  });

  it('опыт выключен и плеч нет: файл настроек не зависит от того, есть ли у сервиса мост, пока roomPacket выключен; при включённом — мост ровно один', async () => {
    const off = await launchedSettings('none', false, '', async () => undefined);
    const offWithoutHook = await launchedSettings('none', false, '', undefined);
    expect(off.text).toBe(offWithoutHook.text);
    expect(off.commands).toHaveLength(1);
    const on = await launchedSettings('none', true, '', async () => PACKET_BRIDGE);
    expect(on.commands).toHaveLength(2);
    // Единственное отличие включённого моста — вторая команда в `SessionStart`.
    const withoutBridge = JSON.parse(on.text) as { hooks: { SessionStart: { hooks: { command?: string }[] }[] } };
    withoutBridge.hooks.SessionStart[0]!.hooks = withoutBridge.hooks.SessionStart[0]!.hooks.filter((hook) => !hook.command?.includes('parley-packet-hook'));
    expect(withoutBridge).toEqual(JSON.parse(off.text));
  });

  it('пакетHook не зовётся, когда правило отказывает: контроль и сессия без плеча при идущем опыте', async () => {
    let asked = 0;
    const hook = async () => { asked += 1; return PACKET_BRIDGE; };
    await launchedSettings('control', true, 'exp-a', hook);
    await launchedSettings('none', true, 'exp-a', hook);
    expect(asked).toBe(0);
    await launchedSettings('packet', true, 'exp-a', hook);
    expect(asked).toBe(1);
  });
});


describe('native Grok launch lifecycle', () => {
  it('launches and resumes the native TUI with a positional prompt and no leader socket', async () => {
    const map = await createWork(project, { title: 'Grok work', goal: '' });
    const workId = map.work.id;
    const sessionId = await createPendingSession(project, workId, {
      provider: 'grok', label: 'Grok writer', task: 'Work on the synthetic launch brief.',
    });
    const ref = { projectPath: project, workId, sessionId };
    const stub = path.join(project, 'grok-stub');
    const traceDir = path.join(project, 'grok-trace');
    await mkdir(traceDir);
    await writeFile(stub, `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
if (process.env.XAI_API_KEY) process.exit(8);
const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log('grok 1.0.97 (945b2101f8a1)');
  process.exit(0);
}
if (args.join(' ') === '--no-auto-update inspect --json') {
  const configPath = path.join(process.env.HOME, '.claude.json');
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const mcpServers = Object.entries(config.mcpServers).map(([name, server]) => ({
    name, target: server.command, transport: 'stdio', vendor: 'claude', compatibilityStatus: 'enabled',
    source: { type: 'claudeJson', path: configPath },
  }));
  console.log(JSON.stringify({ mcpServers }));
  process.exit(0);
}
const traceDir = ${JSON.stringify(traceDir)};
fs.mkdirSync(traceDir, { recursive: true });
const traceFile = path.join(traceDir, String(process.pid) + '.jsonl');
const log = (record) => fs.appendFileSync(traceFile, JSON.stringify({ pid: process.pid, at: Date.now(), argv: args, ...record }) + '\\n');
const flag = (name) => {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
};
const leaderSocket = flag('--leader-socket');
const sessionFlag = args.includes('--session-id') ? '--session-id' : args.includes('--resume') ? '--resume' : undefined;
if (leaderSocket && sessionFlag && !args.includes('agent')) {
  log({ kind: 'tui', sessionId: flag(sessionFlag) });
  process.stdin.resume();
  setInterval(() => {}, 1000);
  process.on('SIGHUP', () => process.exit(0));
  return;
}
const subscriber = args.includes('agent') && args.includes('--leader') && Boolean(leaderSocket);
const noLeader = args.join(' ') === '--no-auto-update agent --no-leader stdio';
if (!subscriber && !noLeader) process.exit(2);
if (subscriber) log({ kind: 'subscriber' });
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const request = JSON.parse(line);
  if (request.method !== 'initialize' && subscriber) log({ method: request.method, params: request.params });
  if (request.method === 'session/prompt') {
    const parts = request.params && request.params.prompt;
    const text = Array.isArray(parts) ? parts.map((part) => (part && part.text) || '').join('') : '';
    if (text.includes('crash-subscriber')) process.exit(9);
  }
  if (request.id === undefined) return;
  const results = {
    initialize: {
      protocolVersion: 1,
      authMethods: [{ id: 'cached_token' }],
      agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {} } },
      _meta: { defaultAuthMethodId: 'cached_token' },
    },
    'session/resume': {},
    'session/load': { _meta: { 'x.ai/session/turnCount': 0 } },
    'session/prompt': { stopReason: 'end_turn' },
    'session/close': {},
  };
  console.log(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: results[request.method] ?? {} }));
}).on('close', () => process.exit(0));
`, { mode: 0o700 });
    setEnv('PARLEY_GROK_BIN', stub);
    setEnv('GROK_HOME', path.join(project, 'test-profile'));
    setEnv('XAI_API_KEY', 'synthetic-not-a-key');
    await writeFile(path.join(project, 'PARLEY.md'), 'Synthetic rule for the Grok TUI.');
    const host = fakeHost();
    const pty = createPtyManager(host);
    const feed = {
      grokStart: vi.fn(async () => ({ replayHistory: false })),
      grokPrompt: vi.fn(), grokUpdate: vi.fn(), grokRequest: vi.fn(), grokRequestClosed: vi.fn(),
      grokTurnEnd: vi.fn(), grokDisconnect: vi.fn(), grokFinishHistory: vi.fn(),
    };
    const grok = createGrokSessions({ feed });
    const deferFirst = vi.fn();
    const grokJournal = { prepare: vi.fn() };
    const service = createSessionsService(host, fakeWorks(), pty, fakeActivity(), {
      grok, grokJournal, deferFirst, grokTerminalReplay: true, agent: { url: () => 'http://127.0.0.1:9999/agent/browser', register: () => 'synthetic-test-token', unregister: () => {} },
    });
    const row = async () => (await readMap(project, workId)).sessions.find(item => item.id === sessionId);
    const records = async () => {
      const names = await readdir(traceDir).catch(() => []);
      const found: Array<{ pid: number; at: number; argv: string[]; kind?: string; method?: string; params?: { sessionId?: string; prompt?: Array<{ text?: string }> }; sessionId?: string }> = [];
      for (const name of names) {
        const text = await readFile(path.join(traceDir, name), 'utf8');
        for (const line of text.split('\n')) {
          if (line === '') continue;
          try { found.push(JSON.parse(line)); } catch { /* A concurrent append can end mid-line. */ }
        }
      }
      return found.sort((left, right) => left.at - right.at || left.pid - right.pid);
    };
    const socketOf = (argv: string[]) => argv[argv.indexOf('--leader-socket') + 1];
    const rulesOf = (argv: string[]) => argv.includes('--rules') ? argv[argv.indexOf('--rules') + 1] : undefined;
    try {
      const launchAt = performance.now();
      expect(await service.launch(ref, 'launch')).toBe('started');
      expect(performance.now() - launchAt).toBeLessThan(5000);
      const savedId = (await row())?.providerSessionId;
      expect(savedId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
      expect((await row())?.grokBinding?.cwd).toBe(await realpath(project));
      const terminal = pty.get(ref);
      expect(terminal?.provider).toBe('grok');
      await vi.waitFor(async () => expect((await records()).some(entry => entry.kind === 'tui')).toBe(true));
      const first = await records();
      const tui = first.find(entry => entry.kind === 'tui' && entry.pid === terminal?.pid);
      expect(tui?.argv).toEqual(expect.arrayContaining(['--leader-socket', '--session-id', savedId]));
      expect(tui?.argv.at(-1)).toContain('Work on the synthetic launch brief.');
      expect(rulesOf(tui!.argv)).toContain('Team rules of this project (PARLEY.md):\nSynthetic rule for the Grok TUI.');
      // `--rules <layer>` stands right before the positional prompt.
      expect(tui?.argv.indexOf('--rules')).toBe(tui!.argv.length - 3);
      expect(tui?.argv).not.toContain('--resume');
      const socket = socketOf(tui!.argv);
      expect(existsSync(socket)).toBe(false);
      expect(first.filter(entry => entry.kind === 'subscriber' || entry.method !== undefined)).toEqual([]);
      expect(grok.state(ref)).toBeNull();
      expect(feed.grokStart).not.toHaveBeenCalled();
      expect(deferFirst).not.toHaveBeenCalled();
      const journalSource = { home: (await row())!.grokBinding!.home, cwd: await realpath(project), sessionId: savedId };
      expect(grokJournal.prepare.mock.calls).toEqual([[ref, journalSource]]);

      await service.stop(ref);
      expect((await row())?.lifecycle).toBe('sleeping');
      const firstHome = path.dirname(socket);
      setEnv('GROK_HOME', path.join(project, 'changed-profile'));
      await expect(service.launch(ref, 'resume')).rejects.toThrow(/another directory or profile/);
      expect((await row())?.providerSessionId).toBe(savedId);
      setEnv('GROK_HOME', path.join(project, 'test-profile'));

      expect(await service.launch(ref, 'resume', { prompt: 'check the synthetic inbox' })).toBe('started');
      const resumed = pty.get(ref);
      expect(resumed?.pid).not.toBe(terminal?.pid);
      await vi.waitFor(async () => expect((await records()).some(entry => entry.kind === 'tui' && entry.pid === resumed?.pid)).toBe(true));
      const after = await records();
      const resumedTui = after.find(entry => entry.kind === 'tui' && entry.pid === resumed?.pid);
      expect(resumedTui?.argv).toEqual(expect.arrayContaining(['--leader-socket', '--resume', savedId]));
      expect(resumedTui?.argv.at(-1)).toBe('check the synthetic inbox');
      expect(rulesOf(resumedTui!.argv)).toContain('Team rules of this project (PARLEY.md):\nSynthetic rule for the Grok TUI.');
      expect(resumedTui?.argv.indexOf('--rules')).toBe(resumedTui!.argv.length - 3);
      expect(resumedTui?.argv).not.toContain('--session-id');
      const resumedSocket = socketOf(resumedTui!.argv);
      expect(resumedSocket).not.toBe(socket);
      expect(existsSync(resumedSocket)).toBe(false);
      expect(after.filter(entry => entry.kind === 'subscriber' || entry.method !== undefined)).toEqual([]);
      expect((await row())?.providerSessionId).toBe(savedId);
      expect(grokJournal.prepare.mock.calls).toEqual([[ref, journalSource], [ref, journalSource]]);

      process.kill(resumed!.pid, 'SIGHUP');
      await vi.waitFor(async () => expect((await row())?.lifecycle).toBe('sleeping'));
      expect(pty.get(ref)).toBeUndefined();
      await vi.waitFor(() => {
        expect(existsSync(firstHome)).toBe(false);
        expect(existsSync(path.dirname(resumedSocket))).toBe(false);
      }, { timeout: 4000 });
    } finally {
      await service.stopAll();
    }
  });

  it('lean: TUI env carries GROK_CURSOR_MCPS_ENABLED=0 and profile servers get one named warning', async () => {
    const map = await createWork(project, { title: 'Grok lean work', goal: '' });
    const workId = map.work.id;
    const sessionId = await createPendingSession(project, workId, {
      provider: 'grok', label: 'Grok lean', task: 'Work on the synthetic launch brief.', lean: true,
    });
    const ref = { projectPath: project, workId, sessionId };
    const stub = path.join(project, 'grok-lean-stub');
    const traceDir = path.join(project, 'grok-lean-trace');
    const profile = path.join(project, 'lean-profile');
    await mkdir(traceDir);
    await mkdir(path.join(profile), { recursive: true });
    await writeFile(path.join(profile, 'config.toml'), '[mcp_servers.demo]\ncommand = "synthetic-demo-server"\n');
    await writeFile(stub, `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
if (process.env.XAI_API_KEY) process.exit(8);
const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log('grok 1.0.97 (945b2101f8a1)');
  process.exit(0);
}
if (args.join(' ') === '--no-auto-update inspect --json') {
  const configPath = path.join(process.env.HOME, '.claude.json');
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const mcpServers = Object.entries(config.mcpServers).map(([name, server]) => ({
    name, target: server.command, transport: 'stdio', vendor: 'claude', compatibilityStatus: 'enabled',
    source: { type: 'claudeJson', path: configPath },
  }));
  console.log(JSON.stringify({ mcpServers }));
  process.exit(0);
}
const traceDir = ${JSON.stringify(traceDir)};
const traceFile = path.join(traceDir, String(process.pid) + '.jsonl');
const log = (record) => fs.appendFileSync(traceFile, JSON.stringify({ pid: process.pid, at: Date.now(), argv: args, ...record }) + '\\n');
const flag = (name) => {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
};
const leaderSocket = flag('--leader-socket');
if (leaderSocket && (args.includes('--session-id') || args.includes('--resume')) && !args.includes('agent')) {
  log({ kind: 'tui', env: { cursor: process.env.GROK_CURSOR_MCPS_ENABLED, claude: process.env.GROK_CLAUDE_MCPS_ENABLED } });
  process.stdin.resume();
  setInterval(() => {}, 1000);
  process.on('SIGHUP', () => process.exit(0));
  return;
}
if (args.join(' ') === '--no-auto-update agent --no-leader stdio') {
  require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
    const request = JSON.parse(line);
    if (request.id === undefined) return;
    const results = {
      initialize: { protocolVersion: 1, authMethods: [{ id: 'cached_token' }] },
      'session/resume': {},
    };
    console.log(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: results[request.method] ?? {} }));
  }).on('close', () => process.exit(0));
  return;
}
process.exit(2);
`, { mode: 0o700 });
    setEnv('PARLEY_GROK_BIN', stub);
    setEnv('GROK_HOME', profile);
    setEnv('XAI_API_KEY', 'synthetic-not-a-key');
    const warnings: Array<{ message?: unknown } & Record<string, unknown>> = [];
    const host = { ...fakeHost(), log: { info: () => {}, error: () => {}, warn: (_msg: string, fields: object) => warnings.push(fields) } };
    const pty = createPtyManager(host);
    const feed = {
      grokStart: vi.fn(async () => ({ replayHistory: false })),
      grokPrompt: vi.fn(), grokUpdate: vi.fn(), grokRequest: vi.fn(), grokRequestClosed: vi.fn(),
      grokTurnEnd: vi.fn(), grokDisconnect: vi.fn(), grokFinishHistory: vi.fn(),
    };
    const grok = createGrokSessions({ feed });
    const grokJournal = { prepare: vi.fn() };
    const service = createSessionsService(host, fakeWorks(), pty, fakeActivity(), {
      grok, grokJournal, deferFirst: vi.fn(), grokTerminalReplay: true, agent: { url: () => 'http://127.0.0.1:9999/agent/browser', register: () => 'synthetic-test-token', unregister: () => {} },
    });
    const records = async () => {
      const names = await readdir(traceDir).catch(() => []);
      const found: Array<{ kind?: string; env?: Record<string, string | undefined> }> = [];
      for (const name of names) {
        const text = await readFile(path.join(traceDir, name), 'utf8');
        for (const line of text.split('\n')) {
          if (line === '') continue;
          try { found.push(JSON.parse(line)); } catch { /* A concurrent append can end mid-line. */ }
        }
      }
      return found;
    };
    try {
      expect(await service.launch(ref, 'launch')).toBe('started');
      await vi.waitFor(async () => expect((await records()).some(entry => entry.kind === 'tui')).toBe(true));
      const tui = (await records()).find(entry => entry.kind === 'tui');
      expect(tui?.env?.cursor).toBe('0');
      expect(Object.keys(tui?.env ?? {})).not.toContain('claude');
      // Одно предупреждение запуска с именем сервера из профиля.
      const launchWarnings = warnings.filter(entry => typeof entry.message === 'string' && entry.message.includes('cannot disable for one launch'));
      expect(launchWarnings).toHaveLength(1);
      expect(String(launchWarnings[0]!.message)).toContain('demo');
      // TUI-заглушка сама не выходит: без SIGHUP утечёт PTY и породит сбои `posix_spawnp` у соседних тестов.
      const pid = pty.get(ref)?.pid;
      if (pid !== undefined) process.kill(pid, 'SIGHUP');
    } finally {
      await service.stopAll();
    }
  });
});


describe('сессия доски для агента own (задача 11.2 плана agents v2)', () => {
  const versions = (claude: string | null): ProviderVersions => ({ ready: Promise.resolve(), get: () => claude, fresh: async () => claude });

  async function setup(version: string | null = '2.1.345', extra: Partial<SessionsFeedOptions> = {}, copy: 'fixture' | 'makeCopy' = 'fixture', activity: Partial<ActivityService> = {}) {
    vi.stubEnv('PARLEY_HOME', await mkdtemp(path.join(tmpdir(), 'parley-own-home-')));
    const dir = agentsDir();
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'fixer.md'), agentFileText({ name: 'Fixer', description: 'Fixes', tools: [], instructions: 'Fix the bug.', mode: 'own' }));
    await writeFile(path.join(dir, 'helper.md'), agentFileText({ name: 'Helper', description: 'Helps', tools: [], instructions: 'Help.', mode: 'session' }));
    const work = await createWork(project, { title: 'Own', goal: '' });
    const clone = path.join(workPaths(project, work.work.id).dir, 'agent-copies', 'bd-001', '1', 'clone');
    if (copy === 'fixture') await mkdir(path.join(clone, '.parley-tmp'), { recursive: true });
    else {
      // Копия, как её делает доска (`makeCopy`): соседи клона в папке попытки — ровно те, что попадут в запреты.
      const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
      const git = (...args: string[]) => promisify(execFile)('git', ['-C', project, '-c', 'user.name=T', '-c', 'user.email=t@example.invalid', ...args], { env });
      await git('init', '-q', '-b', 'main');
      await writeFile(path.join(project, 'README.md'), 'readme\n');
      await git('add', 'README.md');
      await git('commit', '-q', '-m', 'initial');
      const made = await makeCopy({ projectPath: project, root: workPaths(project, work.work.id).dir, recordId: 'bd-001', attempt: 1 });
      expect(made.clonePath).toBe(clone);
    }
    const pty = createPtyManager(fakeHost());
    const spawn = vi.spyOn(pty, 'start');
    const service = createSessionsService(fakeHost(), fakeWorks(), pty, { ...fakeActivity(), ...activity }, { providerVersions: versions(version), ...extra });
    const input = {
      projectPath: project, workId: work.work.id, provider: 'claude', label: 'b-001 · Fixer', task: 'Fix the bug', parent: null,
      launchBy: 'board' as const, deferLaunch: true, role: { source: 'parley' as const, name: 'fixer' }, worktree: false,
      workspace: { kind: 'clone' as const, path: clone, branch: 'agent/b-001-1', sha: 'a'.repeat(40) },
    };
    return { work, clone, spawn, service, input };
  }
  const sessionsOf = async (workId: string) => (await readMap(project, workId)).sessions;

  afterEach(() => { vi.unstubAllEnvs(); });

  it('копию доска даёт только агенту own; агент own без копии и с worktree — отказ; карта пуста', async () => {
    const { work, service, input } = await setup();
    const withoutCopy = { ...input, workspace: undefined };
    await expect(service.create({ ...input, role: { source: 'parley', name: 'helper' } })).rejects.toMatchObject({ code: 'bad_request', message: 'Only the engine may assign an autonomous workspace.' });
    await expect(service.create({ ...input, role: { source: 'builtin', name: 'executor' } })).rejects.toMatchObject({ code: 'bad_request', message: 'Only the engine may assign an autonomous workspace.' });
    await expect(service.create(withoutCopy)).rejects.toMatchObject({ code: 'bad_request', message: 'An agent that works on its own starts only in a separate copy of the project.' });
    await expect(service.create({ ...input, worktree: true })).rejects.toMatchObject({ code: 'bad_request' });
    await expect(service.create({ ...input, workspace: { kind: 'artifacts', path: input.workspace.path } })).rejects.toMatchObject({ code: 'bad_request' });
    expect(await sessionsOf(work.work.id)).toHaveLength(0);
  });

  it.each([
    ['2.1.344', 'only from version 2.1.345. Connect the agent token in Settings → Providers, or use an ordinary session.'],
    [null, 'Parley could not read the Claude CLI version'],
  ])('версия CLI %s без токена агентов — отказ своей копии до карты (m-15194)', async (version, text) => {
    const { work, service, input } = await setup(version);
    await expect(service.create(input)).rejects.toMatchObject({ code: 'bad_request', message: expect.stringContaining(text) });
    expect(await sessionsOf(work.work.id)).toHaveLength(0);
  });

  it('с токеном агентов своя копия идёт под общей песочницей, и версия CLI не сверяется', async () => {
    const { work, service, input } = await setup('0.0.1');
    await writeClaudeToken(`sk-ant-oat01-${'FAKEfake0123_-'.repeat(7)}`);
    try {
      await service.create(input);
      expect(await sessionsOf(work.work.id)).toHaveLength(1);
    } finally {
      await clearSecret('claude-token');
    }
  });

  it('обычная сессия Claude на той же версии стартует', async () => {
    const { work, service } = await setup('0.0.1');
    const ordinary = { projectPath: project, workId: work.work.id, provider: 'claude', label: '', task: 'Read', parent: null, worktree: false };
    await service.create(ordinary);
    expect(await sessionsOf(work.work.id)).toHaveLength(1);
  });

  it('GLM и claude со своими аргументами в providers.json — отказ до карты', async () => {
    const { work, service, input } = await setup();
    await expect(service.create({ ...input, provider: 'glm' })).rejects.toMatchObject({ code: 'bad_request' });
    await writeFile(path.join(process.env.PARLEY_HOME!, 'providers.json'), JSON.stringify({ claude: { args: ['--mcp-config', '{mcpConfig}', '{prompt}'] } }));
    await expect(service.create(input)).rejects.toMatchObject({ code: 'bad_request', message: expect.stringContaining('custom command or custom arguments') });
    expect(await sessionsOf(work.work.id)).toHaveLength(0);
  });

  it('запуск: копия как cwd, аргументы own, окружение по списку; продолжение и повторный запуск — отказ', async () => {
    const { work, clone, spawn, service, input } = await setup();
    for (const [name, value] of Object.entries({ SSH_AUTH_SOCK: '/tmp/agent.sock', GIT_ASKPASS: '/bin/askpass', GH_TOKEN: 'gh', GITHUB_TOKEN: 'gh2', CLAUDE_CONFIG_DIR: '/x/.claude', PARLEY_AGENT_TOKEN: 'agent', NPM_TOKEN: 'npm' })) vi.stubEnv(name, value);
    try {
      const ref = await service.create(input);
      const session = (await sessionsOf(work.work.id)).find(row => row.id === ref.sessionId)!;
      expect(session).toMatchObject({ origin: 'board', workspace: input.workspace, worktree: null });
      await service.launch(ref, 'launch', { by: 'board' });
      const options = spawn.mock.calls.at(-1)![1];
      expect(options.cwd).toBe(clone);
      // Остановка — всей группой процессов: дочерний процесс агента не переживёт её (pty-process.test, killGroup).
      expect(options.killGroup).toBe(true);
      const at = (flag: string) => options.args[options.args.indexOf(flag) + 1];
      expect(at('--setting-sources')).toBe('');
      expect(at('--tools')).toBe('Read,Write,Edit,NotebookEdit,Bash,ToolSearch');
      expect(options.args).toContain('--strict-mcp-config');
      expect(at('--permission-mode')).toBe('auto');
      const settings = JSON.parse(await readFile(at('--settings')!, 'utf8'));
      expect(settings.permissions.blockWritesOutsideWorkingDirectories).toBe(true);
      expect(settings.permissions.deny).toEqual(expect.arrayContaining(['Edit(//tmp/**)', 'Edit(//private/tmp/**)']));
      expect(settings).not.toHaveProperty('enabledMcpjsonServers');
      const env = options.env!;
      for (const name of ['SSH_AUTH_SOCK', 'GIT_ASKPASS', 'GH_TOKEN', 'GITHUB_TOKEN', 'CLAUDE_CONFIG_DIR', 'PARLEY_AGENT_TOKEN', 'NPM_TOKEN']) expect(env, name).not.toHaveProperty(name);
      expect(env).toMatchObject({ GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', TMPDIR: path.join(clone, '.parley-tmp'), PATH: process.env.PATH, PARLEY_SESSION_ID: ref.sessionId });
      await service.stop(ref);
      await expect(service.launch(ref, 'resume', { by: 'human' })).rejects.toMatchObject({ code: 'conflict', message: 'A session that worked in a separate copy cannot be continued or woken.' });
      await expect(service.launch(ref, 'launch', { by: 'board' })).rejects.toMatchObject({ code: 'conflict' });
      expect(spawn).toHaveBeenCalledTimes(1);
    } finally { await service.stopAll(); }
  });

  // Задача 12.4 этапа 12: общая песочница не касается Claude по подписке (Р5) — его запуск этапа 11 закреплён снимком
  // команды, окружения и файла настроек, снятым до правок 12.4. Случайные части (пути теста, токены, ревизии) заменены.
  it('снимок запуска Claude по подписке этапа 11: команда, окружение, файл настроек (12.4)', async () => {
    // Снимок не зависит от окружения процесса тестов: переменные, которые пропускает `ownCopyEnv`, — заданы, а те, что
    // запуск читает сам (`launch.ts`: фон MCP, папки Claude и Codex), — сняты, как в CI.
    for (const name of OWN_ENV_ALLOW) if (name !== 'PATH' && name !== 'HOME') vi.stubEnv(name, `env-${name}`);
    for (const name of ['CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS', 'CLAUDE_CONFIG_DIR', 'CLAUDE_PROJECTS_DIR', 'CODEX_HOME']) vi.stubEnv(name, undefined);
    const { clone, spawn, service, input } = await setup('2.1.345', {
      hooks: { url: () => 'http://127.0.0.1:4321/hooks', register: () => 'h'.repeat(64), unregister: () => {} },
      agent: { url: () => 'http://127.0.0.1:4321/agent/browser', register: () => 'a'.repeat(64), unregister: () => {} },
    }, 'makeCopy');
    try {
      const ref = await service.create(input);
      await service.launch(ref, 'launch', { by: 'board' });
      const options = spawn.mock.calls.at(-1)![1];
      const at = (flag: string) => options.args[options.args.indexOf(flag) + 1]!;
      const real = await realpath(project);
      const scrub = (text: string): string => [
        [real, '<PROJECT>'], [project, '<PROJECT>'], [process.env.PARLEY_HOME!, '<PARLEY_HOME>'], [process.env.PATH ?? '<none>', '<PATH>'],
        [process.env.HOME ?? '<none>', '<HOME>'], [process.execPath, '<NODE>'], [path.resolve(path.dirname(STUB), '../..'), '<REPO>'],
      ].reduce((acc, [from, to]) => acc.split(from!).join(to!), text)
        .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<UUID>')
        .replace(new RegExp(ref.workId, 'g'), '<WORK>');
      // Унаследованные от машины значения (USER, LANG, …) — по имени: снимок не зависит от того, где идёт тест.
      const env = Object.fromEntries(Object.entries(options.env!).sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([name, value]) => [name, name !== 'PATH' && name !== 'HOME' && value === process.env[name] ? `<inherited ${name}>` : value]));
      const settings = JSON.parse(await readFile(at('--settings'), 'utf8'));
      // Запреты зависят от соседних папок временного каталога: сверяются с `ownDenyRules` копии, в снимке — метка.
      // Соседи во временном каталоге появляются и исчезают параллельными тестами: они из сверки выпадают.
      const temp = await realpath(tmpdir());
      const stable = (rules: string[]) => rules.filter(rule => !rule.includes(temp));
      expect(stable(settings.permissions.deny)).toEqual(stable(await ownDenyRules(clone)));
      // Запреты внутри проекта (папка работы, запись, попытка с соседями клона) — в снимке: лишняя папка у копии этапа 11
      // (например, `state`) его меняет.
      const insideProject = (settings.permissions.deny as string[]).filter(rule => rule.includes(`${real}/`)).sort();
      settings.permissions.deny = '<ownDenyRules(clone)>';
      const snapshot = {
        command: options.command === STUB ? '<STUB>' : options.command, cwd: options.cwd === clone, killGroup: options.killGroup,
        args: options.args, env, settings, mcp: JSON.parse(await readFile(at('--mcp-config'), 'utf8')), denyInsideProject: insideProject,
      };
      expect(scrub(JSON.stringify(snapshot, null, 2)).replace(/Brief revision: [0-9a-f]+/, 'Brief revision: <REV>')).toMatchSnapshot();
    } finally { await service.stopAll(); }
  });

  describe('общая песочница (задача 12.4): провайдер с адаптером', () => {
    const STUB_ADAPTER: OwnCliAdapter = {
      provider: 'claude', env: () => ({}), args: ['--no-own-sandbox'],
      login: { files: () => [] }, feedRoot: (layout) => layout.state,
      proxy: { domains: [], via: 'env' }, mcp: 'json-file', signals: 'http-hooks', readAllow: () => [], secretEnv: [],
    };
    const channel = (register: (...args: unknown[]) => string) => ({
      hooks: { url: () => 'http://127.0.0.1:4321/hooks', register, unregister: () => {} },
      agent: { url: () => 'http://127.0.0.1:4321/agent/browser', register: () => 'a'.repeat(64), unregister: () => {} },
    });

    it('без готового допуска — отказ с причиной «not ready», процесс не запускается, сессия ждёт', async () => {
      const { work, spawn, service, input } = await setup('2.1.345', { ...channel(() => 'h'.repeat(64)), ownSandbox: { adapters: { claude: STUB_ADAPTER } } });
      try {
        const ref = await service.create(input);
        await expect(service.launch(ref, 'launch', { by: 'board' })).rejects.toMatchObject({
          code: 'bad_request', message: expect.stringContaining('Parley could not check its sandbox'),
        });
        expect(spawn).not.toHaveBeenCalled();
        expect((await sessionsOf(work.work.id)).find(row => row.id === ref.sessionId)).toMatchObject({ lifecycle: 'pending' });
      } finally { await service.stopAll(); }
    });

    it('с допуском: команда из подготовки, добивание после группы, хуки с журналом, файл настроек без командных хуков, итог после выхода', async () => {
      const register = vi.fn((...args: unknown[]) => (args.length > 0 ? 'h'.repeat(64) : ''));
      const finish = vi.fn(async () => 'the sandbox self-check failed: test');
      const prepare = vi.fn(async (run: OwnSandboxRunInput): Promise<OwnSandboxRun> => ({
        command: '/bin/sh', args: ['-c', 'exit 0'], env: { ...run.planEnv, PARLEY_OWN_SANDBOX: '1' }, cwd: run.clonePath,
        runService: 'dev.parley.own.bd-001-1', attempt: path.dirname(run.clonePath), state: path.join(path.dirname(run.clonePath), 'state'),
        proxy: { port: 1, refusals: () => [], close: async () => {} }, finish,
      }));
      const ready = { reaperReady: async () => true, probesBlock: async () => null };
      const { clone, spawn, service, input } = await setup('2.1.345', { ...channel(register), ownSandbox: { adapters: { claude: STUB_ADAPTER }, gate: ready, prepare } });
      try {
        const attached = path.join(taskFilesDir('t-1'), 'shot.png');
        const ref = await service.create({ ...input, task: `${input.task}\n\n@"${attached}" @"/etc/hosts"` });
        await service.launch(ref, 'launch', { by: 'board' });
        const options = spawn.mock.calls.at(-1)![1];
        expect(options).toMatchObject({ command: '/bin/sh', args: ['-c', 'exit 0'], killGroup: true, ownSandboxRunService: 'dev.parley.own.bd-001-1' });
        expect(register.mock.calls[0]?.[4]).toEqual({ journal: true });
        const call = prepare.mock.calls[0]![0];
        expect(call).toMatchObject({ clonePath: clone, projectPath: project, hostPort: 4321, adapter: STUB_ADAPTER });
        expect(call.args[0]).toBe('--no-own-sandbox');
        const workDir = workPaths(project, ref.workId).dir;
        expect(call.extraRead).toEqual(expect.arrayContaining([path.join(workDir, 'settings', `${ref.sessionId}.json`), path.join(workDir, 'mcp', `${ref.sessionId}.json`)]));
        expect(call.extraRead).toContain(attached);
        expect(call.extraRead).not.toContain('/etc/hosts');
        const at = (flag: string) => call.args[call.args.indexOf(flag) + 1]!;
        const settings = JSON.parse(await readFile(at('--settings'), 'utf8'));
        expect(JSON.stringify(settings)).not.toContain('"command"');
        expect(settings).not.toHaveProperty('statusLine');
        expect(settings.sandbox).toEqual({ enabled: false });
        expect(call.planEnv.PARLEY_HOOK_TOKEN).toBe('h'.repeat(64));
        await vi.waitFor(() => expect(finish).toHaveBeenCalledTimes(1));
        await vi.waitFor(() => expect(JSON.stringify(broadcasts)).toContain('the sandbox self-check failed: test'));
      } finally { await service.stopAll(); }
    });

    it('GLM (12.5): адаптер по записи, ключ и адрес только в окружении, папка провайдера не создаётся, лента — из state до конца запуска', async () => {
      const KEY = 'fake-zai-key-0123456789-abcdefghij';
      const finish = vi.fn(async () => null);
      const prepare = vi.fn(async (run: OwnSandboxRunInput): Promise<OwnSandboxRun> => ({
        command: '/bin/sh', args: ['-c', 'exit 0'], env: { ...run.planEnv }, cwd: run.clonePath,
        runService: 'dev.parley.own.bd-001-1', attempt: path.dirname(run.clonePath), state: path.join(path.dirname(run.clonePath), 'state'),
        proxy: { port: 1, refusals: () => [], close: async () => {} }, finish,
      }));
      const ready = { reaperReady: async () => true, probesBlock: async () => null };
      const release = vi.fn();
      const watch = vi.fn(() => release);
      const { clone, service, input } = await setup('2.1.345', { ...channel(() => 'h'.repeat(64)), ownSandbox: { gate: ready, prepare } }, 'fixture', { watchOwnRoot: watch });
      vi.stubEnv('ANTHROPIC_AUTH_TOKEN', 'host-token');
      vi.stubEnv('ANTHROPIC_BASE_URL', 'https://host.example');
      await writeSecret('zai', KEY);
      try {
        const ref = await service.create({ ...input, provider: 'glm' });
        await service.launch(ref, 'launch', { by: 'board' });
        const call = prepare.mock.calls[0]![0];
        expect(call.adapter.provider).toBe('glm');
        expect(call.adapter.proxy.domains).toEqual([new URL(PROVIDERS.glm.runner.env!.ANTHROPIC_BASE_URL!).hostname]);
        expect(call.args.slice(0, 2)).toEqual(['--permission-mode', 'dontAsk']);
        // Режим запуска — один: второй `--permission-mode` из шаблона провайдера его бы перекрыл.
        expect(call.args.filter(arg => arg === '--permission-mode')).toHaveLength(1);
        expect(call.planEnv).toMatchObject({ ANTHROPIC_AUTH_TOKEN: KEY, ANTHROPIC_BASE_URL: PROVIDERS.glm.runner.env!.ANTHROPIC_BASE_URL });
        expect(call.args.join('\n')).not.toContain(KEY);
        for (const file of call.extraRead!.slice(0, 2)) expect(await readFile(file, 'utf8'), file).not.toContain(KEY);
        const root = path.join(path.dirname(clone), 'state', 'claude', 'projects');
        expect(watch).toHaveBeenCalledWith(root);
        await vi.waitFor(() => expect(release).toHaveBeenCalledTimes(1));
        expect(finish.mock.invocationCallOrder[0]!).toBeLessThan(release.mock.invocationCallOrder[0]!);
      } finally { await service.stopAll(); }
    });

    describe('Claude по подписке с токеном (12.11)', () => {
      const TOKEN = `sk-ant-oat01-${'FAKEfake0123_-'.repeat(7)}`;
      const ready = { reaperReady: async () => true, probesBlock: async () => null };
      const prepareOk = (onPrepare?: () => Promise<void>) => vi.fn(async (run: OwnSandboxRunInput): Promise<OwnSandboxRun> => {
        await onPrepare?.();
        return {
          command: '/bin/sh', args: ['-c', 'exit 0'], env: { ...run.planEnv }, cwd: run.clonePath,
          runService: 'dev.parley.own.bd-001-1', attempt: path.dirname(run.clonePath), state: path.join(path.dirname(run.clonePath), 'state'),
          proxy: { port: 1, refusals: () => [], close: async () => {} }, finish: async () => null,
        };
      });

      it('токен подключён — общий путь: токен только в подготовке, не в аргументах, окружении и файлах; обычная сессия его не получает', async () => {
        const prepare = prepareOk();
        const { work, spawn, service, input } = await setup('2.1.345', { ...channel(() => 'h'.repeat(64)), ownSandbox: { gate: ready, prepare } });
        await writeClaudeToken(TOKEN);
        try {
          const ref = await service.create(input);
          await service.launch(ref, 'launch', { by: 'board' });
          const { token, ...call } = prepare.mock.calls[0]![0];
          expect(token).toBe(TOKEN);
          expect(call.adapter).toBe(claudeTokenAdapter);
          expect(call.args.filter(arg => arg === '--permission-mode')).toHaveLength(1);
          expect(call.args.slice(0, 2)).toEqual(['--permission-mode', 'dontAsk']);
          expect(JSON.stringify([call.args, call.planEnv, call.inherited])).not.toContain('sk-ant-oat');
          for (const file of call.extraRead!.slice(0, 2)) expect(await readFile(file, 'utf8'), file).not.toContain('sk-ant-oat');
          expect(service.ownTokenRun(ref)).toBe(true);

          const plain = await service.create({ projectPath: project, workId: work.work.id, provider: 'claude', label: 'Plain', task: 'Look', parent: null });
          if (!spawn.mock.calls.some(([one]) => one.sessionId === plain.sessionId)) await service.launch(plain, 'launch', { by: 'human' });
          expect(prepare).toHaveBeenCalledTimes(1);
          const options = spawn.mock.calls.find(([one]) => one.sessionId === plain.sessionId)![1];
          expect(JSON.stringify([options.command, options.args, options.env])).not.toContain('sk-ant-oat');
          expect(Object.keys(options.env!).filter(name => name.startsWith('CLAUDE_CODE_OAUTH'))).toEqual([]);
          expect(service.ownTokenRun(plain)).toBe(false);
          // Карта и файлы работы (настройки, конфиг MCP) — без токена.
          const dir = workPaths(project, work.work.id).dir;
          for (const item of await readdir(dir, { recursive: true, withFileTypes: true })) {
            const file = path.join(item.parentPath, item.name);
            if (item.isFile()) expect((await readFile(file)).includes('sk-ant-oat'), file).toBe(false);
          }
        } finally { await service.stopAll(); }
      });

      it('токена нет — путь этапа 11; общая песочница не готова — отказ, а не молчаливый прежний путь', async () => {
        const prepare = prepareOk();
        const bare = await setup('2.1.345', { ...channel(() => 'h'.repeat(64)), ownSandbox: { gate: ready, prepare } });
        try {
          const ref = await bare.service.create(bare.input);
          await bare.service.launch(ref, 'launch', { by: 'board' });
          expect(prepare).not.toHaveBeenCalled();
          const { args } = bare.spawn.mock.calls.at(-1)![1];
          expect(args[args.indexOf('--permission-mode') + 1]).toBe('auto');
          expect(bare.service.ownTokenRun(ref)).toBe(false);
        } finally { await bare.service.stopAll(); }
        const closed = await setup('2.1.345', { ...channel(() => 'h'.repeat(64)), ownSandbox: { gate: { ...ready, probesBlock: async () => 'probe write-home failed' }, prepare } });
        await writeClaudeToken(TOKEN);
        try {
          const ref = await closed.service.create(closed.input);
          await expect(closed.service.launch(ref, 'launch', { by: 'board' })).rejects.toMatchObject({ code: 'bad_request', message: expect.stringContaining('did not pass its check on this version of macOS') });
          expect(closed.spawn).not.toHaveBeenCalled();
        } finally { await closed.service.stopAll(); }
      });

      it('токен удалили, пока запуск готовился, — отказ с причиной', async () => {
        const prepare = prepareOk();
        const { spawn, service, input } = await setup('2.1.345', { ...channel(() => 'h'.repeat(64)), ownSandbox: { gate: { ...ready, probesBlock: async () => { await clearSecret('claude-token'); return null; } }, prepare } });
        await writeClaudeToken(TOKEN);
        try {
          const ref = await service.create(input);
          await expect(service.launch(ref, 'launch', { by: 'board' })).rejects.toMatchObject({ code: 'bad_request', message: expect.stringContaining('token of the agents was removed') });
          expect(prepare).not.toHaveBeenCalled();
          expect(spawn).not.toHaveBeenCalled();
        } finally { await service.stopAll(); }
      });
    });

    describe('остановка хоста посреди подготовки', () => {
      const ready = { reaperReady: async () => true, probesBlock: async () => null };
      /** Подготовка ждёт `go`, затем оставляет на диске то же, что настоящая: копию входа, токен и секреты. */
      async function preparing(fails = false) {
        let go = (): void => {};
        const gate = new Promise<void>(resolve => { go = resolve; });
        const closed = vi.fn();
        const prepare = vi.fn(async (run: OwnSandboxRunInput): Promise<OwnSandboxRun> => {
          const attempt = path.dirname(run.clonePath);
          await mkdir(path.join(attempt, 'state', 'home'), { recursive: true });
          await writeFile(path.join(attempt, 'state', 'home', 'login.json'), 'fixture');
          for (const name of ['own-token', 'own-secrets']) await writeFile(path.join(attempt, name), 'fixture');
          await gate;
          if (fails) throw new Error('the host is shutting down');
          return {
            command: '/bin/sh', args: ['-c', 'exit 0'], env: { ...run.planEnv }, cwd: run.clonePath, runService: 'dev.parley.own.bd-001-1',
            attempt, state: path.join(attempt, 'state'), proxy: { port: 1, refusals: () => [], close: async () => {} },
            finish: async () => { closed(); return null; },
          };
        });
        const t = await setup('2.1.345', { ...channel(() => 'h'.repeat(64)), ownSandbox: { gate: ready, prepare } });
        await writeSecret('zai', 'fake-zai-key-0123456789-abcdefghij');
        const ref = await t.service.create({ ...t.input, provider: 'glm' });
        const refused = expect(t.service.launch(ref, 'launch', { by: 'board' })).rejects.toMatchObject({ message: 'the host is shutting down' });
        await vi.waitFor(() => expect(prepare).toHaveBeenCalled(), 10_000);
        const attempt = path.dirname(t.clone);
        await vi.waitFor(() => expect(existsSync(path.join(attempt, 'own-secrets'))).toBe(true));
        return { ...t, ref, go, closed, refused, attempt };
      }

      it('CLI не стартует, подготовленное убрано к концу stopAll; новый запуск — отказ', async () => {
        const t = await preparing();
        const stopping = t.service.stopAll();
        t.go();
        await stopping;
        expect(t.closed).toHaveBeenCalledTimes(1);
        expect(await readdir(t.attempt)).toEqual(['clone']);
        await t.refused;
        expect(t.spawn).not.toHaveBeenCalled();
        await expect(t.service.launch(t.ref, 'launch', { by: 'board' })).rejects.toMatchObject({ message: 'the host is shutting down' });
        expect(t.spawn).not.toHaveBeenCalled();
      });

      it('подготовка зависла — stopAll не ждёт дольше предела; опоздавшая не стартует и убирает за собой', async () => {
        const t = await preparing();
        const from = Date.now();
        await t.service.stopAll();
        const took = Date.now() - from;
        t.go();
        await t.refused;
        expect(t.spawn).not.toHaveBeenCalled();
        expect(t.closed).toHaveBeenCalledTimes(1);
        expect(await readdir(t.attempt)).toEqual(['clone']);
        expect(took).toBeLessThan(OWN_STARTS_STOP_MS + 1_000);
      });

      it('подготовке отказал хранитель входа — копия входа, токен и секреты убраны', async () => {
        const t = await preparing(true);
        const stopping = t.service.stopAll();
        t.go();
        await stopping;
        await t.refused;
        expect(await readdir(t.attempt)).toEqual(['clone']);
      });
    });

    describe('лента переживает удаление state (12.5б)', () => {
      /** Запуск GLM с настоящей службой активности: «CLI» оставляет ленту в state и выходит. */
      async function feedRun(script = 'exit 0') {
        const roots = { claudeRoot: path.join(project, 'no-claude'), codexRoot: path.join(project, 'no-codex') };
        let map: Awaited<ReturnType<typeof readMap>> | undefined;
        const works = { ...fakeWorks(), onMail: () => () => {}, entry: () => (map === undefined ? undefined : { projectPath: project, map }) } as unknown as WorksService;
        const activities: ActivityService[] = [];
        const boot = async (): Promise<ActivityService> => {
          const created = createActivityService(fakeHost(), works, roots);
          activities.push(created);
          await created.start();
          return created;
        };
        const activity = await boot();
        const prepare = async (run: OwnSandboxRunInput): Promise<OwnSandboxRun> => {
          const state = path.join(await realpath(path.dirname(run.clonePath)), 'state');
          const id = run.args[run.args.indexOf('--session-id') + 1]!;
          const folder = path.join(state, 'claude', 'projects', '-copy');
          await mkdir(folder, { recursive: true });
          const at = new Date().toISOString();
          await writeFile(path.join(folder, `${id}.jsonl`), [
            { type: 'user', uuid: 'u-1', sessionId: id, timestamp: at, message: { role: 'user', content: 'Fix the bug' } },
            { type: 'assistant', uuid: 'a-1', parentUuid: 'u-1', sessionId: id, timestamp: at,
              message: { role: 'assistant', id: 'm-1', content: [{ type: 'text', text: 'Kept answer' }], usage: { input_tokens: 7, output_tokens: 5 } } },
          ].map(row => `${JSON.stringify(row)}\n`).join(''));
          return {
            command: '/bin/sh', args: ['-c', script], env: { ...run.planEnv }, cwd: run.clonePath,
            runService: 'dev.parley.own.bd-001-1', attempt: path.dirname(state), state,
            proxy: { port: 1, refusals: () => [], close: async () => {} }, finish: async () => null,
          };
        };
        const ready = { reaperReady: async () => true, probesBlock: async () => null };
        const env = await setup('2.1.345', { ...channel(() => 'h'.repeat(64)), ownSandbox: { gate: ready, prepare } }, 'fixture', {
          watchOwnRoot: activity.watchOwnRoot, addOwnFeed: activity.addOwnFeed, logFile: activity.logFile, ownLogIndex: activity.ownLogIndex,
        });
        await writeSecret('zai', 'fake-zai-key-0123456789-abcdefghij');
        const ref = await env.service.create({ ...env.input, provider: 'glm' });
        const refresh = async () => { map = await readMap(project, ref.workId); return map.sessions.find(row => row.id === ref.sessionId)!; };
        const stopAll = async () => { await env.service.stopAll(); for (const one of activities) await one.stop(); };
        return { ...env, ref, refresh, works, activity, boot, stopAll, kept: path.join(workPaths(project, ref.workId).ownFeed, ref.sessionId) };
      }

      it('state удалена — чат и расход читаются сразу и после перезапуска; удаление сессии уносит ленту', async () => {
        const t = await feedRun();
        try {
          await t.service.launch(t.ref, 'launch', { by: 'board' });
          // Доска: ждёт закрытия сессии, затем удаляет копию вместе со `state`.
          await t.service.close(t.ref);
          await rm(path.join(path.dirname(t.clone), 'state'), { recursive: true });
          const session = await t.refresh();
          const check = async (activity: ActivityService) => {
            await vi.waitFor(() => expect(activity.logFile(t.ref)).not.toBeNull(), 10_000);
            expect(activity.logFile(t.ref)!.startsWith(await realpath(t.kept))).toBe(true);
            expect(activity.usageResolver().whole(session)).toMatchObject({ input: 7, output: 5 });
            expect(await activity.usageResolver().slice(session, [{ from: '2000-01-01T00:00:00.000Z', to: null }])).toMatchObject({ input: 7, output: 5 });
            const feed = createFeedService({ host: fakeHost(), works: t.works, activity, pty: createPtyManager(fakeHost()) } as unknown as Parameters<typeof createFeedService>[0],
              { roots: () => [], ownRoots: () => activity.ownRoots() });
            try { expect(JSON.stringify((await feed.snapshot(t.ref)).items)).toContain('Kept answer'); } finally { await feed.stop(); }
          };
          await check(t.activity);
          await check(await t.boot());
          await t.service.delete(t.ref);
          await expect(stat(t.kept)).rejects.toMatchObject({ code: 'ENOENT' });
        } finally { await t.stopAll(); }
      });

      it('журнал перед выходом заменён ссылкой — итоговые метрики сессии не из чужого файла', async () => {
        const t = await feedRun('while [ ! -e ../go ]; do sleep 0.1; done');
        try {
          await t.service.launch(t.ref, 'launch', { by: 'board' });
          // Журнал подставного запуска записан до наблюдателя, а тот видит только новое: файл трогаем, пока не найдётся.
          const log = path.join(path.dirname(t.clone), 'state', 'claude', 'projects', '-copy', `${(await t.refresh()).providerSessionId}.jsonl`);
          await vi.waitFor(async () => {
            await utimes(log, new Date(), new Date());
            expect(t.activity.logFile(t.ref)).not.toBeNull();
          }, { timeout: 15_000, interval: 1_000 });
          const file = t.activity.logFile(t.ref)!;
          const human = path.join(project, 'human.jsonl');
          await writeFile(human, (await readFile(file, 'utf8')).replaceAll('"input_tokens":7', '"input_tokens":777'));
          await rm(file);
          await symlink(human, file);
          await writeFile(path.join(path.dirname(t.clone), 'go'), '');
          await vi.waitFor(async () => expect((await t.refresh()).lifecycle).toBe('sleeping'), 10_000);
          expect((await t.refresh()).metrics).toBeNull();
        } finally { await t.stopAll(); }
      });

      it('перенос не удался — предупреждение, итог запуска и закрытие сессии обычные', async () => {
        const t = await feedRun();
        try {
          // На месте папки лент — файл: создать в ней ничего нельзя.
          await writeFile(workPaths(project, t.ref.workId).ownFeed, '');
          await t.service.launch(t.ref, 'launch', { by: 'board' });
          await vi.waitFor(async () => expect((await t.refresh()).lifecycle).toBe('sleeping'), 10_000);
          await t.service.close(t.ref);
          const session = await t.refresh();
          expect(session.lifecycle).toBe('closed');
          expect(session.history).toContainEqual(expect.objectContaining({ event: 'sleeping', exitCode: 0 }));
          expect(t.activity.ownRoots()).toEqual([]);
        } finally { await t.stopAll(); }
      });
    });

    describe('Codex (12.7)', () => {
      const ready = { reaperReady: async () => true, probesBlock: async () => null };
      const refusals: Array<{ at: string; target: string; reason: string }> = [];
      /** Запуск с подставной подготовкой: «CLI» — сценарий оболочки; `ownTurn` — что видно в ленте. */
      async function codexRun(script: string, options: { direct?: boolean; gate?: typeof ready; turn?: () => 'none' | 'ok' | 'failed' } = {}) {
        refusals.length = 0;
        const register = vi.fn(() => 'h'.repeat(64));
        const prepare = vi.fn(async (run: OwnSandboxRunInput): Promise<OwnSandboxRun> => ({
          command: '/bin/sh', args: ['-c', script], env: { ...run.planEnv }, cwd: run.clonePath,
          runService: 'dev.parley.own.bd-001-1', attempt: path.dirname(run.clonePath), state: path.join(path.dirname(run.clonePath), 'state'),
          proxy: { port: 1, refusals: () => refusals as never, close: async () => {} }, finish: async () => null,
          ...(run.adapter.proxy.signIn === undefined ? {} : { signIn: run.adapter.proxy.signIn }),
        }));
        const watch = vi.fn(() => () => {});
        const consents = { request: vi.fn() };
        setEnv('PARLEY_CODEX_BIN', STUB);
        const t = await setup('0.177.1', {
          ...channel(register), codexHookCommand: async () => '/x/hook', consents: consents as never,
          ownSandbox: { ...(options.gate === undefined ? { gate: ready } : { gate: options.gate }), prepare, codexTools: { direct: async () => options.direct ?? true } },
        }, 'fixture', { watchOwnRoot: watch, ownTurn: options.turn ?? (() => 'ok') });
        const ref = await t.service.create({ ...t.input, provider: 'codex' });
        return { ...t, ref, register, prepare, watch, consents };
      }

      it('нет обёртки общей песочницы — запуск отклонён, а не идёт без неё', async () => {
        const t = await codexRun('exit 0', { gate: { ...ready, probesBlock: async () => 'probe write-home failed' } });
        try {
          await expect(t.service.launch(t.ref, 'launch', { by: 'board' })).rejects.toMatchObject({ code: 'bad_request', message: expect.stringContaining('did not pass its check on this version of macOS') });
          expect(t.spawn).not.toHaveBeenCalled();
          expect(t.prepare).not.toHaveBeenCalled();
        } finally { await t.service.stopAll(); }
      });

      it('аргументы адаптера — первыми и только в подготовку; хуков и вопроса о доверии нет; лента — с сессией', async () => {
        const t = await codexRun('exit 0');
        try {
          await t.service.launch(t.ref, 'launch', { by: 'board' });
          const call = t.prepare.mock.calls[0]![0];
          expect(call.args.slice(0, codexOwnAdapter.args.length)).toEqual(codexOwnAdapter.args);
          expect(call).toMatchObject({ hostPort: 4321, directTools: true });
          expect(call.planEnv).not.toHaveProperty('PARLEY_HOOK_TOKEN');
          expect(call.args.join('\n')).not.toContain('/x/hook');
          expect(t.register).not.toHaveBeenCalled();
          expect(t.consents.request).not.toHaveBeenCalled();
          // В pty уходит только команда из подготовки.
          expect(t.spawn.mock.calls.at(-1)![1].args).toEqual(['-c', 'exit 0']);
          expect(t.watch).toHaveBeenCalledWith(path.join(path.dirname(t.clone), 'state', 'codex', 'sessions'), t.ref);
        } finally { await t.service.stopAll(); }
      });

      it('CLI без ключа прямых инструментов — строка слоя про exec, признак уходит в засев', async () => {
        const t = await codexRun('exit 0', { direct: false });
        try {
          await t.service.launch(t.ref, 'launch', { by: 'board' });
          const call = t.prepare.mock.calls[0]![0];
          expect(call.directTools).toBe(false);
          expect(call.args.join('\n')).toContain('tools.mcp__parley__report');
        } finally { await t.service.stopAll(); }
      });

      it.each([
        ['код 0', 'exit 0', false, null],
        ['код 0 и отказ домена входа', 'exit 0', true, null],
        ['код 1 со строкой ошибки', 'echo "Error: broken"; exit 1', false, { kind: 'exited', code: 1, line: 'broken' }],
        ['код 1 и отказ домена входа', 'echo "Error: broken"; exit 1', true, { kind: 'sign-in' }],
      ] as const)('выход CLI: %s', async (_name, script, refused, fault) => {
        const t = await codexRun(script);
        try {
          if (refused) refusals.push({ at: '', target: 'auth.openai.com:443', reason: 'domain' });
          expect(t.service.ownRunFault(t.ref)).toBeNull();
          await t.service.launch(t.ref, 'launch', { by: 'board' });
          await vi.waitFor(async () => expect((await sessionsOf(t.work.work.id)).find(row => row.id === t.ref.sessionId)!.lifecycle).toBe('sleeping'), 10_000);
          expect(t.service.ownRunFault(t.ref)).toEqual(fault);
        } finally { await t.service.stopAll(); }
      });

      it('живой CLI: отказ домена входа — sign-in только вместе с ходом, который кончился ошибкой; нет хода две минуты — stalled', async () => {
        let turn: 'none' | 'ok' | 'failed' = 'none';
        const t = await codexRun('exec sleep 30', { turn: () => turn });
        const now = Date.now();
        try {
          await t.service.launch(t.ref, 'launch', { by: 'board' });
          refusals.push({ at: '', target: 'raw.githubusercontent.com:443', reason: 'domain' });
          turn = 'failed';
          expect(t.service.ownRunFault(t.ref)).toBeNull();
          refusals.push({ at: '', target: 'auth.openai.com:443', reason: 'domain' });
          turn = 'ok';
          expect(t.service.ownRunFault(t.ref)).toBeNull();
          turn = 'failed';
          expect(t.service.ownRunFault(t.ref)).toEqual({ kind: 'sign-in' });
          turn = 'none';
          expect(t.service.ownRunFault(t.ref)).toBeNull();
          const clock = vi.spyOn(Date, 'now').mockReturnValue(now + OWN_FIRST_TURN_MS + 60_000);
          expect(t.service.ownRunFault(t.ref)).toEqual({ kind: 'stalled' });
          turn = 'ok';
          expect(t.service.ownRunFault(t.ref)).toBeNull();
          clock.mockRestore();
          // Остановил хост: это не ошибка CLI.
          await t.service.stop(t.ref);
          expect(t.service.ownRunFault(t.ref)).toBeNull();
        } finally { await t.service.stopAll(); }
      });
    });

    it('сбой добивания после выхода — ownReapFailure с причиной, у другой сессии — null (12.6b)', async () => {
      const prepare = vi.fn(async (run: OwnSandboxRunInput): Promise<OwnSandboxRun> => ({
        // Метка не того формата: помощник не вызывается, итог добивания — отказ с причиной.
        command: '/bin/sh', args: ['-c', 'exit 0'], env: { ...run.planEnv }, cwd: run.clonePath, runService: 'bad',
        attempt: path.dirname(run.clonePath), state: path.join(path.dirname(run.clonePath), 'state'),
        proxy: { port: 1, refusals: () => [], close: async () => {} }, finish: async () => null,
      }));
      const ready = { reaperReady: async () => true, probesBlock: async () => null };
      const { service, input } = await setup('2.1.345', { ...channel(() => 'h'.repeat(64)), ownSandbox: { adapters: { claude: STUB_ADAPTER }, gate: ready, prepare } });
      try {
        const ref = await service.create(input);
        expect(service.ownReapFailure(ref)).toBeNull();
        await service.launch(ref, 'launch', { by: 'board' });
        await vi.waitFor(() => expect(service.ownReapFailure(ref)).toBe('bad run service "bad"'));
        expect(service.ownReapFailure({ ...ref, sessionId: 's-other' })).toBeNull();
      } finally { await service.stopAll(); }
    });
  });
});
