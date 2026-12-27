/**
 * Диспетчер ведёт запись агента `own` (план agents v2, задача 11.4; спека, Р10): копия, захват, ветка, остановка по
 * вопросу и пределу времени, уборка. Сессия — заглушка (живой CLI не запускается), git и копия — настоящие, во временной
 * папке.
 */
import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BOARD_RETRIES_MAX, DEFAULT_RESOURCE_LIMITS, OWN_COPY_MAX_MINUTES, addSession, openMemoryDb, setResult, transitionSession, workPaths,
} from '@parley/core';
import type { BoardItem, DispatchRow, WorkMap } from '@parley/core';
import type { SessionRef } from '@parley/protocol';
import type { SessionLive } from '../activity/activity-service.js';
import { HostError } from '../errors.js';
import { hostText, storedHostText, type HostText } from '../host-text.js';
import type { CreateSessionInput, CreatedSession, LaunchOutcome } from '../sessions/sessions-service.js';
import { OWN_SECRETS_FILE, OwnCopyError, captureCopy, makeCopy, publishBranch, removeCopy } from '../agents-copy/own-copy.js';
import { createDispatchStore, type DispatchStore } from './dispatch-store.js';
import { createBoardDispatcher, type OwnCopyIo } from './dispatcher.js';
import type { OwnRunFault } from '../own-sandbox/run-fault.js';
import { wireSigns } from './signs.js';

const exec = promisify(execFile);
const T0 = Date.parse('2026-12-11T10:00:00.000Z');
const WORK = 'w-0042';
const ROLE = 'parley:bug-fixer';
const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true }))); });

type Deferred = { promise: Promise<void>; resolve(): void };
const deferred = (): Deferred => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
};
const exists = (file: string) => fs.lstat(file).then(() => true, () => false);

async function project() {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'own-dispatch-')));
  dirs.push(dir);
  const env = {
    PATH: process.env.PATH, HOME: dir, LC_ALL: 'C', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
  };
  const projectPath = path.join(dir, 'app');
  await fs.mkdir(projectPath);
  const git = async (...args: string[]) => (await exec('git', ['-C', projectPath, ...args], { env })).stdout.trim();
  await git('init', '-q', '-b', 'main');
  await fs.writeFile(path.join(projectPath, 'README.md'), 'readme\n');
  await git('add', '.');
  await git('commit', '-q', '-m', 'initial');
  return { projectPath, git };
}

/** Общая база, доска и карта на несколько экземпляров диспетчера: второй — «хост после перезапуска». */
async function world() {
  const { projectPath, git } = await project();
  let clock = T0;
  const db = openMemoryDb();
  const store = createDispatchStore(db, () => clock);
  const cards: BoardItem[] = [
    { id: 'b-012', title: 'Fix the login bug', details: 'The form crashes.', checked: false, section: null, state: 'backlog' },
  ];
  const card = (): BoardItem => cards[0]!;
  const work: WorkMap = {
    schemaVersion: 2,
    work: { id: WORK, title: 'w', goal: '', status: 'active', createdAt: new Date(T0).toISOString(), updatedAt: new Date(T0).toISOString() },
    sessions: [],
    rooms: [],
  };
  return {
    projectPath, git, db, store, cards, card, work,
    now: () => clock,
    advance: (ms: number) => { clock += ms; },
    copies: path.join(workPaths(projectPath, WORK).dir, 'agent-copies'),
  };
}
type World = Awaited<ReturnType<typeof world>>;

function dispatcherOf(w: World, options: { ownCopy?: Partial<OwnCopyIo>; store?: DispatchStore; ownProvider?: (provider: string) => Promise<void> } = {}) {
  const events: string[] = [];
  const created: CreateSessionInput[] = [];
  const notices: string[] = [];
  const activity = new Map<string, SessionLive>();
  /** Сбой добивания общей песочницы по id сессии (`SessionsService.ownReapFailure`). */
  const reapFailures = new Map<string, string>();
  /** Итог запуска Codex по id сессии (`SessionsService.ownRunFault`). */
  const runFaults = new Map<string, OwnRunFault>();
  const tokenRuns = new Set<string>();
  /** Выход процесса заглушки: `close` ждёт его, как `pty.stop` ждёт `exit`. */
  const hooks = { exit: null as Deferred | null, onCreate: (input: CreateSessionInput): void => { void input; } };
  const sessions = {
    create: vi.fn(async (input: CreateSessionInput): Promise<CreatedSession> => {
      events.push('create');
      created.push(input);
      hooks.onCreate(input);
      const session = addSession(w.work, { provider: input.provider, label: input.label, task: input.task });
      // Карта общая у экземпляров диспетчера: номер не повторяется и после «перезапуска».
      session.id = `s-${899 + w.work.sessions.length}`;
      return { projectPath: input.projectPath, workId: input.workId!, sessionId: session.id };
    }),
    launch: vi.fn(async (ref: SessionRef): Promise<LaunchOutcome> => {
      events.push(`launch ${ref.sessionId}`);
      transitionSession(w.work, ref.sessionId, 'active');
      return 'started';
    }),
    close: vi.fn(async (ref: SessionRef): Promise<void> => {
      events.push(`stop ${ref.sessionId}`);
      if (hooks.exit !== null) await hooks.exit.promise;
      events.push(`exit ${ref.sessionId}`);
      const session = w.work.sessions.find((one) => one.id === ref.sessionId);
      if (session !== undefined && session.lifecycle !== 'closed') transitionSession(w.work, ref.sessionId, 'closed');
    }),
  };
  const dispatcher = createBoardDispatcher({
    store: options.store ?? w.store,
    sessions,
    take: vi.fn(async (input) => {
      const target = input.target as { workId: string; sessionId: string };
      w.card().taken = `${target.workId}/${target.sessionId}`;
      w.card().state = 'in-progress';
      return [];
    }),
    readCards: async () => w.cards.map((item) => ({ ...item })),
    returnCard: vi.fn(async (_path: string, id: string, runRef: string) => {
      const item = w.cards.find((candidate) => candidate.id === id);
      if (item !== undefined && item.taken === runRef) {
        events.push(`return ${id}`);
        delete item.taken;
        item.state = 'backlog';
      }
      return true;
    }),
    readMap: async () => structuredClone(w.work),
    limits: async () => DEFAULT_RESOURCE_LIMITS,
    roleTitle: async (_path, role) => (role === ROLE ? 'Bug fixer' : null),
    agentName: (stem) => (stem === 'bug-fixer' ? 'Bug fixer' : null),
    startRecipe: async () => { throw new Error('no recipes'); },
    recipeName: async () => null,
    archiveRoom: async () => undefined,
    leanAgents: async () => false,
    markReview: vi.fn(async () => { w.card().state = 'review'; }),
    activityOf: (ref) => activity.get(ref.sessionId),
    notify: (notice: { cardId: string; text: HostText }) => notices.push(notice.text.english),
    ownAgent: async (role) => role === ROLE,
    ...(options.ownProvider === undefined ? {} : { ownProvider: options.ownProvider }),
    ownReapFailure: (ref) => reapFailures.get(ref.sessionId) ?? null,
    ownRunFault: (ref) => runFaults.get(ref.sessionId) ?? null,
    ownTokenRun: (ref) => tokenRuns.has(ref.sessionId),
    ownCopy: {
      remove: async (input) => {
        events.push(`remove ${path.relative(w.copies, input.path)}`);
        await removeCopy(input);
      },
      ...options.ownCopy,
    },
    now: w.now,
  });
  return { dispatcher, sessions, events, created, notices, activity, hooks, reapFailures, runFaults, tokenRuns };
}
type Run = ReturnType<typeof dispatcherOf>;

