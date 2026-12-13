import { stat } from 'node:fs/promises';
import path from 'node:path';
import { codexLogId, defaultCodexRoot, discoverCodexSessions } from '../codex/discover.js';
import { indexCodexSession } from '../codex/index-session.js';
import { defaultQwenRoot, discoverQwenSessions, qwenLogId } from '../qwen/discover.js';
import { indexQwenSession } from '../qwen/index-session.js';
import { claudeRootFor, discoverSession, discoverSessions, findClaudeSessionFile } from '../discover.js';
import { isClaudeCode, type ProviderEntry } from '../providers.js';
import { indexSessionFile, type SessionIndex } from '../session-index.js';
import { setResult, transitionSession } from './map.js';
import { freezeUsage, type UsageSummary } from './usage-ledger.js';
import type { TransitionOptions } from './map.js';
import { readMap, updateMap } from './store.js';
import type { SessionMetrics, SessionResult, WorkMap, WorkProvider, WorkSession } from './types.js';

/** Корни истории провайдеров. Переопределяются тестами; в бою — значения по умолчанию. */
export interface MetricsRoots {
  claudeRoot?: string;
  codexRoot?: string;
  qwenRoot?: string;
}

/** Метрики живой сессии: в карту не пишутся, пересчитываются при чтении (спецификация, раздел 6). */
export interface LiveSessionMetrics {
  metrics: SessionMetrics;
  /**
   * Время последней записи лога. От него считается страховочная `activity` и
   * время с последнего события в деталях (дизайн TUI v2, раздел 4.3).
   */
  lastRecordAt: string | null;
  /**
   * Время последней записи пользователя: ею страховка снимает `blocked`, когда
   * разрешение выдано, а хук про это не приходит (дизайн TUI v2, раздел 4.3).
   */
  lastUserRecordAt: string | null;
  /** Токены с происхождением; `null` — индекс собран без них. */
  usage: UsageSummary | null;
}

/** Один файл лога провайдера: id, под которым его знает карта, и путь. */
interface ProviderLog {
  id: string;
  file: string;
}

/**
 * Логи провайдера и способ их разобрать. Провайдера без адаптера здесь нет:
 * реестр открыт (`providers.json`), но читать чужой формат мы не умеем, и
 * метрики для него честно отсутствуют.
 */
function adapterFor(provider: WorkProvider, roots: MetricsRoots) {
  if (isClaudeCode(provider)) {
    const root = roots.claudeRoot ?? claudeRootFor(provider);
    return {
      list: async (): Promise<ProviderLog[]> =>
        (await discoverSessions(root)).map((session) => ({ id: session.id, file: session.file })),
      // Известный путь берётся, если имя файла — id сессии; иначе одиночный поиск `<проект>/<id>.jsonl`
      // (readdir корня и lstat по проектам), без обхода подагентов каждого файла истории.
      find: async (id: string, known?: string | null): Promise<string | null> => {
        if (known != null && path.basename(known) === `${id}.jsonl` && (await isFile(known))) return known;
        return findClaudeSessionFile(id, [root]);
      },
      // Для Claude id сессии в карте — uuid jsonl-файла (спецификация, раздел 3). Подагентов читаем, только
      // когда нужны их токены: привязке по времени они ни к чему.
      index: async (file: string, withDescendants = false): Promise<SessionIndex> =>
        indexSessionFile(
          file,
          root,
          withDescendants ? { subagents: (await discoverSession(file, root)).subagents } : {},
        ),
    };
  }
  if (provider === 'codex') {
    const root = roots.codexRoot ?? defaultCodexRoot();
    return {
      list: async (): Promise<ProviderLog[]> =>
        (await discoverCodexSessions(root)).map((session) => ({
          id: session.id,
          file: session.file,
        })),
      // Известный путь — по имени rollout-файла; иначе прежний обход каталогов дней (только readdir).
      find: async (id: string, known?: string | null): Promise<string | null> => {
        if (known != null && codexLogId(path.basename(known)) === id && (await isFile(known))) return known;
        return (await discoverCodexSessions(root)).find((candidate) => candidate.id === id)?.file ?? null;
      },
      // Потомков Codex (порождённые треды) по родителю в одиночном разборе не найти: их складывает хост.
      index: (file: string): Promise<SessionIndex> => indexCodexSession(file),
    };
  }
  if (provider === 'qwen') {
    const root = roots.qwenRoot ?? defaultQwenRoot();
    return {
      list: async (): Promise<ProviderLog[]> =>
        (await discoverQwenSessions(root)).map((session) => ({ id: session.id, file: session.file })),
      // A known path is taken by its name; otherwise a walk of `<root>/<project>/chats` (readdir only).
      find: async (id: string, known?: string | null): Promise<string | null> => {
        if (known != null && qwenLogId(path.basename(known)) === id.toLowerCase() && (await isFile(known))) return known;
        return (await discoverQwenSessions(root)).find((candidate) => candidate.id === id.toLowerCase())?.file ?? null;
      },
      index: (file: string): Promise<SessionIndex> => indexQwenSession(file),
    };
  }
  return null;
}

