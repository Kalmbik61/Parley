import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { AgentActivityItem, DispatchView } from '@parley/protocol';
import { displayLocale } from '../../shared/app-locale.js';
import * as focusTarget from '../attention/focus-target.js';
import { useBoardStore } from '../board/board-store.js';
import { useDispatchStore } from '../board/dispatch-store.js';
import { createFakeBridge } from '../test-utils/fake-bridge.js';
import { S } from '../../shared/strings.js';
import { BLOCK_BODY } from './block-style.js';
import { makeRun } from './fixtures.js';
import { ActivityRuns, RunsList } from './RunsList.js';
import { CardRunDetails } from './CardRunDetails.js';
import { runStateText } from './run-text.js';

const R = S.parleyAgents.runs;
afterEach(cleanup);
const names = (stem: string): string => `Name ${stem}`;

it('пусто — подсказка', () => {
  render(<RunsList runs={[]} agentName={names} onOpen={() => {}} />);
  expect(screen.getByText(R.empty)).toBeTruthy();
});

it('идущий — вращающийся значок, остальные — точка состояния и слово из runStateText', () => {
  const runs = [
    makeRun('r1', { state: 'running' }),
    makeRun('r2', { state: 'failed', reason: 'no-result' }),
    makeRun('r3', { state: 'skipped', reason: 'previous-run-alive' }),
    makeRun('r4', { state: 'queued' }),
  ];
  const { container } = render(<RunsList runs={runs} agentName={names} onOpen={() => {}} />);
  const item = (id: string): HTMLElement => container.querySelector(`[data-run="${id}"]`) as HTMLElement;
  expect(within(item('r1')).getByTestId('agent-state-dot').getAttribute('data-state')).toBe('working');
  expect(item('r1').querySelector('.agent-working-spinner')).not.toBeNull();
  expect(item('r2').querySelector('.agent-working-spinner')).toBeNull();
  expect(within(item('r2')).getByTestId('agent-state-dot').getAttribute('data-state')).toBe('failed');
  expect(within(item('r2')).getByText(runStateText(runs[1]!))).toBeTruthy();
  expect(within(item('r3')).getByText(runStateText(runs[2]!))).toBeTruthy();
  expect(within(item('r4')).getByTestId('agent-state-dot').getAttribute('data-state')).toBe('pending');
});

it('время относительное, имя агента — по файлу, проект и задача в одной строке', () => {
  const recent = new Date(Date.now() - 5 * 60_000).toISOString();
  const { container } = render(<RunsList runs={[makeRun('r1', { createdAt: recent })]} agentName={names} onOpen={() => {}} />);
  expect(screen.getByText('Name a')).toBeTruthy();
  expect(container.textContent).toContain(S.time.minutes(5));
  expect(screen.getByText('proj · Look around')).toBeTruthy();
});

it('длинные итог, задача и имя режутся одной строкой, полный текст — в title', () => {
  const summary = 'S'.repeat(500);
  const task = 'T'.repeat(300);
  const { container } = render(<RunsList runs={[makeRun('r1', { summary, task, projectPath: `/${'p'.repeat(200)}/proj` })]} agentName={names} onOpen={() => {}} />);
  const sum = container.querySelector('[data-run-summary]') as HTMLElement;
  expect(sum.className).toContain('truncate');
  expect(sum.getAttribute('title')).toBe(summary);
  const line = screen.getByText(`proj · ${task}`);
  expect(line.className).toContain('truncate');
  expect(line.getAttribute('title')).toContain(task);
});

it('клик по строке открывает подробности этого запуска', () => {
  const onOpen = vi.fn();
  render(<RunsList runs={[makeRun('r1'), makeRun('r2')]} agentName={names} onOpen={onOpen} />);
  fireEvent.click(screen.getAllByRole('button')[1]!);
  expect(onOpen).toHaveBeenCalledWith('r2');
});