/** Delegate агента `own` со стартом «сейчас» и тик: запись `running`, сессия поднята в копии. */
async function startOwn(w: World, run: Run): Promise<{ row: DispatchRow; clone: string; ref: SessionRef }> {
  const inserted = await run.dispatcher.delegate({
    cardProjectPath: w.projectPath, workProjectPath: w.projectPath, cardId: 'b-012', workId: WORK,
    target: { kind: 'role', role: ROLE }, provider: 'claude', model: null, worktree: true, trigger: 'run', start: 'now',
  });
  await run.dispatcher.tick();
  const row = w.store.get(inserted.id)!;
  expect(row.state).toBe('running');
  const sessionId = row.runRef!.split('/')[1]!;
  return { row, clone: row.copyPath!, ref: { projectPath: w.projectPath, workId: WORK, sessionId } };
}

/** `report(done)` сессии: итог в карте и карточка в Review (так её двигает `markBoardReview` в процессе MCP). */
function reportDone(w: World, ref: SessionRef): void {
  setResult(w.work, ref.sessionId, 'done', new Date(w.now()).toISOString());
  w.card().state = 'review';
}

const blocked = (kind: 'approval' | 'question' | 'startup' | 'limit' | 'sign-in'): SessionLive => ({
  activity: { activity: 'blocked', need: { kind, since: new Date(T0).toISOString(), detail: '', resetsAt: null, window: null, account: null } },
  metrics: null,
} as unknown as SessionLive);

