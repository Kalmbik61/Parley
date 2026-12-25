/**
 * Допуск к переводу бэклога (этап 5, задача 5.3е.1): барьер, который закрывает проект для новых операций, запусков и
 * пробуждений, дожидается начатых и проверяет, что проекту ничего не мешает. Само переключение — задача 5.3з.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { ALIVE_STATES, SharedStateError, isSettledIntent, readMap, readTaskProject, readWorksIndex, runningTransfers, sharedProjectPaths, withSharedProjectLock, workDb } from '@parley/core';
import type { DispatchRow, SharedProjectPaths, TaskTransfer, WorkMap } from '@parley/core';
import type { SessionRef } from '@parley/protocol';
import type { DispatchStore } from '../board/dispatch-store.js';
import type { AnyHandler } from '../context.js';
import { HostError } from '../errors.js';
import { hostText } from '../host-text.js';
import type { PtyManager } from '../pty/pty-manager.js';
import { CARD_READS } from './task-access.js';

export type TaskBlockerCode =
  /** Начатые операции не закончились за отведённое время. */
  | 'operations-active'
  | 'session-live' | 'launch-queued' | 'dispatch-active' | 'plan-active' | 'plan-intent'
  /** Карту работы не прочитать или папку работы не сопоставить с проектом: что в ней, неизвестно. */
  | 'map-unreadable'
  /** Не закончен прежний перевод либо проект уже за другим барьером. */
  | 'transfer-running'
  | 'lock-busy';
export interface TaskBlocker {
  code: TaskBlockerCode; projectPath: string;
  workId?: string; sessionId?: string; number?: string; planId?: string;
}
export type TaskAdmission<T> = { state: 'blocked'; blockers: TaskBlocker[] } | { state: 'done'; result: T };

export interface TaskGate {
  /** Операция целиком, от входа до последнего шага, над всеми её проектами. За барьером — отказ. */
  run<T>(projectPaths: readonly string[], body: () => Promise<T>): Promise<T>;
  /** Последняя проверка перед действием, которого нельзя отменить: старт процесса, запись очереди. */
  assertOpen(projectPath: string): void;
  /**
   * Барьер вокруг `body`: вход закрыт, начатое закончено, помех нет. Снимается вместе с концом `body`, кроме случая, когда
   * перевод остался незаконченным: до его конца или отмены старый процесс мог бы писать в файлы проекта, который ещё в базе.
   */
  barrier<T>(projectPaths: readonly string[], body: () => Promise<T>): Promise<TaskAdmission<T>>;
  /** Допуск к переводу в базу: барьер, затем замки общих путей в одном порядке и вторая проверка под ними. */
  admit<T>(projectPaths: readonly string[], body: (locked: SharedProjectPaths[]) => Promise<T>): Promise<TaskAdmission<T>>;
  /** Что мешает прямо сейчас; ничего не закрывает. Пути — общие. */
  blockers(projectPaths: readonly string[]): Promise<TaskBlocker[]>;
  /** Старт хоста: проекты, чей перевод оборвался вместе с прежним хостом, сразу за барьером. */
  holdRunning(): Promise<void>;
}

export interface TaskGateDeps {
  /**
   * Держит ли этот процесс замок хоста своего дома. Барьер и учёт операций живут в памяти одного процесса и не видят
   * запусков другого: вторая копия хоста на том же доме невозможна только благодаря замку, поэтому без него перевода нет.
   */
  holdsHostLock(): Promise<boolean>;
  /** Сессии с живым процессом у этого хоста; остальных показывает карта. */
  liveSessions(): SessionRef[];
  /** Запуск сессии идёт, процесса ещё нет. */
  starting(ref: SessionRef): boolean;
  /** Живые записи диспетчера: очередь, запуск, захват. */
  dispatches(): Pick<DispatchRow, 'cardProjectPath' | 'workProjectPath' | 'cardId'>[];
  waitMs?: number;
  lockTimeoutMs?: number;
}

interface Barrier {
  targets: ReadonlySet<string>;
  /** Пути, про которые доказано, что они чужие. Неизвестный путь считается своим. */
  others: Set<string>;
  /** Перевод не закончен: барьер пережил свою операцию. */
  held: boolean;
}
/** Начатая операция: её вложенные шаги барьер не останавливает, иначе она оборвалась бы на полпути. */
interface Operation { paths: ReadonlySet<string>; finished: boolean }
class NotAdmitted extends Error {
  constructor(readonly blockers: TaskBlocker[]) { super('not admitted'); }
}

const WAIT_MS = 15_000;
const moving = (): HostError => new HostError('conflict', hostText('taskProjectMoving'), { code: 'task-project-moving' });

