/** Тесты 5, 6, 8, 15, 16 куска 3.3: сайдбар карточек (спека 6.1, 6.2). */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import type { Room, WindowWorkEntry } from '@parley/core';
import { setAppLocale } from '../../shared/app-locale.js';
import { S } from '../../shared/strings.js';
import { DEFAULT_UI } from '../../shared/ui-types.js';
import { applyFocusTarget, buildFocusTargetDeps } from '../attention/focus-target.js';
import { EMPTY_HISTORY } from '../layout/history.js';
import { useLayoutStore } from '../layout/store.js';
import { REQUIRED_METHODS } from '../lib/capabilities.js';
import { workKey } from '../lib/tree-order.js';
import { useActivityStore } from '../store/activity.js';
import { useNoticesStore } from '../store/notices.js';
import { useUiStore } from '../store/ui.js';
import { useWorksStore } from '../store/works.js';
import { useHostStore } from '../store/host.js';
import { createFakeBridge, type FakeBridge } from '../test-utils/fake-bridge.js';
import { activityMap, makeActivity, makeRoom, makeSession, makeSwarm, makeWork } from '../test-utils/work-fixtures.js';
import { useSidebarSectionsStore, useSidebarSectionsSync } from './use-sidebar-sections.js';
import { emptySelection, selectionCounts, selectionId, useMultiSelectionStore } from './selection.js';
import { Palette } from '../palette/Palette.js';
import { usePaletteStore } from '../palette/store.js';
import { WorkSidebar, type WorkSidebarProps } from './WorkSidebar.js';
import { useAgentGroups } from './agent-groups.js';

/**
 * Отрисовки карточек (раунд исправлений 1 куска 3.3): Profiler ставится ВНУТРИ `memo`
 * настоящей карточки — подменяется только её внутренняя функция, сравнение пропсов
 * остаётся настоящим. Не `memo` — `type` нет, подсчёт пуст, и тест ниже падает.
 */
const cardRenders = vi.hoisted(() => ({ ids: [] as string[], props: [] as Array<import('./WorkCard.js').WorkCardProps> }));
vi.mock('./WorkCard.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./WorkCard.js')>();
  const { Profiler, createElement } = await import('react');
  const real = actual.WorkCard as unknown as { type?: (props: import('./WorkCard.js').WorkCardProps) => JSX.Element };
  const inner = real.type;
  if (typeof inner !== 'function') return actual;
  return {
    ...actual,
    WorkCard: {
      ...actual.WorkCard,
      type: (props: import('./WorkCard.js').WorkCardProps) => {
        cardRenders.props.push(props);
        return createElement(
          Profiler,
          { id: props.entry.map.work.id, onRender: (id: string) => cardRenders.ids.push(id) },
          inner(props),
        );
      },
    },
  };
});

const keyOf = (entry: WindowWorkEntry): string => workKey(entry.projectPath, entry.map.work.id);

let setShown: (shown: boolean) => void = () => {};
let bridge: FakeBridge;
let disposeHost: () => void = () => {};

/** Как в окне: писатель секций — снаружи сайдбара (в `AppShell`), сайдбар можно спрятать (⌘B). */
function Harness(props: Partial<WorkSidebarProps>): JSX.Element {
  useSidebarSectionsSync();
  const [shown, set] = useState(true);
  setShown = set;
  return shown ? (
    <WorkSidebar
      bridge={bridge}
      onActivateWork={props.onActivateWork ?? (() => {})}
      onOpenSession={props.onOpenSession ?? (() => {})}
      onOpenMail={props.onOpenMail ?? (() => {})}
      onOpenRoom={props.onOpenRoom ?? (() => {})}
    />
  ) : (
    <></>
  );
}

function setWorks(entries: WindowWorkEntry[]): void {
  useWorksStore.setState({ entries, branches: {}, loading: false, error: null });
}

const cardKeys = (): string[] =>
  [...document.querySelectorAll<HTMLElement>('[data-work-key]')].map((element) => element.getAttribute('data-work-key') ?? '');

const list = (): HTMLElement => {
  const element = document.querySelector<HTMLElement>('[data-sidebar-list]');
  if (element === null) throw new Error('списка нет');
  return element;
};

beforeEach(() => {
  bridge = createFakeBridge();
  vi.stubGlobal('parley', bridge); window.parley = bridge;
  disposeHost = useHostStore.getState().init(bridge);
  setWorks([]);
  useActivityStore.setState({ byRef: {} });
  useNoticesStore.setState({ notices: [] });
  useUiStore.setState({
    ui: DEFAULT_UI,
    sidebarHovering: false,
    sidebarHolds: {},
    archivedShownProjects: [],
    roomExpanded: {},
    dialogs: { newWork: { open: false, projectPath: null, title: '' }, newSession: { open: false, work: null, room: false }, settings: false, mergeRoom: null, restartHost: false },
  });
  useLayoutStore.setState({ activeWorkKey: null, layouts: {}, hydrated: {}, pending: {}, history: EMPTY_HISTORY, mru: {}, navigating: false });
  useSidebarSectionsStore.setState({ sections: [], attention: {} });
  useAgentGroups.setState({ collapsed: {}, closedShown: {} });
});

