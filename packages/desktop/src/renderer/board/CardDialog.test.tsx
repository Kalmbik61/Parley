import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BacklogSnapshot, DispatchView } from '@parley/protocol';
import { S } from '../../shared/strings.js';
import { CardDialog } from './CardDialog.js';
import type { BoardCard, BoardProject, BacklogRow } from './board-model.js';
import { useBoardStore } from './board-store.js';

import { useDispatchStore } from './dispatch-store.js';
import { useWorksStore } from '../store/works.js';
import { makeSession, makeWork } from '../test-utils/work-fixtures.js';

const focus = vi.hoisted(() => ({ applyFocusTarget: vi.fn(() => true), buildFocusTargetDeps: vi.fn() }));
vi.mock('../attention/focus-target.js', () => focus);
const actions = vi.hoisted(() => ({ ensureId: vi.fn(async () => ({ id: 'b-001', version: 'v1' })), moveCard: vi.fn(async () => undefined), editCard: vi.fn(async () => undefined), deleteCard: vi.fn(async () => undefined), moveCardToProject: vi.fn(async () => undefined) }));
vi.mock('./board-actions.js', () => actions);
const toast = vi.hoisted(() => vi.fn());
vi.mock('sonner', () => ({ toast }));

const bridge = { call: vi.fn(), on: vi.fn() };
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
  bridge.call.mockReset();
  focus.applyFocusTarget.mockClear();
  useWorksStore.setState({ entries: [] });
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

  it.each(['Escape', 'outside'] as const)('закрывает панель через %s', async how => {
    const onClose = vi.fn();
    const view = render(<CardDialog bridge={bridge} card={card()} target={null} onClose={onClose} />);
    const dialog = screen.getByRole('dialog');
    if (how === 'Escape') fireEvent.keyDown(dialog, { key: 'Escape' });
    else {
      // Radix подключает обработчик pointerdown вне слоя после события открытия.
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
      fireEvent.pointerDown(document.querySelector('[data-card-panel-overlay]')!);
    }
    expect(onClose).toHaveBeenCalledTimes(1);
    view.rerender(<CardDialog bridge={bridge} card={null} target={null} onClose={onClose} />);
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
