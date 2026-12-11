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
import type { HostText } from '../host-text.js';
import type { CreateSessionInput, CreatedSession, LaunchOutcome } from '../sessions/sessions-service.js';
import { captureCopy, makeCopy, publishBranch, removeCopy } from '../agents-copy/own-copy.js';
import { createDispatchStore, type DispatchStore } from './dispatch-store.js';
import { createBoardDispatcher, type OwnCopyIo } from './dispatcher.js';
import { wireSigns } from './signs.js';

const exec = promisify(execFile);
const T0 = Date.parse('2026-12-11T10:00:00.000Z');
const WORK = 'w-0054';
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

function dispatcherOf(w: World, options: { ownCopy?: Partial<OwnCopyIo>; store?: DispatchStore } = {}) {
  const events: string[] = [];
  const created: CreateSessionInput[] = [];
  const notices: string[] = [];
  const activity = new Map<string, SessionLive>();
  /** Выход процесса заглушки: `close` ждёт его, как `pty.stop` ждёт `exit`. */
  const hooks = { exit: null as Deferred | null, onCreate: (input: CreateSessionInput): void => { void input; } };
  let next = 900;
  const sessions = {
    create: vi.fn(async (input: CreateSessionInput): Promise<CreatedSession> => {
      events.push('create');
      created.push(input);
      hooks.onCreate(input);
      const session = addSession(w.work, { provider: input.provider, label: input.label, task: input.task });
      session.id = `s-${next++}`;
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
    ownCopy: {
      remove: async (input) => {
        events.push(`remove ${path.relative(w.copies, input.path)}`);
        await removeCopy(input);
      },
      ...options.ownCopy,
    },
    now: w.now,
  });
  return { dispatcher, sessions, events, created, notices, activity, hooks };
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
    expect(await exists(path.join(w.copies, row.id))).toBe(false);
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
