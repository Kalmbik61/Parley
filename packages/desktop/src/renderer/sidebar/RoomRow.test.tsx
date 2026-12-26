/**
 * Кусок 5 плана «Organic»: строка комнаты в карточке сайдбара (спека окна 2026-09-29, 1.2, 2.6, решения 4, 6, 7).
 * Свёрнутая — значки провайдеров со счётчиком всех агентов провайдера; развёрнутая — строки участников 26px, `★` у
 * ведущего. Фон по состоянию: решение ждёт — `accent-200`, выбрана — `text 9 %`, развёрнута — `text 4 %` (hover 6 %).
 * Развёрнутость: правило 2.6 (вкладка комнаты или участника показана в активной работе) и ручной шеврон поверх него.
 */

import { autonomousRoomPlan } from '../test-utils/autonomous-plan.js';
import { useWorksStore } from '../store/works.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { Message, Proposal, Room, WindowWorkEntry, WorkSession } from '@parley/core';
import { refKey, type LiveMetrics } from '@parley/protocol';
import type { LayoutNode, TabSpec, WorkLayout } from '../../shared/layout-types.js';
import { PAGE_LEASE_MS } from '../../shared/browser-panels.js';
import { S } from '../../shared/strings.js';
import { useServicePages, type OwnerBrowser } from '../browser/panel/service-feed.js';
import { useLayoutStore } from '../layout/store.js';
import { roomKey } from '../lib/room-view.js';
import { workKey } from '../lib/tree-order.js';
import { useHostStore } from '../store/host.js';
import { useProvidersStore } from '../store/providers.js';
import { useUiStore } from '../store/ui.js';
import { createFakeBridge } from '../test-utils/fake-bridge.js';
import { activityMap, makeActivity, makeNeed, makeRoom, makeSession, makeWork } from '../test-utils/work-fixtures.js';
import { emptySelection, selectionId, useMultiSelectionStore } from './selection.js';
import { RoomRow, type RoomRowProps } from './RoomRow.js';
import { archivedRows, cardRows, type CardRoomRow } from './sort.js';

const PROJECT = '/tmp/proj';
const WORK = 'w-01';
const KEY = workKey(PROJECT, WORK);
const NOW = new Date('2026-09-29T10:00:00.000Z');
const BRIDGE = createFakeBridge();

const proposal: Proposal = { id: 'p-01', from: 's-01', text: 'Решение', rev: 0, at: '2026-09-29T09:58:00.000Z' };
const room = (patch: Partial<Room> = {}): Room => ({ ...makeRoom('r-01', 'Возвраты'), members: ['s-01', 's-02', 's-03', 's-04'], lead: 's-01', ...patch });
const sessions = (...ids: string[]): WorkSession[] => ids.map((id) => makeSession(id, `${id} label`));
const message = (id: string, at: string, patch: Partial<Message> = {}): Message => ({
  id,
  roomId: 'r-01',
  from: 's-02',
  to: [],
  at,
  text: 'text',
  kind: 'note',
  readBy: {},
  ...patch,
});

/**
 * Строка комнаты из настоящих `cardRows` и `archivedRows`: тесты берут ту же форму данных, что даёт карточка. Без
 * `roomId` — первая из основных строк (архивные идут после них).
 */
function roomRowOf(entry: WindowWorkEntry, roomId?: string): CardRoomRow {
  const found = [...cardRows(entry.map), ...archivedRows(entry.map)].find((row): row is CardRoomRow => row.kind === 'room' && (roomId === undefined || row.room.id === roomId));
  if (found === undefined) throw new Error('строки комнаты нет');
  return found;
}

interface Options extends Partial<Omit<RoomRowProps, 'row'>> {
  /** Какая из комнат карты — строка (по умолчанию первая). */
  roomId?: string;
  /** Обработчик клика предка — карточки: строка комнаты не должна отдавать ему клики шеврона и участников. */
  onParentClick?: () => void;
}

function renderRow(entry: WindowWorkEntry, options: Options = {}) {
  const { roomId, onParentClick, ...props } = options;
  return render(
    <div onClick={onParentClick}>
      <RoomRow
        workKey={KEY}
        projectPath={PROJECT}
        workId={WORK}
        bridge={BRIDGE}
        row={roomRowOf(entry, roomId)}
        mentioned={false}
        activity={{}}
        now={NOW}
        active={false}
        selectedSessionId={null}
        onOpen={() => {}}
        openerFor={() => () => {}}
        {...props}
      />
    </div>,
  );
}

const rowEl = (): HTMLElement => {
  const element = document.querySelector<HTMLElement>('[data-room-row]');
  if (element === null) throw new Error('строки комнаты нет');
  return element;
};
const header = (): HTMLElement => rowEl().firstElementChild as HTMLElement;
const memberRows = (): HTMLElement[] => [...rowEl().querySelectorAll<HTMLElement>('[data-session-id]')];
const chip = (): HTMLElement | null => rowEl().querySelector<HTMLElement>('[data-sidebar-room-context]');
const badges = (): HTMLElement[] => [...rowEl().querySelectorAll<HTMLElement>('[data-provider-badge]')];

// ── раскладки для правила 2.6 ─────────────────────────────────────────────────────────────────────────────────────────

const group = (id: string, tabs: TabSpec[], activeTabId: string | null): LayoutNode => ({ type: 'group', id, tabs, activeTabId });
const layoutOf = (tabs: TabSpec[], activeTabId: string | null): WorkLayout => ({ root: group('g-1', tabs, activeTabId), activeGroupId: 'g-1', closedTabs: [] });
const roomTab: TabSpec = { kind: 'room', id: 'room:r-01', roomId: 'r-01' };
const terminalTab = (sessionId: string): TabSpec => ({ kind: 'terminal', id: `terminal:${sessionId}`, sessionId });

function showLayout(layout: WorkLayout | undefined, activeWorkKey: string | null = KEY): void {
  act(() => useLayoutStore.setState({ activeWorkKey, layouts: layout === undefined ? {} : { [KEY]: layout } }));
}

beforeEach(() => {
  useUiStore.setState({ roomExpanded: {}, dark: false });
  useLayoutStore.setState({ activeWorkKey: null, layouts: {} });
  useProvidersStore.setState({
    providers: [
      { id: 'claude', label: 'Claude', available: true, version: null, limits: null },
      { id: 'codex', label: 'OpenAI Codex', available: true, version: null, limits: null },
    ],
  });
});
afterEach(cleanup);

/** Комната из четырёх сессий: S01 ведёт, S02 ждёт тебя, S03 не просмотрена, S04 не запущена. */
const fourAgents = (roomPatch: Partial<Room> = {}, extra: { messages?: Message[]; sessions?: WorkSession[] } = {}): WindowWorkEntry =>
  makeWork(WORK, {
    projectPath: PROJECT,
    sessions: extra.sessions ?? sessions('s-01', 's-02', 's-03', 's-04'),
    rooms: [room(roomPatch)],
    messages: extra.messages ?? [],
  });

/**
 * Старая карта (решение 4): s-02 числится в двух комнатах — в ранней r-01 и в поздней r-02, — а сайдбар ставит её в
 * самую раннюю; у поздней «своя» только s-03.
 */
const oldMapTwoRooms = (): WindowWorkEntry =>
  makeWork(WORK, {
    projectPath: PROJECT,
    sessions: sessions('s-01', 's-02', 's-03'),
    rooms: [
      room({ id: 'r-02', members: ['s-02', 's-03'], lead: 's-03', createdAt: '2026-09-29T09:00:00.000Z' }),
      room({ id: 'r-01', members: ['s-01', 's-02'], lead: 's-01', createdAt: '2026-09-29T08:00:00.000Z' }),
    ],
  });

