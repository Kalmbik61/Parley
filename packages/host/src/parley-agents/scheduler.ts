/**
 * Планировщик автономных запусков агентов (план агентов, задача 4.3): единственное место, которое само, без человека,
 * начинает запуски. Таймер над хранилищем расписаний. На каждом тике он берёт активные расписания, чей срок настал, по одному
 * спрашивает у чистых правил (`tickDecision`) и применяет ответ: запуск в очередь, запись пропуска или пауза с уведомлением.
 * Вторая половина — подписка на очередь: конец каждого запуска расписания проходит через `afterRun`.
 *
 * Свои правила планировщик не добавляет, кроме перечисленных в плане: серия одинаковых пропусков пишется один раз, расписание,
 * уже стоящее на паузе, не получает новой причины, удалённое расписание не трогается, `tool-escape` ставит на паузу всё семейство
 * CLI, исключение внутри тика не выходит наружу, тик не входит повторно, после `stop()` ничего не пишется и не запускается.
 *
 * Время — только `now()`: срок следующего запуска считается от текущего момента (`nextDue`), поэтому после сна машины каждое
 * расписание получает не больше одного запуска за все пропущенные периоды. Образец таймера — `assistant/reminders.ts`.
 */

import { isDeepStrictEqual } from 'node:util';
import { AGENT_MODES_READY } from '@parley/core';
import type { AgentMode, DispatchRow, MemoryPressure, ParleyAgent, ParsedAgent } from '@parley/core';
import type { Result } from '@parley/protocol';
import { requireSeen, scheduleSeen } from '../agent/record-seen.js';
import { HostError } from '../errors.js';
import { hostText, type HostText } from '../host-text.js';
import type { LimitsService } from '../limits/limits-service.js';
import { scheduleFingerprint } from './schedule-fingerprint.js';
import { afterRun, nextDue, scheduleRevision, tickDecision, type AgentSchedule, type PauseReason, type SkipReason, type TickDecision } from './schedule-rules.js';
import type { ScheduleStore } from './schedules.js';
import { RUN_SPENT_WINDOW_MS, type AgentRun, type AgentRuns, type RunInput } from './runs.js';

/** Шаг таймера: дольше таймер не ждёт никогда. */
export const SCHEDULE_TICK_MS = 60_000;
/** Разброс первого тика после старта и после сна. */
export const SCHEDULE_JITTER_MS = 60_000;
/** Задержка после сна: сеть успевает подняться, старты не идут пачкой. */
export const SCHEDULE_WAKE_DELAY_MS = 60_000;

export interface Scheduler {
  /** Подписка на очередь и первый тик через случайную задержку. Повторный вызов ничего не делает. */
  start(): void;
  /** Снимает таймер и подписку; после неё ничего не пишется и не запускается. */
  stop(): void;
  /** Один обход сроков. Не бросает, не входит повторно. */
  tick(): Promise<void>;
  runNow(id: string, seen?: string | null): Promise<Result<'agents.runNow'>>;
  dispatchChanged(row: Pick<DispatchRow, 'trigger' | 'scheduleId' | 'state' | 'prompt'>): void;
  /** Расписания изменились: таймер пересчитывается, если срок стал ближе. */
  rearm(): void;
}

export interface SchedulerDeps {
  store: ScheduleStore;
  runs: AgentRuns;
  cards: {
    alive(scheduleId: string): boolean;
    last(scheduleId: string): Pick<DispatchRow, 'id' | 'createdAt'> | undefined;
    start(
      schedule: AgentSchedule & { mode: 'session' | 'own' }, agentId: string, beforeInsert: () => void, start: 'now' | 'countdown',
    ): Promise<Extract<Result<'agents.runNow'>, { kind: 'card' }>>;
  };
  ready(schedule: AgentSchedule, mode: AgentMode): Promise<{ reason: PauseReason; text: HostText | string } | null>;
  readAgent(stem: string): Promise<ParsedAgent | null>;
  /** Модель запуска (`agentModel` core): выбор расписания или модель агента; `null` — по умолчанию провайдера. */
  runModel(agent: ParleyAgent, provider: string, choice: string | null): Promise<string | null>;
  /** Семейство CLI провайдера; `null` — неизвестно. */
  family(provider: string): Promise<string | null>;
  limits: Pick<LimitsService, 'get'>;
  pressure: { current(): { level: MemoryPressure } };
  notify(schedule: AgentSchedule, reason: PauseReason, agentName: string): void;
  /** Рассылка `agents.changed` с `what: 'schedules'`. */
  changed(): void;
  now?(): number;
  random?(): number;
  log?(line: string): void;
}