afterEach(() => {
  cleanup();
  setAppLocale('en');
  disposeHost();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('WorkSidebar — состав (тест 5)', () => {
  it('группа Agents показывает только отдельные сессии Parley и сохраняет порядок клавиш', () => {
    const role = { source: 'parley', name: 'reviewer' } as const;
    const entry = makeWork('w-agents', {
      rooms: [{ ...makeRoom('r-one', 'Room'), members: ['s-room'] }],
      swarms: [makeSwarm('sw-one', 's-swarm')],
      sessions: [
        makeSession('s-human', 'reviewer'),
        makeSession('s-agent', 'Agent', { role, parent: 's-human' }),
        makeSession('s-child', 'Child', { parent: 's-agent' }),
        makeSession('s-child-agent', 'Child agent', { role, parent: 's-agent' }),
        makeSession('s-builtin', 'Builtin', { role: { source: 'builtin', name: 'reviewer' } }),
        makeSession('s-room', 'Room agent', { role }),
        makeSession('s-swarm', 'Swarm agent', { role }),
        makeSession('s-own', 'Live own', {
          role,
          origin: 'board',
          workspace: { kind: 'clone', path: '/tmp/example', branch: 'example', sha: 'abc' },
        }),
      ],
    });
    const key = keyOf(entry);
    setWorks([entry]);
    useUiStore.getState().setRoomExpanded(`${key}/r-one`, true);
    useLayoutStore.setState({ activeWorkKey: key });
    const onOpenSession = vi.fn();
    render(<Harness onOpenSession={onOpenSession} />);

    const card = list().querySelector<HTMLElement>('[data-work-key]')!;
    const idsIn = (element: Element): string[] =>
      [...element.querySelectorAll<HTMLElement>('[data-session-id]')].map((row) => row.dataset.sessionId!);
    const group = card.querySelector('[data-agent-sessions-list]')!;
    expect(idsIn(group)).toEqual(['s-agent', 's-child-agent']);
    expect(idsIn(card)).toEqual(['s-human', 's-child', 's-builtin', 's-room', 's-agent', 's-child-agent']);
    const swarm = card.querySelector<HTMLElement>('[data-swarm-row="sw-one"]')!;
    fireEvent.click(swarm);
    expect(swarm.querySelector('[data-swarm-member="s-swarm"]')).toBeTruthy();
    expect(useMultiSelectionStore.getState().order.filter((row) => row.kind === 'session').map((row) => row.id)).toEqual(idsIn(card));
    const ownRef = { projectPath: entry.projectPath, workId: entry.map.work.id, sessionId: 's-own' };
    expect(applyFocusTarget({ kind: 'session', ref: ownRef }, buildFocusTargetDeps())).toBe(false);
    const room = card.querySelector<HTMLElement>('[data-session-id="s-room"]')!;
    act(() => room.focus());
    fireEvent.keyDown(room, { key: 'ArrowDown' });
    expect(document.activeElement?.getAttribute('data-session-id')).toBe('s-agent');
    fireEvent.keyDown(document.activeElement!, { key: 'Enter' });
    expect(onOpenSession).toHaveBeenCalledWith(key, 's-agent');
  });

  it.each(['active', 'archived', 'done'] as const)('Open session раскрывает проект, Agents и Closed по полному ref (%s)', (status) => {
    const role = { source: 'parley', name: 'reviewer' } as const;
    const one = makeWork('w-same', {
      projectPath: '/tmp/one',
      sessions: [makeSession('s-same', 'Other agent', { role })],
    });
    const two = makeWork('w-same', {
      projectPath: '/tmp/two',
      status,
      sessions: [makeSession('s-same', 'Closed agent', { role, lifecycle: 'closed' })],
    });
    const key = keyOf(two);
    setWorks([one, two]);
    useUiStore.setState({
      ui: {
        ...DEFAULT_UI,
        collapsedProjects: [two.projectPath],
        hiddenProjects: status === 'archived' ? [two.projectPath] : [],
        showDoneWorks: status !== 'done',
      },
    });
    useAgentGroups.getState().showAgents(key, false);
    render(<Harness />);
    expect(screen.queryByText('Closed agent')).toBeNull();

    act(() => {
      const ref = { projectPath: two.projectPath, workId: two.map.work.id, sessionId: 's-same' };
      expect(applyFocusTarget({ kind: 'session', ref }, { ...buildFocusTargetDeps(), whenShown: async () => false })).toBe(true);
      useLayoutStore.getState().hydrate(key, null);
    });

    const card = list().querySelector(`[data-work-key="${key}"]`);
    expect(card?.querySelector('[data-agent-sessions]')?.getAttribute('aria-expanded')).toBe('true');
    expect(card?.querySelector('[data-closed-agent-sessions]')?.getAttribute('aria-expanded')).toBe('true');
    expect(card?.querySelector('[data-closed-agent-sessions-list] [data-session-id="s-same"]')?.getAttribute('data-selected')).toBe('true');
    expect(list().querySelector(`[data-work-key="${keyOf(one)}"] [data-session-id="s-same"]`)?.getAttribute('data-selected')).toBe('false');
  });

  it.each([
    ['en', ['1 session', '2 sessions', '5 sessions', '11 sessions', '21 sessions', '22 sessions']],
    ['ru', ['1 сессия', '2 сессии', '5 сессий', '11 сессий', '21 сессия', '22 сессии']],
  ] as const)('показывает формы счётчика для %s', (locale, expected) => {
    setAppLocale(locale);
    const entries = [1, 2, 5, 11, 21, 22].map((count) => makeWork(`w-${count}`, {
      title: `Work ${count}`,
      sessions: Array.from({ length: count }, (_, index) => makeSession(`s-${index + 1}`, `Worker ${index + 1}`)),
    }));
    setWorks(entries);
    render(<Harness />);

    entries.forEach((entry, index) => {
      const card = screen.getByText(entry.map.work.title).closest('[role="treeitem"]');
      expect(card?.textContent).toContain(expected[index]);
    });
  });

  it('Pinned наверху, свёрнутый проект без карточек, архивных нет', () => {
    const pinned = makeWork('w-pin', { projectPath: '/p/zeta', title: 'Закреплённая' });
    const open = makeWork('w-open', { projectPath: '/p/alpha', title: 'Открытая' });
    const hidden = makeWork('w-hidden', { projectPath: '/p/beta', title: 'В свёрнутом' });
    const archived = makeWork('w-arch', { projectPath: '/p/alpha', title: 'Архивная', status: 'archived' });
    setWorks([pinned, open, hidden, archived]);
    useUiStore.setState({ ui: { ...DEFAULT_UI, pinnedWorks: [keyOf(pinned)], collapsedProjects: ['/p/beta'] } });

    render(<Harness />);

    const headers = [...document.querySelectorAll<HTMLElement>('[data-section-key]')].map((element) => element.getAttribute('data-section-key'));
    expect(headers[0]).toBe('pinned');
    expect(screen.getByText(S.sidebar.pinned)).toBeTruthy();
    expect(cardKeys()).toEqual([keyOf(pinned), keyOf(open)]);
    // Свёрнутый проект — только заголовок.
    expect(headers).toContain('/p/beta');
    expect(screen.queryByText('В свёрнутом')).toBeNull();
    expect(screen.queryByText('Архивная')).toBeNull();
  });

  it('заголовок проекта: имя папки, число работ, полный путь в тултипе; клик сворачивает и разворачивает', () => {
    setWorks([makeWork('w-1', { projectPath: '/Users/me/SampleStudio' }), makeWork('w-2', { projectPath: '/Users/me/SampleStudio' })]);
    render(<Harness />);
    const header = document.querySelector<HTMLElement>('[data-section-key="/Users/me/SampleStudio"]');
    if (header === null) throw new Error('заголовка нет');
    expect(header.textContent).toContain('SampleStudio');
    expect(header.textContent).toContain('2');
    expect(header.getAttribute('title')).toBe('/Users/me/SampleStudio');

    fireEvent.click(header);
    expect(useUiStore.getState().ui.collapsedProjects).toEqual(['/Users/me/SampleStudio']);
    expect(cardKeys()).toEqual([]);
    fireEvent.click(header);
    expect(useUiStore.getState().ui.collapsedProjects).toEqual([]);
    expect(cardKeys()).toHaveLength(2);
  });

  it('при 60 работах в DOM больше нуля и меньше 60 карточек (виртуализация)', () => {
    const works = Array.from({ length: 60 }, (_, index) =>
      makeWork(`w-${String(index).padStart(2, '0')}`, { projectPath: '/p/many', sessions: [makeSession('s-01', 'a')] }),
    );
    setWorks(works);
    // У jsdom раскладки нет: первый рендер берёт высоту из `initialRect`, но сразу после
    // монтирования virtual-core замеряет `offsetHeight` списка (в jsdom — 0) и оставил бы
    // ноль карточек. Списку даём высоту окна — иначе тест ничего не доказывает.
    const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight');
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
      configurable: true,
      get(this: HTMLElement) {
        return this.hasAttribute('data-sidebar-list') ? 800 : 0;
      },
    });
    try {
      render(<Harness />);
      const count = cardKeys().length;
      expect(count).toBeGreaterThan(0);
      expect(count).toBeLessThan(60);
    } finally {
      if (original !== undefined) Object.defineProperty(HTMLElement.prototype, 'offsetHeight', original);
    }
  });

  it('при 50 работах виртуализации нет — все карточки в DOM', () => {
    setWorks(Array.from({ length: 50 }, (_, index) => makeWork(`w-${String(index).padStart(2, '0')}`, { projectPath: '/p/many' })));
    render(<Harness />);
    expect(cardKeys()).toHaveLength(50);
  });

  // Раунд исправлений 1 куска 3.3: переход через порог 50 под указателем не меняет узел
  // списка — `pointerleave` приходит на тот же узел, флаг не залипает.
  it('переход через 50 карточек под указателем: узел списка тот же, уход указателя снимает флаг', () => {
    const many = (n: number): WindowWorkEntry[] =>
      Array.from({ length: n }, (_, index) => makeWork(`w-${String(index).padStart(2, '0')}`, { projectPath: '/p/many' }));
    setWorks(many(50));
    render(<Harness />);
    const before = list();
    fireEvent.pointerEnter(before);
    expect(useUiStore.getState().sidebarHovering).toBe(true);

    act(() => setWorks(many(51)));
    expect(list()).toBe(before);
    fireEvent.pointerLeave(list());
    expect(useUiStore.getState().sidebarHovering).toBe(false);

    fireEvent.pointerEnter(list());
    act(() => setWorks(many(50)));
    expect(list()).toBe(before);
    expect(cardKeys()).toHaveLength(50);
  });

  it('клики: карточка — onActivateWork, строка сессии — onOpenSession, ✉N — onOpenMail', () => {
    const onActivateWork = vi.fn();
    const onOpenSession = vi.fn();
    const onOpenMail = vi.fn();
    const entry = makeWork('w-1', {
      sessions: [makeSession('s-01', 'a')],
      messages: [{ id: 'm-1', roomId: null, from: 's-01', to: ['human'], at: '2026-09-27T09:00:00.000Z', text: 't', kind: 'note', readBy: {} }],
    });
    setWorks([entry]);
    render(<Harness onActivateWork={onActivateWork} onOpenSession={onOpenSession} onOpenMail={onOpenMail} />);

    fireEvent.click(document.querySelector('[data-work-key]') as HTMLElement);
    expect(onActivateWork).toHaveBeenCalledWith(keyOf(entry));
    fireEvent.click(document.querySelector('[data-session-id="s-01"]') as HTMLElement);
    expect(onOpenSession).toHaveBeenCalledWith(keyOf(entry), 's-01');
    fireEvent.click(screen.getByRole('button', { name: '1 unread message to you' }));
    expect(onOpenMail).toHaveBeenCalledWith(keyOf(entry));
  });
});

describe('WorkSidebar — пересортировка под указателем (тест 6)', () => {
  it('pointerenter, событие blocked — порядок прежний; pointerleave — работа первая', () => {
    const older = makeWork('w-old', { createdAt: '2026-09-27T07:00:00.000Z', sessions: [makeSession('s-01', 'a')] });
    const newer = makeWork('w-new', { createdAt: '2026-09-27T08:00:00.000Z', sessions: [makeSession('s-01', 'b')] });
    setWorks([older, newer]);
    render(<Harness />);
    expect(cardKeys()).toEqual([keyOf(newer), keyOf(older)]);

    fireEvent.pointerEnter(list());
    expect(useUiStore.getState().sidebarHovering).toBe(true);
    act(() =>
      useActivityStore.setState({
        byRef: activityMap([makeActivity({ projectPath: older.projectPath, workId: 'w-old', sessionId: 's-01' }, 'blocked')]),
      }),
    );
    expect(cardKeys()).toEqual([keyOf(newer), keyOf(older)]);

    fireEvent.pointerLeave(list());
    expect(useUiStore.getState().sidebarHovering).toBe(false);
    expect(cardKeys()).toEqual([keyOf(older), keyOf(newer)]);
  });
});

describe('WorkSidebar — размонтирование под указателем (тест 15)', () => {
  it('сайдбар закрыт (⌘B) под указателем — sidebarHovering ложно, пересортировка не ждёт 3 с', () => {
    const older = makeWork('w-old', { createdAt: '2026-09-27T07:00:00.000Z', sessions: [makeSession('s-01', 'a')] });
    const newer = makeWork('w-new', { createdAt: '2026-09-27T08:00:00.000Z', sessions: [makeSession('s-01', 'b')] });
    setWorks([older, newer]);
    render(<Harness />);
    fireEvent.pointerEnter(list());
    expect(useUiStore.getState().sidebarHovering).toBe(true);

    act(() => setShown(false));
    expect(useUiStore.getState().sidebarHovering).toBe(false);

    act(() =>
      useActivityStore.setState({
        byRef: activityMap([makeActivity({ projectPath: older.projectPath, workId: 'w-old', sessionId: 's-01' }, 'blocked')]),
      }),
    );
    // Без таймеров: новый порядок в сторе сразу.
    const order = useSidebarSectionsStore.getState().sections.flatMap((section) => section.works.map(keyOf));
    expect(order).toEqual([keyOf(older), keyOf(newer)]);
  });
});

