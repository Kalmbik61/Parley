// Чистые правила диспетчера доски: числа, тексты, решения. Ввода-вывода нет, время приходит аргументом.
import { boardCardMessage, type BacklogState } from './board-card.js';
import type { NeedKind } from './stuck.js';

export const BOARD_START_DELAY_MS = 120_000;
export const BOARD_STARTS_PER_HOUR = 6; // начатых попыток на работу за скользящий час
export const BOARD_RUNS_ALIVE_MAX = 3;
export const BOARD_WAITING_MAX = 20;
export const BOARD_WAIT_MAX_MS = 24 * 60 * 60_000;
export const BOARD_ATTEMPTS_MAX = 3;
export const BOARD_RETRIES_MAX = 5; // сбои старта и отказы бюджета при подъёме в одной попытке
export const BOARD_RETURN_TRIES_MAX = 5; // попыток вернуть карточку
export const BOARD_START_SPACING_MS = 30_000;
/** Пауза после отказа бюджета у запуска рецепта: запись ждёт до BOARD_WAIT_MAX_MS, но зовёт `start` не чаще. */
export const BOARD_BUDGET_RECHECK_MS = 10 * 60_000;
export const BOARD_LEASE_IDLE_MS = 2 * 60 * 60_000;
export const BOARD_TICK_MS = 60_000;
export const BOARD_WAKE_DELAY_MS = 60_000;
export const BOARD_REPORT_GRACE_MS = 10 * 60_000;
export const BOARD_OVERDUE_MAX_MS = 30 * 60_000;
export const BOARD_BRIEF_MAX = 4096;
export const BOARD_FINISHED_PER_CARD = 20; // завершённых записей на карточку: столько показывает окно и столько оставляет prune
export const BOARD_READ_FAILURES_MAX = 3; // подряд неудачных чтений карты или доски одной работы → needs-you: silent
export const RULE_PROMPT_MAX = 4096;
/** Предел попытки агента `own` по настенным часам (Р10 спеки agents v2, «Предел времени»): считает тик диспетчера. */
export const OWN_COPY_MAX_MINUTES = 60;
/** Строка записи `own`, чей захват не нашёл изменений (Р10, «Порядок итога»). */
export const OWN_NOTHING_CHANGED = 'Nothing changed';

/**
 * `detail` итога `own`: «ничего не изменилось» и число вложенных репозиториев агента, которых нет в ветке (захват их не
 * берёт, Б1 проверки этапа 11). Пустая строка — изменения есть и ничего не пропущено.
 */
export function ownCaptureDetail(changed: boolean, skippedRepositories: number): string {
  const skipped = skippedRepositories === 1 ? 'Skipped 1 nested git repository' : `Skipped ${skippedRepositories} nested git repositories`;
  return [changed ? '' : OWN_NOTHING_CHANGED, skippedRepositories > 0 ? skipped : ''].filter(Boolean).join('. ');
}

const BRIEF_CUT = 3900;
const BRIEF_TAIL = 'The card continues on the board: read it with backlog_list.';
const DETAIL_MAX = 200;

export type DispatchState =
  | 'waiting' | 'starting' | 'running' | 'needs-you' | 'returning' | 'capturing' | 'done' | 'failed' | 'cancelled' | 'expired';
export type DispatchTrigger = 'delegate' | 'run' | 'schedule' | 'rule:in-progress' | 'rule:review';
export type DispatchTarget = { kind: 'role'; role: string } | { kind: 'recipe'; recipeId: string };
export type DispatchReason =
  | 'limit-hour' | 'limit-alive' | 'limit-work' | 'spacing'
  | 'start-failed' | 'provider-unavailable' | 'role-missing' | 'recipe-gone' | 'taken-elsewhere' | 'card-gone' | 'work-unavailable'
  | 'session-closed' | 'room-archived'
  | 'reported-failed' | 'cannot-wake' | 'silent' | 'room-no-lead' | 'plan-cancelled' | 'vendor-error'
  | 'done-without-card' | 'overdue' | 'waited-too-long' | 'attempts-used' | 'retries-used' | 'return-failed'
  | 'previous-run-open'
  // Агент `own` (Р10): вопрос человеку — остановка; предел времени; захват и публикация; сон или пробуждение.
  | 'asked-approval' | 'asked-question' | 'sign-in' | 'limit' | 'time-limit' | 'capture-failed' | 'branch-exists' | 'interrupted';