export function createScheduler(deps: SchedulerDeps): Scheduler {
  const { store, runs } = deps;
  const now = deps.now ?? Date.now;
  const random = deps.random ?? Math.random;
  const log = (line: string): void => {
    try {
      deps.log?.(line);
    } catch {
      // журнал не должен ломать тик
    }
  };

  let started = false;
  let stopped = false;
  let ticking = false;
  let timer: NodeJS.Timeout | null = null;
  /** Когда сработает взведённый таймер (по `now()`): `rearm` не откладывает уже взведённый более ранний срок. */
  let timerAt = 0;
  /** По настенным часам: когда таймер сработал в прошлый раз; разрыв больше двух шагов — машина спала. */
  let lastFiredAt = 0;
  /** Ждём задержку после сна: пока она не прошла, ни `rearm`, ни повторная проверка сна таймер не трогают. */
  let afterSleep = false;
  let unsubscribe: (() => void) | null = null;
  /**
   * Семейство CLI по провайдеру, как его последний раз назвал `deps.family`. Тик обновляет запись провайдера каждого расписания,
   * которое ставит в очередь, поэтому у расписания с живым запуском семейство известно синхронно. Это нужно тревоге `tool-escape`:
   * пока она ждёт `family()`, очередь успевает запустить следующую запись, а паузу и отмену надо применить до этого.
   */
  const familyCache = new Map<string, string | null>();
  // При перезапуске Reads прерывается. В пределах процесса храним снимок до конца единственного живого запуска таймера.
  const readRevisions = new Map<string, ReturnType<typeof scheduleRevision>>();
  // Успешный запуск учитывается до конца всех пересёкшихся проверок, даже если очередь уже дописала его итог.
  const scheduleStarts = new Map<string, { pending: number; accepted: number }>();

  const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));
  const safeChanged = (): void => {
    try {
      deps.changed();
    } catch (error) {
      log(`agent scheduler: the change event failed: ${message(error)}`);
    }
  };
  const safeNotify = (schedule: AgentSchedule, reason: PauseReason, agentName: string): void => {
    try {
      deps.notify(schedule, reason, agentName);
    } catch (error) {
      log(`agent scheduler: the notice for schedule ${schedule.id} failed: ${message(error)}`);
    }
  };

  const runInput = (schedule: AgentSchedule): RunInput => ({
    scheduleId: schedule.id,
    agent: schedule.agent,
    expectedHash: schedule.agentHash,
    projectPath: schedule.projectPath,
    task: schedule.task,
    provider: schedule.provider,
    model: schedule.model,
    trigger: 'schedule',
    maxMinutes: schedule.maxMinutes,
  });

  // ---- таймер ----

  function arm(delayMs: number): void {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    if (!started || stopped) return;
    timerAt = now() + delayMs;
    timer = setTimeout(() => void onTimer(), delayMs);
    timer.unref?.();
  }

  /** До ближайшего будущего срока, но не дольше шага. Срок, который уже прошёл, ждёт следующего шага: иначе сбой записи крутил бы тики подряд. */
  function nextDelay(): number {
    const at = now();
    let soonest = Number.POSITIVE_INFINITY;
    try {
      for (const schedule of store.list()) {
        if (schedule.kind !== 'timer' || schedule.state !== 'active') continue;
        const due = Date.parse(schedule.nextDueAt);
        if (due > at && due < soonest) soonest = due;
      }
    } catch (error) {
      log(`agent scheduler: could not read the schedules to arm the timer: ${message(error)}`);
    }
    return Math.min(soonest - at, SCHEDULE_TICK_MS);
  }

  async function onTimer(): Promise<void> {
    timer = null;
    if (stopped) return;
    const at = now();
    const gap = at - lastFiredAt;
    lastFiredAt = at;
    if (!afterSleep && gap > 2 * SCHEDULE_TICK_MS) {
      // Машина спала: таймер не шёл, а часы шли. Сроки разбираем не сразу, а после задержки.
      afterSleep = true;
      arm(SCHEDULE_WAKE_DELAY_MS + random() * SCHEDULE_JITTER_MS);
      return;
    }
    afterSleep = false;
    await tick();
  }

  // ---- тик ----

  /** Срок этого расписания уходит вперёд от текущего момента; исключение здесь только в журнал. */
  function moveDue(schedule: AgentSchedule): void {
    if (stopped || schedule.kind !== 'timer' || schedule.when === null) return;
    try {
      if (isDeepStrictEqual(store.get(schedule.id), schedule)) {
        store.update(schedule.id, { nextDueAt: nextDue(schedule.when, now()) });
      }
    } catch (error) {
      log(`agent scheduler: could not move the due time of schedule ${schedule.id}: ${message(error)}`);
    }
  }

  /** Узнаёт семейство провайдера и запоминает его; сбой только в журнал, прежняя запись остаётся. */
  async function lookupFamily(provider: string): Promise<string | null | undefined> {
    try {
      const family = await deps.family(provider);
      familyCache.set(provider, family);
      return family;
    } catch (error) {
      log(`agent scheduler: could not tell the family of provider ${provider}: ${message(error)}`);
      return undefined;
    }
  }

  function pauseArchived(schedule: AgentSchedule): boolean {
    if (schedule.state !== 'active' || schedule.workId === null || store.workStatus(schedule.projectPath, schedule.workId) !== 'archived') return false;
    pause(schedule, 'workspace-archived', schedule.name ?? schedule.agent);
    return true;
  }

  function pauseCard(schedule: AgentSchedule, reason: 'dispatch-failed' | 'needs-you'): void {
    if (schedule.state !== 'active' || pauseArchived(schedule)) return;
    const patch = { state: 'paused' as const, pauseReason: reason, failures: reason === 'dispatch-failed' ? 1 : schedule.failures };
    store.update(schedule.id, patch);
    safeChanged();
    safeNotify({ ...schedule, ...patch }, reason, schedule.name ?? schedule.agent);
  }

  function dispatchChanged(row: Pick<DispatchRow, 'trigger' | 'scheduleId' | 'state' | 'prompt'>): void {
    if (stopped || !row.scheduleId) return;
    if (row.trigger === 'rule:review' || row.trigger === 'rule:in-progress') {
      safeChanged();
      return;
    }
    if (row.trigger !== 'schedule') return;
    const schedule = store.get(row.scheduleId);
    if (!schedule) return;
    if (schedule.kind === 'timer' && schedule.state === 'active' && (row.state === 'failed' || row.state === 'needs-you')
      && row.prompt === scheduleFingerprint(schedule)) {
      pauseCard(schedule, row.state === 'failed' ? 'dispatch-failed' : 'needs-you');
      return;
    }
    safeChanged();
  }

  function recordSkip(schedule: AgentSchedule, reason: SkipReason): void {
    const last = runs.list({ scheduleId: schedule.id, limit: 1 })[0];
    const card = deps.cards.last(schedule.id);
    if (last === undefined || last.state !== 'skipped' || last.reason !== reason
      || (card !== undefined && card.createdAt >= last.createdAt)) runs.skip(runInput(schedule), reason);
  }

  function current(listed: AgentSchedule): AgentSchedule | null {
    const fresh = store.get(listed.id);
    return !stopped && fresh !== null && isDeepStrictEqual(scheduleRevision(fresh), scheduleRevision(listed)) ? fresh : null;
  }

  function admit(listed: AgentSchedule, agent: ParleyAgent | null, blocked: PauseReason | null, runNow: boolean, startedWhileWaiting: boolean) {
    // alive() может дописать конец запуска и поставить таймер на паузу. Читаем расписание после обеих проверок живости.
    const alive = runs.alive(listed.id);
    const cardAlive = deps.cards.alive(listed.id);
    const schedule = current(listed);
    if (schedule === null || schedule.when === null) return null;
    const workStatus = schedule.workId === null ? null : store.workStatus(schedule.projectPath, schedule.workId);
    const card = agent !== null && agent.mode !== 'reads';
    if (workStatus === 'archived') blocked = 'workspace-archived';
    else if (schedule.workId === null ? card : workStatus !== 'active') blocked = 'target-unavailable';
    const at = now();
    const decision = tickDecision({
      schedule, now: at, runNow, agentHash: agent?.hash ?? null, card, blocked,
      cardAlive: cardAlive || (card && startedWhileWaiting),
      alive: alive || (!card && startedWhileWaiting),
      spentMinutes: card ? 0 : runs.spentMinutes(at - RUN_SPENT_WINDOW_MS) + runs.reservedMinutes(),
      limits: deps.limits.get(schedule.provider),
      pressure: deps.pressure.current().level,
    });
    return { schedule, when: schedule.when, at, decision };
  }

  const skipText: Record<SkipReason, () => HostText> = {
    'previous-card-open': () => hostText('scheduleBusy'),
    'previous-run-alive': () => hostText('scheduleBusy'),
    memory: () => hostText('scheduleMemory'),
    'daily-budget': () => hostText('scheduleBudget'),
    'limit-near': () => hostText('scheduleLimitNear'),
  };

  function pauseText(reason: PauseReason | null): HostText {
    switch (reason) {
      case 'workspace-archived': return hostText('scheduleArchived');
      case 'session-unavailable': return hostText('scheduleSessionUnavailable');
      case 'resave-required': return hostText('scheduleResaveRequired');
      case 'target-unavailable': return hostText('scheduleTargetUnavailable');
      case 'agent-changed':
      case 'agent-missing': return hostText('scheduleEdited');
      case 'expired': return hostText('scheduleExpired');
      case 'dispatch-failed':
      case 'failures': return hostText('scheduleFailed');
      case 'needs-you':
      case 'needs-human': return hostText('scheduleNeedsAttention');
      case 'tool-escape': return hostText('scheduleToolEscape');
      default: return hostText('scheduleResume');
    }
  }

  function refuse(decision: Exclude<TickDecision, { kind: 'run' }>, schedule: AgentSchedule, text?: HostText | string): never {
    if (decision.kind === 'skip') throw new HostError('conflict', skipText[decision.reason]());
    throw new HostError('conflict', text ?? pauseText(decision.kind === 'pause' ? decision.reason : schedule.pauseReason));
  }

  function pause(schedule: AgentSchedule, reason: PauseReason, agentName: string): void {
    const patch = { state: 'paused' as const, pauseReason: reason };
    store.update(schedule.id, patch);
    safeChanged();
    safeNotify({ ...schedule, ...patch }, reason, agentName);
  }

  function reserveStart(id: string) {
    const starts = scheduleStarts.get(id) ?? { pending: 0, accepted: 0 };
    scheduleStarts.set(id, starts);
    starts.pending++;
    return { id, starts, accepted: starts.accepted };
  }

  type StartReservation = ReturnType<typeof reserveStart>;

  function releaseStart({ id, starts }: StartReservation): void {
    if (--starts.pending === 0) scheduleStarts.delete(id);
  }

  async function tryStartSchedule(
    listed: AgentSchedule, start: 'now' | 'countdown', { starts, accepted }: StartReservation,
  ): Promise<Result<'agents.runNow'> | undefined> {
    const manual = start === 'now';
    const parsed = await deps.readAgent(listed.agent);
    if (stopped) return;
    const agent = parsed?.status === 'valid' ? parsed.agent : null;
    // Смена режима файла на session тоже требует пересохранения, поэтому согласие проверяем до хеша и готовности провайдера.
    if (agent?.mode === 'session' && listed.sessionAccess !== 'full') {
      const schedule = current(listed);
      if (schedule === null) return;
      if (schedule.state === 'active') pause(schedule, 'resave-required', agent.name);
      if (manual) throw new HostError('conflict', hostText('scheduleResaveRequired'));
      return;
    }
    if (manual && listed.state !== 'active') throw new HostError('conflict', pauseText(listed.pauseReason));
    const readiness = !agent || agent.hash !== listed.agentHash ? null
      : !(AGENT_MODES_READY as readonly string[]).includes(agent.mode)
        ? { reason: 'target-unavailable' as const, text: hostText('agentModeNotReady') }
        : await deps.ready(listed, agent.mode);
    if (stopped) return;
    await lookupFamily(listed.provider);
    if (stopped) return;
    // Карточка берёт модель агента сама, в `delegate`; здесь — только для запуска Reads.
    const model = agent?.mode === 'reads' ? await deps.runModel(agent, listed.provider, listed.model) : null;
    if (stopped) return;

    const admitted = admit(listed, agent, readiness?.reason ?? null, manual, starts.accepted !== accepted);
    if (admitted === null) return;
    const { schedule, when, at, decision } = admitted;
    if (decision.kind === 'wait') {
      if (manual) refuse(decision, schedule);
      return;
    }
    if (decision.kind === 'pause') {
      // Провайдер не может запустить карточку: пауза называет только общий код, причину словами хранит запись пропуска.
      if (!manual && readiness?.reason === 'dispatch-failed' && decision.reason === readiness.reason) {
        runs.skip(runInput(schedule), 'provider-not-ready', typeof readiness.text === 'string' ? readiness.text : readiness.text.english);
      }
      pause(schedule, decision.reason, agent?.name ?? schedule.agent);
      if (manual) refuse(decision, schedule, decision.reason === readiness?.reason ? readiness.text : undefined);
      return;
    }
    // A tick claims its interval before starting any work. A click never changes the next due time.
    if (!manual) store.update(schedule.id, { nextDueAt: nextDue(when, at) });
    if (decision.kind === 'skip') {
      if (manual) refuse(decision, schedule);
      recordSkip(schedule, decision.reason);
      safeChanged();
      return;
    }
    if (agent === null) return;
    if (agent.mode === 'reads') {
      readRevisions.set(schedule.id, scheduleRevision(schedule));
      try {
        const run = runs.submit({ ...runInput(schedule), model });
        starts.accepted++;
        safeChanged();
        return { kind: 'run', runId: run.id };
      } catch (error) {
        readRevisions.delete(schedule.id);
        throw error;
      }
    }

    let refused = false;
    try {
      const result = await deps.cards.start({ ...schedule, mode: agent.mode }, agent.id, () => {
        // This also runs directly before the dispatch insert, with no await between the check and the write.
        const fresh = admit(schedule, agent, null, true, starts.accepted !== accepted);
        if (fresh?.decision.kind === 'run') return;
        refused = true;
        if (fresh === null) throw new HostError('conflict', hostText('scheduleEdited'));
        if (fresh.decision.kind === 'pause') pause(fresh.schedule, fresh.decision.reason, agent.name);
        if (!manual && fresh.decision.kind === 'skip') recordSkip(fresh.schedule, fresh.decision.reason);
        refuse(fresh.decision, fresh.schedule);
      }, start);
      starts.accepted++;
      safeChanged();
      return result;
    } catch (error) {
      const fresh = current(schedule);
      if (!manual && !refused && fresh !== null) pauseCard(fresh, 'dispatch-failed');
      if (manual) throw error;
      safeChanged();
    }
  }

  async function runNow(id: string, seen?: string | null): Promise<Result<'agents.runNow'>> {
    const schedule = store.get(id);
    if (schedule === null) throw new HostError('not_found', hostText('scheduleNotFound'));
    // Сверяется та самая запись, что уходит в запуск; её замену за время проверок поймает `current`.
    requireSeen(seen, scheduleSeen(schedule));
    if (schedule.kind !== 'timer') throw new HostError('bad_request', hostText('scheduleTimerOnly'));
    const reservation = reserveStart(id);
    try {
      const result = await tryStartSchedule(schedule, 'now', reservation);
      if (result === undefined) throw new HostError('conflict', hostText('scheduleEdited'));
      return result;
    } finally {
      releaseStart(reservation);
    }
  }

  async function step(reservation: StartReservation): Promise<void> {
    const { id } = reservation;
    const listed = store.get(id);
    if (listed === null || listed.kind !== 'timer') return;
    try {
      await tryStartSchedule(listed, 'countdown', reservation);
    } catch (error) {
      log(`agent scheduler: schedule ${id} failed in the tick: ${message(error)}`);
      moveDue(listed);
      if (!stopped) safeChanged();
    }
  }

  async function tick(): Promise<void> {
    if (ticking || stopped) return;
    ticking = true;
    const reservations: StartReservation[] = [];
    try {
      const at = now();
      const due = store
        .list()
        .filter((schedule) => schedule.state === 'active' && !pauseArchived(schedule)
          && schedule.kind === 'timer' && Date.parse(schedule.nextDueAt) <= at)
        .sort((a, b) => Date.parse(a.nextDueAt) - Date.parse(b.nextDueAt));
      // Клик по любому из этих таймеров может успеть запустить и завершить работу, пока тик ждёт первый.
      for (const schedule of due) reservations.push(reserveStart(schedule.id));
      for (const reservation of reservations) {
        if (stopped) break;
        await step(reservation);
      }
    } catch (error) {
      log(`agent scheduler: the tick failed: ${message(error)}`);
    } finally {
      for (const reservation of reservations) releaseStart(reservation);
      ticking = false;
      if (started && !stopped) arm(nextDelay());
    }
  }

  // ---- конец запуска ----

  /** Имя агента для уведомления; файла нет или он не читается — имя файла. */
  async function agentNameOf(schedule: AgentSchedule): Promise<string> {
    try {
      const parsed = await deps.readAgent(schedule.agent);
      return parsed !== null && parsed.status === 'valid' ? parsed.agent.name : schedule.agent;
    } catch {
      return schedule.agent;
    }
  }

  /** Запуски расписания в очереди или идущие. Запись, которая уже кончилась (в том числе та, что дала тревогу), не входит. */
  function aliveRunIds(scheduleId: string): string[] {
    try {
      return runs
        .list({ scheduleId, limit: 200 })
        .filter((run) => run.state === 'queued' || run.state === 'running')
        .map((run) => run.id);
    } catch (error) {
      log(`agent scheduler: could not list the runs of schedule ${scheduleId}: ${message(error)}`);
      return [];
    }
  }

  /** Одна отмена пачкой: очередь разбирается после всех отмен и не запускает отменяемую запись между ними. Ручные запуски сюда не попадают. */
  function cancelRuns(ids: string[]): void {
    if (stopped || ids.length === 0) return;
    try {
      runs.cancelMany(ids);
    } catch (error) {
      log(`agent scheduler: could not cancel the runs of the paused schedules: ${message(error)}`);
    }
  }

  /**
   * Тревога `tool-escape`: активные расписания того же семейства CLI, что у `provider`, встают на паузу без уведомления (кроме
   * `origin`, которое уже обработал вызывающий), а живые запуски всех этих расписаний (и самого `origin`, если оно есть) отменяются: на
   * этом CLI только что исполнился чужой код, и ничего его семейства само стартовать не должно. Пауза и сбор запусков — в одном
   * синхронном куске, без ожидания между ними; отмена — одним вызовом в конце. Если семейства всех расписаний уже известны (кэш тика),
   * весь разбор идёт без единого ожидания и очередь не успевает запустить следующую запись; иначе (провайдера не было в тике, `family()`
   * сбоил) идущие к тому времени запуски тоже отменяются. Семейство `provider` неизвестно (`null` или `family()` бросил) — на паузу встают
   * активные расписания с тем же `provider`, и у расписания с тревогой, и у ручного запуска. Возвращает поставленные на паузу расписания в порядке списка хранилища.
   */
  async function pauseFamily(provider: string, origin: AgentSchedule | null): Promise<AgentSchedule[]> {
    const doomed = origin === null ? [] : aliveRunIds(origin.id);
    const paused: AgentSchedule[] = [];
    try {
      let family: string | null;
      if (familyCache.has(provider)) family = familyCache.get(provider) ?? null;
      else {
        family = (await lookupFamily(provider)) ?? null;
        if (stopped) return paused;
      }
      // Семейство неизвестно: и у расписания с тревогой, и у ручного запуска пауза у активных расписаний с тем же провайдером (ниже), других не трогаем.
      for (const other of store.list()) {
        if (stopped) return paused;
        if ((origin !== null && other.id === origin.id) || other.state !== 'active') continue;
        if (family === null) {
          if (other.provider !== provider) continue;
        } else {
          let otherFamily: string | null;
          if (familyCache.has(other.provider)) otherFamily = familyCache.get(other.provider) ?? null;
          else {
            otherFamily = (await lookupFamily(other.provider)) ?? null;
            if (stopped) return paused;
          }
          if (otherFamily !== family) continue;
        }
        // Перечитываем: пока ждали семейство, расписание могли поставить на паузу или удалить.
        const fresh = store.get(other.id);
        if (fresh === null || fresh.state !== 'active' || fresh.provider !== other.provider) continue;
        store.update(fresh.id, { state: 'paused', pauseReason: 'tool-escape' });
        paused.push({ ...fresh, state: 'paused', pauseReason: 'tool-escape' });
        doomed.push(...aliveRunIds(fresh.id));
      }
      if (paused.length > 0) safeChanged();
    } finally {
      cancelRuns(doomed);
    }
    return paused;
  }

  /**
   * Тревога `tool-escape` у ручного запуска («Run now»): расписаний у него нет, но CLI тот же. Без этого следующий запуск по расписанию,
   * без человека, исполнил бы тот же хук и только тогда поставил семейство на паузу. Ставятся на паузу активные расписания семейства
   * `provider` запуска, их живые запуски отменяются; уведомление одно — за первое из них (порядок списка хранилища). Семейство провайдера
   * запуска неизвестно (`null` или `family()` бросил) — то же для активных расписаний с тем же провайдером, других не трогаем. Активных
   * расписаний семейства нет — ничего не пишется и не шлётся. Другие ручные запуски в очереди не отменяются никогда.
   */
  async function onManualEscape(run: AgentRun): Promise<void> {
    const paused = await pauseFamily(run.provider, null);
    const first = paused[0];
    if (first === undefined || stopped) return;
    const name = await agentNameOf(first);
    if (stopped) return;
    safeNotify(first, 'tool-escape', name);
  }

  async function onRunEnd(run: AgentRun): Promise<void> {
    if (stopped || run.state === 'queued' || run.state === 'running' || run.state === 'skipped') return;
    const escape = run.state === 'failed' && run.reason === 'tool-escape';
    if (run.scheduleId === null) {
      // Ручной запуск расписанию ничего не меняет, кроме одного исхода: тревога потока ставит на паузу семейство.
      if (escape) await onManualEscape(run);
      return;
    }
    const schedule = store.get(run.scheduleId);
    const revision = readRevisions.get(run.scheduleId);
    readRevisions.delete(run.scheduleId);
    if (schedule === null || !isDeepStrictEqual(revision, scheduleRevision(schedule))) {
      // Тревога относится к CLI запуска, даже если задание сменилось или расписание удалено.
      if (escape) await onManualEscape(run);
      return;
    }
    const outcome = afterRun(schedule, run);
    const alreadyPaused = schedule.state === 'paused';
    // На паузе: пишется только счётчик сбоев; причина и уведомление остаются прежними. Исключение — `tool-escape`.
    const pause = outcome.pause !== null && (!alreadyPaused || escape) ? outcome.pause : null;
    const patch: Partial<AgentSchedule> = {};
    if (outcome.failures !== schedule.failures) patch.failures = outcome.failures;
    if (pause !== null) {
      patch.state = 'paused';
      patch.pauseReason = pause;
    }
    if (Object.keys(patch).length === 0) return;
    store.update(schedule.id, patch);
    safeChanged();
    if (pause === null) return;
    if (escape) await pauseFamily(run.provider, schedule);
    if (stopped) return;
    const name = await agentNameOf(schedule);
    if (stopped) return;
    safeNotify({ ...schedule, ...patch }, pause, name);
  }

  function handleRunChanged(run: AgentRun): void {
    onRunEnd(run).catch((error: unknown) => log(`agent scheduler: the end of run ${run.id} was not applied: ${message(error)}`));
  }

  return {
    start() {
      if (started) return;
      started = true;
      stopped = false;
      afterSleep = false;
      lastFiredAt = now();
      unsubscribe = runs.onChanged(handleRunChanged);
      arm(random() * SCHEDULE_JITTER_MS);
    },
    stop() {
      stopped = true;
      started = false;
      afterSleep = false;
      if (timer !== null) clearTimeout(timer);
      timer = null;
      unsubscribe?.();
      unsubscribe = null;
      readRevisions.clear();
    },
    tick,
    runNow,
    dispatchChanged,
    rearm() {
      if (!started || stopped || ticking || afterSleep) return;
      const delay = nextDelay();
      if (timer === null || now() + delay < timerAt) arm(delay);
    },
  };
}