/** Общий путь проекта; `null` — папки нет или её не разобрать. */
async function sharedPathOf(projectPath: string): Promise<string | null> {
  try { return (await sharedProjectPaths(projectPath)).context.projectPath; } catch { return null; }
}
const pathOf = (transfer: TaskTransfer): string => readTaskProject(workDb(), transfer.projectId).path;
const isRunning = (projectPath: string): boolean => runningTransfers(workDb()).some((transfer) => pathOf(transfer) === projectPath);

export function createTaskGate(deps: TaskGateDeps): TaskGate {
  const active = new Map<string, number>();
  const barriers = new Set<Barrier>();
  const idle: (() => void)[] = [];
  const current = new AsyncLocalStorage<Operation>();
  // Таймер, заведённый внутри операции, унаследовал бы её право: после конца операции оно не действует.
  const inside = (projectPath: string): boolean => { const own = current.getStore(); return own !== undefined && !own.finished && own.paths.has(projectPath); };

  const closedFor = (projectPath: string): Barrier | undefined => [...barriers].find((barrier) => !barrier.others.has(projectPath));
  /** Чужой путь, встреченный впервые, запоминается, чтобы барьер одного проекта не держал остальные. */
  async function learn(projectPath: string, barrier: Barrier): Promise<void> {
    const shared = await sharedPathOf(projectPath);
    if (shared !== null && !barrier.targets.has(shared)) barrier.others.add(projectPath);
  }

  /** Ждёт конца начатых операций; `false` — срок вышел. Неизвестные пути по дороге сопоставляются. */
  async function drained(barrier: Barrier): Promise<boolean> {
    const deadline = Date.now() + (deps.waitMs ?? WAIT_MS);
    for (;;) {
      for (const projectPath of active.keys()) if (!barrier.others.has(projectPath)) await learn(projectPath, barrier);
      if (![...active.keys()].some((projectPath) => !barrier.others.has(projectPath))) return true;
      const left = deadline - Date.now();
      if (left <= 0) return false;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, left);
        idle.push(() => { clearTimeout(timer); resolve(); });
      });
    }
  }

  async function blockers(targets: ReadonlySet<string>): Promise<TaskBlocker[]> {
    const found: TaskBlocker[] = [];
    const shared = new Map<string, string | null>();
    /** Проект из числа переводимых, к которому относится путь. Неразобранный путь остаётся сам по себе: он может быть своим. */
    const own = async (projectPath: string): Promise<string | null> => {
      if (!shared.has(projectPath)) shared.set(projectPath, await sharedPathOf(projectPath));
      const known = shared.get(projectPath)!;
      return known === null ? projectPath : targets.has(known) ? known : null;
    };
    const { works } = await readWorksIndex();
    for (const { id: workId, projectPath: at } of works) {
      const projectPath = await own(at);
      if (projectPath === null) continue;
      let map: WorkMap;
      try { map = await readMap(at, workId); } catch { found.push({ code: 'map-unreadable', projectPath, workId }); continue; }
      for (const session of map.sessions) {
        const where = { projectPath, workId, sessionId: session.id };
        // Карта знает и процессы без терминала этого хоста, и те, что пережили прежний хост.
        if (session.lifecycle === 'active' || deps.starting({ projectPath: at, workId, sessionId: session.id })) found.push({ code: 'session-live', ...where });
        else if (session.queued != null && session.lifecycle !== 'closed') found.push({ code: 'launch-queued', ...where });
      }
      // Карточки идущего плана резервирует его приём: у плана, принятого при другом хранилище, резерва здесь не будет.
      for (const plan of map.plans ?? []) {
        if (plan.status === 'active' || plan.status === 'completing') found.push(...plan.backlog.map((number): TaskBlocker => ({ code: 'plan-active', projectPath, workId, number, planId: plan.id })));
      }
      // Намерение плана помнит версию файла: в базе она не совпадёт никогда.
      for (const intent of map.planBacklogIntents ?? []) {
        if (!isSettledIntent(intent)) found.push({ code: 'plan-intent', projectPath, workId, number: intent.backlogId, planId: intent.planId });
      }
    }
    for (const ref of deps.liveSessions()) {
      const projectPath = await own(ref.projectPath);
      if (projectPath !== null && !found.some((row) => row.sessionId === ref.sessionId && row.workId === ref.workId && row.projectPath === projectPath)) {
        found.push({ code: 'session-live', projectPath, workId: ref.workId, sessionId: ref.sessionId });
      }
    }
    for (const row of deps.dispatches()) {
      const projectPath = await own(row.cardProjectPath) ?? await own(row.workProjectPath);
      if (projectPath !== null) found.push({ code: 'dispatch-active', projectPath, number: row.cardId });
    }
    return found;
  }
  async function requireClear(targets: ReadonlySet<string>): Promise<void> {
    const found = await blockers(targets);
    if (found.length > 0) throw new NotAdmitted(found);
  }

  const workPaths = async (): Promise<string[]> => [...new Set((await readWorksIndex()).works.map((row) => row.projectPath))];
  async function close(targets: ReadonlySet<string>): Promise<Barrier> {
    const barrier: Barrier = { targets, others: new Set(), held: false };
    // Пути сопоставляются до закрытия: иначе барьер на миг остановил бы все проекты.
    for (const projectPath of await workPaths()) await learn(projectPath, barrier);
    if ([...barriers].some((other) => [...targets].some((target) => other.targets.has(target)))) {
      throw new NotAdmitted([...targets].map((projectPath) => ({ code: 'transfer-running', projectPath })));
    }
    barriers.add(barrier);
    return barrier;
  }
  function open(barrier: Barrier): void {
    // Не удалось спросить базу — барьер остаётся.
    barrier.held = true;
    barrier.held = [...barrier.targets].some(isRunning);
    if (!barrier.held) barriers.delete(barrier);
  }

  async function closed<T>(projectPaths: readonly string[], body: () => Promise<T>): Promise<TaskAdmission<T>> {
    if (!await deps.holdsHostLock()) throw new HostError('conflict', hostText('taskMoveWithoutLock'), { code: 'host-lock-lost' });
    const targets = new Set(await Promise.all(projectPaths.map(async (projectPath) => (await sharedProjectPaths(projectPath)).context.projectPath)));
    // Барьер незаконченного перевода переходит к тому, кто пришёл её закончить.
    const kept = [...barriers].find((row) => row.held && [...targets].every((target) => row.targets.has(target)));
    try {
      if (!kept) await requireClear(targets);
      const mine = kept ?? await close(targets);
      mine.held = false;
      try {
        if (!await drained(mine)) throw new NotAdmitted([...targets].map((projectPath) => ({ code: 'operations-active', projectPath })));
        // Удержанный барьер стоит с допуска: нового за ним появиться не могло, а карты могли остаться от прежнего хоста.
        if (!kept) await requireClear(targets);
        return { state: 'done', result: await body() };
      } finally {
        open(mine);
      }
    } catch (error) {
      if (error instanceof NotAdmitted) return { state: 'blocked', blockers: error.blockers };
      throw error;
    }
  }

  return {
    async run(projectPaths, body) {
      if (projectPaths.every(inside)) return body();
      for (const projectPath of projectPaths) {
        for (let known: Barrier | undefined; (known = closedFor(projectPath)) !== undefined;) {
          await learn(projectPath, known);
          if (!known.others.has(projectPath) && barriers.has(known)) throw moving();
        }
      }
      // Пока сопоставлялся последний путь, барьер мог встать перед первым. Дальше до учёта ожиданий нет.
      if (projectPaths.some((projectPath) => closedFor(projectPath) !== undefined)) throw moving();
      for (const projectPath of projectPaths) active.set(projectPath, (active.get(projectPath) ?? 0) + 1);
      const operation: Operation = { paths: new Set(projectPaths), finished: false };
      try {
        return await current.run(operation, body);
      } finally {
        operation.finished = true;
        for (const projectPath of projectPaths) {
          const left = active.get(projectPath)! - 1;
          if (left === 0) active.delete(projectPath); else active.set(projectPath, left);
        }
        idle.splice(0).forEach((wake) => wake());
      }
    },
    assertOpen(projectPath) { if (!inside(projectPath) && closedFor(projectPath) !== undefined) throw moving(); },
    barrier: closed,
    async blockers(projectPaths) {
      const targets = new Set(projectPaths);
      const taken = projectPaths.filter((projectPath) => [...barriers].some((other) => other.targets.has(projectPath)));
      return [...taken.map((projectPath): TaskBlocker => ({ code: 'transfer-running', projectPath })), ...await blockers(targets)];
    },
    async admit<T>(projectPaths: readonly string[], body: (locked: SharedProjectPaths[]) => Promise<T>) {
      const locked = (await Promise.all(projectPaths.map((projectPath) => sharedProjectPaths(projectPath))))
        .filter((paths, index, all) => all.findIndex((other) => other.context.projectPath === paths.context.projectPath) === index)
        // Один порядок у всех, кому нужно несколько замков: встречные переводы не ждут друг друга вечно.
        .sort((a, b) => (a.context.projectPath < b.context.projectPath ? -1 : 1));
      const targets = new Set(locked.map((paths) => paths.context.projectPath));
      const underLocks = async (rest: readonly SharedProjectPaths[]): Promise<T> => {
        const [next, ...others] = rest;
        if (next !== undefined) return withSharedProjectLock(next, () => underLocks(others), deps.lockTimeoutMs === undefined ? {} : { lockTimeoutMs: deps.lockTimeoutMs });
        await requireClear(targets);
        const exporting = [...targets].filter(isRunning);
        if (exporting.length > 0) throw new NotAdmitted(exporting.map((projectPath) => ({ code: 'transfer-running', projectPath })));
        return body(locked);
      };
      return closed([...targets], async () => {
        try { return await underLocks(locked); } catch (error) {
          if (error instanceof SharedStateError && error.code === 'backlog-lock-timeout') throw new NotAdmitted([...targets].map((projectPath) => ({ code: 'lock-busy', projectPath })));
          throw error;
        }
      });
    },
    async holdRunning() {
      for (const projectPath of new Set(runningTransfers(workDb()).map(pathOf))) {
        const held: Barrier = { targets: new Set([projectPath]), others: new Set(), held: true };
        barriers.add(held);
        for (const known of await workPaths()) await learn(known, held);
      }
    },
  };
}

