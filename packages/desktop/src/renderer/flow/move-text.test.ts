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
  if (option.question === null) return option.text === S.flow.move.to(columnTitle(to)) || option.text === S.flow.move.reopen ? 'to' : option.text;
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
  analysis: ['to', '-', M.closeAnalysis, 'to', '-', M.closeAnalysis, stop, M.implement, M.closeAnalysis, 'to', M.implement, '-'],
};

describe('moveOption', () => {
  it.each(Object.keys(KINDS))('%s: все 12 направлений', kind => {
    expect(DIRECTIONS).toHaveLength(12);
    expect(DIRECTIONS.map(([from, to]) => code(from, to, KINDS[kind]!))).toEqual(EXPECTED[kind]);
  });

  it('слова: остановка, отзыв без остановки сессии, приёмка, возврат, запуск по правилу, запреты', () => {
    const text = (from: TaskColumn, to: TaskColumn, facts: Facts): string => moveOption({ ...facts, from }, to).text;
    expect(text('in-progress', 'backlog', KINDS['run']!)).toBe(M.stopRun);
    expect(text('in-progress', 'backlog', KINDS['session']!)).toBe(M.withdraw.session);
    expect(text('review', 'done', KINDS['submitted']!)).toBe(M.accept);
    expect(text('review', 'in-progress', KINDS['submitted']!)).toBe(M.returnNote);
    expect(text('review', 'backlog', KINDS['closed']!)).toBe(M.leaveReview);
    expect(text('backlog', 'in-progress', { ...free, rule: true })).toBe(M.startRule());
    expect(text('backlog', 'in-progress', { ...free, proposal: 'ready' })).toBe(M.startProposal);
    expect(text('backlog', 'done', { ...free, proposal: 'parsing' })).toBe(M.parsing);
    expect(text('in-progress', 'review', KINDS['session']!)).toBe(M.submitRequired);
    expect(text('backlog', 'backlog', free)).toBe(M.reorder);
  });

  it('вопросы — отдельные фразы; комната, агент правила, возврат из Done и анализ названы своими словами', () => {
    const ask = (from: TaskColumn, to: TaskColumn, facts: Facts, names = {}): string | undefined => moveOption({ ...facts, from }, to, names).question?.text;
    expect(ask('in-progress', 'backlog', KINDS['session']!)).toBe(M.ask.withdrawAndMove.session(columnTitle('backlog')));
    expect(ask('in-progress', 'backlog', KINDS['session']!, { room: true })).toBe(M.ask.withdrawAndMove.room(columnTitle('backlog')));
    expect(ask('in-progress', 'done', KINDS['run']!)).toBe(`${M.ask.stopAndClose} ${M.ask.unaccepted}`);
    expect(ask('review', 'done', KINDS['submitted']!)).toBe(M.ask.accept);
    expect(ask('review', 'backlog', KINDS['closed']!)).toBe(M.ask.leaveReview(columnTitle('backlog')));
    expect(moveOption({ ...free, rule: true, from: 'backlog' }, 'in-progress', { agent: 'Developer' }).text).toBe(M.startRule('Developer'));
    expect(moveOption({ ...free, from: 'done' }, 'backlog').text).toBe(M.reopen);
    expect(moveOption({ ...KINDS['analysis']!, from: 'review' }, 'backlog').text).not.toContain(M.leaveReview);
    const team = moveOption({ ...KINDS['analysis']!, from: 'review', owner: { exclusive: true } }, 'backlog');
    expect(team.question).toEqual({ text: M.ask.leaveFindings(S.board.columns.backlog), note: false });
    for (const from of FLOW_COLUMNS) for (const to of FLOW_COLUMNS) for (const facts of Object.values(KINDS)) {
      const question = ask(from, to, facts);
      if (question !== undefined) expect(question).not.toMatch(/[;]|\?\?/);
    }
  });

  it('меню получает тот же ответ, что и перетаскивание', () => {
    const state: TaskMoveState = { ...KINDS['submitted']!, from: 'review' };
    expect(moveOptions(state).done).toEqual(moveOption(state, 'done'));
  });
});
