/**
 * Расход токенов по агентам за дни проекта (этап 8, задача 8.4б). Строка — одна сессия с одним агентом за сутки: отрезки
 * разных задач сначала объединяются, потом спрашивают лог, поэтому две задачи одной сессии токенов не удваивают.
 * Отрезки берём из журнала задач, цифры — только из срезов лога; чего лог не сказал, остаётся неизвестным, а не нулём.
 */
import type { DatabaseSync } from 'node:sqlite';
import { sessionConversations } from './conversation-history.js';
import type { UsageResolver } from './room-usage.js';
import { sql } from './sql-statements.js';
import { readTransaction, viewMap } from './store.js';
import { dayInZone, dayStart } from './task-metrics.js';
import { TaskStoreError } from './task-store.js';
import { computerZone } from './db.js';
import type { WorkSession } from './types.js';
import { EPOCH_TOLERANCE_MS, type UsageCompleteness, type UsageSummary, type UsageWindow } from './usage-ledger.js';

const EPOCH = '1970-01-01T00:00:00.000Z';
const DAY_MS = 86_400_000;
/** Сколько дней показывает Overview. */
const USAGE_DAYS = 7;
/** Ответ модели, начатый до полуночи, лог дописывает и после неё: за это время до границы ищем уже учтённые id. */
const ANSWER_MS = 3_600_000;
/** Лог дописывают с опозданием: посчитанный раньше этого срока после полуночи день ещё не закрыт. */
const SETTLE_MS = 5 * 60_000;

interface Span {
  session: string;
  taskId: string;
  attemptId: string | null;
  /** Кого записал старт процесса; нет — карточку взяла уже идущая сессия. */
  agentKey: string | null;
  process: { pid: number; startedAt: string | null } | null;
  from: number;
  /** `null` — конца в журнале ещё нет. */
  to: number | null;
  /** Начало или конец неизвестны. */
  partial: boolean;
}

const agentKeyOf = (agent: { provider: string; role: string | null }): string => (agent.role === null ? `vendor:${agent.provider}` : `agent:${agent.role}`);

interface SegmentEvent {
  session?: string; workPath?: string; taken?: string; gap?: string;
  agent?: { provider: string; role: string | null }; process?: { pid: number; startedAt: string | null };
}

/** Когда какая сессия работала над задачами проекта. Карточка ушла из работы или к другому — отрезок кончился. */
function readSpans(db: DatabaseSync, projectId: string): { spans: Span[]; paths: Map<string, string> } {
  const spans: Span[] = [];
  const paths = new Map<string, string>();
  const tasks = new Map<string, { open: Map<string, Span>; holder: { session: string; at: number; seen: boolean } | null }>();
  const rows = sql(db, `SELECT at, kind, to_column, task_id, attempt_id, data_json FROM task_events WHERE project_id = ? AND task_id IS NOT NULL
    AND (session IS NOT NULL OR kind = 'removed' OR to_column IN ('backlog', 'done')) ORDER BY seq`).all(projectId);
  for (const row of rows) {
    const taskId = String(row['task_id']);
    const at = Date.parse(String(row['at']));
    const data = JSON.parse(String(row['data_json'] ?? '{}')) as SegmentEvent;
    const task = tasks.get(taskId) ?? { open: new Map<string, Span>(), holder: null };
    tasks.set(taskId, task);
    const { open } = task;
    const taken = (to: number | null): Span => ({ session: task.holder!.session, taskId, attemptId: null, agentKey: null, process: null, from: task.holder!.at, to, partial: false });
    /** Сессия ведёт карточку, а старта процесса журнал не видел: она взяла её на ходу. */
    const unseen = (): boolean => task.holder !== null && !task.holder.seen;
    const close = (attemptId: string, partial = false): void => {
      const span = open.get(attemptId);
      if (span) spans.push({ ...span, to: at, partial });
      open.delete(attemptId);
    };
    if (data.session !== undefined && data.workPath !== undefined) paths.set(data.session, data.workPath);

    if (row['kind'] === 'attempt-started') {
      // Взяла на ходу, а выход прежнего процесса не записан: с назначения до этого старта работала она же.
      if (unseen() && task.holder!.session === data.session) spans.push(taken(at));
      open.set(String(row['attempt_id']), {
        session: data.session!, taskId, attemptId: String(row['attempt_id']), agentKey: data.agent ? agentKeyOf(data.agent) : null, process: data.process ?? null, from: at, to: null, partial: false,
      });
      if (task.holder && task.holder.session === data.session) task.holder.seen = true;
    } else if (row['kind'] === 'attempt-ended') {
      close(String(row['attempt_id']), data.gap === 'end-unknown');
      if (data.gap === 'start-unknown') {
        const mine = unseen() && task.holder!.session === data.session;
        spans.push(mine ? taken(at) : { session: data.session!, taskId, attemptId: null, agentKey: null, process: null, from: at, to: at, partial: true });
        if (mine) task.holder!.seen = true;
      }
    } else if (row['kind'] === 'removed' || row['to_column'] === 'backlog' || row['to_column'] === 'done') {
      if (unseen()) spans.push(taken(at));
      for (const attemptId of [...open.keys()]) close(attemptId);
      task.holder = null;
    } else if (data.taken !== undefined && data.taken !== task.holder?.session) {
      if (unseen()) spans.push(taken(at));
      for (const [attemptId, span] of [...open]) if (span.session === task.holder?.session) close(attemptId);
      // Кто из комнаты работает, журнал не знает: её сессии видны по своим отрезкам.
      task.holder = data.taken.includes('/s-') ? { session: data.taken, at, seen: false } : null;
    }
  }
  for (const [taskId, { open, holder }] of tasks) {
    spans.push(...open.values());
    if (holder && !holder.seen) spans.push({ session: holder.session, taskId, attemptId: null, agentKey: null, process: null, from: holder.at, to: null, partial: false });
  }
  return { spans, paths };
}

