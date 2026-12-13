/**
 * Допуск запуска под потолок машины (спека сна агентов и ёмкости 2026-10-30, 4.2; план 2, задача 7): `launch()` спрашивает
 * сервис ёмкости после бюджета работы и до worktree, скилла и процесса. Сервис ёмкости здесь — подделка: она отдаёт заданный
 * билет и пишет вызовы (настоящее решение и очередь проверяет `capacity-service.test.ts`). Сессии, карта и процессы
 * настоящие, вместо `claude` и `codex` — заглушка.
 */

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { addSession, agentFileText, agentsDir, BOARD_START_DELAY_MS, compareQueued, createWork, DEFAULT_RESOURCE_LIMITS, ENGINE,
  grantTrust, openMemoryDb, readMap, readParleyAgent, readStoredMap, revokeTrust, saveConfig, updateMap } from '@parley/core';
import type { BoardItem, LaunchClass, MachineTicket, WorkSession } from '@parley/core';
import type { EventData, EventName, SessionRef } from '@parley/protocol';
import type { ActivityService } from '../activity/activity-service.js';
import { createDispatchStore } from '../board/dispatch-store.js';
import { createBoardDispatcher } from '../board/dispatcher.js';
import { createCapacityService } from '../capacity/capacity-service.js';
import type { HostContext } from '../context.js';
import { HostError } from '../errors.js';
import { createScheduleStore } from '../parley-agents/schedules.js';
import { createPtyManager } from '../pty/pty-manager.js';
import type { WorksService } from '../works/works-service.js';
import { createSessionsService } from './sessions-service.js';
import type { SessionsFeedOptions } from './sessions-service.js';

const STUB = fileURLToPath(new URL('../../test/stub-agent.mjs', import.meta.url));
const runGit = promisify(execFile);

vi.setConfig({ testTimeout: 30_000 });

type Capacity = NonNullable<SessionsFeedOptions['capacity']>;

let broadcasts: Array<{ event: EventName; data: unknown }> = [];
let logged: Array<{ line: string; fields: Record<string, unknown> }> = [];
let project = '';
let extraEnv: string[] = [];
const cleanup: Array<() => Promise<unknown>> = [];

function setEnv(key: string, value: string): void {
  process.env[key] = value;
  extraEnv.push(key);
}

function fakeHost(): HostContext {
  return {
    version: '0.0.0',
    startedAt: new Date().toISOString(),
    paths: { dir: '', socket: '', token: '', pid: '', log: '' },
    log: {
      info: (line, fields) => logged.push({ line, fields: (fields ?? {}) as Record<string, unknown> }),
      warn: () => {},
      error: () => {},
    },
    clients: () => [],
    liveSessions: () => 0,
    broadcast: (event, data) => broadcasts.push({ event, data: data as EventData<EventName> }),
    onShutdown: () => {},
    shutdown: async () => {},
    busy: () => {},
  };
}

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

function fakeActivity(): ActivityService {
  return {
    start: async () => {},
    get: () => undefined,
    markSeen: () => {},
    logFile: () => null,
    onChange: () => () => {},
    stop: async () => {},
  };
}

const QUEUE: MachineTicket = { kind: 'queue', reason: 'machine-limit', live: 2, limit: 2 };
const START: MachineTicket = { kind: 'start', live: 0, limit: 2 };

/** Подделка сервиса ёмкости: отдаёт билет из `state` и пишет вызовы. */
function fakeCapacity(ticket: MachineTicket) {
  const state = { ticket };
  const admit = vi.fn<Capacity['admit']>(async () => state.ticket);
  const settle = vi.fn<Capacity['settle']>();
  const pump = vi.fn<Capacity['pump']>();
  const capacity: Capacity = { admit, settle, pump };
  return { state, admit, settle, pump, capacity };
}

/** Сервис сессий с настоящим PTY и подделкой ёмкости. */
function rig(capacity: Capacity, feed: SessionsFeedOptions = {}) {
  const pty = createPtyManager(fakeHost());
  const sessions = createSessionsService(fakeHost(), fakeWorks(), pty, fakeActivity(), { capacity, ...feed });
  cleanup.push(() => sessions.stopAll());
  return { sessions, pty };
}

/** Работа с `count` сессиями в `pending`: s-01, s-02, … */
async function workWith(count: number): Promise<{ workId: string; ref: (n: number) => SessionRef }> {
  const { work } = await createWork(project, { title: 'Работа', goal: '' });
  await updateMap(project, work.id, (map) => {
    for (let i = 0; i < count; i += 1) addSession(map, { provider: 'claude', label: `s${i + 1}`, task: 'т' });
  });
  return { workId: work.id, ref: (n) => ({ projectPath: project, workId: work.id, sessionId: `s-0${n}` }) };
}

const sessionOf = async (ref: SessionRef): Promise<WorkSession> =>
  (await readMap(ref.projectPath, ref.workId)).sessions.find((candidate) => candidate.id === ref.sessionId)!;

const attemptsOf = async (ref: SessionRef) =>
  (await readMap(ref.projectPath, ref.workId)).resources?.attempts.filter((attempt) => attempt.session === ref.sessionId) ?? [];

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const notices = (kind: string) =>
  broadcasts.filter((item) => item.event === 'host.notice' && (item.data as { kind: string }).kind === kind).map((item) => item.data as { ref: SessionRef; text: string });