async function isFile(file: string): Promise<boolean> {
  try {
    return (await stat(file)).isFile();
  } catch {
    return false;
  }
}

/** Индекс сессии в метрики карты: длительность, четыре счётчика, вызовы по именам. */
function metricsOf(index: SessionIndex): SessionMetrics {
  return {
    durationMs: index.durationMs ?? 0,
    // `null` — в логе нет ни одной записи с usage; нулями это не подменяется.
    tokens: index.tokens,
    toolCalls: index.tools,
  };
}

/**
 * Метрики сессии по её id у провайдера. `null` — логов такого провайдера мы не
 * читаем или файла с таким id нет (его могли почистить).
 */
export async function readSessionMetrics(
  provider: WorkProvider,
  providerSessionId: string,
  roots: MetricsRoots = {},
  knownFile: string | null = null,
): Promise<LiveSessionMetrics | null> {
  const adapter = adapterFor(provider, roots);
  if (adapter === null) return null;

  const file = await adapter.find(providerSessionId, knownFile);
  if (file === null) return null;

  return liveMetricsOf(await adapter.index(file, true));
}

function liveMetricsOf(index: SessionIndex): LiveSessionMetrics {
  return {
    metrics: metricsOf(index),
    lastRecordAt: index.endedAt,
    lastUserRecordAt: index.lastUserRecordAt,
    usage: index.usage ?? null,
  };
}

/** Чем запущен процесс: по этой паре ищется его сессия у провайдера без внешнего id. */
export interface LinkQuery {
  cwd: string;
  /** Момент запуска процесса: сессия, начавшаяся раньше него, — чужая. */
  startedAt: string;
}

/** Допуск на расхождение часов записи лога и момента запуска процесса. */
export const LINK_TOLERANCE_MS = 5000;

export interface LinkOptions extends MetricsRoots {
  toleranceMs?: number;
  /**
   * Id логов, уже привязанных к другим сессиям карты: своим их не берём. Две сессии в одном каталоге,
   * запущенные с разницей в несколько секунд, иначе получали бы один и тот же — самый ранний — лог: лог
   * первой лежит в допуске времени второй.
   */
  exclude?: ReadonlySet<string>;
}

/**
 * Ищет сессию провайдера, которую только что запустил харнесс, по cwd и времени
 * запуска — так связываются провайдеры, которым id снаружи не задать
 * (спецификация, раздел 5). Провайдер с `linkBy: 'session-id'` сюда не попадает:
 * его id харнесс знает заранее, и гадать по времени — только вредить.
 */
