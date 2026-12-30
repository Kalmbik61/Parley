import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BacklogSnapshot } from '@parley/protocol';
import { S } from '../../shared/strings.js';
import { ensureId, startColumnRule, transferCard } from './board-actions.js';
import type { BoardCard, BoardProject, BacklogRow } from './board-model.js';
import { useBoardStore } from './board-store.js';

const toast = vi.hoisted(() => vi.fn());
vi.mock('sonner', () => ({ toast }));

const snap = (version: string, items: Partial<BacklogRow>[] = []): BacklogSnapshot => ({
  projectPath: '/p', sharedProjectPath: '/p', version, file: { relativePath: '.parley/backlog.md', exists: true }, rule: 'problems',
  diagnostics: [], suggestions: [],
  items: items.map((item, i) => ({ id: `b-${String(i + 1).padStart(3, '0')}`, title: `Item ${i + 1}`, details: '', checked: false, section: null, ...item })),
});
const cardOf = (snapshot: BacklogSnapshot, index = 0): BoardCard => {
  const project: BoardProject = { key: '/p', projectPath: '/p', paths: ['/p'], title: 'p', inbox: false, snapshot, live: true };
  return { project, item: snapshot.items[index]!, state: 'review', index };
};
const call = vi.fn();
const bridge = { call, on: vi.fn() };

function seed(snapshot: BacklogSnapshot): void {
  useBoardStore.setState({ slots: new Map([['/p', { snapshot, live: true }]]) });
}

beforeEach(() => {
  call.mockReset();
  toast.mockClear();
  useBoardStore.setState({ supported: true, slots: new Map(), inboxPath: null, filter: { kind: 'all' } });
});
afterEach(() => { vi.restoreAllMocks(); });

describe('board-actions', () => {
  it('правило колонки запускается по номеру карточки, саму её не двигая', async () => {
    const snapshot = snap('v1', [{}]);
    seed(snapshot);
    await startColumnRule(bridge, cardOf(snapshot));
    expect(call.mock.calls).toEqual([['board.dispatch.startRule', { projectPath: '/p', cardId: 'b-001' }]]);
  });

  it('карточка без номера сначала получает номер через prepareTake', async () => {
    const s = snap('v1', [{ id: null }]);
    seed(s);
    call.mockResolvedValue({ id: 'b-009', snapshot: snap('v2', [{ id: 'b-009' }]) });
    expect(await ensureId(bridge, cardOf(s))).toEqual({ id: 'b-009', version: 'v2' });
    expect(call).toHaveBeenCalledWith('backlog.prepareTake', { projectPath: '/p', index: 0, version: 'v1' });
  });

  it('конфликт версии — тост changed и refresh', async () => {
    const s = snap('v1', [{}]);
    seed(s);
    const refresh = vi.spyOn(useBoardStore.getState(), 'refresh').mockResolvedValue();
    useBoardStore.setState({ refresh });
    call.mockRejectedValue({ code: 'conflict', message: 'backlog-conflict' });
    await startColumnRule(bridge, cardOf(s));
    expect(toast).toHaveBeenCalledWith(S.board.changed);
    expect(refresh).toHaveBeenCalledWith(bridge, '/p');
  });

  it('прочая ошибка — тост failed', async () => {
    const s = snap('v1', [{}]);
    seed(s);
    call.mockRejectedValue(new Error('offline'));
    await startColumnRule(bridge, cardOf(s));
    expect(toast).toHaveBeenCalledWith(S.board.failed);
  });

  it('перенос идёт через tasks.transfer, ищет задачу по всем страницам и перечитывает источник', async () => {
    const s = snap('v1', [{}]);
    seed(s);
    call.mockImplementation(async (method: string, params: { projectPath?: string; cursor?: string }) => {
      if (method === 'tasks.transfer') return { task: { number: 'b-009' } };
      if (method === 'backlog.get') return params.projectPath === '/p' ? snap('v2', []) : { ...snap('t1', []), projectPath: '/q' };
      if (params.projectPath === '/q') return { projectId: 'q', tasks: [], nextCursor: null };
      return params.cursor === undefined
        ? { projectId: 'p', tasks: [], nextCursor: 'next' }
        : { projectId: 'p', tasks: [{ id: 't1', number: 'b-001', version: 3 }], nextCursor: null };
    });
    expect(await transferCard(bridge, cardOf(s), '/q')).toEqual({ id: 'b-009', version: 't1' });
    expect(call).toHaveBeenCalledWith('tasks.transfer', { projectId: 'p', commandId: expect.any(String), taskId: 't1', version: 3, toProjectId: 'q' });
    expect(call).toHaveBeenLastCalledWith('backlog.get', { projectPath: '/p' });
    expect(useBoardStore.getState().slots.get('/p')!.snapshot!.version).toBe('v2');
  });
});
