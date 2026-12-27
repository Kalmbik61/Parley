/** Команда на карточке: что уходит хосту с предложением, остановкой и приёмкой. */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TaskFlowView } from '@parley/protocol';
import { toast } from 'sonner';
import { S } from '../../shared/strings.js';
import { makeTask } from '../../../test/fixtures/flow-tasks.js';
import { TaskTeam } from './TaskTeam.js';

const focus = vi.hoisted(() => vi.fn(() => true));
vi.mock('../attention/focus-target.js', () => ({ applyFocusTarget: focus, buildFocusTargetDeps: () => ({}) }));
vi.mock('sonner', () => ({ toast: vi.fn() }));
afterEach(cleanup);

const task = makeTask(1);
const view = (patch: Partial<TaskFlowView>): TaskFlowView => ({
  projectId: task.projectId, seq: 1, criteriaVersion: 1, proposal: null, run: null, discussion: null, attempts: [], criteria: [], checks: [], questions: [], result: null, returns: [], runAttempts: [], copies: [],
  agents: [{ id: 'builtin:developer', name: 'Developer', vendor: 'Claude', model: null, permission: 'auto', reportsHelpers: true }], ...patch,
});
const proposal: TaskFlowView['proposal'] = {
  version: 3, state: 'ready', reason: null, action: null, attempt: null,
  content: { title: 'T', route: 'change', criteria: [{ text: 'kept', author: 'human' }], stages: [{ stage: 'develop', agent: 'builtin:developer', spares: [], why: '', namedByHuman: false }] },
};
const run: TaskFlowView['run'] = {
  id: 'run-1', route: 'change', round: 1, state: 'review', waitReason: null, waits: [], stages: [{ stage: 'develop', agent: 'builtin:developer', spares: [] }] as never,
  headSha: 'a'.repeat(40), branch: 'parley/b-001', branchSha: 'a'.repeat(40), releasedAt: null, parts: [], held: [], canResume: false,
};

function show(first: TaskFlowView, answer: (method: string, params: Record<string, unknown>) => Promise<unknown> = async () => first, card = task) {
  const call = vi.fn((method: string, params: Record<string, unknown>) => (method === 'tasks.flow.get' ? Promise.resolve(first) : answer(method, params)));
  render(<TaskTeam bridge={{ call } as never} projectPath="/p" task={card} seq={1} />);
  return call;
}

