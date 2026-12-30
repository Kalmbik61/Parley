/** Вкладка Flow: все задачи во Flow; проект из файлов переезжает сам, «Входящие» открываются, старой доски нет. */
import { DndContext } from '@dnd-kit/core';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { makeTask } from '../../../../test/fixtures/flow-tasks.js';
import { encodeIpcError } from '../../../shared/ipc-error.js';
import { S } from '../../../shared/strings.js';
import { useBoardStore } from '../../board/board-store.js';
import { useHostStore } from '../../store/host.js';
import { useWorksStore } from '../../store/works.js';
import { makeWork } from '../../test-utils/work-fixtures.js';
import { workKey } from '../../../shared/work-keys.js';
import { useLayoutStore } from '../store.js';
import { createFakeBridge, type FakeBridge } from '../../test-utils/fake-bridge.js';
import { tabMeta } from '../tab-meta.js';
import { FlowBody } from './FlowBody.js';

// jsdom не считает размеры: список колонки высотой 600, строка — 100, иначе доска не рисует ни одной карточки.
beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true,
    get(this: HTMLElement) { return this.dataset['flowScroll'] === undefined ? 100 : 600; } });
  Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => 264 });
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  useBoardStore.setState({ supported: false, slots: new Map(), inboxPath: null, filter: { kind: 'all' } });
  useHostStore.setState({ status: { state: 'connecting' } });
  useWorksStore.setState({ entries: [] });
  useLayoutStore.setState({ activeWorkKey: null });
});

/** Активная работа проекта, чьего снимка бэклога в сторе ещё нет. */
function opening(projectPath: string, slotState: { failed?: boolean } = {}): void {
  connect([INBOX]);
  useBoardStore.setState(state => ({ slots: new Map(state.slots).set(projectPath, { snapshot: null, live: false, ...slotState }) }));
  useWorksStore.setState({ entries: [makeWork('w-01', { projectPath })] });
  useLayoutStore.setState({ activeWorkKey: workKey(projectPath, 'w-01') });
}

const INBOX = '/inbox';
const slot = (projectPath: string) => [projectPath, { live: true, snapshot: {
  projectPath, sharedProjectPath: projectPath, version: 'v1', file: { relativePath: '.parley/backlog.md', exists: false }, rule: 'problems' as const,
  diagnostics: [], suggestions: [], items: [],
} }] as const;

function connect(paths: readonly string[], methods: readonly string[] = ['tasks.list', 'tasks.transition.get', 'tasks.transition.check', 'tasks.transition.run']): void {
  useBoardStore.setState({ supported: true, inboxPath: INBOX, filter: { kind: 'all' }, slots: new Map(paths.map(slot)) });
  useHostStore.setState({ status: { state: 'connected', hostVersion: 'test', methods: [...methods], features: [] } });
}

/** Подставной хост: пока проект в `files`, `tasks.list` отказывает; `held` — что мешает переносу. */
function host(options: { files?: string[]; held?: unknown[]; interrupted?: unknown } = {}) {
  const state = { files: new Set(options.files ?? []), held: options.held ?? [] };
  const bridge = createFakeBridge();
  const idOf = (projectPath: string): string => `id${projectPath}`;
  const handlers: Record<string, (params: never) => unknown> = {
    'tasks.list': ({ projectPath }: { projectPath: string }) => {
      if (state.files.has(projectPath)) throw encodeIpcError({ code: 'conflict', message: 'files', data: { code: 'task-project-files' } });
      return { projectId: idOf(projectPath), seq: 1, orderVersions: { backlog: 0, 'in-progress': 0, review: 0, done: 0 }, nextCursor: null,
        tasks: [makeTask(1, { projectId: idOf(projectPath), title: `Card of ${projectPath}`, workId: null })] };
    },
    'tasks.subscribe': () => ({ ok: true }),
    'tasks.unsubscribe': () => ({ ok: true }),
    'tasks.transition.get': ({ projectPath }: { projectPath: string }) => ({
      projectId: idOf(projectPath), projectPath, mode: state.files.has(projectPath) ? 'files' : 'db', interrupted: options.interrupted ?? null, external: [], inbox: null, returned: true,
    }),
    'tasks.transition.check': ({ projectPath }: { projectPath: string }) => ({
      projectId: idOf(projectPath), projectPath, to: 'db', state: state.held.length > 0 ? 'blocked' : 'ready', checkId: state.held.length > 0 ? null : `check${projectPath}`,
      cards: null, suggestions: 2, files: [], notices: [], problems: [], blockers: state.held, inbox: null,
    }),
    'tasks.transition.run': ({ projectId }: { projectId: string }) => {
      state.files.delete(projectId.slice(2));
      return { state: 'done', receipt: { id: 'r', projectId, to: 'db', at: '2026-12-30T00:00:00.000Z', cards: 1 } };
    },
  };
  for (const [method, handler] of Object.entries(handlers)) bridge.setHandler(method as never, (async (params: never) => handler(params)) as never);
  return { bridge, state };
}
const show = (bridge: FakeBridge, active = true) => render(<DndContext><FlowBody bridge={bridge} active={active} /></DndContext>);
const made = (bridge: FakeBridge, method: string): unknown[] => bridge.calls.filter(call => call.method === method);
const worksChanged = (bridge: FakeBridge): void => { act(() => { bridge.emit('works.changed', { entries: [], notices: [] } as never); }); };
const session = { code: 'session-live', projectPath: '/p', workId: 'w-01', sessionId: 's-02' };

