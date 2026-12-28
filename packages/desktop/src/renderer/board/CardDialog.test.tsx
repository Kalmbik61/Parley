import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BacklogSnapshot, DispatchView, ProgressResult } from '@parley/protocol';
import { S } from '../../shared/strings.js';
import { CardDialog } from './CardDialog.js';
import type { BoardCard, BoardProject, BacklogRow } from './board-model.js';
import { useBoardStore } from './board-store.js';

import { useDispatchStore } from './dispatch-store.js';
import { useWorksStore } from '../store/works.js';
import { useActivityStore } from '../store/activity.js';
import { useHostStore } from '../store/host.js';
import { activityMap, makeActivity, makeNeed, makeRoom, makeSession, makeWork } from '../test-utils/work-fixtures.js';

const focus = vi.hoisted(() => ({ applyFocusTarget: vi.fn(() => true), buildFocusTargetDeps: vi.fn() }));
vi.mock('../attention/focus-target.js', () => focus);
const actions = vi.hoisted(() => ({ ensureId: vi.fn(async () => ({ id: 'b-001', version: 'v1' })), moveCard: vi.fn(async () => undefined), editCard: vi.fn(async () => undefined), deleteCard: vi.fn(async () => undefined), moveCardToProject: vi.fn(async () => undefined) }));
vi.mock('./board-actions.js', () => actions);
const toast = vi.hoisted(() => vi.fn());
vi.mock('sonner', () => ({ toast }));

let bridge = { call: vi.fn(), on: vi.fn(() => () => {}) };
const snap = (path: string, items: Partial<BacklogRow>[]): BacklogSnapshot => ({
  projectPath: path, sharedProjectPath: path, version: 'v1', file: { relativePath: '.parley/backlog.md', exists: true }, rule: 'problems',
  diagnostics: [], suggestions: [],
  items: items.map((item, i) => ({ id: `b-00${i + 1}`, title: `Item ${i + 1}`, details: 'Old details', checked: false, section: null, ...item })),
});
function card(index = 0): BoardCard {
  const snapshot = snap('/p', [{}, {}]);
  const project: BoardProject = { key: '/p', projectPath: '/p', paths: ['/p'], title: 'p', inbox: false, snapshot, live: true };
  return { project, item: snapshot.items[index]!, state: 'backlog', index };
}
const titleField = (): Element | null => document.querySelector('[data-card-field="title"]');

beforeEach(() => {
  Object.values(actions).forEach(fn => fn.mockClear());
  toast.mockClear();
  bridge = { call: vi.fn(), on: vi.fn(() => () => {}) };
  focus.applyFocusTarget.mockClear();
  useWorksStore.setState({ entries: [] });
  useActivityStore.setState({ byRef: {} });
  useHostStore.setState({ status: { state: 'connected', hostVersion: '0.0.0-test', methods: ['feed.progress', 'sessions.close'] }, connections: 1 });
  useDispatchStore.setState({ supported: true, rows: new Map() });
  useBoardStore.setState({ supported: true, inboxPath: '/inbox', filter: { kind: 'all' },
    slots: new Map([['/p', { snapshot: snap('/p', [{}]), live: true }], ['/q', { snapshot: snap('/q', []), live: true }], ['/inbox', { snapshot: snap('/inbox', []), live: true }]]) });
});
afterEach(cleanup);

describe('CardDialog', () => {
  it('Edit сохраняет заголовок и детали', () => {
    render(<CardDialog bridge={bridge} card={card()} target={null} onClose={vi.fn()} />);
    fireEvent.click(screen.getByText(S.board.edit));
    fireEvent.change(document.querySelector('[data-card-field="title"]')!, { target: { value: 'New title' } });
    fireEvent.click(screen.getByText(S.board.save));
    expect(actions.editCard).toHaveBeenCalledWith(bridge, expect.anything(), { title: 'New title' });
  });

  it('Delete спрашивает подтверждение и удаляет', () => {
    const onClose = vi.fn();
    render(<CardDialog bridge={bridge} card={card()} target={null} onClose={onClose} />);
    fireEvent.click(screen.getByText(S.board.delete));
    expect(screen.getByText(S.board.deleteConfirm)).toBeTruthy();
    expect(actions.deleteCard).not.toHaveBeenCalled();
    fireEvent.click(document.querySelector('[data-card-action="delete-confirm"]')!);
    expect(actions.deleteCard).toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });

  it('Move to project: другие проекты и No project, без своего', () => {
    render(<CardDialog bridge={bridge} card={card()} target={null} onClose={vi.fn()} />);
    const select = document.querySelector('[data-card-field="project"]') as HTMLSelectElement;
    expect([...select.options].map(option => option.value)).toEqual(['', '/q', '/inbox']);
    fireEvent.change(select, { target: { value: '/q' } });
    expect(actions.moveCardToProject).toHaveBeenCalledWith(bridge, expect.anything(), '/q');
  });

  it('перенос только из Backlog', () => {
    render(<CardDialog bridge={bridge} card={{ ...card(), state: 'review' }} target={null} onClose={vi.fn()} />);
    expect(document.querySelector('[data-card-field="project"]')).toBeNull();
  });

  it('Edit → Delete → открыть другую карточку — формы правки нет', () => {
    const onClose = vi.fn();
    const view = render(<CardDialog bridge={bridge} card={card(0)} target={null} onClose={onClose} />);
    fireEvent.click(screen.getByText(S.board.edit));
    expect(titleField()).toBeTruthy();
    fireEvent.click(screen.getByText(S.board.delete));
    fireEvent.click(document.querySelector('[data-card-action="delete-confirm"]')!);
    expect(onClose).toHaveBeenCalled();
    // Владелец закрыл диалог и открыл другую карточку.
    view.rerender(<CardDialog bridge={bridge} card={null} target={null} onClose={onClose} />);
    view.rerender(<CardDialog bridge={bridge} card={card(1)} target={null} onClose={onClose} />);
    expect(screen.getByText('Item 2')).toBeTruthy();
    expect(titleField()).toBeNull();
    expect(document.querySelector('[data-card-action="edit"]')!.hasAttribute('disabled')).toBe(false);
  });

  it('Edit → Move to project → открыть другую карточку — формы правки нет', () => {
    const onClose = vi.fn();
    const view = render(<CardDialog bridge={bridge} card={card(0)} target={null} onClose={onClose} />);
    fireEvent.click(screen.getByText(S.board.edit));
    expect(titleField()).toBeTruthy();
    fireEvent.change(document.querySelector('[data-card-field="project"]')!, { target: { value: '/q' } });
    expect(onClose).toHaveBeenCalled();
    view.rerender(<CardDialog bridge={bridge} card={null} target={null} onClose={onClose} />);
    view.rerender(<CardDialog bridge={bridge} card={card(1)} target={null} onClose={onClose} />);
    expect(titleField()).toBeNull();
  });

  it('другая карточка без закрытия не наследует правку', () => {
    const view = render(<CardDialog bridge={bridge} card={card(0)} target={null} onClose={vi.fn()} />);
    fireEvent.click(screen.getByText(S.board.edit));
    expect(titleField()).toBeTruthy();
    view.rerender(<CardDialog bridge={bridge} card={card(1)} target={null} onClose={vi.fn()} />);
    expect(titleField()).toBeNull();
  });

  it('перенос отклонён — cantMove', async () => {
    // Настоящее действие вместо подставного: тост ставит оно, диалог только зовёт его.
    const real = await vi.importActual<typeof import('./board-actions.js')>('./board-actions.js');
    actions.moveCardToProject.mockImplementationOnce(real.moveCardToProject);
    bridge.call.mockRejectedValue({ code: 'conflict', message: 'backlog-conflict' });
    render(<CardDialog bridge={bridge} card={card()} target={null} onClose={vi.fn()} />);
    fireEvent.change(document.querySelector('[data-card-field="project"]')!, { target: { value: '/q' } });
    await waitFor(() => expect(toast).toHaveBeenCalledWith(S.board.cantMove));
    expect(toast).not.toHaveBeenCalledWith(S.board.changed);
    expect(bridge.call).toHaveBeenCalledWith('backlog.transfer', { projectPath: '/p', id: 'b-001', version: 'v1', toProjectPath: '/q' });
  });
});

