/** Последствия переноса (этап 6, 6.3а): все 12 направлений для каждого вида задачи. */
import { describe, expect, it } from 'vitest';
import type { TaskColumn } from '@parley/core';
import type { TaskMoveState } from '@parley/core/task-move';
import { S } from '../../shared/strings.js';
import { FLOW_COLUMNS } from './task-model.js';
import { columnTitle, moveOption, moveOptions } from './move-text.js';

type Facts = Omit<TaskMoveState, 'from'>;
const free: Facts = { owner: null, submitted: false, unaccepted: false, analysis: false, proposal: null, rule: false };
const KINDS: Record<string, Facts> = {
  free,
  session: { ...free, owner: { exclusive: false }, unaccepted: true },
  run: { ...free, owner: { exclusive: true }, unaccepted: true },
  submitted: { ...free, owner: { exclusive: false }, submitted: true, unaccepted: true },
  closed: { ...free, submitted: true },
  analysis: { ...free, submitted: true, analysis: true },
};

/** `to` — просто перенос; `-` — запрещён; `?` — спрашивает; `!` — спрашивает замечание. */
const code = (from: TaskColumn, to: TaskColumn, facts: Facts): string => {
  const option = moveOption({ ...facts, from }, to);
  if (!option.allowed) return '-';
  if (option.question === null) return option.text === S.flow.move.to(columnTitle(to)) ? 'to' : option.text;
  return option.question.note ? '!' : '?';
};
const DIRECTIONS = FLOW_COLUMNS.flatMap(from => FLOW_COLUMNS.filter(to => to !== from).map(to => [from, to] as const));
const M = S.flow.move;
const stop = '?';

// Порядок направлений: из backlog в in-progress, review, done; из in-progress в backlog, review, done; и так далее.
const EXPECTED: Record<string, string[]> = {
  free: ['to', 'to', M.closeManual, 'to', 'to', M.closeManual, 'to', 'to', M.closeManual, 'to', 'to', 'to'],
  session: ['to', '-', stop, stop, '-', stop, stop, 'to', stop, stop, 'to', '-'],
  run: ['to', '-', stop, stop, '-', stop, stop, 'to', stop, stop, 'to', '-'],
  submitted: ['to', '-', stop, stop, '-', stop, stop, '!', '?', stop, '!', '-'],
  closed: ['to', '-', M.closeManual, 'to', '-', M.closeManual, stop, '!', M.closeManual, 'to', '!', '-'],
  analysis: ['to', '-', M.closeAnalysis, 'to', '-', M.closeAnalysis, stop, 'to', M.closeAnalysis, 'to', 'to', '-'],
};

describe('moveOption', () => {
  it.each(Object.keys(KINDS))('%s: все 12 направлений', kind => {
    expect(DIRECTIONS).toHaveLength(12);
    expect(DIRECTIONS.map(([from, to]) => code(from, to, KINDS[kind]!))).toEqual(EXPECTED[kind]);
  });

  it('слова: остановка, отзыв без остановки сессии, приёмка, возврат, запуск по правилу, запреты', () => {
    const text = (from: TaskColumn, to: TaskColumn, facts: Facts): string => moveOption({ ...facts, from }, to).text;
    expect(text('in-progress', 'backlog', KINDS['run']!)).toBe(M.stopRun);
    expect(text('in-progress', 'backlog', KINDS['session']!)).toBe(M.withdraw);
    expect(text('review', 'done', KINDS['submitted']!)).toBe(M.accept);
    expect(text('review', 'in-progress', KINDS['submitted']!)).toBe(M.returnNote);
    expect(text('review', 'backlog', KINDS['closed']!)).toBe(M.leaveReview);
    expect(text('backlog', 'in-progress', { ...free, rule: true })).toBe(M.startRule);
    expect(text('backlog', 'in-progress', { ...free, proposal: 'ready' })).toBe(M.startProposal);
    expect(text('backlog', 'done', { ...free, proposal: 'parsing' })).toBe(M.parsing);
    expect(text('in-progress', 'review', KINDS['session']!)).toBe(M.submitRequired);
    expect(text('backlog', 'backlog', free)).toBe(M.reorder);
  });

  it('меню получает тот же ответ, что и перетаскивание', () => {
    const state: TaskMoveState = { ...KINDS['submitted']!, from: 'review' };
    expect(moveOptions(state).done).toEqual(moveOption(state, 'done'));
  });
});
