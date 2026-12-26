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

/** Имена, которых нет в состоянии: назначена комната, а не сессия, и чей агент стоит в правиле колонки. */
export interface MoveNames { room?: boolean; agent?: string | undefined }

export function moveOption(state: TaskMoveState, to: TaskColumn, names: MoveNames = {}): MoveOption {
  const decision = decideTaskMove(state, to);
  const words = S.flow.move;
  if (!decision.allowed) {
    return { allowed: false, text: decision.reason === 'parsing' ? words.parsing : words.submitRequired, question: null, requires: [] };
  }
  if (state.from === to) return { allowed: true, text: words.reorder, question: null, requires: [] };
  const { requires, offers, closeAs } = decision;
  const who = names.room === true ? 'room' : 'session';
  const column = columnTitle(to);
  // Незакрытый анализ не принимают и не принимают обратно: о непринятом результате речь только у обычной задачи.
  const unaccepted = state.from === 'review' && to === 'backlog' && state.submitted && !state.analysis;
  const parts: string[] = [];
  if (requires.includes('accept')) parts.push(words.accept);
  else if (closeAs === 'unaccepted') parts.push(words.closeUnaccepted);
  else if (closeAs === 'analysis') parts.push(words.closeAnalysis);
  else if (closeAs === 'manual') parts.push(words.closeManual);
  if (offers.includes('implement')) parts.push(words.implement);
  if (requires.includes('return-note')) parts.push(words.returnNote);
  if (requires.includes('stop-run')) parts.push(words.stopRun);
  if (requires.includes('withdraw')) parts.push(words.withdraw[who]);
  if (requires.includes('start-proposal')) parts.push(words.startProposal);
  if (requires.includes('start-rule')) parts.push(words.startRule(names.agent));
  if (unaccepted) parts.push(words.leaveReview);
  if (state.from === 'done' && to === 'backlog') parts.push(words.reopen);
  const text = parts.length === 0 ? words.to(column) : parts.join('. ');

  // Вопрос — отдельные полные фразы, а не описание со знаком вопроса.
  const done = to === 'done';
  let ask: string | null = null;
  if (requires.includes('accept')) ask = words.ask.accept;
  else if (requires.includes('return-note')) ask = words.ask.returnNote;
  else if (requires.includes('confirm')) {
    const closing = closeAs === 'unaccepted' ? words.ask.unaccepted : null;
    const main = state.analysis && state.submitted ? words.ask.leaveFindings(column) : requires.includes('stop-run') ? (done ? words.ask.stopAndClose : words.ask.stopAndMove(column))
      : requires.includes('withdraw') ? (done ? words.ask.withdrawAndClose[who] : words.ask.withdrawAndMove[who](column))
        : words.ask.leaveReview(column);
    const rest = done ? closing : unaccepted && (requires.includes('stop-run') || requires.includes('withdraw')) ? words.ask.stays : null;
    ask = rest === null ? main : `${main} ${rest}`;
  }
  return { allowed: true, text, requires, question: ask === null ? null : { text: ask, note: requires.includes('return-note') } };
}

/** Все колонки сразу: для меню Status. */
export const moveOptions = (state: TaskMoveState, names?: MoveNames): Record<TaskColumn, MoveOption> =>
  Object.fromEntries(FLOW_COLUMNS.map(to => [to, moveOption(state, to, names)])) as Record<TaskColumn, MoveOption>;