describe('диспетчер: запись own (задача 11.4)', () => {
  it('полный путь: копия и base в записи до сессии, сессия в копии без worktree, итог — ветка с одним коммитом, копия удалена после выхода', async () => {
    const w = await world();
    const run = dispatcherOf(w);
    const base = await w.git('rev-parse', 'HEAD');
    run.hooks.onCreate = (input) => {
      // Р10, «Хранение»: путь копии и base записаны до создания сессии, копия на диске.
      const stored = w.store.listByState(['starting'])[0]!;
      expect(stored.copyPath).toBe(input.workspace?.path);
      expect(stored.copyBase).toBe(base);
    };
    const { row, clone, ref } = await startOwn(w, run);
    expect(run.created[0]).toMatchObject({
      worktree: false, launchBy: 'board',
      workspace: { kind: 'clone', path: clone, branch: 'agent/b-012-1', sha: base },
    });
    expect(clone.startsWith(path.join(w.copies, row.id, '1'))).toBe(true);
    expect(await fs.readFile(path.join(clone, 'README.md'), 'utf8')).toBe('readme\n');

    await fs.writeFile(path.join(clone, 'fix.txt'), 'fixed\n');
    await fs.writeFile(path.join(clone, '.parley-tmp', 'scratch'), 'tmp\n');
    reportDone(w, ref);
    w.advance(60_000);
    await run.dispatcher.tick();

    const done = w.store.get(row.id)!;
    expect(done).toMatchObject({ state: 'done', reason: null, detail: '', branch: 'agent/b-012-1', filesChanged: 1 });
    const commit = await w.git('rev-parse', 'refs/heads/agent/b-012-1');
    expect(await w.git('rev-parse', `${commit}^`)).toBe(base);
    expect(await w.git('show', '-s', '--format=%s', commit)).toBe('Agent Bug fixer: Fix the login bug');
    expect(await w.git('ls-tree', '-r', '--name-only', commit)).toBe('README.md\nfix.txt');
    // Проект не тронут: HEAD и рабочее дерево прежние, в нём нет файла агента.
    expect(await w.git('rev-parse', 'HEAD')).toBe(base);
    expect(await exists(path.join(w.projectPath, 'fix.txt'))).toBe(false);
    // Остановка → выход процесса → удаление копии; карточка осталась в Review.
    expect(run.events.slice(run.events.indexOf(`stop ${ref.sessionId}`))).toEqual([`stop ${ref.sessionId}`, `exit ${ref.sessionId}`, `remove ${row.id}`]);
    expect(await exists(path.join(w.copies, row.id))).toBe(false);
    expect(w.card().state).toBe('review');
  });

  it('запись провайдера не годится режиму own (адрес, 12.5) — failed с причиной ещё до копии; сбой DNS — повтор', async () => {
    for (const [error, state] of [
      [new HostError('bad_request', 'its address must be https on port 443'), 'failed'], [new Error('getaddrinfo EAI_AGAIN'), 'waiting'],
    ] as const) {
      const w = await world();
      const run = dispatcherOf(w, { ownProvider: async () => { throw error; } });
      const inserted = await run.dispatcher.delegate({
        cardProjectPath: w.projectPath, workProjectPath: w.projectPath, cardId: 'b-012', workId: WORK,
        target: { kind: 'role', role: ROLE }, provider: 'glm', model: null, worktree: true, trigger: 'run', start: 'now',
      });
      await run.dispatcher.tick();
      const row = w.store.get(inserted.id)!;
      expect(row.state).toBe(state);
      if (state === 'failed') expect(row).toMatchObject({ reason: 'start-failed', detail: 'its address must be https on port 443' });
      expect(run.created).toEqual([]);
      expect(await exists(w.copies)).toBe(false);
    }
  });

  it('без изменений — done «Nothing changed», ветки нет', async () => {
    const w = await world();
    const run = dispatcherOf(w);
    const { row, ref } = await startOwn(w, run);
    reportDone(w, ref);
    await run.dispatcher.tick();
    expect(w.store.get(row.id)).toMatchObject({ state: 'done', detail: 'Nothing changed', branch: null, filesChanged: 0 });
    expect(await w.git('branch', '--list', 'agent/*')).toBe('');
    expect(await exists(path.join(w.copies, row.id))).toBe(false);
  });

  it.each([
    [{ kind: 'sign-in' }, 'sign-in', '', 'sign'],
    [{ kind: 'limit' }, 'limit', '', 'limit'],
    [{ kind: 'limit', line: 'Retrying in 240s (attempt 3/10): busy' }, 'limit', 'the agent hit its usage limit: Retrying in 240s (attempt 3/10): busy', 'attempt 3/10'],
    [{ kind: 'exited', code: 1, line: 'required MCP servers failed to initialize: parley' }, 'start-failed',
      'the agent CLI stopped with exit code 1 before it handed in the work: required MCP servers failed to initialize: parley', 'exit code 1'],
    [{ kind: 'exited', code: 7, line: null }, 'start-failed', 'the agent CLI stopped with exit code 7 before it handed in the work', 'exit code 7'],
    [{ kind: 'stalled' }, 'start-failed', 'the agent CLI started but never began the work; it may be waiting on a screen Parley does not know', 'never began'],
  ] as const satisfies ReadonlyArray<readonly [OwnRunFault, string, string, string]>)('итог запуска CLI %j — failed: %s без повтора, копия удалена, карточка в Backlog (12.7)', async (fault, reason, detail, notice) => {
    const w = await world();
    const run = dispatcherOf(w);
    const { row, ref } = await startOwn(w, run);
    // CLI вышел сам: сессия уснула раньше, чем пришёл тик.
    if (fault.kind === 'exited') transitionSession(w.work, ref.sessionId, 'sleeping');
    run.runFaults.set(ref.sessionId, fault);
    await run.dispatcher.tick();
    expect(w.store.get(row.id)).toMatchObject({ state: 'failed', reason, detail, attempts: 1 });
    expect(run.notices.at(-1)).toContain(notice);
    expect(w.card().state).toBe('backlog');
    expect(await exists(path.join(w.copies, row.id))).toBe(false);
    w.advance(60 * 60_000);
    await run.dispatcher.tick();
    expect(run.created).toHaveLength(1);
  });

  it('токен Claude не принят (12.11): failed: sign-in, на карточке — что сделать; вопрос того же запуска текст не меняет', async () => {
    const w = await world();
    const run = dispatcherOf(w);
    const { row, ref } = await startOwn(w, run);
    run.tokenRuns.add(ref.sessionId);
    run.activity.set(ref.sessionId, blocked('sign-in'));
    await run.dispatcher.tick();
    expect(w.store.get(row.id)).toMatchObject({ state: 'failed', reason: 'sign-in', detail: expect.stringContaining('claude setup-token') });
    expect(run.notices.at(-1)).toContain('connect the new token in Settings');
    expect(await exists(path.join(w.copies, row.id))).toBe(false);
  });

  it('отказ вендора у own — остановка: failed: vendor-error, текст вендора на карточке и в уведомлении', async () => {
    const w = await world();
    const run = dispatcherOf(w);
    const { row, ref } = await startOwn(w, run);
    const since = new Date(w.now()).toISOString();
    run.activity.set(ref.sessionId, { activity: { activity: 'unseen', need: null, turnEndedAt: since, failure: { since, error: null, text: 'model not found\nmore', turnId: null } } } as unknown as SessionLive);
    await run.dispatcher.tick();
    expect(w.store.get(row.id)).toMatchObject({ state: 'failed', reason: 'vendor-error', detail: 'model not found' });
    expect(run.notices.at(-1)).toContain('the provider returned an error: model not found');
    expect(w.card()).toMatchObject({ state: 'backlog' });
  });

  it.each([
    ['approval', 'asked-approval'], ['question', 'asked-question'], ['startup', 'asked-question'], ['sign-in', 'sign-in'], ['limit', 'limit'],
  ] as const)('need %s в свёртке активности — остановка в момент события, failed: %s, карточка в Backlog, копия удалена', async (kind, reason) => {
    const w = await world();
    const run = dispatcherOf(w);
    const { row, ref } = await startOwn(w, run);
    let listener: ((ref: SessionRef, value: SessionLive) => void) | undefined;
    wireSigns({ activity: { onChange: (l) => { listener = l; return () => undefined; } }, dispatcher: run.dispatcher, watched: () => run.dispatcher.watched(), now: w.now });
    // Событие активности, без тика и без карты: карта узнала бы о вопросе только через 120 с.
    listener!(ref, blocked(kind));
    await vi.waitFor(() => expect(w.store.get(row.id)!.state).toBe('failed'));
    expect(w.store.get(row.id)).toMatchObject({ state: 'failed', reason });
    expect(run.sessions.close).toHaveBeenCalledWith(ref);
    expect(w.card()).toMatchObject({ state: 'backlog' });
    expect(w.card().taken).toBeUndefined();
    expect(await exists(path.join(w.copies, row.id))).toBe(false);
    expect(run.events.indexOf(`exit ${ref.sessionId}`)).toBeLessThan(run.events.indexOf(`remove ${row.id}`));
    expect(run.notices).toHaveLength(1);
  });

  it.each([
    ['итог done в записи сессии', 'result'], ['карточка в Review этим запуском', 'card'],
  ] as const)('need после сдачи (%s), но до тика — захват и ветка, а не остановка', async (_name, submitted) => {
    const w = await world();
    const run = dispatcherOf(w);
    const { row, clone, ref } = await startOwn(w, run);
    let listener: ((ref: SessionRef, value: SessionLive) => void) | undefined;
    wireSigns({ activity: { onChange: (l) => { listener = l; return () => undefined; } }, dispatcher: run.dispatcher, watched: () => run.dispatcher.watched(), now: w.now });
    await fs.writeFile(path.join(clone, 'fix.txt'), 'fixed\n');
    if (submitted === 'result') setResult(w.work, ref.sessionId, 'done', new Date(w.now()).toISOString());
    else w.card().state = 'review';
    // Сдал и упёрся в лимит до тика (≤60 с): событие `need` приходит раньше, чем тик увидит итог.
    listener!(ref, blocked('limit'));
    await vi.waitFor(() => expect(w.store.get(row.id)!.state).toBe('done'));
    expect(w.store.get(row.id)).toMatchObject({ state: 'done', reason: null, branch: 'agent/b-012-1', filesChanged: 1 });
    expect(await w.git('ls-tree', '-r', '--name-only', 'refs/heads/agent/b-012-1')).toBe('README.md\nfix.txt');
    expect(w.card().state).toBe('review');
    // Итог пишется раньше, чем удаляется копия, а захват идёт из события, которого тест не ждёт.
    await vi.waitFor(async () => expect(await exists(path.join(w.copies, row.id))).toBe(false));
  });

  it('need, который тик видит в активности (событие пропущено), тоже останавливает запись', async () => {
    const w = await world();
    const run = dispatcherOf(w);
    const { row, ref } = await startOwn(w, run);
    run.activity.set(ref.sessionId, blocked('approval'));
    await run.dispatcher.tick();
    expect(w.store.get(row.id)).toMatchObject({ state: 'failed', reason: 'asked-approval' });
  });

  it(`предел времени ${OWN_COPY_MAX_MINUTES} минут по часам тика — failed: time-limit, карточка в Backlog, копия удалена`, async () => {
    const w = await world();
    const run = dispatcherOf(w);
    const { row } = await startOwn(w, run);
    w.advance((OWN_COPY_MAX_MINUTES - 1) * 60_000);
    await run.dispatcher.tick();
    expect(w.store.get(row.id)!.state).toBe('running');
    w.advance(60_000);
    await run.dispatcher.tick();
    expect(w.store.get(row.id)).toMatchObject({ state: 'failed', reason: 'time-limit' });
    expect(w.card().state).toBe('backlog');
    expect(await exists(path.join(w.copies, row.id))).toBe(false);
  });

  it('сон сессии — failed: interrupted', async () => {
    const w = await world();
    const run = dispatcherOf(w);
    const { row, ref } = await startOwn(w, run);
    transitionSession(w.work, ref.sessionId, 'sleeping');
    await run.dispatcher.tick();
    expect(w.store.get(row.id)).toMatchObject({ state: 'failed', reason: 'interrupted' });
  });

  it('отмена человеком во время работы: запись cancelled, копия удаляется только после выхода процесса', async () => {
    const w = await world();
    const run = dispatcherOf(w);
    const { row, clone, ref } = await startOwn(w, run);
    run.hooks.exit = deferred();
    // Человек вернул карточку в Backlog руками.
    delete w.card().taken;
    w.card().state = 'backlog';
    run.dispatcher.cardChanged(w.projectPath, 'b-012');
    await vi.waitFor(() => expect(run.events).toContain(`stop ${ref.sessionId}`));
    expect(w.store.get(row.id)!.state).toBe('cancelled');
    // Процесс ещё не вышел — копия цела.
    expect(await exists(clone)).toBe(true);
    run.hooks.exit.resolve();
    await vi.waitFor(() => expect(run.events).toContain(`remove ${row.id}`));
    expect(run.events.indexOf(`exit ${ref.sessionId}`)).toBeLessThan(run.events.indexOf(`remove ${row.id}`));
    await vi.waitFor(async () => expect(await exists(path.join(w.copies, row.id))).toBe(false));
  });

  it('сбой хоста посреди capturing: после перезапуска шаг повторяется с той же датой — тот же коммит и одна ветка', async () => {
    const w = await world();
    let first: string | null = null;
    const crashed = dispatcherOf(w, {
      ownCopy: {
        // Хост «упал» сразу после публикации: запись осталась `capturing`.
        publish: async (input) => {
          first = input.commit;
          await publishBranch(input);
          throw new Error('host crashed');
        },
      },
    });
    const { row, clone, ref } = await startOwn(w, crashed);
    await fs.writeFile(path.join(clone, 'fix.txt'), 'fixed\n');
    reportDone(w, ref);
    await crashed.dispatcher.tick();
    expect(w.store.get(row.id)).toMatchObject({ state: 'capturing', retries: 1 });
    expect(first).not.toBeNull();
    // Дата коммита — начало шага `capturing` из записи, а не часы машины: от неё зависит, совпадёт ли повтор.
    const captureAt = w.store.get(row.id)!.captureAt!;
    expect(Date.parse(await w.git('show', '-s', '--format=%cI', first!))).toBe(Date.parse(captureAt));
    crashed.dispatcher.stop();

    // Новый хост, минуты спустя: другая «текущая» дата, копия живой записи пережила восстановление.
    w.advance(7 * 60_000);
    const restarted = dispatcherOf(w, { store: createDispatchStore(w.db, w.now) });
    await restarted.dispatcher.recover();
    expect(await exists(clone)).toBe(true);
    const captured: string[] = [];
    const again = dispatcherOf(w, {
      store: createDispatchStore(w.db, w.now),
      ownCopy: { capture: async (input) => { const result = await captureCopy(input); captured.push(result.commit!); return result; } },
    });
    await again.dispatcher.tick();
    expect(captured).toEqual([first]);
    expect(w.store.get(row.id)).toMatchObject({ state: 'done', reason: null, branch: 'agent/b-012-1', filesChanged: 1 });
    expect(await w.git('rev-parse', 'refs/heads/agent/b-012-1')).toBe(first);
    expect((await w.git('branch', '--list', 'agent/*')).split('\n')).toHaveLength(1);
    expect(await exists(path.join(w.copies, row.id))).toBe(false);
  });

  it('итог записывается до удаления копии: сбой удаления оставляет done с веткой, копию убирает следующий тик', async () => {
    const w = await world();
    const statesAtRemove: string[] = [];
    let fail = false;
    const run = dispatcherOf(w, {
      ownCopy: {
        remove: async (input) => {
          const stored = w.store.listByState(['capturing', 'done'])[0];
          if (stored !== undefined) statesAtRemove.push(stored.state);
          if (fail) { fail = false; throw new Error('host crashed'); }
          await removeCopy(input);
        },
      },
    });
    const { row, clone, ref } = await startOwn(w, run);
    statesAtRemove.length = 0;
    fail = true;
    await fs.writeFile(path.join(clone, 'fix.txt'), 'fixed\n');
    reportDone(w, ref);
    await run.dispatcher.tick();
    // Удаление копии видит уже записанный итог.
    expect(statesAtRemove).toEqual(['done']);
    expect(w.store.get(row.id)).toMatchObject({ state: 'done', reason: null, branch: 'agent/b-012-1', filesChanged: 1 });
    expect(await exists(clone)).toBe(true);
    await run.dispatcher.tick();
    expect(w.store.get(row.id)).toMatchObject({ state: 'done', branch: 'agent/b-012-1' });
    expect(await exists(path.join(w.copies, row.id))).toBe(false);
  });

  it('запись ушла из capturing другим путём во время захвата (done не записан) — копия всё равно удалена', async () => {
    const w = await world();
    const run = dispatcherOf(w, {
      ownCopy: {
        publish: async (input) => {
          const published = await publishBranch(input);
          // Отмена человеком посреди захвата: условная запись `done` проиграет.
          w.store.update(input.recordId, { state: 'cancelled', reason: null }, { state: 'capturing' });
          return published;
        },
      },
    });
    const { row, clone, ref } = await startOwn(w, run);
    await fs.writeFile(path.join(clone, 'fix.txt'), 'fixed\n');
    reportDone(w, ref);
    await run.dispatcher.tick();
    expect(w.store.get(row.id)).toMatchObject({ state: 'cancelled', branch: null });
    expect(await exists(path.join(w.copies, row.id))).toBe(false);
  });

  it('branch-exists: ветка уже есть — она не сдвинута, коммит сохранён под refs/parley/…, запись done с этим именем', async () => {
    const w = await world();
    const run = dispatcherOf(w);
    const base = await w.git('rev-parse', 'HEAD');
    await w.git('branch', 'agent/b-012-1', base);
    const { row, clone, ref } = await startOwn(w, run);
    await fs.writeFile(path.join(clone, 'fix.txt'), 'fixed\n');
    reportDone(w, ref);
    await run.dispatcher.tick();
    const ref1 = `refs/parley/agent-copies/${row.id}-1`;
    expect(w.store.get(row.id)).toMatchObject({ state: 'done', reason: 'branch-exists', branch: ref1, filesChanged: 1 });
    expect(await w.git('rev-parse', 'refs/heads/agent/b-012-1')).toBe(base);
    const kept = await w.git('rev-parse', ref1);
    expect(await w.git('rev-parse', `${kept}^`)).toBe(base);
    expect(await w.git('ls-tree', '-r', '--name-only', kept)).toContain('fix.txt');
  });

  it(`захват падает ${BOARD_RETRIES_MAX} раз подряд — failed: capture-failed с первой строкой ошибки git, карточка в Backlog, копия удалена`, async () => {
    const w = await world();
    const run = dispatcherOf(w, { ownCopy: { capture: async () => { throw new Error('fatal: unable to write new index file\nmore'); } } });
    const { row, ref } = await startOwn(w, run);
    reportDone(w, ref);
    for (let tick = 1; tick < BOARD_RETRIES_MAX; tick += 1) {
      await run.dispatcher.tick();
      expect(w.store.get(row.id)).toMatchObject({ state: 'capturing', retries: tick });
    }
    await run.dispatcher.tick();
    expect(w.store.get(row.id)).toMatchObject({ state: 'failed', reason: 'capture-failed', detail: 'fatal: unable to write new index file' });
    expect(w.card().state).toBe('backlog');
    expect(await exists(path.join(w.copies, row.id))).toBe(false);
  });

  it('вложенный репозиторий агента в копии — в ветку не входит, число пропущенных в detail итога', async () => {
    const w = await world();
    const run = dispatcherOf(w);
    const { row, clone, ref } = await startOwn(w, run);
    const nested = path.join(clone, 'vendor', 'lib');
    await fs.mkdir(nested, { recursive: true });
    const env = { PATH: process.env.PATH, HOME: clone, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
    const git = (...args: string[]) => exec('git', ['-C', nested, '-c', 'user.name=T', '-c', 'user.email=t@example.invalid', ...args], { env });
    await git('init', '-q');
    await fs.writeFile(path.join(nested, 'lib.txt'), 'lib\n');
    await git('add', 'lib.txt');
    await git('commit', '-q', '-m', 'lib');
    await fs.writeFile(path.join(clone, 'fix.txt'), 'fixed\n');
    reportDone(w, ref);
    await run.dispatcher.tick();
    expect(w.store.get(row.id)).toMatchObject({
      state: 'done', reason: null, detail: 'Skipped 1 nested git repository', branch: 'agent/b-012-1', filesChanged: 1,
    });
    expect(await w.git('ls-tree', '-r', '--name-only', 'refs/heads/agent/b-012-1')).toBe('README.md\nfix.txt');
    expect(await exists(path.join(w.copies, row.id))).toBe(false);
  });

  it('восстановление: копия живой записи остаётся, копия завершённой и неизвестной записи удаляется', async () => {
    const w = await world();
    const run = dispatcherOf(w);
    const { row, clone } = await startOwn(w, run);
    const stale = path.join(w.copies, 'bd99', '1', 'clone');
    await fs.mkdir(stale, { recursive: true });
    const restarted = dispatcherOf(w);
    await restarted.dispatcher.recover();
    expect(await exists(clone)).toBe(true);
    expect(await exists(path.join(w.copies, 'bd99'))).toBe(false);

    // Запись закончилась, а копию убрать не дали (сбой) — восстановление дочищает её после остановки сессии.
    w.store.update(row.id, { state: 'failed', reason: 'time-limit' });
    const later = dispatcherOf(w);
    await later.dispatcher.recover();
    expect(later.sessions.close).toHaveBeenCalled();
    expect(await exists(path.join(w.copies, row.id))).toBe(false);
  });

  it('сессию удалили из работы: остановить нечего, копия удаляется (иначе уборка повторялась бы вечно)', async () => {
    const w = await world();
    const run = dispatcherOf(w);
    const { row, ref } = await startOwn(w, run);
    w.work.sessions = w.work.sessions.filter((session) => session.id !== ref.sessionId);
    run.sessions.close.mockRejectedValueOnce(new Error(`session ${ref.sessionId} is not in the map of workspace ${WORK}`));
    await run.dispatcher.tick();
    expect(w.store.get(row.id)).toMatchObject({ state: 'failed', reason: 'session-closed' });
    expect(await exists(path.join(w.copies, row.id))).toBe(false);
  });

  it('отмена во время копирования (starting): сессия не создаётся, копия удаляется', async () => {
    const w = await world();
    const during = { cancel: (): void => undefined };
    const run = dispatcherOf(w, {
      ownCopy: {
        make: async (input) => {
          const copy = await makeCopy(input);
          during.cancel();
          return copy;
        },
      },
    });
    const inserted = await run.dispatcher.delegate({
      cardProjectPath: w.projectPath, workProjectPath: w.projectPath, cardId: 'b-012', workId: WORK,
      target: { kind: 'role', role: ROLE }, provider: 'claude', model: null, worktree: false, trigger: 'run', start: 'now',
    });
    during.cancel = () => { run.dispatcher.cancel(inserted.id); };
    await run.dispatcher.tick();
    expect(w.store.get(inserted.id)!.state).toBe('cancelled');
    expect(run.sessions.create).not.toHaveBeenCalled();
    expect(await exists(path.join(w.copies, inserted.id))).toBe(false);
  });
});

describe('диспетчер: причина отказа для карточки (задача 12.10)', () => {
  it('своя фраза хранится ключом, чужая строка — как есть, фраза без перевода ключа не получает', async () => {
    const cases = [
      [new HostError('bad_request', hostText('agentOwnSandboxReaper')), 'agentOwnSandboxReaper'],
      [new OwnCopyError('no-commit', hostText('ownCopyNoCommit', { project: '/p' })), 'ownCopyNoCommit'],
      [new OwnCopyError('bad-input', 'Invalid base'), null],
      [new HostError('bad_request', 'Some Parley phrase'), null],
    ] as const;
    for (const [error, key] of cases) {
      const w = await world();
      const run = dispatcherOf(w, { ownCopy: { make: async () => { throw error; } } });
      const row = await run.dispatcher.delegate({
        cardProjectPath: w.projectPath, workProjectPath: w.projectPath, cardId: 'b-012', workId: WORK,
        target: { kind: 'role', role: ROLE }, provider: 'claude', model: null, worktree: true, trigger: 'run', start: 'now',
      });
      await run.dispatcher.tick();
      const after = w.store.get(row.id)!;
      expect(after.detail).toBe(error.message);
      expect(after.detailText?.key ?? null).toBe(key);
    }
  });

  it('сбой захвата: своя фраза — ключом и значениями, перевод собирается из записи', async () => {
    const w = await world();
    const run = dispatcherOf(w, { ownCopy: { capture: async () => { throw new OwnCopyError('copy-replaced', hostText('ownCopyGone', { name: 'clone' })); } } });
    const { row, ref } = await startOwn(w, run);
    reportDone(w, ref);
    await run.dispatcher.tick();
    const failed = w.store.get(row.id)!;
    expect(failed).toMatchObject({ state: 'failed', reason: 'capture-failed', detailText: { key: 'ownCopyGone', values: { name: 'clone' } } });
    expect(storedHostText(failed.detailText)!.in('ru')).toBe('пропала папка копии clone');
  });
});

describe('диспетчер: папка state и секреты общей песочницы (задача 12.4)', () => {
  const stateOf = (clone: string) => path.join(path.dirname(clone), 'state');
  /** Запись own, чей запуск шёл под общей песочницей: `state/home` с файлом CLI создаёт `prepareOwnSandboxRun`, не копия. */
  async function startShared(w: World, run: Run) {
    const started = await startOwn(w, run);
    expect(await exists(stateOf(started.clone))).toBe(false);
    await fs.mkdir(path.join(stateOf(started.clone), 'home'), { recursive: true, mode: 0o700 });
    await fs.writeFile(path.join(stateOf(started.clone), 'home', '.cli-state'), 'x\n');
    return started;
  }

  it('state запуска удаляется после done', async () => {
    const w = await world();
    const run = dispatcherOf(w);
    const { row, clone, ref } = await startShared(w, run);
    reportDone(w, ref);
    await run.dispatcher.tick();
    expect(w.store.get(row.id)!.state).toBe('done');
    expect(await exists(stateOf(clone))).toBe(false);
  });

  it('state удаляется после failed (предел времени) и после cancelled', async () => {
    const w = await world();
    const run = dispatcherOf(w);
    const failed = await startShared(w, run);
    w.advance(OWN_COPY_MAX_MINUTES * 60_000);
    await run.dispatcher.tick();
    expect(w.store.get(failed.row.id)!.state).toBe('failed');
    expect(await exists(stateOf(failed.clone))).toBe(false);

    const w2 = await world();
    const run2 = dispatcherOf(w2);
    const cancelled = await startShared(w2, run2);
    delete w2.card().taken;
    w2.card().state = 'backlog';
    run2.dispatcher.cardChanged(w2.projectPath, 'b-012');
    await vi.waitFor(() => expect(w2.store.get(cancelled.row.id)!.state).toBe('cancelled'));
    await vi.waitFor(async () => expect(await exists(stateOf(cancelled.clone))).toBe(false));
  });

  it('после перезапуска хоста state завершённой записи удаляется (sweepCopies), живой — остаётся', async () => {
    const w = await world();
    const run = dispatcherOf(w);
    const { row, clone } = await startShared(w, run);
    await (dispatcherOf(w)).dispatcher.recover();
    expect(await exists(stateOf(clone))).toBe(true);
    w.store.update(row.id, { state: 'failed', reason: 'time-limit' });
    await (dispatcherOf(w)).dispatcher.recover();
    expect(await exists(stateOf(clone))).toBe(false);
  });

  it('после перезапуска хоста процессы прошлого добиваются до захвата и до удаления; пережили — копия не захватывается', async () => {
    const w = await world();
    const first = dispatcherOf(w, { ownCopy: { capture: async () => { throw new Error('busy'); } } });
    const { row, clone, ref } = await startOwn(w, first);
    reportDone(w, ref);
    await first.dispatcher.tick();
    expect(w.store.get(row.id)).toMatchObject({ state: 'capturing' });
    first.dispatcher.stop();

    const record = path.dirname(path.dirname(clone));
    const reaped: string[] = [];
    const second = dispatcherOf(w, { ownCopy: { reap: async dir => { reaped.push(dir); return '1 sandbox process(es) left'; }, capture: async () => { throw new Error('must not capture'); } } });
    await second.dispatcher.recover();
    expect(reaped).toEqual([record]);
    await second.dispatcher.tick();
    expect(w.store.get(row.id)).toMatchObject({ state: 'failed', reason: 'capture-failed', detail: expect.stringContaining('outlived the stop') });

    // Запуски, начатые этим же хостом, восстановление не трогает.
    const w2 = await world();
    const own = dispatcherOf(w2, { ownCopy: { reap: async dir => { reaped.push(dir); return null; } } });
    await startOwn(w2, own);
    await own.dispatcher.recover();
    expect(reaped).toEqual([record]);
  });

  it('отметка о выживших — у попытки: «Начать снова» доходит до ветки', async () => {
    const w = await world();
    const first = dispatcherOf(w, { ownCopy: { capture: async () => { throw new Error('busy'); } } });
    const { row, ref } = await startOwn(w, first);
    reportDone(w, ref);
    await first.dispatcher.tick();
    first.dispatcher.stop();

    const second = dispatcherOf(w, { ownCopy: { reap: async () => 'the reaper timed out' } });
    await second.dispatcher.recover();
    await second.dispatcher.tick();
    expect(w.store.get(row.id)).toMatchObject({ state: 'failed', reason: 'capture-failed', detail: expect.stringContaining('outlived the stop') });

    await second.dispatcher.retry(row.id);
    w.advance(60 * 60_000);
    await second.dispatcher.tick();
    const again = w.store.get(row.id)!;
    expect(again).toMatchObject({ state: 'running', attempts: 2 });
    await fs.writeFile(path.join(again.copyPath!, 'fix.txt'), 'fixed\n');
    reportDone(w, { ...ref, sessionId: again.runRef!.split('/')[1]! });
    await second.dispatcher.tick();
    expect(w.store.get(row.id)).toMatchObject({ state: 'done', branch: 'agent/b-012-2' });
  });

  it('попытку с выжившими восстановление вернуло в очередь — новый старт берёт другую папку и доходит до ветки', async () => {
    const w = await world();
    const first = dispatcherOf(w);
    const { row, ref } = await startOwn(w, first);
    first.dispatcher.stop();
    w.work.sessions = [];
    w.store.update(row.id, { state: 'starting' });

    const second = dispatcherOf(w, { ownCopy: { reap: async () => 'the reaper timed out' } });
    await second.dispatcher.recover();
    expect(w.store.get(row.id)).toMatchObject({ state: 'waiting', attempts: 0 });
    await second.dispatcher.tick();
    w.advance(60 * 60_000);
    await second.dispatcher.tick();
    const again = w.store.get(row.id)!;
    expect(again).toMatchObject({ state: 'running', attempts: 2 });
    expect(again.copyPath).not.toBe(row.copyPath);
    await fs.writeFile(path.join(again.copyPath!, 'fix.txt'), 'fixed\n');
    reportDone(w, { ...ref, sessionId: again.runRef!.split('/')[1]! });
    await second.dispatcher.tick();
    expect(w.store.get(row.id)).toMatchObject({ state: 'done', branch: 'agent/b-012-2' });
  });

  it('незапущенная сессия прошлого хоста: сначала добиты остатки, потом подъём; поднятое не тронуто и доходит до ветки', async () => {
    const w = await world();
    const first = dispatcherOf(w);
    // Прошлый хост упал между `create` и `launch`: сессия в карте ждёт, копия на диске.
    first.sessions.launch.mockImplementationOnce(() => new Promise<never>(() => {}));
    const inserted = await first.dispatcher.delegate({
      cardProjectPath: w.projectPath, workProjectPath: w.projectPath, cardId: 'b-012', workId: WORK,
      target: { kind: 'role', role: ROLE }, provider: 'claude', model: null, worktree: true, trigger: 'run', start: 'now',
    });
    void first.dispatcher.tick();
    await vi.waitFor(() => expect(first.sessions.launch).toHaveBeenCalled());
    first.dispatcher.stop();
    expect(w.store.get(inserted.id)!.state).toBe('starting');

    const order: string[] = [];
    const second = dispatcherOf(w, { ownCopy: { reap: async () => { order.push(`reap, live: ${second.events.some(event => event.startsWith('launch'))}`); return null; } } });
    await second.dispatcher.recover();
    expect(order).toEqual(['reap, live: false']);
    expect(second.events).toEqual([expect.stringMatching(/^launch /)]);
    const row = w.store.get(inserted.id)!;
    expect(row.state).toBe('running');
    expect(await exists(row.copyPath!)).toBe(true);
    // Поднятая запись — уже этого хоста.
    await second.dispatcher.recover();
    expect(order).toHaveLength(1);

    await fs.writeFile(path.join(row.copyPath!, 'fix.txt'), 'fixed\n');
    reportDone(w, { projectPath: w.projectPath, workId: WORK, sessionId: row.runRef!.split('/')[1]! });
    await second.dispatcher.tick();
    expect(w.store.get(row.id)).toMatchObject({ state: 'done', branch: 'agent/b-012-1' });
  });

  it('запись, которую восстановление вернуло в очередь: остатки добиты, папка копии удалена', async () => {
    const w = await world();
    const first = dispatcherOf(w);
    const { row } = await startOwn(w, first);
    first.dispatcher.stop();
    w.work.sessions = [];
    w.store.update(row.id, { state: 'starting' });
    const reaped: string[] = [];
    const second = dispatcherOf(w, { ownCopy: { reap: async dir => { reaped.push(dir); return null; } } });
    await second.dispatcher.recover();
    expect(w.store.get(row.id)!.state).toBe('waiting');
    expect(reaped).toEqual([path.join(w.copies, row.id)]);
    expect(await exists(path.join(w.copies, row.id))).toBe(false);
  });

  it('ветка с секретом из state не публикуется: failed сразу, причина на карточке, копия удалена', async () => {
    const w = await world();
    const run = dispatcherOf(w);
    const { row, clone, ref } = await startShared(w, run);
    const secret = 'sk-test-0123456789abcdefghijklmnop';
    // Так хост кладёт секреты запуска: файл в папке попытки, рядом с копией и state (`prepareOwnSandboxRun`).
    await fs.writeFile(path.join(path.dirname(clone), OWN_SECRETS_FILE), `${secret}\n`, { mode: 0o600 });
    await fs.writeFile(path.join(stateOf(clone), 'home', 'auth.json'), JSON.stringify({ token: secret }));
    await fs.mkdir(path.join(clone, 'src'));
    await fs.writeFile(path.join(clone, 'src', 'leak.ts'), `export const token = '${secret}';\n`);
    await fs.writeFile(path.join(clone, 'fix.txt'), 'fixed\n');
    reportDone(w, ref);
    await run.dispatcher.tick();
    const failed = w.store.get(row.id)!;
    expect(failed).toMatchObject({ state: 'failed', reason: 'capture-failed' });
    expect(failed.detail).toBe('The branch was not published: the changes contain a secret of this run (src/leak.ts).');
    expect(failed.detail).not.toContain(secret);
    expect(await w.git('branch', '--list', 'agent/*')).toBe('');
    expect(await w.git('for-each-ref', 'refs/parley/')).toBe('');
    expect(run.notices.at(-1)).toContain('contain a secret of this run');
    expect(run.notices.join('\n')).not.toContain(secret);
    expect(w.card().state).toBe('backlog');
    expect(await exists(path.join(w.copies, row.id))).toBe(false);
  });

  it('корень копии подменён ссылкой наружу — failed сразу, причина на карточке, ветки нет, папка вне цела', async () => {
    const w = await world();
    const run = dispatcherOf(w);
    const { row, clone, ref } = await startShared(w, run);
    const outside = path.join(path.dirname(w.copies), 'humanhome');
    await fs.mkdir(path.join(outside, '.ssh'), { recursive: true });
    await fs.writeFile(path.join(outside, '.ssh', 'id_fixture'), 'PRIVATE FIXTURE KEY\n');
    await fs.rename(clone, path.join(stateOf(clone), 'real-clone'));
    await fs.symlink(outside, clone);
    reportDone(w, ref);
    await run.dispatcher.tick();
    expect(w.store.get(row.id)).toMatchObject({
      state: 'failed', reason: 'capture-failed', detail: 'The copy was not captured: its folder clone was replaced by a link or a file.',
    });
    expect(run.notices.at(-1)).toContain('replaced by a link');
    expect(await w.git('branch', '--list', 'agent/*')).toBe('');
    expect(w.card().state).toBe('backlog');
    expect(await exists(path.join(w.copies, row.id))).toBe(false);
    expect(await fs.readFile(path.join(outside, '.ssh', 'id_fixture'), 'utf8')).toBe('PRIVATE FIXTURE KEY\n');
  });

  it('процессы песочницы пережили остановку (12.6b): failed сразу, причина на карточке, захвата и ветки нет, копия удалена', async () => {
    const w = await world();
    const captured: string[] = [];
    const run = dispatcherOf(w, { ownCopy: { capture: async (input) => { captured.push(input.clonePath); return captureCopy(input); } } });
    const { row, clone, ref } = await startShared(w, run);
    await fs.writeFile(path.join(clone, 'fix.txt'), 'fixed\n');
    // Итог добивания известен после выхода процесса: остановка в `close` его и записывает.
    run.sessions.close.mockImplementationOnce(async (stopped: SessionRef) => {
      run.events.push(`stop ${stopped.sessionId}`);
      run.reapFailures.set(stopped.sessionId, '1 sandbox process(es) left after all passes');
    });
    reportDone(w, ref);
    await run.dispatcher.tick();
    const failed = w.store.get(row.id)!;
    expect(failed).toMatchObject({ state: 'failed', reason: 'capture-failed', branch: null });
    expect(failed.detail).toBe('processes of the sandbox outlived the stop; the copy was not captured');
    expect(captured).toEqual([]);
    expect(await w.git('branch', '--list', 'agent/*')).toBe('');
    expect(await w.git('for-each-ref', 'refs/parley/')).toBe('');
    expect(run.notices.at(-1)).toContain('outlived the stop');
    expect(w.card().state).toBe('backlog');
    expect(await exists(path.join(w.copies, row.id))).toBe(false);
  });

  it('без секрета в изменениях ветка публикуется как обычно', async () => {
    const w = await world();
    const run = dispatcherOf(w);
    const { row, clone, ref } = await startShared(w, run);
    await fs.writeFile(path.join(path.dirname(clone), OWN_SECRETS_FILE), 'sk-test-0123456789abcdefghijklmnop\n', { mode: 0o600 });
    await fs.writeFile(path.join(clone, 'fix.txt'), 'fixed\n');
    reportDone(w, ref);
    await run.dispatcher.tick();
    expect(w.store.get(row.id)).toMatchObject({ state: 'done', branch: 'agent/b-012-1', filesChanged: 1 });
  });
});