it('чтение запусков не удалось: одна строка, список остаётся', () => {
  render(<RunsList runs={[makeRun('r1')]} agentName={names} onOpen={() => {}} readFailed />);
  expect(screen.getByRole('alert').textContent).toBe(R.readFailed);
  expect(screen.getByRole('button', { name: new RegExp(`^${R.open}`) })).toBeTruthy();
});

it('без сбоя строки нет', () => {
  render(<RunsList runs={[]} agentName={names} onOpen={() => {}} />);
  expect(screen.queryByText(R.readFailed)).toBeNull();
});

it('блок «Runs»: заголовок без линии слева, содержимое на линии', () => {
  render(<RunsList runs={[makeRun('r1')]} agentName={names} onOpen={() => {}} />);
  const section = screen.getByRole('region', { name: S.parleyAgents.runs.title });
  const heading = within(section).getByRole('heading', { name: S.parleyAgents.runs.title });
  expect(heading.className).not.toContain('border-l');
  const body = section.querySelector('ul')!.parentElement!;
  expect(BLOCK_BODY.split(' ').every(c => body.classList.contains(c))).toBe(true);
  expect(body.contains(heading)).toBe(false);
});

it('показывает счётчики хоста, группирует по местным дням и запрашивает выбранное состояние', async () => {
  const bridge = createFakeBridge();
  const today = new Date();
  const dayAgo = (days: number): Date => new Date(today.getFullYear(), today.getMonth(), today.getDate() - days, 12);
  const entry = (id: string, state: AgentActivityItem['state'], startedAt: string): AgentActivityItem => ({
    id, kind: 'run', agent: '(draft)', title: id, state, startedAt,
    source: { kind: 'schedule', name: 'Morning check' },
    ...(state === 'running' ? {} : { endedAt: new Date(Date.parse(startedAt) + 7000).toISOString() }),
  });
  const items = [
    entry('Finished today', 'done', today.toISOString()),
    entry('In queue', 'queued', new Date(Date.now() - 1000).toISOString()),
    entry('Still working', 'running', new Date(Date.now() - 5000).toISOString()),
    entry('Failed yesterday', 'failed', dayAgo(1).toISOString()),
    entry('Earlier result', 'nothing', dayAgo(4).toISOString()),
    entry('Waiting for review', 'waits', dayAgo(5).toISOString()),
  ];
  bridge.setHandler('agents.activity', ({ state }) => ({
    items: items.filter(item => state === undefined || item.state === state),
    counters: { running: 7, waits: 1, failed: 2 },
  }));
  render(<ActivityRuns bridge={bridge} stepsAvailable />);
  const A = R.activity;
  await screen.findByRole('button', { name: /Finished today/ });
  expect(within(screen.getByRole('region', { name: R.title })).getAllByRole('heading').map(heading => heading.textContent)).toEqual([
    A.groups.waits, A.groups.inProgress, A.groups.today, A.groups.yesterday, dayAgo(4).toLocaleDateString(displayLocale(), { dateStyle: 'medium' }),
  ]);
  expect(screen.getByText(A.counterPeriod)).toBeTruthy();
  expect(screen.getByRole('button', { name: `${A.filters.running} 7` })).toBeTruthy();
  expect(screen.getByRole('button', { name: `${A.filters.waits} 1` })).toBeTruthy();
  const finished = within(screen.getByRole('button', { name: /Finished today/ }));
  const waiting = screen.getByRole('button', { name: /Waiting for review/ });
  expect(finished.getByText('(draft)')).toBeTruthy();
  expect(finished.getByText(`${A.sources.schedule} · Morning check`)).toBeTruthy();
  expect(finished.getByText(R.states.done!)).toBeTruthy();
  expect(finished.getByText(A.actions.result)).toBeTruthy();
  const inProgress = screen.getByRole('heading', { name: A.groups.inProgress }).closest('section')!;
  expect(within(inProgress).getAllByRole('button').map(button => button.getAttribute('aria-label'))).toEqual([
    expect.stringContaining('Still working'), expect.stringContaining('In queue'),
  ]);
  expect(finished.getByText(R.details.seconds(7))).toBeTruthy();
  expect(finished.getByTestId('agent-state-dot').getAttribute('data-state')).toBe('done');
  expect(waiting.className).toContain('border-border');
  expect(within(waiting).getByText(R.states.waits!).parentElement?.className).toContain('bg-status-warning-background');
  expect(finished.getByText(R.states.done!).parentElement?.className).toContain('bg-status-success-background');

  const failed = screen.getByRole('button', { name: `${A.filters.failed} 2` });
  fireEvent.click(failed);
  expect(failed.getAttribute('aria-pressed')).toBe('true');
  await screen.findByRole('button', { name: /Failed yesterday/ });
  expect(screen.queryByRole('button', { name: /Still working/ })).toBeNull();
  expect(bridge.calls).toContainEqual({ method: 'agents.activity', params: { limit: 200, state: 'failed' } });
});