function readSession(workPath: string, session: string): WorkSession | null {
  const [workId, sessionId] = session.split('/') as [string, string];
  try {
    return viewMap(workPath, workId, (map) => {
      const found = map.sessions.find((row) => row.id === sessionId);
      return found === undefined ? null : structuredClone(found) as WorkSession;
    });
  } catch {
    return null;
  }
}

/** Чья это была работа, когда журнал агента не записал: агент сессии в тот момент с учётом замен. */
function agentKeyAt(session: WorkSession | null, at: number): string {
  if (session === null) return 'unknown';
  const later = (session.previousAgents ?? []).filter((agent) => Date.parse(agent.endedAt) > at);
  const changed = later.find((agent) => agent.role !== undefined);
  return agentKeyOf({ provider: later[0]?.provider ?? session.provider, role: (changed === undefined ? session.role : changed.role)?.name ?? null });
}

/** Конец отрезка, который журнал не закрыл: сейчас, а у неживого процесса — последняя запись лога. */
function closed(span: Span, session: WorkSession | null, resolver: UsageResolver, now: number): Span[] {
  if (span.to !== null) return [span];
  const { process } = span;
  if (session?.lifecycle === 'active' && (process === null || (process.pid === session.pid && process.startedAt === session.startedAtProcess))) return [{ ...span, to: now }];
  // Разговор могли сменить перед самым концом: в новом логе ещё пусто.
  const last = Math.max(0, ...(session === null ? [] : sessionConversations(session)).flatMap(({ log }) => Date.parse(resolver.bounds(log)?.endedAt ?? '') || []));
  if (last > span.from) return [{ ...span, to: last + 1, partial: true }];
  // Спящей сессии дали карточку, и она к ней ещё не приступала.
  return span.attemptId === null ? [] : [{ ...span, to: span.from, partial: true }];
}

interface Interval { from: number; to: number }
/** По порядку и без перекрытий. */
function union(intervals: readonly Interval[]): Interval[] {
  const merged: Interval[] = [];
  for (const { from, to } of [...intervals].sort((a, b) => a.from - b.from)) {
    const last = merged.at(-1);
    if (last && from <= last.to) last.to = Math.max(last.to, to);
    else merged.push({ from, to });
  }
  return merged;
}
const cut = (intervals: readonly Interval[], from: number, to: number): Interval[] =>
  intervals.map((one) => ({ from: Math.max(one.from, from), to: Math.min(one.to, to) })).filter((one) => one.from < one.to);

