/** Расход по агентам (8.4б): настоящая база, журнал и карта сессий; лог — набор наблюдений через тот же учёт, что у хоста. */
import { mkdirSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeWorkDb, workDb } from './db.js';
import { addSession } from './map.js';
import { resetProjectContextCache } from './project-context.js';
import type { UsageResolver } from './room-usage.js';
import { createWork, updateMap } from './store.js';
import { appendTaskEvent, bindTaskNumber, ensureTaskProject, taskProjectPath, type TaskEventInput } from './task-events.js';
import { dayInZone, dayStart } from './task-metrics.js';
import { measureTaskUsage, readTaskUsage, type TaskUsage } from './task-usage.js';
import type { AgentBinding, WorkSession } from './types.js';
import { createUsageLedger, type UsageObservation } from './usage-ledger.js';

const ZONE = 'Europe/Berlin';
/** Час декабря по Берлину. */
const at = (day: number, hour: number, minute = 0, second = 0): string => new Date(Date.UTC(2026, 11, day, hour - 1, minute, second)).toISOString();
const NOW = Date.parse(at(8, 12));

let root = '';
let folder = '';
let projectId = '';
let workId = '';
let command = 0;
let logs: Record<string, UsageObservation[]>;
let slices = 0;

const answer = (id: string, when: string, input: number, extra: { child?: boolean } = {}): UsageObservation =>
  ({ kind: 'delta', id: `msg:${id}`, at: when, counters: { input, output: 1, cacheRead: 0, cacheWrite: 0, totalInput: input }, ...extra });
const resolver: UsageResolver = {
  whole: () => null,
  bounds: ({ providerSessionId }) => {
    const times = (logs[providerSessionId ?? ''] ?? []).map((one) => one.at!).sort();
    return times.length === 0 ? null : { startedAt: times[0]!, endedAt: times.at(-1)! };
  },
  async slice({ providerSessionId }, windows, excludeIds) {
    slices += 1;
    const log = logs[providerSessionId ?? ''];
    if (log === undefined) return null;
    const ledger = createUsageLedger({ windows, ...(excludeIds === undefined ? {} : { excludeIds }) });
    for (const one of log) ledger.observe(one);
    return ledger.summary();
  },
  async ids({ providerSessionId }, windows) {
    const log = logs[providerSessionId ?? ''];
    return log === undefined ? null
      : new Set(log.flatMap((one) => (one.kind === 'delta' && windows.some(({ from, to }) => one.at! >= from && (to === null || one.at! < to)) ? [one.id] : [])));
  },
};

const event = (when: string, kind: TaskEventInput['kind'], number: string, extra: Partial<TaskEventInput> = {}): void => {
  const db = workDb();
  db.exec('BEGIN IMMEDIATE');
  appendTaskEvent(db, { projectId, commandId: `c-${++command}`, commandIndex: 0, actor: 'system', kind, at: when, taskId: bindTaskNumber(db, projectId, number), ...extra });
  db.exec('COMMIT');
};
const ref = (session = 's-01'): string => `${workId}/${session}`;
const take = (when: string, number: string, session = 's-01'): void => event(when, 'assigned', number, { toColumn: 'in-progress', data: { taken: ref(session) } });
const leave = (when: string, number: string): void => event(when, 'closed', number, { toColumn: 'done' });
const start = (when: string, number: string, attemptId: string, role: string | null = 'dev', extra: { provider?: string; session?: string } = {}): void =>
  event(when, 'attempt-started', number, { attemptId, data: { session: ref(extra.session), workPath: folder, agent: { provider: extra.provider ?? 'claude', model: null, role }, process: { pid: 7, startedAt: 'p' } } });
const end = (when: string, number: string, attemptId: string, gap?: string): void =>
  event(when, 'attempt-ended', number, { attemptId, data: { session: ref(), workPath: folder, ...(gap ? { gap } : {}) } });