it('запись карточки открывает карточку, историю и сессию, а не agents.run', async () => {
  const bridge = createFakeBridge();
  const ref = { projectPath: '/work', workId: 'w-1', sessionId: 's-2' };
  const startedAt = '2026-12-07T10:00:00.000Z';
  const endedAt = '2026-12-07T10:01:00.000Z';
  const record: AgentActivityItem = {
    kind: 'card', id: 'bd1', agent: 'reviewer', title: 'Review the change',
    source: { kind: 'rule', name: 'Review' }, state: 'running',
    startedAt, cardId: 'b-019', sessionRef: ref,
  };
  const dispatch: DispatchView = {
    id: record.id, cardProjectPath: '/board', workProjectPath: ref.projectPath, workId: ref.workId,
    cardId: 'b-019', trigger: 'rule:review', target: { kind: 'role', role: 'parley:reviewer' },
    provider: 'claude', model: null, worktree: false, prompt: '', state: 'running', reason: null, detail: '',
    startAt: startedAt, attempts: 1, label: 'Review session', runRef: 'w-1/s-2', lastSeenAt: null,
    doneAt: null, createdAt: startedAt, updatedAt: startedAt,
  };
  const oldDispatch = useDispatchStore.getState().rows;
  const oldSlots = useBoardStore.getState().slots;
  const focus = vi.spyOn(focusTarget, 'applyFocusTarget').mockReturnValue(true);
  useDispatchStore.setState({ rows: new Map([['/alias', [dispatch]]]) });
  useBoardStore.setState({ slots: new Map([['/alias', {
    live: true, snapshot: {
      projectPath: '/alias', sharedProjectPath: '/board', version: '1',
      file: { relativePath: '.parley/backlog.md', exists: true }, suggestions: [], rule: 'ask', diagnostics: [],
      items: [{ id: 'b-019', title: record.title, details: 'Card description', checked: false, section: null }],
    },
  }]]) });
  let item = record;
  bridge.setHandler('agents.activity', () => ({
    items: [item], counters: { running: Number(item.state === 'running'), waits: 0, failed: 0 },
  }));

  try {
    render(<ActivityRuns bridge={bridge} stepsAvailable />);
    fireEvent.click(await screen.findByRole('button', { name: /Review the change/ }));
    const C = R.activity.card;
    const details = within(screen.getByRole('article'));
    expect(details.getByRole('heading', { name: record.title })).toBeTruthy();
    expect(details.getByText(C.id('b-019'))).toBeTruthy();
    expect(details.getByText('Card description')).toBeTruthy();
    expect(details.getByRole('heading', { name: C.history })).toBeTruthy();
    expect(details.getByText(/Review session/)).toBeTruthy();
    expect(details.getByText(/Rule · Review/)).toBeTruthy();
    expect(details.getByText(R.states.running!)).toBeTruthy();
    fireEvent.click(details.getByRole('button', { name: C.openSession }));
    expect(focus).toHaveBeenCalledWith({ kind: 'session', ref }, expect.anything());

    item = { ...record, state: 'done', endedAt };
    act(() => bridge.emit('board.dispatch.changed', { projectPath: '/board' }));
    expect((await details.findByText(new RegExp(C.ended))).querySelector('time')?.dateTime).toBe(endedAt);
    expect(bridge.calls.some(call => call.method === 'agents.run' || call.method === 'agents.runSteps')).toBe(false);
    fireEvent.click(details.getByRole('button', { name: R.details.back }));
    // Без выбора в узком окне подробности скрыты, в широком остаются у первой строки.
    expect(screen.getByRole('region', { name: R.details.title }).classList.contains('hidden')).toBe(true);
    expect(document.activeElement).toBe(screen.getByRole('button', { name: /Review the change/ }));
  } finally {
    cleanup();
    focus.mockRestore();
    useDispatchStore.setState({ rows: oldDispatch });
    useBoardStore.setState({ slots: oldSlots });
  }
});