describe('RoomRow — свёрнутая (1.2)', () => {
  it('корень: radius 14, отступ 4 6 7 8, зазор 4, 12px; шапка 18px, зазор 6; значок вопроса — только у ждущего решения', () => {
    renderRow(fourAgents());
    expect(rowEl().className).toContain('rounded-[14px]');
    expect(rowEl().className).toMatch(/\bpt-1\b/);
    expect(rowEl().className).toMatch(/\bpr-1\.5\b/);
    expect(rowEl().className).toContain('pb-[7px]');
    expect(rowEl().className).toMatch(/\bgap-1\b/);
    expect(rowEl().className).toContain('text-xs');
    expect(rowEl().style.paddingLeft).toBe('8px');
    expect(rowEl().style.marginLeft).toBe('0px');
    expect(header().className).toContain('h-[18px]');
    expect(header().className).toContain('gap-1.5');
    expect(rowEl().querySelector('[data-testid="agent-state-dot"]')).toBeNull();
  });

  it('сдвиг — marginLeft на 20 за уровень глубины первого участника, отступ слева остаётся 8', () => {
    const nested = makeWork(WORK, {
      projectPath: PROJECT,
      sessions: [makeSession('s-01', 'root'), makeSession('s-02', 'child', { parent: 's-01' })],
      rooms: [room({ ownerId: 's-01', members: ['s-02'], lead: 's-02' })],
    });
    renderRow(nested);
    expect(rowEl().style.marginLeft).toBe('20px');
    expect(rowEl().style.paddingLeft).toBe('8px');
  });

  it('линии дерева: метки внутри строки комнаты, ствол на оси значка вопроса; без меток спанов нет', () => {
    const nested = makeWork(WORK, {
      projectPath: PROJECT,
      sessions: [makeSession('s-01', 'root'), makeSession('s-02', 'child', { parent: 's-01' })],
      rooms: [room({ ownerId: 's-01', members: ['s-02'], lead: 's-02' })],
    });
    renderRow(nested);
    expect(rowEl().querySelector('[data-tree-guide]')).toBeNull();
    cleanup();
    renderRow(nested, { guides: [{ kind: 'elbow', column: 0 }] });
    const elbow = rowEl().querySelector<HTMLElement>('[data-tree-guide="elbow"]') as HTMLElement;
    expect(elbow.style.left).toBe('-6px');
    expect(elbow.style.width).toBe('6px');
    expect(elbow.style.height).toBe('13px');
    expect(rowEl().className).toMatch(/\brelative\b/);
  });

  it('шапка: Hash 13px, название, шеврон в кнопке 16px (тултип «Show agents») и время последнего сообщения', () => {
    renderRow(fourAgents({}, { messages: [message('m-1', '2026-09-29T09:50:00.000Z'), message('m-2', '2026-09-29T09:57:00.000Z')] }));
    const hash = header().querySelector('svg.lucide-hash');
    expect(hash?.classList.contains('size-[13px]')).toBe(true);
    expect(header().textContent).toContain('Возвраты');
    const chevron = screen.getByRole('button', { name: S.sidebar.showAgents });
    expect(chevron.getAttribute('title')).toBe('Show agents');
    expect(chevron.className).toMatch(/\bsize-4\b/);
    expect(chevron.querySelector('svg.lucide-chevron-down')?.classList.contains('size-[13px]')).toBe(true);
    expect(chevron.querySelector('svg')?.classList.contains('-rotate-90')).toBe(true);
    // Время — последнее сообщение комнаты (3m назад), а не время создания.
    expect(header().textContent).toContain('3m');
  });

  it('значки провайдеров: строка с отступом 37 и зазором 14, значок 14 и счётчик в правом нижнем углу (left 9, top 8)', () => {
    renderRow(fourAgents());
    const strip = badges()[0]?.parentElement as HTMLElement;
    expect(strip.className).toContain('pl-[37px]');
    expect(strip.className).toContain('gap-3.5');
    expect(badges()).toHaveLength(1);
    const badge = badges()[0] as HTMLElement;
    expect(badge.className).toMatch(/\brelative\b/);
    expect(badge.className).toContain('size-[14px]');
    const count = badge.querySelector<HTMLElement>('[data-provider-count]') as HTMLElement;
    expect(count.textContent).toBe('4');
    for (const cls of ['absolute', 'left-[9px]', 'top-[8px]', 'h-3', 'min-w-3', 'rounded-full', 'bg-neutral-300', 'px-[3px]', 'text-[9px]', 'font-bold', 'leading-3']) {
      expect(count.className, cls).toContain(cls);
    }
  });

  it('счётчик — агенты провайдера, что стоят строками развёрнутой комнаты: не только запущенные (решение 7), закрытых среди них нет (они в блоке «Closed sessions»); тултип — «N Claude Code agents»', () => {
    const mixed = fourAgents(
      { members: ['s-01', 's-02', 's-03', 's-04'] },
      {
        sessions: [
          makeSession('s-01', 'a'),
          makeSession('s-02', 'b', { lifecycle: 'sleeping' }),
          makeSession('s-03', 'c', { lifecycle: 'closed' }),
          makeSession('s-04', 'd', { provider: 'codex', lifecycle: 'pending' }),
        ],
      },
    );
    const counts = (): number => badges().reduce((sum, badge) => sum + Number(badge.querySelector('[data-provider-count]')?.textContent), 0);
    renderRow(mixed);
    const [claude, codex] = badges();
    expect(claude?.getAttribute('data-provider-badge')).toBe('claude');
    expect(claude?.querySelector('[data-provider-count]')?.textContent).toBe('2');
    expect(claude?.getAttribute('title')).toBe('2 Claude Code agents');
    expect(codex?.getAttribute('data-provider-badge')).toBe('codex');
    expect(codex?.querySelector('[data-provider-count]')?.textContent).toBe('1');
    expect(codex?.getAttribute('title')).toBe('1 Codex agent');
    const collapsedTotal = counts();
    cleanup();
    useUiStore.getState().setRoomExpanded(roomKey(KEY, 'r-01'), true);
    renderRow(mixed);
    expect(memberRows()).toHaveLength(collapsedTotal);
  });

  it('значок провайдера без слова рядом называет себя для скринридера (alt = тултип); провайдеры — по алфавиту, порядок записи не важен', () => {
    const entry = fourAgents({ members: ['s-01', 's-02'] }, { sessions: [makeSession('s-01', 'a', { provider: 'codex' }), makeSession('s-02', 'b')] });
    renderRow(entry);
    expect(badges().map((badge) => badge.getAttribute('data-provider-badge'))).toEqual(['claude', 'codex']);
    expect(screen.getByAltText('1 Claude Code agent')).toBeTruthy();
    expect(screen.getByAltText('1 Codex agent')).toBeTruthy();
  });

  it('неизвестный провайдер — метка хоста из providers.list, а без неё — сам id; значок — буква', () => {
    useProvidersStore.setState({ providers: [{ id: 'gemini', label: 'Gemini CLI', available: true, version: null, limits: null }] });
    const entry = fourAgents({ members: ['s-01', 's-02'] }, { sessions: [makeSession('s-01', 'a', { provider: 'gemini' }), makeSession('s-02', 'b', { provider: 'mystery' })] });
    renderRow(entry);
    expect(badges().map((badge) => badge.getAttribute('title'))).toEqual(['1 Gemini CLI agent', '1 mystery agent']);
    expect(badges()[0]?.querySelector('[data-agent-icon]')?.textContent).toBe('G');
  });

  it('обводка счётчика — цвет фона карточки: у активной neutral-100, у неактивной surface (1.5px)', () => {
    renderRow(fourAgents(), { active: true });
    expect(badges()[0]?.querySelector('[data-provider-count]')?.className).toContain('shadow-[0_0_0_1.5px_var(--color-neutral-100)]');
    cleanup();
    renderRow(fourAgents(), { active: false });
    expect(badges()[0]?.querySelector('[data-provider-count]')?.className).toContain('shadow-[0_0_0_1.5px_var(--color-surface)]');
  });

  it('участников нет — полосы значков нет; строк участников у свёрнутой нет', () => {
    renderRow(fourAgents({ members: [] }));
    expect(badges()).toHaveLength(0);
    expect(memberRows()).toHaveLength(0);
  });

  it('тултип шапки: «Room · lead S01 · S01, S02, S03, S04»; комната без живых участников — без ведущего', () => {
    renderRow(fourAgents());
    expect(header().getAttribute('title')).toBe('Room · lead S01 · S01, S02, S03, S04');
    // Полоса значков свёрнутой комнаты — тот же тултип (в прототипе он на всей строке); у самих значков свой.
    expect(badges()[0]?.parentElement?.getAttribute('title')).toBe('Room · lead S01 · S01, S02, S03, S04');
    expect(badges()[0]?.getAttribute('title')).toBe('4 Claude Code agents');
    // Тултип не на корне: у строк участников развёрнутой комнаты свои карточки, второй тултип поверх них не нужен.
    expect(rowEl().hasAttribute('title')).toBe(false);
    cleanup();
    const closed = fourAgents({ members: ['s-01', 's-02'] }, { sessions: [makeSession('s-01', 'a', { lifecycle: 'closed' }), makeSession('s-02', 'b', { lifecycle: 'closed' })] });
    renderRow(closed);
    expect(header().getAttribute('title')).toBe('Room · S01, S02');
  });

  // Решение 4: агент старой карты, числящийся в двух комнатах, стоит в самой ранней — в бейдже и тултипе позднейшей
  // его нет, иначе один и тот же агент считался бы в двух комнатах.
  it('старая карта, сессия в двух комнатах: бейдж и тултип позднейшей комнаты считают только поставленных в неё', () => {
    const entry = oldMapTwoRooms();
    renderRow(entry, { roomId: 'r-01' });
    expect(badges()[0]?.querySelector('[data-provider-count]')?.textContent).toBe('2');
    expect(badges()[0]?.getAttribute('title')).toBe('2 Claude Code agents');
    expect(header().getAttribute('title')).toBe('Room · lead S01 · S01, S02');
    cleanup();
    renderRow(entry, { roomId: 'r-02' });
    expect(badges()[0]?.querySelector('[data-provider-count]')?.textContent).toBe('1');
    expect(badges()[0]?.getAttribute('title')).toBe('1 Claude Code agent');
    expect(header().getAttribute('title')).toBe('Room · lead S03 · S03');
  });

  it('у корня роль treeitem, aria-expanded и data-room-row; шеврон — настоящая кнопка', () => {
    renderRow(fourAgents());
    expect(rowEl().getAttribute('role')).toBe('treeitem');
    expect(rowEl().getAttribute('aria-expanded')).toBe('false');
    expect(rowEl().getAttribute('data-room-row')).toBe('r-01');
    expect(screen.getByRole('button', { name: 'Show agents' }).tagName).toBe('BUTTON');
  });

  it('пустое название — «Room»; комната старой карты без lead и proposal читается, решения нет', () => {
    const old = { id: 'r-01', title: '', creator: 'human', members: ['s-01'], createdAt: '2026-01-01T00:00:00.000Z' } as unknown as Room;
    renderRow(makeWork(WORK, { projectPath: PROJECT, sessions: sessions('s-01'), rooms: [old] }));
    expect(header().textContent).toContain(S.rooms.fallbackTitle);
    expect(header().querySelector('[data-testid="agent-state-dot"]')).toBeNull();
    expect(rowEl().className).not.toContain('bg-accent-200');
  });
});