const session = (patch: Partial<WorkSession>): Promise<unknown> => updateMap(folder, workId, (map) => { Object.assign(map.sessions[0]!, patch); });
const measure = (now = NOW): Promise<TaskUsage[]> => measureTaskUsage(workDb(), projectId, resolver, now);
const rows = () => workDb().prepare('SELECT day, agent_key, input, completeness, stale, task_id FROM task_usage ORDER BY day, agent_key').all().map((row) => ({ ...row }));
const task = (number: string): string => bindTaskNumber(workDb(), projectId, number);
const dev = (input: number | null, extra: Partial<TaskUsage> = {}): object => ({ agent: 'dev', vendor: null, input, completeness: 'complete', stale: false, ...extra });

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'parley-task-usage-')));
  vi.stubEnv('PARLEY_HOME', path.join(root, 'home'));
  resetProjectContextCache();
  folder = path.join(root, 'one');
  mkdirSync(folder);
  expect(await taskProjectPath(folder)).toBe(folder);
  projectId = ensureTaskProject(workDb(), folder);
  workDb().prepare('UPDATE task_projects SET time_zone = ?').run(ZONE);
  workId = (await createWork(folder, { title: 'Work' })).work.id;
  await updateMap(folder, workId, (map) => {
    Object.assign(addSession(map, { provider: 'claude', label: 'One', task: '' }), { providerSessionId: 'log-1', lifecycle: 'active', pid: 7, startedAtProcess: 'p', role: { source: 'parley', name: 'dev' } });
  });
  logs = { 'log-1': [] };
  slices = 0;
});