describe('анализ (7.9б)', () => {
  const D = S.flow.team.findings;
  const talkers = [1, 2].map(() => ({ stage: 'discuss' as const, agent: 'builtin:developer', spares: [], why: '', namedByHuman: false }));
  const analysis: NonNullable<TaskFlowView['run']> = { ...run!, route: 'analysis', state: 'working', stages: talkers, branch: null, branchSha: null };
  const said = (part: string, text: string) => ({ attemptId: part, part, agent: 'builtin:developer', text, at: '2026-01-01T00:00:00.000Z' });
  const findings = { attemptId: 'attempt-5', answer: 'Take one', options: [{ title: 'One', text: 'x' }, { title: 'Two', text: 'y' }], disagreements: ['Price'], unknown: ['Load'] };
  const discussion: NonNullable<TaskFlowView['discussion']> = { runId: 'run-1', remarks: [said('position:1', 'First words')], total: 3, vendors: ['Claude'], findings: null };
  const done = { ...discussion, remarks: [said('position:1', 'First words'), said('position:2', 'Second words'), said('reply:2', 'I agree')], findings };
  const inReview = makeTask(1, { column: 'review' });

  it('пока идёт обсуждение, видно, кто говорит, что сказано и сколько реплик осталось', async () => {
    show(view({ run: analysis, discussion, attempts: [{ id: 'attempt-2', stage: 'discuss', part: 'position:2', state: 'running', agent: 'builtin:developer', model: null, copyPath: null, workId: null, sessionId: null }] }));
    expect(await screen.findByText(D.speaks)).toBeTruthy();
    expect([...document.querySelectorAll('[aria-current="step"]')]).toHaveLength(1);
    expect(screen.getByText(D.left(2))).toBeTruthy();
    expect(screen.getByText('First words')).toBeTruthy();
    expect(screen.getByText(`Developer (1) · ${D.position}`)).toBeTruthy();
    expect(document.querySelector('[data-stage]')).toBeNull();
    expect(screen.queryByRole('button', { name: D.implement })).toBeNull();
  });

  it('выводы: принимать нечего, один вендор назван; «Implement» отдаёт выбранный вариант', async () => {
    const shown = view({ run: { ...analysis, state: 'review' }, discussion: done });
    const call = show(shown, undefined, inReview);
    expect(await screen.findByText('Take one')).toBeTruthy();
    for (const text of ['Price', 'Load', D.oneVendor('Claude')]) expect(screen.getByText(text)).toBeTruthy();
    expect(screen.queryByRole('button', { name: S.flow.team.accept })).toBeNull();
    expect(screen.queryByRole('button', { name: S.flow.team.return })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: D.implement }));
    fireEvent.click(await screen.findByRole('radio', { name: /Two/ }));
    fireEvent.change(screen.getByRole('textbox', { name: D.note }), { target: { value: 'Today' } });
    fireEvent.click(document.querySelector('[data-move="confirm"]')!);
    await waitFor(() => expect(call).toHaveBeenCalledWith('tasks.flow.implement', expect.objectContaining({ version: inReview.version, runId: 'run-1', column: 'review', attemptId: 'attempt-5', option: 1, note: 'Today' })));
    fireEvent.click(screen.getByRole('button', { name: S.flow.needs.close }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('tasks.flow.closeFindings', expect.objectContaining({ version: inReview.version, runId: 'run-1' })));
  });

  it('обсуждение перед планом: выводы видны вместе с вопросом об утверждении, выбирать вариант не просят; с разработкой уходят под команду', async () => {
    const stages = [...talkers, { ...talkers[0]!, stage: 'plan' as const }, { ...talkers[0]!, stage: 'develop' as const }];
    const both = { ...analysis, route: 'analysis-change' as const, stages };
    const attempt = (stage: 'discuss' | 'plan' | 'develop', state: 'running' | 'finished') => ({ id: `a-${stage}`, stage, part: stage === 'discuss' ? 'position:1' : '', state, agent: 'builtin:developer', model: null, copyPath: null, workId: null, sessionId: null });
    const card = makeTask(1, { column: 'in-progress' });
    show(view({ run: both, attempts: [attempt('discuss', 'running')] }), undefined, card);
    expect(await screen.findByText(D.speaks)).toBeTruthy();
    expect([...document.querySelectorAll('[data-task-flow] [data-stage]')].map(item => item.getAttribute('data-stage'))).toEqual(['plan', 'develop']);
    cleanup();
    const answer = screen.queryByText('Take one');
    expect(answer).toBeNull();
    const above = (): boolean => (screen.getByText('Take one').compareDocumentPosition(document.querySelector('[data-task-flow]')!) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
    show(view({ run: { ...both, state: 'waiting', waits: [{ reason: 'question', questionId: 'q-1' }] }, discussion: done, attempts: [attempt('plan', 'finished')],
      questions: [{ id: 'q-1', attemptId: 'a-plan', text: 'The plan', state: 'open', answer: null, approval: true }] } as never), undefined, card);
    expect(await screen.findByText('Take one')).toBeTruthy();
    expect(above()).toBe(true);
    expect(screen.getByText('The plan')).toBeTruthy();
    expect(screen.queryByRole('button', { name: D.implement })).toBeNull();
    cleanup();
    show(view({ run: both, discussion: done, attempts: [attempt('develop', 'running')] }), undefined, card);
    expect(await screen.findByText('Take one')).toBeTruthy();
    expect(above()).toBe(false);
  });

  it('полный вид: пока ждут человека, первыми план с «Утвердить», под ним выводы и только потом схема', async () => {
    const stages = [...talkers, { ...talkers[0]!, stage: 'plan' as const }, { ...talkers[0]!, stage: 'develop' as const }];
    const shown = view({ run: { ...analysis, route: 'analysis-change', stages, state: 'waiting', waits: [{ reason: 'question', questionId: 'q-1' }] }, discussion: done,
      questions: [{ id: 'q-1', attemptId: 'a-plan', text: 'The plan', state: 'open', answer: null, approval: true }] } as never);
    const call = vi.fn((method: string) => Promise.resolve(method === 'tasks.history' ? { events: [], nextAfter: null } : shown));
    render(<TaskTeam bridge={{ call } as never} projectPath="/p" task={makeTask(1, { column: 'in-progress' })} seq={1} wide />);
    const findings = await screen.findByText('Take one');
    const follows = (first: Node, next: Node): boolean => (first.compareDocumentPosition(next) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
    expect(follows(screen.getByRole('button', { name: S.flow.team.approve }), findings)).toBe(true);
    expect(follows(findings, document.querySelector('[data-pipeline]')!)).toBe(true);
    expect(screen.getAllByText('Take one')).toHaveLength(1);
  });

  it('из закрытого анализа «Implement» доступен, а у идущего изменения выводы только читают', async () => {
    show(view({ run: { ...analysis, state: 'review', releasedAt: '2026-01-02T00:00:00.000Z' }, discussion: done }), undefined, makeTask(1, { column: 'done' }));
    expect(await screen.findByRole('button', { name: D.implement })).toBeTruthy();
    expect(screen.queryByRole('button', { name: S.flow.needs.close })).toBeNull();
    cleanup();
    show(view({ run: { ...run!, id: 'run-2', state: 'working' }, discussion: done }), undefined, makeTask(1, { column: 'in-progress' }));
    expect(await screen.findByText('Take one')).toBeTruthy();
    expect(screen.queryByRole('button', { name: D.implement })).toBeNull();
  });

  it('состав идущего анализа не меняют, а остановленный продолжают', async () => {
    show(view({ run: analysis, discussion }));
    expect(await screen.findByText('First words')).toBeTruthy();
    expect(document.querySelector('[data-flow-action="change"]')).toBeNull();
    cleanup();
    const call = show(view({ run: { ...analysis, state: 'stopping', releasedAt: '2026-01-02T00:00:00.000Z', canResume: true }, discussion }));
    fireEvent.click(await screen.findByRole('button', { name: S.flow.team.change.resume }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('tasks.flow.resume', expect.objectContaining({ runId: 'run-1' })));
  });

  it('полный вид: участники названы один раз, круги и журнал остаются и у прочитанного', async () => {
    for (const patch of [{}, { state: 'review' as const, releasedAt: '2026-01-02T00:00:00.000Z' }]) {
      const shown = view({ run: { ...analysis, ...patch }, discussion: done });
      const call = vi.fn((method: string) => Promise.resolve(method === 'tasks.history' ? { events: [], nextAfter: null } : shown));
      render(<TaskTeam bridge={{ call } as never} projectPath="/p" task={inReview} seq={1} wide />);
      expect(await screen.findByText(S.flow.team.full.rounds)).toBeTruthy();
      expect(document.querySelectorAll('[data-stage]')).toHaveLength(0);
      expect(screen.queryByText(S.flow.team.full.scheme)).toBeNull();
      expect(screen.getByText('First words')).toBeTruthy();
      cleanup();
    }
  });

  it('«Изменить проект» без критериев ждёт в окне: хосту уходит только правка с критерием', async () => {
    const only: TaskFlowView['proposal'] = { ...proposal, content: { title: 'T', route: 'analysis', criteria: [], stages: talkers } };
    const call = show(view({ proposal: only }));
    fireEvent.click(await screen.findByRole('button', { name: S.flow.proposal.change }));
    expect(await screen.findByText(S.flow.proposal.needsCriteria)).toBeTruthy();
    fireEvent.change(screen.getByRole('textbox', { name: S.flow.proposal.addPlaceholder }), { target: { value: 'Works' } });
    fireEvent.click(screen.getByRole('button', { name: S.flow.proposal.add }));
    await waitFor(() => expect(call.mock.calls.filter(([method]) => method === 'tasks.flow.edit')).toHaveLength(1));
    expect(call.mock.lastCall![1]).toMatchObject({ content: { route: 'change', criteria: [{ text: 'Works', author: 'human' }], stages: [{ stage: 'develop' }, { stage: 'test' }, { stage: 'review' }] } });
  });

  it('пока идёт новый разбор, прежнего предложения со Start нет', async () => {
    show(view({ proposal: { ...proposal!, state: 'parsing' } }));
    expect(await screen.findByText(S.flow.team.parsing)).toBeTruthy();
    expect(document.querySelector('[data-proposal-start]')).toBeNull();
  });

  it('двойной щелчок по «Close the task» уходит одной командой и ошибки не оставляет', async () => {
    const shown = view({ run: { ...analysis, state: 'review' }, discussion: done });
    const call = show(shown, async () => shown, inReview);
    const close = await screen.findByRole('button', { name: S.flow.needs.close });
    fireEvent.click(close);
    fireEvent.click(close);
    await act(async () => {});
    expect(call.mock.calls.filter(([method]) => method === 'tasks.flow.closeFindings')).toHaveLength(1);
  });

  it('вопрос нового разбора виден и поверх закрытого анализа', async () => {
    show(view({
      run: { ...analysis, state: 'review', releasedAt: '2026-01-02T00:00:00.000Z' }, discussion: done,
      proposal: { ...proposal, state: 'parsing', content: null, reason: 'question', action: 'answer', attempt: { id: 'attempt-9' } as never },
      questions: [{ id: 'q-1', attemptId: 'attempt-9', text: 'Which file?', options: [], state: 'open', answer: null }],
    }));
    expect(await screen.findByText('Which file?')).toBeTruthy();
  });
});

describe('TaskTeam', () => {
  it('разбор на лимите: открыть и остановить агента, заново — после остановки; отказаться можно всегда', async () => {
    const attempt = { id: 'attempt-9', stage: 'parse', part: '', state: 'running', agent: 'builtin:developer', model: null, copyPath: null, workId: 'w-1', sessionId: 's-1', reason: 'Out of quota.', resetUnknown: true } as never;
    const limited = { ...proposal!, state: 'parsing' as const, content: null, reason: 'limit' as const, action: 'continue' as const, attempt };
    const call = show(view({ proposal: limited }));
    expect(await screen.findByText(S.flow.team.resetUnknown)).toBeTruthy();
    expect(screen.getByText(S.flow.team.vendorSaid('Out of quota.'))).toBeTruthy();
    expect(screen.getByRole('button', { name: S.flow.team.openSession })).toBeTruthy();
    expect(screen.queryByRole('button', { name: S.flow.team.startOver })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: S.flow.team.stopProcess }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('tasks.flow.stopProcess', expect.objectContaining({ attemptId: 'attempt-9' })));
    fireEvent.click(screen.getByRole('button', { name: S.flow.proposal.dismiss }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('tasks.flow.dismiss', expect.objectContaining({ version: proposal!.version })));
  });

  it('вопрос на разборе не предлагает начать заново', async () => {
    show(view({ proposal: { ...proposal!, state: 'parsing', content: null, reason: 'question', action: 'answer', attempt: { id: 'attempt-9', state: 'interrupted' } as never } }));
    expect(await screen.findByRole('button', { name: S.flow.proposal.dismiss })).toBeTruthy();
    expect(screen.queryByRole('button', { name: S.flow.team.startOver })).toBeNull();
  });

  it('без предложения и запуска раздела нет', async () => {
    const call = show(view({}));
    await act(async () => {});
    expect(call).toHaveBeenCalled();
    expect(document.querySelector('[data-task-team]')).toBeNull();
  });

  it('Start называет версии задачи и предложения, которые видел человек', async () => {
    const call = show(view({ proposal }));
    fireEvent.click(await screen.findByRole('button', { name: S.flow.proposal.start }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('tasks.flow.start', expect.objectContaining({ taskId: task.id, version: task.version, proposalVersion: 3 })));
  });

  it('готовое предложение с живым разбором: причина названа, процесс можно остановить', async () => {
    const call = show(view({ proposal: { ...proposal, reason: 'unknown', action: 'stop-process', attempt: { id: 'attempt-9' } as never } }));
    expect(await screen.findByText(S.flow.team.waitsYou(S.flow.team.reason.unknown))).toBeTruthy();
    expect(screen.getByRole('button', { name: S.flow.proposal.start })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: S.flow.team.stopProcess }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('tasks.flow.stopProcess', { projectId: task.projectId, taskId: task.id, attemptId: 'attempt-9' }));
  });

  it('вопрос на разборе: текст и варианты видны, ответ уходит по номеру вопроса', async () => {
    const call = show(view({
      proposal: { ...proposal, state: 'parsing', content: null, reason: 'question', action: 'answer', attempt: { id: 'attempt-9' } as never },
      questions: [{ id: 'q-1', attemptId: 'attempt-9', text: 'Which file?', options: ['a.md'], state: 'open', answer: null }],
    }));
    expect(await screen.findByText('Which file?')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'a.md' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('tasks.flow.answer', expect.objectContaining({ questionId: 'q-1', answer: 'a.md' })));
  });

  it.each(['permission', 'draft'] as const)('разбор ждёт в терминале (%s): его сессию открывают, а не начинают разбор заново', async reason => {
    const attempt = { id: 'attempt-9', workId: 'w-1', sessionId: 's-1' } as never;
    show(view({ proposal: { ...proposal, state: 'parsing', content: null, reason, action: 'continue', attempt } }));
    fireEvent.click(await screen.findByRole('button', { name: S.flow.team.openSession }));
    // Экран запуска и запрос Чат не показывает.
    await waitFor(() => expect(focus).toHaveBeenCalledWith({ kind: 'session', ref: { projectPath: '/p', workId: 'w-1', sessionId: 's-1' }, view: 'terminal' }, {}));
    expect(screen.getByText(S.flow.team.waitsYou(S.flow.team.reason[reason]))).toBeTruthy();
    expect(screen.queryByRole('button', { name: S.flow.team.startOver })).toBeNull();
  });

  it('копия убирается только после подтверждения показанного списка', async () => {
    const calls = show(view({ run, copies: [{ attemptId: 'attempt-2', stage: 'develop', round: 1, why: 'excluded', files: ['notes.txt'], total: 1, path: '.parley/copy', bytes: 5_000_000 }] }), async (_method, params) => (params['seen'] === undefined
      ? { removed: false, path: '/project/.parley/copy', files: ['notes.txt'], total: 1, bytes: 5_000_000, seen: 'mark' } : { removed: true }));
    fireEvent.click(await screen.findByRole('button', { name: S.flow.team.copies.remove }));
    fireEvent.click(await screen.findByRole('button', { name: S.flow.team.copies.confirmRemove }));
    await waitFor(() => expect(calls.mock.calls.filter(([method]) => method === 'tasks.flow.removeCopy').map(([, params]) => (params as { seen?: string }).seen)).toEqual([undefined, 'mark']));
  });

  it('причины возврата названы по кругам', async () => {
    show(view({ run, returns: [{ round: 1, attemptId: 'attempt-2', stage: 'review', remarks: ['No tests'] }] }));
    expect(await screen.findByText('No tests')).toBeTruthy();
    expect(screen.getByText(S.flow.team.returns)).toBeTruthy();
  });

  it('сдвинутая ветка: приёмка спрашивает и повторяется только с согласия и с новым коммитом', async () => {
    const accepts: Record<string, unknown>[] = [];
    const call = show(view({ run }), async (method, params) => {
      if (method !== 'tasks.flow.accept') return view({ run });
      accepts.push(params);
      if (accepts.length === 1) throw { code: 'conflict', message: 'moved', data: { code: 'flow-branch-moved', branch: 'parley/b-001', branchSha: 'b'.repeat(40) } };
      return view({ run });
    });
    fireEvent.click(await screen.findByRole('button', { name: S.flow.team.accept }));
    fireEvent.click(await screen.findByRole('button', { name: S.flow.team.acceptChecked }));
    await waitFor(() => expect(accepts).toHaveLength(2));
    expect(accepts[0]).not.toHaveProperty('branchSha');
    expect(accepts[1]).toMatchObject({ runId: 'run-1', codeSha: 'a'.repeat(40), branchSha: 'b'.repeat(40) });
    expect(accepts[1]!['commandId']).not.toBe(accepts[0]!['commandId']);
    // «Отменить» называет удавшуюся приёмку.
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
    (vi.mocked(toast).mock.lastCall as unknown as [string, { action: { onClick(): void } }])[1].action.onClick();
    await waitFor(() => expect(call).toHaveBeenCalledWith('tasks.undoMove', expect.objectContaining({ moveCommandId: accepts[1]!['commandId'] })));
  });

  it('Change: человек подтверждает разобранную правку, идущая попытка называется по согласию', async () => {
    const working = { ...run!, state: 'working' as const, held: { attemptId: 'attempt-2', stages: ['develop' as const], droppable: true } };
    const call = show(view({ run: working, criteria: [{ id: 'c-1', text: 'kept', author: 'human', removedAt: null }], agents: [
      { id: 'builtin:developer', name: 'Developer', vendor: 'Claude', model: null, permission: 'auto', reportsHelpers: true },
      { id: 'other', name: 'Other', vendor: 'Codex', model: 'gpt', permission: 'auto', reportsHelpers: true },
    ] }));
    fireEvent.click(await screen.findByRole('button', { name: S.flow.team.change.open }));
    fireEvent.change(document.querySelector('[data-change-stage="develop"]')!, { target: { value: 'other' } });
    fireEvent.click(screen.getByRole('button', { name: S.flow.team.change.review }));
    expect(call).not.toHaveBeenCalledWith('tasks.flow.change', expect.anything());
    expect(screen.getByText(S.flow.team.change.drop)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: S.flow.team.change.apply }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('tasks.flow.change', expect.objectContaining({ runId: 'run-1', attemptId: 'attempt-2', stages: [{ stage: 'develop', was: 'builtin:developer', agent: 'other' }] })));
    // Новое условие — прямо в списке, Enter.
    fireEvent.change(document.querySelector('[data-add-criterion]')!, { target: { value: 'fast' } });
    fireEvent.submit(document.querySelector('[data-add-criterion]')!.closest('form')!);
    await waitFor(() => expect(call).toHaveBeenCalledWith('tasks.flow.criteria', expect.objectContaining({ criteria: [{ id: 'c-1', text: 'kept' }, { text: 'fast' }] })));
  });

  it('остановленный запуск продолжается только по canResume', async () => {
    const call = show(view({ run: { ...run!, state: 'stopping', releasedAt: '2026-12-26T10:00:00.000Z', canResume: true } }));
    fireEvent.click(await screen.findByRole('button', { name: S.flow.team.change.resume }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('tasks.flow.resume', expect.objectContaining({ runId: 'run-1', version: task.version })));
  });

  it('набранное замечание переживает пересоздание панели, отмена его стирает', async () => {
    show(view({ run }));
    fireEvent.click(await screen.findByRole('button', { name: S.flow.team.return }));
    fireEvent.change(screen.getByLabelText(S.flow.team.remark), { target: { value: 'half typed' } });
    cleanup();
    show(view({ run }));
    expect((await screen.findByLabelText(S.flow.team.remark) as HTMLTextAreaElement).value).toBe('half typed');
    fireEvent.click(screen.getByRole('button', { name: S.common.cancel }));
    cleanup();
    show(view({ run }));
    await screen.findByRole('button', { name: S.flow.team.return });
    expect(screen.queryByLabelText(S.flow.team.remark)).toBeNull();
  });

  it('после Stop главная кнопка одна: начать заново — только с подтверждением', async () => {
    const stopped = { ...run!, state: 'stopping' as const, releasedAt: '2026-12-26T10:00:00.000Z', canResume: true };
    const call = show(view({ run: stopped, proposal }));
    fireEvent.click(await screen.findByRole('button', { name: S.flow.proposal.startOver }));
    expect(screen.getByText(S.flow.proposal.startOverNote)).toBeTruthy();
    expect(call).not.toHaveBeenCalledWith('tasks.flow.start', expect.anything());
    fireEvent.click(screen.getByRole('button', { name: S.flow.proposal.startOverConfirm }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('tasks.flow.start', expect.anything()));
  });
});