/** Собственный текст хоста: ключ каталога и значения. Язык выбирается при показе, а не при записи. */
export interface DispatchText {
  key: string;
  values: Record<string, string | number>;
}

export interface DispatchRow {
  id: string; // bd<n>, например bd7
  cardProjectPath: string; // канонический путь проекта карточки
  workProjectPath: string; // путь проекта работы (может быть worktree)
  cardId: string;
  workId: string;
  trigger: DispatchTrigger;
  scheduleId?: string | null; // хранилище возвращает null для записей без расписания
  target: DispatchTarget; // role — 'builtin:executor', 'parley:<имя>'
  provider: string;
  model: string | null;
  worktree: boolean;
  prompt: string; // текст правила колонки; у Delegate пустой
  state: DispatchState;
  reason: DispatchReason | null;
  detail: string; // первая строка отчёта и т. п., до 200 знаков
  detailText?: DispatchText | null; // та же причина ключом каталога хоста; `null` — в `detail` не текст хоста или запись старая
  startAt: string;
  attempts: number; // начатых попыток этого Delegate
  retries: number; // повторов внутри текущей попытки
  // Только у returning. `attempts` — номер попытки после отката: до его конца по прежнему номеру ищется созданное.
  // `stuck` — запуск не останавливается дольше минуты, человеку об этом уже сказано.
  returnTo: { state: 'waiting' | 'cancelled' | 'failed'; reason: DispatchReason | null; attempts?: number; stuck?: DispatchText } | null;
  returnTries: number; // попыток вернуть карточку
  seenResult: string | null;
  seenSummaryHash: string | null; // последнее увиденное в строке сессии
  label: string | null; // метка сессии текущей попытки
  runRef: string | null; // w-0054/s-900 или w-0054/r-31
  lastSeenAt: string | null;
  ackAt: string | null;
  doneAt: string | null;
  createdAt: string;
  updatedAt: string;
  /** Агент `own` (Р10, «Хранение»): рабочая копия текущей попытки и её `base`; `null` — запись без копии. */
  copyPath: string | null;
  copyBase: string | null;
  /** Начало шага `capturing`: дата коммита захвата, чтобы повтор после сбоя дал тот же коммит. */
  captureAt: string | null;
  /** Итог `own`: ветка проекта (или `refs/parley/…` при `branch-exists`) и число изменённых файлов. */
  branch: string | null;
  filesChanged: number | null;
  /**
   * Резерв задачи (`task_runs`), если проект хранит карточки в базе; `null` — проект на файлах. У `rule:review` — чужой:
   * назначение, чью работу проверяют. ID однозначно задаёт поколение назначения.
   */
  taskRunId?: string | null;
}

export type CardText = Parameters<typeof boardCardMessage>[0];

export type RuleColumn = 'in-progress' | 'review';
export interface ColumnRule {
  column: RuleColumn;
  target: DispatchTarget;
  provider: string;
  prompt: string;
  worktree: boolean;
}

export function ruleOnMove(
  rule: ColumnRule | null,
  move: { from: BacklogState; to: BacklogState; by: 'human' | 'agent' },
): { start: true } | { start: false; offer: boolean } {
  if (!rule || move.from === move.to || move.to !== rule.column) return { start: false, offer: false };
  return move.by === 'human' ? { start: true } : { start: false, offer: true };
}

export function reviewTask(card: CardText, prompt: string, handedIn: { label: string; summary: string } | null): string {
  const parts = prompt ? [prompt, boardCardMessage(card)] : [boardCardMessage(card)];
  if (handedIn) parts.push(`Handed in by ${handedIn.label}: ${handedIn.summary.slice(0, 2000)}`);
  return parts.join('\n\n').slice(0, 8000);
}

export const ALIVE_STATES: ReadonlySet<DispatchState> = new Set<DispatchState>([
  'waiting', 'starting', 'running', 'needs-you', 'returning', 'capturing',
]);

/** Причина остановки агента `own` по виду `need` (Р10, «Любой вопрос — это остановка»); экран старта — вопрос человеку. */
export function ownNeedReason(kind: NeedKind): DispatchReason {
  switch (kind) {
    case 'approval': return 'asked-approval';
    case 'question': case 'startup': return 'asked-question';
    case 'sign-in': return 'sign-in';
    case 'limit': return 'limit';
  }
}

/** Ветка итога попытки агента `own` (Р10, «Публикация»). */
export function ownBranch(cardId: string, attempt: number): string {
  return `agent/${cardId}-${attempt}`;
}