afterEach(async () => {
  closeWorkDb();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

describe('начало дня', () => {
  it('сутки перевода часов длятся 23 и 25 часов; полуночи может не быть', () => {
    const hours = (day: string, next: string, zone: string): number => (dayStart(next, zone) - dayStart(day, zone)) / 3_600_000;
    expect(hours('2026-03-29', '2026-03-30', ZONE)).toBe(23);
    expect(hours('2026-10-25', '2026-10-26', ZONE)).toBe(25);
    // Бейрут переводит часы в полночь: сутки начинаются в 01:00.
    const start = dayStart('2026-03-29', 'Asia/Beirut');
    expect([dayInZone(start - 1, 'Asia/Beirut'), dayInZone(start, 'Asia/Beirut')]).toEqual(['2026-03-28', '2026-03-29']);
  });
});

describe('измерение', () => {
  it('полночь делит расход; ответ, дописанный после неё, считается один раз; за границами отрезка — ничего', async () => {
    take(at(6, 20), 'b-001');
    start(at(6, 20), 'b-001', 'a-1');
    end(at(7, 2), 'b-001', 'a-1');
    logs['log-1'] = [answer('before', at(6, 19), 1000), answer('one', at(6, 21), 10), answer('late', at(6, 23, 59, 59), 100), answer('late', at(7, 0, 0, 1), 100),
      answer('exact', at(7, 0), 3), answer('two', at(7, 1), 5), answer('edge', at(7, 2), 1000)];
    expect(await measure()).toMatchObject([dev(118)]);
    expect(rows()).toEqual([
      { day: '2026-12-06', agent_key: 'agent:dev', input: 110, completeness: 'complete', stale: 0, task_id: task('b-001') },
      { day: '2026-12-07', agent_key: 'agent:dev', input: 8, completeness: 'complete', stale: 0, task_id: task('b-001') },
    ]);
  });

  it('две задачи одной сессии токенов не удваивают', async () => {
    for (const [index, number] of ['b-001', 'b-002'].entries()) {
      take(at(7, 9 + index), number);
      start(at(7, 9 + index), number, `a-${index}`);
      end(at(7, 12 + index), number, `a-${index}`);
    }
    logs['log-1'] = [answer('one', at(7, 9, 30), 1), answer('both', at(7, 11), 10), answer('two', at(7, 12, 30), 100)];
    expect(await measure()).toMatchObject([dev(111)]);
    expect(rows()).toMatchObject([{ task_id: null }]);
  });

  it('помощники уже внутри итога родителя', async () => {
    start(at(7, 9), 'b-001', 'a-1');
    end(at(7, 12), 'b-001', 'a-1');
    logs['log-1'] = [answer('one', at(7, 10), 10), answer('helper', at(7, 11), 5, { child: true })];
    expect(await measure()).toMatchObject([dev(15)]);
    expect(workDb().prepare('SELECT coverage FROM task_usage').all()).toMatchObject([{ coverage: 'conversation-and-descendants' }]);
  });

  it('карточку взяла уже идущая сессия: считаем с назначения; сон не считается, уход карточки кончает отрезок', async () => {
    take(at(7, 10), 'b-001');
    logs['log-1'] = [answer('before', at(7, 9), 1000), answer('one', at(7, 11), 1)];
    expect(await measure(Date.parse(at(7, 12)))).toMatchObject([dev(1)]);
    // Уснула и проснулась новым процессом.
    end(at(7, 13), 'b-001', 'a-0', 'start-unknown');
    start(at(7, 15), 'b-001', 'a-1');
    leave(at(7, 17), 'b-001');
    logs['log-1'].push(answer('asleep', at(7, 14), 1000), answer('two', at(7, 16), 10), answer('after', at(7, 18), 1000));
    expect(await measure()).toMatchObject([dev(11)]);
  });

  it('карточку передали другому: дальше прежняя сессия на неё не тратит', async () => {
    take(at(7, 10), 'b-001');
    start(at(7, 10), 'b-001', 'a-1');
    take(at(7, 12), 'b-001', 's-02');
    logs['log-1'] = [answer('one', at(7, 11), 1), answer('later', at(7, 13), 1000)];
    expect((await measure()).find(({ agent }) => agent === 'dev')).toMatchObject(dev(1));
  });

  it('взяла на ходу, а процесс пропал без записи: время до нового старта остаётся за ней', async () => {
    take(at(7, 10), 'b-001');
    start(at(7, 13), 'b-001', 'a-1');
    logs['log-1'] = [answer('before', at(7, 9), 1000), answer('one', at(7, 11), 1), answer('two', at(7, 14), 10)];
    expect(await measure()).toMatchObject([dev(11)]);
  });

  it('другой агент внутри долгого отрезка: время после него — снова прежнего; ответ на стыке — один раз, у начавшего', async () => {
    await session({ role: null });
    start(at(7, 9), 'b-001', 'a-1');
    take(at(7, 10), 'b-002');
    leave(at(7, 10, 30), 'b-002');
    end(at(7, 12), 'b-001', 'a-1');
    logs['log-1'] = [answer('one', at(7, 9, 30), 1), answer('in', at(7, 9, 59, 59), 5), answer('in', at(7, 10, 0, 1), 5), answer('two', at(7, 10, 15), 10),
      answer('out', at(7, 10, 29, 59), 50), answer('out', at(7, 10, 30, 1), 50), answer('three', at(7, 11), 100)];
    expect(await measure()).toMatchObject([dev(106), { agent: null, vendor: 'claude', input: 60, completeness: 'complete' }]);
  });

  it('роль сессии уточнили после расчёта: расход переходит к ней, а не удваивается', async () => {
    await session({ role: null });
    take(at(7, 10), 'b-001');
    logs['log-1'] = [answer('one', at(7, 11), 1)];
    expect(await measure(Date.parse(at(7, 12)))).toMatchObject([{ vendor: 'claude', input: 1 }]);
    await session({ role: { source: 'parley', name: 'dev' } });
    expect(await measure(Date.parse(at(7, 13)))).toMatchObject([dev(1)]);
  });

  it('смена агента: каждому свой лог, копии прежних ответов и зазор между процессами не считаются', async () => {
    const before: AgentBinding = { provider: 'claude', model: null, effort: null, providerSessionId: 'log-0', startedAt: null, endedAt: at(7, 12, 0, 1), reason: 'manual', requestedBy: 'human',
      carried: 'transcript', role: { source: 'parley', name: 'lead' } };
    await session({ previousAgents: [before], provider: 'custom-x', role: null });
    take(at(7, 9), 'b-001');
    // Прежний агент взял карточку на ходу: кто это был, знает только привязка сессии.
    end(at(7, 12, 0, 2), 'b-001', 'a-0', 'start-unknown');
    start(at(7, 12, 1), 'b-001', 'a-1', null, { provider: 'custom-x' });
    logs['log-0'] = [answer('one', at(7, 10), 1)];
    logs['log-1'] = [answer('one', at(7, 12, 2), 1), answer('two', at(7, 13), 10)];
    expect(await measure()).toMatchObject([{ agent: null, vendor: 'custom-x', input: 10, completeness: 'complete' }, { agent: 'lead', vendor: null, input: 1, completeness: 'complete' }]);
  });

  it('новый разговор того же агента посреди дня складывается с прежним', async () => {
    await session({ previousConversations: [{ provider: 'claude', providerSessionId: 'log-0', model: null, endedAt: at(7, 12), boundary: 'rotation' }] });
    start(at(7, 9), 'b-001', 'a-1');
    logs['log-0'] = [answer('one', at(7, 10), 1), answer('foreign', at(7, 13), 1000)];
    logs['log-1'] = [answer('two', at(7, 13), 10)];
    expect(await measure()).toMatchObject([dev(11)]);
  });
});

describe('неизвестное — не ноль', () => {
  it('нет лога; нет начала отрезка; нет конца отрезка', async () => {
    start(at(6, 9), 'b-001', 'a-1');
    end(at(6, 12), 'b-001', 'a-1');
    delete logs['log-1'];
    expect(await measure()).toMatchObject([dev(null, { completeness: 'unknown' })]);

    end(at(7, 12), 'b-002', 'a-2', 'start-unknown');
    logs['log-1'] = [answer('one', at(6, 10), 1), answer('two', at(7, 11), 1000)];
    expect(await measure()).toMatchObject([dev(1, { completeness: 'partial' })]);
    expect(rows()).toMatchObject([{ input: 1, completeness: 'complete' }, { input: null, completeness: 'unknown' }]);
  });

  it('вендор не пишет поля кэша: вход — известное, с пометкой о неполноте', async () => {
    start(at(7, 9), 'b-001', 'a-1');
    end(at(7, 12), 'b-001', 'a-1');
    logs['log-1'] = [{ kind: 'delta', id: 'msg:one', at: at(7, 10), counters: { input: 5, output: 1, cacheRead: 2, cacheWrite: null, totalInput: null } }];
    expect(await measure()).toMatchObject([dev(7, { completeness: 'partial' })]);
  });

  it('процесс пропал, и конца в журнале нет: считаем до последней записи лога, следующие дни не заводим', async () => {
    await session({ lifecycle: 'sleeping', pid: null });
    start(at(5, 9), 'b-001', 'a-1');
    logs['log-1'] = [answer('one', at(5, 10), 1), answer('two', at(5, 11), 10)];
    expect(await measure()).toMatchObject([dev(11, { completeness: 'partial' })]);
    expect(rows()).toHaveLength(1);
  });

  it('процесс пропал сразу после смены разговора: расход прежнего разговора не теряется', async () => {
    await session({ lifecycle: 'sleeping', pid: null, previousConversations: [{ provider: 'claude', providerSessionId: 'log-0', model: null, endedAt: at(7, 12), boundary: 'rotation' }] });
    start(at(7, 9), 'b-001', 'a-1');
    logs['log-0'] = [answer('one', at(7, 10), 1)];
    expect(await measure()).toMatchObject([dev(1, { completeness: 'partial' })]);
  });

  it('спящей сессии дали карточку: расхода нет и строки нет', async () => {
    await session({ lifecycle: 'sleeping', pid: null });
    take(at(7, 10), 'b-001');
    logs['log-1'] = [answer('one', at(6, 10), 1)];
    expect(await measure()).toEqual([]);
  });
});

describe('повторный расчёт', () => {
  beforeEach(() => {
    start(at(6, 9), 'b-001', 'a-1');
    logs['log-1'] = [answer('one', at(6, 10), 1), answer('two', at(8, 10), 10)];
  });

  it('тот же лог даёт те же строки, а закрытый полный день второй раз не читается', async () => {
    expect(await measure()).toMatchObject([dev(11)]);
    const [first, before] = [slices, rows()];
    expect(await measure()).toMatchObject([dev(11)]);
    expect(slices - first).toBe(1);
    expect(rows()).toEqual(before);
    // Посчитанное посреди дня закрытым не считается.
    logs['log-1']!.push(answer('three', at(8, 20), 100));
    expect(await measure(Date.parse(at(9, 1)))).toMatchObject([dev(111)]);
  });

  it('строка дня пришла в лог сразу после полуночи: день ещё не закрыт', async () => {
    await measure(Date.parse(at(7, 0, 0, 1)));
    logs['log-1']!.push(answer('late', at(6, 23, 59, 58), 100));
    expect(await measure()).toMatchObject([dev(111)]);
  });

  it('лог пропал или сессию удалили: сосчитанное остаётся с пометкой', async () => {
    await measure();
    delete logs['log-1'];
    expect(await measure(NOW + 1000)).toMatchObject([dev(11, { completeness: 'partial', stale: true })]);
    await updateMap(folder, workId, (map) => { map.sessions = []; });
    expect(await measure(NOW + 2000)).toMatchObject([dev(11, { completeness: 'partial', stale: true })]);
    expect(readTaskUsage(workDb(), projectId, '2026-12-07', '2026-12-08')).toMatchObject([dev(10, { completeness: 'partial', stale: true })]);
  });

  it('расчёт, начатый раньше, более свежий не затирает', async () => {
    logs['log-1']!.push(answer('three', at(8, 12, 30), 100));
    await measure(Date.parse(at(8, 13)));
    expect(await measure(NOW)).toMatchObject([dev(111)]);
  });
});