describe('WorkSidebar — верх (тесты 8, 16)', () => {
  it('Search с подписью ⌘J открывает палитру; ⌘K нет (кусок 6.1b)', () => {
    setWorks([makeWork('w-1')]);
    render(<Harness />);
    const search = screen.getByRole('button', { name: /Search/ });
    expect(within(search).getByText('⌘J')).toBeTruthy();
    expect(screen.queryByText('⌘K')).toBeNull();
    fireEvent.click(search);
    expect(usePaletteStore.getState()).toMatchObject({ open: true, mode: 'default' });
  });

  it('«New workspace» и «+» заголовка проекта открывают форму новой работы (openNewWorkDialog), без сворачивания группы', () => {
    setWorks([makeWork('w-1', { projectPath: '/p/one' })]);
    render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: /^New workspace\s*⌘N$/ }));
    expect(useUiStore.getState().dialogs.newWork).toEqual({ open: true, projectPath: null, title: '' });

    act(() => useUiStore.getState().closeNewWorkDialog());
    fireEvent.click(screen.getByRole('button', { name: S.sidebar.newWorkspaceInProject('one') }));
    // Кусок 3.5 (тест 7): «+» заголовка — с проектом этой группы.
    expect(useUiStore.getState().dialogs.newWork).toEqual({ open: true, projectPath: '/p/one', title: '' });
    expect(useUiStore.getState().ui.collapsedProjects).toEqual([]);
  });

  it('навигация: строки Search и New workspace — пилюли 32px, значок 14, сочетание — пилюля 10px на neutral-200', () => {
    setWorks([makeWork('w-1')]);
    render(<Harness />);
    for (const name of [/Search/, /^New workspace\s*⌘N$/]) {
      const row = screen.getByRole('button', { name });
      expect(row.className).toMatch(/\bh-8\b/);
      expect(row.className).toMatch(/\brounded-full\b/);
      expect(row.className).toMatch(/\bgap-2\.5\b/);
      expect(row.className).toMatch(/\bpl-3\b/);
      expect(row.className).toMatch(/\bpr-2\b/);
      expect(row.className).toContain('text-[13px]');
      expect(row.className).toContain('hover:bg-foreground/7');
      expect(row.querySelector('svg')?.classList.contains('size-3.5')).toBe(true);
      const kbd = row.querySelector('kbd');
      expect(kbd?.className).toContain('rounded-full');
      expect(kbd?.className).toContain('bg-neutral-200');
      expect(kbd?.className).toContain('text-neutral-800');
      expect(kbd?.className).toContain('text-[10px]');
    }
  });

  it('список: отступ 0 10 14 10, между проектами 16, между карточками 6', () => {
    setWorks([makeWork('w-1', { projectPath: '/p/one' }), makeWork('w-2', { projectPath: '/p/two' })]);
    render(<Harness />);
    const listEl = list();
    expect(listEl.className).toMatch(/\bpx-2\.5\b/);
    expect(listEl.className).toMatch(/\bpb-3\.5\b/);
    expect(listEl.querySelector('[data-projects]')?.className).toMatch(/\bgap-4\b/);
    const nav = document.querySelector('[data-sidebar-nav]');
    expect(nav?.className).toMatch(/\bgap-0\.5\b/);
    expect(nav?.className).toMatch(/\bpx-2\.5\b/);
    expect(nav?.className).toMatch(/\bpt-1\b/);
    expect(nav?.className).toMatch(/\bpb-2\.5\b/);
  });

  it('у корня сайдбара нет своей правой границы — шов рисует Resizer', () => {
    render(<Harness />);
    const root = document.querySelector<HTMLElement>('[data-work-sidebar]');
    expect(root?.className).not.toMatch(/\bborder-r\b/);
  });
});

describe('перерисовки карточек (раунд исправлений 1 куска 3.3, ревью A)', () => {
  it('activity.changed сессии работы A перерисовывает карточку A и не трогает карточку B', () => {
    const a = makeWork('w-a', { projectPath: '/p/one', sessions: [makeSession('s-01', 'a')] });
    const b = makeWork('w-b', { projectPath: '/p/one', sessions: [makeSession('s-01', 'b')] });
    setWorks([a, b]);
    render(<Harness />);
    const refA = { projectPath: a.projectPath, workId: a.map.work.id, sessionId: 's-01' };

    cardRenders.ids = [];
    act(() => useActivityStore.setState({ byRef: activityMap([makeActivity(refA, 'working')]) }));
    expect(cardRenders.ids).toContain('w-a');
    expect(cardRenders.ids).not.toContain('w-b');

    // Только метрики: порядок тот же, внимание то же — карточку B не трогает тоже.
    cardRenders.ids = [];
    act(() =>
      useActivityStore.setState({
        byRef: activityMap([
          makeActivity(refA, 'working', {
            metrics: { model: 'opus', contextTokens: 10, contextWindow: 100, costUsd: null, updatedAt: '2026-09-27T09:00:01.000Z' } as never,
          }),
        ]),
      }),
    );
    expect(cardRenders.ids).toContain('w-a');
    expect(cardRenders.ids).not.toContain('w-b');
  });
});

// ---------------------------------------------------------------------------
// Кусок 3.4: меню, переименование и кеши сайдбара.
// ---------------------------------------------------------------------------

