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
import type { DispatchRow, MemoryPressure, ParsedAgent } from '@parley/core';
import type { LimitsService } from '../limits/limits-service.js';
import { afterRun, nextDue, sessionTimingAllowed, tickDecision, type AgentSchedule, type PauseReason, type SkipReason } from './schedule-rules.js';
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
  dispatchChanged(row: Pick<DispatchRow, 'trigger' | 'scheduleId' | 'state'>): void;
  /** Расписания изменились: таймер пересчитывается, если срок стал ближе. */
  rearm(): void;
}

export interface SchedulerDeps {
  store: ScheduleStore;
  runs: AgentRuns;
  cards: {
    ready(provider: string, mode: 'session' | 'own'): Promise<boolean>;
    alive(scheduleId: string): boolean;
    start(schedule: AgentSchedule, agentId: string, beforeInsert: () => void): Promise<unknown>;
  };
  readAgent(stem: string): Promise<ParsedAgent | null>;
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
      store.update(schedule.id, { nextDueAt: nextDue(schedule.when, now()) });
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
    const reason = 'workspace-archived';
    store.update(schedule.id, { state: 'paused', pauseReason: reason });
    safeChanged();
    safeNotify({ ...schedule, state: 'paused', pauseReason: reason }, reason, schedule.name ?? schedule.agent);
    return true;
  }

  function pauseCard(schedule: AgentSchedule, reason: 'dispatch-failed' | 'needs-you'): void {
    if (schedule.state !== 'active' || pauseArchived(schedule)) return;
    const patch = { state: 'paused' as const, pauseReason: reason, failures: reason === 'dispatch-failed' ? 1 : schedule.failures };
    store.update(schedule.id, patch);
    safeChanged();
    safeNotify({ ...schedule, ...patch }, reason, schedule.name ?? schedule.agent);
  }

  function dispatchChanged(row: Pick<DispatchRow, 'trigger' | 'scheduleId' | 'state'>): void {
    if (stopped || !row.scheduleId) return;
    if (row.trigger === 'rule:review' || row.trigger === 'rule:in-progress') {
      safeChanged();
      return;
    }
    if (row.trigger !== 'schedule') return;
    const schedule = store.get(row.scheduleId);
    if (!schedule) return;
    if (schedule.state === 'active' && (row.state === 'failed' || row.state === 'needs-you')) {
      pauseCard(schedule, row.state === 'failed' ? 'dispatch-failed' : 'needs-you');
      return;
    }
    safeChanged();
  }

  function recordSkip(schedule: AgentSchedule, reason: SkipReason): void {
    const last = runs.list({ scheduleId: schedule.id, limit: 1 })[0];
    if (last === undefined || last.state !== 'skipped' || last.reason !== reason) runs.skip(runInput(schedule), reason);
  }

  async function step(id: string): Promise<void> {
    const listed = store.get(id);
    if (listed === null || listed.kind !== 'timer') return;
    let wrote = false;
    try {
      const parsed = await deps.readAgent(listed.agent);
      if (stopped) return;
      await lookupFamily(listed.provider);
      if (stopped) return;
      // Всё, что может записать конец запуска и выпустить событие, читается ДО последнего чтения расписания: `alive()` дописывает
      // несохранённые концы, и слушатель может поставить это расписание на паузу (тревога `tool-escape`). Решение принимается по снимку
      // после них, а не по `active`, который был до.
      const agent = parsed?.status === 'valid' ? parsed.agent : null;
      const card = agent !== null && agent.mode !== 'reads';
      const ready = agent !== null && agent.mode !== 'reads' && (AGENT_MODES_READY as readonly string[]).includes(agent.mode)
        && await deps.cards.ready(listed.provider, agent.mode).catch(() => false);
      if (stopped) return;
      const alive = !card && runs.alive(listed.id);
      const schedule = store.get(id);
      if (schedule === null || schedule.kind !== 'timer' || schedule.when === null || !isDeepStrictEqual(schedule, listed) || pauseArchived(schedule)) return;
      const agentHash = agent?.hash ?? null;
      const agentName = agent?.name ?? schedule.agent;
      const at = now();
      const decision = tickDecision({
        schedule,
        now: at,
        agentHash,
        alive,
        ...(card && { card: {
          eligible: ready && schedule.workId !== null && sessionTimingAllowed(schedule.when, schedule.startWithoutMe),
          alive: deps.cards.alive(schedule.id),
        } }),
        // Начатое за окно плюс обещанное: ждущие запуски целиком и идущие по остатку предела. Иначе много расписаний со сроком в одном
        // тике прошли бы предел все разом, а запуск, идущий минуту из десяти, считался бы за минуту.
        spentMinutes: card ? 0 : runs.spentMinutes(at - RUN_SPENT_WINDOW_MS) + runs.reservedMinutes(),
        limits: deps.limits.get(schedule.provider),
        pressure: deps.pressure.current().level,
      });
      switch (decision.kind) {
        case 'wait':
          return;
        case 'pause': {
          const paused: AgentSchedule = { ...schedule, state: 'paused', pauseReason: decision.reason };
          store.update(schedule.id, { state: 'paused', pauseReason: decision.reason });
          wrote = true;
          safeChanged();
          safeNotify(paused, decision.reason, agentName);
          return;
        }
        case 'skip': {
          // Срок уходит вперёд раньше всего, что может упасть дальше: исключение не заставит расписание сработать снова через минуту.
          store.update(schedule.id, { nextDueAt: nextDue(schedule.when, at) });
          wrote = true;
          // Серия одинаковых пропусков пишется один раз: иначе 96 пропусков в сутки вытеснят настоящие запуски из списка.
          recordSkip(schedule, decision.reason);
          safeChanged();
          return;
        }
        case 'run': {
          store.update(schedule.id, { nextDueAt: nextDue(schedule.when, at) });
          wrote = true;
          if (card && agent) {
            // Снимок после переноса срока: пауза, правка или удаление во время создания карточки отменяют запись диспетчера.
            const claimed = store.get(id);
            const current = () => !stopped && claimed !== null && isDeepStrictEqual(store.get(id), claimed);
            let previousCardOpen = false;
            try {
              await deps.cards.start(schedule, agent.id, () => {
                if (!current() || pauseArchived(schedule)) throw new Error('Schedule changed during dispatch');
                previousCardOpen = deps.cards.alive(id);
                if (previousCardOpen) throw new Error('Previous scheduled card is open');
              });
            } catch {
              if (!current()) return;
              if (previousCardOpen) recordSkip(schedule, 'previous-card-open');
              else {
                pauseCard(schedule, 'dispatch-failed');
                return;
              }
            }
          } else {
            runs.submit(runInput(schedule));
          }
          safeChanged();
          return;
        }
      }
    } catch (error) {
      log(`agent scheduler: schedule ${id} failed in the tick: ${message(error)}`);
      // Срок мог не успеть сдвинуться (упало чтение файла агента, очередь, база): сдвигаем, чтобы тик не повторялся каждую минуту.
      if (!wrote) moveDue(listed);
      if (!stopped) safeChanged();
    }
  }

  async function tick(): Promise<void> {
    if (ticking || stopped) return;
    ticking = true;
    try {
      const at = now();
      const due = store
        .list()
        .filter((schedule) => schedule.state === 'active' && !pauseArchived(schedule)
          && schedule.kind === 'timer' && Date.parse(schedule.nextDueAt) <= at)
        .sort((a, b) => Date.parse(a.nextDueAt) - Date.parse(b.nextDueAt));
      for (const schedule of due) {
        if (stopped) break;
        await step(schedule.id);
      }
    } catch (error) {
      log(`agent scheduler: the tick failed: ${message(error)}`);
    } finally {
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
        if (fresh === null || fresh.state !== 'active') continue;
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
    if (stopped || run.state === 'queued' || run.state === 'running') return;
    if (run.scheduleId === null) {
      // Ручной запуск расписанию ничего не меняет, кроме одного исхода: тревога потока ставит на паузу семейство.
      if (run.state === 'failed' && run.reason === 'tool-escape') await onManualEscape(run);
      return;
    }
    const schedule = store.get(run.scheduleId);
    if (schedule === null) return; // расписание удалено: запись запуска осталась, расписанию нечего менять
    const outcome = afterRun(schedule, run);
    const alreadyPaused = schedule.state === 'paused';
    const escape = outcome.pause === 'tool-escape';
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
    if (escape) await pauseFamily(schedule.provider, schedule);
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
    },
    tick,
    dispatchChanged,
    rearm() {
      if (!started || stopped || ticking || afterSleep) return;
      const delay = nextDelay();
      if (timer === null || now() + delay < timerAt) arm(delay);
    },
  };
}