/** Вендор не пишет часть полей кэша: весь вход не меньше суммы известного. */
const atLeast = (usage: UsageSummary): UsageSummary =>
  ({ ...usage, totalInput: usage.input! + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0), completeness: 'partial' });

/**
 * Расход сессии внутри `work`: каждый разговор — по своему логу, копии прежних ответов второй раз не входят. `others` —
 * время той же сессии у других агентов: ответ, дописанный по обе стороны смены, принадлежит тому, у кого начался.
 */
async function measure(session: WorkSession, resolver: UsageResolver, work: readonly Interval[], others: readonly Interval[], day: number): Promise<{ known: UsageSummary[]; missing: boolean }> {
  const known: UsageSummary[] = [];
  let missing = 0;
  const earlier: { log: WorkSession; key: string; to: number }[] = [];
  for (const { log, from, to } of sessionConversations(session)) {
    const key = `${log.provider}\0${log.providerSessionId}`;
    const pieces = cut(work, from === null ? 0 : Date.parse(from), to === null ? Number.POSITIVE_INFINITY : Date.parse(to));
    if (pieces.length > 0) {
      const ids = async (one: WorkSession, window: UsageWindow): Promise<Iterable<string>> => (await resolver.ids?.(one, [window])) ?? [];
      const counted = new Set(await ids(log, { from: new Date(day - ANSWER_MS).toISOString(), to: new Date(day).toISOString() }));
      for (const before of earlier) if (before.key !== key) for (const id of await ids(before.log, { from: EPOCH, to: new Date(before.to).toISOString() })) counted.add(id);
      if (others.length > 0) {
        const own = new Set<string>();
        const shared = [...work.map((one) => ({ ...one, mine: true })), ...others.map((one) => ({ ...one, mine: false }))].sort((a, b) => a.from - b.from);
        for (const one of shared) {
          for (const id of await ids(log, { from: new Date(one.from).toISOString(), to: new Date(one.to).toISOString() })) if (!own.has(id)) (one.mine ? own : counted).add(id);
        }
      }
      // Обе границы окна включены, а отрезок правую не берёт.
      const windows = pieces.map((one) => ({ from: new Date(one.from).toISOString(), to: new Date(one.to - 1).toISOString() }));
      const usage = await resolver.slice(log, windows, counted);
      if (usage !== null && usage.output !== null && usage.input !== null) known.push(usage.totalInput === null ? atLeast(usage) : usage);
      else missing += pieces.reduce((sum, one) => sum + one.to - one.from, 0);
    }
    if (to !== null && log.providerSessionId !== null) earlier.push({ log, key, to: Date.parse(to) });
  }
  // Замена агента и выход процесса записаны не в один миг: такой зазор без лога — не пропуск.
  return { known, missing: missing >= EPOCH_TOLERANCE_MS || known.length === 0 };
}

interface UsageRow {
  work_path: string; session: string; agent_key: string; day: string; task_id: string | null; attempt_id: string | null; from_at: string; to_at: string;
  input: number | null; output: number | null; coverage: string | null; completeness: UsageCompleteness; stale: number; observed_at: string | null;
}
const only = (values: readonly (string | null)[]): string | null => (new Set(values).size === 1 ? values[0]! : null);