it('убирает старые действия, когда выбранная карточка выпадает из обеих выдач после завершения', async () => {
  const bridge = createFakeBridge();
  let item: AgentActivityItem = {
    kind: 'card', id: 'bd1', agent: 'reviewer', title: 'Review the old change',
    source: { kind: 'rule' }, state: 'running', startedAt: '2026-12-07T10:00:00.000Z',
    cardId: 'b-019', sessionRef: { projectPath: '/work', workId: 'w-1', sessionId: 's-2' },
  };
  const history = Array.from({ length: 200 }, (_, index): AgentActivityItem => ({
    ...item, id: `history-${index}`, title: `Completed review ${index}`, state: 'done',
    startedAt: '2026-12-08T10:00:00.000Z', endedAt: '2026-12-08T10:01:00.000Z',
  }));
  bridge.setHandler('agents.activity', ({ state, limit }) => {
    const candidates = item.state === 'running' ? [item, ...history] : [...history, item];
    return {
      items: candidates.filter(row => state === undefined || row.state === state).slice(0, limit),
      counters: { running: Number(item.state === 'running'), waits: 0, failed: 0 },
    };
  });

  render(<ActivityRuns bridge={bridge} stepsAvailable />);
  fireEvent.click(screen.getByRole('button', { name: R.activity.filters.running }));
  fireEvent.click(await screen.findByRole('button', { name: /Review the old change/ }));
  const details = within(screen.getByRole('region', { name: R.details.title }));
  expect(details.getByRole('button', { name: R.activity.card.openSession })).toBeTruthy();

  item = { ...item, state: 'done', endedAt: '2026-12-08T10:02:00.000Z', summary: 'Review complete.' };
  act(() => bridge.emit('board.dispatch.changed', { projectPath: '/work' }));
  expect((await details.findByRole('status')).textContent).toBe(R.details.gone);
  expect(details.queryByRole('button', { name: R.activity.card.openSession })).toBeNull();

  fireEvent.click(details.getByRole('button', { name: R.details.back }));
  expect(screen.queryByRole('region', { name: R.details.title })).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole('button', { name: `${R.activity.filters.running} 0` }));
});

