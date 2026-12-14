/**
 * Меню выделения и подтверждения массовых Sleep/Close и Archive (план 2026-11-30, §2.2–2.3, T8–T9): число
 * целей в пунктах, скрытие без целей и без метода хоста, одно подтверждение со списком, Cancel без
 * вызовов, замороженные refs, последовательная серия, итог и очистка набора, блокировка повторов.
 * Archive: сводка решений и планов, единственный флажок остановки и union общей сессии.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { toast } from 'sonner';
import type { WindowWorkEntry } from '@parley/core';
import { S } from '../../shared/strings.js';
import { REQUIRED_METHODS } from '../lib/capabilities.js';
import { workKey } from '../lib/tree-order.js';
import { useHostStore } from '../store/host.js';
import { useUiStore } from '../store/ui.js';
import { useWorksStore } from '../store/works.js';
import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from '../ui/context-menu.js';
import { createFakeBridge, type FakeBridge } from '../test-utils/fake-bridge.js';
import { makeRoom, makeSession, makeWork } from '../test-utils/work-fixtures.js';
import { BatchActions, SelectionMenu } from './BatchActions.js';
import { emptySelection, selectionId, useMultiSelectionStore, type SelectionItem } from './selection.js';

vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { error: vi.fn() }) }));

let bridge: FakeBridge;

/** Работа с сессиями разных lifecycle: active, pending, sleeping, closed. */
function fixture(): WindowWorkEntry {
  return makeWork('w-01', {
    sessions: [
      makeSession('s-01', 'one'),
      makeSession('s-02', 'two', { lifecycle: 'pending' }),
      makeSession('s-03', 'three', { lifecycle: 'sleeping' }),
      makeSession('s-04', 'four', { lifecycle: 'closed' }),
    ],
    rooms: [makeRoom('r-01', 'Комната')],
  });
}

/** Видимый порядок: строки сессий работы и, если передана, строка комнаты между s-02 и s-03. */
function select(entry: WindowWorkEntry, ids: string[], withRoom = false): void {
  const key = workKey(entry.projectPath, entry.map.work.id);
  const sessionItems: SelectionItem[] = entry.map.sessions.map((session) => ({ workKey: key, kind: 'session', id: session.id }));
  const roomItem: SelectionItem = { workKey: key, kind: 'room', id: 'r-01' };
  const order = withRoom ? [...sessionItems.slice(0, 2), roomItem, ...sessionItems.slice(2)] : sessionItems;
  useMultiSelectionStore.setState({
    workKey: key,
    anchor: null,
    ids: [...ids.map((id) => selectionId({ workKey: key, kind: 'session', id })), ...(withRoom ? [selectionId(roomItem)] : [])],
    order,
  });
}

function setup(entry: WindowWorkEntry = fixture()): void {
  useWorksStore.setState({ entries: [entry], branches: {}, loading: false, error: null });
  renderMenu();
}

/** Строка с меню — первая выбранная, как её меню в сайдбаре. */
function Row(): JSX.Element {
  const { ids, order } = useMultiSelectionStore();
  const item = order.find((candidate) => ids.includes(selectionId(candidate)));
  return (
    <ContextMenu>
      <ContextMenuTrigger>row</ContextMenuTrigger>
      <ContextMenuContent>{item === undefined ? null : <SelectionMenu item={item}>single</SelectionMenu>}</ContextMenuContent>
    </ContextMenu>
  );
}

function renderMenu(): void {
  render(
    <BatchActions bridge={bridge}>
      <Row />
    </BatchActions>,
  );
}

/** Пункт меню выделения; меню открывается правой кнопкой, если ещё закрыто. */
function menuItem(action: 'sleep' | 'close' | 'archive'): HTMLElement | null {
  if (screen.queryByRole('menu') === null) fireEvent.contextMenu(screen.getByText('row'));
  return document.querySelector<HTMLElement>(`[data-batch-action="${action}"]`);
}
const sleepButton = (): HTMLElement | null => menuItem('sleep');
const closeButton = (): HTMLElement | null => menuItem('close');
const dialog = (): HTMLElement => screen.getByRole('dialog');
/** Кнопка подтверждения диалога: у «Close» то же доступное имя, что у крестика диалога, — берём по data-атрибуту. */
const confirmButton = (): HTMLElement => dialog().querySelector('[data-batch-confirm]') as HTMLElement;