beforeEach(async () => {
  project = await mkdtemp(path.join(tmpdir(), 'parley-sessions-queue-'));
  broadcasts = [];
  logged = [];
  setEnv('PARLEY_CLAUDE_BIN', STUB);
  setEnv('PARLEY_CODEX_BIN', STUB);
  setEnv('PARLEY_SKILL_NAVIGATOR', '0');
  // Настройки и доверие — в своей домашней папке теста, не в общей песочнице процесса.
  setEnv('PARLEY_HOME', await mkdtemp(path.join(tmpdir(), 'parley-sessions-queue-home-')));
});

afterEach(async () => {
  for (const run of cleanup.splice(0)) await run();
  vi.unstubAllEnvs();
  for (const key of extraEnv) delete process.env[key];
  extraEnv = [];
  await rm(project, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

async function scheduledRig(options: {
  provider?: 'claude' | 'codex';
  model?: string;
  ticket?: MachineTicket;
  machine?: true;
} = {}) {
  const { provider = 'claude', model = null, ticket = QUEUE } = options;
  const home = path.join(project, 'home');
  const bin = path.join(project, 'bin');
  const agents = agentsDir(process.env.PARLEY_HOME);
  await Promise.all([mkdir(home), mkdir(bin), mkdir(agents, { recursive: true })]);
  await writeFile(path.join(home, '.claude.json'), JSON.stringify({ projects: {
    [await realpath(project)]: { hasTrustDialogAccepted: true },
  } }));
  await symlink(STUB, path.join(bin, provider));
  const writeRole = (instructions: string, mode: 'session' | 'reads' = 'session') =>
    writeFile(path.join(agents, 'reviewer.md'), agentFileText({
      name: 'Reviewer', description: 'Reviews changes', tools: [], instructions, mode,
    }));
  await writeRole('Review the approved edits.');
  vi.stubEnv('HOME', home);
  vi.stubEnv('CODEX_HOME', path.join(process.env.PARLEY_HOME!, 'codex-home'));
  vi.stubEnv('PARLEY_CLAUDE_PROJECTS_DIR', path.join(home, '.claude', 'projects'));
  vi.stubEnv('PATH', `${bin}${path.delimiter}${process.env.PATH ?? ''}`);
  vi.stubEnv(`PARLEY_${provider.toUpperCase()}_BIN`, undefined);
  vi.stubEnv(`HARNAS_${provider.toUpperCase()}_BIN`, undefined);
  if (provider === 'codex') await grantTrust(project, 'window');

  const { work } = await createWork(project, { title: 'Scheduled review' });
  const readAgent = vi.fn((stem: string) => readParleyAgent(stem, process.env.PARLEY_HOME));
  const parsed = await readAgent('reviewer');
  if (parsed?.status !== 'valid') throw new Error('Expected a valid agent');
  const db = openMemoryDb();
  let now = Date.now();
  const at = new Date(now).toISOString();
  const store = createDispatchStore(db, () => now);
  const schedules = createScheduleStore(db, () => now);
  const card: BoardItem = { id: 'b-001', title: 'Review', details: 'Review', state: 'backlog', checked: false, section: null };
  schedules.insert({
    id: 'daily', agent: 'reviewer', agentHash: parsed.agent.hash, projectPath: project, task: card.details,
    provider, model, kind: 'timer', state: 'active', workId: work.id, everyMinutes: 1440,
    when: { every: 1440 }, name: null, columnKey: null, expiresDays: 7, startWithoutMe: false,
    maxMinutes: 10, pauseReason: null, nextDueAt: at, expiresAt: new Date(now + 86_400_000).toISOString(),
    failures: 0, createdAt: at, updatedAt: at,
  });
  const host = fakeHost();
  const pty = createPtyManager(host);
  const fake = fakeCapacity(ticket);
  const machine = createCapacityService(host, {
    pty, works: {
      snapshot: () => ({ entries: [{ projectPath: project, map: readStoredMap(project, work.id) }], branches: {} }),
      onChange: () => () => {},
    },
    pressure: { current: () => ({ level: 'normal' }), onReading: () => () => {} },
    config: () => Promise.resolve({ machineConcurrent: 1, sleepAfterMinutes: 0 }),
    launch: (ref, mode, choice) => sessions.launch(ref, mode, choice),
    retry: () => {}, sleep: () => undefined,
  });
  const version = provider === 'claude' ? '2.1.345' : '0.177.1';
  const fresh = vi.fn((): Promise<string> => Promise.resolve(version));
  const sessions = createSessionsService(host, fakeWorks(), pty, fakeActivity(), {
    capacity: options.machine ? machine : fake.capacity,
    providerVersions: { ready: Promise.resolve(), get: () => version, fresh },
    scheduledBoardStart: {
      allowed: (...args) => dispatcher.scheduledStartAllowed(...args),
      cancel: (...args) => dispatcher.cancelScheduledStart(...args),
    },
  });
  cleanup.push(async () => { machine.stop(); await sessions.stopAll(); db.close(); });
  const dispatcher = createBoardDispatcher({
    store, sessions, readMap, now: () => now, rules: { schedules, readAgent, changed: () => {} },
    readCards: async () => [{ ...card }],
    take: async ({ target }) => {
      if (!('sessionId' in target)) throw new Error('Expected a session');
      Object.assign(card, { state: 'in-progress', taken: `${target.workId}/${target.sessionId}` });
      return [];
    },
    returnCard: async () => { delete card.taken; card.state = 'backlog'; return true; },
    limits: async () => DEFAULT_RESOURCE_LIMITS, roleTitle: async () => 'Reviewer', leanAgents: async () => false,
    startRecipe: async () => { throw new Error('Unexpected recipe'); }, recipeName: async () => null,
    archiveRoom: async () => {}, markReview: async () => {}, activityOf: () => undefined,
    lastLetterFrom: () => null, notify: () => {},
  });
  const row = await dispatcher.delegate({
    cardProjectPath: project, workProjectPath: project, workId: work.id, cardId: card.id!, target: { kind: 'role', role: 'parley:reviewer' },
    provider, model, worktree: false, trigger: 'schedule', scheduleId: 'daily',
  });
  const start = async () => {
    now += BOARD_START_DELAY_MS;
    await dispatcher.tick();
    const session = (await readMap(project, work.id)).sessions[0];
    if (session === undefined) throw new Error(`Expected pending session: ${store.get(row.id)?.detail}`);
    return { projectPath: project, workId: work.id, sessionId: session.id };
  };
  return { card, dispatcher, fake, fresh, machine, pty, readAgent, row, schedules, sessions, start, store, writeRole };
}

describe('scheduled board launch', () => {
  it('leaves an ordinary Delegate in the machine queue without consulting the timer guard', async () => {
    const { ref } = await workWith(1);
    const target = ref(1);
    await updateMap(project, target.workId, (map) => { map.sessions[0]!.origin = 'board'; });
    const { capacity } = fakeCapacity(QUEUE);
    const allowed = vi.fn(async () => false);
    const { sessions } = rig(capacity, {
      legacyScheduledSession: () => false,
      scheduledBoardStart: { allowed, cancel: vi.fn() },
    });

    expect(await sessions.launch(target, 'launch', { by: 'board' })).toBe('queued');
    expect(allowed).not.toHaveBeenCalled();
  });

  it.each(['edit while queued', 'pause while queued', 'edit during first launch', 'change session model'] as const)(
    'cancels the card before any process can start (%s)', async change => {
      const initial = change === 'edit during first launch';
      const { card, dispatcher, fake, pty, row, schedules, sessions, start, store } = await scheduledRig({
        ticket: initial ? START : QUEUE, ...(change === 'change session model' ? { model: 'sonnet' } : {}),
      });
      if (initial) fake.admit.mockImplementationOnce(async () => {
        schedules.update('daily', { task: 'Changed while reserving a slot' });
        return START;
      });
      const spawn = vi.spyOn(pty, 'start').mockImplementation(() => { throw new Error('Unexpected process start'); });
      const ref = await start();
      if (!initial) {
        expect((await sessionOf(ref)).queued).toMatchObject({ by: 'board' });
        expect(store.get(row.id)?.state).toBe('running');
        expect(await dispatcher.scheduledStartAllowed({ ...ref, projectPath: path.dirname(project) })).toBe(false);
        if (change === 'change session model') {
          await expect(sessions.setModel(ref, 'opus')).rejects.toThrow('Change the model in the schedule');
          expect((await sessionOf(ref)).model).toBe('sonnet');
          // A queued record from an earlier host may already contain a changed model.
          await updateMap(project, ref.workId, map => { map.sessions[0]!.model = 'opus'; });
          expect(schedules.get('daily')?.model).toBe('sonnet');
        } else {
          schedules.update('daily', change === 'pause while queued' ? { state: 'paused' } : { task: 'Changed in the queue' });
        }
        fake.state.ticket = START;
        await expect(sessions.launch(ref, 'launch', { by: 'board' })).rejects.toThrow('no longer matches');
      }
      expect(spawn).not.toHaveBeenCalled();
      const closed = await sessionOf(ref);
      expect(closed.lifecycle).toBe('closed');
      expect(closed.queued ?? null).toBeNull();
      expect(store.get(row.id)).toMatchObject({ state: 'cancelled', reason: 'start-failed' });
      expect(card.state).toBe('backlog');
      expect(card.taken).toBeUndefined();
    },
  );

  it('resumes with the approved role and refuses a changed role in reads mode', async () => {
    const { pty, start, sessions, writeRole } = await scheduledRig({ ticket: START });
    const spawn = vi.spyOn(pty, 'start');
    const ref = await start();
    expect(spawn.mock.lastCall?.[1].args.join(' ')).toContain('Review the approved edits.');
    await sessions.stop(ref);
    const sleeping = await sessionOf(ref);
    expect(sleeping.lifecycle).toBe('sleeping');
    const transcriptDir = path.join(process.env.PARLEY_CLAUDE_PROJECTS_DIR!, 'fixture');
    await mkdir(transcriptDir, { recursive: true });
    await writeFile(path.join(transcriptDir, `${sleeping.providerSessionId}.jsonl`), '');
    await expect(sessions.launch(ref, 'resume')).resolves.toBe('started');
    expect(spawn.mock.lastCall?.[1].args).toContain('--resume');
    expect(spawn.mock.lastCall?.[1].args.join(' ')).toContain('Review the approved edits.');
    await sessions.stop(ref);

    await writeRole('These instructions were never approved for write access.', 'reads');
    spawn.mockClear();
    await expect(sessions.launch(ref, 'resume')).rejects.toThrow('no longer matches');
    expect(spawn).not.toHaveBeenCalled();
  });

  it('checks the role snapshot read for resume even if the file is restored during verification', async () => {
    const { pty, readAgent, start, sessions, writeRole } = await scheduledRig({ ticket: START });
    const ref = await start();
    await sessions.stop(ref);
    await writeRole('Unapproved instructions in session mode.');
    readAgent.mockImplementationOnce(async (stem) => {
      await writeRole('Review the approved edits.');
      return readParleyAgent(stem, process.env.PARLEY_HOME);
    });
    const spawn = vi.spyOn(pty, 'start').mockImplementation(() => { throw new Error('Unexpected process start'); });
    await expect(sessions.launch(ref, 'resume')).rejects.toThrow('no longer matches');
    expect(spawn).not.toHaveBeenCalled();
  });

  it.each([
    ['trust revoked', 'Trust the project folder in Parley before scheduling this Codex session.'],
    ['unsupported version', 'Scheduled sessions require Codex 0.177.1 or newer. Install or update the standard CLI.'],
    ['probe error', 'the start failed'],
  ] as const)('releases the card with a safe reason on capacity promotion (%s)', async (change, detail) => {
    const { card, fresh, machine, pty, row, start, store } = await scheduledRig({ provider: 'codex', machine: true });
    const blocker = { projectPath: project, workId: row.workId, sessionId: 's-99' };
    expect(await machine.admit({ ref: blocker, launchClass: 'human' })).toMatchObject({ kind: 'start' });
    const spawn = vi.spyOn(pty, 'start').mockImplementation(() => { throw new Error('Unexpected process start'); });
    const ref = await start();
    expect(await sessionOf(ref)).toMatchObject({ lifecycle: 'pending', queued: { by: 'board' } });
    expect(store.get(row.id)?.state).toBe('running');
    expect(card.taken).toBe(`${ref.workId}/${ref.sessionId}`);

    if (change === 'trust revoked') await revokeTrust(project);
    else if (change === 'unsupported version') fresh.mockResolvedValue('0.0.1');
    else fresh.mockRejectedValue(new Error('private provider diagnostic'));
    machine.start();
    machine.settle(blocker);
    await vi.waitFor(() => expect(store.get(row.id)).toMatchObject({ state: 'failed', reason: 'start-failed', detail }));
    expect(await sessionOf(ref)).toMatchObject({ lifecycle: 'closed' });
    expect(machine.queue()).toEqual([]);
    expect(card.state).toBe('backlog');
    expect(card.taken).toBeUndefined();
    expect(spawn).not.toHaveBeenCalled();
  });
});

describe('launch(): ответ queue', () => {
  it('процесса нет, резерв работы снят, запись очереди в карте, насос позван, шаги не дошли до worktree', async () => {
    const { ref } = await workWith(2);
    const { capacity, admit, settle, pump } = fakeCapacity(QUEUE);
    const { sessions, pty } = rig(capacity);
    const target = ref(2);

    expect(await sessions.launch(target, 'launch', { by: 's-01' })).toBe('queued');

    expect(admit).toHaveBeenCalledTimes(1);
    expect(admit).toHaveBeenCalledWith({ ref: target, launchClass: 'agent' });
    expect(pty.get(target)).toBeUndefined();
    // Билет `queue` слота не берёт: снимать нечего.
    expect(settle).not.toHaveBeenCalled();
    expect(pump).toHaveBeenCalledTimes(1);
    const session = await sessionOf(target);
    expect(session.lifecycle).toBe('pending');
    expect(session.queued).toEqual({
      class: 'agent', mode: 'launch', by: 's-01', at: expect.any(String), reason: 'machine-limit', live: 2, limit: 2,
    });
    expect(await attemptsOf(target)).toEqual([expect.objectContaining({ kind: 'launch', actor: 's-01', state: 'released' })]);
    // PARLEY.md заводится после worktree: допуск стоит раньше.
    expect(existsSync(path.join(project, 'PARLEY.md'))).toBe(false);
    // Время шагов: запуск в очереди — не отказ.
    const timing = logged.find((entry) => entry.line === 'запуск сессии: время шагов');
    expect(timing?.fields).toMatchObject({ queued: true });
    expect(timing?.fields).not.toHaveProperty('failed');
  });

  it('насос зовётся, когда резерв работы уже снят и запись очереди уже в карте', async () => {
    const { ref } = await workWith(1);
    const { capacity, pump } = fakeCapacity(QUEUE);
    const { sessions } = rig(capacity);
    const target = ref(1);
    let atPump: { reserved: number; queued: boolean } | undefined;
    // После вызова насоса `launch` ничего не ждёт и сразу снимает ключ `launching`: иначе продвинутый насосом запуск
    // этой же сессии упёрся бы в этот ключ и ничего не сделал.
    pump.mockImplementation(() => {
      const map = readStoredMap(target.projectPath, target.workId);
      atPump = {
        reserved: map.resources?.attempts.filter((attempt) => attempt.state === 'reserved').length ?? 0,
        queued: map.sessions.find((candidate) => candidate.id === target.sessionId)?.queued != null,
      };
    });

    await sessions.launch(target, 'launch');

    expect(atPump).toEqual({ reserved: 0, queued: true });
  });

  it('повторная постановка сохраняет время и поднимает класс, но не понижает', async () => {
    const { ref } = await workWith(2);
    const { capacity, admit } = fakeCapacity(QUEUE);
    const { sessions } = rig(capacity);
    const target = ref(2);

    await sessions.launch(target, 'launch', { by: 's-01' });
    const first = (await sessionOf(target)).queued!;
    expect(first).toMatchObject({ class: 'agent', by: 's-01' });
    await sleep(5);

    // Человек нажал Resume: класс старше, время прежнее.
    expect(await sessions.launch(target, 'resume', { by: 'human' })).toBe('queued');
    const raised = (await sessionOf(target)).queued!;
    expect(raised).toMatchObject({ class: 'human', mode: 'resume', by: 'human', at: first.at });
    expect(admit).toHaveBeenLastCalledWith({ ref: target, launchClass: 'human' });
    await sleep(5);

    // Агент снова просит запуск: класс человека не понижается.
    await sessions.launch(target, 'launch', { by: 's-01' });
    expect((await sessionOf(target)).queued).toMatchObject({ class: 'human', mode: 'resume', by: 'human', at: first.at });
  });

  it('вид запуска в записи — тот, что просили: подъём письмом новому агенту после замены остаётся resume, а не launch', async () => {
    const { ref } = await workWith(1);
    // Агент заменён, но ещё не стартовал: внутри `launch()` запуск станет `launch` с пакетом передачи, очередь же должна
    // помнить, что просили `resume` от будильника — такой подъём насос продолжает через `retry`, а не через `launch`.
    await updateMap(project, ref(1).workId, (map) => {
      const session = map.sessions[0]!;
      session.providerSessionId = null;
      session.previousAgents = [{
        provider: 'claude', model: null, effort: null, providerSessionId: 'old-conversation', startedAt: '2026-10-31T10:00:00.000Z',
        endedAt: '2026-10-31T11:00:00.000Z', reason: 'manual', requestedBy: 'human', carried: 'handover',
      }];
    });
    const { capacity } = fakeCapacity(QUEUE);
    const { sessions } = rig(capacity, { takeover: { handover: (async () => ({ text: 'HANDOVER-PACKAGE', tailFile: null })) as never } });

    expect(await sessions.launch(ref(1), 'resume', { by: 'wake' })).toBe('queued');

    expect((await sessionOf(ref(1))).queued).toMatchObject({ class: 'mail', mode: 'resume', by: 'wake' });
  });

  it('причина и числа берутся из билета последней постановки', async () => {
    const { ref } = await workWith(1);
    const { capacity, state } = fakeCapacity(QUEUE);
    const { sessions } = rig(capacity);
    const target = ref(1);

    await sessions.launch(target, 'launch', { by: 'human' });
    expect((await sessionOf(target)).queued).toMatchObject({ reason: 'machine-limit', live: 2, limit: 2 });

    state.ticket = { kind: 'queue', reason: 'memory-critical', live: 7, limit: 18 };
    await sessions.launch(target, 'launch', { by: 'human' });
    expect((await sessionOf(target)).queued).toMatchObject({ reason: 'memory-critical', live: 7, limit: 18 });
  });

  it('закрытая за время допуска сессия очередь не получает: записи нет', async () => {
    const { ref } = await workWith(1);
    const { capacity, admit } = fakeCapacity(QUEUE);
    const { sessions } = rig(capacity);
    const target = ref(1);
    admit.mockImplementationOnce(async () => {
      await updateMap(target.projectPath, target.workId, (map) => {
        map.sessions.find((candidate) => candidate.id === target.sessionId)!.lifecycle = 'closed';
      });
      return QUEUE;
    });

    expect(await sessions.launch(target, 'launch')).toBe('queued');

    const session = await sessionOf(target);
    expect(session.lifecycle).toBe('closed');
    expect(session.queued ?? null).toBeNull();
  });

  it('Codex без согласия на папку: удержание раньше допуска, ёмкость не спрашивают', async () => {
    const { ref } = await workWith(1);
    await updateMap(project, ref(1).workId, (map) => {
      map.sessions[0]!.provider = 'codex';
    });
    const { capacity, admit } = fakeCapacity(QUEUE);
    const request = vi.fn(() => ({}) as never);
    const { sessions } = rig(capacity, { consents: { request } });

    expect(await sessions.launch(ref(1), 'launch', { by: 'auto' })).toBe('held');

    expect(request).toHaveBeenCalledTimes(1);
    expect(admit).not.toHaveBeenCalled();
    expect((await sessionOf(ref(1))).queued ?? null).toBeNull();
  });
});

describe('launch(): ответ start и overflow', () => {
  it('start: процесс идёт, резерв снят сразу за стартом, уведомления о потолке нет', async () => {
    const { ref } = await workWith(1);
    const { capacity, admit, settle } = fakeCapacity(START);
    const { sessions, pty } = rig(capacity);
    const target = ref(1);
    const aliveAtSettle: boolean[] = [];
    settle.mockImplementation((settled) => {
      aliveAtSettle.push(pty.get(settled) !== undefined);
    });

    expect(await sessions.launch(target, 'launch')).toBe('started');

    expect(admit).toHaveBeenCalledWith({ ref: target, launchClass: 'human' });
    // Резерв машины снимается тогда, когда слот уже держит процесс; и один раз.
    expect(settle).toHaveBeenCalledTimes(1);
    expect(settle).toHaveBeenCalledWith(target);
    expect(aliveAtSettle).toEqual([true]);
    expect(pty.get(target)).toBeDefined();
    expect((await sessionOf(target)).queued ?? null).toBeNull();
    expect(notices('machine-over-limit')).toEqual([]);
    expect(existsSync(path.join(project, 'PARLEY.md'))).toBe(true);
    expect(logged.find((entry) => entry.line === 'запуск сессии: время шагов')?.fields).not.toHaveProperty('queued');
  });

  it('overflow по потолку: процесс идёт, человеку уведомление machine-over-limit с числом «живые + этот / потолок»', async () => {
    const { ref } = await workWith(1);
    const { capacity } = fakeCapacity({ kind: 'overflow', reason: 'machine-limit', live: 18, limit: 18 });
    const { sessions, pty } = rig(capacity);

    expect(await sessions.launch(ref(1), 'launch')).toBe('started');

    expect(pty.get(ref(1))).toBeDefined();
    expect(notices('machine-over-limit')).toEqual([expect.objectContaining({ ref: ref(1), text: 'S01 started over the machine limit (19/18)' })]);
  });

  it('overflow по памяти: уведомление без чисел', async () => {
    const { ref } = await workWith(1);
    const { capacity } = fakeCapacity({ kind: 'overflow', reason: 'memory-critical', live: 3, limit: 18 });
    const { sessions } = rig(capacity);

    expect(await sessions.launch(ref(1), 'launch')).toBe('started');

    expect(notices('machine-over-limit')).toEqual([expect.objectContaining({ ref: ref(1), text: 'S01 started while memory is critical' })]);
  });

  it('overflow, чей запуск отказал до старта: уведомления нет, резерв снят', async () => {
    const { ref } = await workWith(1);
    const { capacity, settle } = fakeCapacity({ kind: 'overflow', reason: 'machine-limit', live: 18, limit: 18 });
    const { sessions } = rig(capacity, { spawnLimits: async () => null });

    await expect(sessions.launch(ref(1), 'launch')).rejects.toThrow('spawn-budget-unavailable');

    expect(settle).toHaveBeenCalledTimes(1);
    expect(notices('machine-over-limit')).toEqual([]);
  });
});

describe('launch(): резерв машины снимается на любом исходе', () => {
  it('сбой до старта процесса: settle в finally, резерв работы released', async () => {
    const { ref } = await workWith(1);
    const { capacity, admit, settle } = fakeCapacity(START);
    // Предел длины запуска не определён: запуск падает после допуска и резерва, до `pty.start`.
    const { sessions, pty } = rig(capacity, { spawnLimits: async () => null });
    const target = ref(1);

    await expect(sessions.launch(target, 'launch')).rejects.toThrow('spawn-budget-unavailable');

    expect(admit).toHaveBeenCalledTimes(1);
    expect(settle).toHaveBeenCalledTimes(1);
    expect(settle).toHaveBeenCalledWith(target);
    expect(pty.get(target)).toBeUndefined();
    expect(await attemptsOf(target)).toEqual([expect.objectContaining({ state: 'released' })]);
  });

  it('отказ до допуска (провайдера нет в реестре): ёмкость не спрашивают и не снимают', async () => {
    const { ref } = await workWith(1);
    await updateMap(project, ref(1).workId, (map) => {
      map.sessions[0]!.provider = 'removed-provider';
    });
    const { capacity, admit, settle, pump } = fakeCapacity(START);
    const { sessions } = rig(capacity);

    await expect(sessions.launch(ref(1), 'launch')).rejects.toThrow('removed-provider');

    expect(admit).not.toHaveBeenCalled();
    expect(settle).not.toHaveBeenCalled();
    expect(pump).not.toHaveBeenCalled();
  });

  it('отказ бюджета работы: допуск машины стоит после него, поэтому ёмкость не спрашивают', async () => {
    await saveConfig({ workConcurrent: 1 });
    const { ref } = await workWith(2);
    const { capacity, admit, settle } = fakeCapacity(START);
    const { sessions } = rig(capacity);
    await sessions.launch(ref(1), 'launch');
    admit.mockClear();
    settle.mockClear();

    await expect(sessions.launch(ref(2), 'launch')).rejects.toMatchObject({ data: { code: 'resource-budget' } });

    expect(admit).not.toHaveBeenCalled();
    expect(settle).not.toHaveBeenCalled();
  });
});

describe('launch(): класс запуска', () => {
  it('из by: нет by — человек, wake — письмо, id сессии — агент, engine — движок', async () => {
    const { ref } = await workWith(5);
    const { capacity, admit, state } = fakeCapacity(QUEUE);
    const { sessions } = rig(capacity);
    const classOf = (n: number): LaunchClass | undefined => admit.mock.calls.find(([request]) => request.ref.sessionId === ref(n).sessionId)?.[0].launchClass;

    await sessions.launch(ref(1), 'launch');
    await sessions.launch(ref(2), 'launch', { by: 'human' });
    await sessions.launch(ref(3), 'resume', { by: 'wake' });
    await sessions.launch(ref(4), 'launch', { by: 's-01' });
    // Движок в очередь не встаёт: допуск отвечает ему `start`.
    state.ticket = START;
    await sessions.launch(ref(5), 'launch', { by: ENGINE });

    expect([1, 2, 3, 4, 5].map(classOf)).toEqual(['human', 'human', 'mail', 'agent', 'engine']);
    expect((await sessionOf(ref(3))).queued).toMatchObject({ class: 'mail', mode: 'resume', by: 'wake' });
  });

  it('явный launchClass перекрывает класс из by: письмо человека будит как человек', async () => {
    const { ref } = await workWith(1);
    const { capacity, admit } = fakeCapacity(QUEUE);
    const { sessions } = rig(capacity);

    await sessions.launch(ref(1), 'resume', { by: 'wake', launchClass: 'human' });

    expect(admit).toHaveBeenCalledWith({ ref: ref(1), launchClass: 'human' });
    expect((await sessionOf(ref(1))).queued).toMatchObject({ class: 'human', mode: 'resume', by: 'wake' });
  });

  it('без сервиса ёмкости допуска нет: запуск идёт как раньше', async () => {
    const { ref } = await workWith(1);
    const pty = createPtyManager(fakeHost());
    const sessions = createSessionsService(fakeHost(), fakeWorks(), pty, fakeActivity());
    cleanup.push(() => sessions.stopAll());

    expect(await sessions.launch(ref(1), 'launch')).toBe('started');

    expect(pty.get(ref(1))).toBeDefined();
  });
});

describe('create(): сессия в очереди', () => {
  it('агент: ответ с queued и причиной, сессия pending, процесса нет, ни одного резерва в ожидании', async () => {
    const { workId, ref } = await workWith(1);
    const { capacity } = fakeCapacity(QUEUE);
    const { sessions, pty } = rig(capacity);

    const created = await sessions.create({
      projectPath: project, workId, provider: 'claude', label: 'Peer', task: 'Implement', parent: null, requestedBy: ref(1).sessionId,
    });

    expect(created).toEqual({ projectPath: project, workId, sessionId: 's-02', queued: 'machine-limit' });
    expect(pty.get(created)).toBeUndefined();
    const session = await sessionOf(created);
    expect(session.lifecycle).toBe('pending');
    expect(session.queued).toMatchObject({ class: 'agent', mode: 'launch', by: 's-01', reason: 'machine-limit' });
    const map = await readMap(project, workId);
    expect(map.resources?.spawned).toBe(1);
    expect(await attemptsOf(created)).toEqual([expect.objectContaining({ state: 'released' })]);
    expect(map.resources?.attempts.filter((attempt) => attempt.state === 'reserved')).toEqual([]);
  });

  it('причина памяти доходит до ответа агенту', async () => {
    const { workId, ref } = await workWith(1);
    const { capacity } = fakeCapacity({ kind: 'queue', reason: 'memory-critical', live: 5, limit: 18 });
    const { sessions } = rig(capacity);

    const created = await sessions.create({
      projectPath: project, workId, provider: 'claude', label: 'Peer', task: 'Implement', parent: null, requestedBy: ref(1).sessionId,
    });

    expect(created.queued).toBe('memory-critical');
  });

  it('быстрая сессия человека (пустое задание): очередь первым классом, mode new', async () => {
    const { workId } = await workWith(0);
    const { capacity, admit } = fakeCapacity(QUEUE);
    const { sessions } = rig(capacity);

    const created = await sessions.create({ projectPath: project, workId, provider: 'claude', label: 'quick', task: '', parent: null });

    expect(created.queued).toBe('machine-limit');
    expect(admit).toHaveBeenCalledWith({ ref: { projectPath: project, workId, sessionId: created.sessionId }, launchClass: 'human' });
    expect((await sessionOf(created)).queued).toMatchObject({ class: 'human', mode: 'new', by: 'human' });
  });

  it('запись очереди не нашлась в карте: в ответе потолок машины', async () => {
    const { workId, ref } = await workWith(1);
    const { capacity, admit } = fakeCapacity(QUEUE);
    const { sessions } = rig(capacity);
    // Сессию уже подняли другим путём, пока `create` ждал ответа: записи очереди в карте нет.
    admit.mockImplementationOnce(async (request) => {
      await updateMap(project, workId, (map) => {
        map.sessions.find((candidate) => candidate.id === request.ref.sessionId)!.lifecycle = 'active';
      });
      return { kind: 'queue', reason: 'memory-critical', live: 5, limit: 18 };
    });

    const created = await sessions.create({
      projectPath: project, workId, provider: 'claude', label: 'Peer', task: 'Implement', parent: null, requestedBy: ref(1).sessionId,
    });

    expect(created.queued).toBe('machine-limit');
  });

  it('сессия с worktree в очереди: план записан, каталог не создан', async () => {
    await runGit('git', ['init', '-b', 'main', project]);
    await runGit('git', ['-C', project, 'config', 'user.email', 'тест@parley']);
    await runGit('git', ['-C', project, 'config', 'user.name', 'тест']);
    await writeFile(path.join(project, 'README.md'), 'старт\n', 'utf8');
    await runGit('git', ['-C', project, 'add', 'README.md']);
    await runGit('git', ['-C', project, 'commit', '-m', 'первый']);
    setEnv('PARLEY_WORKTREE_ROOT', await mkdtemp(path.join(tmpdir(), 'parley-sessions-queue-wt-')));
    const { workId, ref } = await workWith(1);
    const { capacity } = fakeCapacity(QUEUE);
    const { sessions } = rig(capacity);

    const created = await sessions.create({
      projectPath: project, workId, provider: 'claude', label: 'Peer', task: 'Implement', parent: null, requestedBy: ref(1).sessionId, worktree: true,
    });

    expect(created.queued).toBe('machine-limit');
    const session = await sessionOf(created);
    expect(session.worktree?.createdAt).toBeNull();
    expect(existsSync(session.worktree?.path as string)).toBe(false);
  });
});

describe("launchBy: 'board' (спека диспетчера доски, Р11)", () => {
  it('create при занятой машине ставит запуск в очередь классом agent, позади запуска человека, вставшего позже', async () => {
    const { workId, ref } = await workWith(1);
    const { capacity, admit } = fakeCapacity(QUEUE);
    const { sessions, pty } = rig(capacity);

    const created = await sessions.create({ projectPath: project, workId, provider: 'claude', label: 'Board', task: 'Implement', parent: null, launchBy: 'board' });
    await sleep(5);
    expect(await sessions.launch(ref(1), 'launch')).toBe('queued');

    expect(created.queued).toBe('machine-limit');
    expect(pty.get(created)).toBeUndefined();
    expect(admit).toHaveBeenCalledWith({ ref: { projectPath: project, workId, sessionId: created.sessionId }, launchClass: 'agent' });
    const board = (await sessionOf(created)).queued!;
    const human = (await sessionOf(ref(1))).queued!;
    expect(board).toMatchObject({ class: 'agent', mode: 'launch', by: 'board' });
    expect(human).toMatchObject({ class: 'human' });
    expect(human.at > board.at).toBe(true);
    // Порядок очереди: класс раньше времени — человек, вставший позже, идёт первым.
    expect([board, human].sort(compareQueued)).toEqual([human, board]);
    expect(await attemptsOf(created)).toEqual([expect.objectContaining({ actor: 'board', state: 'released' })]);
  });

  it('launch с by board при исчерпанном workConcurrent — HostError resource-budget; ёмкость не спрашивают', async () => {
    await saveConfig({ workConcurrent: 1 });
    const { ref } = await workWith(2);
    const { capacity, admit } = fakeCapacity(START);
    const { sessions, pty } = rig(capacity);
    await sessions.launch(ref(1), 'launch');
    admit.mockClear();

    const refused = await sessions.launch(ref(2), 'launch', { by: 'board' }).then(() => null, (error: unknown) => error);

    expect(refused).toBeInstanceOf(HostError);
    expect(refused).toMatchObject({ code: 'conflict', data: { code: 'resource-budget', reason: 'concurrent', scope: 'work', limit: 1 } });
    expect(admit).not.toHaveBeenCalled();
    expect(pty.get(ref(2))).toBeUndefined();
    expect((await sessionOf(ref(2))).lifecycle).toBe('pending');
    expect(await attemptsOf(ref(2))).toEqual([]);
  });
});

describe('switchAgent(): замена при полном потолке', () => {
  it('queued проходит до ответа: switching остаётся, запись очереди есть, процесса нет', async () => {
    const { ref } = await workWith(1);
    const { capacity, state, admit } = fakeCapacity(START);
    const { sessions, pty } = rig(capacity, {
      takeover: { handover: (async () => ({ text: 'HANDOVER-PACKAGE', tailFile: null })) as never },
    });
    const target = ref(1);
    await sessions.launch(target, 'launch');
    expect(pty.get(target)).toBeDefined();
    // Потолок заполнился, пока агент жил: новому агенту места нет.
    state.ticket = QUEUE;
    admit.mockClear();
    const requestId = '00000000-0000-4000-8000-000000000001';

    // Заглушка не отдаёт хуков, поэтому «у приглашения» не видно: замена живой сессии — с force.
    const result = await sessions.switchAgent(target, { requestId, provider: 'codex', force: true });

    expect(result).toEqual({ outcome: 'queued', carried: 'handover' });
    expect(admit).toHaveBeenCalledWith({ ref: target, launchClass: 'human' });
    expect(pty.get(target)).toBeUndefined();
    const session = await sessionOf(target);
    expect(session).toMatchObject({ provider: 'codex', lifecycle: 'sleeping', switching: { id: requestId, to: 'codex' } });
    expect(session.queued).toMatchObject({ class: 'human', mode: 'launch', by: 'human', reason: 'machine-limit' });
    // Повтор того же запроса — тот же ответ, без второй замены.
    expect(await sessions.switchAgent(target, { requestId, provider: 'codex', force: true })).toEqual(result);
    expect((await sessionOf(target)).previousAgents).toHaveLength(1);
  });
});