export async function linkProviderSession(
  entry: ProviderEntry,
  query: LinkQuery,
  { toleranceMs = LINK_TOLERANCE_MS, exclude, ...roots }: LinkOptions = {},
): Promise<string | null> {
  if (entry.linkBy !== 'cwd+time') return null;
  const adapter = adapterFor(entry.id, roots);
  if (adapter === null) return null;

  const since = Date.parse(query.startedAt) - toleranceMs;
  if (Number.isNaN(since)) return null;
  const cwd = path.resolve(query.cwd);

  let best: { id: string; at: number } | null = null;
  for (const log of await adapter.list()) {
    if (exclude?.has(log.id) === true) continue;
    // Файл, не тронутый после запуска, разбирать незачем: сессий у провайдера
    // могут быть сотни, а свежих — единицы.
    const info = await stat(log.file).catch(() => null);
    if (info === null || info.mtimeMs < since) continue;

    const index = await adapter.index(log.file);
    // Подагент и внутренний тред Codex стартуют в том же cwd и часто раньше настоящей сессии:
    // без этого фильтра «ближайший к запуску» лог отдавал бы записи карты чужой тред.
    if (index.spawned === true) continue;
    // Занят под id из `session_meta`, а не из имени файла: в карту пишется он.
    if (exclude?.has(index.id) === true) continue;
    if (index.cwd === null || path.resolve(index.cwd) !== cwd) continue;
    if (index.startedAt === null) continue;
    const at = Date.parse(index.startedAt);
    if (Number.isNaN(at) || at < since) continue;
    if (best === null || at < best.at) best = { id: index.id, at };
  }
  return best?.id ?? null;
}

/**
 * Сколько лог молчит. `null` — записей нет, простой считать не от чего.
 *
 * Статуса `idle` в карте больше нет (дизайн TUI v2, раздел 4.3): молчание лога
 * читают страховочная `activity` и строка «молчит Nм» в деталях, а не
 * жизненный цикл.
 */
export function silenceMs(lastRecordAt: string | null, now: number = Date.now()): number | null {
  if (lastRecordAt === null) return null;
  const at = Date.parse(lastRecordAt);
  return Number.isNaN(at) ? null : Math.max(0, now - at);
}

/**
 * Когда метрики фиксируются в карте: итог из `report` или уход процесса в
 * `sleeping`. Итог ставится по своей оси и процесс не трогает (спецификация 7.1).
 */
export type FinalStatus = SessionResult | 'sleeping';

export interface FinishOptions extends MetricsRoots, TransitionOptions {
  /** Лог сессии, который хост уже знает по индексу логов: итоговые метрики читаются без поиска по истории. */
  logFileOf?: (session: WorkSession) => string | null;
  /**
   * Журнал, который пишет агент в песочнице `own`: хост читает его сам, по проверенному дескриптору, а по пути его открывать
   * нельзя. `undefined` — сессия обычная, `null` внутри обещания — прочесть не удалось.
   */
  logIndexOf?: (session: WorkSession) => Promise<SessionIndex | null> | undefined;
  /** Сколько ждать занятую базу (`busy_timeout`) при записи перехода (кусок 1.4 хоста: сверка живости работ). */
  lockTimeoutMs?: number;
}

/**
 * Ставит итог или усыпляет сессию и фиксирует в карте итоговые метрики из
 * логов провайдера: архив работы хранит их, даже если логи потом почистят
 * (спецификация, раздел 6). Метрик нет (сессия не привязана к логу, файла уже
 * нет) — в карте остаётся прежнее значение, статус меняется всё равно.
 */
export async function finishSession(
  projectPath: string,
  workId: string,
  sessionId: string,
  to: FinalStatus,
  options: FinishOptions = {},
): Promise<WorkMap> {
  const session = (await readMap(projectPath, workId)).sessions.find(
    (candidate) => candidate.id === sessionId,
  );
  if (session === undefined) throw new Error(`session ${sessionId} is not in the map`);

  const measured = await measureFinal(session, options);

  return updateMap(
    projectPath,
    workId,
    (map) => {
      // Выход процесса и сверка живости могут усыпить одну сессию внахлёст: вторая запись пустая, не ошибка.
      if (to === 'sleeping' && map.sessions.find((candidate) => candidate.id === sessionId)?.lifecycle === 'sleeping') {
        return;
      }
      const target =
        to === 'sleeping'
          ? transitionSession(map, sessionId, to, options)
          : setResult(map, sessionId, to, options.at);
      storeFinal(target, session, measured, to);
    },
    options.lockTimeoutMs === undefined ? {} : { lockTimeoutMs: options.lockTimeoutMs },
  );
}