/** Живые записи диспетчера для проверки помех. */
export const aliveDispatches = (store: Pick<DispatchStore, 'listByState'>): DispatchRow[] => store.listByState([...ALIVE_STATES]);

/** Последний рубеж запусков и пробуждений: процесс сессии стартует только здесь, и между проверкой и стартом нет ожиданий. */
export function gatedPty(pty: PtyManager, gate: Pick<TaskGate, 'assertOpen'>): PtyManager {
  return { ...pty, start(ref, launch, size) { gate.assertOpen(ref.projectPath); return pty.start(ref, launch, size); } };
}
/** То же для очереди диспетчера: новая запись и возврат завершённой в очередь. */
export function gatedDispatchStore(store: DispatchStore, gate: Pick<TaskGate, 'assertOpen' | 'run'>): DispatchStore {
  return {
    ...store,
    // `enqueue` хранилища вставляет через `this.insert`, поэтому проверка выполняется и внутри его транзакции.
    insert(row) { gate.assertOpen(row.cardProjectPath); gate.assertOpen(row.workProjectPath); return store.insert(row); },
    requeue(row, patch) { return gate.run([row.cardProjectPath, row.workProjectPath], () => store.requeue(row, patch)); },
  };
}

interface CardParams {
  projectPath?: string; toProjectPath?: string; workProjectPath?: string; target?: { projectPath?: string };
  projectId?: string; toProjectId?: string; rowId?: string; id?: string;
}
const CARD_GROUPS = /^(?:backlog|tasks|board\.dispatch)\./;
/** Запуск агента из окна сам создаёт карточку. */
const AGENT_STARTS: ReadonlySet<string> = new Set(['agents.runNow', 'agents.runScheduleNow']);
/** Сам перевод ставит барьер: посчитанный операцией, он ждал бы своего конца. */
const TRANSITIONS: ReadonlySet<string> = new Set(['tasks.transition.check', 'tasks.transition.run']);
export const changesCards = (method: string): boolean => (CARD_GROUPS.test(method) && !CARD_READS.has(method) && !TRANSITIONS.has(method)) || AGENT_STARTS.has(method);