describe('RoomRow — развёрнутая (1.2)', () => {
  const expand = (): void => useUiStore.getState().setRoomExpanded(roomKey(KEY, 'r-01'), true);

  it('участник получает цвет значка ветки из branchColors, без карты значок вторичный', () => {
    expand();
    const wt = (id: string) => ({ path: `/tmp/${id}`, branch: `parley/w/${id}`, base: 'main', createdAt: null });
    const entry = fourAgents(
      {},
      {
        sessions: [
          makeSession('s-01', 'a', { worktree: wt('s-01') }),
          makeSession('s-02', 'b', { worktree: wt('s-02') }),
          makeSession('s-03', 'c'),
          makeSession('s-04', 'd'),
        ],
      },
    );
    const badgeOf = (id: string): Element | null => memberRows().find((row) => row.getAttribute('data-session-id') === id)?.querySelector('[data-worktree]') ?? null;
    renderRow(entry, { branchColors: new Map([['main', 4]]) });
    expect(badgeOf('s-01')?.getAttribute('data-branch-color')).toBe('5');
    expect(badgeOf('s-02')?.getAttribute('data-branch-color')).toBe('5');
    expect(badgeOf('s-03')).toBeNull();
    cleanup();
    renderRow(entry);
    expect(badgeOf('s-01')?.hasAttribute('data-branch-color')).toBe(false);
  });

  it('строки участников 26px, как строки сессий, но с отступом слева 18 и без правого поля; значков-счётчиков нет', () => {
    expand();
    renderRow(fourAgents());
    expect(rowEl().getAttribute('aria-expanded')).toBe('true');
    const rows = memberRows();
    expect(rows.map((row) => row.getAttribute('data-session-id'))).toEqual(['s-01', 's-02', 's-03', 's-04']);
    expect(rows[0]?.className).toMatch(/\bh-\[26px\]/);
    expect(rows[0]?.style.paddingLeft).toBe('18px');
    expect(rows[0]?.className).toMatch(/\bpr-0\b/);
    expect(rows[0]?.className).not.toMatch(/\bpr-1\.5\b/);
    expect(badges()).toHaveLength(0);
    expect(screen.getByRole('button', { name: 'Hide agents' }).querySelector('svg')?.classList.contains('-rotate-90')).toBe(false);
    const group = rows[0]?.parentElement as HTMLElement;
    expect(group.getAttribute('role')).toBe('group');
    expect(group.className).toContain('mt-0.5');
    expect(group.className).toContain('gap-px');
  });

  it('★ — только у ведущего: 11px accent-700, тултип «Lead»', () => {
    expand();
    renderRow(fourAgents());
    const stars = rowEl().querySelectorAll<HTMLElement>('[data-lead]');
    expect(stars).toHaveLength(1);
    expect(stars[0]?.textContent).toBe('★');
    expect(stars[0]?.getAttribute('title')).toBe('Lead');
    expect(stars[0]?.className).toContain('text-[11px]');
    expect(stars[0]?.className).toContain('text-accent-700');
    expect(stars[0]?.closest('[data-session-id]')?.getAttribute('data-session-id')).toBe('s-01');
  });

  it('ведущий — roomLiveLead: закрытого назначенного подменяет первый живой; у старой карты без lead — первый из members', () => {
    expand();
    const closedLead = fourAgents({ lead: 's-01' }, { sessions: [makeSession('s-01', 'a', { lifecycle: 'closed' }), ...sessions('s-02', 's-03', 's-04')] });
    renderRow(closedLead);
    expect(rowEl().querySelector('[data-lead]')?.closest('[data-session-id]')?.getAttribute('data-session-id')).toBe('s-02');
    cleanup();
    renderRow(fourAgents({ lead: null, members: ['s-03', 's-02'] }));
    expect(rowEl().querySelector('[data-lead]')?.closest('[data-session-id]')?.getAttribute('data-session-id')).toBe('s-03');
    expect(header().getAttribute('title')).toContain('lead S03');
  });

  it('строка участника — обычная строка сессии: состояние, слово, клик открывает свою сессию, а не комнату', () => {
    expand();
    const onOpen = vi.fn();
    const opened: string[] = [];
    const entry = fourAgents();
    const live = activityMap([makeActivity({ projectPath: PROJECT, workId: WORK, sessionId: 's-02' }, 'blocked')]);
    renderRow(entry, { onOpen, activity: live, openerFor: (id) => () => opened.push(id) });
    const second = memberRows()[1] as HTMLElement;
    expect(second.querySelector('[data-state="blocked"]')).not.toBeNull();
    expect(second.textContent).toContain(S.states.blocked);
    fireEvent.click(second);
    expect(opened).toEqual(['s-02']);
    expect(onOpen).not.toHaveBeenCalled();
    expect(useUiStore.getState().roomExpanded[roomKey(KEY, 'r-01')]).toBe(true);
  });

  it('закрытые участники строками комнаты не выводятся — они в блоке «Closed sessions»', () => {
    expand();
    const entry = fourAgents({}, { sessions: [...sessions('s-01', 's-02', 's-03'), makeSession('s-04', 'd', { lifecycle: 'closed' })] });
    renderRow(entry);
    expect(memberRows().map((row) => row.getAttribute('data-session-id'))).toEqual(['s-01', 's-02', 's-03']);
  });

  it('участники тащатся только в активной работе, выбранный помечен', () => {
    expand();
    renderRow(fourAgents(), { active: true, selectedSessionId: 's-03' });
    expect(memberRows()[0]?.hasAttribute('data-draggable')).toBe(true);
    expect(memberRows()[2]?.getAttribute('data-selected')).toBe('true');
    cleanup();
    renderRow(fourAgents(), { active: false });
    expect(memberRows()[0]?.hasAttribute('data-draggable')).toBe(false);
  });
});