/**
 * Усыпляет мёртвые сессии одной работы одной записью карты (сверка живости, `reconcileMap`): после закрытия
 * приложения мертвы все разом, а запись на каждую — это ещё и индекс работ под общим замком. Логи читаются до
 * замка, как у `finishSession`. Сессию, которую за это время уже усыпили (вторая сверка внахлёст), закрыли или
 * подняли новым процессом, запись не трогает. Возвращает id усыплённых.
 */
export async function sleepSessions(
  projectPath: string,
  workId: string,
  sessionIds: readonly string[],
  options: FinishOptions = {},
): Promise<string[]> {
  const map = await readMap(projectPath, workId);
  const read: Array<{ session: WorkSession; measured: LiveSessionMetrics | null }> = [];
  for (const session of map.sessions) {
    if (sessionIds.includes(session.id)) read.push({ session, measured: await measureFinal(session, options) });
  }

  const slept: string[] = [];
  await updateMap(
    projectPath,
    workId,
    (current) => {
      for (const { session, measured } of read) {
        const target = current.sessions.find((candidate) => candidate.id === session.id);
        if (target?.lifecycle !== 'active' || target.pid !== session.pid || target.startedAtProcess !== session.startedAtProcess) continue;
        transitionSession(current, session.id, 'sleeping', options);
        storeFinal(target, session, measured, 'sleeping');
        slept.push(session.id);
      }
      // Усыплять оказалось некого — карта та же, и карточка работы не должна всплыть в сайдбаре.
      if (slept.length > 0) current.work.updatedAt = new Date().toISOString();
    },
    { touch: false, ...(options.lockTimeoutMs === undefined ? {} : { lockTimeoutMs: options.lockTimeoutMs }) },
  );
  return slept;
}

/** Итоговые метрики сессии из лога провайдера; `null` — сессия не привязана к логу или лога нет. */
export async function measureFinal(
  session: WorkSession,
  options: MetricsRoots & Pick<FinishOptions, 'logFileOf' | 'logIndexOf'>,
): Promise<LiveSessionMetrics | null> {
  if (session.providerSessionId === null) return null;
  const held = await options.logIndexOf?.(session);
  if (held !== undefined) return held === null ? null : liveMetricsOf(held);
  return readSessionMetrics(session.provider, session.providerSessionId, options, options.logFileOf?.(session) ?? null);
}

/** Пишет итоговые метрики в запись сессии; `seen` — сессия, какой она была при чтении лога. */
function storeFinal(
  target: WorkSession,
  seen: WorkSession,
  measured: LiveSessionMetrics | null,
  to: FinalStatus,
): void {
  const { providerSessionId } = seen;
  // Лог читался до захвата блокировки: если сессию за это время перепривязали
  // к другому логу, чужие числа в карту не попадут.
  if (measured === null || target.providerSessionId !== providerSessionId) return;
  target.metrics = {
    ...measured.metrics,
    // Снимок помнит, к какому разговору и запуску процесса он относится: по возобновлении
    // окно сравнит его с живым индексом, а не примет за цифры нового запуска.
    ...(measured.usage === null || providerSessionId === null
      ? {}
      : {
          usage: freezeUsage(measured.usage, {
            binding: providerSessionId,
            epoch: seen.startedAtProcess,
            // Сон — закрытый период; `report` снимает цифры посреди работы.
            closed: to === 'sleeping',
          }),
        }),
  };
}
