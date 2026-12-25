/** Узкая панель карточки команды (7.7а). */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FlowWait, FlowWaitReason } from '@parley/core';
import { S } from '../../shared/strings.js';
import { TaskFlow, type TaskFlowActions, type TaskFlowProps } from './TaskFlow.js';

const F = S.flow.team;
/** Все причины из типа: новая причина без строки здесь не соберётся. Паузы — без объекта ожидания. */
const WAITS: Record<FlowWaitReason, FlowWait | null> = {
  question: { reason: 'question', questionId: 'q1' },
  permission: { reason: 'permission', attemptId: 'a' },
  limit: { reason: 'limit', attemptId: 'a', resetAt: null },
  'not-submitted': { reason: 'not-submitted', attemptId: 'a', lastReply: 'done, I think' },
  criterion: { reason: 'criterion', criterionId: 'c1', failures: [{ attemptId: 'a', expected: 'kept', actual: 'lost' }] },
  rework: { reason: 'rework', reworks: 6 },
  setup: { reason: 'setup', stage: 'develop', agent: 'dev', detail: 'sign in' },
  capture: { reason: 'capture', attemptId: 'a', number: 1, items: [{ kind: 'submodule', path: 'vendor/x' }] },
  unknown: null,
  interrupted: null,
};
const REASONS = Object.keys(WAITS) as FlowWaitReason[];
const wait = (reason: FlowWaitReason): FlowWait => WAITS[reason]!;
const actions = () => ({
  onAnswer: vi.fn(), onContinue: vi.fn(), onAskAgain: vi.fn(), onStartOver: vi.fn(), onHint: vi.fn(), onAllowRework: vi.fn(),
  onOpenSession: vi.fn(), onStopProcess: vi.fn(), onAccept: vi.fn(), onReturn: vi.fn(), onStop: vi.fn(),
}) satisfies TaskFlowActions;

const show = (run: Partial<TaskFlowProps['run']> = {}, patch: Partial<TaskFlowProps> = {}) => render(<TaskFlow
  run={{ state: 'working', waitReason: null, waits: [], headSha: 'sha2', branch: null, branchSha: null,
    stages: ['develop', 'test', 'review'].map(stage => ({ stage: stage as 'develop', agent: 'dev', spares: [], why: '', namedByHuman: false })), ...run }}
  criteriaVersion={1}
  attempts={[{ stage: 'develop', state: 'finished', agent: 'dev', model: 'm1' }, { stage: 'test', state: 'running', agent: 'dev', model: null }]}
  criteria={[{ id: 'c1', text: 'Filters stay', removedAt: null }, { id: 'c2', text: 'Gone', removedAt: '2026-12-25' }]}
  checks={[{ criterionId: 'c1', verdict: 'pass', codeSha: 'sha1', criteriaVersion: 1, expected: null, actual: null }]}
  questions={[{ id: 'q1', text: 'Keep the phone field?', options: ['Remove it'], state: 'open', answer: null }]}
  agents={[{ id: 'dev', name: 'Developer', vendor: 'Vendor A', model: 'm0', reportsHelpers: false }]}
  {...patch} />);
const action = (name: string): HTMLElement | null => document.querySelector(`[data-flow-action="${name}"]`);
afterEach(cleanup);

describe('панель команды', () => {
  it('этапы, кто работает, подпись агента; вердикт по прежнему коду не считается', () => {
    show();
    expect([...document.querySelectorAll('[data-stage-state]')].map(item => item.getAttribute('data-stage-state'))).toEqual(['done', 'now', 'todo']);
    expect(document.querySelector('[data-flow-now]')?.textContent).toBe(`${F.now}: Developer · Vendor A · m0`);
    expect(document.querySelector('[data-flow-no-helpers]')?.textContent).toBe(F.noHelpers('Vendor A'));
    expect(document.querySelectorAll('[data-verdict]')).toHaveLength(1);
    expect(document.querySelector('[data-verdict]')?.getAttribute('data-verdict')).toBe('not-checked');
  });

  it.each(REASONS)('у причины %s свой текст и действие', reason => {
    const open = WAITS[reason];
    show({ state: open === null ? 'paused' : 'waiting', waitReason: reason, waits: open === null ? [] : [open] }, { actions: actions() });
    const card = document.querySelector(`[data-reason="${reason}"]`)!;
    expect(card.textContent).toContain(F.reason[reason]);
    expect(card.querySelector('[data-flow-action]')).not.toBeNull();
    expect(new Set(Object.values(F.reason)).size).toBe(REASONS.length);
  });

  it('причины по старшинству; под паузой только её действия; при unknown продолжить нечем', () => {
    show({ state: 'paused', waitReason: 'unknown', waits: [wait('limit'), wait('question')] }, { actions: actions() });
    expect([...document.querySelectorAll('[data-reason]')].map(item => item.getAttribute('data-reason'))).toEqual(['unknown', 'limit', 'question']);
    expect(action('continue')).toBeNull();
    expect(action('answer')).toBeNull();
    expect(action('open-session')).not.toBeNull();
  });

  it('ответ на вопрос уходит с его id', () => {
    const calls = actions();
    show({ state: 'waiting', waitReason: 'question', waits: [wait('question')] }, { actions: calls });
    fireEvent.click(screen.getByRole('button', { name: 'Remove it' }));
    fireEvent.change(screen.getByRole('textbox', { name: F.answer }), { target: { value: ' keep ' } });
    fireEvent.click(screen.getByRole('button', { name: F.send }));
    expect(calls.onAnswer.mock.calls).toEqual([['q1', 'Remove it'], ['q1', 'keep']]);
  });

  it('приёмка берёт показанные SHA и версию; вернуть без замечания нельзя; Stop переспрашивает', () => {
    const calls = actions();
    show({ state: 'review', branch: 'flow/b-001', branchSha: '0123456789' }, { actions: calls, result: 'Filters are kept.' });
    fireEvent.click(action('accept')!);
    expect(calls.onAccept).toHaveBeenCalledWith({ sha: 'sha2', criteriaVersion: 1 });
    expect(document.querySelector('[data-flow-branch]')?.textContent).toContain('flow/b-001 · 01234567');
    fireEvent.click(action('return')!);
    const send = screen.getByRole('button', { name: F.sendBack }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    fireEvent.change(screen.getByRole('textbox', { name: F.remark }), { target: { value: 'Dates are lost' } });
    fireEvent.click(send);
    expect(calls.onReturn).toHaveBeenCalledWith('Dates are lost');
    fireEvent.click(action('stop')!);
    expect(calls.onStop).not.toHaveBeenCalled();
    fireEvent.click(action('stop-confirm')!);
    expect(calls.onStop).toHaveBeenCalledTimes(1);
  });

  it('без колбэков кнопок нет', () => {
    show({ state: 'waiting', waitReason: 'question', waits: [wait('question'), wait('criterion')] });
    expect(document.querySelectorAll('button')).toHaveLength(0);
  });
});