export function recordTag(rowId: string, attempt: number): string {
  return `board record ${rowId}-${attempt}`;
}

/** Только список карточек, держащих места: его пишет хост в `detail`, фразу вокруг собирает окно. */
export function aliveRunsList(cards: readonly { cardId: string; needsYou: boolean }[]): string {
  return cards.map((c) => (c.needsYou ? `${c.cardId} (waits for you)` : c.cardId)).join(', ');
}

export function aliveRunsText(cards: readonly { cardId: string; needsYou: boolean }[]): string {
  return `Waits: ${cards.length} board runs are already working: ${aliveRunsList(cards)}`;
}

export function sessionLabel(cardId: string, roleTitle: string, rowId: string, attempt: number): string {
  return `${cardId} · ${roleTitle} · ${rowId}-${attempt}`;
}

// rowId — третьим аргументом: метка записи в первой строке нужна восстановлению (план её в сигнатуре не назвал).
export function startText(
  card: CardText, attempt: number, rowId: string, trigger: DispatchTrigger = 'delegate', scheduleName?: string,
): string {
  const schedule = scheduleName?.replace(/[\r\n]+/g, ' ').trim();
  const origin = trigger === 'run' ? 'Started from the Agents tab'
    : trigger === 'schedule' ? `Started by the schedule${schedule ? ` ${schedule}` : ''}`
    : "Started from the board by the person's Delegate";
  const first = `${origin} (attempt ${attempt} of ${BOARD_ATTEMPTS_MAX}, ${recordTag(rowId, attempt)}).`;
  return `${first}\n\n${boardCardMessage(card)}`;
}

export function recipeBrief(card: CardText): string {
  const message = boardCardMessage(card);
  if (message.length <= BOARD_BRIEF_MAX) return message;
  return `${message.slice(0, BRIEF_CUT)}\n\n${BRIEF_TAIL}`;
}

export function recipeKey(cardId: string, rowId: string, attempt: number): string {
  return `board:${cardId}:${rowId}-${attempt}`;
}

export interface StartGate {
  now: number;
  startsLastHour: number;
  aliveRuns: number;
  lastStartAt: number | null;
  budgetFits: boolean;
}

export function startDecision(row: DispatchRow, gate: StartGate): { start: true } | { start: false; reason: DispatchReason } {
  if (row.attempts >= BOARD_ATTEMPTS_MAX) return { start: false, reason: 'attempts-used' };
  if (gate.startsLastHour >= BOARD_STARTS_PER_HOUR) return { start: false, reason: 'limit-hour' };
  if (gate.aliveRuns >= BOARD_RUNS_ALIVE_MAX) return { start: false, reason: 'limit-alive' };
  if (gate.lastStartAt !== null && gate.now - gate.lastStartAt < BOARD_START_SPACING_MS) {
    return { start: false, reason: 'spacing' };
  }
  if (!gate.budgetFits) return { start: false, reason: 'limit-work' };
  return { start: true };
}

export interface RunObservation {
  card: 'backlog' | 'in-progress' | 'review' | 'done' | 'missing';
  takenByRun: boolean;
  session: {
    lifecycle: 'pending' | 'active' | 'sleeping' | 'closed';
    result: 'done' | 'failed' | null;
    resultAt: string | null;
    summaryFirstLine: string;
    wakeBlockedSince: string | null;
    waitsForHuman: boolean;
    /** Ошибка вендора, на которой кончился последний ход. */
    failure?: { since: string; text: string } | null;
    /** После записанной ошибки сессия снова работает или уже окончила ход без неё. */
    recovered?: boolean;
  } | null;
  room: {
    archived: boolean;
    liveLead: boolean;
    plan: 'none' | 'proposed' | 'active' | 'completing' | 'completed' | 'cancelled';
  } | null;
  lastSignAt: number | null; // активность или письмо; смена итога и отчёта — ниже
  reportChanged: boolean; // result или хэш summary отличаются от seenResult / seenSummaryHash записи
}

export type RunVerdict =
  | { kind: 'keep'; seenAt: number | null }
  | { kind: 'done' }
  | { kind: 'review-without-card' }
  | { kind: 'resumed' }
  | { kind: 'dead'; reason: 'session-closed' | 'room-archived'; returnCard: boolean }
  | {
      kind: 'needs-you';
      reason: 'reported-failed' | 'cannot-wake' | 'silent' | 'room-no-lead' | 'plan-cancelled' | 'vendor-error';
      detail: string;
    }
  | { kind: 'cancelled' };

