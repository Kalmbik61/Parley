/**
 * Что будет при переносе задачи в колонку: доступность, строка для полосы и меню и вопрос, если он нужен. Правила —
 * `decideTaskMove` из core; здесь только слова. Один ответ у перетаскивания, меню и клавиш.
 */
import { decideTaskMove, type TaskMoveRequirement, type TaskMoveState } from '@parley/core/task-move';
import type { TaskColumn } from '@parley/core';
import { S } from '../../shared/strings.js';
import { FLOW_COLUMNS } from './task-model.js';

export interface MoveOption {
  allowed: boolean;
  /** Последствие или причина запрета. */
  text: string;
  /** Что спросить до записи; `note` — нужно замечание. */
  question: { text: string; note: boolean } | null;
  requires: TaskMoveRequirement[];
}

export const columnTitle = (column: TaskColumn): string => S.board.columns[column === 'in-progress' ? 'inProgress' : column];

export function moveOption(state: TaskMoveState, to: TaskColumn): MoveOption {
  const decision = decideTaskMove(state, to);
  const words = S.flow.move;
  if (!decision.allowed) {
    return { allowed: false, text: decision.reason === 'parsing' ? words.parsing : words.submitRequired, question: null, requires: [] };
  }
  if (state.from === to) return { allowed: true, text: words.reorder, question: null, requires: [] };
  const { requires, closeAs } = decision;
  const parts: string[] = [];
  if (requires.includes('accept')) parts.push(words.accept);
  else if (closeAs === 'unaccepted') parts.push(words.closeUnaccepted);
  else if (closeAs === 'analysis') parts.push(words.closeAnalysis);
  else if (closeAs === 'manual') parts.push(words.closeManual);
  if (requires.includes('return-note')) parts.push(words.returnNote);
  if (requires.includes('stop-run')) parts.push(words.stopRun);
  if (requires.includes('withdraw')) parts.push(words.withdraw);
  if (requires.includes('start-proposal')) parts.push(words.startProposal);
  if (requires.includes('start-rule')) parts.push(words.startRule);
  // Возврат из Review в Backlog с результатом: кроме остановки, человеку важно, что результат не принят.
  if (state.from === 'review' && to === 'backlog' && state.submitted) parts.push(words.leaveReview);
  const text = parts.length === 0 ? words.to(columnTitle(to)) : parts.join('. ');
  const asks = requires.includes('confirm') || requires.includes('accept') || requires.includes('return-note');
  return {
    allowed: true, text, requires,
    question: asks ? { text: words.confirm(text), note: requires.includes('return-note') } : null,
  };
}

/** Все колонки сразу: для меню Status. */
export const moveOptions = (state: TaskMoveState): Record<TaskColumn, MoveOption> =>
  Object.fromEntries(FLOW_COLUMNS.map(to => [to, moveOption(state, to)])) as Record<TaskColumn, MoveOption>;