beforeEach(() => {
  bridge = createFakeBridge();
  useHostStore.setState({ status: { state: 'connected', hostVersion: '0.0.0-test', methods: [...REQUIRED_METHODS] } });
  useMultiSelectionStore.setState({ ...emptySelection(), order: [] });
  useUiStore.setState({ sidebarHolds: {} });
  vi.mocked(toast).mockClear();
  vi.mocked(toast.error).mockClear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('BatchActions — пункты меню', () => {
  it('число в пунктах — фактические цели, а не весь набор', () => {
    const entry = fixture();
    select(entry, ['s-01', 's-02', 's-03', 's-04']);
    setup(entry);
    expect(sleepButton()?.textContent).toBe(S.sidebar.batch.sleep(2));
    expect(closeButton()?.textContent).toBe(S.sidebar.batch.close(3));
  });

  it('без подходящих целей пункт скрыт: sleeping — без Sleep, но с Close', () => {
    const entry = fixture();
    select(entry, ['s-03', 's-04']);
    setup(entry);
    expect(sleepButton()).toBeNull();
    expect(closeButton()?.textContent).toBe(S.sidebar.batch.close(1));
  });

  it('все закрыты — обоих пунктов нет', () => {
    const entry = fixture();
    select(entry, ['s-04'], true);
    setup(entry);
    expect(sleepButton()).toBeNull();
    expect(closeButton()).toBeNull();
  });

  it('хост без sessions.stop / sessions.close не показывает действие', () => {
    const entry = fixture();
    select(entry, ['s-01', 's-02']);
    useHostStore.setState({
      status: { state: 'connected', hostVersion: '0.0.0-test', methods: REQUIRED_METHODS.filter((method) => method !== 'sessions.stop') },
    });
    setup(entry);
    expect(sleepButton()).toBeNull();
    expect(closeButton()).not.toBeNull();
    cleanup();

    useHostStore.setState({
      status: { state: 'connected', hostVersion: '0.0.0-test', methods: REQUIRED_METHODS.filter((method) => method !== 'sessions.close') },
    });
    setup(entry);
    expect(sleepButton()).not.toBeNull();
    expect(closeButton()).toBeNull();
  });

  it('выбранные комнаты целей не дают: пункты считают только сессии', () => {
    const entry = fixture();
    select(entry, ['s-01'], true);
    setup(entry);
    expect(sleepButton()?.textContent).toBe(S.sidebar.batch.sleep(1));
    expect(closeButton()?.textContent).toBe(S.sidebar.batch.close(1));
  });
});

describe('BatchActions — подтверждение', () => {
  it('одно подтверждение с доступным списком целей; Cancel не производит ни одного вызова', () => {
    const entry = fixture();
    select(entry, ['s-01', 's-02']);
    setup(entry);
    fireEvent.click(sleepButton() as HTMLElement);

    const opened = dialog();
    expect(within(opened).getByText(S.sidebar.batch.sleepConfirmTitle(2))).toBeTruthy();
    expect(within(opened).getByText(S.sidebar.batch.sleepConfirmDescription)).toBeTruthy();
    const list = within(opened).getByRole('list', { name: S.sidebar.batch.targetsList });
    expect(within(list).getAllByRole('listitem').map((item) => item.textContent)).toEqual(['S01 one', 'S02 two']);
    expect(bridge.calls).toEqual([]);

    fireEvent.click(within(opened).getByRole('button', { name: S.common.cancel }));
    expect(bridge.calls).toEqual([]);
    // Набор после отмены сохраняется.
    expect(useMultiSelectionStore.getState().ids).toHaveLength(2);
  });

  it('Close предупреждает, что сессии больше не получат письма', () => {
    const entry = fixture();
    select(entry, ['s-01', 's-02']);
    setup(entry);
    fireEvent.click(closeButton() as HTMLElement);
    expect(within(dialog()).getByText(S.sidebar.batch.closeConfirmDescription)).toBeTruthy();
  });

  it('refs заморожены при открытии: строка, добавленная в набор позже, в серию не попадает', async () => {
    const entry = fixture();
    bridge.setHandler('sessions.stop', () => ({ ok: true as const }));
    select(entry, ['s-01', 's-04']);
    setup(entry);
    fireEvent.click(sleepButton() as HTMLElement);
    // Пока диалог открыт, набор изменился — подтверждение исполняет замороженный список.
    act(() => select(entry, ['s-01', 's-02', 's-04']));
    fireEvent.click(within(dialog()).getByRole('button', { name: S.sidebar.batch.sleepConfirm }));
    await waitFor(() => expect(bridge.calls).toHaveLength(1));
    expect(bridge.calls[0]?.params).toEqual({ ref: { projectPath: '/tmp/proj', workId: 'w-01', sessionId: 's-01' } });
  });

  it('двойной клик по подтверждению не создаёт повторных вызовов', async () => {
    const entry = fixture();
    bridge.setHandler('sessions.stop', () => ({ ok: true as const }));
    select(entry, ['s-01', 's-02']);
    setup(entry);
    fireEvent.click(sleepButton() as HTMLElement);
    const confirmButton = within(dialog()).getByRole('button', { name: S.sidebar.batch.sleepConfirm });
    fireEvent.click(confirmButton);
    fireEvent.click(confirmButton);
    await waitFor(() => expect(useMultiSelectionStore.getState().ids).toEqual([]));
    expect(bridge.calls).toHaveLength(2);
  });
});

describe('BatchActions — исполнение серии', () => {
  it('последовательно в видимом порядке, один итог, набор очищен', async () => {
    const entry = fixture();
    const releases: Array<() => void> = [];
    bridge.setHandler('sessions.stop', () => new Promise<{ ok: true }>((resolve) => releases.push(() => resolve({ ok: true }))));
    // Порядок «кликов» обратный видимому: вызовы всё равно идут по экранному порядку.
    select(entry, ['s-02', 's-01']);
    setup(entry);
    fireEvent.click(sleepButton() as HTMLElement);
    fireEvent.click(within(dialog()).getByRole('button', { name: S.sidebar.batch.sleepConfirm }));

    // Один вызов за раз: второй ждёт ответа первого.
    await waitFor(() => expect(bridge.calls).toHaveLength(1));
    expect(bridge.calls[0]?.params).toEqual({ ref: { projectPath: '/tmp/proj', workId: 'w-01', sessionId: 's-01' } });
    (releases[0] as () => void)();
    await waitFor(() => expect(bridge.calls).toHaveLength(2));
    expect(bridge.calls[1]?.params).toEqual({ ref: { projectPath: '/tmp/proj', workId: 'w-01', sessionId: 's-02' } });
    (releases[1] as () => void)();

    await waitFor(() => expect(toast).toHaveBeenCalledWith(S.sidebar.batch.summary('Sleep', 2, 0)));
    expect(toast.error).not.toHaveBeenCalled();
    expect(useMultiSelectionStore.getState().ids).toEqual([]);
  });

  it('во время серии меню заблокировано: пункты выключены, вторая операция не начинается', async () => {
    const entry = fixture();
    const releases: Array<() => void> = [];
    bridge.setHandler('sessions.stop', () => new Promise<{ ok: true }>((resolve) => releases.push(() => resolve({ ok: true }))));
    bridge.setHandler('sessions.close', () => ({ ok: true as const }));
    select(entry, ['s-01', 's-02']);
    setup(entry);
    fireEvent.click(sleepButton() as HTMLElement);
    fireEvent.click(within(dialog()).getByRole('button', { name: S.sidebar.batch.sleepConfirm }));
    await waitFor(() => expect(bridge.calls).toHaveLength(1));

    // Серия идёт: пункты меню выключены, подтверждение не открывается.
    expect((sleepButton() as HTMLElement).hasAttribute('data-disabled')).toBe(true);
    expect((closeButton() as HTMLElement).hasAttribute('data-disabled')).toBe(true);
    fireEvent.click(closeButton() as HTMLElement);
    expect(screen.queryByRole('dialog')).toBeNull();

    (releases[0] as () => void)();
    await waitFor(() => expect(bridge.calls).toHaveLength(2));
    (releases[1] as () => void)();
    await waitFor(() => expect(toast).toHaveBeenCalled());
    expect(bridge.calls.filter((call) => call.method === 'sessions.close')).toEqual([]);
  });

  it('отказ второго из трёх не мешает третьему; итог 2/1 с предупреждением; без retry', async () => {
    const entry = fixture();
    const failure = new Error('host refused');
    bridge.setHandler('sessions.close', ({ ref }) =>
      ref.sessionId === 's-02' ? Promise.reject(failure) : Promise.resolve({ ok: true as const }),
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    select(entry, ['s-01', 's-02', 's-03']);
    setup(entry);
    fireEvent.click(closeButton() as HTMLElement);
    fireEvent.click(confirmButton());

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(S.sidebar.batch.summary('Close', 2, 1), {
        description: S.sidebar.batch.summaryFailedHint,
      }),
    );
    expect(bridge.calls.map((call) => (call.params as { ref: { sessionId: string } }).ref.sessionId)).toEqual(['s-01', 's-02', 's-03']);
    expect(useMultiSelectionStore.getState().ids).toEqual([]);
    warn.mockRestore();
  });
});

describe('BatchActions — Archive комнат (T9)', () => {
  const ARCHIVE_METHODS = [...REQUIRED_METHODS, 'rooms.archive'];

  /**
   * Две открытые комнаты с общей активной сессией s-01: s-02 только в r-01, s-03 спит в r-02,
   * s-04 — в r-02 и в открытой r-03 вне набора. Архивная r-04 целью не становится. У r-01 ждущее
   * решение и живой план.
   */
  function archiveFixture(): WindowWorkEntry {
    const entry = makeWork('w-01', {
      sessions: [
        makeSession('s-01', 'one'),
        makeSession('s-02', 'two'),
        makeSession('s-03', 'three', { lifecycle: 'sleeping' }),
        makeSession('s-04', 'four'),
      ],
      rooms: [
        {
          ...makeRoom('r-01', 'Alpha'),
          members: ['s-01', 's-02'],
          proposal: { id: 'p-01', from: 's-01', text: 'так делаем?', rev: 0, at: '2026-09-27T09:00:00.000Z' },
        },
        { ...makeRoom('r-02', 'Beta'), members: ['s-01', 's-03', 's-04'] },
        { ...makeRoom('r-03', 'Gamma'), members: ['s-04'] },
        { ...makeRoom('r-04', 'Old'), members: [], archivedAt: '2026-10-18T10:00:00.000Z' },
      ],
    });
    entry.map.plans = [
      {
        id: 'pl-01',
        roomId: 'r-01',
        mode: 'checklist',
        status: 'active',
        rev: 1,
        goal: '',
        items: [],
        backlog: [],
        acceptedAt: null,
        completedAt: null,
        cancelledAt: null,
        completionSummary: null,
      },
    ];
    return entry;
  }

  /** Набор из строк комнат (и, опционально, сессии s-02) в видимом порядке карточки. */
  function selectRooms(entry: WindowWorkEntry, roomIds: string[], withSession = false): void {
    const key = workKey(entry.projectPath, entry.map.work.id);
    const order: SelectionItem[] = [
      ...entry.map.sessions.map((session) => ({ workKey: key, kind: 'session', id: session.id }) as SelectionItem),
      ...entry.map.rooms.map((room) => ({ workKey: key, kind: 'room', id: room.id }) as SelectionItem),
    ];
    useMultiSelectionStore.setState({
      workKey: key,
      anchor: null,
      ids: [
        ...(withSession ? [selectionId({ workKey: key, kind: 'session', id: 's-02' })] : []),
        ...roomIds.map((id) => selectionId({ workKey: key, kind: 'room', id })),
      ],
      order,
    });
  }

  function setupArchive(entry: WindowWorkEntry = archiveFixture(), methods: string[] = ARCHIVE_METHODS): void {
    useHostStore.setState({ status: { state: 'connected', hostVersion: '0.0.0-test', methods } });
    useWorksStore.setState({ entries: [entry], branches: {}, loading: false, error: null });
    renderMenu();
  }

  const archiveButton = (): HTMLElement | null => menuItem('archive');
  const stopCheckbox = (): HTMLElement | null => screen.queryByRole('checkbox');

  it('пункт считает только неархивные комнаты; без метода rooms.archive скрыт', () => {
    const entry = archiveFixture();
    selectRooms(entry, ['r-01', 'r-02', 'r-04']);
    setupArchive(entry);
    expect(archiveButton()?.textContent).toBe(S.sidebar.batch.archive(2));
    cleanup();

    setupArchive(entry, REQUIRED_METHODS.filter((method) => method !== 'rooms.archive'));
    expect(archiveButton()).toBeNull();
  });

  it('одно подтверждение: список комнат, сводка решения и плана, флажок с union остановки', () => {
    const entry = archiveFixture();
    selectRooms(entry, ['r-01', 'r-02'], true);
    setupArchive(entry);
    fireEvent.click(archiveButton() as HTMLElement);

    const opened = dialog();
    expect(within(opened).getByText(S.sidebar.batch.archiveConfirmTitle(2))).toBeTruthy();
    expect(
      within(opened).getByText(S.sidebar.batch.archiveConfirmDescription + S.sidebar.batch.archiveConfirmOpenWork(1, 1)),
    ).toBeTruthy();
    const list = within(opened).getByRole('list', { name: S.sidebar.batch.roomsList });
    expect(within(list).getAllByRole('listitem').map((item) => item.textContent)).toEqual(['Alpha', 'Beta']);
    // Общая s-01 считается один раз, спящая s-03 и защищённая r-03 s-04 не входят: N = 2.
    const checkbox = stopCheckbox() as HTMLButtonElement;
    expect(checkbox).not.toBeNull();
    expect(within(opened).getByText(S.sidebar.batch.archiveStopAgents(2))).toBeTruthy();
    expect(checkbox.dataset['state']).toBe('checked');
    expect(bridge.calls).toEqual([]);

    fireEvent.click(within(opened).getByRole('button', { name: S.common.cancel }));
    expect(bridge.calls).toEqual([]);
    expect(useMultiSelectionStore.getState().ids.length).toBeGreaterThan(0);
  });

  it('включённый по умолчанию флажок: stopSessions: true уходит каждому вызову; вызовы последовательны', async () => {
    const entry = archiveFixture();
    const releases: Array<() => void> = [];
    bridge.setHandler('rooms.archive', () => new Promise<{ ok: true }>((resolve) => releases.push(() => resolve({ ok: true }))));
    selectRooms(entry, ['r-01', 'r-02']);
    setupArchive(entry);
    fireEvent.click(archiveButton() as HTMLElement);
    fireEvent.click(within(dialog()).getByRole('button', { name: S.sidebar.roomMenu.archive }));

    // Один вызов за раз: второй rooms.archive ждёт ответа первого и увидит его комнату архивной.
    await waitFor(() => expect(bridge.calls).toHaveLength(1));
    expect(bridge.calls[0]?.params).toEqual({ projectPath: '/tmp/proj', workId: 'w-01', roomId: 'r-01', stopSessions: true });
    (releases[0] as () => void)();
    await waitFor(() => expect(bridge.calls).toHaveLength(2));
    expect(bridge.calls[1]?.params).toEqual({ projectPath: '/tmp/proj', workId: 'w-01', roomId: 'r-02', stopSessions: true });
    (releases[1] as () => void)();

    await waitFor(() => expect(toast).toHaveBeenCalledWith(S.sidebar.batch.summary('Archive', 2, 0)));
    expect(useMultiSelectionStore.getState().ids).toEqual([]);
  });

  it('снятый флажок: stopSessions: false уходит каждому вызову неизменным', async () => {
    const entry = archiveFixture();
    bridge.setHandler('rooms.archive', () => ({ ok: true as const }));
    selectRooms(entry, ['r-01', 'r-02']);
    setupArchive(entry);
    fireEvent.click(archiveButton() as HTMLElement);
    fireEvent.click(stopCheckbox() as HTMLElement);
    fireEvent.click(within(dialog()).getByRole('button', { name: S.sidebar.roomMenu.archive }));

    await waitFor(() => expect(bridge.calls).toHaveLength(2));
    expect(bridge.calls.map((call) => (call.params as { stopSessions: boolean }).stopSessions)).toEqual([false, false]);
  });

  it('N = 0: флажка нет, вызовы идут со stopSessions: false', async () => {
    const entry = archiveFixture();
    bridge.setHandler('rooms.archive', () => ({ ok: true as const }));
    // Только r-02: общая s-01 защищена открытой r-01, s-04 — открытой r-03, s-03 спит.
    // Вторая строка набора — сессия: у единственной выбранной строки меню одиночное.
    selectRooms(entry, ['r-02'], true);
    setupArchive(entry);
    fireEvent.click(archiveButton() as HTMLElement);

    expect(stopCheckbox()).toBeNull();
    fireEvent.click(within(dialog()).getByRole('button', { name: S.sidebar.roomMenu.archive }));
    await waitFor(() => expect(bridge.calls).toHaveLength(1));
    expect(bridge.calls[0]?.params).toEqual({ projectPath: '/tmp/proj', workId: 'w-01', roomId: 'r-02', stopSessions: false });
  });

  it('отказ первой архивации не мешает второй; итог предупреждает о частичном выполнении, без retry', async () => {
    const entry = archiveFixture();
    const failure = new Error('host refused');
    bridge.setHandler('rooms.archive', ({ roomId }) =>
      roomId === 'r-01' ? Promise.reject(failure) : Promise.resolve({ ok: true as const }),
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    selectRooms(entry, ['r-01', 'r-02']);
    setupArchive(entry);
    fireEvent.click(archiveButton() as HTMLElement);
    fireEvent.click(within(dialog()).getByRole('button', { name: S.sidebar.roomMenu.archive }));

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(S.sidebar.batch.summary('Archive', 1, 1), {
        description: S.sidebar.batch.archiveSummaryFailedHint,
      }),
    );
    expect(bridge.calls.map((call) => (call.params as { roomId: string }).roomId)).toEqual(['r-01', 'r-02']);
    expect(useMultiSelectionStore.getState().ids).toEqual([]);
    warn.mockRestore();
  });
});
