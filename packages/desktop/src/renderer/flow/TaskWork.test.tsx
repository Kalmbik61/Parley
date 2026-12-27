/** Полный вид задачи команды: схема, помощники из ленты сессии, круги и журнал. */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { refKey, type TaskEventView, type TaskFlowView } from '@parley/protocol';
import { S } from '../../shared/strings.js';
import { makeTask } from '../../../test/fixtures/flow-tasks.js';
import { useFeedStore } from '../chat/store.js';
import { TaskTeam } from './TaskTeam.js';

afterEach(() => { cleanup(); useFeedStore.setState({ feeds: {} }); });

const task = makeTask(1);
const view: TaskFlowView = {
  projectId: task.projectId, seq: 1, criteriaVersion: 1, proposal: null,
  run: {
    id: 'run-1', round: 2, state: 'working', waitReason: null, waits: [], stages: [{ stage: 'develop', agent: 'dev', spares: [] }] as never,
    headSha: 'a'.repeat(40), branch: null, branchSha: null, releasedAt: null, parts: [], held: null, canResume: false,
  },
  attempts: [{ id: 'a-1', stage: 'develop', state: 'running', agent: 'dev', model: null, copyPath: null, workId: 'w-1', sessionId: 's-1' }],
  criteria: [], checks: [], questions: [], result: null, copies: [],
  runAttempts: [{ id: 'a-0', round: 1, stage: 'develop', part: '', state: 'finished', agent: 'dev', createdAt: '2026-12-26T09:00:00.000Z', startedAt: '2026-12-26T09:00:00.000Z', endedAt: '2026-12-26T09:30:00.000Z' }],
  returns: [{ round: 2, attemptId: 'a-0', stage: 'review', remarks: ['No tests'] }],
  agents: [{ id: 'dev', name: 'Developer', vendor: 'Codex', model: 'gpt', permission: 'auto', reportsHelpers: true }],
};
const event = (seq: number, round: number, data: Record<string, unknown>, kind: TaskEventView['kind'] = 'updated'): TaskEventView => ({
  seq, at: '2026-12-26T10:00:00.000Z', actor: 'u', kind, taskId: task.id, fromColumn: null, toColumn: kind === 'column' ? 'in-progress' : null,
  cycleId: null, runId: 'run-1', round, attemptId: null, data,
});
const helper = (id: string, status: 'running' | 'done', result?: string) => ({
  id, kind: 'agent', at: '2026-12-26T10:00:00.000Z', toolUseId: id, agentId: null, agentType: 'explorer', description: `look ${id}`,
  prompt: null, model: null, background: false, status, toolCount: 0, children: [], ...(result === undefined ? {} : { result }),
});

describe('TaskWork', () => {
  it('схема с возвратами и помощниками под этапом, круг с замечанием и журнал на вкладке', async () => {
    const ref = { projectPath: '/p', workId: 'w-1', sessionId: 's-1' };
    const open = vi.fn();
    useFeedStore.setState({ open, close: vi.fn() });
    const call = vi.fn(async (method: string) => (method === 'tasks.flow.get' ? view : {
      projectId: task.projectId, nextAfter: null,
      events: [event(1, 2, { decision: 'return', note: 'Fix the total' }, 'column'), event(2, 2, { flow: 'stage-finished', stage: 'develop' }), event(3, 2, { flow: 'process', state: 'x' })],
    }));
    render(<TaskTeam bridge={{ call } as never} projectPath="/p" task={task} seq={1} wide />);
    expect((await screen.findAllByText('Developer')).length).toBeGreaterThan(0);
    // Ленту открывает эффект: к появлению текста он мог ещё не сработать.
    await waitFor(() => expect(open).toHaveBeenCalledWith(ref, true));
    // Журнал помощника появился позже — список дополняется сам.
    await act(async () => { useFeedStore.setState({ feeds: { [refKey(ref)]: { items: [helper('one', 'done'), helper('two', 'running')] } as never } }); });
    expect(screen.getByText('look one')).toBeTruthy();
    expect(screen.getAllByText(S.flow.team.full.noResult)).toHaveLength(1);
    expect(document.querySelector('[data-stage-helpers="develop"]')?.textContent).toContain(S.flow.team.full.helpersDone(2, 1));
    // Возврат человека нарисован линией и назван строкой.
    expect(document.querySelector('[data-back="you"]')?.getAttribute('data-back-count')).toBe('1');
    expect(document.querySelector('[data-back-line="you"]')?.textContent).toContain('Fix the total');
    expect(screen.getAllByText('Fix the total').length).toBeGreaterThan(0);
    // Прошлый круг свёрнут, в его строке — время и причина возврата.
    const first = document.querySelector('details[data-round="1"]')!;
    expect(first.hasAttribute('open')).toBe(false);
    expect(first.querySelector('[data-round-time]')?.textContent).toContain('–');
    expect(first.querySelector('[data-round-returned]')?.textContent).toBe(S.flow.team.full.returned('Fix the total'));
    expect(screen.getByText(/No tests/)).toBeTruthy();
    // Служебная запись о процессе в журнал не идёт.
    fireEvent.click(screen.getByRole('tab', { name: new RegExp(S.flow.team.full.log) }));
    expect(screen.getByRole('tab', { name: new RegExp(S.flow.team.full.log) }).textContent).toBe(`${S.flow.team.full.log} 2`);
  });

  it('у попытки — её поставщик и модель, а не нынешние агента', async () => {
    useFeedStore.setState({ open: vi.fn(), close: vi.fn() });
    const ran = { ...view, agents: [{ ...view.agents[0]!, vendor: 'Claude', model: 'opus' }], attempts: [{ ...view.attempts[0]!, vendor: 'Codex', model: 'gpt-6-luna' }] };
    render(<TaskTeam bridge={{ call: vi.fn(async (method: string) => (method === 'tasks.flow.get' ? ran : { projectId: task.projectId, nextAfter: null, events: [] })) } as never}
      projectPath="/p" task={task} seq={1} wide />);
    await screen.findAllByText('Developer');
    expect(document.querySelector('[data-stage="develop"]')?.textContent).toContain('Codex · gpt-6-luna');
    expect(document.body.textContent).not.toContain('Claude · gpt-6-luna');
  });

  it('новый этап не переоткрывает ленты прежних: их помощники не выгружаются', async () => {
    const open = vi.fn(); const close = vi.fn();
    useFeedStore.setState({ open, close });
    let current = view;
    const bridge = { call: vi.fn(async (method: string) => (method === 'tasks.flow.get' ? current : { projectId: task.projectId, nextAfter: null, events: [] })) } as never;
    const shown = render(<TaskTeam bridge={bridge} projectPath="/p" task={task} seq={1} wide />);
    await screen.findAllByText('Developer');
    current = { ...view, seq: 2, attempts: [...view.attempts, { ...view.attempts[0]!, id: 'a-2', stage: 'review', sessionId: 's-2' }] };
    shown.rerender(<TaskTeam bridge={bridge} projectPath="/p" task={task} seq={2} wide />);
    await waitFor(() => expect(open.mock.calls.map(([ref]) => ref.sessionId)).toEqual(['s-1', 's-2']));
    expect(close).not.toHaveBeenCalled();
    shown.unmount();
    expect(close.mock.calls.map(([ref]) => ref.sessionId)).toEqual(['s-1', 's-2']);
  });
});
