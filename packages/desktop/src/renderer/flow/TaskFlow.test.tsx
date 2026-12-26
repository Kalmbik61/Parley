/** Узкая панель карточки команды (7.7а). */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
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
  draft: { reason: 'draft', attemptId: 'a' },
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
  attempts={[{ id: 'd', stage: 'develop', state: 'finished', agent: 'dev', model: 'm1', copyPath: null }, { id: 'a', stage: 'test', state: 'running', agent: 'dev', model: null, copyPath: '/copies/a' }]}
  criteria={[{ id: 'c1', text: 'Filters stay', removedAt: null }, { id: 'c2', text: 'Gone', removedAt: '2026-12-25' }]}
  checks={[{ criterionId: 'c1', verdict: 'pass', codeSha: 'sha1', criteriaVersion: 1, expected: null, actual: null }]}
  questions={[{ id: 'q1', text: 'Keep the phone field?', options: ['Remove it'], approval: false, state: 'open', answer: null }]}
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

  it('готовый план остаётся готовым, когда началась разработка', () => {
    const attempt = (id: string, stage: 'plan' | 'develop', state: 'finished' | 'running') => ({ id, stage, state, agent: 'dev', model: null, copyPath: null });
    show({ stages: ['plan', 'develop', 'test'].map(stage => ({ stage: stage as 'develop', agent: 'dev', spares: [], why: '', namedByHuman: false })) },
      { attempts: [attempt('p', 'plan', 'finished'), attempt('d', 'develop', 'running')] });
    expect([...document.querySelectorAll('[data-stage-state]')].map(item => item.getAttribute('data-stage-state'))).toEqual(['done', 'now', 'todo']);
  });

  it.each(REASONS)('у причины %s свой текст и действие', reason => {
    const open = WAITS[reason];
    show({ state: open === null ? 'paused' : 'waiting', waitReason: reason, waits: open === null ? [] : [open] }, { actions: actions() });
    const card = document.querySelector(`[data-reason="${reason}"]`)!;
    expect(card.textContent).toContain(reason === 'limit' ? F.waitsLimit : F.waitsYou(F.reason[reason]));
    expect(card.querySelector('[data-flow-action]')).not.toBeNull();
    expect(new Set(Object.values(F.reason)).size).toBe(REASONS.length);
  });

  it('лимит у участника анализа: чем продолжить, зависит от того, есть ли запасной', () => {
    const talker = (agent: string, spares: string[], namedByHuman = false) => ({ stage: 'discuss' as const, agent, spares, why: '', namedByHuman });
    const choice = (stages: ReturnType<typeof talker>[], agent: string) => {
      show({ route: 'analysis', state: 'waiting', waitReason: 'limit', waits: [wait('limit')], stages },
        { attempts: [{ id: 'a', stage: 'discuss', part: 'reply:2', state: 'running', agent, model: null, copyPath: null }] });
      const shown = document.querySelector('[data-limit-choice]')?.getAttribute('data-limit-choice');
      cleanup();
      return shown;
    };
    expect(choice([talker('one', []), talker('two', ['three'])], 'two')).toBe('spare');
    expect(choice([talker('one', ['three']), talker('two', [])], 'two')).toBe('anew');
    expect(choice([talker('one', []), talker('two', ['three'], true)], 'two')).toBe('anew');
    show({ state: 'waiting', waitReason: 'limit', waits: [wait('limit')] });
    expect(document.querySelector('[data-limit-choice]')).toBeNull();
  });

  it('у лимита без срока и у обрыва видны слова вендора, про срок сказано «неизвестно»', () => {
    const base = { stage: 'test' as const, agent: 'dev', model: null, copyPath: null };
    show({ state: 'waiting', waits: [wait('limit')] }, { attempts: [{ ...base, id: 'a', state: 'running', reason: 'Free usage limit reached.' }] });
    expect(document.querySelector('[data-reason="limit"]')?.textContent).toContain(`${F.resetUnknown}${F.vendorSaid('Free usage limit reached.')}`);
    cleanup();
    show({ state: 'paused', waitReason: 'interrupted' }, { attempts: [{ ...base, id: 'a', state: 'interrupted', reason: 'Bad gateway' }] });
    expect(document.querySelector('[data-reason="interrupted"]')?.textContent).toContain(F.vendorSaid('Bad gateway'));
    cleanup();
    show({ state: 'paused', waitReason: 'interrupted' }, { attempts: [{ ...base, id: 'a', state: 'interrupted', reason: null, deliveryUnknown: true }] });
    expect(document.querySelector('[data-reason="interrupted"]')?.textContent).toContain(F.deliveryUnknown);
  });

  it('код не менялся — сказано рядом с неудачами', () => {
    const open = { ...wait('criterion'), unchanged: true } as FlowWait;
    show({ state: 'waiting', waitReason: 'criterion', waits: [open] }, { actions: actions() });
    expect(document.querySelector('[data-flow-unchanged]')?.textContent).toBe(F.unchanged);
  });

  it('причины по старшинству; под паузой только её действия; при unknown продолжить нечем', () => {
    show({ state: 'paused', waitReason: 'unknown', waits: [wait('limit'), wait('question')] }, { actions: actions() });
    expect([...document.querySelectorAll('[data-reason]')].map(item => item.getAttribute('data-reason'))).toEqual(['unknown', 'limit', 'question']);
    expect(action('continue')).toBeNull();
    expect(action('answer')).toBeNull();
    expect(action('open-session')).not.toBeNull();
  });

  it('ответ на вопрос уходит с его id', async () => {
    const calls = actions();
    show({ state: 'waiting', waitReason: 'question', waits: [wait('question')] }, { actions: calls });
    fireEvent.click(screen.getByRole('button', { name: 'Remove it' }));
    await waitFor(() => expect(screen.getByRole('button', { name: F.send }).getAttribute('aria-disabled')).toBeNull());
    fireEvent.change(screen.getByRole('textbox', { name: F.answer }), { target: { value: ' keep ' } });
    fireEvent.click(screen.getByRole('button', { name: F.send }));
    expect(calls.onAnswer.mock.calls).toEqual([['q1', 'Remove it'], ['q1', 'keep']]);
  });

  it('приёмка берёт показанные SHA и версию; вернуть без замечания нельзя', async () => {
    const calls = actions();
    show({ state: 'review', branch: 'flow/b-001', branchSha: '0123456789' }, { actions: calls, result: 'Filters are kept.' });
    fireEvent.click(action('accept')!);
    expect(calls.onAccept).toHaveBeenCalledWith({ sha: 'sha2', criteriaVersion: 1 });
    expect(document.querySelector('[data-flow-branch]')?.textContent).toContain('flow/b-001 · 01234567');
    await waitFor(() => expect(action('return')!.getAttribute('aria-disabled')).toBeNull());
    fireEvent.click(action('return')!);
    const send = screen.getByRole('button', { name: F.sendBack }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    fireEvent.change(screen.getByRole('textbox', { name: F.remark }), { target: { value: 'Dates are lost' } });
    fireEvent.click(send);
    expect(calls.onReturn).toHaveBeenCalledWith('Dates are lost');
    await waitFor(() => expect(screen.queryByRole('textbox', { name: F.remark })).toBeNull());
    // На готовом результате останавливать некого.
    expect(action('stop')).toBeNull();
  });

  it('Stop идущей команды переспрашивает', () => {
    const calls = actions();
    show({ state: 'working' }, { actions: calls });
    fireEvent.click(action('stop')!);
    expect(calls.onStop).not.toHaveBeenCalled();
    fireEvent.click(action('stop-confirm')!);
    expect(calls.onStop).toHaveBeenCalledTimes(1);
  });

  it('пока запись идёт, второй нет; отказ виден у кнопки, а набранное цело', async () => {
    let fail: (error: Error) => void = () => {};
    const onAnswer = vi.fn(() => new Promise<void>((_resolve, reject) => { fail = reject; }));
    show({ state: 'waiting', waitReason: 'question', waits: [wait('question')] }, { actions: { onAnswer } });
    const box = screen.getByRole('textbox', { name: F.answer }) as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: 'keep it' } });
    fireEvent.click(screen.getByRole('button', { name: F.send }));
    fireEvent.click(screen.getByRole('button', { name: F.send }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove it' }));
    expect(onAnswer).toHaveBeenCalledTimes(1);
    fail(new Error('no write'));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(`${F.failed} no write`));
    expect(box.value).toBe('keep it');
  });

  it('просьба утвердить план: «Approve» уходит как есть, замечание — переделкой', async () => {
    const onAnswer = vi.fn(async () => {});
    show({ state: 'waiting', waitReason: 'question', waits: [wait('question')] }, {
      actions: { onAnswer }, questions: [{ id: 'q1', text: 'The plan', options: ['Approve', 'Rework'], approval: true, state: 'open', answer: null }],
    });
    fireEvent.click(screen.getByRole('button', { name: F.approve }));
    await waitFor(() => expect(onAnswer).toHaveBeenLastCalledWith('q1', 'Approve'));
    await waitFor(() => expect(screen.getByRole('button', { name: F.approve }).getAttribute('aria-disabled')).not.toBe('true'));
    fireEvent.change(screen.getByRole('textbox', { name: F.reworkPlan }), { target: { value: 'Use the theme' } });
    fireEvent.click(screen.getByRole('button', { name: F.rework }));
    await waitFor(() => expect(onAnswer).toHaveBeenLastCalledWith('q1', 'Rework: Use the theme'));
  });

  it('критерий меняют из причины; Return отменяется по Esc, и фокус возвращается', async () => {
    const onChangeCriterion = vi.fn();
    const first = show({ state: 'waiting', waitReason: 'criterion', waits: [wait('criterion')] }, { actions: { onChangeCriterion } });
    fireEvent.click(action('change-criterion')!);
    const box = screen.getByRole('textbox', { name: F.criterionText }) as HTMLTextAreaElement;
    expect(box.value).toBe('Filters stay');
    fireEvent.change(box, { target: { value: 'Filters stay after reload' } });
    fireEvent.click(screen.getByRole('button', { name: F.saveCriterion }));
    expect(onChangeCriterion).toHaveBeenCalledWith('c1', 'Filters stay after reload');
    await waitFor(() => expect(screen.queryByRole('textbox', { name: F.criterionText })).toBeNull());
    first.unmount();
    show({ state: 'review' }, { actions: actions() });
    fireEvent.click(action('return')!);
    fireEvent.keyDown(screen.getByRole('textbox', { name: F.remark }), { key: 'Escape' });
    expect(screen.queryByRole('textbox', { name: F.remark })).toBeNull();
    expect(document.activeElement).toBe(action('return'));
  });

  it('что помешало сохранить копию: этап, что сделать и где она; остановка объясняет, чего ждёт', () => {
    const onOpenCopy = vi.fn();
    const first = show({ state: 'waiting', waitReason: 'capture', waits: [wait('capture')] }, { actions: { onOpenCopy } });
    const card = document.querySelector('[data-reason="capture"]')!;
    for (const text of [F.stage(F.stageName.test), F.fix.submodule, '/copies/a', F.thenContinue]) expect(card.textContent).toContain(text);
    fireEvent.click(action('open-copy')!);
    expect(onOpenCopy).toHaveBeenCalledWith('/copies/a');
    first.unmount();
    show({ state: 'stopping' }, { actions: actions() });
    expect(document.querySelector('[data-flow-stopping]')?.textContent).toContain(F.stoppingNote);
    expect(action('open-session')).not.toBeNull();
  });

  it('без колбэков кнопок нет', () => {
    show({ state: 'waiting', waitReason: 'question', waits: [wait('question'), wait('criterion')] });
    expect(document.querySelectorAll('button')).toHaveLength(0);
  });
});
