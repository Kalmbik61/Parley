/** Команда на карточке: что уходит хосту с предложением, остановкой и приёмкой. */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TaskFlowView } from '@parley/protocol';
import { toast } from 'sonner';
import { S } from '../../shared/strings.js';
import { makeTask } from '../../../test/fixtures/flow-tasks.js';
import { TaskTeam } from './TaskTeam.js';

vi.mock('sonner', () => ({ toast: vi.fn() }));
afterEach(cleanup);

const task = makeTask(1);
const view = (patch: Partial<TaskFlowView>): TaskFlowView => ({
  projectId: task.projectId, seq: 1, criteriaVersion: 1, proposal: null, run: null, attempts: [], criteria: [], checks: [], questions: [], result: null, returns: [], runAttempts: [], copies: [],
  agents: [{ id: 'builtin:developer', name: 'Developer', vendor: 'Claude', model: null, permission: 'auto', reportsHelpers: true }], ...patch,
});
const proposal: TaskFlowView['proposal'] = {
  version: 3, state: 'ready', reason: null, action: null, attempt: null,
  content: { title: 'T', route: 'change', criteria: [{ text: 'kept', author: 'human' }], stages: [{ stage: 'develop', agent: 'builtin:developer', spares: [], why: '', namedByHuman: false }] },
};
const run: TaskFlowView['run'] = {
  id: 'run-1', round: 1, state: 'review', waitReason: null, waits: [], stages: [{ stage: 'develop', agent: 'builtin:developer', spares: [] }] as never,
  headSha: 'a'.repeat(40), branch: 'parley/b-001', branchSha: 'a'.repeat(40), releasedAt: null, parts: [], held: null, canResume: false,
};

function show(first: TaskFlowView, answer: (method: string, params: Record<string, unknown>) => Promise<unknown> = async () => first) {
  const call = vi.fn((method: string, params: Record<string, unknown>) => (method === 'tasks.flow.get' ? Promise.resolve(first) : answer(method, params)));
  render(<TaskTeam bridge={{ call } as never} projectPath="/p" task={task} seq={1} />);
  return call;
}

describe('TaskTeam', () => {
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
    expect(await screen.findByText(S.flow.team.reason.unknown)).toBeTruthy();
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
