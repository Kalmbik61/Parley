/**
 * Диспетчер доски (план доски, задача 1.6): ожидание после Delegate и старт сессии по роли.
 *
 * Порядок старта — спека, «Старт»; каждый переход записи — условной записью (`expect: { state }`), поэтому отмена
 * человеком в любой момент выигрывает: шаг старта, проиграв следующую условную запись, убирает за собой сам —
 * закрывает созданную сессию и, если карточка уже взята, возвращает её.
 *
 * Главное правило возврата (Р12): после взятия любой сбой СНАЧАЛА возвращает карточку (только если её `taken` — этот
 * запуск), потом закрывает сессию и лишь потом пишет итог. Не вышло вернуть — запись `returning` с `returnTo`; её
 * доводит тик (задача 1.7).
 *
 * Пределы (Д10): каждый повтор ссылается на константу из `board-dispatch.ts` —
 * повторы внутри попытки `BOARD_RETRIES_MAX`, попытки `BOARD_ATTEMPTS_MAX` (через `startDecision`), созданий за час
 * `BOARD_STARTS_PER_HOUR` (строка `board_dispatch_starts` на каждый `create`), живых `BOARD_RUNS_ALIVE_MAX`, пауза
 * `BOARD_START_SPACING_MS`, ожидание `BOARD_WAIT_MAX_MS`, ждущих `BOARD_WAITING_MAX`, возвраты `BOARD_RETURN_TRIES_MAX`.
 */

import path from 'node:path';
import { realpathSync } from 'node:fs';
import {
  BOARD_ATTEMPTS_MAX, BOARD_RETRIES_MAX, BOARD_START_DELAY_MS, BOARD_TICK_MS, BOARD_WAIT_MAX_MS, BOARD_WAITING_MAX,
  ResourceDeniedError, SharedStateError, aliveRunsText, boardInboxPath, roleFromId, sessionLabel, startDecision, startText,
} from '@parley/core';
import type {
  BoardItem, DispatchReason, DispatchRow, DispatchState, DispatchTarget, DispatchTrigger, ResourceLimits, WorkMap,
} from '@parley/core';
import type { SessionRef } from '@parley/protocol';
import { HostError } from '../errors.js';
import type { SessionsService } from '../sessions/sessions-service.js';
import type { takeCard } from '../backlog/take-card.js';
import { budgetFits } from './budget.js';
import type { DispatchStore } from './dispatch-store.js';

export interface BoardDispatcher {
  delegate(input: {
    cardProjectPath: string; workProjectPath: string; cardId: string; workId: string; target: DispatchTarget;
    provider: string; model: string | null; worktree: boolean; trigger?: DispatchTrigger; prompt?: string;
  }): Promise<DispatchRow>;
  /** waiting и starting → cancelled. */
  cancel(rowId: string): DispatchRow | null;
  /** waiting: startAt = now. */
  startNow(rowId: string): DispatchRow | null;
  /** failed / expired / cancelled → waiting, startAt = now + BOARD_START_DELAY_MS. */
  retry(rowId: string): DispatchRow | null;
  /** needs-you → running, ackAt = now. */
  keepWaiting(rowId: string): DispatchRow | null;
  /** failed / expired → cancelled. */
  clear(rowId: string): DispatchRow | null;
  cardChanged(cardProjectPath: string, cardId: string): void;
  list(cardProjectPath: string): DispatchRow[];
  onChanged(listener: (cardProjectPath: string) => void): () => void;
  tick(): Promise<void>;
  start(): void;
  stop(): void;
}

export interface BoardDispatcherDeps {
  store: DispatchStore;
  sessions: Pick<SessionsService, 'create' | 'launch' | 'close'>;
  take: typeof takeCard;
  readCards(cardProjectPath: string): Promise<BoardItem[]>;
  moveCard(cardProjectPath: string, cardId: string, to: 'backlog'): Promise<void>;
  readMap(workProjectPath: string, workId: string): Promise<WorkMap>;
  limits(): Promise<ResourceLimits>;
  roleTitle(workProjectPath: string, role: string): Promise<string | null>;
  leanAgents(): Promise<boolean>;
  notify(notice: { cardId: string; text: string }): void;
  now?(): number;
  tickMs?: number;
  log?(line: string): void;
}

/** Итог неудачного старта: куда перейдёт запись (сразу или через `returning`) и что ещё в неё пишется. */
interface Outcome {
  state: 'waiting' | 'cancelled' | 'failed';
  reason: DispatchReason | null;
  detail?: string;
  patch?: Partial<DispatchRow>;
  notice?: string;
}

