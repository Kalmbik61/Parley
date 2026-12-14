/**
 * Массовые Sleep/Close сессий и Archive комнат (план 2026-11-30 «Discussion и массовые действия»,
 * §2.2–2.3, T8–T9): чистая часть без React — отбор целей из набора выбора, eligibility, замороженный
 * список, последовательное исполнение и исход серии. Меню выделения и подтверждения — `BatchActions.tsx`.
 *
 * Цели — только строки своего типа из набора (выбранная комната не даёт неявных целей-сессий, и
 * наоборот) и только в видимом порядке: порядок вызовов совпадает с экранным, как требует §2.3.
 * Eligibility повторяет одиночные пункты меню: Sleep — те же строки, что дают Stop
 * (`active`/`pending`), Close — любая не закрытая сессия, Archive — только неархивные комнаты.
 * Неподходящие строки в операцию не попадают: кнопка считает только цели, а не весь набор.
 */

import type { Room, WindowWorkEntry, WorkSession } from '@parley/core';
import { S } from '../../shared/strings.js';
import { roomAwaitsDecision } from '../attention/derive.js';
import { sessionRowLabel } from '../lib/participant.js';
import { agentsLeftWithoutRooms, isRoomArchived } from '../lib/room-archive.js';
import { workKey } from '../lib/tree-order.js';
import { selectionId, type SelectionItem } from './selection.js';

/** Действие панели над сессиями: Sleep — `sessions.stop`, Close — `sessions.close`. */
export type BatchSessionAction = 'sleep' | 'close';

/** Замороженная цель серии: ref для вызова моста и подпись для списка подтверждения и итога. */
export interface BatchTarget {
  ref: { projectPath: string; workId: string; sessionId: string };
  label: string;
  session: WorkSession;
}

/**
 * Цели из набора выбора в видимом порядке. Членство — по ключам `ids`, порядок — по `order`
 * (тот же видимый порядок, что у диапазонов Shift): порядок кликов на порядок вызовов не влияет.
 * Строки-комнаты и ключи без живой сессии в карте пропускаются.
 */
export function batchTargets(
  ids: readonly string[],
  order: readonly SelectionItem[],
  entries: readonly WindowWorkEntry[],
): BatchTarget[] {
  const wanted = new Set(ids);
  const byId = new Map<string, BatchTarget>();
  for (const entry of entries) {
    const key = workKey(entry.projectPath, entry.map.work.id);
    for (const session of entry.map.sessions) {
      byId.set(selectionId({ workKey: key, kind: 'session', id: session.id }), {
        ref: { projectPath: entry.projectPath, workId: entry.map.work.id, sessionId: session.id },
        label: sessionRowLabel(session.id, session.label),
        session,
      });
    }
  }
  const targets: BatchTarget[] = [];
  for (const item of order) {
    const id = selectionId(item);
    if (!wanted.has(id)) continue;
    const target = byId.get(id);
    if (target !== undefined) targets.push(target);
  }
  return targets;
}

/** Sleep — те же строки, что дают одиночный Stop (`SessionRowMenu.STOPPABLE`). */
const SLEEPABLE: ReadonlySet<WorkSession['lifecycle']> = new Set(['active', 'pending']);

/** Цели действия: Sleep — только `active`/`pending`, Close — только не закрытые. */
export function eligibleTargets(action: BatchSessionAction, targets: readonly BatchTarget[]): BatchTarget[] {
  return targets.filter((target) =>
    action === 'sleep' ? SLEEPABLE.has(target.session.lifecycle) : target.session.lifecycle !== 'closed',
  );
}

/** Замороженная цель Archive: комната набора с ref для `rooms.archive` и подписью для списка. */
export interface BatchRoomTarget {
  ref: { projectPath: string; workId: string; roomId: string };
  label: string;
  room: Room;
}

/**
 * Цели Archive из набора выбора в видимом порядке (§2.2): только неархивные комнаты — архивная
 * строка набора целью не становится и кнопку не наращивает. Строки-сессии пропускаются.
 */