describe('WorkSidebar — SectionMenu (тест 8)', () => {
  it('«⋯» заголовка секции: Show done зовёт patchUi({ showDoneWorks: false }), работы done пропадают', () => {
    const open = makeWork('w-open', { projectPath: '/p/alpha', title: 'Open one' });
    const done = makeWork('w-done', { projectPath: '/p/alpha', title: 'Done one', status: 'done' });
    setWorks([open, done]);
    useUiStore.getState().init(bridge);
    // patchUi уходит в app.saveUi сырым патчем — по нему и видно, что позвали.
    const saveUi = vi.spyOn(bridge.app, 'saveUi');
    render(<Harness />);
    expect(cardKeys()).toEqual([keyOf(open), keyOf(done)]);

    const header = document.querySelector<HTMLElement>('[data-section-key="/p/alpha"]');
    if (header === null) throw new Error('заголовка нет');
    fireEvent.keyDown(within(header).getByRole('button', { name: S.sidebar.sectionMenu }), { key: 'Enter' });
    const item = screen.getByRole('menuitemcheckbox', { name: 'Show done' });
    expect(item.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(item);

    expect(saveUi).toHaveBeenCalledWith({ showDoneWorks: false });
    expect(useUiStore.getState().ui.showDoneWorks).toBe(false);
    expect(cardKeys()).toEqual([keyOf(open)]);
    // Меню не сворачивало группу.
    expect(useUiStore.getState().ui.collapsedProjects).toEqual([]);
  });
});

describe('WorkSidebar — меню и переименование держат порядок (тест 18)', () => {
  const older = makeWork('w-old', { createdAt: '2026-09-27T07:00:00.000Z', title: 'Older', sessions: [makeSession('s-01', 'a')] });
  const newer = makeWork('w-new', { createdAt: '2026-09-27T08:00:00.000Z', title: 'Newer', sessions: [makeSession('s-01', 'b')] });
  const blockOlder = (): void =>
    act(() =>
      useActivityStore.setState({
        byRef: activityMap([makeActivity({ projectPath: older.projectPath, workId: 'w-old', sessionId: 's-01' }, 'blocked')]),
      }),
    );

  it('меню карточки открыто, указатель ушёл со списка — blocked порядок не меняет; меню закрыто — новый порядок', () => {
    setWorks([older, newer]);
    render(<Harness />);
    expect(cardKeys()).toEqual([keyOf(newer), keyOf(older)]);

    fireEvent.pointerEnter(list());
    fireEvent.contextMenu(document.querySelector(`[data-work-key="${keyOf(newer)}"]`) as HTMLElement);
    fireEvent.pointerLeave(list());
    expect(useUiStore.getState().sidebarHovering).toBe(true);
    blockOlder();
    expect(cardKeys()).toEqual([keyOf(newer), keyOf(older)]);

    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    expect(useUiStore.getState().sidebarHovering).toBe(false);
    expect(cardKeys()).toEqual([keyOf(older), keyOf(newer)]);
  });

  it('во время InlineRename — так же', () => {
    setWorks([older, newer]);
    render(<Harness />);
    fireEvent.pointerEnter(list());
    fireEvent.doubleClick(screen.getByText('Newer'));
    const input = screen.getByRole('textbox');
    fireEvent.pointerLeave(list());
    blockOlder();
    expect(cardKeys()).toEqual([keyOf(newer), keyOf(older)]);

    fireEvent.keyDown(input, { key: 'Escape' });
    expect(cardKeys()).toEqual([keyOf(older), keyOf(newer)]);
  });
});

describe('WorkSidebar — кеши колбэков и срезов (решение контролёра 3)', () => {
  it('работа удалена из снимка — её записей в кешах нет: вернувшаяся получает новые колбэки и срез', () => {
    const a = makeWork('w-a', { sessions: [makeSession('s-01', 'a')] });
    const b = makeWork('w-b', { sessions: [makeSession('s-01', 'b')] });
    useActivityStore.setState({
      byRef: activityMap([makeActivity({ projectPath: a.projectPath, workId: 'w-a', sessionId: 's-01' }, 'working')]),
    });
    setWorks([a, b]);
    cardRenders.props = [];
    render(<Harness />);
    const lastProps = (id: string): import('./WorkCard.js').WorkCardProps | undefined =>
      cardRenders.props.filter((props) => props.entry.map.work.id === id).at(-1);
    const before = lastProps('w-a');

    act(() => setWorks([b]));
    act(() => setWorks([a, b]));
    const after = lastProps('w-a');

    expect(after?.onActivate).not.toBe(before?.onActivate);
    expect(after?.onOpenRoom).not.toBe(before?.onOpenRoom);
    expect(after?.activity).not.toBe(before?.activity);
    expect(after?.activity).toEqual(before?.activity);
    // Колбэки уцелевшей работы — прежние.
    const bProps = cardRenders.props.filter((props) => props.entry.map.work.id === 'w-b');
    expect(bProps.at(-1)?.onActivate).toBe(bProps[0]?.onActivate);
  });
});

describe('WorkSidebar — клавиатура (спека 6.5, кусок 3.4)', () => {
  it('фокус в список — курсор на активной карточке; ↑↓ по карточкам и строкам; Enter открывает', () => {
    const onActivateWork = vi.fn();
    const onOpenSession = vi.fn();
    const a = makeWork('w-a', { createdAt: '2026-09-27T08:00:00.000Z', sessions: [makeSession('s-01', 'a')] });
    const b = makeWork('w-b', { createdAt: '2026-09-27T07:00:00.000Z', sessions: [makeSession('s-01', 'b')] });
    setWorks([a, b]);
    useLayoutStore.setState({ activeWorkKey: keyOf(b) });
    render(<Harness onActivateWork={onActivateWork} onOpenSession={onOpenSession} />);
    expect(cardKeys()).toEqual([keyOf(a), keyOf(b)]);

    // Tab из «New workspace» попадает в первый доступный элемент списка — курсор на активной.
    const firstRow = document.querySelector<HTMLElement>(`[data-work-key="${keyOf(a)}"] [data-session-id="s-01"]`);
    act(() => screen.getByText(S.sidebar.addWorkspace).closest('button')?.focus());
    act(() => firstRow?.focus());
    const cardB = document.querySelector<HTMLElement>(`[data-work-key="${keyOf(b)}"]`);
    expect(document.activeElement).toBe(cardB);

    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(firstRow);
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'ArrowUp' });
    expect(document.activeElement?.getAttribute('data-work-key')).toBe(keyOf(a));
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'Enter' });
    expect(onActivateWork).toHaveBeenCalledWith(keyOf(a));

    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'ArrowDown' });
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'Enter' });
    expect(onOpenSession).toHaveBeenCalledWith(keyOf(a), 's-01');
  });

  it('→ разворачивает закрытые сессии карточки, ← сворачивает; Shift+F10 — меню под курсором', () => {
    const entry = makeWork('w-k', { sessions: [makeSession('s-01', 'open'), makeSession('s-02', 'old', { lifecycle: 'closed' })] });
    setWorks([entry]);
    useLayoutStore.setState({ activeWorkKey: keyOf(entry) });
    render(<Harness />);
    const card = document.querySelector<HTMLElement>(`[data-work-key="${keyOf(entry)}"]`) as HTMLElement;
    act(() => card.focus());
    expect(card.querySelector('[data-session-id="s-02"]')).toBeNull();

    fireEvent.keyDown(card, { key: 'ArrowRight' });
    expect(card.querySelector('[data-session-id="s-02"]')).not.toBeNull();
    fireEvent.keyDown(card, { key: 'ArrowLeft' });
    expect(card.querySelector('[data-session-id="s-02"]')).toBeNull();

    fireEvent.keyDown(card, { key: 'F10', shiftKey: true });
    expect(screen.getByRole('menu')).toBeTruthy();
    expect(screen.getByText('Pin')).toBeTruthy();
  });

  it('→ и ← на карточке раскрывают и сворачивают оба блока разом: «Closed sessions» и «Archived rooms» (архив комнат, 5.1)', () => {
    const entry = makeWork('w-ka', {
      sessions: [makeSession('s-01', 'open'), makeSession('s-02', 'asleep', { lifecycle: 'sleeping' }), makeSession('s-03', 'gone', { lifecycle: 'closed' })],
      rooms: [{ ...makeRoom('r-01', 'Old room'), members: ['s-02'], lead: 's-02', archivedAt: '2026-10-08T12:00:00.000Z' }],
    });
    setWorks([entry]);
    useLayoutStore.setState({ activeWorkKey: keyOf(entry) });
    render(<Harness />);
    const card = document.querySelector<HTMLElement>(`[data-work-key="${keyOf(entry)}"]`) as HTMLElement;
    act(() => card.focus());
    const closed = (): HTMLElement | null => card.querySelector<HTMLElement>('[data-closed-sessions]');
    const archived = (): HTMLElement | null => card.querySelector<HTMLElement>('[data-archived-rooms]');
    expect(closed()?.textContent).toBe('Closed sessions1');
    expect(archived()?.textContent).toBe('Archived rooms1');
    expect(card.querySelector('[data-room-row]')).toBeNull();
    expect(card.querySelector('[data-session-id="s-03"]')).toBeNull();

    fireEvent.keyDown(card, { key: 'ArrowRight' });
    expect(card.querySelector('[data-room-row="r-01"]')).not.toBeNull();
    expect(card.querySelector('[data-closed-sessions-list] [data-session-id="s-03"]')).not.toBeNull();
    expect(closed()?.getAttribute('aria-expanded')).toBe('true');
    expect(archived()?.getAttribute('aria-expanded')).toBe('true');
    fireEvent.keyDown(card, { key: 'ArrowLeft' });
    expect(card.querySelector('[data-room-row]')).toBeNull();
    expect(card.querySelector('[data-session-id="s-03"]')).toBeNull();
    expect(closed()?.getAttribute('aria-expanded')).toBe('false');
    expect(archived()?.getAttribute('aria-expanded')).toBe('false');
  });
});

/** Следующий по порядку Tab элемент документа после `from` (tabIndex ≥ 0, как считает браузер). */
function nextTabbable(from: HTMLElement): HTMLElement | null {
  const all = [...document.querySelectorAll<HTMLElement>('a[href], button, input, textarea, select, [tabindex]')].filter(
    (element) => element.tabIndex >= 0 && !(element as HTMLButtonElement).disabled,
  );
  return all.find((element) => (from.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0 && !from.contains(element)) ?? null;
}

describe('WorkSidebar — клавиатура, раунд исправлений 1 (находки 2–5)', () => {
  const a = makeWork('w-a', { createdAt: '2026-09-27T08:00:00.000Z', sessions: [makeSession('s-01', 'a1'), makeSession('s-02', 'a2')] });
  const b = makeWork('w-b', { createdAt: '2026-09-27T07:00:00.000Z', sessions: [makeSession('s-01', 'b1')] });
  const cardOf = (entry: WindowWorkEntry): HTMLElement => document.querySelector<HTMLElement>(`[data-work-key="${keyOf(entry)}"]`) as HTMLElement;
  const rowOf = (entry: WindowWorkEntry, id: string): HTMLElement =>
    document.querySelector<HTMLElement>(`[data-work-key="${keyOf(entry)}"] [data-session-id="${id}"]`) as HTMLElement;
  const stops = (): HTMLElement[] =>
    [...list().querySelectorAll<HTMLElement>('[data-work-key], [data-session-id]')].filter((element) => element.tabIndex === 0);

  function setup(): void {
    setWorks([a, b]);
    useLayoutStore.setState({ activeWorkKey: keyOf(b) });
    render(<Harness />);
  }

  it('находка 3: клик по пустому месту списка, когда фокус уже на строке в списке, — курсор на активной карточке', () => {
    setup();
    const row = rowOf(a, 's-02');
    fireEvent.pointerDown(row);
    act(() => row.focus());
    fireEvent.pointerUp(row);
    expect(document.activeElement).toBe(row);

    fireEvent.pointerDown(list());
    act(() => list().focus());
    fireEvent.pointerUp(list());
    expect(document.activeElement).toBe(cardOf(b));
  });

  // T7 (план 2026-11-30, §2.1): `aria-selected` — массовый набор (`selection.ts`), точку входа
  // обозначает roving tabindex: tabIndex 0 только у элемента под курсором.
  it('находка 5: одна точка входа — tabIndex 0 только у элемента под курсором, роли дерева и aria-multiselectable', () => {
    setup();
    expect(list().getAttribute('role')).toBe('tree');
    expect(list().getAttribute('aria-multiselectable')).toBe('true');
    expect(cardOf(a).getAttribute('role')).toBe('treeitem');
    expect(rowOf(a, 's-01').getAttribute('role')).toBe('treeitem');
    // До курсора точка входа — активная карточка.
    expect(stops()).toEqual([cardOf(b)]);

    act(() => screen.getByText(S.sidebar.addWorkspace).closest('button')?.focus());
    act(() => rowOf(a, 's-01').focus());
    expect(document.activeElement).toBe(cardOf(b));
    expect(cardOf(b).getAttribute('aria-selected')).toBe('false');
    expect(stops()).toEqual([cardOf(b)]);
    // Tab с курсора уходит из сайдбара одним нажатием: строк сессий в порядке Tab нет.
    const next = nextTabbable(cardOf(b));
    expect(next === null || !list().contains(next)).toBe(true);

    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(rowOf(b, 's-01'));
    expect(stops()).toEqual([rowOf(b, 's-01')]);
    expect(rowOf(b, 's-01').getAttribute('aria-selected')).toBe('false');
    expect(cardOf(b).getAttribute('aria-selected')).toBe('false');
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'ArrowUp' });
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'ArrowUp' });
    expect(stops()).toEqual([rowOf(a, 's-02')]);
  });

  it('находка 4: →/← на карточке, затем Shift+F10 → Esc — фокус на той же карточке; у строки — на строке', async () => {
    const closed = makeWork('w-c', { sessions: [makeSession('s-01', 'open'), makeSession('s-02', 'old', { lifecycle: 'closed' })] });
    setWorks([closed, b]);
    useLayoutStore.setState({ activeWorkKey: keyOf(b) });
    render(<Harness />);
    const card = cardOf(closed);
    act(() => card.focus());
    fireEvent.keyDown(card, { key: 'ArrowRight' });
    fireEvent.keyDown(card, { key: 'ArrowLeft' });
    fireEvent.keyDown(card, { key: 'F10', shiftKey: true });
    expect(screen.getByRole('menu')).toBeTruthy();
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    // Radix возвращает фокус таймером после размонтирования меню.
    await waitFor(() => expect(document.activeElement).toBe(cardOf(closed)));

    fireEvent.keyDown(cardOf(closed), { key: 'ArrowDown' });
    const row = rowOf(closed, 's-01');
    expect(document.activeElement).toBe(row);
    fireEvent.keyDown(row, { key: 'F10', shiftKey: true });
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    await waitFor(() => expect(document.activeElement).toBe(rowOf(closed, 's-01')));
  });

  it('находка 2: меню и подтверждение открываются и закрываются — стек не переполняется, фокус не скачет', async () => {
    setup();
    const errors = vi.spyOn(console, 'error');
    act(() => rowOf(a, 's-01').focus());
    for (let i = 0; i < 3; i += 1) {
      fireEvent.keyDown(rowOf(a, 's-01'), { key: 'F10', shiftKey: true });
      const item = screen.getByText('Stop');
      act(() => item.focus());
      fireEvent.click(item);
      fireEvent.click(screen.getByText('Cancel'));
      fireEvent.keyDown(cardOf(a), { key: 'F10', shiftKey: true });
      fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
      await waitFor(() => expect(document.activeElement).toBe(cardOf(a)));
    }
    const overflow = errors.mock.calls.filter((args) => args.some((arg) => String(arg).includes('Maximum call stack')));
    errors.mockRestore();
    expect(overflow).toEqual([]);
  });
});