const HOUR_MS = 60 * 60_000;
const DETAIL_MAX = 200;
const BUDGET_STAYED_FULL = 'the workspace launch budget stayed full';

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const firstLine = (text: string): string => (text.split('\n').find((line) => line.trim() !== '') ?? '').trim().slice(0, DETAIL_MAX);

/** Отказ `launch` бюджетом работы (задача 1.5): `HostError('conflict')` с `data.code = 'resource-budget'`. */
const isBudgetRefusal = (error: unknown): boolean =>
  error instanceof HostError && error.code === 'conflict' && error.data?.code === 'resource-budget';

/** Взятие проиграно: карточку взяли или убрали, цель уже не живая. */
const isTakeLost = (error: unknown): boolean =>
  (error instanceof SharedStateError && (error.code === 'backlog-conflict' || error.code === 'backlog-invalid')) ||
  (error instanceof HostError && (error.code === 'conflict' || error.code === 'not_found'));

function isInbox(projectPath: string): boolean {
  const inbox = boardInboxPath();
  if (path.resolve(projectPath) === path.resolve(inbox)) return true;
  try {
    return realpathSync(inbox) === projectPath;
  } catch {
    return false;
  }
}

const stopText = (cardId: string, text: string): string => `Card ${cardId} stopped: ${text}.`;