async function measureDay(spans: readonly (Span & { agentKey: string })[], session: WorkSession | null, workPath: string, day: { name: string } & Interval, resolver: UsageResolver): Promise<UsageRow[]> {
  const rows: UsageRow[] = [];
  const today = spans.filter((span) => span.from < day.to && (span.to! > day.from || (span.to === span.from && span.from >= day.from)));
  const workOf = (some: typeof today): Interval[] => cut(union(some.map((span) => ({ from: span.from, to: span.to! }))), day.from, day.to);
  for (const agentKey of new Set(today.map((span) => span.agentKey))) {
    const mine = today.filter((span) => span.agentKey === agentKey);
    const work = workOf(mine);
    const { known, missing } = session === null || work.length === 0 ? { known: [], missing: true } : await measure(session, resolver, work, workOf(today.filter((span) => span.agentKey !== agentKey)), day.from);
    const total = (field: 'totalInput' | 'output'): number | null => (known.length === 0 ? null : known.reduce((sum, usage) => sum + usage[field]!, 0));
    rows.push({
      work_path: workPath, session: mine[0]!.session, agent_key: agentKey, day: day.name,
      task_id: only(mine.map((span) => span.taskId)), attempt_id: only(mine.map((span) => span.attemptId)),
      from_at: new Date(work[0]?.from ?? mine[0]!.from).toISOString(), to_at: new Date(work.at(-1)?.to ?? mine[0]!.from).toISOString(),
      input: total('totalInput'), output: total('output'),
      coverage: known.length === 0 ? null : known.some((usage) => usage.coverage === 'conversation-and-descendants') ? 'conversation-and-descendants' : 'conversation',
      completeness: known.length === 0 ? 'unknown' : missing || mine.some((span) => span.partial) || known.some((usage) => usage.completeness !== 'complete') ? 'partial' : 'complete',
      stale: known.some((usage) => usage.stale) ? 1 : 0,
      observed_at: known.flatMap((usage) => usage.observedAt ?? []).sort().at(-1) ?? null,
    });
  }
  return rows;
}

/** Две записи об одном времени у разных агентов: правее та, что началась позже, а до и после неё считается прежняя. */
function apart(spans: (Span & { agentKey: string })[]): (Span & { agentKey: string })[] {
  const sorted = [...spans].sort((a, b) => a.from - b.from);
  return sorted.flatMap((span, index) => {
    if (span.to === span.from) return [span];
    let left: Interval[] = [{ from: span.from, to: span.to! }];
    for (const later of sorted.slice(index + 1)) {
      if (later.agentKey !== span.agentKey) left = left.flatMap((one) => [...cut([one], one.from, later.from), ...cut([one], later.to!, one.to)]);
    }
    return left.map((one) => ({ ...span, ...one }));
  });
}

const COLUMNS = ['work_path', 'session', 'agent_key', 'day', 'task_id', 'attempt_id', 'from_at', 'to_at', 'input', 'output', 'coverage', 'completeness', 'stale', 'observed_at'] as const;

/** Лог пропал или укоротился: сосчитанное раньше остаётся с пометкой, а не превращается в ноль. */
const lost = (old: Record<string, unknown> | undefined, row: UsageRow): boolean =>
  old !== undefined && old['input'] !== null && row.completeness !== 'complete' && Number(old['input']) > (row.input ?? -1);

export interface TaskUsage {
  /** Агент Parley либо вендор, если роли у сессии не было; оба `null` — сессии уже нет, и кто работал, неизвестно. */
  agent: string | null;
  vendor: string | null;
  /** Весь вход вместе с кэшем. `null` — измерить нечем. */
  input: number | null;
  output: number | null;
  completeness: UsageCompleteness;
  /** Лога больше нет: цифры прежние. */
  stale: boolean;
}

/** Сохранённый расход за дни `from`…`to` включительно. */
export function readTaskUsage(db: DatabaseSync, projectId: string, from: string, to: string): TaskUsage[] {
  return sql(db, `SELECT agent_key, SUM(input) AS input, SUM(output) AS output, MAX(stale) AS stale, MIN(completeness = 'complete') AS complete
    FROM task_usage WHERE project_id = ? AND day BETWEEN ? AND ? GROUP BY agent_key ORDER BY input DESC, agent_key`).all(projectId, from, to).map((row) => {
    const key = String(row['agent_key']);
    const input = row['input'] as number | null;
    return {
      agent: key.startsWith('agent:') ? key.slice(6) : null, vendor: key.startsWith('vendor:') ? key.slice(7) : null,
      input, output: row['output'] as number | null, completeness: input === null ? 'unknown' : row['complete'] === 1 ? 'complete' : 'partial', stale: row['stale'] === 1,
    };
  });
}