describe('WorkSidebar — возврат фокуса после подтверждений и палитры (кусок 3.4, раунд 2)', () => {
  const a = makeWork('w-a', { createdAt: '2026-09-27T08:00:00.000Z', sessions: [makeSession('s-01', 'a1')] });
  const b = makeWork('w-b', { createdAt: '2026-09-27T07:00:00.000Z', sessions: [makeSession('s-01', 'b1')] });
  const cardOf = (entry: WindowWorkEntry): HTMLElement => document.querySelector<HTMLElement>(`[data-work-key="${keyOf(entry)}"]`) as HTMLElement;
  const rowOf = (entry: WindowWorkEntry, id: string): HTMLElement =>
    document.querySelector<HTMLElement>(`[data-work-key="${keyOf(entry)}"] [data-session-id="${id}"]`) as HTMLElement;

  /** Как мышью: правая кнопка фокусирует карточку и открывает её меню. */
  function rightClick(element: HTMLElement): void {
    fireEvent.pointerDown(element, { button: 2 });
    act(() => element.focus());
    fireEvent.pointerUp(element, { button: 2 });
    fireEvent.contextMenu(element);
  }

  function setup(): void {
    setWorks([a, b]);
    useLayoutStore.setState({ activeWorkKey: keyOf(b) });
    bridge.setHandler('works.setStatus', () => ({ ok: true as const }));
    render(<Harness />);
  }

  it('Archive подтверждён — фокус в списке, не на body; карточка ушла из снимка — фокус на активной карточке', async () => {
    setup();
    rightClick(cardOf(a));
    fireEvent.click(screen.getByText(S.cardMenu.archive));
    fireEvent.click(screen.getByRole('button', { name: S.cardMenu.archive }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(document.activeElement).not.toBe(document.body));
    expect(list().contains(document.activeElement)).toBe(true);

    // Хост архивировал работу — карточка с фокусом пропала из DOM.
    act(() => setWorks([b]));
    await waitFor(() => expect(document.activeElement).toBe(cardOf(b)));
  });

  it('Cancel — фокус на карточке, откуда открыли меню; у строки сессии — на строке', async () => {
    setup();
    rightClick(cardOf(a));
    fireEvent.click(screen.getByText(S.cardMenu.archive));
    fireEvent.click(screen.getByText(S.common.cancel));
    await waitFor(() => expect(document.activeElement).toBe(cardOf(a)));

    rightClick(rowOf(a, 's-01'));
    fireEvent.click(screen.getByText(S.sidebar.sessionMenu.stop));
    fireEvent.click(screen.getByText(S.common.cancel));
    await waitFor(() => expect(document.activeElement).toBe(rowOf(a, 's-01')));
  });

  it('палитра, открытая кнопкой Search, закрыта Esc — фокус на кнопке Search', async () => {
    function WithPalette(): JSX.Element {
      return (
        <>
          <Harness />
          <Palette bridge={bridge} run={() => {}} />
        </>
      );
    }
    usePaletteStore.setState({ open: false, mode: 'default', query: '' });
    // cmdk палитры меряет список и прокручивает выделенную строку — в jsdom этого нет.
    vi.stubGlobal('ResizeObserver', class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    });
    Element.prototype.scrollIntoView = vi.fn();
    setWorks([a]);
    render(<WithPalette />);
    const search = screen.getByRole('button', { name: /Search/ });
    act(() => search.focus());
    fireEvent.click(search);
    const input = await screen.findByPlaceholderText(S.palette.placeholder);
    await waitFor(() => expect(document.activeElement).toBe(input));
    fireEvent.keyDown(input, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(search));
  });
});

// ---------------------------------------------------------------------------
// Кусок 5 плана «Organic»: комнаты в сайдбаре — клавиатура, ранги, строка «New session or room» (спека окна 2026-09-29).
// ---------------------------------------------------------------------------

describe('WorkSidebar — комнаты (кусок 5)', () => {
  const proposal = { id: 'p-01', from: 's-01', text: 'Решение', rev: 0, at: '2026-09-29T10:00:00.000Z' };
  const room = (patch: Partial<Room> = {}): Room => ({ ...makeRoom('r-01', 'Возвраты'), members: ['s-01', 's-02'], lead: 's-01', ...patch });
  const withRoom = (id: string, patch: Partial<Room> = {}, createdAt = '2026-09-27T08:00:00.000Z'): WindowWorkEntry =>
    makeWork(id, { createdAt, sessions: [makeSession('s-01', 'a'), makeSession('s-02', 'b'), makeSession('s-03', 'c')], rooms: [room(patch)] });
  const cardOf = (entry: WindowWorkEntry): HTMLElement => document.querySelector<HTMLElement>(`[data-work-key="${keyOf(entry)}"]`) as HTMLElement;
  const roomOf = (entry: WindowWorkEntry): HTMLElement => document.querySelector<HTMLElement>(`[data-work-key="${keyOf(entry)}"] [data-room-row]`) as HTMLElement;
  const rowOf = (entry: WindowWorkEntry, id: string): HTMLElement =>
    document.querySelector<HTMLElement>(`[data-work-key="${keyOf(entry)}"] [data-session-id="${id}"]`) as HTMLElement;
  const roomExpanded = (entry: WindowWorkEntry): boolean | undefined => useUiStore.getState().roomExpanded[`${keyOf(entry)}/r-01`];
  const stops = (): HTMLElement[] =>
    [...list().querySelectorAll<HTMLElement>('[data-work-key], [data-room-row], [data-session-id]')].filter((element) => element.tabIndex === 0);

  beforeEach(() => useUiStore.setState({ roomExpanded: {} }));

  it('Shift+F10 на строке комнаты — её меню, если хост его знает; иначе ничего не открывается', () => {
    const entry = withRoom('w-r');
    setWorks([entry]);
    useLayoutStore.setState({ activeWorkKey: keyOf(entry) });
    render(<Harness />);
    act(() => cardOf(entry).focus());
    fireEvent.keyDown(cardOf(entry), { key: 'ArrowDown' });
    expect(document.activeElement).toBe(rowOf(entry, 's-03'));
    fireEvent.keyDown(rowOf(entry, 's-03'), { key: 'ArrowDown' });
    expect(document.activeElement).toBe(roomOf(entry));
    fireEvent.keyDown(roomOf(entry), { key: 'F10', shiftKey: true });
    expect(screen.queryByRole('menu')).toBeNull();

    act(() => bridge.setHostMethods([...REQUIRED_METHODS, 'rooms.rename', 'rooms.delete']));
    fireEvent.keyDown(roomOf(entry), { key: 'F10', shiftKey: true });
    expect(screen.getByRole('menu')).toBeTruthy();
    expect(screen.getByText('Rename')).toBeTruthy();
    expect(screen.queryByText('Pin')).toBeNull();
  });

  it('карточка → сессия вне комнат → комната без владельца; Enter на комнате открывает её', () => {
    const onOpenRoom = vi.fn();
    const entry = withRoom('w-r');
    setWorks([entry]);
    useLayoutStore.setState({ activeWorkKey: keyOf(entry) });
    render(<Harness onOpenRoom={onOpenRoom} />);
    // Участники свёрнутой комнаты в DOM не выводятся; отдельная строка — только s-03.
    expect(rowOf(entry, 's-01')).toBeNull();
    act(() => cardOf(entry).focus());
    fireEvent.keyDown(cardOf(entry), { key: 'ArrowDown' });
    expect(document.activeElement).toBe(rowOf(entry, 's-03'));
    fireEvent.keyDown(rowOf(entry, 's-03'), { key: 'ArrowDown' });
    expect(document.activeElement).toBe(roomOf(entry));
    // T7: `aria-selected` — массовый набор (пуст), точку входа обозначает roving tabindex.
    expect(roomOf(entry).getAttribute('aria-selected')).toBe('false');
    expect(stops()).toEqual([roomOf(entry)]);
    // Комната без владельца стоит после самостоятельной сессии, участники свёрнуты.
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(rowOf(entry, 's-03'));
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(roomOf(entry));
    // Enter — как клик: комната открыта и развёрнута (правило 2.6 для клика).
    fireEvent.keyDown(roomOf(entry), { key: 'Enter' });
    expect(onOpenRoom).toHaveBeenCalledWith(keyOf(entry), 'r-01');
    expect(roomExpanded(entry)).toBe(true);
  });

  it('→ на комнате разворачивает (ручное перекрытие правила), ↓ идёт к участнику, ← на участнике — к карточке; ← на развёрнутой комнате сворачивает, на свёрнутой — к карточке', () => {
    const entry = withRoom('w-r');
    setWorks([entry]);
    useLayoutStore.setState({ activeWorkKey: keyOf(entry) });
    render(<Harness />);
    act(() => cardOf(entry).focus());
    fireEvent.keyDown(cardOf(entry), { key: 'ArrowDown' });
    fireEvent.keyDown(rowOf(entry, 's-03'), { key: 'ArrowDown' });
    fireEvent.keyDown(roomOf(entry), { key: 'ArrowRight' });
    expect(roomExpanded(entry)).toBe(true);
    expect(roomOf(entry).getAttribute('aria-expanded')).toBe('true');
    expect(roomOf(entry).querySelectorAll('[data-session-id]')).toHaveLength(2);

    fireEvent.keyDown(roomOf(entry), { key: 'ArrowDown' });
    expect(document.activeElement).toBe(rowOf(entry, 's-01'));
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'ArrowLeft' });
    expect(document.activeElement).toBe(cardOf(entry));

    fireEvent.keyDown(cardOf(entry), { key: 'ArrowDown' });
    fireEvent.keyDown(rowOf(entry, 's-03'), { key: 'ArrowDown' });
    expect(document.activeElement).toBe(roomOf(entry));
    fireEvent.keyDown(roomOf(entry), { key: 'ArrowLeft' });
    expect(roomExpanded(entry)).toBe(false);
    expect(roomOf(entry).getAttribute('aria-expanded')).toBe('false');
    fireEvent.keyDown(roomOf(entry), { key: 'ArrowLeft' });
    expect(document.activeElement).toBe(cardOf(entry));
  });

  it('Shift+F10 на строке комнаты меню не открывает и курсор для чужого меню не запоминает', () => {
    const entry = withRoom('w-r');
    setWorks([entry]);
    useLayoutStore.setState({ activeWorkKey: keyOf(entry) });
    render(<Harness />);
    act(() => roomOf(entry).focus());
    fireEvent.keyDown(roomOf(entry), { key: 'F10', shiftKey: true });
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('клик по строке комнаты — onOpenRoom с ключом работы; шеврон комнату не открывает', () => {
    const onOpenRoom = vi.fn();
    const entry = withRoom('w-r');
    setWorks([entry]);
    useLayoutStore.setState({ activeWorkKey: keyOf(entry) });
    render(<Harness onOpenRoom={onOpenRoom} />);
    fireEvent.click(within(roomOf(entry)).getByRole('button', { name: S.sidebar.showAgents }));
    expect(onOpenRoom).not.toHaveBeenCalled();
    fireEvent.click(roomOf(entry));
    expect(onOpenRoom).toHaveBeenCalledWith(keyOf(entry), 'r-01');
  });

  it('порядок карточек: работа с ждущим решением выше работы с письмом человеку, та выше просто работающей; значок карточки — вопрос', () => {
    const decision = withRoom('w-decision', { proposal }, '2026-09-27T08:00:00.000Z');
    const letter = makeWork('w-mail', {
      createdAt: '2026-09-27T07:00:00.000Z',
      sessions: [makeSession('s-01', 'a')],
      messages: [{ id: 'm-1', roomId: null, from: 's-01', to: ['human'], at: '2026-09-27T09:00:00.000Z', text: 'письмо', kind: 'note', readBy: {} }],
    });
    const busy = makeWork('w-busy', { createdAt: '2026-09-27T06:00:00.000Z', sessions: [makeSession('s-01', 'a')] });
    setWorks([busy, letter, decision]);
    useActivityStore.setState({
      byRef: activityMap([makeActivity({ projectPath: busy.projectPath, workId: 'w-busy', sessionId: 's-01' }, 'working')]),
    });
    render(<Harness />);
    expect(cardKeys()).toEqual([keyOf(decision), keyOf(letter), keyOf(busy)]);
    expect(cardOf(decision).querySelector('[data-work-glyph] [data-testid="agent-state-dot"]')?.getAttribute('data-state')).toBe('blocked');
    expect(cardOf(decision).querySelector('[data-room-row]')?.className).toContain('bg-accent-200');
  });

  it('«New session or room» — только у активной карточки со статусом active', () => {
    const first = withRoom('w-1', {}, '2026-09-27T08:00:00.000Z');
    const second = withRoom('w-2', {}, '2026-09-27T07:00:00.000Z');
    setWorks([first, second]);
    useLayoutStore.setState({ activeWorkKey: keyOf(second) });
    render(<Harness />);
    const rows = screen.getAllByText(S.sidebar.newSessionOrRoom);
    expect(rows).toHaveLength(1);
    expect(cardOf(second).contains(rows[0] as HTMLElement)).toBe(true);
    fireEvent.click(rows[0] as HTMLElement);
    expect(useUiStore.getState().dialogs.newSession).toMatchObject({ open: true, work: { projectPath: second.projectPath, workId: 'w-2' } });
  });
});

