/**
 * Перенос задачи по доске (спецификация 2026-12-25, §3): чистые функции. Что разрешено, что для этого нужно и какое
 * место получит карточка. Остановку запуска, отзыв карточки и письма выполняет слой команд, он же сверяет версии.
 */
import type { TaskCloseKind, TaskColumn } from './task-model.js';

export interface TaskMoveState {
  from: TaskColumn;
  /** Действующее назначение: `exclusive` — выделенный под задачу запуск, иначе общая сессия или комната. */
  owner: { exclusive: boolean } | null;
  /** Есть сдача агента. */
  submitted: boolean;
  /** Агенты работали, и этот результат не принят. */
  unaccepted: boolean;
  analysis: boolean;
  /** Команда до старта: Оркестратор читает запрос или предложение готово. */
  proposal: 'parsing' | 'ready' | null;
  /** У колонки In progress есть правило запуска. */
  rule: boolean;
}

/** Что команда обязана получить или сделать вместе с переносом. */
export type TaskMoveRequirement =
  | 'confirm' | 'stop-run' | 'withdraw' | 'accept' | 'return-note' | 'start-proposal' | 'start-rule';
/** Что окно может предложить; сам перенос этого не запускает. */
export type TaskMoveOffer = 'continue' | 'implement';

export type TaskMoveDecision =
  | { allowed: false; reason: 'parsing' | 'submit-required' }
  | { allowed: true; requires: TaskMoveRequirement[]; offers: TaskMoveOffer[]; closeAs: TaskCloseKind | null };

export function decideTaskMove(state: TaskMoveState, to: TaskColumn): TaskMoveDecision {
  const { from, owner, submitted, unaccepted, analysis, proposal, rule } = state;
  const requires: TaskMoveRequirement[] = [];
  const offers: TaskMoveOffer[] = [];
  let closeAs: TaskCloseKind | null = null;
  const done = (): TaskMoveDecision => ({ allowed: true, requires, offers, closeAs });
  if (from === to) return done();
  if (proposal === 'parsing') return { allowed: false, reason: 'parsing' };
  // В Review работу агентов переводит сдача, а не человек — и после того, как назначение снято.
  if (to === 'review' && (owner || submitted || unaccepted)) return { allowed: false, reason: 'submit-required' };

  const accept = from === 'review' && to === 'done' && submitted && unaccepted && !analysis;
  /** Выводы прочитаны: останавливать некого и спрашивать не о чем. */
  const read = from === 'review' && to === 'done' && submitted && analysis;
  const rework = to === 'in-progress' && (from === 'review' || from === 'done');
  const returned = rework && submitted && !analysis;

  if (to === 'done') {
    closeAs = accept ? 'accepted' : analysis && submitted ? 'analysis' : unaccepted && !analysis ? 'unaccepted' : 'manual';
    if (accept) requires.push('accept');
  }
  if (returned) requires.push('return-note');
  if (rework && analysis && submitted) offers.push('implement');
  if (rework && !submitted && unaccepted) offers.push('continue');

  // Accept и Return сами решают судьбу назначения; остальные уходы из работы останавливают его после подтверждения.
  if (owner && !accept && !read && !returned && (to === 'backlog' || to === 'done')) {
    requires.push('confirm', owner.exclusive ? 'stop-run' : 'withdraw');
  } else if (from === 'review' && to === 'backlog' && submitted) {
    requires.push('confirm');
  }

  if (from === 'backlog' && to === 'in-progress' && !owner) {
    if (proposal === 'ready') requires.push('start-proposal');
    else if (rule) requires.push('start-rule');
  }
  return done();
}

export const TASK_POSITION_GAP = 1024;

export interface TaskSlot { id: string; position: number }
export interface TaskPlacement {
  position: number;
  /** Новые позиции остальных карточек колонки, если промежуток кончился; иначе пусто. */
  renumbered: TaskSlot[];
}

/**
 * Место в колонке между соседями: `previousId` окажется выше, `nextId` — ниже. null — соседи не соответствуют колонке
 * (чужие, не рядом, сама задача, соседей нет у непустой колонки): порядок у клиента устарел.
 */
export function placeTask(column: readonly TaskSlot[], taskId: string, previousId?: string, nextId?: string): TaskPlacement | null {
  const current = column.find(slot => slot.id === taskId);
  const others = column.filter(slot => slot.id !== taskId).sort((a, b) => a.position - b.position);
  const at = previousId === undefined ? 0 : others.findIndex(slot => slot.id === previousId) + 1;
  if (previousId !== undefined && at === 0) return null;
  if (others[at]?.id !== nextId) return null;
  const low = others[at - 1]?.position;
  const high = others[at]?.position;
  // Карточка уже стоит здесь: позицию не трогаем.
  if (current && (low === undefined || current.position > low) && (high === undefined || current.position < high)) {
    return { position: current.position, renumbered: [] };
  }
  if (low === undefined) return { position: high === undefined ? TASK_POSITION_GAP : high - TASK_POSITION_GAP, renumbered: [] };
  if (high === undefined) return { position: low + TASK_POSITION_GAP, renumbered: [] };
  if (high - low > 1) return { position: Math.floor((low + high) / 2), renumbered: [] };
  const slot = (index: number): number => (index + 1) * TASK_POSITION_GAP;
  return {
    position: slot(at),
    renumbered: others.map((item, index) => ({ id: item.id, position: slot(index < at ? index : index + 1) })),
  };
}