/** Досчитывает последние семь дней по логам и отдаёт их. Закрытый день с полным логом второй раз не читается. */
export async function measureTaskUsage(db: DatabaseSync, projectId: string, resolver: UsageResolver, now = Date.now()): Promise<TaskUsage[]> {
  const project = sql(db, 'SELECT path, time_zone FROM task_projects WHERE id = ?').get(projectId);
  if (!project) throw new TaskStoreError('task-not-found');
  const zone = (project['time_zone'] as string | null) ?? computerZone();
  const today = dayInZone(now, zone);
  const name = (offset: number): string => new Date(Date.parse(today) + offset * DAY_MS).toISOString().slice(0, 10);
  const days = Array.from({ length: USAGE_DAYS }, (_, index) => name(index + 1 - USAGE_DAYS))
    .map((day, index) => ({ name: day, from: dayStart(day, zone), to: dayStart(name(index + 2 - USAGE_DAYS), zone) }));
  const { spans, paths } = readTransaction(db, () => readSpans(db, projectId));
  const at = new Date(now).toISOString();

  for (const id of new Set(spans.filter((span) => span.to === null || span.to >= days[0]!.from).map((span) => span.session))) {
    const works = paths.has(id) ? [] : sql(db, 'SELECT project_path FROM works WHERE id = ?').all(id.split('/')[0]!);
    const workPath = paths.get(id) ?? String(works.length === 1 ? works[0]!['project_path'] : project['path']);
    const session = readSession(workPath, id);
    const mine = apart(spans.filter((span) => span.session === id).flatMap((span) => closed(span, session, resolver, now))
      .map((span) => ({ ...span, agentKey: span.agentKey ?? agentKeyAt(session, span.from) })));
    for (const day of days) {
      const stored = sql(db, 'SELECT * FROM task_usage WHERE project_id = ? AND work_path = ? AND session = ? AND day = ?').all(projectId, workPath, id, day.name);
      if (stored.length > 0 && stored.every((row) => row['completeness'] === 'complete' && row['stale'] === 0 && Date.parse(String(row['updated_at'])) >= day.to + SETTLE_MS)) continue;
      // Сессию удалили: читать нечего, а сосчитанное раньше остаётся.
      if (session === null && stored.length > 0) {
        sql(db, `UPDATE task_usage SET completeness = CASE WHEN input IS NULL THEN 'unknown' ELSE 'partial' END, stale = 1 WHERE project_id = ? AND work_path = ? AND session = ? AND day = ?`)
          .run(projectId, workPath, id, day.name);
        continue;
      }
      const rows = await measureDay(mine, session, workPath, day, resolver);
      if (rows.length === 0) continue;
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const row of rows) {
          const old = sql(db, 'SELECT * FROM task_usage WHERE project_id = ? AND work_path = ? AND session = ? AND agent_key = ? AND day = ?').get(projectId, workPath, id, row.agent_key, day.name);
          // Параллельный расчёт мог записать более свежее.
          if (old !== undefined && String(old['updated_at']) > at) continue;
          if (lost(old, row)) {
            sql(db, `UPDATE task_usage SET completeness = 'partial', stale = 1 WHERE project_id = ? AND work_path = ? AND session = ? AND agent_key = ? AND day = ?`)
              .run(projectId, workPath, id, row.agent_key, day.name);
            continue;
          }
          sql(db, `INSERT OR REPLACE INTO task_usage (project_id, ${COLUMNS.join(', ')}, updated_at) VALUES (?, ${COLUMNS.map(() => '?').join(', ')}, ?)`)
            .run(projectId, ...COLUMNS.map((column) => row[column]), at);
        }
        // Чья была работа, карта сессий уточнила позже: день прочитан целиком, и строка прежнего агента считала бы то же второй раз.
        if (rows.every((row) => row.completeness === 'complete')) {
          sql(db, `DELETE FROM task_usage WHERE project_id = ? AND work_path = ? AND session = ? AND day = ? AND updated_at < ?
            AND agent_key NOT IN (SELECT value FROM json_each(?))`).run(projectId, workPath, id, day.name, at, JSON.stringify(rows.map((row) => row.agent_key)));
        }
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    }
  }
  return readTaskUsage(db, projectId, days[0]!.name, today);
}