it('own (11.5): у живой записи агента own в Runs нет Open session; законченная его показывает', () => {
  const ref = { projectPath: '/work', workId: 'w-1', sessionId: 's-2' };
  const startedAt = '2026-12-07T10:00:00.000Z';
  const item: AgentActivityItem = {
    kind: 'card', id: 'bd9', agent: 'bug-fixer', title: 'Fix the flaky test', source: { kind: 'run' }, state: 'running',
    startedAt, cardId: 'b-014', sessionRef: ref,
  };
  const dispatch: DispatchView = {
    id: item.id, cardProjectPath: '/board', workProjectPath: ref.projectPath, workId: ref.workId,
    cardId: 'b-014', trigger: 'run', target: { kind: 'role', role: 'parley:bug-fixer' },
    provider: 'claude', model: null, worktree: false, prompt: '', state: 'running', reason: null, detail: '',
    startAt: startedAt, attempts: 1, label: 'S08', runRef: 'w-1/s-2', lastSeenAt: null,
    doneAt: null, createdAt: startedAt, updatedAt: startedAt,
    agent: { stem: 'bug-fixer', name: 'Bug fixer', color: 'olive', mode: 'own' },
  };
  const oldDispatch = useDispatchStore.getState().rows;
  const C = R.activity.card;
  try {
    useDispatchStore.setState({ rows: new Map([['/board', [dispatch]]]) });
    render(<CardRunDetails item={item} agentName="Bug fixer" sourceLabel="Run" onClose={() => {}} />);
    expect(screen.queryByRole('button', { name: C.openSession })).toBeNull();
    cleanup();
    useDispatchStore.setState({ rows: new Map([['/board', [{ ...dispatch, state: 'capturing' }]]]) });
    render(<CardRunDetails item={item} agentName="Bug fixer" sourceLabel="Run" onClose={() => {}} />);
    expect(screen.queryByRole('button', { name: C.openSession })).toBeNull();
    cleanup();
    useDispatchStore.setState({ rows: new Map([['/board', [{ ...dispatch, state: 'done', branch: 'agent/b-014-1', filesChanged: 3 }]]]) });
    render(<CardRunDetails item={{ ...item, state: 'done', endedAt: startedAt }} agentName="Bug fixer" sourceLabel="Run" onClose={() => {}} />);
    expect(screen.getByRole('button', { name: C.openSession })).toBeTruthy();
  } finally {
    useDispatchStore.setState({ rows: oldDispatch });
  }
});

it('показывает задачу, причину и отчёт из activity без загруженной доски', () => {
  const ref = { projectPath: '/other', workId: 'w-1', sessionId: 's-1' };
  const item: AgentActivityItem = {
    id: 'bd100', kind: 'card', title: 'Check summaries', cardId: 'b-100', agent: 'reviewer',
    state: 'waits', source: { kind: 'schedule', name: 'Morning' }, startedAt: '2026-12-07T10:00:00.000Z',
    reason: 'reported-failed', task: 'Check every summary\n\nInclude the older entries.',
  };
  const focus = vi.spyOn(focusTarget, 'applyFocusTarget').mockReturnValue(true);
  try {
    const { rerender } = render(<CardRunDetails item={item} agentName="Reviewer" sourceLabel="Morning" onClose={() => {}} />);
    expect(screen.getByText('Check every summary Include the older entries.')).toBeTruthy();
    expect(screen.getByText(S.board.dispatch.reason['reported-failed'])).toBeTruthy();
    expect(screen.queryByText(R.details.summary)).toBeNull();
    expect(screen.queryByRole('button', { name: R.activity.card.openSession })).toBeNull();

    rerender(<CardRunDetails item={{ ...item, summary: 'Checked all entries.', sessionRef: ref }} agentName="Reviewer" sourceLabel="Morning" onClose={() => {}} />);
    expect(screen.getByText('Checked all entries.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: R.activity.card.openSession }));
    expect(focus).toHaveBeenCalledWith({ kind: 'session', ref }, expect.anything());
  } finally {
    focus.mockRestore();
  }
});

it('различает загрузку, отсутствие запусков, пустой фильтр и ошибку', async () => {
  const bridge = createFakeBridge();
  let reject = false;
  bridge.setHandler('agents.activity', () => {
    if (reject) throw new Error('Offline');
    return { items: [], counters: { running: 0, waits: 0, failed: 0 } };
  });
  render(<ActivityRuns bridge={bridge} stepsAvailable={false} />);
  expect(screen.getByRole('status').textContent).toBe(R.activity.loading);
  await screen.findByText(R.empty);
  fireEvent.click(screen.getByRole('button', { name: `${R.activity.filters.failed} 0` }));
  await screen.findByText(R.activity.noMatches);
  reject = true;
  act(() => bridge.emit('agents.changed', { what: 'runs' }));
  expect((await screen.findByRole('alert')).textContent).toBe(R.readFailed);
});