describe('RoomRow — фон и слово состояния (1.2)', () => {
  it('решение ждёт — accent-200 (и на hover), слово «decision» accent-800, значок вопроса, название жирное', () => {
    renderRow(fourAgents({ proposal }));
    expect(rowEl().className).toContain('bg-accent-200');
    expect(rowEl().className).toContain('hover:bg-accent-200');
    expect(rowEl().querySelector('[data-testid="agent-state-dot"]')?.getAttribute('data-state')).toBe('blocked');
    const word = screen.getByText(S.sidebar.roomDecision);
    expect(word.className).toContain('text-accent-800');
    expect(word.className).toContain('text-[11px]');
    expect(screen.getByText('Возвраты').className).toContain('font-bold');
  });

  it('без упоминания и решения слова нет, название обычное; упоминание — жирное название', () => {
    renderRow(fourAgents());
    expect(header().textContent).not.toContain('new');
    expect(header().textContent).not.toContain('@you');
    expect(screen.getByText('Возвраты').className).not.toContain('font-bold');
    expect(screen.getByText('Возвраты').className).toContain('font-normal');
    cleanup();
    renderRow(fourAgents(), { mentioned: true });
    expect(screen.getByText('Возвраты').className).toContain('font-bold');
  });

  // Спека застрявших 7.3: комната подсвечивается и тогда, когда живому участнику нужен человек (`need`), а решения нет.
  describe('участник, которому нужен человек (спека застрявших 7.3)', () => {
    const ref = (sessionId: string) => ({ projectPath: PROJECT, workId: WORK, sessionId });
    const stuckActivity = (sessionId = 's-02') =>
      activityMap([makeActivity(ref(sessionId), 'unseen', { need: makeNeed('limit') })]);

    it('есть живой участник с need — accent-200 (и на hover), слово «needs you» accent-800, значок вопроса, название жирное', () => {
      renderRow(fourAgents(), { activity: stuckActivity() });
      expect(rowEl().className).toContain('bg-accent-200');
      expect(rowEl().className).toContain('hover:bg-accent-200');
      expect(rowEl().querySelector('[data-testid="agent-state-dot"]')?.getAttribute('data-state')).toBe('blocked');
      const word = screen.getByText(S.states.blocked);
      expect(word.className).toContain('text-accent-800');
      expect(screen.getByText('Возвраты').className).toContain('font-bold');
    });

    it('решение важнее: слово «decision»; необходимость человека важнее упоминания', () => {
      renderRow(fourAgents({ proposal }), { activity: stuckActivity() });
      expect(header().textContent).toContain('decision');
      expect(header().textContent).not.toContain(S.states.blocked);
      cleanup();
      renderRow(fourAgents(), { activity: stuckActivity(), mentioned: true });
      expect(header().textContent).toContain(S.states.blocked);
      expect(header().textContent).not.toContain('@you');
    });

    it('без need — прежний вид; need у закрытого и у спящего участника не считается', () => {
      renderRow(fourAgents(), { activity: activityMap([makeActivity(ref('s-02'), 'unseen')]) });
      expect(rowEl().className).not.toContain('bg-accent-200');
      expect(header().textContent).not.toContain(S.states.blocked);
      cleanup();
      const closed = fourAgents({}, { sessions: [makeSession('s-01', 'a'), makeSession('s-02', 'b', { lifecycle: 'closed' }), makeSession('s-03', 'c', { lifecycle: 'sleeping' }), makeSession('s-04', 'd')] });
      renderRow(closed, { activity: activityMap([makeActivity(ref('s-02'), 'idle', { need: makeNeed('limit') }), makeActivity(ref('s-03'), 'idle', { need: makeNeed('sign-in') })]) });
      expect(rowEl().className).not.toContain('bg-accent-200');
    });

    it('архивная комната не подсвечивается, даже если участник жив и ему нужен человек', () => {
      renderRow(fourAgents({ archivedAt: '2026-10-08T12:00:00.000Z' }), { activity: stuckActivity() });
      expect(rowEl().className).not.toContain('bg-accent-200');
      expect(header().textContent).not.toContain(S.states.blocked);
    });
  });

  it('выбрана — text 9 % (и на hover), название жирное; hover свёрнутой — тот же text 9 %, без заливки в покое', () => {
    showLayout(layoutOf([roomTab], roomTab.id));
    renderRow(fourAgents(), { active: true });
    expect(rowEl().getAttribute('data-selected')).toBe('true');
    expect(rowEl().className).toContain('bg-work-sidebar-accent');
    expect(rowEl().className).toContain('hover:bg-work-sidebar-accent');
    expect(screen.getByText('Возвраты').className).toContain('font-bold');
    cleanup();
    showLayout(undefined);
    renderRow(fourAgents(), { active: true });
    expect(rowEl().className).not.toMatch(/(^|\s)bg-/);
    expect(rowEl().className).toContain('hover:bg-work-sidebar-accent');
  });

  it('развёрнута — text 4 %, hover 6 %', () => {
    useUiStore.getState().setRoomExpanded(roomKey(KEY, 'r-01'), true);
    renderRow(fourAgents());
    expect(rowEl().className).toContain('bg-foreground/4');
    expect(rowEl().className).toContain('hover:bg-foreground/6');
  });

  it('решение перекрывает и «выбрана», и «развёрнута» — подкраска бьёт заливки, как у строки сессии', () => {
    showLayout(layoutOf([roomTab], roomTab.id));
    renderRow(fourAgents({ proposal }), { active: true });
    expect(rowEl().className).toContain('bg-accent-200');
    expect(rowEl().className).not.toContain('bg-work-sidebar-accent');
    expect(rowEl().className).not.toContain('bg-foreground/4');
  });

  it('свёрнутая на hover и без решения — основной цвет текста вместо вторичного (на заливке hover neutral-700 ниже 4.5:1); развёрнутая — вторичный neutral-800', () => {
    renderRow(fourAgents());
    expect(rowEl().className).toContain('hover:[--work-sidebar-muted-foreground:var(--color-text)]');
    expect(rowEl().className).toContain('hover:[--work-sidebar-foreground:var(--color-text)]');
    cleanup();
    useUiStore.getState().setRoomExpanded(roomKey(KEY, 'r-01'), true);
    renderRow(fourAgents());
    expect(rowEl().className).toContain('[--work-sidebar-muted-foreground:var(--color-neutral-800)]');
    expect(rowEl().className).not.toContain('hover:[--work-sidebar-muted-foreground');
  });

  it('развёрнутая — значок «нет процесса» участников на neutral-700 вместо --state-inactive (на стопках заливок в тёмной он ниже 3:1); свёрнутая токен не трогает', () => {
    renderRow(fourAgents());
    expect(rowEl().className).not.toContain('--state-inactive');
    cleanup();
    useUiStore.getState().setRoomExpanded(roomKey(KEY, 'r-01'), true);
    renderRow(fourAgents());
    expect(rowEl().className).toContain('[--state-inactive:var(--color-neutral-700)]');
    // Подмена — на корне строки: её наследуют значки состояний строк участников (`bg-state-inactive` и родня).
    expect(rowEl().querySelector('[role="group"] [data-testid="agent-state-dot"]')).not.toBeNull();
  });

  it('вторичный текст шапки — токен сайдбара (`--work-sidebar-muted-foreground`), приглушаемый dimmed.css вместе с карточкой', () => {
    renderRow(fourAgents({}, { messages: [message('m-1', '2026-09-29T09:57:00.000Z')] }));
    const time = [...header().querySelectorAll<HTMLElement>('span')].find((span) => span.textContent === '3m');
    expect(time?.className).toContain('text-work-sidebar-muted-foreground');
    expect(time?.className).toContain('text-[10px]');
    expect(header().querySelector('svg.lucide-hash')?.getAttribute('class')).toContain('text-work-sidebar-muted-foreground');
  });
});