function ms(iso: string | null): number | null {
  if (iso === null) return null;
  const value = Date.parse(iso);
  return Number.isNaN(value) ? null : value;
}

export function runVerdict(row: DispatchRow, seen: RunObservation, now: number): RunVerdict {
  const { session, room } = seen;
  // 1. Карточку увели: не трогать.
  if (row.trigger !== 'rule:review' && !seen.takenByRun) {
    return { kind: 'cancelled' };
  }
  // 2. Сдано.
  if (seen.card === 'done') return { kind: 'done' };
  if (row.trigger === 'rule:review' ? session?.result === 'done' : seen.card === 'review') return { kind: 'done' };
  // 3. Смерть: только закрытая сессия или комната в архиве.
  const returnCard = row.trigger !== 'rule:review';
  if (session?.lifecycle === 'closed') return { kind: 'dead', reason: 'session-closed', returnCard };
  if (room?.archived === true) return { kind: 'dead', reason: 'room-archived', returnCard };
  // 4. Сдал без карточки.
  if (session?.result === 'done' && seen.card === 'in-progress') {
    const at = ms(session.resultAt);
    if (at !== null && now - at >= BOARD_REPORT_GRACE_MS) return { kind: 'review-without-card' };
  }
  // 5. Ждёт человека, но карточку не двигает.
  const ackAt = ms(row.ackAt);
  const needsYou = (
    reason: 'reported-failed' | 'cannot-wake' | 'silent' | 'room-no-lead' | 'plan-cancelled' | 'vendor-error',
    detail = '',
  ): RunVerdict =>
    row.state === 'needs-you' && row.reason === reason && (reason !== 'vendor-error' || row.detail === detail)
      ? { kind: 'keep', seenAt: null }
      : { kind: 'needs-you', reason, detail };
  if (session?.result === 'failed') {
    const at = ms(session.resultAt);
    if (at !== null && (ackAt === null || at > ackAt)) {
      const first = (session.summaryFirstLine.split('\n')[0] ?? '').slice(0, DETAIL_MAX);
      return needsYou('reported-failed', first);
    }
  }
  if (session !== null) {
    const blocked = ms(session.wakeBlockedSince);
    if (blocked !== null && (ackAt === null || blocked > ackAt)) return needsYou('cannot-wake');
  }
  if (room !== null && !room.liveLead) return needsYou('room-no-lead');
  if (room?.plan === 'cancelled') return needsYou('plan-cancelled');
  if (session?.failure != null) {
    const at = ms(session.failure.since);
    if (at !== null && (ackAt === null || at > ackAt)) return needsYou('vendor-error', session.failure.text);
  } else if (row.state === 'needs-you' && row.reason === 'vendor-error') {
    // Ошибка пропала сама (перезапуск хоста, сон сессии) — текст остаётся, пока сессия не начнёт новый ход.
    return session?.recovered === true ? { kind: 'resumed' } : { kind: 'keep', seenAt: null };
  }
  // 6. Ожидание человека не тикает аренду.
  if (session?.waitsForHuman === true) return { kind: 'keep', seenAt: now };
  // 7. Новый отчёт — признак жизни; иначе тишина.
  if (seen.reportChanged) return { kind: 'keep', seenAt: now };
  const signs = [ms(row.lastSeenAt), ackAt, seen.lastSignAt].filter((v): v is number => v !== null);
  const lastLife = signs.length > 0 ? Math.max(...signs) : (ms(row.updatedAt) ?? now);
  if (now - lastLife > BOARD_LEASE_IDLE_MS) return needsYou('silent');
  // 8.
  return { kind: 'keep', seenAt: null };
}

export function catchUp(row: DispatchRow, gap: { from: number; to: number }, index: number): Partial<DispatchRow> | null {
  if (row.state === 'running' || row.state === 'needs-you') return { lastSeenAt: new Date(gap.to).toISOString() };
  if (row.state !== 'waiting') return null; // starting, returning — решает хост
  const startAt = ms(row.startAt);
  if (startAt === null || startAt < gap.from) return null; // ждала предела до разрыва
  if (startAt > gap.to) return null;
  if (gap.to - gap.from > BOARD_OVERDUE_MAX_MS) return { state: 'expired', reason: 'overdue' };
  return { startAt: new Date(gap.to + BOARD_START_DELAY_MS + index * BOARD_START_SPACING_MS).toISOString() };
}