const agent = { stem: 'ui-fixer', name: 'UI fixer', color: 'teal', mode: 'session' } as const;

function putDispatch(patch: Partial<DispatchView>): void {
  const now = new Date().toISOString();
  const record: DispatchView = {
    id: 'bd7', cardProjectPath: '/p', workProjectPath: '/p', cardId: 'b-001', workId: 'w-01',
    trigger: 'delegate', target: { kind: 'role', role: 'builtin:executor' }, provider: 'claude', model: null,
    worktree: false, prompt: '', state: 'waiting', reason: null, detail: '', attempts: 0,
    startAt: new Date(Date.now() + 60_000).toISOString(), createdAt: now, updatedAt: now,
    label: null, runRef: null, lastSeenAt: null, doneAt: null, ...patch,
  };
  useDispatchStore.setState({ rows: new Map([['/p', [record, { ...record, id: 'bd8', cardId: 'b-002',
    target: { kind: 'role', role: 'builtin:planner' }, agent: null }]]]) });
}

describe('Result in Review', () => {
  const C = S.board.reviewResult;
  const reviewAt = '2026-12-13T10:00:00Z';
  const reviewerStart = '2026-12-13T10:01:00Z';
  const reviewerDone = '2026-12-13T10:02:00Z';
  const author = makeSession('s-01', 'Author', { lifecycle: 'closed', resultAt: reviewAt, summarySource: 'agent',
    summary: 'Implemented the fix.\n\nVerified two cases.', artifacts: [{ kind: 'test', path: 'checks/result.txt' }] });
  const ref = { projectPath: '/p', workId: 'w-01', sessionId: 's-01' };
  const reviewCard = (taken = 'w-01/s-01'): BoardCard => {
    const base = card();
    return { ...base, state: 'review', item: { ...base.item, taken, review: reviewAt } };
  };
  const resultPanel = (): HTMLElement => document.querySelector<HTMLElement>('[data-board-review-result]')!;
  const support = (...methods: string[]): void => {
    useHostStore.setState({ status: { state: 'connected', hostVersion: '0.0.0-test', methods } });
  };

  beforeEach(() => useDispatchStore.setState({ rows: new Map([['/p', []]]) }));

  it('shows the whole report, author, time and text-only artifacts before the ticket details', () => {
    useWorksStore.setState({ entries: [makeWork('w-01', { projectPath: '/p', sessions: [author] }),
      makeWork('w-01', { projectPath: '/q', sessions: [{ ...author, summary: 'Report from another project' }] })] });
    render(<CardDialog bridge={bridge} card={reviewCard()} target={null} onClose={vi.fn()} />);

    const panel = resultPanel();
    expect(within(panel).getByText(/Implemented the fix/).textContent).toBe(author.summary);
    expect(within(panel).getByRole('heading', { name: /Latest session report.*Author/ })).toBeTruthy();
    expect(panel.querySelector('time')?.dateTime).toBe(reviewAt);
    expect(within(panel).getByText('checks/result.txt').closest('a, button')).toBeNull();
    expect(screen.queryByText('Report from another project')).toBeNull();
    expect(panel.compareDocumentPosition(screen.getByText('Old details')) & window.Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(panel).queryByRole('button', { name: C.loadChanges })).toBeNull();
    expect(bridge.call).not.toHaveBeenCalled();
  });

  it('shows each submission’s own text, time and artifacts and hides changes for a neighboring manual card', async () => {
    const first = reviewCard();
    const second = { ...first, item: { ...first.item, id: 'b-002', review: reviewerDone } };
    const manual = { ...first, item: { ...first.item, id: 'b-003', review: reviewerDone } };
    const later = {
      ...author, resultAt: reviewerStart, summary: 'Second submission', artifacts: [{ kind: 'doc', path: 'second.md' }],
      worktree: { path: '/p-wt', branch: 'work', base: 'main', createdAt: reviewAt },
      boardReports: [
        { cardIds: ['b-001'], reviewAt, summary: author.summary!, artifacts: author.artifacts },
        { cardIds: ['b-002'], reviewAt: reviewerDone, summary: 'Second submission', artifacts: [{ kind: 'doc', path: 'second.md' }] },
      ],
    };
    useWorksStore.setState({ entries: [makeWork('w-01', { projectPath: '/p', sessions: [later] })] });
    support('worktrees.diff');
    bridge.call.mockResolvedValue({ files: [{ path: 'patch.ts' }], patch: '+live change' });
    const view = render(<CardDialog bridge={bridge} card={first} target={null} onClose={vi.fn()} />);

    let panel = within(resultPanel());
    expect(panel.getByRole('heading', { name: /Submitted report · .*Author/ })).toBeTruthy();
    expect(panel.getByText(/Implemented the fix/).textContent).toBe(author.summary);
    expect(resultPanel().querySelector('time')?.dateTime).toBe(reviewAt);
    expect(panel.getByText('checks/result.txt')).toBeTruthy();
    expect(panel.queryByText('second.md')).toBeNull();
    expect(panel.getByText(/^Current changes in the session’s worktree/)).toBeTruthy();
    fireEvent.click(panel.getByRole('button', { name: C.loadChanges }));
    expect(await panel.findByText('+live change')).toBeTruthy();

    view.rerender(<CardDialog bridge={bridge} card={second} target={null} onClose={vi.fn()} />);
    panel = within(resultPanel());
    expect(panel.getByRole('heading', { name: /Submitted report · .*Author/ })).toBeTruthy();
    expect(resultPanel().querySelector('time')?.dateTime).toBe(reviewerDone);
    expect(panel.getByText('Second submission')).toBeTruthy();
    expect(panel.getByText('second.md')).toBeTruthy();
    expect(panel.queryByText('checks/result.txt')).toBeNull();
    expect(panel.queryByText('+live change')).toBeNull();

    view.rerender(<CardDialog bridge={bridge} card={manual} target={null} onClose={vi.fn()} />);
    panel = within(resultPanel());
    expect(panel.getByText(C.noReport)).toBeTruthy();
    expect(panel.getByText(C.unavailable)).toBeTruthy();
    expect(panel.queryByText('Second submission')).toBeNull();
    expect(panel.queryByRole('button', { name: C.loadChanges })).toBeNull();
  });

  it('omits a later legacy report and unrelated live changes from a manual card', () => {
    useWorksStore.setState({ entries: [makeWork('w-01', { projectPath: '/p', sessions: [{ ...author, resultAt: reviewerDone }] })] });
    support('changes.project');
    render(<CardDialog bridge={bridge} card={reviewCard()} target={null} onClose={vi.fn()} />);

    const panel = within(resultPanel());
    expect(panel.getByText(C.noReport)).toBeTruthy();
    expect(panel.getByText(C.unavailable)).toBeTruthy();
    expect(panel.queryByText(/Implemented the fix/)).toBeNull();
    expect(panel.queryByRole('button', { name: C.loadChanges })).toBeNull();
  });

  it('distinguishes an unidentifiable target from an assigned session without an agent report', () => {
    useWorksStore.setState({ entries: [makeWork('w-01', { projectPath: '/p', sessions: [{ ...author, summarySource: 'auto' }] }),
      makeWork('w-01', { projectPath: '/q', sessions: [makeSession('s-02', 'Other project', { summarySource: 'agent', summary: 'Other report' })] })] });
    const view = render(<CardDialog bridge={bridge} card={reviewCard('w-01/s-02')} target={null} onClose={vi.fn()} />);
    expect(within(resultPanel()).getByText(C.noTarget)).toBeTruthy();
    expect(screen.queryByText('Other report')).toBeNull();

    view.rerender(<CardDialog bridge={bridge} card={reviewCard()} target={null} onClose={vi.fn()} />);
    expect(within(resultPanel()).getByText(C.noReport)).toBeTruthy();
    expect(screen.queryByText(/Implemented the fix/)).toBeNull();
  });

  it('labels the room lead’s latest report even if all room sessions are closed', () => {
    const room = { ...makeRoom('r-01', 'Work room'), lead: 's-01', members: ['s-01', 's-02'] };
    const other = { ...author, id: 's-02', summary: 'Report by another member' };
    useWorksStore.setState({ entries: [makeWork('w-01', { projectPath: '/p', sessions: [author, other], rooms: [room] })] });
    render(<CardDialog bridge={bridge} card={reviewCard('w-01/r-01')} target={null} onClose={vi.fn()} />);

    expect(within(resultPanel()).getByRole('heading', { name: /Room lead’s latest report.*Author/ })).toBeTruthy();
    expect(screen.queryByText('Report by another member')).toBeNull();
  });

  it('credits the room member who submitted and hides an ambiguous submission', () => {
    const room = { ...makeRoom('r-01', 'Work room'), lead: 's-01', members: ['s-01', 's-02'] };
    const snapshot = { cardIds: ['b-001'], reviewAt, summary: 'Room member submission', artifacts: [] };
    const member = makeSession('s-02', 'Member', { lifecycle: 'closed', boardReports: [snapshot] });
    const workWith = (lead = author) => makeWork('w-01', { projectPath: '/p', sessions: [lead, member], rooms: [room] });
    useWorksStore.setState({ entries: [workWith()] });
    render(<CardDialog bridge={bridge} card={reviewCard('w-01/r-01')} target={null} onClose={vi.fn()} />);

    const panel = within(resultPanel());
    expect(panel.getByRole('heading', { name: /Submitted report · .*Member/ })).toBeTruthy();
    expect(panel.getByText('Room member submission')).toBeTruthy();
    act(() => useWorksStore.setState({ entries: [workWith({ ...author, boardReports: [snapshot] })] }));
    expect(panel.getByText(C.noRoomReport)).toBeTruthy();
    expect(panel.queryByText('Room member submission')).toBeNull();
    expect(panel.queryByText(/Implemented the fix/)).toBeNull();
  });

  it('shows the rule reviewer separately for this Review visit only', () => {
    const reviewer = makeSession('s-02', 'Reviewer', { lifecycle: 'closed', summarySource: 'agent',
      resultAt: reviewerDone, summary: 'The reviewer checked the diff.' });
    useWorksStore.setState({ entries: [makeWork('w-01', { projectPath: '/p', sessions: [author, reviewer] })] });
    putDispatch({ trigger: 'rule:review', state: 'done', createdAt: reviewerStart, runRef: 'w-01/s-02' });
    const next = reviewCard();
    const view = render(<CardDialog bridge={bridge} card={next} target={null} onClose={vi.fn()} />);
    const panel = within(resultPanel());
    expect(panel.getByText(/Implemented the fix/)).toBeTruthy();
    expect(panel.getByRole('heading', { name: /Reviewer’s report.*Reviewer/ })).toBeTruthy();
    expect(panel.getByText('The reviewer checked the diff.')).toBeTruthy();

    act(() => putDispatch({ trigger: 'rule:review', state: 'done', createdAt: reviewerStart, runRef: 'w-01/s-02', workProjectPath: '/q' }));
    expect(panel.queryByText('The reviewer checked the diff.')).toBeNull();
    act(() => putDispatch({ trigger: 'rule:review', state: 'done', createdAt: reviewerStart, runRef: 'w-01/s-02' }));
    view.rerender(<CardDialog bridge={bridge} card={{ ...next, item: { ...next.item, review: '2026-12-13T11:00:00Z' } }} target={null} onClose={vi.fn()} />);
    expect(panel.queryByText('The reviewer checked the diff.')).toBeNull();
    expect(panel.queryByText(/Implemented the fix/)).toBeNull();
  });

  it('requests the finished own result by exact row ID, even with no agent metadata', async () => {
    const resultAt = '2026-12-13T09:59:00Z';
    useWorksStore.setState({ entries: [makeWork('w-01', { projectPath: '/p', sessions: [{ ...author, resultAt }] })] });
    putDispatch({ state: 'done', runRef: 'w-01/s-01', filesChanged: 1, branch: 'agent/result', agent: null,
      createdAt: '2026-12-13T09:00:00Z', doneAt: reviewerDone });
    const rows = useDispatchStore.getState().rows.get('/p')!;
    useDispatchStore.setState({ rows: new Map([['/p', [
      { ...rows[0]!, id: 'bd10', cardProjectPath: '/q' }, { ...rows[0]!, id: 'bd11', runRef: 'w-01/s-99' }, ...rows,
    ]]]) });
    support('board.dispatch.resultDiff');
    bridge.call.mockResolvedValue({ files: ['src/fix.ts'], patch: '+fixed behavior', truncated: true });
    render(<CardDialog bridge={bridge} card={reviewCard()} target={null} onClose={vi.fn()} />);

    expect(bridge.call).not.toHaveBeenCalled();
    expect(within(resultPanel()).getByRole('heading', { name: /Latest session report.*Author/ })).toBeTruthy();
    fireEvent.click(within(resultPanel()).getByRole('button', { name: C.loadChanges }));
    expect(bridge.call.mock.calls).toEqual([['board.dispatch.resultDiff', { rowId: rows[0]!.id }]]);
    expect(await within(resultPanel()).findByText('src/fix.ts')).toBeTruthy();
    expect(within(resultPanel()).getByText('+fixed behavior')).toBeTruthy();
    expect(within(resultPanel()).getByText(C.truncated)).toBeTruthy();
  });

  it('says that changes were omitted when the host left files out of the list', async () => {
    useWorksStore.setState({ entries: [makeWork('w-01', { projectPath: '/p', sessions: [author] })] });
    support('changes.project');
    bridge.call.mockResolvedValue({ files: [], patch: '', stats: { additions: 0, deletions: 0 }, branch: 'main', omittedUntracked: 3 });
    render(<CardDialog bridge={bridge} card={reviewCard()} target={null} onClose={vi.fn()} />);
    fireEvent.click(within(resultPanel()).getByRole('button', { name: C.loadChanges }));
    expect(await within(resultPanel()).findByText(C.truncated)).toBeTruthy();
  });

  it('does not use a legacy report that predates the exact dispatch', () => {
    useWorksStore.setState({ entries: [makeWork('w-01', { projectPath: '/p', sessions: [{ ...author, resultAt: '2026-12-13T08:00:00Z' }] })] });
    putDispatch({ state: 'running', runRef: 'w-01/s-01', createdAt: '2026-12-13T09:00:00Z' });
    support('changes.project');
    render(<CardDialog bridge={bridge} card={reviewCard()} target={null} onClose={vi.fn()} />);

    const panel = within(resultPanel());
    expect(panel.getByText(C.noReport)).toBeTruthy();
    expect(panel.queryByText(/Implemented the fix/)).toBeNull();
    expect(panel.getByRole('button', { name: C.loadChanges })).toBeTruthy();
  });

  it('keeps an exact submission but withholds a saved own patch from an earlier Review visit', () => {
    const snapshot = { cardIds: ['b-001'], reviewAt, summary: author.summary!, artifacts: author.artifacts };
    useWorksStore.setState({ entries: [makeWork('w-01', { projectPath: '/p', sessions: [{ ...author, boardReports: [snapshot] }] })] });
    putDispatch({ state: 'done', runRef: 'w-01/s-01', filesChanged: 1, branch: 'agent/previous',
      createdAt: '2026-12-13T08:00:00Z', doneAt: '2026-12-13T09:00:00Z' });
    support('board.dispatch.resultDiff');
    render(<CardDialog bridge={bridge} card={reviewCard()} target={null} onClose={vi.fn()} />);

    const panel = within(resultPanel());
    expect(panel.getByText(/Implemented the fix/)).toBeTruthy();
    expect(panel.getByText(C.unavailable)).toBeTruthy();
    expect(panel.queryByRole('button', { name: C.loadChanges })).toBeNull();
  });

  it('loads changes from the archived author’s exact project and clears them when that work disappears', async () => {
    const repo = makeWork('w-01', { projectPath: '/p', sessions: [{ ...author, summary: 'Main checkout report' }] });
    const linkedRef = { ...ref, projectPath: '/p/wt' };
    const linked = makeWork('w-01', { projectPath: linkedRef.projectPath, status: 'archived', sessions: [author] });
    useWorksStore.setState({ entries: [repo, linked] });
    useDispatchStore.setState({ rows: new Map() });
    support('changes.project');
    bridge.call.mockResolvedValue({ files: [{ path: 'linked.ts' }], patch: '+linked change' });
    render(<CardDialog bridge={bridge} card={reviewCard()} target={null} onClose={vi.fn()} />);

    const panel = within(resultPanel());
    expect(panel.queryByText('Main checkout report')).toBeNull();
    expect(panel.queryByRole('button', { name: C.loadChanges })).toBeNull();
    act(() => putDispatch({ state: 'done', runRef: 'w-01/s-01', workProjectPath: linkedRef.projectPath }));
    expect(panel.getByText(/Implemented the fix/)).toBeTruthy();
    expect(bridge.call).not.toHaveBeenCalled();
    fireEvent.click(panel.getByRole('button', { name: C.loadChanges }));
    expect(bridge.call.mock.calls).toEqual([['changes.project', { ref: linkedRef, patch: true }]]);
    expect(await panel.findByText('+linked change')).toBeTruthy();

    act(() => useWorksStore.setState({ entries: [repo] }));
    expect(panel.getByText(C.noTarget)).toBeTruthy();
    expect(panel.getByText(C.unavailable)).toBeTruthy();
    expect(panel.queryByRole('button', { name: C.loadChanges })).toBeNull();
    expect(panel.queryByText('+linked change')).toBeNull();
    expect(panel.queryByText('Main checkout report')).toBeNull();
  });

  it.each(['work ID mismatch', 'multiple exact dispatches'])('shows an unavailable result for %s', contradiction => {
    useWorksStore.setState({ entries: [makeWork('w-01', { projectPath: '/p', sessions: [author] })] });
    putDispatch({ state: 'done', runRef: 'w-01/s-01', workId: contradiction === 'work ID mismatch' ? 'w-02' : 'w-01' });
    if (contradiction === 'multiple exact dispatches') {
      const rows = useDispatchStore.getState().rows.get('/p')!;
      useDispatchStore.setState({ rows: new Map([['/p', [...rows, { ...rows[0]!, id: 'bd9', workProjectPath: '/p/wt' }]]]) });
    }
    support('changes.project');
    render(<CardDialog bridge={bridge} card={reviewCard()} target={null} onClose={vi.fn()} />);

    const panel = within(resultPanel());
    expect(panel.getByText(C.noTarget)).toBeTruthy();
    expect(panel.getByText(C.unavailable)).toBeTruthy();
    expect(panel.queryByText(/Implemented the fix/)).toBeNull();
    expect(panel.queryByRole('button', { name: C.loadChanges })).toBeNull();
    expect(bridge.call).not.toHaveBeenCalled();
  });

  it('loads a closed session’s worktree on demand and still shows its report for an empty diff', async () => {
    const worktree = { path: '/p-wt', branch: 'work', base: 'main', createdAt: reviewAt };
    useWorksStore.setState({ entries: [makeWork('w-01', { projectPath: '/p', sessions: [{ ...author, worktree }] })] });
    support('worktrees.diff');
    bridge.call.mockResolvedValue({ files: [], patch: '' });
    render(<CardDialog bridge={bridge} card={reviewCard()} target={null} onClose={vi.fn()} />);

    expect(bridge.call).not.toHaveBeenCalled();
    fireEvent.click(within(resultPanel()).getByRole('button', { name: C.loadChanges }));
    expect(bridge.call.mock.calls).toEqual([['worktrees.diff', { ref, patch: true }]]);
    expect(await within(resultPanel()).findByText(C.empty)).toBeTruthy();
    expect(within(resultPanel()).getByText(/Implemented the fix/)).toBeTruthy();
  });

  it('labels the shared folder and distinguishes failure from an unavailable source', async () => {
    useWorksStore.setState({ entries: [makeWork('w-01', { projectPath: '/p', sessions: [author] })] });
    support('changes.project');
    bridge.call.mockRejectedValueOnce({ code: 'internal', message: 'git failed' })
      .mockRejectedValueOnce({ code: 'not_found', message: 'source missing' });
    render(<CardDialog bridge={bridge} card={reviewCard()} target={null} onClose={vi.fn()} />);

    const panel = within(resultPanel());
    expect(panel.getByText(C.sources.project)).toBeTruthy();
    fireEvent.click(panel.getByRole('button', { name: C.loadChanges }));
    expect(await panel.findByText(C.failed)).toBeTruthy();
    expect(bridge.call).toHaveBeenLastCalledWith('changes.project', { ref, patch: true });
    fireEvent.click(panel.getByRole('button', { name: C.loadChanges }));
    expect(await panel.findByText(C.unavailable)).toBeTruthy();
  });
});