describe('RoomRow — правило развёртывания 2.6', () => {
  it('вкладка комнаты активна в активной работе — развёрнута и выбрана', () => {
    showLayout(layoutOf([roomTab], roomTab.id));
    renderRow(fourAgents(), { active: true });
    expect(rowEl().getAttribute('aria-expanded')).toBe('true');
    expect(rowEl().getAttribute('data-selected')).toBe('true');
    expect(memberRows()).toHaveLength(4);
  });

  it('терминал одного из участников активен — развёрнута, но не выбрана', () => {
    showLayout(layoutOf([terminalTab('s-03')], 'terminal:s-03'));
    renderRow(fourAgents(), { active: true });
    expect(rowEl().getAttribute('aria-expanded')).toBe('true');
    expect(rowEl().getAttribute('data-selected')).toBe('false');
  });

  it('открыт терминал чужой сессии или вкладка другой комнаты — свёрнута', () => {
    showLayout(layoutOf([terminalTab('s-09')], 'terminal:s-09'));
    renderRow(fourAgents(), { active: true });
    expect(rowEl().getAttribute('aria-expanded')).toBe('false');
    cleanup();
    showLayout(layoutOf([{ kind: 'room', id: 'room:r-02', roomId: 'r-02' }], 'room:r-02'));
    renderRow(fourAgents(), { active: true });
    expect(rowEl().getAttribute('aria-expanded')).toBe('false');
  });

  it('терминал сессии, что по старой карте числится и в этой комнате, но стоит в другой, эту не разворачивает', () => {
    const entry = oldMapTwoRooms();
    showLayout(layoutOf([terminalTab('s-02')], 'terminal:s-02'));
    renderRow(entry, { active: true, roomId: 'r-02' });
    expect(rowEl().getAttribute('aria-expanded')).toBe('false');
    cleanup();
    renderRow(entry, { active: true, roomId: 'r-01' });
    expect(rowEl().getAttribute('aria-expanded')).toBe('true');
  });

  it('работа не активна — свёрнута, даже если в её раскладке открыта вкладка комнаты', () => {
    showLayout(layoutOf([roomTab], roomTab.id), 'другая работа');
    renderRow(fourAgents(), { active: false });
    expect(rowEl().getAttribute('aria-expanded')).toBe('false');
  });

  it('раскладки работы ещё нет (не гидрирована) — свёрнута', () => {
    showLayout(undefined);
    renderRow(fourAgents(), { active: true });
    expect(rowEl().getAttribute('aria-expanded')).toBe('false');
  });

  it('ручной шеврон перекрывает правило в обе стороны и живёт в сторе окна (в памяти)', () => {
    showLayout(layoutOf([roomTab], roomTab.id));
    renderRow(fourAgents(), { active: true });
    fireEvent.click(screen.getByRole('button', { name: 'Hide agents' }));
    expect(useUiStore.getState().roomExpanded[roomKey(KEY, 'r-01')]).toBe(false);
    expect(rowEl().getAttribute('aria-expanded')).toBe('false');
    cleanup();
    showLayout(undefined);
    renderRow(fourAgents(), { active: false });
    expect(rowEl().getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(screen.getByRole('button', { name: 'Show agents' }));
    expect(rowEl().getAttribute('aria-expanded')).toBe('true');
    expect(memberRows()).toHaveLength(4);
  });

  it('шеврон не открывает комнату и не всплывает к карточке; клик по самой строке и по участнику — тоже не к карточке', () => {
    const onOpen = vi.fn();
    const onParentClick = vi.fn();
    useUiStore.getState().setRoomExpanded(roomKey(KEY, 'r-01'), false);
    renderRow(fourAgents(), { onOpen, onParentClick });
    fireEvent.click(screen.getByRole('button', { name: 'Show agents' }));
    expect(onOpen).not.toHaveBeenCalled();
    expect(onParentClick).not.toHaveBeenCalled();
    fireEvent.click(memberRows()[0] as HTMLElement);
    expect(onParentClick).not.toHaveBeenCalled();
    fireEvent.click(rowEl());
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(onParentClick).not.toHaveBeenCalled();
  });

  it('клик по строке открывает комнату и разворачивает её; клик по уже открытой развёрнутой — сворачивает (и всё равно открывает)', () => {
    const onOpen = vi.fn();
    renderRow(fourAgents(), { onOpen, active: true });
    fireEvent.click(rowEl());
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(rowEl().getAttribute('aria-expanded')).toBe('true');
    // Строка открыта (вкладка комнаты активна) — второй клик её сворачивает.
    showLayoutAfterOpen();
    fireEvent.click(rowEl());
    expect(onOpen).toHaveBeenCalledTimes(2);
    expect(useUiStore.getState().roomExpanded[roomKey(KEY, 'r-01')]).toBe(false);
    expect(rowEl().getAttribute('aria-expanded')).toBe('false');
    // Третий — снова разворачивает: правило «выбрана и развёрнута» уже не выполнено.
    fireEvent.click(rowEl());
    expect(useUiStore.getState().roomExpanded[roomKey(KEY, 'r-01')]).toBe(true);
  });

  it('клик по развёрнутой строке, которая не выбрана (открыт терминал участника), оставляет её развёрнутой', () => {
    showLayout(layoutOf([terminalTab('s-02')], 'terminal:s-02'));
    const onOpen = vi.fn();
    renderRow(fourAgents(), { active: true, onOpen });
    expect(rowEl().getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(rowEl());
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(useUiStore.getState().roomExpanded[roomKey(KEY, 'r-01')]).toBe(true);
  });

  it('Enter и пробел на самой строке — как клик; те же клавиши на строке участника открывают только участника', () => {
    const onOpen = vi.fn();
    const opened: string[] = [];
    useUiStore.getState().setRoomExpanded(roomKey(KEY, 'r-01'), true);
    renderRow(fourAgents(), { onOpen, openerFor: (id) => () => opened.push(id) });
    fireEvent.keyDown(rowEl(), { key: 'Enter' });
    fireEvent.keyDown(rowEl(), { key: ' ' });
    expect(onOpen).toHaveBeenCalledTimes(2);
    fireEvent.keyDown(memberRows()[1] as HTMLElement, { key: 'Enter' });
    expect(opened).toEqual(['s-02']);
    expect(onOpen).toHaveBeenCalledTimes(2);
  });

  /** «Клик открыл комнату»: вкладка комнаты стала активной в активной работе — то, что делает `AppShell`. */
  function showLayoutAfterOpen(): void {
    showLayout(layoutOf([roomTab], roomTab.id));
  }
});

describe('RoomRow — длинные значения', () => {
  it('название из 120 знаков — в DOM целиком, строка обрезает многоточием и не выталкивает шеврон и время; метка участника 40 знаков — тоже', () => {
    const title = `Return-${'R'.repeat(113)}`;
    const label = `label-${'L'.repeat(34)}`;
    useUiStore.getState().setRoomExpanded(roomKey(KEY, 'r-01'), true);
    const entry = makeWork(WORK, {
      projectPath: PROJECT,
      sessions: [makeSession('s-01', label), makeSession('s-02', 'b')],
      rooms: [{ ...room({ members: ['s-01', 's-02'], lead: 's-01' }), title }],
    });
    renderRow(entry, { mentioned: true });
    const name = screen.getByText(title);
    expect(name.textContent).toBe(title);
    expect(name.className).toContain('truncate');
    expect(name.className).toContain('min-w-0');
    expect(name.className).toContain('flex-1');
    const labelEl = screen.getByText(`S01 ${label}`);
    expect(labelEl.className).toContain('truncate');
    // Слово, шеврон и время не сжимаются: сжимается только название.
    expect(screen.getByText('@you').className).toContain('shrink-0');
    expect(screen.getByRole('button', { name: 'Hide agents' }).className).toContain('shrink-0');
    expect(rowEl().className).toContain('min-w-0');
  });
});

describe('RoomRow — активность и время', () => {
  it('срез активности идёт строкам участников по refKey сессии', () => {
    useUiStore.getState().setRoomExpanded(roomKey(KEY, 'r-01'), true);
    const entry = fourAgents();
    const ref = { projectPath: PROJECT, workId: WORK, sessionId: 's-03' };
    const live = activityMap([makeActivity(ref, 'unseen')]);
    expect(Object.keys(live)).toEqual([refKey(ref)]);
    renderRow(entry, { activity: live });
    expect(memberRows()[2]?.querySelector('[data-state="unseen"]')).not.toBeNull();
    expect(memberRows()[0]?.querySelector('[data-state="idle"]')).not.toBeNull();
  });
});

const ctxRef = (sessionId: string) => ({ projectPath: PROJECT, workId: WORK, sessionId });
/** Срез активности: у s-01 известен контекст (и, если нужно, ждущая просьба сжатия). */
function contextActivity(usedPercent: number, compaction: 'pending' | null = null) {
  const context = { usedPercent, windowTokens: 200_000, usedTokens: Math.round(usedPercent * 2000), at: '2026-10-15T10:00:00.000Z' };
  const metrics = { tokensIn: 1, tokensOut: 1, durationMs: null, unread: 0, subagents: 0, model: null, context, compaction } as unknown as LiveMetrics;
  return activityMap([makeActivity(ctxRef('s-01'), 'idle', { metrics })]);
}

// Parley 0.3.0: в комнате назвали человека (`@human`) — слово справа `@you` (без числа); решение, что ждёт ответа, важнее.
describe('RoomRow — упоминание человека (Parley 0.3.0)', () => {
  it('словом строки становится «@you» и название жирное', () => {
    renderRow(fourAgents(), { mentioned: true });
    const word = screen.getByText('@you');
    expect(word.className).toContain('text-neutral-800');
    expect(word.className).toContain('text-[11px]');
    expect(word.className).toContain('shrink-0');
    expect(screen.getByText('Возвраты').className).toContain('font-bold');
    expect(header().textContent).not.toContain('new');
  });

  it('тот же текст, что даёт строка окна: S.sidebar.roomMentioned', () => {
    expect(S.sidebar.roomMentioned).toBe('@you');
    renderRow(fourAgents(), { mentioned: true });
    expect(header().textContent).toContain(S.sidebar.roomMentioned);
  });

  it('решение ждёт — слово «decision», а не «@you»', () => {
    renderRow(fourAgents({ proposal }), { mentioned: true });
    expect(screen.getByText(S.sidebar.roomDecision).className).toContain('text-accent-800');
    expect(header().textContent).not.toContain('@you');
  });

  it('при упоминании значка контекста нет: слово вытесняет его', () => {
    renderRow(fourAgents(), { mentioned: true, activity: contextActivity(72) });
    expect(chip()).toBeNull();
  });
});

// Значок контекста в строке комнаты: тот же `RoomContextChip`, что в шапке комнаты, вариант `sidebar`.
describe('RoomRow — значок контекста', () => {
  beforeEach(() => {
    useHostStore.setState({ status: { state: 'connected', hostVersion: '0.0.0-test', methods: ['sessions.compact', 'sessions.cancelCompact'] } });
  });
  afterEach(() => useHostStore.setState({ status: { state: 'connecting' } }));

  it('живой участник с 72 % — «Ctx 72%», уровень warn; 90 % — critical; 30 % — normal', () => {
    renderRow(fourAgents(), { activity: contextActivity(72) });
    expect(chip()?.textContent).toBe('Ctx 72%');
    expect(chip()?.getAttribute('data-level')).toBe('warn');
    expect(header().contains(chip())).toBe(true);
    expect(document.querySelector('[data-testid="room-context-chip"]')).toBeNull();
    cleanup();
    renderRow(fourAgents(), { activity: contextActivity(90) });
    expect(chip()?.getAttribute('data-level')).toBe('critical');
    cleanup();
    renderRow(fourAgents(), { activity: contextActivity(30) });
    expect(chip()?.getAttribute('data-level')).toBe('normal');
    expect(chip()?.className).toContain('text-neutral-800');
  });

  it('ждущая просьба сжатия — «⏳»', () => {
    renderRow(fourAgents(), { activity: contextActivity(50, 'pending') });
    expect(chip()?.textContent).toBe('Ctx 50% ⏳');
  });

  it('клик по значку открывает поповер, комната не открывается и строка не сворачивается', () => {
    const onOpen = vi.fn();
    const onParentClick = vi.fn();
    renderRow(fourAgents(), { activity: contextActivity(72), onOpen, onParentClick });
    const before = useUiStore.getState().roomExpanded;
    fireEvent.click(chip()!);
    expect(screen.getByTestId('room-context-popover')).toBeTruthy();
    expect(screen.getByTestId('room-compact-all')).toBeTruthy();
    expect(onOpen).not.toHaveBeenCalled();
    expect(onParentClick).not.toHaveBeenCalled();
    expect(useUiStore.getState().roomExpanded).toBe(before);
  });

  it('правый клик внутри поповера не открывает меню комнаты (событие не всплывает к RoomRowMenu)', () => {
    useHostStore.setState({ status: { state: 'connected', hostVersion: '0.0.0-test', methods: ['sessions.compact', 'sessions.cancelCompact', 'rooms.rename', 'rooms.delete'] } });
    // Контроль: на самой строке тот же жест меню открывает.
    renderRow(fourAgents(), { activity: contextActivity(72) });
    fireEvent.contextMenu(header());
    expect(screen.queryByText('Rename')).not.toBeNull();
    cleanup();
    renderRow(fourAgents(), { activity: contextActivity(72) });
    fireEvent.click(chip()!);
    fireEvent.contextMenu(screen.getByTestId('room-compact-instructions'));
    expect(screen.queryByText('Rename')).toBeNull();
  });

  it('значка нет: архивная комната; ни у кого нет поля context (старый хост); нет метрик', () => {
    renderRow(fourAgents({ archivedAt: '2026-09-29T09:00:00.000Z' }), { activity: contextActivity(72) });
    expect(chip()).toBeNull();
    cleanup();
    renderRow(fourAgents(), { activity: activityMap(['s-01', 's-02'].map((id) => makeActivity(ctxRef(id), 'idle', { metrics: { tokensIn: 1, tokensOut: 1 } as unknown as LiveMetrics }))) });
    expect(chip()).toBeNull();
    cleanup();
    renderRow(fourAgents());
    expect(chip()).toBeNull();
  });

});

it('shows done progress without changing the room title or decision/mention indicators',()=>{
 const entry=makeWork('w-01',{projectPath:PROJECT,rooms:[room()],sessions:sessions('s-01')});
 const plan: import('@parley/core').RoomPlan={id:'pl-01',roomId:'r-01',rev:1,mode:'checklist',status:'active',goal:'Ship',items:[{id:1,title:'One',owner:'s-01',scope:'x',after:[],criteria:[],verifier:null,status:'done',evidence:null,note:null,log:[]}],backlog:[],acceptedAt:'x',completedAt:null,cancelledAt:null,completionSummary:null};
 renderRow(entry,{plan,mentioned:true}); expect(screen.getByText('1/1 done')).toBeTruthy();expect(screen.getByText('Возвраты')).toBeTruthy();expect(screen.getByText('@you')).toBeTruthy();
});

describe('RoomRow — пункты плана, ждущие проверки', () => {
  const planWith = (statuses: import('@parley/core').PlanItemStatus[], mode: 'verified' | 'checklist' = 'verified'): import('@parley/core').RoomPlan => ({
    id: 'pl-01', roomId: 'r-01', rev: 2, mode, status: 'active', goal: 'Ship', backlog: [],
    acceptedAt: 'x', completedAt: null, cancelledAt: null, completionSummary: null,
    items: statuses.map((status, index) => ({ id: index + 1, title: `Item ${index + 1}`, owner: 's-01', scope: 'x', after: [], criteria: [], verifier: mode === 'verified' ? 's-02' : null, status, evidence: null, note: null, log: [] })),
  });
  const entryOf = () => makeWork('w-01', { projectPath: PROJECT, rooms: [room()], sessions: sessions('s-01') });

  it('4 verified и 2 на проверке: verified не раздувается, «ждут проверки» — отдельный счётчик', () => {
    const plan = planWith(['verified', 'verified', 'verified', 'verified', 'done', 'done', 'ready']);
    const { container } = renderRow(entryOf(), { plan });
    expect(container.querySelector('[data-room-plan-progress]')?.textContent).toBe('4/7 verified');
    const awaiting = container.querySelector('[data-room-plan-awaiting]');
    expect(awaiting?.textContent).toBe('2 awaiting verification');
  });

  it('счётчик не выталкивает название и время: он на своей строке, а полный текст — в подсказке', () => {
    const plan = planWith(['done', 'ready']);
    const { container } = renderRow(entryOf(), { plan });
    const awaiting = container.querySelector<HTMLElement>('[data-room-plan-awaiting]')!;
    expect(awaiting.textContent).toBe('1 awaiting verification');
    expect(awaiting.getAttribute('title')).toBe('1 awaiting verification');
    expect(header().contains(awaiting)).toBe(false);
    expect(rowEl().contains(awaiting)).toBe(true);
  });

  it('нет пунктов на проверке — счётчика нет; в checklist done это сделано, а не ждёт', () => {
    const { container } = renderRow(entryOf(), { plan: planWith(['verified', 'ready']) });
    expect(container.querySelector('[data-room-plan-awaiting]')).toBeNull();
    cleanup();
    const checklist = renderRow(entryOf(), { plan: planWith(['done', 'ready'], 'checklist') });
    expect(checklist.container.querySelector('[data-room-plan-progress]')?.textContent).toBe('1/2 done');
    expect(checklist.container.querySelector('[data-room-plan-awaiting]')).toBeNull();
  });

  it('без плана у комнаты ни прогресса, ни счётчика', () => {
    const { container } = renderRow(entryOf());
    expect(container.querySelector('[data-room-plan-progress]')).toBeNull();
    expect(container.querySelector('[data-room-plan-awaiting]')).toBeNull();
  });
});

describe('RoomRow — меню строки: Rename и Make lead участника', () => {
  beforeEach(() => {
    useHostStore.setState({ status: { state: 'connected', hostVersion: '0.0.0-test', methods: ['rooms.rename', 'rooms.delete', 'rooms.setLead'] } });
    useUiStore.setState({ sidebarHolds: {} });
    BRIDGE.setHandler('rooms.rename', () => ({ ok: true as const }));
  });
  afterEach(() => useHostStore.setState({ status: { state: 'connecting' } }));

  const renames = (): unknown[] => BRIDGE.calls.filter((call) => call.method === 'rooms.rename').map((call) => call.params);

  it('правая кнопка на строке — меню комнаты; Rename — поле на месте названия, Enter зовёт rooms.rename', async () => {
    renderRow(fourAgents());
    const before = renames().length;
    fireEvent.contextMenu(header());
    fireEvent.click(screen.getByText('Rename'));

    const input = screen.getByRole('textbox', { name: 'Room name' }) as HTMLInputElement;
    expect(header().contains(input)).toBe(true);
    expect(input.value).toBe('Возвраты');
    fireEvent.change(input, { target: { value: 'Платежи' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    await act(async () => {
      await Promise.resolve();
    });
    expect(renames().slice(before)).toEqual([{ projectPath: PROJECT, workId: WORK, roomId: 'r-01', title: 'Платежи' }]);
    // Поле закрылось; название — из снимка, его обновит `works.changed`.
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('комната снятого режима: без Make lead; с незакрытым планом Archive… и Delete… выключены с причиной', () => {
    const entry = fourAgents();
    entry.map.rooms[0]!.mode = 'autonomous';
    entry.map.plans = [autonomousRoomPlan()];
    const before = useWorksStore.getState().entries;
    useWorksStore.setState({ entries: [entry] });
    useHostStore.setState({ status: { state: 'connected', hostVersion: '0.0.0-test', methods: ['rooms.delete', 'rooms.archive', 'rooms.setLead'] } });
    act(() => useUiStore.getState().setRoomExpanded(roomKey(KEY, 'r-01'), true));
    renderRow(entry);
    fireEvent.contextMenu(memberRows().find((element) => element.dataset['sessionId'] === 's-02') as HTMLElement);
    expect(screen.queryByText('Make lead')).toBeNull();
    cleanup();
    renderRow(entry);
    fireEvent.contextMenu(header());
    for (const name of ['Archive…', 'Delete…']) expect(screen.getByText(name).closest('[role="menuitem"]')!.hasAttribute('data-disabled')).toBe(true);
    expect(screen.getByText('Close the plan first')).toBeTruthy();
    useWorksStore.setState({ entries: before });
  });

  it('пустое название хосту не уходит, остаётся прежнее', () => {
    renderRow(fourAgents());
    const before = renames().length;
    fireEvent.contextMenu(header());
    fireEvent.click(screen.getByText('Rename'));
    const input = screen.getByRole('textbox', { name: 'Room name' });
    fireEvent.change(input, { target: { value: '   ' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(renames()).toHaveLength(before);
    expect(header().textContent).toContain('Возвраты');
  });

  it('правая кнопка на участнике развёрнутой комнаты — его меню с Make lead, а не меню комнаты; у ведущего пункта нет', () => {
    act(() => useUiStore.getState().setRoomExpanded(roomKey(KEY, 'r-01'), true));
    renderRow(fourAgents());
    const member = memberRows().find((element) => element.dataset['sessionId'] === 's-02') as HTMLElement;
    fireEvent.contextMenu(member);
    expect(screen.getByText('Make lead')).toBeTruthy();
    expect(screen.queryByText('Rename')).toBeNull();
    cleanup();

    act(() => useUiStore.getState().setRoomExpanded(roomKey(KEY, 'r-01'), true));
    renderRow(fourAgents());
    const lead = memberRows().find((element) => element.dataset['sessionId'] === 's-01') as HTMLElement;
    fireEvent.contextMenu(lead);
    expect(screen.getByText('Open')).toBeTruthy();
    expect(screen.queryByText('Make lead')).toBeNull();
  });
});

// Архив комнат (спека 2026-10-08, 5.1): строка архивной комнаты под ссылкой карточки — приглушённая, с меню Reopen.
describe('RoomRow — архивная комната (5.1)', () => {
  const ARCHIVED_AT = '2026-10-08T12:00:00.000Z';
  const sleeping = (...ids: string[]): WorkSession[] => ids.map((id) => makeSession(id, `${id} label`, { lifecycle: 'sleeping' }));
  const archivedEntry = (): WindowWorkEntry => fourAgents({ archivedAt: ARCHIVED_AT }, { sessions: sleeping('s-01', 's-02', 's-03', 's-04') });

  beforeEach(() => {
    useHostStore.setState({
      status: { state: 'connected', hostVersion: '0.0.0-test', methods: ['rooms.rename', 'rooms.delete', 'rooms.archive', 'rooms.reopen', 'rooms.setLead'] },
    });
    useUiStore.setState({ sidebarHolds: {} });
  });
  afterEach(() => useHostStore.setState({ status: { state: 'connecting' } }));

  it('строка приглушена (data-dimmed), у открытой комнаты этого атрибута нет', () => {
    renderRow(archivedEntry());
    expect(rowEl().hasAttribute('data-dimmed')).toBe(true);
    cleanup();
    renderRow(fourAgents());
    expect(rowEl().hasAttribute('data-dimmed')).toBe(false);
  });

  it('свёрнутая показывает значки всех её агентов, как открытая; название на месте', () => {
    renderRow(archivedEntry());
    expect(header().textContent).toContain('Возвраты');
    expect(badges().map((badge) => badge.getAttribute('data-provider-badge'))).toEqual(['claude']);
    expect(badges()[0]?.querySelector('[data-provider-count]')?.textContent).toBe('4');
  });

  it('правая кнопка — меню архивной комнаты: Reopen, Rename, Delete…; Archive… нет', () => {
    renderRow(archivedEntry());
    fireEvent.contextMenu(header());
    expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['Reopen', 'Rename', 'Delete…']);
  });

  it('участник развёрнутой архивной комнаты: в его меню нет «Make lead» (хост ведущего в архиве не меняет)', () => {
    act(() => useUiStore.getState().setRoomExpanded(roomKey(KEY, 'r-01'), true));
    renderRow(archivedEntry());
    const member = memberRows().find((element) => element.dataset['sessionId'] === 's-02') as HTMLElement;
    fireEvent.contextMenu(member);
    expect(screen.getByText('Open')).toBeTruthy();
    expect(screen.queryByText('Make lead')).toBeNull();
  });

  it('длинное название не выталкивает шеврон и время: название обрезается, полный текст в DOM', () => {
    const long = 'Ж'.repeat(200);
    renderRow(fourAgents({ archivedAt: ARCHIVED_AT, title: long }, { sessions: sleeping('s-01', 's-02', 's-03', 's-04') }));
    const title = header().querySelector('span.truncate') as HTMLElement;
    expect(title.textContent).toBe(long);
    expect(title.className).toContain('min-w-0');
  });
});

// ---------------------------------------------------------------------------
// T7 плана 2026-11-30 (§2.1): модифицированные клики строки комнаты — Ctrl/Cmd переключают
// набор без открытия и без развёртывания, Shift — диапазон, обычный клик — как прежде.
// ---------------------------------------------------------------------------

describe('RoomRow — множественный выбор (T7)', () => {
  const entry = (): WindowWorkEntry => ({
    ...makeWork(WORK, { projectPath: PROJECT, sessions: sessions('s-01', 's-02'), rooms: [{ ...makeRoom('r-01', 'Возвраты'), members: ['s-01', 's-02'], lead: 's-01' }] }),
  });

  beforeEach(() => useMultiSelectionStore.setState({ ...emptySelection(), order: [] }));

  it('Ctrl+клик выбирает комнату без открытия и без развёртывания; участники не входят', () => {
    const onOpen = vi.fn();
    renderRow(entry(), { onOpen });
    fireEvent.click(rowEl(), { ctrlKey: true });
    expect(onOpen).not.toHaveBeenCalled();
    expect(useUiStore.getState().roomExpanded).toEqual({});
    expect(rowEl().getAttribute('aria-selected')).toBe('true');
    expect(rowEl().hasAttribute('data-multi-selected')).toBe(true);
    expect(useMultiSelectionStore.getState().ids).toEqual([selectionId({ workKey: KEY, kind: 'room', id: 'r-01' })]);
  });

  it('Cmd+клик — тот же переключатель; повтор снимает выбор', () => {
    renderRow(entry());
    fireEvent.click(rowEl(), { metaKey: true });
    expect(rowEl().getAttribute('aria-selected')).toBe('true');
    fireEvent.click(rowEl(), { metaKey: true });
    expect(rowEl().getAttribute('aria-selected')).toBe('false');
  });

  it('Shift+клик не открывает и не разворачивает комнату', () => {
    const onOpen = vi.fn();
    renderRow(entry(), { onOpen });
    fireEvent.click(rowEl(), { shiftKey: true });
    expect(onOpen).not.toHaveBeenCalled();
    expect(useUiStore.getState().roomExpanded).toEqual({});
  });

  it('обычный клик — как прежде: открытие и развёртывание, набор пуст', () => {
    const onOpen = vi.fn();
    renderRow(entry(), { onOpen });
    fireEvent.click(rowEl(), { ctrlKey: true });
    fireEvent.click(rowEl());
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(useUiStore.getState().roomExpanded[`${KEY}/r-01`]).toBe(true);
    expect(useMultiSelectionStore.getState().ids).toEqual([]);
    expect(rowEl().getAttribute('aria-selected')).toBe('false');
  });

  it('модифицированный Enter/Space участника не открывает его: клавиша уходит в клавиатуру списка', () => {
    const onOpen = vi.fn();
    renderRow(entry(), { onOpen });
    fireEvent.click(rowEl());
    expect(onOpen).toHaveBeenCalledTimes(1);
    const member = rowEl().querySelector<HTMLElement>('[data-session-id="s-01"]') as HTMLElement;
    fireEvent.keyDown(member, { key: ' ', ctrlKey: true });
    fireEvent.keyDown(member, { key: 'Enter', shiftKey: true });
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(member.getAttribute('aria-selected')).toBe('false');
  });
});

// Браузер комнаты (страницы сервиса): глобус, пока агент работает в панели, и пауза у панели со страницами.
describe('RoomRow — отметки браузера хозяина', () => {
  const FRESH = NOW.getTime() - 1000;
  const STALE = NOW.getTime() - PAGE_LEASE_MS - 1;
  const panel = (patch: Partial<OwnerBrowser>): void =>
    useServicePages.setState({ panels: { [KEY]: { 'room:r-01': { paused: false, agentAt: null, pages: 1, ...patch } } } });
  const browsing = (): HTMLElement | null => header().querySelector<HTMLElement>('[data-agent-browsing]');
  const paused = (): HTMLElement | null => header().querySelector<HTMLElement>('[data-agents-paused]');

  afterEach(() => useServicePages.setState({ panels: {} }));

  it('свежий agentAt — глобус в шапке с подписью, паузы нет', () => {
    panel({ agentAt: FRESH });
    renderRow(fourAgents());
    const found = browsing();
    expect(found).not.toBeNull();
    expect(found?.getAttribute('role')).toBe('img');
    expect(found?.getAttribute('title')).toBe(S.sidebar.agentBrowsing);
    expect(found?.getAttribute('aria-label')).toBe('Agent is using the browser');
    expect(found?.querySelector('svg.lucide-globe')?.classList.contains('size-[11px]')).toBe(true);
    expect(found?.className).not.toContain('animate-pulse');
    expect(paused()).toBeNull();
  });

  it('agentAt за сроком аренды — отметки нет', () => {
    panel({ agentAt: STALE });
    renderRow(fourAgents());
    expect(browsing()).toBeNull();
    expect(paused()).toBeNull();
  });

  it('пауза со страницами — значок паузы, глобуса нет даже при свежем agentAt', () => {
    panel({ paused: true, agentAt: FRESH, pages: 2 });
    renderRow(fourAgents());
    expect(browsing()).toBeNull();
    const found = paused();
    expect(found).not.toBeNull();
    expect(found?.getAttribute('title')).toBe(S.sidebar.agentsPaused);
    expect(found?.getAttribute('aria-label')).toBe('Agents are paused in this browser');
    expect(found?.querySelector('svg.lucide-pause')?.classList.contains('size-[11px]')).toBe(true);
  });

  it('пауза без страниц и отсутствие панели — отметок нет', () => {
    panel({ paused: true, agentAt: FRESH, pages: 0 });
    renderRow(fourAgents());
    expect(browsing()).toBeNull();
    expect(paused()).toBeNull();
    cleanup();
    useServicePages.setState({ panels: {} });
    renderRow(fourAgents());
    expect(browsing()).toBeNull();
    expect(paused()).toBeNull();
  });

  it('панель сессии-участника строку комнаты не отмечает', () => {
    useServicePages.setState({ panels: { [KEY]: { 'session:s-01': { paused: true, agentAt: FRESH, pages: 1 } } } });
    renderRow(fourAgents());
    expect(browsing()).toBeNull();
    expect(paused()).toBeNull();
  });
});