describe('FlowBody', () => {
  it('старый хост без tasks.list — сообщение о новой версии, без единого вызова', () => {
    const bridge = createFakeBridge();
    connect(['/p'], []);
    show(bridge);
    expect(screen.getByText(S.board.unavailable)).toBeTruthy();
    expect(bridge.calls).toHaveLength(0);
  });

  it('проект с карточками в файлах переезжает сам, хоть его и возвращали в файлы, и открывает Flow', async () => {
    connect(['/p']);
    const { bridge } = host({ files: ['/p'] });
    show(bridge);
    expect(await screen.findByText('Card of /p')).toBeTruthy();
    expect(made(bridge, 'tasks.transition.run')).toHaveLength(1);
    expect(document.querySelector('[data-files-project]')).toBeNull();
  });

  it('помеха: причина и сессия без кнопок; после изменения работ и фокуса окна повтор сам', async () => {
    connect(['/p']);
    const { bridge, state } = host({ files: ['/p'], held: [session] });
    show(bridge);
    expect(await screen.findByText(`${S.board.transition.blocker['session-live']} w-01 · s-02 · /p`)).toBeTruthy();
    expect(screen.getByText(S.board.transition.held)).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
    // Уйти в другой проект можно.
    expect(screen.getByRole('combobox', { name: S.board.filter })).toBeTruthy();
    act(() => { window.dispatchEvent(new Event('focus')); });
    await waitFor(() => expect(made(bridge, 'tasks.transition.check')).toHaveLength(2));
    state.held = [];
    worksChanged(bridge);
    expect(await screen.findByText('Card of /p')).toBeTruthy();
    expect(made(bridge, 'tasks.transition.run')).toHaveLength(1);
  });

  it('два запуска сразу не идут: события посреди попытки дают одну следующую', async () => {
    connect(['/p']);
    const { bridge, state } = host({ files: ['/p'], held: [session] });
    let answer: (value: unknown) => void = () => {};
    const get = vi.fn(() => new Promise(resolve => { answer = resolve; }));
    bridge.setHandler('tasks.transition.get' as never, get as never);
    show(bridge);
    await waitFor(() => expect(get).toHaveBeenCalledTimes(1));
    act(() => { window.dispatchEvent(new Event('focus')); });
    worksChanged(bridge);
    expect(get).toHaveBeenCalledTimes(1);
    await act(async () => { answer({ projectId: 'id/p', mode: 'files', interrupted: null }); });
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
    // Незаконченный перенос не должен достаться следующему тесту.
    state.files.clear();
    await act(async () => { answer({ projectId: 'id/p', mode: 'db', interrupted: null }); });
  });

  it('закрытая вкладка ничего не переносит, открытие начинает', async () => {
    connect(['/p']);
    const { bridge } = host({ files: ['/p'] });
    const view = show(bridge, false);
    await waitFor(() => expect(document.querySelector('[data-files-project]')).toBeTruthy());
    expect(made(bridge, 'tasks.transition.get')).toHaveLength(0);
    view.rerender(<DndContext><FlowBody bridge={bridge} active /></DndContext>);
    expect(await screen.findByText('Card of /p')).toBeTruthy();
  });

  it('оборванный перенос не трогается', async () => {
    connect(['/p']);
    const { bridge } = host({ files: ['/p'], interrupted: { to: 'db', checkId: 'c', problems: [] } });
    show(bridge);
    expect(await screen.findByText(S.board.transition.interrupted.db)).toBeTruthy();
    expect(made(bridge, 'tasks.transition.check')).toHaveLength(0);
    expect(made(bridge, 'tasks.transition.run')).toHaveLength(0);
  });

  it('«All projects» без активной работы — первый в списке; «Входящие» выбираются и открываются', async () => {
    connect([INBOX, '/beta', '/alpha']);
    const { bridge } = host();
    show(bridge);
    expect(await screen.findByText('Card of /alpha')).toBeTruthy();
    const select = (): HTMLSelectElement => screen.getByRole('combobox', { name: S.board.filter });
    expect([...select().options].map(option => option.textContent)).toEqual(['alpha', 'beta', S.board.noProject]);
    fireEvent.change(select(), { target: { value: INBOX } });
    expect(await screen.findByText(`Card of ${INBOX}`)).toBeTruthy();
    expect(useBoardStore.getState().filter).toEqual({ kind: 'inbox' });
    expect(select().value).toBe(INBOX);
  });

  it('во «Входящих» новая задача без выбора исполнителя, а у карточки нет назначения агента', async () => {
    connect([INBOX, '/p']);
    useBoardStore.setState({ filter: { kind: 'inbox' } });
    const { bridge } = host();
    show(bridge);
    await screen.findByText(`Card of ${INBOX}`);
    fireEvent.keyDown(screen.getByLabelText(S.flow.cardMenu('b-001')), { key: 'Enter' });
    expect(document.querySelector('[data-card-action="delete"]')).toBeTruthy();
    expect(document.querySelector('[data-card-action="assign"]')).toBeNull();
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    fireEvent.click(document.querySelector('[data-new-task]')!);
    await waitFor(() => expect(screen.getByRole('textbox', { name: S.flow.newTask.what })).toBeTruthy());
    expect(document.querySelector('[data-who]')).toBeNull();
  });

  it('задача из «Входящих» переносится в проект, уже переехавший в базу', async () => {
    connect([INBOX, '/p', '/old']);
    useBoardStore.setState({ filter: { kind: 'inbox' } });
    const { bridge } = host({ files: ['/old'] });
    bridge.setHandler('tasks.transfer' as never, (async () => ({})) as never);
    show(bridge);
    fireEvent.click(await screen.findByText(`Card of ${INBOX}`));
    await waitFor(() => expect(made(bridge, 'tasks.transition.get')).toHaveLength(2));
    fireEvent.keyDown(document.querySelector('[data-task-panel] [aria-haspopup="menu"]')!, { key: 'Enter' });
    expect(screen.queryByText(S.flow.panel.transferTo('old'))).toBeNull();
    fireEvent.click(screen.getByText(S.flow.panel.transferTo('p')));
    await waitFor(() => expect(made(bridge, 'tasks.transfer')).toEqual([expect.objectContaining({ params: expect.objectContaining({ toProjectId: 'id/p' }) })]));
  });

  it('пока снимок проекта активной работы не пришёл, «Входящие» на его месте не показываются', async () => {
    opening('/p');
    const { bridge } = host();
    show(bridge);
    expect(screen.getByText(S.flow.loading)).toBeTruthy();
    expect(made(bridge, 'tasks.list')).toHaveLength(0);
    act(() => { useBoardStore.getState().apply(slot('/p')[1].snapshot); });
    expect(await screen.findByText('Card of /p')).toBeTruthy();
    expect(screen.queryByText(`Card of ${INBOX}`)).toBeNull();
  });

  it('проект с повреждённым файлом виден с причиной и после починки переезжает', async () => {
    opening('/p', { failed: true });
    const broken = { code: 'card-invalid', number: 'b-001' };
    const { bridge, state } = host({ files: ['/p'] });
    let problems: unknown[] = [broken];
    bridge.setHandler('tasks.transition.check' as never, (async () => ({ projectId: 'id/p', to: 'db', state: problems.length > 0 ? 'blocked' : 'ready',
      checkId: problems.length > 0 ? null : 'check', problems, blockers: [] })) as never);
    bridge.setHandler('backlog.subscribe' as never, (async () => slot('/p')[1].snapshot) as never);
    show(bridge);
    expect(await screen.findByText(`${S.board.transition.problem['card-invalid']} b-001`)).toBeTruthy();
    expect(screen.getByRole<HTMLSelectElement>('combobox', { name: S.board.filter }).value).toBe('/p');
    problems = [];
    act(() => { window.dispatchEvent(new Event('focus')); });
    expect(await screen.findByText('Card of /p')).toBeTruthy();
    expect(state.files.has('/p')).toBe(false);
  });

  it('вкладка называется Flow', () => {
    expect(tabMeta({ kind: 'flow', id: 'flow' }, null).title).toBe('Flow');
  });
});