describe('Card side panel', () => {
  it('показывает карточку, агента и историю; открывает сессию и возвращает карточку в Backlog', () => {
    const ref = { projectPath: '/p', workId: 'w-01', sessionId: 's-01' };
    useWorksStore.setState({ entries: [makeWork('w-01', { projectPath: '/p', sessions: [makeSession('s-01', 'UI fixer')] })] });
    putDispatch({ agent, state: 'running', target: { kind: 'role', role: 'parley:ui-fixer' }, attempts: 1, label: 'S01', runRef: 'w-01/s-01' });
    const activeCard = { ...card(), state: 'in-progress' } as const;
    const onClose = vi.fn();
    render(<CardDialog bridge={bridge} card={activeCard} target={null} onClose={onClose} />);
    expect(screen.getByRole('dialog', { name: 'Item 1' })).toBeTruthy();
    expect(screen.getByText('b-001')).toBeTruthy();
    expect(screen.getByText(S.board.columns.inProgress)).toBeTruthy();
    expect(screen.getByText('Old details')).toBeTruthy();
    expect(screen.getByText(agent.name)).toBeTruthy();
    expect(screen.getByText('Claude · Works in a session')).toBeTruthy();
    expect(screen.getByText(/^Working/)).toBeTruthy();
    expect(screen.getByRole('heading', { name: S.board.activity })).toBeTruthy();
    expect(screen.getByText(/Attempt 1 started: S01/)).toBeTruthy();
    expect(screen.queryByText(/Delegated to Planner/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: S.board.openSession }));
    expect(focus.applyFocusTarget).toHaveBeenCalledWith({ kind: 'session', ref }, undefined);
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: S.board.backToBacklog }));
    expect(actions.moveCard).toHaveBeenCalledWith(bridge, activeCard, 'backlog');
  });

  const fixer = { stem: 'bug-fixer', name: 'Bug fixer', color: 'olive', mode: 'own' } as const;

  it('own (11.5): у живой записи нет Open session, только Stop с подтверждением; session остаётся открываемой', async () => {
    const ref = { projectPath: '/p', workId: 'w-01', sessionId: 's-01' };
    useWorksStore.setState({ entries: [makeWork('w-01', { projectPath: '/p', sessions: [makeSession('s-01', 'Bug fixer')] })] });
    putDispatch({ agent: fixer, state: 'running', target: { kind: 'role', role: 'parley:bug-fixer' }, attempts: 1, label: 'S01', runRef: 'w-01/s-01' });
    bridge.call.mockResolvedValue(undefined);
    render(<CardDialog bridge={bridge} card={{ ...card(), state: 'in-progress' }} target={null} onClose={vi.fn()} />);
    expect(screen.getByText('Claude · Works on its own')).toBeTruthy();
    expect(screen.queryByRole('button', { name: S.board.openSession })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: S.board.stopRun }));
    expect(screen.getByText(S.board.stopRunConfirm)).toBeTruthy();
    fireEvent.click(screen.getAllByRole('button', { name: S.board.stopRun }).at(-1)!);
    await waitFor(() => expect(bridge.call).toHaveBeenCalledWith('sessions.close', { ref }));
    expect(focus.applyFocusTarget).not.toHaveBeenCalled();
  });

  it('own (11.5): starting — Stop отменяет запись, Open session нет; capturing — «Collecting the changes…» без кнопок', () => {
    useWorksStore.setState({ entries: [makeWork('w-01', { projectPath: '/p', sessions: [makeSession('s-01', 'Bug fixer')] })] });
    putDispatch({ agent: fixer, state: 'starting', target: { kind: 'role', role: 'parley:bug-fixer' }, runRef: 'w-01/s-01' });
    render(<CardDialog bridge={bridge} card={card()} target={null} onClose={vi.fn()} />);
    expect(screen.queryByRole('button', { name: S.board.openSession })).toBeNull();
    expect(screen.getByRole('button', { name: S.board.stopRun })).toBeTruthy();
    cleanup();
    putDispatch({ agent: fixer, state: 'capturing', target: { kind: 'role', role: 'parley:bug-fixer' }, attempts: 1, runRef: 'w-01/s-01' });
    render(<CardDialog bridge={bridge} card={{ ...card(), state: 'review' }} target={null} onClose={vi.fn()} />);
    expect(document.querySelector('[data-board-dispatch="capturing"]')!.textContent).toBe(S.board.dispatch.capturing);
    expect(screen.queryByRole('button', { name: S.board.openSession })).toBeNull();
    expect(screen.queryByRole('button', { name: S.board.stopRun })).toBeNull();
  });

  it('own (11.5): итог в панели — ветка, число файлов и копирование имени', () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    putDispatch({ agent: fixer, state: 'done', target: { kind: 'role', role: 'parley:bug-fixer' }, attempts: 1, branch: 'agent/b-001-1', filesChanged: 3 });
    render(<CardDialog bridge={bridge} card={{ ...card(), state: 'review' }} target={null} onClose={vi.fn()} />);
    const line = document.querySelector('[data-board-branch="branch"]') as HTMLElement;
    expect(line.textContent).toBe(`${S.board.dispatch.branch}agent/b-001-13 files changed`);
    fireEvent.click(screen.getByRole('button', { name: S.board.dispatch.copyName }));
    expect(writeText).toHaveBeenCalledWith('agent/b-001-1');
  });

  it('показывает обычную роль и её историю без аватара агента', () => {
    putDispatch({ agent: null });
    render(<CardDialog bridge={bridge} card={card()} target={null} onClose={vi.fn()} />);
    expect(screen.getByText(/Starts in .*Executor.*Claude/)).toBeTruthy();
    expect(screen.getByText(/Delegated to Executor/)).toBeTruthy();
    expect(document.querySelector('[data-board-agent]')).toBeNull();
    expect(screen.queryByRole('button', { name: S.board.changeAgent })).toBeNull();
  });

  it('запись без сессии обновляет отсчёт и не предлагает открыть сессию', () => {
    vi.useFakeTimers();
    try {
      putDispatch({ agent, target: { kind: 'role', role: 'parley:ui-fixer' } });
      render(<CardDialog bridge={bridge} card={card()} target={null} onClose={vi.fn()} />);
      expect(screen.getByText('Starts in 1:00')).toBeTruthy();
      expect(screen.getByRole('progressbar')).toBeTruthy();
      act(() => vi.advanceTimersByTime(2000));
      expect(screen.getByText('Starts in 0:58')).toBeTruthy();
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  });

  it('Change agent заменяет назначение только после подтверждения', async () => {
    putDispatch({ agent });
    useWorksStore.setState({ entries: [makeWork('w-01', { projectPath: '/p' })] });
    const answers: Record<string, unknown> = {
      'providers.list': { providers: [{ id: 'claude', label: 'Claude', available: true, agentModes: { session: { ok: true } } }] },
      'agents.list': { agents: [{ ...agent, id: 'parley:replacer', stem: 'replacer', name: 'Replacement', provider: 'claude' }], modesReady: ['session'] },
      'worktrees.available': { available: false },
      'board.dispatch.list': [],
    };
    bridge.call.mockImplementation(async (method: string) => answers[method]);
    render(<CardDialog bridge={bridge} card={card()} target={null} onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: S.board.changeAgent }));
    expect(screen.getByRole('dialog', { name: S.board.dispatch.delegateTitle })).toBeTruthy();
    expect(bridge.call).not.toHaveBeenCalledWith('board.dispatch.cancel', expect.anything());
    fireEvent.click(await screen.findByRole('button', { name: /Replacement/ }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: S.board.dispatch.delegateGo })); });
    const writes = bridge.call.mock.calls.filter(([method]) => method === 'board.dispatch.cancel' || method === 'board.dispatch.delegate');
    expect(writes).toEqual([
      ['board.dispatch.cancel', { rowId: 'bd7' }],
      ['board.dispatch.delegate', { projectPath: '/p', workProjectPath: '/p', workId: 'w-01', cardId: 'b-001',
        target: { kind: 'role', role: 'parley:replacer' }, provider: 'claude', model: null, worktree: false }],
    ]);
  });

  const runRef = { projectPath: '/work', workId: 'w-01', sessionId: 's-01' };

  /** Работающий запуск карточки `/p` и всё, что спрашивает форма замены агента. */
  function setUpChange(state: 'waiting' | 'running' | 'needs-you') {
    const work = makeWork('w-01', { projectPath: '/work', sessions: [makeSession('s-01', 'Run')] });
    useWorksStore.setState({ entries: [work, makeWork('w-02', { projectPath: '/p' })] });
    putDispatch({ agent, state, workProjectPath: '/work', ...(state === 'waiting' ? {} : { runRef: 'w-01/s-01' }) });
    const taken = { ...snap('/p', [{ state: 'in-progress' }]), version: 'v2' };
    const answers: Record<string, unknown> = {
      'providers.list': { providers: [{ id: 'claude', label: 'Claude', available: true, agentModes: { session: { ok: true } } }] },
      'agents.list': { agents: [{ ...agent, id: 'parley:replacer', stem: 'replacer', name: 'Replacement', provider: 'claude' }], modesReady: ['session'] },
      'worktrees.available': { available: false },
      'board.dispatch.list': [],
      'sessions.close': { ok: true },
      'backlog.get': taken,
      'backlog.move': { ...snap('/p', [{ state: 'backlog' }]), version: 'v3' },
    };
    bridge.call.mockImplementation(async (method: string) => answers[method]);
    return answers;
  }
  const writes = () => bridge.call.mock.calls.filter(([method]) =>
    ['sessions.close', 'board.dispatch.cancel', 'backlog.move', 'board.dispatch.delegate'].includes(method as string));
  async function delegateReplacement() {
    fireEvent.click(await screen.findByRole('button', { name: /Replacement/ }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: S.board.dispatch.delegateGo })); });
  }
  const delegated = ['board.dispatch.delegate', { projectPath: '/p', workProjectPath: '/p', workId: 'w-02', cardId: 'b-001',
    target: { kind: 'role', role: 'parley:replacer' }, provider: 'claude', model: null, worktree: false }];

  it.each(['running', 'needs-you'] as const)('Change agent в состоянии %s спрашивает, закрывает сессию записи и только потом назначает', async state => {
    setUpChange(state);
    render(<CardDialog bridge={bridge} card={{ ...card(), state: 'in-progress' }} target={null} onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: S.board.changeAgent }));
    expect(screen.getByText(S.board.stopRunConfirm)).toBeTruthy();
    expect(screen.queryByRole('dialog', { name: S.board.dispatch.delegateTitle })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: S.board.cancel }));
    expect(screen.queryByText(S.board.stopRunConfirm)).toBeNull();
    expect(writes()).toEqual([]);

    fireEvent.click(screen.getByRole('button', { name: S.board.changeAgent }));
    fireEvent.click(screen.getByRole('button', { name: S.board.changeAgent }));
    expect(screen.getByRole('dialog', { name: S.board.dispatch.delegateTitle })).toBeTruthy();
    // Прежний агент работает, пока человек выбирает замену.
    expect(writes()).toEqual([]);
    await delegateReplacement();
    expect(writes()).toEqual([
      ['sessions.close', { ref: runRef }],
      ['backlog.move', { projectPath: '/p', id: 'b-001', version: 'v2', to: 'backlog' }],
      delegated,
    ]);
  });

  it('Change agent не двигает карточку, которую хост уже вернул после закрытия сессии', async () => {
    const answers = setUpChange('running');
    answers['backlog.get'] = { ...snap('/p', [{ state: 'backlog' }]), version: 'v2' };
    render(<CardDialog bridge={bridge} card={{ ...card(), state: 'in-progress' }} target={null} onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: S.board.changeAgent }));
    fireEvent.click(screen.getByRole('button', { name: S.board.changeAgent }));
    await delegateReplacement();
    expect(writes()).toEqual([['sessions.close', { ref: runRef }], delegated]);
  });

  it('Change agent: сессия не закрылась — новый агент не назначается', async () => {
    const answers = setUpChange('running');
    bridge.call.mockImplementation(async (method: string) => {
      if (method === 'sessions.close') throw new Error('no');
      return answers[method];
    });
    render(<CardDialog bridge={bridge} card={{ ...card(), state: 'in-progress' }} target={null} onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: S.board.changeAgent }));
    fireEvent.click(screen.getByRole('button', { name: S.board.changeAgent }));
    await delegateReplacement();
    expect(writes()).toEqual([['sessions.close', { ref: runRef }]]);
    expect(toast).toHaveBeenCalledWith(S.board.failed);
  });

  it('Change agent: запуск начался, пока выбирали замену, — сначала вопрос об остановке', async () => {
    const answers = setUpChange('waiting');
    render(<CardDialog bridge={bridge} card={card()} target={null} onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: S.board.changeAgent }));
    fireEvent.click(await screen.findByRole('button', { name: /Replacement/ }));
    act(() => putDispatch({ agent, state: 'running', workProjectPath: '/work', runRef: 'w-01/s-01' }));
    // Перечитывание списка после отказа отдаёт ту же работающую запись.
    answers['board.dispatch.list'] = useDispatchStore.getState().rows.get('/p');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: S.board.dispatch.delegateGo })); });
    expect(writes()).toEqual([]);
    expect(screen.queryByRole('dialog', { name: S.board.dispatch.delegateTitle })).toBeNull();
    expect(screen.getByText(S.board.stopRunConfirm)).toBeTruthy();
  });
  const stepAt = '2026-12-08T10:00:00.000Z';
  const progress: ProgressResult = {
    revision: 1, availability: 'available', truncated: false,
    current: { id: '4', at: stepAt, category: 'delegate', status: 'running' },
    recent: [
      { id: '1', at: stepAt, category: 'execute', status: 'done' },
      { id: '2', at: stepAt, category: 'edit', status: 'failed' },
      { id: '3', at: stepAt, category: 'search', status: 'rejected' },
      { id: '4', at: stepAt, category: 'delegate', status: 'running' },
    ],
  };

  function putRun(state: 'running' | 'needs-you' = 'running') {
    useWorksStore.setState({ entries: [makeWork('w-01', { projectPath: '/work', sessions: [makeSession('s-01', 'Run')] })] });
    putDispatch({ agent, state, workProjectPath: '/work', runRef: 'w-01/s-01' });
  }

  it('показывает после истории только завершённые шаги, обновляет их по активности и не выводит текст команды', async () => {
    vi.useFakeTimers();
    try {
      putRun();
      const command = 'echo private-token';
      const publishActivity = (lastEventAt: string) => useActivityStore.setState({
        byRef: activityMap([makeActivity(runRef, 'working', { lastEventAt })]),
      });
      publishActivity(stepAt);
      const updated: ProgressResult = {
        ...progress, revision: 2, current: null,
        recent: Array.from({ length: 20 }, (_, index) => ({
          id: String(index), at: stepAt, category: 'read', status: 'done',
        })),
      };
      bridge.call.mockResolvedValueOnce(progress).mockResolvedValueOnce(updated).mockResolvedValueOnce({
        ...updated, revision: 3, recent: [{ ...updated.recent[0], command }, ...updated.recent.slice(1)],
      });
      render(<CardDialog bridge={bridge} card={card()} target={null} onClose={vi.fn()} />);
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });

      const run = screen.getByText(S.island.progress.category.execute).closest('li')!;
      expect(run.textContent).toContain(S.island.progress.status.done);
      expect(run.querySelector('time')?.dateTime).toBe(stepAt);
      expect(screen.getByText(S.island.progress.category.edit).closest('li')?.textContent).toContain(S.island.progress.status.failed);
      expect(screen.getByText(S.island.progress.category.search).closest('li')?.textContent).toContain(S.island.progress.status.rejected);
      expect(screen.queryByText(S.island.progress.category.delegate)).toBeNull();
      const history = screen.getByText(/Delegated to Executor/);
      expect(history.compareDocumentPosition(run) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

      act(() => publishActivity('2026-12-08T10:00:01.000Z'));
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
      expect(screen.getAllByText(S.island.progress.category.read)).toHaveLength(20);
      expect(screen.queryByText(S.island.progress.category.execute)).toBeNull();

      act(() => publishActivity('2026-12-08T10:00:02.000Z'));
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
      expect(bridge.call.mock.calls).toEqual(Array.from({ length: 3 }, () => ['feed.progress', { ref: runRef }]));
      expect(screen.getByText(S.board.noStepsYet)).toBeTruthy();
      expect(screen.queryByText(command, { exact: false })).toBeNull();
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  });

  it('заменяет шаги строкой No steps yet при unavailable, отдельно показывает вопрос', async () => {
    vi.useFakeTimers();
    try {
      putRun('needs-you');
      const detail = 'Which layout should I use?';
      useActivityStore.setState({ byRef: activityMap([makeActivity(runRef, 'blocked', {
        need: makeNeed('question', { detail }),
      })]) });
      bridge.call.mockResolvedValueOnce(progress).mockResolvedValueOnce({
        revision: 2, availability: 'unavailable', current: null, recent: [], truncated: false,
      });
      render(<CardDialog bridge={bridge} card={card()} target={null} onClose={vi.fn()} />);
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(screen.getByText(S.island.progress.category.execute)).toBeTruthy();
      expect(screen.getAllByText(S.board.dispatch.waitsFor(detail))).toHaveLength(1);
      act(() => useActivityStore.setState({ byRef: activityMap([makeActivity(runRef, 'idle', { lastEventAt: stepAt })]) }));
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
      expect(screen.getByText(S.board.noStepsYet)).toBeTruthy();
      expect(screen.queryByText(S.island.progress.category.execute)).toBeNull();
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  });

  it.each(['waiting', 'starting'] as const)('Stop отменяет запись в состоянии %s', async state => {
    putDispatch({ agent, state });
    bridge.call.mockResolvedValue([]);
    render(<CardDialog bridge={bridge} card={card()} target={null} onClose={vi.fn()} />);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: S.board.stopRun })); });
    expect(bridge.call).toHaveBeenCalledWith('board.dispatch.cancel', { rowId: 'bd7' });
    expect(bridge.call).not.toHaveBeenCalledWith('sessions.close', expect.anything());
    expect(screen.queryByText(S.board.stopRunConfirm)).toBeNull();
  });

  it.each(['running', 'needs-you'] as const)('Stop закрывает только сессию записи в состоянии %s после подтверждения', async state => {
    putRun(state);
    bridge.call.mockResolvedValue({ ok: true });
    render(<CardDialog bridge={bridge} card={card()} target={null} onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: S.board.stopRun }));
    expect(screen.getByText(S.board.stopRunConfirm)).toBeTruthy();
    expect(bridge.call).not.toHaveBeenCalledWith('sessions.close', expect.anything());
    fireEvent.click(screen.getByRole('button', { name: S.board.cancel }));
    expect(screen.queryByText(S.board.stopRunConfirm)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: S.board.stopRun }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: S.board.stopRun })); });
    expect(bridge.call).toHaveBeenCalledWith('sessions.close', { ref: runRef });
    expect(bridge.call).not.toHaveBeenCalledWith('board.dispatch.cancel', expect.anything());
    expect(actions.moveCard).not.toHaveBeenCalled();
  });

  it.each(['Escape', 'outside'] as const)('закрывает панель через %s', async how => {
    const onClose = vi.fn();
    const view = render(<CardDialog bridge={bridge} card={card()} target={null} onClose={onClose} />);
    const dialog = screen.getByRole('dialog');
    if (how === 'Escape') fireEvent.keyDown(dialog, { key: 'Escape' });
    else {
      // Radix подключает обработчик pointerdown вне слоя после события открытия, а закрывает по следующему за ним click.
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
      const overlay = document.querySelector('[data-card-panel-overlay]')!;
      fireEvent.pointerDown(overlay);
      fireEvent.click(overlay);
    }
    expect(onClose).toHaveBeenCalledTimes(1);
    view.rerender(<CardDialog bridge={bridge} card={null} target={null} onClose={onClose} />);
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
