/**
 * Тесты 3 и 7 куска 3.3: карточка работы (спека 6.3). Облик Organic (спека окна 2026-09-29, 1.2): радиус
 * 16, отступ 8 8 8 10; активная — фон `neutral-100` и `shadow-sm`, неактивная под курсором — `text 4%`
 * (токен `--card-hover`); в строке заголовка — значок самого срочного состояния, название, `✉N`, `#N`,
 * время; полосы внимания слева нет.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { toast } from 'sonner';
import type { Message, Room, WindowWorkEntry } from '@parley/core';
import { S } from '../../shared/strings.js';
import type { WorkAttention } from '../attention/derive.js';
import { roomKey } from '../lib/room-view.js';
import { workKey } from '../lib/tree-order.js';
import { encodeIpcError } from '../../shared/ipc-error.js';
import { REQUIRED_METHODS } from '../lib/capabilities.js';
import { useHostStore } from '../store/host.js';
import { useUiStore } from '../store/ui.js';
import { createFakeBridge, type FakeBridge } from '../test-utils/fake-bridge.js';
import { activityMap, makeActivity, makeLetter, makeNeed, makeRoom, makeSession, makeWork } from '../test-utils/work-fixtures.js';
import { showArchivedRooms, showClosedSessions, WorkCard, type WorkCardProps } from './WorkCard.js';

vi.mock('sonner', () => ({ toast: vi.fn() }));

// Решение контролёра 3: пропсы строк сессий — чтобы видеть, что кеш колбэков строк чистится.
const rowProps = vi.hoisted(() => ({ all: [] as Array<import('./SessionRow.js').SessionRowProps> }));
vi.mock('./SessionRow.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./SessionRow.js')>();
  const real = actual.SessionRow as unknown as { type?: (props: import('./SessionRow.js').SessionRowProps) => JSX.Element };
  const inner = real.type;
  if (typeof inner !== 'function') return actual;
  return {
    ...actual,
    SessionRow: {
      ...actual.SessionRow,
      type: (props: import('./SessionRow.js').SessionRowProps) => {
        rowProps.all.push(props);
        return inner(props);
      },
    },
  };
});

let bridge: FakeBridge;
let disposeHost: () => void = () => {};

beforeEach(() => {
  bridge = createFakeBridge();
  disposeHost = useHostStore.getState().init(bridge);
  useUiStore.setState({ sidebarHolds: {} });
  vi.mocked(toast).mockClear();
});

const NOW = new Date('2026-09-27T10:00:00.000Z');

function attention(patch: Partial<WorkAttention> = {}): WorkAttention {
  return {
    level: 'idle',
    needsYou: 0,
    unseen: 0,
    humanUnread: 0,
    roomsUnread: {},
    roomMentions: {},
    roomCallbacks: {},
    lastEventAt: '2026-09-27T09:57:00.000Z',
    ...patch,
  };
}

function renderCard(entry: WindowWorkEntry, patch: Partial<WorkCardProps> = {}) {
  const props: WorkCardProps = {
    entry,
    attention: attention(),
    activity: {},
    active: false,
    pinned: false,
    branch: null,
    now: NOW,
    selectedSessionId: null,
    onActivate: () => {},
    onOpenSession: () => {},
    onOpenMail: () => {},
    onOpenRoom: () => {},
    bridge,
    ...patch,
  };
  return render(<WorkCard {...props} />);
}

const card = (): HTMLElement => {
  const element = document.querySelector<HTMLElement>('[data-work-key]');
  if (element === null) throw new Error('карточки нет');
  return element;
};

/** Заголовок-переключатель блока «Closed sessions»; `null` — блока нет. */
const closedToggle = (): HTMLElement | null => document.querySelector<HTMLElement>('[data-closed-sessions]');

afterEach(() => {
  cleanup();
  disposeHost();
});