// Спека архива комнат и проектов, 6.1: архивные работы проекта спрятаны под ссылкой «N archived» внизу его группы.
describe('WorkSidebar — архивные работы под ссылкой проекта (спека архива, 6.1)', () => {
  const live = makeWork('w-live', { projectPath: '/p/beta', title: 'Live' });
  const arch = makeWork('w-arch', { projectPath: '/p/alpha', title: 'Old job', status: 'archived' });
  const archBeta = makeWork('w-arch-beta', { projectPath: '/p/beta', title: 'Old beta', status: 'archived' });
  const cardOf = (entry: WindowWorkEntry): HTMLElement | null => document.querySelector<HTMLElement>(`[data-work-key="${keyOf(entry)}"]`);
  const link = (projectPath: string): HTMLElement | null =>
    document.querySelector<HTMLElement>(`[data-section="${projectPath}"] [data-archived-works]`);

  beforeEach(() => useUiStore.setState({ archivedShownProjects: [], showArchived: false }));

  it('проект из одних архивных остаётся: шапка, «+» и ссылка; клик раскрывает приглушённую работу, «Hide archived» прячет', () => {
    setWorks([arch, live]);
    render(<Harness />);
    expect(document.querySelector('[data-section-key="/p/alpha"]')).not.toBeNull();
    expect(screen.getByRole('button', { name: S.sidebar.newWorkspaceInProject('alpha') })).toBeTruthy();
    expect(cardKeys()).toEqual([keyOf(live)]);
    expect(link('/p/alpha')?.textContent).toBe('1 archived');

    fireEvent.click(screen.getByRole('button', { name: '1 archived' }));
    expect(cardKeys()).toEqual([keyOf(live), keyOf(arch)]);
    expect(cardOf(arch)?.hasAttribute('data-dimmed')).toBe(true);
    expect(link('/p/alpha')?.textContent).toBe('Hide archived');

    fireEvent.click(screen.getByRole('button', { name: 'Hide archived' }));
    expect(cardKeys()).toEqual([keyOf(live)]);
    expect(link('/p/alpha')?.textContent).toBe('1 archived');
  });

  it('раскрытие одного проекта не раскрывает архивные другого; ссылка стоит после карточек своей группы', () => {
    setWorks([arch, live, archBeta]);
    render(<Harness />);
    fireEvent.click(link('/p/beta') as HTMLElement);
    expect(cardKeys()).toEqual([keyOf(live), keyOf(archBeta)]);
    expect(link('/p/alpha')?.textContent).toBe('1 archived');
    const group = document.querySelector<HTMLElement>('[data-section="/p/beta"]') as HTMLElement;
    expect(group.querySelector('[data-group-rail]')?.lastElementChild).toBe(link('/p/beta'));
  });

  it('общий показ архивных раскрывает всё, и ссылок в группах нет', () => {
    setWorks([arch, live]);
    render(<Harness />);
    act(() => useUiStore.getState().toggleShowArchived());
    expect(cardKeys()).toEqual([keyOf(live), keyOf(arch)]);
    expect(document.querySelector('[data-archived-works]')).toBeNull();
  });

  it('свёрнутый проект ссылку не показывает', () => {
    setWorks([arch, live]);
    useUiStore.setState({ ui: { ...DEFAULT_UI, collapsedProjects: ['/p/alpha'] } });
    render(<Harness />);
    expect(link('/p/alpha')).toBeNull();
  });

  it('ссылка — кнопка в порядке Tab, курсор стрелок на неё не встаёт: фокус остаётся на ней', () => {
    setWorks([arch, live]);
    useLayoutStore.setState({ activeWorkKey: keyOf(live) });
    render(<Harness />);
    const button = link('/p/alpha') as HTMLElement;
    expect(button.tabIndex).toBe(0);
    act(() => button.focus());
    fireEvent.keyDown(button, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(button);
  });

  it('при виртуализации ссылка — отдельная строка списка под карточками своей группы', () => {
    const many = Array.from({ length: 60 }, (_, index) => makeWork(`w-${String(index).padStart(2, '0')}`, { projectPath: '/p/many' }));
    setWorks([makeWork('w-first', { projectPath: '/p/a-first' }), makeWork('w-old', { projectPath: '/p/a-first', status: 'archived' }), ...many]);
    const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight');
    // Строкам виртуального списка — ненулевая высота: иначе замер схлопывает их в ноль и окно видимых строк уезжает в конец списка.
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
      configurable: true,
      get(this: HTMLElement) {
        if (this.hasAttribute('data-sidebar-list')) return 800;
        return this.hasAttribute('data-index') ? 60 : 0;
      },
    });
    try {
      render(<Harness />);
      const button = document.querySelector<HTMLElement>('[data-archived-works]') as HTMLElement;
      expect(button.textContent).toBe('1 archived');
      // Заголовок рисуется без ссылки, а ссылка — в своей строке виртуального списка.
      expect(button.closest('[data-section]')).toBeNull();
      expect(button.closest('[data-index]')).not.toBeNull();
      expect(document.querySelectorAll('[data-archived-works]')).toHaveLength(1);

      fireEvent.click(button);
      expect(cardKeys()).toContain(workKey('/p/a-first', 'w-old'));
      expect(document.querySelector('[data-archived-works]')?.textContent).toBe('Hide archived');
    } finally {
      if (original !== undefined) Object.defineProperty(HTMLElement.prototype, 'offsetHeight', original);
    }
  });
});