/**
 * Каждый метод окна, который меняет карточки, считается операцией своих проектов целиком. Проект, который не удалось
 * назвать, даёт пустой путь: он ничей, и барьер любого проекта его останавливает.
 */
export function gatedMethods<T extends Partial<Record<string, AnyHandler>>>(methods: T, gate: Pick<TaskGate, 'run'>, find: {
  dispatch(rowId: string): Pick<DispatchRow, 'cardProjectPath' | 'workProjectPath'> | null;
  schedule(id: string): { projectPath: string } | null;
}): T {
  const pathsOf = (method: string, params: CardParams): string[] => {
    const row = params.rowId === undefined ? null : find.dispatch(params.rowId);
    const byId = [params.projectId, params.toProjectId].filter((id) => id !== undefined)
      .map((id) => workDb().prepare('SELECT path FROM task_projects WHERE id = ?').get(id)?.['path'] as string | undefined);
    const paths = [params.projectPath, params.toProjectPath, params.workProjectPath, params.target?.projectPath, ...byId,
      row?.cardProjectPath, row?.workProjectPath,
      method === 'agents.runScheduleNow' && params.id !== undefined ? find.schedule(params.id)?.projectPath : undefined]
      .filter((projectPath) => projectPath !== undefined);
    return paths.length === 0 ? [''] : [...new Set(paths)];
  };
  return Object.fromEntries(Object.entries(methods).map(([method, handler]) => [method, handler === undefined || !changesCards(method) ? handler
    : (params: never, request: never) => gate.run(pathsOf(method, params as CardParams), async () => handler(params, request))])) as T;
}