describe('WorkCard (тест 3)', () => {
  const entry = makeWork('w-01', { projectPath: '/Users/me/VoiceStudio', title: 'Редизайн окна' });

  it('shows closed owner above owned rooms with connectors and expands member references without recursion', () => {
    const owner = makeSession('s-owner', 'Coordinator', { lifecycle: 'closed' });
    const worker = makeSession('s-worker', 'Builder');
    const owned = { ...makeRoom('r-owned', 'Owned'), ownerId: owner.id, members: [owner.id, worker.id], lead: worker.id };
    renderCard(makeWork('w-owner', { sessions: [owner, worker], rooms: [owned] }));
    expect(card().querySelectorAll('[data-room-row="r-owned"]')).toHaveLength(1);
    expect(card().querySelectorAll('[data-session-id="s-owner"]')).toHaveLength(1);
    expect(card().querySelector('[data-room-row="r-owned"] [data-tree-guide="elbow"]')).not.toBeNull();
  });

  it('значки веток: две открытые worktree-сессии с общей базой — один цвет, сессия с другой базой — без цвета', () => {
    const wt = (id: string, base: string) => ({ path: `/tmp/${id}`, branch: `parley/w-01/${id}`, base, createdAt: null });
    renderCard(
      makeWork('w-01', {
        sessions: [
          makeSession('s-01', 'a', { worktree: wt('s-01', 'main') }),
          makeSession('s-02', 'b', { worktree: wt('s-02', 'main') }),
          makeSession('s-03', 'c', { worktree: wt('s-03', 'develop') }),
        ],
      }),
    );
    const colorOf = (id: string): string | null =>
      card().querySelector(`[data-session-id="${id}"] [data-worktree]`)?.getAttribute('data-branch-color') ?? null;
    // `main` → FNV-1a % 5 = 2, значит слот 3 в атрибуте.
    expect(colorOf('s-01')).toBe('3');
    expect(colorOf('s-02')).toBe('3');
    expect(colorOf('s-03')).toBeNull();
    expect(card().querySelector('[data-session-id="s-03"] [data-worktree]')).not.toBeNull();
  });

  it('на корне data-work-key', () => {
    renderCard(entry);
    expect(card().getAttribute('data-work-key')).toBe(workKey('/Users/me/VoiceStudio', 'w-01'));
  });

  it('полосы внимания слева нет: состояние несёт значок в строке заголовка', () => {
    for (const level of ['needs-you', 'working', 'unseen', 'idle'] as const) {
      renderCard(entry, { attention: attention({ level }) });
      expect(card().querySelector('[data-attention-strip]'), level).toBeNull();
      cleanup();
    }
  });

  it('карточка: радиус 16, отступ 8 8 8 10, зазор 6 сверху; активная — neutral-100 и shadow-sm, прочая — hover --card-hover', () => {
    renderCard(entry);
    expect(card().className).toMatch(/\brounded-md\b/);
    expect(card().className).toMatch(/\bpy-2\b/);
    expect(card().className).toMatch(/\bpl-2\.5\b/);
    expect(card().className).toMatch(/\bpr-2\b/);
    expect(card().className).toMatch(/\bmt-1\.5\b/);
    expect(card().className).toContain('hover:bg-card-hover');
    expect(card().className).not.toMatch(/\bbg-neutral-100\b/);
    expect(card().className).not.toMatch(/\bshadow-sm\b/);
    expect(card().className).not.toMatch(/\bborder\b/);
    cleanup();
    renderCard(entry, { active: true });
    expect(card().className).toMatch(/\bbg-neutral-100\b/);
    expect(card().className).toMatch(/\bshadow-sm\b/);
    expect(card().className).not.toContain('hover:bg-card-hover');
  });

  it('жирный (700) заголовок при unseen и при письме человеку, иначе 500', () => {
    renderCard(entry, { attention: attention({ unseen: 1 }) });
    expect(screen.getByText('Редизайн окна').className).toContain('font-bold');
    cleanup();
    renderCard(entry, { attention: attention({ humanUnread: 1 }) });
    expect(screen.getByText('Редизайн окна').className).toContain('font-bold');
    cleanup();
    renderCard(entry);
    expect(screen.getByText('Редизайн окна').className).toContain('font-medium');
    expect(screen.getByText('Редизайн окна').className).not.toContain('font-bold');
    expect(screen.getByText('Редизайн окна').className).toContain('text-[13px]');
  });

  it('✉N: значок Mail, число, accent-700, тултип «N unread messages to you»; клик — onOpenMail, а не onActivate', () => {
    const onOpenMail = vi.fn();
    const onActivate = vi.fn();
    renderCard(entry, { attention: attention({ humanUnread: 2 }), onOpenMail, onActivate });
    const mail = screen.getByRole('button', { name: '2 unread messages to you' });
    expect(mail.getAttribute('title')).toBe('2 unread messages to you');
    expect(mail.textContent).toBe('2');
    expect(mail.querySelector('svg.lucide-mail')?.classList.contains('size-3')).toBe(true);
    expect(mail.className).toContain('text-accent-700');
    expect(mail.className).toContain('font-semibold');
    fireEvent.click(mail);
    expect(onOpenMail).toHaveBeenCalledTimes(1);
    expect(onActivate).not.toHaveBeenCalled();
  });

  it('#N: значок Hash, число комнат с непрочитанным, neutral-700; у работы с комнатами без непрочитанного — значок без числа; без комнат — ничего', () => {
    const withRooms = makeWork('w-01', { title: 'T', rooms: [makeRoom('r-01', 'one'), makeRoom('r-02', 'two')] });
    renderCard(withRooms, { attention: attention({ roomsUnread: { 'r-01': 4 } }) });
    const rooms = screen.getByRole('button', { name: 'Rooms' });
    expect(rooms.textContent).toBe('1');
    expect(rooms.getAttribute('title')).toBe('1 room with unread messages');
    expect(rooms.querySelector('svg.lucide-hash')?.classList.contains('size-3')).toBe(true);
    expect(rooms.className).toContain('text-work-sidebar-muted-foreground');
    cleanup();
    renderCard(withRooms);
    expect(screen.getByRole('button', { name: 'Rooms' }).textContent).toBe('');
    cleanup();
    renderCard(makeWork('w-01', { title: 'T' }));
    expect(card().querySelector('[data-rooms]')).toBeNull();
  });

  describe('значок самого срочного состояния в строке заголовка (порядок прототипа)', () => {
    const ref = (id: string) => ({ projectPath: '/tmp/proj', workId: 'w-01', sessionId: id });
    const glyph = (): string | null => card().querySelector('[data-work-glyph] [data-testid="agent-state-dot"]')?.getAttribute('data-state') ?? null;
    const cases: Array<[string, Array<[string, 'blocked' | 'working' | 'unseen' | 'idle' | null]>, string | null]> = [
      ['blocked бьёт working', [['s-01', 'working'], ['s-02', 'blocked']], 'blocked'],
      ['working бьёт unseen', [['s-01', 'unseen'], ['s-02', 'working']], 'working'],
      ['unseen бьёт idle', [['s-01', 'idle'], ['s-02', 'unseen']], 'unseen'],
      ['одна живая без activity — idle', [['s-01', null]], 'idle'],
    ];
    for (const [name, states, expected] of cases) {
      it(name, () => {
        const work = makeWork('w-01', { sessions: states.map(([id]) => makeSession(id, id)) });
        const live = activityMap(states.flatMap(([id, state]) => (state === null ? [] : [makeActivity(ref(id), state)])));
        renderCard(work, { activity: live });
        expect(glyph()).toBe(expected);
      });
    }

    it('failed бьёт idle, done — последним; pending — «не запущена»', () => {
      renderCard(makeWork('w-01', { sessions: [makeSession('s-01', 'a'), makeSession('s-02', 'b', { lifecycle: 'sleeping', result: 'failed' })] }));
      expect(glyph()).toBe('failed');
      cleanup();
      renderCard(makeWork('w-01', { sessions: [makeSession('s-01', 'a', { lifecycle: 'sleeping', result: 'done' })] }));
      expect(glyph()).toBe('done');
      cleanup();
      renderCard(makeWork('w-01', { sessions: [makeSession('s-01', 'a', { lifecycle: 'pending' })] }));
      expect(glyph()).toBe('pending');
    });

    it('живая сессия с итогом report(done) и activity working — значок working, не done', () => {
      renderCard(makeWork('w-01', { sessions: [makeSession('s-01', 'a', { result: 'done' })] }), { activity: activityMap([makeActivity(ref('s-01'), 'working')]) });
      expect(glyph()).toBe('working');
    });

    it('сессия с need (лимит) при activity unseen — значок blocked: срочнее working (итоговое ревью, находка 1)', () => {
      const work = makeWork('w-01', { sessions: [makeSession('s-01', 'a'), makeSession('s-02', 'b')] });
      renderCard(work, {
        activity: activityMap([makeActivity(ref('s-01'), 'working'), makeActivity(ref('s-02'), 'unseen', { need: makeNeed('limit') })]),
      });
      expect(glyph()).toBe('blocked');
    });

    it('закрытые сессии значок не задают; без живых — пустое место 12px', () => {
      renderCard(makeWork('w-01', { sessions: [makeSession('s-01', 'a', { lifecycle: 'closed' })] }));
      expect(glyph()).toBeNull();
      expect(card().querySelector('[data-work-glyph]')?.className).toMatch(/\bw-3\b/);
    });

    it('в работе ждёт решение (Room.proposal) — значок вопроса, даже если срочнее нечего; у старой карты без proposal — как обычно', () => {
      const proposal = { id: 'p-1', from: 's-01', text: 'Решение', rev: 0, at: '2026-09-29T10:00:00.000Z' };
      const waiting = makeWork('w-01', { sessions: [makeSession('s-01', 'a')], rooms: [{ ...makeRoom('r-01', 'Возвраты'), proposal }] });
      renderCard(waiting, { activity: activityMap([makeActivity(ref('s-01'), 'working')]) });
      expect(glyph()).toBe('blocked');
      cleanup();
      const old = makeWork('w-01', { sessions: [makeSession('s-01', 'a')], rooms: [{ id: 'r-01', title: 'Старая', creator: 'human', members: [], createdAt: '2026-01-01T00:00:00.000Z' } as never] });
      renderCard(old, { activity: activityMap([makeActivity(ref('s-01'), 'working')]) });
      expect(glyph()).toBe('working');
    });
  });

  it('📌 при pinned', () => {
    renderCard(entry, { pinned: true });
    expect(screen.getByText('📌')).toBeTruthy();
    cleanup();
    renderCard(entry);
    expect(screen.queryByText('📌')).toBeNull();
  });

  it('мета: имя папки · 3 sessions · ветка моноширинным; время события', () => {
    const three = makeWork('w-01', {
      projectPath: '/Users/me/VoiceStudio',
      sessions: [makeSession('s-01', 'a'), makeSession('s-02', 'b'), makeSession('s-03', 'c')],
    });
    renderCard(three, { branch: 'main' });
    const meta = card().querySelector('[data-work-meta]');
    expect(meta?.textContent).toContain('VoiceStudio');
    expect(meta?.textContent).toContain('3 sessions');
    expect(meta?.className).toContain('pl-5');
    expect(meta?.className).toContain('text-[11px]');
    expect(screen.getByText('main').className).toContain('font-mono');
    expect(card().textContent).toContain('3m');
  });

  // Правки ревью куска 2: при длинном имени проекта оба поля делили остаток поровну, и ветка `main` на 800×500
  // превращалась в «m…». Имя папки в карточке — то же, что заголовок группы над ней; ветка важнее: она держит
  // своё место (`shrink-0`) с потолком в половину строки, сжимается многоточием имя папки.
  it('мета: длинное имя проекта сжимается многоточием, ветка держит своё место (shrink-0, потолок 50 %)', () => {
    const long = makeWork('w-01', {
      projectPath: `/Users/me/${'p'.repeat(120)}`,
      sessions: [makeSession('s-01', 'a'), makeSession('s-02', 'b')],
    });
    renderCard(long, { branch: 'main' });
    const meta = card().querySelector('[data-work-meta]') as HTMLElement;
    const folder = meta.firstElementChild as HTMLElement;
    expect(folder.textContent).toBe('p'.repeat(120));
    expect(folder.className).toContain('min-w-0');
    expect(folder.className).toContain('truncate');
    expect(folder.className).not.toContain('shrink-0');
    const branch = screen.getByText('main');
    expect(branch.className).toContain('shrink-0');
    expect(branch.className).toContain('max-w-[50%]');
    expect(branch.className).toContain('truncate');
    expect(branch.className).toContain('font-mono');
  });

  // Правки ревью куска 2: в done-карточке основной цвет сайдбара — вторичный (dimmed.css), а на hover
  // кнопки заливка text 4 % карточки + text 6 % кнопки — вторичный на ней ниже 4.5:1: цвет на hover — явно основной.
  it('заголовок «Closed sessions» на hover — основной текст (--color-text), а не --work-sidebar-foreground: тот в done-карточке вторичный', () => {
    const mixed = makeWork('w-closed', {
      sessions: [makeSession('s-01', 'a'), makeSession('s-02', 'b', { lifecycle: 'closed' })],
    });
    renderCard(mixed);
    const more = closedToggle() as HTMLElement;
    expect(more.className).toContain('hover:text-(--color-text)');
    expect(more.className).not.toContain('hover:text-work-sidebar-foreground');
  });

  it('свёрнуто: заголовок «Closed sessions» с числом строк блока, строк блока в DOM нет; клик раскрывает блок, повторный сворачивает (и не активирует карточку)', () => {
    const onActivate = vi.fn();
    const mixed = makeWork('w-closed', {
      sessions: [
        makeSession('s-01', 'a'),
        makeSession('s-02', 'b', { lifecycle: 'closed' }),
        makeSession('s-03', 'c', { lifecycle: 'closed' }),
      ],
    });
    renderCard(mixed, { onActivate });
    expect(card().querySelectorAll('[data-session-id]')).toHaveLength(1);
    expect(card().querySelector('[data-work-meta]')?.textContent).toContain('1 session');
    const head = closedToggle() as HTMLElement;
    expect(head.textContent).toBe('Closed sessions2');
    expect(head.getAttribute('aria-expanded')).toBe('false');
    expect(head.className).toContain('h-6');
    expect(head.className).toContain('pl-7');
    expect(head.className).toContain('text-[11px]');
    expect(head.className).toContain('rounded-full');
    fireEvent.click(head);
    expect(card().querySelectorAll('[data-session-id]')).toHaveLength(3);
    expect(closedToggle()?.getAttribute('aria-expanded')).toBe('true');
    expect(closedToggle()?.textContent).toBe('Closed sessions2');
    // Строки блока — под заголовком.
    const first = card().querySelector('[data-closed-sessions-list] [data-session-id]') as HTMLElement;
    expect((closedToggle() as HTMLElement).compareDocumentPosition(first) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
    expect(onActivate).not.toHaveBeenCalled();
    fireEvent.click(closedToggle() as HTMLElement);
    expect(card().querySelectorAll('[data-session-id]')).toHaveLength(1);
    expect(closedToggle()?.getAttribute('aria-expanded')).toBe('false');
    expect(onActivate).not.toHaveBeenCalled();
  });

  it('закрытых сессий нет — заголовка «Closed sessions» нет', () => {
    renderCard(makeWork('w-closed', { sessions: [makeSession('s-01', 'a')] }));
    expect(closedToggle()).toBeNull();
  });

  it('10 строк в блоке — второй кнопки «Hide closed» нет, 11 — есть и она сворачивает блок', () => {
    const many = (n: number) =>
      makeWork('w-closed', { sessions: [makeSession('s-00', 'open'), ...Array.from({ length: n }, (_, i) => makeSession(`s-${String(i + 1).padStart(2, '0')}`, 'x', { lifecycle: 'closed' }))] });
    renderCard(many(10));
    fireEvent.click(closedToggle() as HTMLElement);
    expect(card().querySelectorAll('[data-closed-sessions-list] [data-session-id]')).toHaveLength(10);
    expect(card().querySelector('[data-closed-sessions-hide]')).toBeNull();
    cleanup();
    // Раскрытие живёт в памяти окна по ключу работы: блок из 11 строк остаётся раскрытым.
    renderCard(many(11));
    expect(card().querySelectorAll('[data-closed-sessions-list] [data-session-id]')).toHaveLength(11);
    const hide = card().querySelector('[data-closed-sessions-hide]') as HTMLElement;
    expect(hide.textContent).toBe('Hide closed');
    expect(hide.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
    expect((card().querySelector('[data-closed-sessions-list]') as HTMLElement).compareDocumentPosition(hide) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
    fireEvent.click(hide);
    expect(card().querySelector('[data-closed-sessions-list]')).toBeNull();
    expect(card().querySelector('[data-closed-sessions-hide]')).toBeNull();
    expect(closedToggle()?.getAttribute('aria-expanded')).toBe('false');
  });

  it('блок строк: отступ сверху 6, зазор 1', () => {
    renderCard(makeWork('w-01', { sessions: [makeSession('s-01', 'a')] }));
    const group = card().querySelector('[role="group"]');
    expect(group?.className).toContain('mt-1.5');
    expect(group?.className).toContain('gap-px');
    expect(group?.className).toContain('flex-col');
  });

  it('строки сессий по treeOrder с отступом 20px на уровень; клик по строке — onOpenSession', () => {
    const onOpenSession = vi.fn();
    const tree = makeWork('w-01', {
      sessions: [makeSession('s-01', 'root'), makeSession('s-02', 'other'), makeSession('s-03', 'child', { parent: 's-01' })],
    });
    renderCard(tree, { onOpenSession });
    const rows = [...card().querySelectorAll<HTMLElement>('[data-session-id]')];
    expect(rows.map((element) => element.getAttribute('data-session-id'))).toEqual(['s-01', 's-03', 's-02']);
    const indent = (element: HTMLElement): number => Number.parseInt(element.style.marginLeft, 10);
    expect(indent(rows[1] as HTMLElement) - indent(rows[0] as HTMLElement)).toBe(20);
    fireEvent.click(rows[2] as HTMLElement);
    expect(onOpenSession).toHaveBeenCalledWith('s-02');
  });

  it('линии дерева: у родителя ствол начинается под значком, у дочерней строки — изгиб; у сессии без родителя и детей меток нет', () => {
    const tree = makeWork('w-01', {
      sessions: [makeSession('s-01', 'root'), makeSession('s-02', 'other'), makeSession('s-03', 'child', { parent: 's-01' })],
    });
    renderCard(tree);
    const guidesOf = (id: string): string[] =>
      [...card().querySelectorAll<HTMLElement>(`[data-session-id="${id}"] [data-tree-guide]`)].map((guide) => guide.getAttribute('data-tree-guide') ?? '');
    expect(guidesOf('s-01')).toEqual(['start']);
    expect(guidesOf('s-03')).toEqual(['elbow']);
    expect(guidesOf('s-02')).toEqual([]);
  });

  it('линий дерева нет, если строки родителя не видно: родитель закрыт и стоит в блоке «Closed sessions», ребёнок остаётся с отступом; раскрытие блока основное дерево не меняет', () => {
    const tree = makeWork('w-01', {
      sessions: [makeSession('s-01', 'root', { lifecycle: 'closed' }), makeSession('s-02', 'child', { parent: 's-01' })],
    });
    renderCard(tree);
    expect(card().querySelectorAll('[data-tree-guide]')).toHaveLength(0);
    expect((document.querySelector('[data-session-id="s-02"]') as HTMLElement).style.marginLeft).toBe('20px');
    fireEvent.click(closedToggle() as HTMLElement);
    expect(card().querySelectorAll('[data-tree-guide]')).toHaveLength(0);
    expect((document.querySelector('[data-session-id="s-02"]') as HTMLElement).style.marginLeft).toBe('20px');
    expect(card().querySelectorAll('[data-closed-sessions-list] [data-session-id="s-01"]')).toHaveLength(1);
    expect((card().querySelector('[data-closed-sessions-list] [data-session-id="s-01"]') as HTMLElement).style.marginLeft).toBe('0px');
    // Раскрытие живёт в памяти окна по ключу работы — убираем за собой, как соседний тест.
    fireEvent.click(closedToggle() as HTMLElement);
  });

  it('клик по карточке — onActivate; у активной работы строки тащатся, выбранная помечена', () => {
    const onActivate = vi.fn();
    const two = makeWork('w-01', { sessions: [makeSession('s-01', 'a'), makeSession('s-02', 'b')] });
    renderCard(two, { onActivate, active: true, selectedSessionId: 's-02' });
    fireEvent.click(card());
    expect(onActivate).toHaveBeenCalledTimes(1);
    expect(card().getAttribute('data-active')).toBe('true');
    expect(document.querySelector('[data-session-id="s-01"]')?.hasAttribute('data-draggable')).toBe(true);
    expect(document.querySelector('[data-session-id="s-02"]')?.getAttribute('data-selected')).toBe('true');
    expect(document.querySelector('[data-session-id="s-01"]')?.getAttribute('data-selected')).toBe('false');
  });
});

describe('WorkCard — done и длинное название (тест 7)', () => {
  // Ревью M12: приглушение — data-dimmed (цвет текста и прозрачность значков, styles/dimmed.css),
  // а не opacity-60 всей карточки: та опускала текст ниже 4.5:1.
  it('status done — data-dimmed без opacity всей карточки (значки .6 — dimmed.css), активная — без приглушения', () => {
    renderCard(makeWork('w-01', { status: 'done' }));
    expect(card().hasAttribute('data-dimmed')).toBe(true);
    expect(card().getAttribute('data-dimmed')).toBe('');
    expect(card().className).not.toMatch(/opacity-/);
    cleanup();
    renderCard(makeWork('w-01'));
    expect(card().hasAttribute('data-dimmed')).toBe(false);
  });

  it('status archived (показ архивных, тест 6 куска 6.3) — приглушена, как done', () => {
    renderCard(makeWork('w-01', { status: 'archived' }));
    expect(card().hasAttribute('data-dimmed')).toBe(true);
    expect(card().className).not.toMatch(/opacity-/);
  });

  it('у архивной в слоте значка 💤 — работа спит; у активной его нет', () => {
    renderCard(makeWork('w-01', { status: 'archived' }));
    const sleep = card().querySelector('[data-work-glyph] [data-sleeping]');
    expect(sleep?.textContent).toBe('💤');
    expect(sleep?.getAttribute('title')).toBe('Archived');
    cleanup();
    renderCard(makeWork('w-01'));
    expect(card().querySelector('[data-sleeping]')).toBeNull();
  });

  it('название из 60 эмодзи в DOM целиком, у заголовка класс truncate', () => {
    const title = '🎉'.repeat(60);
    renderCard(makeWork('w-01', { title }));
    const heading = screen.getByText(title);
    expect(heading.textContent).toBe(title);
    expect(heading.className).toContain('truncate');
  });
});

describe('WorkCard — строки S (английский интерфейс)', () => {
  it('sessionCount и заголовки блоков', () => {
    expect(S.sidebar.sessionCount(1)).toBe('1 session');
    expect(S.sidebar.sessionCount(3)).toBe('3 sessions');
    expect(S.sidebar.closedSessions).toBe('Closed sessions');
    expect(S.sidebar.archivedRooms).toBe('Archived rooms');
  });

  // Метка безымянной работы `UNTITLED_WORK` core стоит в карте, пока не придёт автозаголовок Claude Code.
  it('безымянная работа — «Untitled workspace»: метка core и её прежняя русская запись', () => {
    renderCard(makeWork('w-01', { title: 'untitled' }));
    expect(document.querySelector('[data-work-title]')?.textContent).toBe('Untitled workspace');
    cleanup();
    renderCard(makeWork('w-02', { title: 'без названия' }));
    expect(document.querySelector('[data-work-title]')?.textContent).toBe('Untitled workspace');
    expect(card().textContent).not.toContain('без названия');
  });
});

// ---------------------------------------------------------------------------
// Кусок 3.4: переименование на месте, меню комнат, кеш строк.
// ---------------------------------------------------------------------------

describe('WorkCard — переименование на месте (тесты 3, 5)', () => {
  const entry = makeWork('w-01', { projectPath: '/tmp/proj', title: 'Redesign' });

  it('двойной клик по заголовку — поле с названием; без works.rename у хоста — поля нет (тест 5)', () => {
    renderCard(entry);
    fireEvent.doubleClick(screen.getByText('Redesign'));
    expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe('Redesign');
    cleanup();

    act(() => bridge.setHostMethods(REQUIRED_METHODS.filter((method) => method !== 'works.rename')));
    renderCard(entry);
    fireEvent.doubleClick(screen.getByText('Redesign'));
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('bad_request хоста — прежнее название на месте и тост (тест 3)', async () => {
    bridge.setHandler('works.rename', () => {
      throw encodeIpcError({ code: 'bad_request', message: 'плохое название' });
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    renderCard(entry);
    fireEvent.doubleClick(screen.getByText('Redesign'));
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: 'Broken' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(toast).toHaveBeenCalledWith("Couldn't rename workspace: invalid request."));
    await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull());
    expect(screen.getByText('Redesign')).toBeTruthy();
    warn.mockRestore();
  });

  it('пункт Rename меню карточки открывает то же поле', () => {
    renderCard(entry);
    fireEvent.contextMenu(card());
    fireEvent.click(screen.getByText('Rename'));
    expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe('Redesign');
  });
});

describe('WorkCard — меню комнат по # (тест 4)', () => {
  it('#N и значок # без числа открывают меню всех комнат; выбор — onOpenRoom, карточка не активируется', () => {
    const withRooms = makeWork('w-01', {
      title: 'T',
      rooms: [makeRoom('r-01', 'Design'), makeRoom('r-02', 'Backend')],
      messages: [makeLetter('m-1', { roomId: 'r-01', to: [] })],
    });
    const onOpenRoom = vi.fn();
    const onActivate = vi.fn();
    renderCard(withRooms, { attention: attention({ roomsUnread: { 'r-01': 1 } }), onOpenRoom, onActivate });
    fireEvent.keyDown(screen.getByRole('button', { name: 'Rooms' }), { key: 'Enter' });
    expect(within(screen.getByRole('menu')).getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['Design1', 'Backend']);
    // Названия комнат видны и строками самой карточки (кусок 5): пункт ищем внутри меню.
    fireEvent.click(within(screen.getByRole('menu')).getByText('Backend'));
    expect(onOpenRoom).toHaveBeenCalledWith('r-02');
    cleanup();

    const quiet = makeWork('w-01', { title: 'T', rooms: [makeRoom('r-01', 'Design')] });
    renderCard(quiet, { onOpenRoom, onActivate });
    const trigger = screen.getByRole('button', { name: 'Rooms' });
    expect(trigger.textContent).toBe('');
    fireEvent.click(trigger);
    fireEvent.keyDown(trigger, { key: 'Enter' });
    fireEvent.click(within(screen.getByRole('menu')).getByText('Design'));
    expect(onOpenRoom).toHaveBeenLastCalledWith('r-01');
    expect(onActivate).not.toHaveBeenCalled();
  });
});

describe('WorkCard — кеш колбэков строк (решение контролёра 3)', () => {
  it('сессия ушла из карты — её колбэка в кеше нет: вернувшаяся строка получает новый', () => {
    const both = makeWork('w-01', { sessions: [makeSession('s-01', 'a'), makeSession('s-02', 'b')] });
    const one = makeWork('w-01', { sessions: [makeSession('s-01', 'a')] });
    rowProps.all = [];
    const { rerender } = renderCard(both);
    const lastOpen = (id: string): (() => void) | undefined => rowProps.all.filter((props) => props.session.id === id).at(-1)?.onOpen;
    const before = { s1: lastOpen('s-01'), s2: lastOpen('s-02') };

    const props = (entry: WindowWorkEntry): WorkCardProps => ({
      entry,
      attention: attention(),
      activity: {},
      active: false,
      pinned: false,
      branch: null,
      now: NOW,
      selectedSessionId: null,
      onActivate: () => {},
      onOpenSession: () => {},
      onOpenMail: () => {},
      onOpenRoom: () => {},
      bridge,
    });
    rerender(<WorkCard {...props(one)} />);
    rerender(<WorkCard {...props(both)} />);

    expect(lastOpen('s-02')).not.toBe(before.s2);
    expect(lastOpen('s-01')).toBe(before.s1);
  });
});

// ---------------------------------------------------------------------------
// Кусок 5 плана «Organic»: комнаты в карточке и строка «New session or room» (спека окна 2026-09-29, 1.2, 2.6).
// ---------------------------------------------------------------------------

describe('WorkCard — комнаты на месте участников (1.2)', () => {
  const room = (id: string, members: string[], patch: Partial<Room> = {}): Room => ({ ...makeRoom(id, `Room ${id}`), members, lead: members[0] ?? null, ...patch });
  const four = (rooms: Room[], patch: Partial<Parameters<typeof makeWork>[1]> = {}) =>
    makeWork('w-01', { sessions: [makeSession('s-01', 'a'), makeSession('s-02', 'b'), makeSession('s-03', 'c'), makeSession('s-04', 'd')], rooms, ...patch });
  const rowsOfCard = (): string[] =>
    [...card().querySelectorAll<HTMLElement>('[data-session-id], [data-room-row]')].map((element) => element.getAttribute('data-room-row') ?? (element.getAttribute('data-session-id') as string));

  beforeEach(() => {
    useUiStore.setState({ roomExpanded: {} });
    showClosedSessions(workKey('/tmp/proj', 'w-01'), false);
  });

  it('участник комнаты отдельной строкой не выводится: на месте первого участника — строка комнаты, остальные — вокруг', () => {
    renderCard(four([room('r-01', ['s-02', 's-03'])]));
    // Свёрнутая комната: участников в DOM нет, есть строка комнаты между s-01 и s-04.
    expect(rowsOfCard()).toEqual(['s-01', 's-04', 'r-01']);
    expect(screen.getByText('Room r-01')).toBeTruthy();
  });

  it('развёрнутая комната показывает участников внутри себя, а не рядом; число сессий в мете считает и их', () => {
    useUiStore.getState().setRoomExpanded(roomKey(workKey('/tmp/proj', 'w-01'), 'r-01'), true);
    renderCard(four([room('r-01', ['s-02', 's-03'])]));
    expect(rowsOfCard()).toEqual(['s-01', 's-04', 'r-01', 's-02', 's-03']);
    const inside = [...card().querySelectorAll('[data-room-row] [data-session-id]')].map((element) => element.getAttribute('data-session-id'));
    expect(inside).toEqual(['s-02', 's-03']);
    expect(card().querySelector('[data-work-meta]')?.textContent).toContain('4 sessions');
  });

  it('комната без живых участников — в конце карточки; закрытый участник стоит в блоке «Closed sessions», а не в строках комнаты, раскрыт блок или нет', () => {
    const entry = makeWork('w-01', {
      sessions: [makeSession('s-01', 'a'), makeSession('s-02', 'b', { lifecycle: 'closed' })],
      rooms: [room('r-01', ['s-02'])],
    });
    renderCard(entry);
    expect(rowsOfCard()).toEqual(['s-01', 'r-01']);
    expect(card().querySelector('[data-work-meta]')?.textContent).toContain('1 session');
    // Клик по заголовку блока: закрытый участник появляется в блоке, а не в развёрнутой комнате и не в основном дереве.
    useUiStore.getState().setRoomExpanded(roomKey(workKey('/tmp/proj', 'w-01'), 'r-01'), true);
    expect(closedToggle()?.textContent).toBe('Closed sessions1');
    fireEvent.click(closedToggle() as HTMLElement);
    expect(rowsOfCard()).toEqual(['s-01', 'r-01', 's-02']);
    expect(card().querySelector('[data-room-row] [data-session-id="s-02"]')).toBeNull();
    expect(card().querySelector('[data-closed-sessions-list] [data-session-id="s-02"]')).not.toBeNull();
  });

  it('старая карта: сессия в нескольких комнатах стоит в самой ранней по createdAt, в другой её строки нет (решение 4)', () => {
    const early = room('r-01', ['s-01', 's-02'], { createdAt: '2026-09-27T08:00:00.000Z' });
    const late = room('r-02', ['s-02', 's-03'], { createdAt: '2026-09-27T09:00:00.000Z' });
    useUiStore.getState().setRoomExpanded(roomKey(workKey('/tmp/proj', 'w-01'), 'r-01'), true);
    useUiStore.getState().setRoomExpanded(roomKey(workKey('/tmp/proj', 'w-01'), 'r-02'), true);
    renderCard(four([late, early]));
    expect(rowsOfCard()).toEqual(['s-04', 'r-02', 's-03', 'r-01', 's-01', 's-02']);
    // s-02 ровно один раз — в ранней комнате.
    expect(card().querySelectorAll('[data-session-id="s-02"]')).toHaveLength(1);
    expect(card().querySelector('[data-room-row="r-01"] [data-session-id="s-02"]')).not.toBeNull();
  });

  it('решение — из карты; непрочитанное на строке комнаты слов не рисует', () => {
    const proposal = { id: 'p-1', from: 's-02', text: 'Решение', rev: 0, at: '2026-09-29T10:00:00.000Z' };
    renderCard(four([room('r-01', ['s-02', 's-03'], { proposal })]), { attention: attention({ roomsUnread: { 'r-01': 4 } }) });
    expect(card().querySelector('[data-room-row]')?.textContent).toContain('decision');
    cleanup();
    renderCard(four([room('r-01', ['s-02', 's-03'])]), { attention: attention({ roomsUnread: { 'r-01': 4 } }) });
    expect(card().querySelector('[data-room-row]')?.textContent).not.toContain('new');
  });

  it('клик по строке комнаты — onOpenRoom с её id, а не onActivate; клик по участнику развёрнутой комнаты — onOpenSession', () => {
    const onOpenRoom = vi.fn();
    const onOpenSession = vi.fn();
    const onActivate = vi.fn();
    useUiStore.getState().setRoomExpanded(roomKey(workKey('/tmp/proj', 'w-01'), 'r-01'), true);
    renderCard(four([room('r-01', ['s-02', 's-03'])]), { onOpenRoom, onOpenSession, onActivate });
    fireEvent.click(card().querySelector('[data-room-row]') as HTMLElement);
    expect(onOpenRoom).toHaveBeenCalledWith('r-01');
    fireEvent.click(card().querySelector('[data-room-row] [data-session-id="s-03"]') as HTMLElement);
    expect(onOpenSession).toHaveBeenCalledWith('s-03');
    expect(onActivate).not.toHaveBeenCalled();
  });

  it('карточка без комнат — как прежде: строки сессий по treeOrder, ни одной строки комнаты', () => {
    renderCard(makeWork('w-01', { sessions: [makeSession('s-01', 'a'), makeSession('s-02', 'b')] }));
    expect(rowsOfCard()).toEqual(['s-01', 's-02']);
    expect(card().querySelector('[data-room-row]')).toBeNull();
  });

  it('строки комнаты и сессий — в одном блоке строк карточки (role=group, зазор 1)', () => {
    renderCard(four([room('r-01', ['s-02', 's-03'])]));
    const group = card().querySelector('[role="group"]') as HTMLElement;
    expect(group.querySelector('[data-room-row]')).not.toBeNull();
    expect(group.querySelector('[data-session-id="s-01"]')).not.toBeNull();
  });

  it('срез активности идёт и участникам комнаты: строка участника берёт состояние из activity работы', () => {
    useUiStore.getState().setRoomExpanded(roomKey(workKey('/tmp/proj', 'w-01'), 'r-01'), true);
    const entry = four([room('r-01', ['s-02', 's-03'])]);
    renderCard(entry, { activity: activityMap([makeActivity({ projectPath: '/tmp/proj', workId: 'w-01', sessionId: 's-03' }, 'blocked')]) });
    expect(card().querySelector('[data-room-row] [data-session-id="s-03"] [data-state="blocked"]')).not.toBeNull();
  });
});

describe('WorkCard — строка «New session or room» (1.2, «Под строками»)', () => {
  const entry = makeWork('w-01', { projectPath: '/tmp/proj', sessions: [makeSession('s-01', 'a'), makeSession('s-02', 'b')] });
  const newRow = (): HTMLElement | null => screen.queryByText(S.sidebar.newSessionOrRoom)?.closest('button') ?? null;

  beforeEach(() => {
    useUiStore.setState({ dialogs: { ...useUiStore.getState().dialogs, newSession: { open: false, work: null, room: false } } });
    showClosedSessions(workKey('/tmp/proj', 'w-01'), false);
  });

  it('у активной карточки со статусом active — есть; 24px, 11px, отступ слева 26, Plus 11', () => {
    renderCard(entry, { active: true });
    const button = newRow() as HTMLElement;
    expect(button).not.toBeNull();
    for (const cls of ['h-6', 'pl-[26px]', 'text-[11px]', 'rounded-full', 'gap-1.5']) expect(button.className, cls).toContain(cls);
    expect(button.querySelector('svg.lucide-plus')?.classList.contains('size-[11px]')).toBe(true);
    expect(button.className).toContain('text-work-sidebar-muted-foreground');
    expect(button.className).toContain('hover:bg-foreground/6');
    expect(button.className).toContain('hover:text-(--color-text)');
  });

  it('у неактивной карточки, у done и у архивной — нет', () => {
    renderCard(entry, { active: false });
    expect(newRow()).toBeNull();
    cleanup();
    renderCard(makeWork('w-01', { status: 'done' }), { active: true });
    expect(newRow()).toBeNull();
    cleanup();
    renderCard(makeWork('w-01', { status: 'archived' }), { active: true });
    expect(newRow()).toBeNull();
  });

  it('стоит под строками и под блоком «Closed sessions»', () => {
    const withClosed = makeWork('w-01', { sessions: [makeSession('s-01', 'a'), makeSession('s-02', 'b', { lifecycle: 'closed' })] });
    renderCard(withClosed, { active: true });
    const more = closedToggle() as HTMLElement;
    const button = newRow() as HTMLElement;
    expect(more.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
    expect(card().querySelector('[data-session-id="s-01"]')?.compareDocumentPosition(more)).toBeTruthy();
  });

  it('клик открывает диалог 1.5 этой работы одним агентом; карточку не переключает', () => {
    const onActivate = vi.fn();
    renderCard(entry, { active: true, selectedSessionId: 's-02', onActivate });
    fireEvent.click(newRow() as HTMLElement);
    expect(useUiStore.getState().dialogs.newSession).toEqual({
      open: true,
      work: { projectPath: '/tmp/proj', workId: 'w-01' },
      room: false,
    });
    expect(onActivate).not.toHaveBeenCalled();
  });

  it('работа без сессий — строка всё равно есть: с неё и начинается', () => {
    renderCard(makeWork('w-01', { title: 'Empty' }), { active: true });
    expect(newRow()).not.toBeNull();
  });
});

// Parley 0.3.0: счётчик «для тебя» — письма человеку и упоминания `@human` в комнатах. Письма ведут в Mail, одни
// упоминания — в комнату самого позднего из них (Mail показывает только письма).
describe('WorkCard — счётчик «для тебя»: письма и упоминания (Parley 0.3.0)', () => {
  const mentionIn = (id: string, roomId: string, patch: Partial<Message> = {}): Message =>
    makeLetter(id, { roomId, to: [], text: 'Need your call, @human', ...patch });
  const forYou = (): HTMLElement =>
    screen.getByRole('button', { name: '2 unread messages to you' });

  it('при одних упоминаниях — значок «@» вместо конверта; число и тултип те же; клик открывает комнату самого позднего', () => {
    const work = makeWork('w-01', {
      title: 'T',
      rooms: [makeRoom('r-01', 'Design'), makeRoom('r-02', 'Backend')],
      messages: [mentionIn('m-1', 'r-01'), mentionIn('m-2', 'r-02')],
    });
    const onOpenMail = vi.fn();
    const onOpenRoom = vi.fn();
    const onActivate = vi.fn();
    renderCard(work, {
      attention: attention({
        humanUnread: 2,
        roomsUnread: { 'r-01': 1, 'r-02': 1 },
        roomMentions: { 'r-01': 1, 'r-02': 1 },
      }),
      onOpenMail,
      onOpenRoom,
      onActivate,
    });
    const button = forYou();
    expect(button.getAttribute('title')).toBe('2 unread messages to you');
    expect(button.textContent).toBe('2');
    expect(button.querySelector('svg.lucide-at-sign')?.classList.contains('size-3')).toBe(true);
    expect(button.querySelector('svg.lucide-mail')).toBeNull();
    expect(button.className).toContain('text-accent-700');
    fireEvent.click(button);
    expect(onOpenRoom).toHaveBeenCalledTimes(1);
    expect(onOpenRoom).toHaveBeenCalledWith('r-02');
    expect(onOpenMail).not.toHaveBeenCalled();
    expect(onActivate).not.toHaveBeenCalled();
  });

  it('есть непрочитанные письма — конверт и Mail, даже если есть и упоминания', () => {
    const work = makeWork('w-01', {
      title: 'T',
      rooms: [makeRoom('r-01', 'Design')],
      messages: [mentionIn('m-1', 'r-01'), makeLetter('m-2')],
    });
    const onOpenMail = vi.fn();
    const onOpenRoom = vi.fn();
    renderCard(work, {
      attention: attention({
        humanUnread: 2,
        roomsUnread: { 'r-01': 1 },
        roomMentions: { 'r-01': 1 },
      }),
      onOpenMail,
      onOpenRoom,
    });
    const button = forYou();
    expect(button.querySelector('svg.lucide-mail')).not.toBeNull();
    expect(button.querySelector('svg.lucide-at-sign')).toBeNull();
    fireEvent.click(button);
    expect(onOpenMail).toHaveBeenCalledTimes(1);
    expect(onOpenRoom).not.toHaveBeenCalled();
  });

  it('упоминание прочитано — в комнату ведёт самое позднее из непрочитанных', () => {
    const read = { human: '2026-09-27T09:30:00.000Z' };
    const work = makeWork('w-01', {
      title: 'T',
      rooms: [makeRoom('r-01', 'Design'), makeRoom('r-02', 'Backend')],
      messages: [
        mentionIn('m-1', 'r-01'),
        mentionIn('m-2', 'r-02', { readBy: read }),
        mentionIn('m-3', 'r-01'),
      ],
    });
    const onOpenRoom = vi.fn();
    renderCard(work, {
      attention: attention({ humanUnread: 2, roomMentions: { 'r-01': 2 } }),
      onOpenRoom,
    });
    fireEvent.click(forYou());
    expect(onOpenRoom).toHaveBeenCalledWith('r-01');
  });

  it('непрочитанного для тебя нет — кнопки нет; расчёт опередил карту (в карте ни писем, ни упоминаний) — конверт и Mail', () => {
    renderCard(makeWork('w-01', { title: 'T' }));
    expect(screen.queryByRole('button', { name: /unread message/ })).toBeNull();
    cleanup();
    const onOpenMail = vi.fn();
    const onOpenRoom = vi.fn();
    renderCard(makeWork('w-01', { title: 'T' }), {
      attention: attention({ humanUnread: 1 }),
      onOpenMail,
      onOpenRoom,
    });
    const button = screen.getByRole('button', { name: '1 unread message to you' });
    expect(button.querySelector('svg.lucide-mail')).not.toBeNull();
    fireEvent.click(button);
    expect(onOpenMail).toHaveBeenCalledTimes(1);
    expect(onOpenRoom).not.toHaveBeenCalled();
  });

  describe('строки комнат получают mentioned из roomMentions', () => {
    const roomOf = (id: string, members: string[], patch: Partial<Room> = {}): Room => ({
      ...makeRoom(id, `Room ${id}`),
      members,
      lead: members[0] ?? null,
      ...patch,
    });
    const crew = (rooms: Room[]) =>
      makeWork('w-01', {
        sessions: ['s-01', 's-02', 's-03', 's-04', 's-05', 's-06'].map((id) => makeSession(id, id)),
        rooms,
      });
    const rowText = (roomId: string): string =>
      card().querySelector(`[data-room-row="${roomId}"] > div`)?.textContent ?? '';

    beforeEach(() => {
      useUiStore.setState({ roomExpanded: {} });
    });

    it('с упоминанием — «@you»; без — слова нет; решение важнее — «decision»', () => {
      const proposal = {
        id: 'p-1',
        from: 's-05',
        text: 'Решение',
        rev: 0,
        at: '2026-09-29T10:00:00.000Z',
      };
      renderCard(
        crew([
          roomOf('r-01', ['s-01', 's-02']),
          roomOf('r-02', ['s-03', 's-04']),
          roomOf('r-03', ['s-05', 's-06'], { proposal }),
        ]),
        {
          attention: attention({
            humanUnread: 2,
            roomsUnread: { 'r-01': 3, 'r-02': 2, 'r-03': 1 },
            roomMentions: { 'r-01': 1, 'r-03': 1 },
          }),
        },
      );
      expect(rowText('r-01')).toContain(S.sidebar.roomMentioned);
      expect(rowText('r-02')).not.toContain('new');
      expect(rowText('r-02')).not.toContain('@you');
      expect(rowText('r-03')).toContain(S.sidebar.roomDecision);
      expect(rowText('r-03')).not.toContain('@you');
    });
  });
});

it('passes active room-plan progress through the real room row',()=>{
 const entry=makeWork('w-01',{projectPath:'/tmp/proj',rooms:[makeRoom('r-01','Delivery')],sessions:[]});
 entry.map.plans=[{id:'pl-01',roomId:'r-01',rev:1,mode:'checklist',status:'active',goal:'Ship',items:[{id:1,title:'One',owner:'s-01',scope:'x',after:[],criteria:[],verifier:null,status:'ready',evidence:null,note:null,log:[]}],backlog:[],acceptedAt:'x',completedAt:null,cancelledAt:null,completionSummary:null}];
 renderCard(entry);expect(screen.getByText('0/1 done')).toBeTruthy();
});

it('passes the awaiting-verification count through the real room row without raising verified',()=>{
 const entry=makeWork('w-01',{projectPath:'/tmp/proj',rooms:[makeRoom('r-01','Delivery')],sessions:[]});
 const item=(id:number,status:import('@parley/core').PlanItemStatus):import('@parley/core').PlanItem=>({id,title:`Item ${id}`,owner:'s-01',scope:'x',after:[],criteria:[],verifier:'s-02',status,evidence:null,note:null,log:[]});
 entry.map.plans=[{id:'pl-01',roomId:'r-01',rev:1,mode:'verified',status:'active',goal:'Ship',items:[item(1,'verified'),item(2,'verified'),item(3,'verified'),item(4,'verified'),item(5,'done'),item(6,'done'),item(7,'ready')],backlog:[],acceptedAt:'x',completedAt:null,cancelledAt:null,completionSummary:null}];
 renderCard(entry);expect(screen.getByText('4/7 verified')).toBeTruthy();expect(screen.getByText('2 awaiting verification')).toBeTruthy();
});

// Архив комнат (спека 2026-10-08, 5.1): архивные комнаты уходят из основных строк под ссылку внизу карточки.
describe('WorkCard — архивные комнаты под заголовком (5.1)', () => {
  const KEY = workKey('/tmp/proj', 'w-01');
  const ARCHIVED_AT = '2026-10-08T12:00:00.000Z';
  const room = (id: string, members: string[], patch: Partial<Room> = {}): Room => ({ ...makeRoom(id, `Room ${id}`), members, lead: members[0] ?? null, ...patch });
  const archivedRoom = (id: string, members: string[], patch: Partial<Room> = {}): Room => room(id, members, { archivedAt: ARCHIVED_AT, ...patch });
  const sessions = () => [makeSession('s-01', 'a'), makeSession('s-02', 'b', { lifecycle: 'sleeping' }), makeSession('s-03', 'c')];
  const rowsOfCard = (): string[] =>
    [...card().querySelectorAll<HTMLElement>('[data-session-id], [data-room-row]')].map((element) => element.getAttribute('data-room-row') ?? (element.getAttribute('data-session-id') as string));
  const link = (): HTMLElement | null => card().querySelector<HTMLElement>('[data-archived-rooms]');
  const expand = (): void => void fireEvent.click(link() as HTMLElement);

  beforeEach(() => {
    useUiStore.setState({ roomExpanded: {}, dialogs: { ...useUiStore.getState().dialogs, newSession: { open: false, work: null, room: false } } });
    showClosedSessions(KEY, false);
    showArchivedRooms(KEY, false);
  });

  it('архивной комнаты в основных строках нет, под заголовком «Archived rooms» (число 1) её строка не выводится, пока блок не раскрыли', () => {
    renderCard(makeWork('w-01', { sessions: sessions(), rooms: [archivedRoom('r-01', ['s-02'])] }));
    expect(rowsOfCard()).toEqual(['s-01', 's-03']);
    expect(link()?.textContent).toBe('Archived rooms1');
    expect(link()?.getAttribute('aria-expanded')).toBe('false');
    expect(card().querySelector('[data-room-row]')).toBeNull();
  });

  it('число — число архивных комнат: 2; нет архивных — заголовка нет', () => {
    renderCard(makeWork('w-01', { sessions: sessions(), rooms: [archivedRoom('r-01', ['s-02']), archivedRoom('r-02', [])] }));
    expect(link()?.textContent).toBe('Archived rooms2');
    cleanup();
    renderCard(makeWork('w-01', { sessions: sessions(), rooms: [room('r-01', ['s-02'])] }));
    expect(link()).toBeNull();
  });

  it('клик по заголовку раскрывает приглушённые строки (data-dimmed), aria-expanded меняется, подпись та же; повторный — сворачивает; карточку не переключает', () => {
    const onActivate = vi.fn();
    renderCard(makeWork('w-01', { sessions: sessions(), rooms: [archivedRoom('r-01', ['s-02'])] }), { onActivate });
    fireEvent.click(link() as HTMLElement);
    const row = card().querySelector('[data-room-row="r-01"]') as HTMLElement;
    expect(row).not.toBeNull();
    expect(row.hasAttribute('data-dimmed')).toBe(true);
    expect(link()?.textContent).toBe('Archived rooms1');
    expect(link()?.getAttribute('aria-expanded')).toBe('true');
    // Строка стоит под заголовком.
    expect((link() as HTMLElement).compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);

    fireEvent.click(link() as HTMLElement);
    expect(card().querySelector('[data-room-row]')).toBeNull();
    expect(link()?.getAttribute('aria-expanded')).toBe('false');
    expect(onActivate).not.toHaveBeenCalled();
  });

  it('раскрытая строка открывает комнату: клик по ней — onOpenRoom', () => {
    const onOpenRoom = vi.fn();
    renderCard(makeWork('w-01', { sessions: sessions(), rooms: [archivedRoom('r-01', ['s-02'])] }), { onOpenRoom });
    fireEvent.click(link() as HTMLElement);
    fireEvent.click(card().querySelector('[data-room-row="r-01"]') as HTMLElement);
    expect(onOpenRoom).toHaveBeenCalledWith('r-01');
  });

  it('сессия архивной комнаты: active — обычной строкой, sleeping — только внутри раскрытой архивной строки', () => {
    const list = [makeSession('s-01', 'a'), makeSession('s-02', 'b'), makeSession('s-03', 'c', { lifecycle: 'sleeping' })];
    useUiStore.getState().setRoomExpanded(roomKey(KEY, 'r-01'), true);
    renderCard(makeWork('w-01', { sessions: list, rooms: [archivedRoom('r-01', ['s-02', 's-03'])] }));
    expect(rowsOfCard()).toEqual(['s-01', 's-02']);
    fireEvent.click(link() as HTMLElement);
    expect(rowsOfCard()).toEqual(['s-01', 's-02', 'r-01', 's-03']);
    expect(card().querySelector('[data-room-row="r-01"] [data-session-id="s-03"]')).not.toBeNull();
    // Работающая s-02 в строке архивной комнаты второй раз не выводится.
    expect(card().querySelector('[data-room-row="r-01"] [data-session-id="s-02"]')).toBeNull();
  });

  it('стоит после блока «Closed sessions» (оба раскрыты — строки закрытых выше заголовка архивных) и перед «New session or room»', () => {
    const list = [makeSession('s-01', 'a'), makeSession('s-02', 'b', { lifecycle: 'closed' })];
    renderCard(makeWork('w-01', { sessions: list, rooms: [archivedRoom('r-01', ['s-02'])] }), { active: true });
    const more = closedToggle() as HTMLElement;
    const add = screen.getByText(S.sidebar.newSessionOrRoom);
    fireEvent.click(more);
    const closedRow = card().querySelector('[data-closed-sessions-list] [data-session-id]') as HTMLElement;
    expect(more.compareDocumentPosition(closedRow) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
    expect(closedRow.compareDocumentPosition(link() as HTMLElement) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
    expect((link() as HTMLElement).compareDocumentPosition(add) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
  });

  it('вид заголовка как у «Closed sessions»: 24px, 11px, отступ 28, вторичный цвет, основной на hover', () => {
    renderCard(makeWork('w-01', { sessions: sessions(), rooms: [archivedRoom('r-01', ['s-02'])] }));
    for (const cls of ['h-6', 'pl-7', 'text-[11px]', 'rounded-full', 'text-work-sidebar-muted-foreground', 'hover:bg-foreground/6', 'hover:text-(--color-text)']) {
      expect(link()?.className, cls).toContain(cls);
    }
  });

  it('showArchivedRooms (→ и ← клавиатуры) раскрывает и сворачивает; вместе с блоком закрытых дополнений не требует', () => {
    renderCard(makeWork('w-01', { sessions: sessions(), rooms: [archivedRoom('r-01', ['s-02'])] }));
    act(() => showArchivedRooms(KEY, true));
    expect(card().querySelector('[data-room-row="r-01"]')).not.toBeNull();
    act(() => showArchivedRooms(KEY, false));
    expect(card().querySelector('[data-room-row]')).toBeNull();
  });

  it('10 архивных комнат — второй кнопки нет, 11 — есть «Hide archived rooms», она сворачивает блок', () => {
    const rooms = (n: number): Room[] => Array.from({ length: n }, (_, i) => archivedRoom(`r-${String(i + 1).padStart(2, '0')}`, []));
    renderCard(makeWork('w-01', { sessions: sessions(), rooms: rooms(10) }));
    expand();
    expect(card().querySelectorAll('[data-archived-rooms-list] [data-room-row]')).toHaveLength(10);
    expect(card().querySelector('[data-archived-rooms-hide]')).toBeNull();
    cleanup();
    renderCard(makeWork('w-01', { sessions: sessions(), rooms: rooms(11) }));
    expect(card().querySelectorAll('[data-archived-rooms-list] [data-room-row]')).toHaveLength(11);
    const hide = card().querySelector('[data-archived-rooms-hide]') as HTMLElement;
    expect(hide.textContent).toBe('Hide archived rooms');
    fireEvent.click(hide);
    expect(card().querySelector('[data-archived-rooms-list]')).toBeNull();
    expect(card().querySelector('[data-archived-rooms-hide]')).toBeNull();
    expect(link()?.getAttribute('aria-expanded')).toBe('false');
  });

  it('все комнаты в архиве — кнопки «#» нет (меню комнат пустое); есть открытая — кнопка на месте', () => {
    renderCard(makeWork('w-01', { sessions: sessions(), rooms: [archivedRoom('r-01', ['s-02'])] }));
    expect(card().querySelector('[data-rooms]')).toBeNull();
    cleanup();
    renderCard(makeWork('w-01', { sessions: sessions(), rooms: [archivedRoom('r-01', ['s-02']), room('r-02', ['s-03'])] }));
    expect(card().querySelector('[data-rooms]')).not.toBeNull();
  });

  it('решение в архивной комнате (слот остался) значка вопроса карточке не даёт', () => {
    const proposal = { id: 'p-1', from: 's-02', text: 'Решение', rev: 0, at: '2026-10-08T10:00:00.000Z' };
    renderCard(makeWork('w-01', { sessions: sessions(), rooms: [archivedRoom('r-01', ['s-02'], { proposal })] }));
    expect(card().querySelector('[data-work-glyph] [data-state="blocked"]')).toBeNull();
  });

  it('длинное название архивной комнаты не выталкивает строку: название обрезается, полный текст есть в DOM', () => {
    const long = 'Ж'.repeat(200);
    renderCard(makeWork('w-01', { sessions: sessions(), rooms: [{ ...archivedRoom('r-01', ['s-02']), title: long }] }));
    fireEvent.click(link() as HTMLElement);
    const title = within(card().querySelector('[data-room-row="r-01"]') as HTMLElement).getByText(long);
    expect(title.className).toContain('truncate');
    expect(title.className).toContain('min-w-0');
  });
});