// ---------------------------------------------------------------------------
// T7 плана 2026-11-30 (§2.1–2.2): множественный выбор в сайдбаре — Ctrl/Cmd и Shift,
// keyboard, меню выделения, одна работа, pruning при скрытии строк.
// ---------------------------------------------------------------------------

describe('WorkSidebar — множественный выбор (T7)', () => {
  const room = { ...makeRoom('r-01', 'Возвраты'), members: ['s-03', 's-04'], lead: 's-03' };
  const a = makeWork('w-a', {
    createdAt: '2026-09-27T08:00:00.000Z',
    sessions: [makeSession('s-01', 'a1'), makeSession('s-02', 'a2'), makeSession('s-03', 'a3'), makeSession('s-04', 'a4')],
    rooms: [room],
  });
  const b = makeWork('w-b', { createdAt: '2026-09-27T07:00:00.000Z', sessions: [makeSession('s-01', 'b1')] });
  const cardOf = (entry: WindowWorkEntry): HTMLElement => document.querySelector<HTMLElement>(`[data-work-key="${keyOf(entry)}"]`) as HTMLElement;
  const rowOf = (entry: WindowWorkEntry, id: string): HTMLElement =>
    document.querySelector<HTMLElement>(`[data-work-key="${keyOf(entry)}"] [data-session-id="${id}"]`) as HTMLElement;
  const roomOf = (entry: WindowWorkEntry): HTMLElement =>
    document.querySelector<HTMLElement>(`[data-work-key="${keyOf(entry)}"] [data-room-row]`) as HTMLElement;
  const picked = (): { sessions: number; rooms: number } => selectionCounts(useMultiSelectionStore.getState().ids);
  const menuActions = (): Array<string | null> =>
    [...document.querySelectorAll('[role="menu"] [data-batch-action]')].map((element) => element.textContent);
  const menuAction = (action: string): HTMLElement =>
    document.querySelector<HTMLElement>(`[data-batch-action="${action}"]`) as HTMLElement;
  const closeMenu = (): void => {
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
  };
  /** Методы хоста вместо тех, что отдал фейковый мост. */
  async function hostWith(methods: string[]): Promise<void> {
    await waitFor(() => expect(useHostStore.getState().status.state).toBe('connected'));
    act(() => useHostStore.setState({ status: { state: 'connected', hostVersion: '0.0.0-test', methods } }));
  }

  beforeEach(() => {
    useMultiSelectionStore.setState({ ...emptySelection(), order: [] });
    useUiStore.setState({ roomExpanded: {} });
  });

  function setup(props: Partial<WorkSidebarProps> = {}): { onOpenSession: ReturnType<typeof vi.fn>; onOpenRoom: ReturnType<typeof vi.fn> } {
    const onOpenSession = vi.fn();
    const onOpenRoom = vi.fn();
    setWorks([a, b]);
    useLayoutStore.setState({ activeWorkKey: keyOf(a) });
    render(<Harness onOpenSession={onOpenSession} onOpenRoom={onOpenRoom} {...props} />);
    return { onOpenSession, onOpenRoom };
  }

  it('Ctrl+клик переключает строки без открытия: aria-selected, data-multi-selected, без полосы над списком', () => {
    const { onOpenSession } = setup();
    expect(list().getAttribute('aria-multiselectable')).toBe('true');

    fireEvent.click(rowOf(a, 's-01'), { ctrlKey: true });
    fireEvent.click(rowOf(a, 's-02'), { ctrlKey: true });
    expect(onOpenSession).not.toHaveBeenCalled();
    expect(rowOf(a, 's-01').getAttribute('aria-selected')).toBe('true');
    expect(rowOf(a, 's-02').getAttribute('aria-selected')).toBe('true');
    expect(rowOf(a, 's-01').hasAttribute('data-multi-selected')).toBe(true);
    expect(rowOf(a, 's-01').getAttribute('data-selected')).toBe('false');
    expect(picked()).toEqual({ sessions: 2, rooms: 0 });
    expect(document.querySelector('[data-multi-panel]')).toBeNull();

    // Повторный Ctrl+клик снимает строку.
    fireEvent.click(rowOf(a, 's-01'), { ctrlKey: true });
    expect(rowOf(a, 's-01').getAttribute('aria-selected')).toBe('false');
    expect(picked()).toEqual({ sessions: 1, rooms: 0 });
  });

  it('Cmd+клик (macOS) — тот же переключатель', () => {
    setup();
    fireEvent.click(rowOf(a, 's-01'), { metaKey: true });
    expect(rowOf(a, 's-01').getAttribute('aria-selected')).toBe('true');
    expect(picked()).toEqual({ sessions: 1, rooms: 0 });
  });

  it('Shift+клик — диапазон от anchor в экранном порядке, без открытия', () => {
    const { onOpenSession } = setup();
    fireEvent.click(rowOf(a, 's-01'));
    expect(onOpenSession).toHaveBeenCalledTimes(1);
    onOpenSession.mockClear();

    fireEvent.click(rowOf(a, 's-02'), { shiftKey: true });
    expect(onOpenSession).not.toHaveBeenCalled();
    expect(rowOf(a, 's-01').getAttribute('aria-selected')).toBe('true');
    expect(rowOf(a, 's-02').getAttribute('aria-selected')).toBe('true');
    expect(picked()).toEqual({ sessions: 2, rooms: 0 });
  });

  it('Shift+клик по видимой закрытой сессии включает строки основного списка и блока Closed sessions', () => {
    const entry = makeWork('w-closed-selection', {
      sessions: [makeSession('s-01', 'open'), makeSession('s-02', 'closed', { lifecycle: 'closed' })],
    });
    setWorks([entry]);
    useLayoutStore.setState({ activeWorkKey: keyOf(entry) });
    render(<Harness />);
    fireEvent.click(cardOf(entry).querySelector('[data-closed-sessions]') as HTMLElement);
    fireEvent.click(rowOf(entry, 's-01'));
    fireEvent.click(rowOf(entry, 's-02'), { shiftKey: true });
    expect(picked()).toEqual({ sessions: 2, rooms: 0 });
    expect(useMultiSelectionStore.getState().ids).toHaveLength(2);
  });

  it('выбор комнаты участников не включает: смешанный набор считает сессии и комнаты раздельно', () => {
    setup();
    fireEvent.click(roomOf(a), { ctrlKey: true });
    fireEvent.click(rowOf(a, 's-01'), { ctrlKey: true });
    expect(picked()).toEqual({ sessions: 1, rooms: 1 });
    // Участники комнаты (свёрнуты) в набор не попали.
    expect(useMultiSelectionStore.getState().ids).toHaveLength(2);
  });

  it('Shift+клик по развёрнутой комнате включает её участников как самостоятельные строки', () => {
    const { onOpenRoom } = setup();
    fireEvent.click(within(roomOf(a)).getByRole('button', { name: S.sidebar.showAgents }));
    expect(rowOf(a, 's-03')).not.toBeNull();
    onOpenRoom.mockClear();

    fireEvent.click(rowOf(a, 's-01'));
    fireEvent.click(rowOf(a, 's-03'), { shiftKey: true });
    expect(onOpenRoom).not.toHaveBeenCalled();
    // s-01, s-02, строка комнаты r-01 и участник s-03 — всё между ними в экранном порядке.
    expect(picked()).toEqual({ sessions: 3, rooms: 1 });
    expect(rowOf(a, 's-04').getAttribute('aria-selected')).toBe('false');
  });

  it('набор ограничен одной работой: Ctrl+клик в другой работе начинает набор заново', () => {
    setup();
    fireEvent.click(rowOf(a, 's-01'), { ctrlKey: true });
    fireEvent.click(rowOf(a, 's-02'), { ctrlKey: true });
    fireEvent.click(rowOf(b, 's-01'), { ctrlKey: true });
    expect(rowOf(a, 's-01').getAttribute('aria-selected')).toBe('false');
    expect(rowOf(a, 's-02').getAttribute('aria-selected')).toBe('false');
    expect(rowOf(b, 's-01').getAttribute('aria-selected')).toBe('true');
    expect(picked()).toEqual({ sessions: 1, rooms: 0 });
  });

  it('обычный клик открывает ровно одну строку и очищает набор', () => {
    const { onOpenSession } = setup();
    fireEvent.click(rowOf(a, 's-01'), { ctrlKey: true });
    fireEvent.click(rowOf(a, 's-02'), { ctrlKey: true });
    expect(useMultiSelectionStore.getState().ids).not.toEqual([]);

    fireEvent.click(rowOf(a, 's-01'));
    expect(onOpenSession).toHaveBeenCalledWith(keyOf(a), 's-01');
    expect(useMultiSelectionStore.getState().ids).toEqual([]);
    expect(rowOf(a, 's-02').getAttribute('aria-selected')).toBe('false');
  });

  it('клик по карточке очищает набор, не запоминая anchor', () => {
    const { onOpenSession } = setup();
    fireEvent.click(rowOf(a, 's-01'), { ctrlKey: true });
    fireEvent.click(cardOf(b));
    expect(useMultiSelectionStore.getState().ids).toEqual([]);
    expect(onOpenSession).not.toHaveBeenCalled();
    // После клика по карточке Shift+клик начинает диапазон с самой строки.
    fireEvent.click(rowOf(a, 's-01'));
    fireEvent.click(rowOf(a, 's-02'), { shiftKey: true });
    expect(picked()).toEqual({ sessions: 2, rooms: 0 });
  });

  it('правая кнопка на выбранной строке — меню выделения; Sleep доживает до подтверждения и серии', async () => {
    bridge.setHandler('sessions.stop', () => ({ ok: true as const }));
    setup();
    fireEvent.click(rowOf(a, 's-01'), { ctrlKey: true });
    fireEvent.click(rowOf(a, 's-02'), { ctrlKey: true });
    fireEvent.contextMenu(rowOf(a, 's-02'));

    const menu = screen.getByRole('menu');
    expect(within(menu).getByText(S.sidebar.selectionSummary(2, 0))).toBeTruthy();
    expect(menuActions()).toEqual([S.sidebar.batch.sleep(2), S.sidebar.batch.close(2), S.sidebar.clearSelection]);
    // Одиночных пунктов рядом с групповыми нет.
    expect(within(menu).queryByText(S.sidebar.sessionMenu.open)).toBeNull();
    expect(within(menu).queryByText(S.common.delete)).toBeNull();

    fireEvent.click(menuAction('sleep'));
    expect(screen.queryByRole('menu')).toBeNull();
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText(S.sidebar.batch.sleepConfirmTitle(2))).toBeTruthy();
    expect(bridge.calls.filter((call) => call.method === 'sessions.stop')).toEqual([]);
    fireEvent.click(within(dialog).getByRole('button', { name: S.sidebar.batch.sleepConfirm }));

    await waitFor(() => expect(useMultiSelectionStore.getState().ids).toEqual([]));
    expect(
      bridge.calls.filter((call) => call.method === 'sessions.stop').map((call) => (call.params as { ref: { sessionId: string } }).ref.sessionId),
    ).toEqual(['s-01', 's-02']);
  });

  it('отмена подтверждения — без вызовов, набор цел, фокус на строке меню', async () => {
    setup();
    fireEvent.click(rowOf(a, 's-01'), { ctrlKey: true });
    fireEvent.click(rowOf(a, 's-02'), { ctrlKey: true });
    fireEvent.contextMenu(rowOf(a, 's-02'));
    fireEvent.click(menuAction('close'));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: S.common.cancel }));

    await waitFor(() => expect(document.activeElement).toBe(rowOf(a, 's-02')));
    expect(bridge.calls.filter((call) => call.method === 'sessions.close')).toEqual([]);
    expect(picked()).toEqual({ sessions: 2, rooms: 0 });
  });

  it('вне набора и у единственной выбранной строки — прежнее одиночное меню', () => {
    setup();
    fireEvent.click(rowOf(a, 's-01'), { ctrlKey: true });
    fireEvent.contextMenu(rowOf(a, 's-01'));
    expect(within(screen.getByRole('menu')).getByText(S.sidebar.sessionMenu.open)).toBeTruthy();
    expect(menuActions()).toEqual([]);
    closeMenu();

    fireEvent.click(rowOf(a, 's-02'), { ctrlKey: true });
    fireEvent.contextMenu(rowOf(b, 's-01'));
    expect(within(screen.getByRole('menu')).getByText(S.sidebar.sessionMenu.open)).toBeTruthy();
    expect(menuActions()).toEqual([]);
    expect(picked()).toEqual({ sessions: 2, rooms: 0 });
  });

  it('смешанный набор: на строке комнаты и на строке сессии одни и те же действия', async () => {
    setup();
    await hostWith([...REQUIRED_METHODS, 'rooms.archive']);
    fireEvent.click(rowOf(a, 's-01'), { ctrlKey: true });
    fireEvent.click(roomOf(a), { ctrlKey: true });
    const expected = [S.sidebar.batch.sleep(1), S.sidebar.batch.close(1), S.sidebar.batch.archive(1), S.sidebar.clearSelection];

    fireEvent.contextMenu(rowOf(a, 's-01'));
    expect(menuActions()).toEqual(expected);
    closeMenu();
    expect(picked()).toEqual({ sessions: 1, rooms: 1 });

    fireEvent.contextMenu(roomOf(a));
    expect(menuActions()).toEqual(expected);
    expect(within(screen.getByRole('menu')).queryByText(S.sidebar.roomMenu.deleteEllipsis)).toBeNull();
    fireEvent.click(menuAction('archive'));
    expect(within(screen.getByRole('dialog')).getByText(S.sidebar.batch.archiveConfirmTitle(1))).toBeTruthy();
  });

  it('хост без методов комнат: у выбранной комнаты меню выделения, у невыбранной — меню карточки', async () => {
    setup();
    await hostWith(REQUIRED_METHODS.filter((method) => !method.startsWith('rooms.')));
    const row = roomOf(a);
    fireEvent.contextMenu(row);
    expect(menuActions()).toEqual([]);
    expect(row.hasAttribute('data-room-menu')).toBe(false);
    closeMenu();

    fireEvent.click(rowOf(a, 's-01'), { ctrlKey: true });
    fireEvent.click(row, { ctrlKey: true });
    // Строка та же: появление меню её не перемонтирует.
    expect(roomOf(a)).toBe(row);
    fireEvent.contextMenu(row);
    expect(menuActions()).toEqual([S.sidebar.batch.sleep(1), S.sidebar.batch.close(1), S.sidebar.clearSelection]);
  });

  it('Shift+F10 открывает меню выделения, «Clear» в нём снимает набор', () => {
    setup();
    act(() => cardOf(a).focus());
    fireEvent.keyDown(cardOf(a), { key: 'ArrowDown' });
    fireEvent.keyDown(rowOf(a, 's-01'), { key: ' ', ctrlKey: true });
    fireEvent.keyDown(rowOf(a, 's-01'), { key: 'ArrowDown', shiftKey: true });
    fireEvent.keyDown(rowOf(a, 's-02'), { key: 'F10', shiftKey: true });
    expect(menuActions()).toContain(S.sidebar.batch.sleep(2));

    fireEvent.click(menuAction('clear'));
    expect(useMultiSelectionStore.getState().ids).toEqual([]);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('keyboard: Ctrl+Space переключает, Shift+↑↓ расширяет, Escape очищает', () => {
    setup();
    act(() => cardOf(a).focus());
    fireEvent.keyDown(cardOf(a), { key: 'ArrowDown' });
    expect(document.activeElement).toBe(rowOf(a, 's-01'));

    fireEvent.keyDown(rowOf(a, 's-01'), { key: ' ', ctrlKey: true });
    expect(rowOf(a, 's-01').getAttribute('aria-selected')).toBe('true');
    expect(picked()).toEqual({ sessions: 1, rooms: 0 });

    fireEvent.keyDown(rowOf(a, 's-01'), { key: 'ArrowDown', shiftKey: true });
    expect(document.activeElement).toBe(rowOf(a, 's-02'));
    expect(rowOf(a, 's-02').getAttribute('aria-selected')).toBe('true');
    expect(picked()).toEqual({ sessions: 2, rooms: 0 });

    fireEvent.keyDown(rowOf(a, 's-02'), { key: 'Escape' });
    expect(useMultiSelectionStore.getState().ids).toEqual([]);
    expect(rowOf(a, 's-01').getAttribute('aria-selected')).toBe('false');
    expect(rowOf(a, 's-02').getAttribute('aria-selected')).toBe('false');
  });

  it('клик по пустому месту списка очищает набор', () => {
    setup();
    fireEvent.click(rowOf(a, 's-01'), { ctrlKey: true });
    expect(useMultiSelectionStore.getState().ids).not.toEqual([]);
    fireEvent.pointerDown(list());
    expect(useMultiSelectionStore.getState().ids).toEqual([]);
  });

  it('сворачивание комнаты убирает её участников из набора (pruning), строка комнаты остаётся', () => {
    setup();
    fireEvent.click(within(roomOf(a)).getByRole('button', { name: S.sidebar.showAgents }));
    fireEvent.click(rowOf(a, 's-03'), { ctrlKey: true });
    fireEvent.click(roomOf(a), { ctrlKey: true });
    expect(picked()).toEqual({ sessions: 1, rooms: 1 });

    // Сворачивание комнаты скрывает участника: pruning убирает его из набора.
    fireEvent.click(within(roomOf(a)).getByRole('button', { name: S.sidebar.hideAgents }));
    expect(picked()).toEqual({ sessions: 0, rooms: 1 });
    expect(useMultiSelectionStore.getState().ids).toEqual([
      selectionId({ workKey: keyOf(a), kind: 'room', id: 'r-01' }),
    ]);
  });

  it('строка, пропавшая из карты, из набора уходит', () => {
    setup();
    fireEvent.click(rowOf(a, 's-01'), { ctrlKey: true });
    fireEvent.click(rowOf(a, 's-02'), { ctrlKey: true });
    // Работа a ушла из снимка — обе её строки пропали из видимого порядка: набор пуст.
    act(() => setWorks([b]));
    expect(useMultiSelectionStore.getState().ids).toEqual([]);
    expect(useMultiSelectionStore.getState().ids).toEqual([]);
  });

  it('подкраска needs-you не стирает отметку выбора', () => {
    setWorks([a]);
    useLayoutStore.setState({ activeWorkKey: keyOf(a) });
    useActivityStore.setState({
      byRef: activityMap([makeActivity({ projectPath: a.projectPath, workId: 'w-a', sessionId: 's-02' }, 'blocked')]),
    });
    render(<Harness />);
    fireEvent.click(rowOf(a, 's-02'), { ctrlKey: true });
    expect(rowOf(a, 's-02').getAttribute('aria-selected')).toBe('true');
    expect(rowOf(a, 's-02').hasAttribute('data-multi-selected')).toBe(true);
    expect(rowOf(a, 's-02').className).toContain('bg-accent-200');
  });

  it('Shift+F10 и одиночное меню работают при непустом наборе', () => {
    setup();
    fireEvent.click(rowOf(a, 's-01'), { ctrlKey: true });
    act(() => rowOf(a, 's-01').focus());
    fireEvent.keyDown(rowOf(a, 's-01'), { key: 'F10', shiftKey: true });
    expect(screen.getByRole('menu')).toBeTruthy();
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    // Набор после меню сохранился, строка одна.
    expect(picked()).toEqual({ sessions: 1, rooms: 0 });
  });
});