export function createBoardDispatcher(deps: BoardDispatcherDeps): BoardDispatcher {
  const { store, sessions } = deps;
  const now = deps.now ?? Date.now;
  const tickMs = deps.tickMs ?? BOARD_TICK_MS;
  const log = deps.log ?? (() => undefined);
  const listeners = new Set<(cardProjectPath: string) => void>();
  const iso = (ms: number = now()): string => new Date(ms).toISOString();

  let timer: ReturnType<typeof setTimeout> | null = null;
  let started = false;
  let stopped = false;
  let ticking = false;

  function changed(cardProjectPath: string): void {
    for (const listener of listeners) {
      try {
        listener(cardProjectPath);
      } catch (error) {
        log(`board dispatcher: a change listener failed: ${message(error)}`);
      }
    }
  }

  /** Запись с оповещением окна; `expect` — условная запись, `null` — состояние уже другое и ничего не записано. */
  function write(id: string, patch: Partial<DispatchRow>, expect?: { state: DispatchState }): DispatchRow | null {
    const row = store.update(id, patch, expect);
    if (row !== null) changed(row.cardProjectPath);
    return row;
  }

  /** Решение 3 ведущего: строка не того состояния или с незнакомой целью не стартует, а гасится, чтобы не держать карточку. */
  function sane(row: DispatchRow, state: DispatchState): boolean {
    if (row.state === state && row.target.kind === 'role' && row.target.role !== '') return true;
    write(row.id, { state: 'cancelled', reason: 'start-failed' });
    log(`board dispatcher: record ${row.id} is unreadable or has an unknown target; cancelled`);
    return false;
  }

  async function closeQuiet(ref: SessionRef): Promise<void> {
    try {
      await sessions.close(ref);
    } catch (error) {
      log(`board dispatcher: could not close ${ref.workId}/${ref.sessionId}: ${message(error)}`);
    }
  }

  /**
   * Возврат карточки (Р12): двигается, только если её `taken` — этот запуск. Карточки нет, она уже не у запуска или
   * закрыта — возвращать нечего (`true`). Чтение или перенос упали — `false`: запись уйдёт в `returning`.
   */
  async function returnCard(row: DispatchRow): Promise<boolean> {
    try {
      const card = (await deps.readCards(row.cardProjectPath)).find((item) => item.id === row.cardId);
      if (card === undefined || card.state === 'done' || row.runRef === null || card.taken !== row.runRef) return true;
      await deps.moveCard(row.cardProjectPath, row.cardId, 'backlog');
      return true;
    } catch (error) {
      log(`board dispatcher: could not return card ${row.cardId} of ${row.id}: ${message(error)}`);
      return false;
    }
  }

  /**
   * Уборка неудачного старта в порядке Р12: карточка (если могла быть взята), сессия, состояние. Итог пишется условно
   * от `starting`; проиграл (человек отменил) — запись уже `cancelled`, и если карточку вернуть не вышло, она
   * становится `returning` с `returnTo: cancelled`, а не остаётся отменённой при карточке у закрытой сессии.
   */
  async function settle(row: DispatchRow, session: SessionRef | null, taken: boolean, out: Outcome): Promise<void> {
    const returned = taken ? await returnCard(row) : true;
    if (session !== null) await closeQuiet(session);
    const detail = out.detail ?? '';
    let wrote: DispatchRow | null;
    if (returned) {
      wrote = write(row.id, { ...out.patch, state: out.state, reason: out.reason, detail }, { state: 'starting' });
    } else {
      // Счётчики (`attempts`, `retries`) пишутся сразу: тик возврата (1.7) только переводит состояние в `returnTo`.
      // Повторы возврата ограничены BOARD_RETURN_TRIES_MAX, это первая попытка.
      wrote = write(
        row.id,
        { ...out.patch, state: 'returning', reason: out.reason, detail, returnTo: { state: out.state, reason: out.reason }, returnTries: 1 },
        { state: 'starting' },
      );
      if (wrote === null) {
        write(row.id, { state: 'returning', returnTo: { state: 'cancelled', reason: null }, returnTries: 1 }, { state: 'cancelled' });
      }
    }
    if (wrote !== null && out.notice !== undefined) deps.notify({ cardId: row.cardId, text: out.notice });
  }

  /**
   * Сбой старта: `retries + 1` и новая пауза; на BOARD_RETRIES_MAX — `failed: retries-used`. `detail` итога — код причины
   * (решение 9 ведущего: окно печатает `Failed after 5 tries: <cause>` по коду), пока ждём — первая строка ошибки.
   */
  function retryOutcome(row: DispatchRow, error: unknown, code: 'provider-unavailable' | 'start-failed'): Outcome {
    const retries = row.retries + 1;
    const cause = firstLine(message(error)) || 'the start failed';
    if (retries >= BOARD_RETRIES_MAX) {
      return {
        state: 'failed', reason: 'retries-used', detail: code, patch: { retries },
        notice: stopText(row.cardId, `Failed after ${BOARD_RETRIES_MAX} tries: ${cause}`),
      };
    }
    return { state: 'waiting', reason: code, detail: cause, patch: { retries, startAt: iso(now() + BOARD_START_DELAY_MS) } };
  }

  /**
   * Отказ бюджета при подъёме (N2): `retries + 1`; при первом отказе попытка возвращается (`attempts - 1`), при
   * следующих — нет; на BOARD_RETRIES_MAX — `failed: retries-used`. Каждый круг — один `create`, поэтому на попытку их
   * не больше BOARD_RETRIES_MAX.
   */
  function budgetOutcome(row: DispatchRow): Outcome {
    const retries = row.retries + 1;
    if (retries >= BOARD_RETRIES_MAX) {
      return {
        state: 'failed', reason: 'retries-used', detail: 'limit-work', patch: { retries },
        notice: stopText(row.cardId, `Failed after ${BOARD_RETRIES_MAX} tries: ${BUDGET_STAYED_FULL}`),
      };
    }
    return { state: 'waiting', reason: 'limit-work', patch: retries === 1 ? { retries, attempts: row.attempts - 1 } : { retries } };
  }

  function failNow(row: DispatchRow, reason: DispatchReason, text: string, expect: DispatchState): void {
    if (write(row.id, { state: 'failed', reason, detail: '' }, { state: expect }) !== null) {
      deps.notify({ cardId: row.cardId, text: stopText(row.cardId, text) });
    }
  }

  // ---- старт ----

  /** Шаги 2–7 спеки («Старт»); запись уже `starting`, строка `board_dispatch_starts` уже есть. */
  async function runStart(row: DispatchRow, card: BoardItem, role: string): Promise<void> {
    const attempt = row.attempts;
    const ref = (sessionId: string): SessionRef => ({ projectPath: row.workProjectPath, workId: row.workId, sessionId });

    // 2. create — сессия pending, без резерва запуска.
    let sessionId: string;
    try {
      const lean = await deps.leanAgents();
      const created = await sessions.create({
        projectPath: row.workProjectPath,
        workId: row.workId,
        provider: row.provider,
        label: row.label ?? '',
        task: startText({ id: row.cardId, title: card.title, details: card.details, project: path.basename(row.cardProjectPath) }, attempt, row.id),
        parent: null,
        launchBy: 'board',
        deferLaunch: true,
        role: roleFromId(role),
        worktree: row.worktree,
        lean,
        ...(row.model ? { model: row.model } : {}),
      });
      sessionId = created.sessionId;
    } catch (error) {
      // Отказ порогов работы до создания: попытка не тратится; прочее — повтор с пределом.
      if (error instanceof ResourceDeniedError) await settle(row, null, false, { state: 'waiting', reason: 'limit-work', patch: { attempts: attempt - 1 } });
      else await settle(row, null, false, retryOutcome(row, error, 'provider-unavailable'));
      return;
    }
    const session = ref(sessionId);
    const runRef = `${row.workId}/${sessionId}`;

    // 3. runRef — условно; проиграна — человек отменил во время create.
    const withRef = write(row.id, { runRef }, { state: 'starting' });
    if (withRef === null) {
      await closeQuiet(session);
      return;
    }

    // 4. Карточка ещё раз, затем взятие.
    let mayBeTaken = false;
    try {
      const fresh = (await deps.readCards(row.cardProjectPath)).find((item) => item.id === row.cardId);
      if (fresh === undefined || fresh.state !== 'backlog' || fresh.taken !== undefined) {
        await settle(withRef, session, false, { state: 'failed', reason: 'taken-elsewhere', notice: stopText(row.cardId, 'Failed: the card was taken elsewhere') });
        return;
      }
      if (store.get(row.id)?.state !== 'starting') {
        await settle(withRef, session, false, { state: 'cancelled', reason: null });
        return;
      }
      mayBeTaken = true;
      await deps.take({ projectPath: row.cardProjectPath, id: row.cardId, target: { projectPath: row.workProjectPath, workId: row.workId, sessionId } });
    } catch (error) {
      if (mayBeTaken && isTakeLost(error)) {
        await settle(withRef, session, true, { state: 'failed', reason: 'taken-elsewhere', notice: stopText(row.cardId, 'Failed: the card was taken elsewhere') });
      } else {
        await settle(withRef, session, mayBeTaken, retryOutcome(withRef, error, 'start-failed'));
      }
      return;
    }

    // Отмена во время взятия: подъёма не будет.
    if (store.get(row.id)?.state !== 'starting') {
      await settle(withRef, session, true, { state: 'cancelled', reason: null });
      return;
    }

    // 5. Бюджет ещё раз — до подъёма.
    let fits: boolean;
    try {
      fits = budgetFits(await deps.readMap(row.workProjectPath, row.workId), await deps.limits(), 1, now());
    } catch (error) {
      await settle(withRef, session, true, retryOutcome(withRef, error, 'start-failed'));
      return;
    }
    if (!fits) {
      await settle(withRef, session, true, { state: 'waiting', reason: 'limit-work', patch: { attempts: attempt - 1 } });
      return;
    }

    // 6. Подъём: started, queued и held — дальше.
    try {
      await sessions.launch(session, 'launch', { by: 'board' });
    } catch (error) {
      await settle(withRef, session, true, isBudgetRefusal(error) ? budgetOutcome(withRef) : retryOutcome(withRef, error, 'start-failed'));
      return;
    }

    // 7. running — условно; проиграна — отмена во время подъёма.
    const running = write(row.id, { state: 'running', reason: null, detail: '', lastSeenAt: iso() }, { state: 'starting' });
    if (running === null) await settle(withRef, session, true, { state: 'cancelled', reason: null });
  }

  /** Проверки перед стартом и шаг 1; не прошло — запись остаётся `waiting` с причиной, попытка не тратится. */
  async function tryStart(listed: DispatchRow): Promise<void> {
    const row = store.get(listed.id);
    if (row === null || row.state !== 'waiting' || row.target.kind !== 'role') return;
    const role = row.target.role;
    const waitWith = (reason: DispatchReason, detail = ''): void => {
      if (row.reason !== reason || row.detail !== detail) write(row.id, { reason, detail }, { state: 'waiting' });
    };

    let cards: BoardItem[];
    let map: WorkMap;
    try {
      cards = await deps.readCards(row.cardProjectPath);
    } catch (error) {
      log(`board dispatcher: could not read the board of ${row.id}: ${message(error)}`);
      return;
    }
    const card = cards.find((item) => item.id === row.cardId);
    if (card === undefined || card.state !== 'backlog' || card.taken !== undefined) {
      write(row.id, { state: 'cancelled', reason: 'card-gone' }, { state: 'waiting' });
      return;
    }
    try {
      map = await deps.readMap(row.workProjectPath, row.workId);
    } catch (error) {
      log(`board dispatcher: could not read the workspace of ${row.id}: ${message(error)}`);
      return;
    }
    if (map.work.status !== 'active') {
      write(row.id, { state: 'cancelled', reason: 'work-unavailable' }, { state: 'waiting' });
      return;
    }
    let title: string | null = null;
    try {
      roleFromId(role);
      title = await deps.roleTitle(row.workProjectPath, role);
    } catch {
      title = null;
    }
    if (title === null) {
      failNow(row, 'role-missing', `Failed: the role ${role} is not found`, 'waiting');
      return;
    }

    // Решение 1 ведущего: новая попытка начинается, только если прошлый исход не был повтором этой же попытки
    // (`retries > 0`). Повтор продолжает попытку и держит `retries`; номер попытки возвращается только при первом отказе
    // бюджета — тогда счётчик `attempts` уже уменьшен, и метка прошлого `create` называет следующий номер.
    const same = row.retries > 0;
    const counted = same && row.label !== null && row.label.endsWith(` · ${row.id}-${row.attempts}`) && row.attempts > 0;
    const attempt = counted ? row.attempts : row.attempts + 1;
    const retries = same ? row.retries : 0;

    const at = now();
    const alive = store.aliveRuns(row.workId);
    const lastStart = store.lastStartAt();
    const decision = startDecision({ ...row, attempts: attempt - 1 }, {
      now: at,
      startsLastHour: store.startsSince(row.workId, iso(at - HOUR_MS)), // BOARD_STARTS_PER_HOUR
      aliveRuns: alive.length, // BOARD_RUNS_ALIVE_MAX
      lastStartAt: lastStart === null ? null : Date.parse(lastStart), // BOARD_START_SPACING_MS
      budgetFits: budgetFits(map, await deps.limits(), 1, at),
    });
    if (!decision.start) {
      if (decision.reason === 'attempts-used') {
        failNow(row, 'attempts-used', `All ${BOARD_ATTEMPTS_MAX} attempts are used. Clear Delegate to start over`, 'waiting');
      } else {
        waitWith(decision.reason, decision.reason === 'limit-alive' ? aliveRunsText(alive) : '');
      }
      return;
    }

    // 1. starting, попытка, метка; строка часового предела — на каждый create, повтор той же попытки тоже.
    const label = sessionLabel(row.cardId, title, row.id, attempt);
    const begun = write(row.id, { state: 'starting', attempts: attempt, retries, label, runRef: null, reason: null, detail: '' }, { state: 'waiting' });
    if (begun === null) return;
    store.noteStart(row.id, row.workId, attempt, iso(at));
    await runStart(begun, card, role);
  }

  /** Созревшие `waiting` по `startAt`, по одной; список конечен — не больше BOARD_WAITING_MAX на работу. */
  async function startDue(): Promise<void> {
    for (const listed of store.listByState(['waiting'])) {
      if (stopped) break;
      if (!sane(listed, 'waiting')) continue;
      const at = now();
      if (at - Date.parse(listed.createdAt) > BOARD_WAIT_MAX_MS) {
        write(listed.id, { state: 'expired', reason: 'waited-too-long' }, { state: 'waiting' });
        continue;
      }
      if (!(Date.parse(listed.startAt) <= at)) continue;
      try {
        await tryStart(listed);
      } catch (error) {
        log(`board dispatcher: the start of ${listed.id} failed: ${message(error)}`);
      }
    }
  }

  async function tick(): Promise<void> {
    if (ticking || stopped) return;
    ticking = true;
    try {
      await startDue();
      // Задача 1.7 добавляет сюда ветки running / needs-you / returning.
    } catch (error) {
      log(`board dispatcher: the tick failed: ${message(error)}`);
    } finally {
      ticking = false;
      arm(tickMs);
    }
  }

  function arm(delayMs: number): void {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    if (!started || stopped) return;
    timer = setTimeout(() => {
      timer = null;
      void tick();
    }, delayMs);
    timer.unref?.();
  }

  // ---- снятие ожидания ----

  async function reconcile(cardProjectPath: string, cardId: string): Promise<void> {
    const rows = store
      .listProject(cardProjectPath)
      .filter((row) => row.cardId === cardId && (row.state === 'waiting' || row.state === 'running' || row.state === 'needs-you'));
    if (rows.length === 0) return;
    const card = (await deps.readCards(cardProjectPath)).find((item) => item.id === cardId);
    for (const row of rows) {
      if (row.state === 'waiting') {
        if (card === undefined || card.state !== 'backlog' || card.taken !== undefined) {
          write(row.id, { state: 'cancelled', reason: 'card-gone' }, { state: 'waiting' });
        }
      } else if (card?.taken !== row.runRef) {
        // Человек вернул или переотправил карточку: запись снимается, карточка не двигается.
        write(row.id, { state: 'cancelled', reason: null }, { state: row.state });
      }
    }
  }

  return {
    async delegate(input) {
      const trigger = input.trigger ?? 'delegate';
      if (input.target.kind !== 'role') throw new HostError('bad_request', 'Only a role can be delegated for now');
      try {
        roleFromId(input.target.role);
      } catch {
        throw new HostError('bad_request', `Unknown role: ${input.target.role}`);
      }
      if (isInbox(input.cardProjectPath)) throw new HostError('bad_request', 'A card in Inbox cannot be delegated; move it to a project first');
      const card = (await deps.readCards(input.cardProjectPath)).find((item) => item.id === input.cardId);
      if (card === undefined || card.id === null) throw new HostError('not_found', 'The card is gone');
      if (card.state !== 'backlog' || card.taken !== undefined) throw new HostError('conflict', 'Only a card in Backlog that nobody took can be delegated');
      if (store.aliveFor(input.cardProjectPath, input.cardId, trigger) !== null) throw new HostError('conflict', 'This card already waits to start or runs');
      if (store.waiting(input.workId) >= BOARD_WAITING_MAX) {
        throw new HostError('conflict', `Too many cards wait to start in this workspace (${BOARD_WAITING_MAX})`);
      }
      const row = store.insert({
        cardProjectPath: input.cardProjectPath, workProjectPath: input.workProjectPath, cardId: input.cardId, workId: input.workId,
        trigger, target: input.target, provider: input.provider, model: input.model, worktree: input.worktree, prompt: input.prompt ?? '',
        state: 'waiting', reason: null, detail: '', startAt: iso(now() + BOARD_START_DELAY_MS), attempts: 0, retries: 0,
        returnTo: null, returnTries: 0, seenResult: null, seenSummaryHash: null, label: null, runRef: null,
        lastSeenAt: null, ackAt: null, doneAt: null,
      });
      changed(row.cardProjectPath);
      return row;
    },
    cancel(rowId) {
      const row = store.get(rowId);
      if (row === null || (row.state !== 'waiting' && row.state !== 'starting')) return null;
      // Для `starting` — только смена состояния: уборку делает шаг старта на следующей проигранной условной записи.
      return write(rowId, { state: 'cancelled', reason: null }, { state: row.state });
    },
    startNow(rowId) {
      const row = write(rowId, { startAt: iso() }, { state: 'waiting' });
      if (row !== null && !ticking) arm(0);
      return row;
    },
    retry(rowId) {
      const row = store.get(rowId);
      if (row === null || (row.state !== 'failed' && row.state !== 'expired' && row.state !== 'cancelled')) return null;
      if (row.attempts >= BOARD_ATTEMPTS_MAX) return null;
      if (store.aliveFor(row.cardProjectPath, row.cardId, row.trigger) !== null) return null;
      // «Start again» — новый отсчёт ожидания (BOARD_WAIT_MAX_MS считается от createdAt) и новая попытка (retries = 0).
      const at = now();
      return write(rowId, {
        state: 'waiting', reason: null, detail: '', retries: 0, returnTo: null, returnTries: 0,
        startAt: iso(at + BOARD_START_DELAY_MS), createdAt: iso(at),
      }, { state: row.state });
    },
    keepWaiting(rowId) {
      return write(rowId, { state: 'running', reason: null, detail: '', ackAt: iso() }, { state: 'needs-you' });
    },
    clear(rowId) {
      const row = store.get(rowId);
      if (row === null || (row.state !== 'failed' && row.state !== 'expired')) return null;
      return write(rowId, { state: 'cancelled' }, { state: row.state });
    },
    cardChanged(cardProjectPath, cardId) {
      void reconcile(cardProjectPath, cardId).catch((error: unknown) => {
        log(`board dispatcher: could not check card ${cardId} after a change: ${message(error)}`);
      });
    },
    list(cardProjectPath) {
      return store.listProject(cardProjectPath);
    },
    onChanged(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    tick,
    start() {
      if (started) return;
      started = true;
      stopped = false;
      arm(tickMs);
    },
    stop() {
      stopped = true;
      started = false;
      if (timer !== null) clearTimeout(timer);
      timer = null;
    },
  };
}