export function batchRoomTargets(
  ids: readonly string[],
  order: readonly SelectionItem[],
  entries: readonly WindowWorkEntry[],
): BatchRoomTarget[] {
  const wanted = new Set(ids);
  const byId = new Map<string, BatchRoomTarget>();
  for (const entry of entries) {
    const key = workKey(entry.projectPath, entry.map.work.id);
    for (const room of entry.map.rooms) {
      if (isRoomArchived(room)) continue;
      byId.set(selectionId({ workKey: key, kind: 'room', id: room.id }), {
        ref: { projectPath: entry.projectPath, workId: entry.map.work.id, roomId: room.id },
        label: room.title === '' ? S.rooms.fallbackTitle : room.title,
        room,
      });
    }
  }
  const targets: BatchRoomTarget[] = [];
  for (const item of order) {
    const id = selectionId(item);
    if (!wanted.has(id)) continue;
    const target = byId.get(id);
    if (target !== undefined) targets.push(target);
  }
  return targets;
}

/** Сводка подтверждения Archive всего набора (§2.2); замораживается вместе со списком целей. */
export interface BatchArchivePreview {
  /** Комнаты набора с ждущим ответа решением: архивация его снимет. */
  decisions: number;
  /** Комнаты набора с живым планом (`active`/`completing`): архивация его отменит. */
  plans: number;
  /** Работающие сессии, которых архивация всего набора оставит без открытой комнаты: N флажка. */
  stops: WorkSession[];
}

/**
 * Превью Archive для замороженного списка целей. Число останавливаемых — union правило
 * `agentsLeftWithoutRooms` по всему набору (общая сессия считается один раз), суженное до
 * работающих, как `archiveStops` одиночной комнаты (`sort.ts`): спящую и закрытую останавливать
 * нечего. Живой план — тот же предикат, что у строки комнаты (`WorkCard`).
 */
export function archivePreview(entries: readonly WindowWorkEntry[], targets: readonly BatchRoomTarget[]): BatchArchivePreview {
  const preview: BatchArchivePreview = { decisions: 0, plans: 0, stops: [] };
  for (const entry of entries) {
    const rooms = targets
      .filter((target) => target.ref.projectPath === entry.projectPath && target.ref.workId === entry.map.work.id)
      .map((target) => target.room);
    if (rooms.length === 0) continue;
    preview.decisions += rooms.filter(roomAwaitsDecision).length;
    preview.plans += rooms.filter((room) =>
      (entry.map.plans ?? []).some((plan) => plan.roomId === room.id && (plan.status === 'active' || plan.status === 'completing')),
    ).length;
    preview.stops.push(...agentsLeftWithoutRooms(entry.map, rooms).filter((session) => session.lifecycle === 'active'));
  }
  return preview;
}

/** Отказ одного вызова серии: цель и ошибка моста (для журнала; итог считает только числа). */
export interface BatchFailure<T = BatchTarget> {
  target: T;
  error: unknown;
}

/** Исход серии: успешные и отказавшие цели. Транзакционности нет — это факт выполненного. */
export interface BatchOutcome<T = BatchTarget> {
  succeeded: T[];
  failed: BatchFailure<T>[];
}

/**
 * Последовательное исполнение замороженного списка (§2.3): один вызов за раз, в порядке списка.
 * Отказ одного не останавливает остальные и не откатывает предыдущие; успешные не повторяются,
 * автоматического retry нет. Остановки серии изнутри нет: подтверждённая конечная последовательность
 * завершается целиком. Для Archive последовательность обязательна: следующий `rooms.archive` видит
 * карту уже с архивированной предыдущей комнатой и корректно находит осиротевшие сессии.
 */
export async function runBatch<T>(targets: readonly T[], call: (target: T) => Promise<unknown>): Promise<BatchOutcome<T>> {
  const outcome: BatchOutcome<T> = { succeeded: [], failed: [] };
  for (const target of targets) {
    try {
      await call(target);
      outcome.succeeded.push(target);
    } catch (error) {
      outcome.failed.push({ target, error });
    }
  }
  return outcome;
}
