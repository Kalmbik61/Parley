/**
 * Тесты 4, 11, 12, 13 куска 3.3: строка сессии карточки. Тест 12 переехал сюда из
 * тестов прежнего дерева сессий (контракт перетаскивания 2.6), удалённого в 3.5.
 *
 * Облик Organic (спека окна 2026-09-29, 1.2): пилюля 26px, сдвиг 20 на уровень через marginLeft и отступ слева 8, зазор 6,
 * 12px; значок состояния 12, значок агента 13, слово состояния 11px строчными, ветка своего worktree —
 * значок GitBranch 11, время 10px шириной 22. Подкраска: `blocked` — `accent-200` (слово `accent-800`),
 * `unseen` — `accent-2-200` (слово `accent-2-800`), выбранная и hover — `text 9%`; закрытая — .5 при
 * правиле `dimmed.css`.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { DndContext, PointerSensor, useSensor, useSensors } from '@dnd-kit/core';
import type { Activity, AutoSleepReason, QueuedLaunch, SessionNeed, WorkSession } from '@parley/core';
import type { HostNotice, LiveMetrics, LiveTask, TerminalStatus } from '@parley/protocol';
import { setAppLocale } from '../../shared/app-locale.js';
import { PAGE_LEASE_MS } from '../../shared/browser-panels.js';
import { S } from '../../shared/strings.js';
import { useServicePages, type OwnerBrowser } from '../browser/panel/service-feed.js';
import { formatMetricsLine } from '../lib/metrics-line.js';
import { workKey } from '../lib/tree-order.js';
import { useHostStore } from '../store/host.js';
import { useNoticesStore } from '../store/notices.js';
import { useProvidersStore } from '../store/providers.js';
import { useUiStore } from '../store/ui.js';
import { createFakeBridge } from '../test-utils/fake-bridge.js';
import { makeActivity, makeNeed, makeSession } from '../test-utils/work-fixtures.js';
import { emptySelection, selectionId, useMultiSelectionStore } from './selection.js';
import { SessionRow } from './SessionRow.js';

// «Открыть» строку поповера агентов — переход окна (`chat/open-agent.ts`, свой тест): здесь важно лишь, что строка зовёт его.
const openAgentCard = vi.hoisted(() => vi.fn());
vi.mock('../chat/open-agent.js', () => ({ openAgentCard }));

// Места в правом сайдбаре нет — прежнее поведение (карточка в ленте); с местом строка ведёт в панель Agents (open-agents.test).
vi.mock('../shell/RightSidebar.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../shell/RightSidebar.js')>()),
  rightSidebarHasRoom: () => false,
}));

const PROJECT = '/tmp/proj';
const WORK = 'w-01';
const KEY = workKey(PROJECT, WORK);
const NOW = new Date('2026-09-27T10:00:00.000Z');
const BRIDGE = createFakeBridge();

function renderRow(
  session: WorkSession,
  options: {
    activity?: Activity | null;
    /** Время последнего события активности; по умолчанию 09:57. `null` — событий ещё не было. */
    lastEventAt?: string | null;
    draggable?: boolean;
    selected?: boolean;
    onOpen?: () => void;
    /** Слот цвета значка ветки (`sessionBranchColor`). */
    branchColor?: number | null;
    /** Чего ждёт сессия от человека (в записи активности); нужна и `activity`. */
    need?: SessionNeed;
    terminalStatus?: TerminalStatus | null;
  } = {},
) {
  const built =
    options.activity === undefined || options.activity === null
      ? null
      : makeActivity({ projectPath: PROJECT, workId: WORK, sessionId: session.id }, options.activity, {
          lastEventAt: options.lastEventAt ?? '2026-09-27T09:57:00.000Z',
          need: options.need ?? null,
        });
  const stamped =
    built !== null && options.lastEventAt === null
      ? { ...built, activity: { ...built.activity, lastEventAt: null } }
      : built;
  const activity = stamped === null || options.terminalStatus === undefined
    ? stamped : { ...stamped, terminalStatus: options.terminalStatus };
  return render(
    <SessionRow
      workKey={KEY}
      projectPath={PROJECT}
      workId={WORK}
      bridge={BRIDGE}
      session={session}
      depth={0}
      activity={activity}
      now={NOW}
      draggable={options.draggable ?? true}
      selected={options.selected ?? false}
      onOpen={options.onOpen ?? (() => {})}
      {...(options.branchColor === undefined ? {} : { branchColor: options.branchColor })}
    />,
  );
}

const row = (id = 's-01'): HTMLElement => {
  const element = document.querySelector<HTMLElement>(`[data-session-id="${id}"]`);
  if (element === null) throw new Error(`строки ${id} нет`);
  return element;
};

beforeEach(() => useNoticesStore.setState({ notices: [] }));
afterEach(cleanup);

describe('SessionRow — девять состояний таблицы 4.2 (тест 4)', () => {
  it.each([
    ['prepared', 'Preparing', 'Подготовка'],
    ['issued', 'Invited', 'Приглашён'],
    ['pending', 'Joined', 'Вошёл'],
    ['shared', 'In chat', 'В беседе'],
    ['revoked', 'Revoked', 'Отозван'],
    ['closed', 'Completed', 'Завершена'],
  ] as const)('G54 marks a %s guest with its state, filled only while in chat, muted once over', (state, en, ru) => {
    const session = makeSession('s-01', 'guest', { guest: { state } });
    for (const [locale, word, prefix] of [['en', en, 'Guest session'], ['ru', ru, 'Гостевая сессия']] as const) {
      setAppLocale(locale);
      const view = renderRow(session);
      const mark = screen.getByRole('img', { name: `${prefix} · ${word}` });
      expect(mark.textContent).toBe(word);
      expect(mark.getAttribute('title')).toBe(`${prefix} · ${word}`);
      expect(mark.querySelector('svg')?.getAttribute('fill')).toBe(state === 'shared' ? 'currentColor' : 'none');
      expect(mark.className.includes('var(--work-sidebar-muted-foreground)')).toBe(state === 'revoked' || state === 'closed');
      expect(view.container.querySelector('[data-guest-stripe]')?.className).toContain('bg-ai-action-accent');
      view.unmount();
    }
    setAppLocale('en');
  });

  it('G54 shows Preparing for a guest launch without guest state and nothing on an ordinary row', () => {
    const launch = renderRow(makeSession('s-01', 'guest', { guestLaunch: { copyId: 'copy', base: 'base' } }));
    expect(screen.getByRole('img', { name: 'Guest session · Preparing' })).toBeTruthy();
    launch.unmount();
    const plain = renderRow(makeSession('s-02', 'plain'));
    expect(plain.container.querySelector('[data-guest-mark], [data-guest-stripe]')).toBeNull();
  });
  const cases: Array<{ name: string; session: WorkSession; activity: Activity | null; state: string; lifecycle?: string; word: string }> = [
    { name: 'работает', session: makeSession('s-01', 'a'), activity: 'working', state: 'working', word: S.states.working },
    { name: 'ждёт тебя', session: makeSession('s-01', 'a'), activity: 'blocked', state: 'blocked', word: S.states.blocked },
    { name: 'не просмотрено', session: makeSession('s-01', 'a'), activity: 'unseen', state: 'unseen', word: S.states.unseen },
    { name: 'простаивает', session: makeSession('s-01', 'a'), activity: null, state: 'idle', word: S.states.idle },
    { name: 'ожидает запуска', session: makeSession('s-01', 'a', { lifecycle: 'pending' }), activity: null, state: 'pending', word: S.states.pending },
    { name: 'спит', session: makeSession('s-01', 'a', { lifecycle: 'sleeping' }), activity: null, state: '💤', word: S.states.asleep },
    { name: 'закрыта', session: makeSession('s-01', 'a', { lifecycle: 'closed' }), activity: null, state: 'exited', lifecycle: 'closed', word: S.states.closed },
    { name: 'готово', session: makeSession('s-01', 'a', { lifecycle: 'sleeping', result: 'done' }), activity: null, state: '💤', word: S.states.done },
    { name: 'сбой', session: makeSession('s-01', 'a', { lifecycle: 'sleeping', result: 'failed' }), activity: null, state: '💤', word: S.states.failed },
  ];

  for (const c of cases) {
    it(`${c.name}: значок ${c.state} и слово «${c.word}»`, () => {
      renderRow(c.session, { activity: c.activity });
      // Спящая сессия — 💤 вместо значка; итог (done, failed) остаётся словом.
      if (c.state === '💤') {
        expect(row().querySelector('[data-sleeping]')?.textContent).toBe('💤');
        expect(row().querySelector('[data-testid="agent-state-dot"]')).toBeNull();
        expect(row().textContent).toContain(c.word);
        return;
      }
      const dot = row().querySelector('[data-testid="agent-state-dot"]');
      expect(dot?.getAttribute('data-state')).toBe(c.state);
      if (c.lifecycle !== undefined) expect(dot?.getAttribute('data-lifecycle')).toBe(c.lifecycle);
      expect(row().textContent).toContain(c.word);
    });
  }

  it('девять пар (значок, слово) различны', () => {
    const pairs = new Set(cases.map((c) => `${c.state}/${c.lifecycle ?? ''}/${c.word}`));
    expect(pairs.size).toBe(9);
  });

  it('живая сессия с итогом report(done) и activity working — значок working и слово «working», не done', () => {
    renderRow(makeSession('s-01', 'a', { result: 'done' }), { activity: 'working' });
    expect(row().querySelector('[data-testid="agent-state-dot"]')?.getAttribute('data-state')).toBe('working');
    expect(row().textContent).toContain(S.states.working);
  });

  // Ревью M12: закрытая строка приглушена data-dimmed (styles/dimmed.css), а не opacity-50 —
  // та опускала текст строки ниже 4.5:1. Значение `row` — значки .5 (у done-карточки .6).
  it('закрытая строка — data-dimmed="row" без opacity, открытая — без приглушения', () => {
    renderRow(makeSession('s-01', 'a', { lifecycle: 'closed' }));
    expect(row().hasAttribute('data-dimmed')).toBe(true);
    expect(row().getAttribute('data-dimmed')).toBe('row');
    expect(row().className).not.toMatch(/opacity-/);
    cleanup();
    renderRow(makeSession('s-01', 'a'));
    expect(row().hasAttribute('data-dimmed')).toBe(false);
  });

  it('GitBranch 11px только у сессии со своим worktree, тултип «Own worktree · ветка ← база»', () => {
    renderRow(makeSession('s-01', 'a'));
    expect(row().querySelector('[data-worktree]')).toBeNull();
    cleanup();
    renderRow(makeSession('s-01', 'a', { worktree: { path: '/tmp/wt', branch: 'harnas/s-01', base: 'main', createdAt: null } }));
    const branch = row().querySelector('[data-worktree]');
    expect(branch?.getAttribute('title')).toBe('Own worktree · harnas/s-01 ← main');
    expect(branch?.querySelector('svg.lucide-git-branch')?.classList.contains('size-[11px]')).toBe(true);
    expect(row().textContent).not.toContain('⎇');
  });

  it('цвет значка ветки: слот 2 — класс text-branch-3 и data-branch-color="3"; без пропса — вторичный цвет и без атрибута', () => {
    const worktree = { path: '/tmp/wt', branch: 'harnas/s-01', base: 'main', createdAt: null };
    renderRow(makeSession('s-01', 'a', { worktree }), { branchColor: 2 });
    const colored = row().querySelector('[data-worktree]');
    expect(colored?.className).toContain('text-branch-3');
    expect(colored?.className).not.toContain('text-work-sidebar-muted-foreground');
    expect(colored?.getAttribute('data-branch-color')).toBe('3');
    cleanup();
    renderRow(makeSession('s-01', 'a', { worktree }));
    const plain = row().querySelector('[data-worktree]');
    expect(plain?.hasAttribute('data-branch-color')).toBe(false);
    expect(plain?.className).toContain('text-work-sidebar-muted-foreground');
    expect(plain?.className).not.toContain('text-branch-');
    cleanup();
    renderRow(makeSession('s-01', 'a', { worktree }), { branchColor: null });
    expect(row().querySelector('[data-worktree]')?.hasAttribute('data-branch-color')).toBe(false);
  });

  it('подкраска: needs-you — accent-200 (слово accent-800), unseen — accent-2-200 (слово accent-2-800), у работающей — нет; на строке data-session-id', () => {
    renderRow(makeSession('s-01', 'a'), { activity: 'blocked' });
    expect(row().className).toContain('bg-accent-200');
    expect(row().className).toContain('hover:bg-accent-200');
    expect(row().className).not.toContain('amber');
    expect(screen.getByText(S.states.blocked).className).toContain('text-accent-800');
    cleanup();
    renderRow(makeSession('s-01', 'a'), { activity: 'unseen' });
    expect(row().className).toContain('bg-accent-2-200');
    expect(row().className).toContain('hover:bg-accent-2-200');
    expect(screen.getByText(S.states.unseen).className).toContain('text-accent-2-800');
    cleanup();
    renderRow(makeSession('s-01', 'a'), { activity: 'working' });
    expect(row().className).not.toMatch(/bg-accent(-2)?-200/);
    expect(screen.getByText(S.states.working).className).toContain('text-work-sidebar-muted-foreground');
    expect(row().getAttribute('data-session-id')).toBe('s-01');
  });

  it('пилюля 26px, 12px, зазор 6; выбранная и hover — text 9%, выбранная — вес 700; подкраска бьёт выбранную', () => {
    renderRow(makeSession('s-01', 'исполнитель'));
    expect(row().className).toMatch(/\bh-\[26px\]/);
    expect(row().className).toMatch(/\brounded-full\b/);
    expect(row().className).toMatch(/\bgap-1\.5\b/);
    expect(row().className).toMatch(/\btext-xs\b/);
    expect(row().className).toContain('hover:bg-work-sidebar-accent');
    expect(screen.getByText('S01 исполнитель').className).not.toContain('font-bold');
    cleanup();
    renderRow(makeSession('s-01', 'исполнитель'), { selected: true });
    expect(row().className).toMatch(/\bbg-work-sidebar-accent\b/);
    expect(screen.getByText('S01 исполнитель').className).toContain('font-bold');
    cleanup();
    renderRow(makeSession('s-01', 'исполнитель'), { selected: true, activity: 'blocked' });
    expect(row().className).toContain('bg-accent-200');
    expect(row().className).not.toMatch(/\bbg-work-sidebar-accent\b/);
  });

  // Правки ревью куска 2: в приглушённом поддереве (done-карточка, закрытая строка) основной цвет сайдбара уже
  // равен вторичному, поэтому подмена «вторичный := основной» на hover ничего не меняла и текст оставался
  // `neutral-700` на заливке hover (3.86:1 в светлой). Строка на hover задаёт оба цвета явно — основным текстом.
  // Закрытая строка несёт `data-dimmed` сама: там неслойное правило `dimmed.css` бьёт утилиту по основному
  // цвету, и он сводится к вторичному, а вторичный на hover — основной текст (цепочка без петли).
  it('hover: основной и вторичный цвет строки — явно --color-text (в приглушённом поддереве подмена одной другой не работает)', () => {
    renderRow(makeSession('s-01', 'a'));
    expect(row().className).toContain('hover:[--work-sidebar-foreground:var(--color-text)]');
    expect(row().className).toContain('hover:[--work-sidebar-muted-foreground:var(--color-text)]');
    expect(row().className).not.toContain('hover:[--work-sidebar-muted-foreground:var(--work-sidebar-foreground)]');
  });

  it('значок состояния 12, значок агента 13, время 10px шириной 22, слово 11px', () => {
    renderRow(makeSession('s-01', 'a'), { activity: 'working' });
    expect(row().querySelector('[data-testid="agent-state-dot"]')?.classList.contains('size-3')).toBe(true);
    expect(row().querySelector('img')?.getAttribute('width')).toBe('13');
    const time = screen.getByText('3m');
    expect(time.className).toContain('w-[22px]');
    expect(time.className).toContain('text-[10px]');
    expect(time.className).toContain('text-right');
    expect(screen.getByText(S.states.working).className).toContain('text-[11px]');
  });

  it('уровень сдвигает строку через marginLeft на 20, отступ слева всегда 8: заливка начинается после изгиба линии дерева', () => {
    render(
      <SessionRow workKey={KEY} projectPath={PROJECT} workId={WORK} bridge={BRIDGE} session={makeSession('s-02', 'b')} depth={2} activity={null} now={NOW} draggable selected={false} onOpen={() => {}} />,
    );
    expect(row('s-02').style.marginLeft).toBe('40px');
    expect(row('s-02').style.paddingLeft).toBe('8px');
    cleanup();
    renderRow(makeSession('s-01', 'a'));
    expect(row('s-01').style.marginLeft).toBe('0px');
    expect(row('s-01').style.paddingLeft).toBe('8px');
  });

  it('линии дерева: метки рисуются внутри строки, по оси значка родителя, без событий указателя; без меток спанов нет', () => {
    renderRow(makeSession('s-01', 'a'));
    expect(row().querySelector('[data-tree-guide]')).toBeNull();
    cleanup();
    render(
      <SessionRow
        workKey={KEY}
        projectPath={PROJECT}
        workId={WORK}
        bridge={BRIDGE}
        session={makeSession('s-03', 'c', { parent: 's-01' })}
        depth={1}
        activity={null}
        now={NOW}
        draggable
        selected={false}
        onOpen={() => {}}
        guides={[
          { kind: 'elbow', column: 0 },
          { kind: 'pass', column: 0 },
        ]}
      />,
    );
    const elbow = row('s-03').querySelector<HTMLElement>('[data-tree-guide="elbow"]') as HTMLElement;
    // Ось родителя — 14 от края блока, строка сдвинута на 20: ось на 6 левее края строки, угол длиной 6 до края заливки.
    expect(elbow.style.left).toBe('-6px');
    expect(elbow.style.width).toBe('6px');
    expect(elbow.style.height).toBe('13px');
    expect(elbow.getAttribute('aria-hidden')).toBe('true');
    expect(elbow.className).toContain('pointer-events-none');
    expect(elbow.className).toContain('absolute');
    expect(row('s-03').className).toMatch(/\brelative\b/);
    const pass = row('s-03').querySelector<HTMLElement>('[data-tree-guide="pass"]') as HTMLElement;
    expect(pass.style.left).toBe('-6px');
    expect(pass.style.top).toBe('0px');
    expect(pass.style.bottom).toBe('-1px');
  });

  it('длинная метка (40 знаков) не выталкивает слово и время: метка сжимается многоточием, но не уже 5ch (номер S01…)', () => {
    const label = 'я'.repeat(40);
    renderRow(makeSession('s-01', label), { activity: 'working' });
    const name = screen.getByText(`S01 ${label}`);
    // Не `min-w-0`: рядом с чипом роли название схлопывалось в ноль (жалоба 2026-10-07) — теперь первым сжимается чип.
    expect(name.className).toContain('min-w-[5ch]');
    expect(name.className).not.toMatch(/\bmin-w-0\b/);
    expect(name.className).toContain('flex-1');
    expect(name.className).toContain('truncate');
    expect(screen.getByText(S.states.working).className).toContain('shrink-0');
    expect(screen.getByText('3m').className).toContain('shrink-0');
  });

  it('подпись S01 и время последнего события; клик зовёт onOpen', () => {
    const onOpen = vi.fn();
    renderRow(makeSession('s-01', 'исполнитель'), { activity: 'working', onOpen });
    expect(row().textContent).toContain('S01 исполнитель');
    expect(row().textContent).toContain('3m');
    fireEvent.click(row());
    expect(onOpen).toHaveBeenCalledTimes(1);
  });
});

// Кусок 5 плана «Organic», спека окна 2026-09-29, 1.2: участник развёрнутой комнаты — та же строка, но с отступом слева
// 18 и без правого поля (его даёт строка комнаты), а у ведущего после названия `★`.
describe('SessionRow — участник комнаты (кусок 5)', () => {
  const inRoom = (session: WorkSession, lead: boolean) =>
    render(
      <SessionRow workKey={KEY} projectPath={PROJECT} workId={WORK} bridge={BRIDGE} session={session} depth={3} activity={null} now={NOW} draggable selected={false} onOpen={() => {}} inRoom lead={lead} />,
    );

  it('отступ слева 18 (глубина не в счёт), без marginLeft, правое поле 0; обычная строка держит marginLeft 20·depth, 8 и 6', () => {
    inRoom(makeSession('s-01', 'a'), false);
    expect(row().style.paddingLeft).toBe('18px');
    expect(row().style.marginLeft).toBe('');
    expect(row().className).toMatch(/\bpr-0\b/);
    expect(row().className).not.toMatch(/\bpr-1\.5\b/);
    expect(row().className).toMatch(/\bh-\[26px\]/);
    cleanup();
    renderRow(makeSession('s-01', 'a'));
    expect(row().style.paddingLeft).toBe('8px');
    expect(row().className).toMatch(/\bpr-1\.5\b/);
  });

  it('★ у ведущего: после названия и перед словом состояния, 11px, accent-700, тултип «Lead»; у прочих её нет', () => {
    inRoom(makeSession('s-01', 'исполнитель'), true);
    const star = row().querySelector<HTMLElement>('[data-lead]') as HTMLElement;
    expect(star.textContent).toBe('★');
    expect(star.getAttribute('title')).toBe('Lead');
    expect(star.className).toContain('text-[11px]');
    expect(star.className).toContain('text-accent-700');
    expect(star.className).toContain('shrink-0');
    const label = screen.getByText('S01 исполнитель');
    expect(label.compareDocumentPosition(star) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
    expect(star.compareDocumentPosition(screen.getByText(S.states.idle)) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
    cleanup();
    inRoom(makeSession('s-01', 'исполнитель'), false);
    expect(row().querySelector('[data-lead]')).toBeNull();
  });

  it('времени последнего события у участника нет (жалоба 2026-10-07: у ведущего с ролью оно выходило за рамку комнаты); у обычной строки есть', () => {
    const session = makeSession('s-01', 'исполнитель');
    const activity = makeActivity({ projectPath: PROJECT, workId: WORK, sessionId: session.id }, 'working', {
      lastEventAt: '2026-09-27T09:57:00.000Z',
    });
    render(
      <SessionRow workKey={KEY} projectPath={PROJECT} workId={WORK} bridge={BRIDGE} session={session} depth={3} activity={activity} now={NOW} draggable selected={false} onOpen={() => {}} inRoom lead />,
    );
    expect(row().textContent).not.toContain('3m');
    cleanup();
    renderRow(session, { activity: 'working' });
    expect(row().textContent).toContain('3m');
  });

  it('обычная строка сессии звезды не знает: lead без комнаты не рисуется, если его не просили', () => {
    renderRow(makeSession('s-01', 'a'));
    expect(row().querySelector('[data-lead]')).toBeNull();
  });
});

describe('SessionRow — пометка trust-wait (тест 11)', () => {
  it('host.notice trust-wait по ref строки — ⚠ с тултипом; у строки другой сессии пометки нет', () => {
    const notice: HostNotice = {
      kind: 'trust-wait',
      text: 'молчит',
      ref: { projectPath: PROJECT, workId: WORK, sessionId: 's-01' },
    } as HostNotice;
    useNoticesStore.setState({ notices: [notice] });

    renderRow(makeSession('s-01', 'a'));
    renderRow(makeSession('s-02', 'b'));
    expect(row('s-01').querySelector(`[title="${S.sidebar.trustWaitTooltip}"]`)?.textContent).toBe('⚠');
    expect(row('s-02').querySelector(`[title="${S.sidebar.trustWaitTooltip}"]`)).toBeNull();
  });
});

describe('SessionRow — пометка startup-wait (Codex на экране старта)', () => {
  it('host.notice startup-wait по ref строки — ⚠ со своим тултипом про вход и доверие; у другой сессии нет', () => {
    const notice: HostNotice = {
      kind: 'startup-wait',
      text: 'ждёт входа',
      ref: { projectPath: PROJECT, workId: WORK, sessionId: 's-01' },
    } as HostNotice;
    useNoticesStore.setState({ notices: [notice] });

    renderRow(makeSession('s-01', 'a'));
    renderRow(makeSession('s-02', 'b'));
    expect(row('s-01').querySelector(`[title="${S.sidebar.startupWaitTooltip}"]`)?.textContent).toBe('⚠');
    expect(row('s-01').querySelector(`[title="${S.sidebar.trustWaitTooltip}"]`)).toBeNull();
    expect(row('s-02').querySelector(`[title="${S.sidebar.startupWaitTooltip}"]`)).toBeNull();
  });

  it('тултип на английском, без кириллицы', () => {
    expect(S.sidebar.startupWaitTooltip).not.toMatch(/[а-яё]/i);
  });

  const startupNotice = (at: string): HostNotice =>
    ({
      kind: 'startup-wait',
      text: 'ждёт входа',
      ref: { projectPath: PROJECT, workId: WORK, sessionId: 's-01' },
      at,
    }) as HostNotice;
  const mark = (): Element | null => row('s-01').querySelector(`[title="${S.sidebar.startupWaitTooltip}"]`);

  it('Codex дошёл до Ready или Working после уведомления — ⚠ снимается, хотя уведомление ещё в буфере', () => {
    // Хост знает состояние Codex: известный сигнал позже уведомления (у него время синтетического «нужен ты»)
    // значит, что экран старта пройден. Подсказка «may need sign-in» рядом с работающей сессией — ложная.
    useNoticesStore.setState({ notices: [startupNotice('2026-09-27T09:50:00.000Z')] });
    renderRow(makeSession('s-01', 'a'), { activity: 'working' });
    expect(mark()).toBeNull();
    cleanup();
    renderRow(makeSession('s-01', 'a'), { activity: 'idle' });
    expect(mark()).toBeNull();
  });

  it('сессия всё ещё на экране старта — ⚠ стоит: последнее событие — то самое «нужен ты» со временем уведомления', () => {
    const at = '2026-09-27T09:57:00.000Z';
    useNoticesStore.setState({ notices: [startupNotice(at)] });
    renderRow(makeSession('s-01', 'a'), { activity: 'blocked', lastEventAt: at });
    expect(mark()?.textContent).toBe('⚠');
  });

  it('уведомление свежее последнего события или у уведомления нет времени — ⚠ стоит', () => {
    useNoticesStore.setState({ notices: [startupNotice('2026-09-27T09:58:00.000Z')] });
    renderRow(makeSession('s-01', 'a'), { activity: 'blocked' });
    expect(mark()?.textContent).toBe('⚠');
    cleanup();

    useNoticesStore.setState({ notices: [{ ...startupNotice(''), at: undefined } as unknown as HostNotice] });
    renderRow(makeSession('s-01', 'a'), { activity: 'working' });
    expect(mark()?.textContent).toBe('⚠');
  });

  it('событий у сессии ещё нет (`lastEventAt` — null) — ⚠ стоит', () => {
    useNoticesStore.setState({ notices: [startupNotice('2026-09-27T09:50:00.000Z')] });
    renderRow(makeSession('s-01', 'a'), { activity: 'idle', lastEventAt: null });
    expect(mark()?.textContent).toBe('⚠');
  });

  it('trust-wait состояния не знает — снимается, как и раньше, только уходом уведомления из буфера', () => {
    const notice = {
      kind: 'trust-wait',
      text: 'молчит',
      ref: { projectPath: PROJECT, workId: WORK, sessionId: 's-01' },
      at: '2026-09-27T09:50:00.000Z',
    } as HostNotice;
    useNoticesStore.setState({ notices: [notice] });
    renderRow(makeSession('s-01', 'a'), { activity: 'working' });
    expect(row('s-01').querySelector(`[title="${S.sidebar.trustWaitTooltip}"]`)?.textContent).toBe('⚠');
  });
});

describe('SessionRow — контракт перетаскивания (тест 12)', () => {
  it('у строки неактивной работы нет data-draggable и курсор not-allowed, у активной — есть; HTML5 draggable нет; у выбранной — data-selected', () => {
    renderRow(makeSession('s-01', 'a'), { draggable: false });
    expect(row().hasAttribute('data-draggable')).toBe(false);
    expect(row().className).toContain('cursor-not-allowed');
    expect(row().getAttribute('draggable')).toBeNull();
    expect(row().getAttribute('data-selected')).toBe('false');
    cleanup();

    renderRow(makeSession('s-01', 'a'), { draggable: true, selected: true });
    expect(row().hasAttribute('data-draggable')).toBe(true);
    expect(row().className).not.toContain('cursor-not-allowed');
    expect(row().getAttribute('draggable')).toBeNull();
    expect(row().getAttribute('data-selected')).toBe('true');
  });
});

describe('SessionRow — тултип (тест 13)', () => {
  it('задача (первые 300 символов), summary, слово итога, модель и строка метрик', async () => {
    const task = 'x'.repeat(320);
    const session = makeSession('s-01', 'a', { task, summary: 'Сделал ревью', result: 'done' });
    const metrics = { tokensIn: 1200, tokensOut: 300, durationMs: 65_000, unread: 0, subagents: 0, model: 'claude-opus' };
    render(
      <SessionRow
        workKey={KEY}
        projectPath={PROJECT}
        workId={WORK}
        bridge={BRIDGE}
        session={session}
        depth={0}
        activity={makeActivity({ projectPath: PROJECT, workId: WORK, sessionId: 's-01' }, 'idle', { metrics })}
        now={NOW}
        draggable
        selected={false}
        onOpen={() => {}}
      />,
    );
    act(() => row().focus());
    const tooltip = await waitFor(() => {
      const element = document.querySelector<HTMLElement>('[data-session-tooltip]');
      if (element === null) throw new Error('тултипа нет');
      return element;
    });
    const text = tooltip.textContent ?? '';
    expect(text).toContain(`${'x'.repeat(300)}…`);
    expect(text).not.toContain('x'.repeat(301));
    expect(text).toContain('Сделал ревью');
    expect(text).toContain(S.states.done);
    expect(text).toContain('claude-opus');
    expect(text).toContain(formatMetricsLine(metrics));
    expect(screen.getAllByText('claude-opus').length).toBeGreaterThan(0);
  });
});

// Спека застрявших 7.3: слово причины вместо слова состояния, подсказка — обрамление и `detail`.
describe('SessionRow — причина «нужен ты»', () => {
  const REF = { projectPath: PROJECT, workId: WORK, sessionId: 's-01' };
  // «Сейчас» окна — 10:00Z, пояс машины любой: сброс строится из частей локальной даты относительно NOW.
  const at = (dayShift: number, hour: number, minute: number): string =>
    new Date(NOW.getFullYear(), NOW.getMonth(), NOW.getDate() + dayShift, hour, minute).toISOString();
  const renderNeed = (need: SessionNeed, activity: Activity = 'unseen', session = makeSession('s-01', 'исполнитель')) =>
    render(
      <SessionRow
        workKey={KEY}
        projectPath={PROJECT}
        workId={WORK}
        bridge={BRIDGE}
        session={session}
        depth={0}
        activity={makeActivity(REF, activity, { need })}
        now={NOW}
        draggable
        selected={false}
        onOpen={() => {}}
      />,
    );

  it('слово причины вместо слова состояния; строка подкрашена как «нужен ты»', () => {
    renderNeed(makeNeed('approval', { detail: 'Bash: npm test' }));
    const word = screen.getByText('approval');
    expect(word.className).toContain('text-accent-800');
    expect(row().className).toContain('bg-accent-200');
    expect(row().textContent).not.toContain(S.states.unseen);
  });

  it('лимит: limit · время, после сброса — limit · reset, без времени — limit', () => {
    const view = renderNeed(makeNeed('limit', { resetsAt: at(1, 3, 5) }));
    expect(screen.getByText(/^limit · .*03:05$/)).toBeTruthy();
    view.unmount();
    const past = renderNeed(makeNeed('limit', { resetsAt: at(-1, 19, 27) }));
    expect(screen.getByText('limit · reset')).toBeTruthy();
    past.unmount();
    renderNeed(makeNeed('limit'));
    expect(screen.getByText('limit')).toBeTruthy();
  });

  it('startup — starting, вход — sign-in', () => {
    const view = renderNeed(makeNeed('startup'));
    expect(screen.getByText('starting')).toBeTruthy();
    view.unmount();
    renderNeed(makeNeed('sign-in', { account: 'account' }));
    expect(screen.getByText('sign-in')).toBeTruthy();
  });

  it('тултип строки: обрамление и detail', async () => {
    renderNeed(makeNeed('question', { detail: 'Which branch?' }));
    act(() => row().focus());
    const tooltip = await waitFor(() => {
      const element = document.querySelector<HTMLElement>('[data-session-tooltip]');
      if (element === null) throw new Error('тултипа нет');
      return element;
    });
    expect(tooltip.textContent).toContain('Has a question: Which branch?');
  });

  it('точка живой сессии с need — blocked, хотя ход закончен (unseen/idle); итоговое ревью, находка 1', () => {
    const dot = (): string | null => row().querySelector('[data-testid="agent-state-dot"]')?.getAttribute('data-state') ?? null;
    const view = renderNeed(makeNeed('limit'), 'unseen');
    expect(dot()).toBe('blocked');
    view.unmount();
    renderNeed(makeNeed('sign-in', { account: 'auth' }), 'idle');
    expect(dot()).toBe('blocked');
  });

  it('спящая сессия с остатком need: 💤, а не blocked', () => {
    renderNeed(makeNeed('limit'), 'idle', makeSession('s-01', 'a', { lifecycle: 'sleeping' }));
    expect(row().querySelector('[data-sleeping]')).not.toBeNull();
    expect(row().querySelector('[data-testid="agent-state-dot"]')).toBeNull();
  });

  it('спящая сессия с остатком need в записи активности — слово состояния, не причина', () => {
    renderNeed(makeNeed('limit'), 'idle', makeSession('s-01', 'a', { lifecycle: 'sleeping' }));
    expect(screen.getByText(S.states.asleep)).toBeTruthy();
    expect(screen.queryByText('limit')).toBeNull();
  });

  // 800×500: ярлык в 80 знаков и самое длинное слово причины — слово остаётся целым, сжимается ярлык.
  it('ярлык в 80 знаков и «limit · Oct 14, 19:27»: ярлык сжимается многоточием, слово и время не сжимаются', () => {
    const label = 'я'.repeat(80);
    renderNeed(makeNeed('limit', { resetsAt: at(1, 19, 27) }), 'unseen', makeSession('s-01', label));
    const name = screen.getByText(`S01 ${label}`);
    expect(name.className).toContain('min-w-[5ch]');
    expect(name.className).toContain('flex-1');
    expect(name.className).toContain('truncate');
    expect(screen.getByText(/^limit · .*19:27$/).className).toContain('shrink-0');
    expect(row().className).toContain('min-w-0');
  });
});

/** Как в окне: один `DndContext` с порогом 4 px (`AppShell.tsx`) и строки активной работы. */
function DndRows({ sessions }: { sessions: WorkSession[] }): JSX.Element {
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }));
  return (
    <DndContext sensors={sensors}>
      {sessions.map((session) => (
        <SessionRow
          key={session.id}
          workKey={KEY}
          projectPath={PROJECT}
          workId={WORK}
          bridge={BRIDGE}
          session={session}
          depth={0}
          activity={null}
          now={NOW}
          draggable
          selected={false}
          onOpen={() => {}}
        />
      ))}
    </DndContext>
  );
}

const tooltipText = (): string | null => document.querySelector('[data-session-tooltip]')?.textContent ?? null;
const pause = (ms: number): Promise<void> => act(() => new Promise((resolve) => setTimeout(resolve, ms)));

describe('SessionRow — метка новой сессии (спека архива комнат, часть 2, 13)', () => {
  it('метка-страж core в старой карте показывается именем по номеру сессии, обычная — как была', () => {
    renderRow(makeSession('s-01', 'new session'));
    expect(row('s-01').textContent).toContain('S01 Ralph');
    expect(row('s-01').textContent).not.toContain('new session');
    expect(row('s-01').textContent).not.toContain('New session');
    cleanup();
    renderRow(makeSession('s-18', 'new session'));
    expect(row('s-18').textContent).toContain('S18 Nina');
    cleanup();
    // Карта старой сборки хранит метку по-русски — строка та же.
    renderRow(makeSession('s-01', 'новая сессия'));
    expect(row('s-01').textContent).toContain('S01 Ralph');
    expect(row('s-01').textContent).not.toContain('новая сессия');
    cleanup();
    renderRow(makeSession('s-02', 'исполнитель'));
    expect(row('s-02').textContent).toContain('S02 исполнитель');
  });
});

// Агенту комнаты пришли письма: название сессии прежнее, рядом мигает значок письма, пока агент их не прочёл.
describe('SessionRow — доступ по ссылке', () => {
  it('у открытой по ссылке сессии значок, у остальных его нет', () => {
    const shared = renderRow(makeSession('s-01', 'S01', { shared: true }));
    expect(shared.getByRole('img', { name: 'Shared by link' })).toBeTruthy();
    cleanup();
    expect(renderRow(makeSession('s-02', 'S02')).container.querySelector('[data-shared]')).toBeNull();
  });
});

describe('SessionRow — значок новых писем агента', () => {
  const REF = { projectPath: PROJECT, workId: WORK, sessionId: 's-01' };
  const metricsOf = (unread: number): LiveMetrics => ({ tokensIn: 1, tokensOut: 1, durationMs: null, unread, subagents: 0, model: null });
  const rowWith = (metrics: LiveMetrics | null, session = makeSession('s-01', 'new session')): JSX.Element => (
    <SessionRow
      workKey={KEY}
      projectPath={PROJECT}
      workId={WORK}
      bridge={BRIDGE}
      session={session}
      depth={0}
      activity={makeActivity(REF, 'idle', { metrics })}
      now={NOW}
      draggable
      selected={false}
      onOpen={() => {}}
    />
  );
  const marker = (): HTMLElement | null => row().querySelector<HTMLElement>('[data-agent-unread]');

  it('unread > 0 — мигающий значок «Has new messages» после названия; название прежнее', () => {
    render(rowWith(metricsOf(2)));
    const found = marker();
    expect(found).not.toBeNull();
    expect(found?.getAttribute('title')).toBe(S.sidebar.agentUnread);
    expect(found?.getAttribute('aria-label')).toBe('Has new messages');
    expect(found?.querySelector('svg.lucide-mail')?.classList.contains('size-[11px]')).toBe(true);
    // Мигает, но не под `prefers-reduced-motion`; не сжимается — сжимается название.
    expect(found?.className).toContain('animate-pulse');
    expect(found?.className).toContain('motion-reduce:animate-none');
    expect(found?.className).toContain('shrink-0');
    expect(found?.className).toContain('text-accent-700');
    expect(screen.getByText('S01 Ralph').className).toContain('truncate');
    expect(row().textContent).not.toContain('New messages');
  });

  it('писем нет, метрик ещё нет — значка нет', () => {
    render(rowWith(metricsOf(0)));
    expect(marker()).toBeNull();
    cleanup();
    render(rowWith(null));
    expect(marker()).toBeNull();
  });

  it('агент прочёл письма — значок ушёл, название то же', () => {
    const view = render(rowWith(metricsOf(1), makeSession('s-01', 'ревьюер')));
    expect(marker()).not.toBeNull();
    view.rerender(rowWith(metricsOf(0), makeSession('s-01', 'ревьюер')));
    expect(marker()).toBeNull();
    expect(row().textContent).toContain('S01 ревьюер');
  });

  it('спящей и ожидающей запуска письма ждут — значок есть; закрытой не доставляются — значка нет', () => {
    for (const lifecycle of ['sleeping', 'pending'] as const) {
      render(rowWith(metricsOf(1), makeSession('s-01', 'a', { lifecycle })));
      expect(marker(), lifecycle).not.toBeNull();
      cleanup();
    }
    render(rowWith(metricsOf(1), makeSession('s-01', 'a', { lifecycle: 'closed' })));
    expect(marker()).toBeNull();
  });

  it('участник развёрнутой комнаты — та же строка, тот же значок', () => {
    render(
      <SessionRow
        workKey={KEY}
        projectPath={PROJECT}
        workId={WORK}
        bridge={BRIDGE}
        session={makeSession('s-01', 'new session')}
        depth={0}
        activity={makeActivity(REF, 'working', { metrics: metricsOf(1) })}
        now={NOW}
        draggable
        selected={false}
        onOpen={() => {}}
        inRoom
      />,
    );
    expect(marker()).not.toBeNull();
  });
});

describe('SessionRow — тултип и перетаскивание (раунд исправлений 1 куска 3.3, ревью B)', () => {
  it('во время перетаскивания тултип закрыт, после броска у перетащенной не открывается, наведение на соседнюю — её задача', async () => {
    render(<DndRows sessions={[makeSession('s-02', 'implementer', { task: 'implementer task' }), makeSession('s-03', 'reviewer', { task: 'reviewer task' })]} />);
    const s03 = row('s-03');

    // Браузер фокусирует строку (tabIndex=0) по pointerdown — Radix открывает тултип по фокусу.
    act(() => s03.focus());
    await waitFor(() => expect(tooltipText()).toContain('reviewer task'));

    fireEvent.pointerDown(s03, { isPrimary: true, button: 0, clientX: 10, clientY: 10 });
    fireEvent.pointerMove(document, { isPrimary: true, clientX: 30, clientY: 10 });
    await pause(0);
    expect(tooltipText()).toBeNull();
    expect(document.activeElement).not.toBe(s03);

    fireEvent.pointerUp(document, { isPrimary: true, clientX: 30, clientY: 10 });
    await pause(700);
    expect(tooltipText()).toBeNull();

    // jsdom не считает :hover, а тултип открывается только под указателем (раунд исправлений 2).
    const s02 = row('s-02');
    const matches = Element.prototype.matches;
    const hover = vi.spyOn(Element.prototype, 'matches').mockImplementation(function (this: Element, selector: string) {
      return selector === ':hover' ? this === s02 : matches.call(this, selector);
    });
    fireEvent.pointerEnter(s02, { pointerType: 'mouse' });
    await waitFor(() => expect(tooltipText()).toContain('implementer task'));
    hover.mockRestore();
    expect(tooltipText()).not.toContain('reviewer task');
    expect(document.querySelectorAll('[data-session-tooltip]')).toHaveLength(1);
  });
});

describe('SessionRow — таймер открытия тултипа и перетаскивание (раунд исправлений 2 куска 3.3)', () => {
  // jsdom не считает :hover — строка «под указателем» задаётся тестом.
  let hovered: Element | null = null;
  beforeEach(() => {
    hovered = null;
    const original = Element.prototype.matches;
    vi.spyOn(Element.prototype, 'matches').mockImplementation(function (this: Element, selector: string) {
      return selector === ':hover' ? this === hovered : original.call(this, selector);
    });
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
  const advance = (ms: number): void => act(() => void vi.advanceTimersByTime(ms));
  const enter = (element: HTMLElement): void => {
    hovered = element;
    fireEvent.pointerEnter(element, { pointerType: 'mouse' });
  };

  it('таймер наведения S03, запущенный до порога перетаскивания, не открывает её тултип поверх S02', () => {
    render(<DndRows sessions={[makeSession('s-02', 'implementer', { task: 'implementer task' }), makeSession('s-03', 'reviewer', { task: 'reviewer task' })]} />);
    const s03 = row('s-03');

    enter(s03);
    advance(200);
    fireEvent.pointerDown(s03, { isPrimary: true, button: 0, clientX: 10, clientY: 10 });
    fireEvent.pointerMove(document, { isPrimary: true, clientX: 10, clientY: 40 });
    advance(100);
    // pointerleave у S03 в окне не приходит (захват указателя @dnd-kit) — здесь его тоже нет.
    fireEvent.pointerUp(document, { isPrimary: true, clientX: 10, clientY: 40 });
    enter(row('s-02'));

    advance(300); // таймер S03 истёк (600 мс от её наведения)
    expect(tooltipText()).toBeNull();
    advance(300); // таймер S02
    expect(tooltipText()).toContain('implementer task');
    expect(tooltipText()).not.toContain('reviewer task');
    expect(document.querySelectorAll('[data-session-tooltip]')).toHaveLength(1);
  });

  it('обычное наведение без перетаскивания открывает свой тултип после openDelay', () => {
    render(<DndRows sessions={[makeSession('s-02', 'implementer', { task: 'implementer task' }), makeSession('s-03', 'reviewer', { task: 'reviewer task' })]} />);
    enter(row('s-03'));
    advance(599);
    expect(tooltipText()).toBeNull();
    advance(1);
    expect(tooltipText()).toContain('reviewer task');
  });
});

describe('SessionRow — меню строки (кусок 3.4)', () => {
  it('правая кнопка открывает меню строки; клики в меню и в подтверждении — не клик по строке', () => {
    const onOpen = vi.fn();
    renderRow(makeSession('s-01', 'plan'), { onOpen });
    fireEvent.contextMenu(row());
    expect(screen.getByText('Open to the side')).toBeTruthy();
    fireEvent.click(screen.getByText('Stop'));
    fireEvent.click(screen.getByText('Cancel'));
    expect(onOpen).not.toHaveBeenCalled();

    fireEvent.contextMenu(row());
    fireEvent.click(screen.getByText('Open'));
    expect(onOpen).toHaveBeenCalledTimes(1);
  });
});

// Кусок 4b плана 2026-10-01 (решение 13): живые субагенты — бейдж «N agents» с поповером в самой строке сессии вместо `▤N`.
describe('SessionRow — бейдж агентов (кусок 4b)', () => {
  const REF = { projectPath: PROJECT, workId: WORK, sessionId: 's-01' };
  const task = (id: string, extra: Partial<LiveTask> = {}): LiveTask => ({
    id,
    agentType: 'Explore',
    description: `Task ${id}`,
    background: true,
    ...extra,
  });
  const metricsOf = (extra: Partial<LiveMetrics>): LiveMetrics => ({
    tokensIn: 1200,
    tokensOut: 300,
    durationMs: 65_000,
    unread: 0,
    subagents: 0,
    model: null,
    ...extra,
  });
  const rowWith = (metrics: LiveMetrics | null, session = makeSession('s-01', 'agent row'), onOpen: () => void = () => {}): JSX.Element => (
    <SessionRow
      workKey={KEY}
      projectPath={PROJECT}
      workId={WORK}
      bridge={BRIDGE}
      session={session}
      depth={0}
      activity={makeActivity(REF, 'working', { metrics })}
      now={NOW}
      draggable
      selected={false}
      onOpen={onOpen}
    />
  );
  const renderWith = (metrics: LiveMetrics | null, session = makeSession('s-01', 'agent row'), onOpen: () => void = () => {}) =>
    render(rowWith(metrics, session, onOpen));
  const badge = (): HTMLElement | null => row().querySelector<HTMLElement>('[data-testid="agents-badge"]');
  const tooltipText = (): string | null => document.querySelector('[data-session-tooltip]')?.textContent ?? null;

  beforeEach(() => openAgentCard.mockClear());

  it('есть metrics.tasks — бейдж «2 agents» в строке между названием и словом состояния; без них — бейджа нет', () => {
    renderWith(metricsOf({ subagents: 2, tasks: [task('a'), task('b')] }));
    expect(badge()?.textContent).toBe('2 agents');
    expect(row().textContent).toContain('S01 agent row2 agentsworking');
    cleanup();
    renderWith(metricsOf({ subagents: 0, tasks: [] }));
    expect(badge()).toBeNull();
    cleanup();
    renderWith(null);
    expect(badge()).toBeNull();
  });

  it('в строке метрик тултипа ▤N нет, когда бейдж его заменил; хост без поля tasks — бейджа нет, а ▤N в тултипе как был', async () => {
    renderWith(metricsOf({ subagents: 2, tasks: [task('a'), task('b')] }));
    act(() => row().focus());
    await waitFor(() => expect(tooltipText()).not.toBeNull());
    expect(tooltipText()).not.toContain('▤');
    cleanup();

    const old = metricsOf({ subagents: 2 });
    renderWith(old);
    expect(badge()).toBeNull();
    act(() => row().focus());
    await waitFor(() => expect(tooltipText()).toContain(formatMetricsLine(old)));
    expect(tooltipText()).toContain('▤2');
  });

  it('спящая и закрытая сессия: метрики прошлого процесса бейджа не дают', () => {
    for (const lifecycle of ['sleeping', 'closed'] as const) {
      renderWith(metricsOf({ subagents: 1, tasks: [task('a')] }), makeSession('s-01', 'a', { lifecycle }));
      expect(badge(), lifecycle).toBeNull();
      cleanup();
    }
  });

  it('поповер: тип, описание и «background» по каждому агенту; строка зовёт openAgentCard со ссылкой на сессию и id агента', () => {
    const onOpen = vi.fn();
    renderWith(
      metricsOf({
        subagents: 2,
        tasks: [task('agent-1', { description: 'Look around' }), task('agent-2', { agentType: 'Plan', description: 'Plan it', background: false })],
      }),
      makeSession('s-01', 'agent row'),
      onOpen,
    );
    fireEvent.click(badge()!);
    const rows = screen.getAllByTestId('agents-popover-row');
    expect(rows.map((item) => item.textContent)).toEqual(['ExplorebackgroundLook around', 'PlanPlan it']);
    fireEvent.click(rows[1]!);
    expect(openAgentCard).toHaveBeenCalledTimes(1);
    expect(openAgentCard).toHaveBeenCalledWith(REF, 'agent-2');
    // Строка поповера — не клик по строке сессии: она ведёт на карточку агента сама.
    expect(onOpen).not.toHaveBeenCalled();
    expect(screen.queryByTestId('agents-popover')).toBeNull();
  });

  it('клик по бейджу и Enter на нём строку сессии не открывают', () => {
    const onOpen = vi.fn();
    renderWith(metricsOf({ subagents: 1, tasks: [task('a')] }), makeSession('s-01', 'agent row'), onOpen);
    fireEvent.click(badge()!);
    fireEvent.keyDown(badge()!, { key: 'Enter' });
    expect(onOpen).not.toHaveBeenCalled();
    expect(screen.getByTestId('agents-popover')).toBeTruthy();
  });

  it('пока поповер открыт, тултип строки скрыт; закрылся поповер — тултип снова может открыться', async () => {
    renderWith(metricsOf({ subagents: 1, tasks: [task('a')] }));
    act(() => row().focus());
    await waitFor(() => expect(tooltipText()).not.toBeNull());
    fireEvent.click(badge()!);
    await waitFor(() => expect(tooltipText()).toBeNull());
    expect(within(document.body).getByTestId('agents-popover')).toBeTruthy();
    fireEvent.keyDown(screen.getByTestId('agents-popover'), { key: 'Escape' });
    await waitFor(() => expect(tooltipText()).not.toBeNull());
  });

  it('последний агент закончил при открытом поповере — бейдж ушёл, и тултип строки снова открывается', async () => {
    const view = renderWith(metricsOf({ subagents: 1, tasks: [task('a')] }));
    fireEvent.click(badge()!);
    expect(screen.getByTestId('agents-popover')).toBeTruthy();
    view.rerender(rowWith(metricsOf({ subagents: 0, tasks: [] })));
    expect(badge()).toBeNull();
    expect(screen.queryByTestId('agents-popover')).toBeNull();
    act(() => row().focus());
    await waitFor(() => expect(tooltipText()).not.toBeNull());
  });

  it('бейдж — в порядке Tab только у строки под курсором сайдбара (roving tabindex): у остальных -1', () => {
    renderWith(metricsOf({ subagents: 1, tasks: [task('a')] }));
    // Курсор сайдбара на этой строке не стоит — и бейдж из порядка Tab выпал вместе с ней.
    expect(row().getAttribute('tabindex')).toBe('-1');
    expect(badge()?.getAttribute('tabindex')).toBe('-1');
  });

  it('пилюля бейджа: высота 18px, текст 10px, строка её не сжимает', () => {
    renderWith(metricsOf({ subagents: 1, tasks: [task('a')] }));
    expect(badge()?.className).toContain('h-[18px]');
    expect(badge()?.className).toContain('shrink-0');
    expect(badge()?.className).toContain('text-[10px]');
  });
});

// Спека архива комнат, часть 2, 15: «Rename» меню строки открывает поле на месте ярлыка; номер сессии остаётся перед
// полем, Enter сохраняет (`sessions.rename`), Esc отменяет.
describe('SessionRow — Rename (поле на месте ярлыка)', () => {
  beforeEach(() => {
    useHostStore.setState({ status: { state: 'connected', hostVersion: '0.0.0-test', methods: ['sessions.rename'] } });
    useUiStore.setState({ sidebarHolds: {} });
    BRIDGE.setHandler('sessions.rename', () => ({ ok: true as const }));
  });
  afterEach(() => useHostStore.setState({ status: { state: 'connecting' } }));

  const renames = (): unknown[] => BRIDGE.calls.filter((call) => call.method === 'sessions.rename').map((call) => call.params);
  const field = (): HTMLInputElement => screen.getByRole('textbox', { name: 'Session name' }) as HTMLInputElement;
  const openRename = (id = 's-01'): void => {
    fireEvent.contextMenu(row(id));
    fireEvent.click(screen.getByText('Rename'));
  };

  it('Rename — первый пункт меню строки', () => {
    renderRow(makeSession('s-01', 'plan'));
    fireEvent.contextMenu(row());
    expect(screen.getAllByRole('menuitem')[0]?.textContent).toBe('Rename');
  });

  it('поле встаёт на место ярлыка, номер остаётся перед ним; Enter зовёт sessions.rename с адресом сессии', async () => {
    renderRow(makeSession('s-02', 'plan'));
    const before = renames().length;
    openRename('s-02');

    expect(row('s-02').contains(field())).toBe(true);
    expect(field().value).toBe('plan');
    expect(row('s-02').textContent).toContain('S02');
    // Ярлык текстом в строке уступил полю.
    expect(screen.queryByText('S02 plan')).toBeNull();
    fireEvent.change(field(), { target: { value: 'Ralph' } });
    fireEvent.keyDown(field(), { key: 'Enter' });

    await act(async () => {
      await Promise.resolve();
    });
    expect(renames().slice(before)).toEqual([{ ref: { projectPath: PROJECT, workId: WORK, sessionId: 's-02' }, label: 'Ralph' }]);
    // Поле закрылось; ярлык — из снимка, его обновит `works.changed`.
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(row('s-02').textContent).toContain('S02 plan');
  });

  it('Esc отменяет: хост не зовётся, поле закрыто, ярлык прежний', () => {
    renderRow(makeSession('s-01', 'plan'));
    const before = renames().length;
    openRename();
    fireEvent.change(field(), { target: { value: 'Other' } });
    fireEvent.keyDown(field(), { key: 'Escape' });

    expect(renames()).toHaveLength(before);
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(row().textContent).toContain('S01 plan');
  });

  it('пустое имя и имя без изменений хосту не уходят', () => {
    renderRow(makeSession('s-01', 'plan'));
    const before = renames().length;
    openRename();
    fireEvent.change(field(), { target: { value: '   ' } });
    fireEvent.keyDown(field(), { key: 'Enter' });
    expect(renames()).toHaveLength(before);
    expect(screen.queryByRole('textbox')).toBeNull();
    cleanup();

    renderRow(makeSession('s-01', 'plan'));
    openRename();
    fireEvent.keyDown(field(), { key: 'Enter' });
    expect(renames()).toHaveLength(before);
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('старая метка new session: поле открывается на имени по номеру, а не на «New session»', () => {
    renderRow(makeSession('s-18', 'new session'));
    openRename('s-18');
    expect(field().value).toBe('Nina');
  });

  it('пока поле открыто, строка не отдаёт Enter и клик себе: сессия не открывается', () => {
    const onOpen = vi.fn();
    renderRow(makeSession('s-01', 'plan'), { onOpen });
    openRename();
    fireEvent.click(field());
    fireEvent.keyDown(field(), { key: 'Enter' });
    expect(onOpen).not.toHaveBeenCalled();
  });

  it('хост без sessions.rename — пункта нет', () => {
    useHostStore.setState({ status: { state: 'connected', hostVersion: '0.0.0-test', methods: [] } });
    renderRow(makeSession('s-01', 'plan'));
    fireEvent.contextMenu(row());
    expect(screen.queryByText('Rename')).toBeNull();
    expect(screen.getByText('Open')).toBeTruthy();
  });
});

// ---------------------------------------------------------------------------
// T7 плана 2026-11-30 (§2.1): модифицированные клики строки — Ctrl/Cmd переключают набор
// без открытия, Shift — диапазон, обычный клик открывает и очищает. Строка вне сайдбара:
// порядок стора пуст, диапазон вырождается в саму строку.
// ---------------------------------------------------------------------------

describe('SessionRow — множественный выбор (T7)', () => {
  beforeEach(() => useMultiSelectionStore.setState({ ...emptySelection(), order: [] }));

  it('Ctrl+клик переключает строку без открытия: aria-selected и data-multi-selected', () => {
    const onOpen = vi.fn();
    renderRow(makeSession('s-01', 'a'), { onOpen });
    fireEvent.click(row(), { ctrlKey: true });
    expect(onOpen).not.toHaveBeenCalled();
    expect(row().getAttribute('aria-selected')).toBe('true');
    expect(row().hasAttribute('data-multi-selected')).toBe(true);
    // Повторный Ctrl+клик снимает выбор.
    fireEvent.click(row(), { ctrlKey: true });
    expect(row().getAttribute('aria-selected')).toBe('false');
    expect(row().hasAttribute('data-multi-selected')).toBe(false);
  });

  it('Cmd+клик — тот же переключатель', () => {
    renderRow(makeSession('s-01', 'a'));
    fireEvent.click(row(), { metaKey: true });
    expect(row().getAttribute('aria-selected')).toBe('true');
  });

  it('Shift+клик не открывает строку', () => {
    const onOpen = vi.fn();
    renderRow(makeSession('s-01', 'a'), { onOpen });
    fireEvent.click(row(), { shiftKey: true });
    expect(onOpen).not.toHaveBeenCalled();
    expect(useMultiSelectionStore.getState().ids).toEqual([selectionId({ workKey: KEY, kind: 'session', id: 's-01' })]);
  });

  it('обычный клик открывает, набор пуст, anchor запомнен; Enter/Space без модификаторов — как прежде', () => {
    const onOpen = vi.fn();
    renderRow(makeSession('s-01', 'a'), { onOpen });
    fireEvent.click(row(), { ctrlKey: true });
    fireEvent.click(row());
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(useMultiSelectionStore.getState().ids).toEqual([]);
    expect(useMultiSelectionStore.getState().anchor).toBe(selectionId({ workKey: KEY, kind: 'session', id: 's-01' }));

    fireEvent.keyDown(row(), { key: 'Enter' });
    fireEvent.keyDown(row(), { key: ' ' });
    expect(onOpen).toHaveBeenCalledTimes(3);
    // Модифицированный Enter/Space не открывает: Ctrl+Space уходит в клавиатуру списка.
    fireEvent.keyDown(row(), { key: ' ', ctrlKey: true });
    expect(onOpen).toHaveBeenCalledTimes(3);
  });
});

describe('SessionRow — провайдер удалён', () => {
  afterEach(() => useProvidersStore.setState({ providers: [], loaded: false }));

  it('провайдера сессии нет в списке — значок «Provider removed»; есть в списке или список не пришёл — нет', () => {
    const mark = (): HTMLElement | null => document.querySelector('[data-provider-missing]');
    const claude = { id: 'claude', label: 'Claude Code', available: true, version: null, limits: null } as never;
    renderRow(makeSession('s-01', 'plan', { provider: 'codex' }));
    expect(mark()).toBeNull();
    cleanup();
    useProvidersStore.setState({ providers: [claude], loaded: true });
    renderRow(makeSession('s-01', 'plan', { provider: 'codex' }));
    expect(mark()?.getAttribute('title')).toBe('Provider removed');
    cleanup();
    renderRow(makeSession('s-01', 'plan', { provider: 'claude' }));
    expect(mark()).toBeNull();
  });
});

// Спека сна агентов 4.1, «В окне»: усыплённая хостом сессия называет причину сна вместо слова `asleep`.
describe('SessionRow — сон по решению хоста', () => {
  const asleepBy = (reason: AutoSleepReason): WorkSession =>
    makeSession('s-01', 'a', { lifecycle: 'sleeping', autoSleep: { reason, at: '2026-09-27T09:00:00.000Z', waitTarget: null } });
  const openTooltip = async (): Promise<HTMLElement> => {
    act(() => row().focus());
    return waitFor(() => {
      const element = document.querySelector<HTMLElement>('[data-session-tooltip]');
      if (element === null) throw new Error('тултипа нет');
      return element;
    });
  };

  it('усыплённая за простой: «asleep · idle» вместо «asleep», 💤 на месте', () => {
    renderRow(asleepBy('idle'));
    expect(screen.getByText('asleep · idle')).toBeTruthy();
    expect(screen.queryByText(S.states.asleep)).toBeNull();
    expect(row().querySelector('[data-sleeping]')?.textContent).toBe('💤');
  });

  it('усыплённая по концу роя: «asleep · swarm done»', () => {
    renderRow(asleepBy('swarm-done'));
    expect(screen.getByText('asleep · swarm done')).toBeTruthy();
    expect(screen.queryByText(S.states.asleep)).toBeNull();
  });

  // Спека ёмкости 4.2: сон ради памяти и сон ради слота для запуска из очереди называют свою причину.
  it('усыплённая по давлению памяти: «asleep · memory was low»; ради слота: «asleep · freed a slot»', () => {
    renderRow(asleepBy('pressure'));
    expect(screen.getByText('asleep · memory was low')).toBeTruthy();
    expect(screen.queryByText(S.states.asleep)).toBeNull();
    cleanup();
    renderRow(asleepBy('slot'));
    expect(screen.getByText('asleep · freed a slot')).toBeTruthy();
    expect(screen.queryByText(S.states.asleep)).toBeNull();
  });

  // Итог важнее сна, как в `agentStatus` (единый источник статусов): агент, сдавший `report` перед сном, остаётся «done».
  it('усыплённая хостом, но с итогом: слово итога (done, failed), 💤 на месте', () => {
    for (const result of ['done', 'failed'] as const) {
      renderRow({ ...asleepBy('idle'), result });
      expect(screen.getByText(S.states[result])).toBeTruthy();
      expect(screen.queryByText('asleep · idle')).toBeNull();
      expect(row().querySelector('[data-sleeping]')?.textContent).toBe('💤');
      cleanup();
    }
  });

  it('остановленная человеком (autoSleep нет или null): «asleep», как раньше', () => {
    renderRow(makeSession('s-01', 'a', { lifecycle: 'sleeping' }));
    expect(screen.getByText('asleep')).toBeTruthy();
    cleanup();
    renderRow(makeSession('s-01', 'a', { lifecycle: 'sleeping', autoSleep: null }));
    expect(screen.getByText('asleep')).toBeTruthy();
  });

  // `need` бывает только у живой сессии (`sessionNeed`): отметка сна на ней — остаток, который `transitionSession`
  // снимает при подъёме. Нужен человек — важнее причины сна.
  it('нужен человек: слово причины need, а не слово сна', () => {
    renderRow({ ...asleepBy('idle'), lifecycle: 'active' }, { activity: 'unseen', need: makeNeed('approval') });
    expect(screen.getByText('approval')).toBeTruthy();
    expect(screen.queryByText('asleep · idle')).toBeNull();
  });

  it('спящая с остатком need в записи активности: слово сна, need у спящей не считается', () => {
    renderRow(asleepBy('idle'), { activity: 'idle', need: makeNeed('limit') });
    expect(screen.getByText('asleep · idle')).toBeTruthy();
    expect(screen.queryByText('limit')).toBeNull();
  });

  it('тултип усыплённой хостом объясняет сон и чем её будить', async () => {
    renderRow(asleepBy('idle'));
    expect((await openTooltip()).textContent).toContain('Asleep to free memory. A message or Resume wakes it.');
  });

  it('тултип усыплённой хостом с итогом: объяснение сна есть и при слове итога', async () => {
    renderRow({ ...asleepBy('idle'), result: 'done' });
    const text = (await openTooltip()).textContent ?? '';
    expect(text).toContain('Asleep to free memory. A message or Resume wakes it.');
    expect(text).toContain(S.states.done);
  });

  it('тултип остановленной человеком этого объяснения не несёт', async () => {
    renderRow(makeSession('s-01', 'a', { lifecycle: 'sleeping' }));
    expect((await openTooltip()).textContent).not.toContain('Asleep to free memory');
  });
});

// Спека ёмкости 4.2 и 4.5: запуск, что ждёт слота машины, называет причину и числа вместо слова состояния.
describe('SessionRow — очередь машины', () => {
  const entry = (patch: Partial<QueuedLaunch> = {}): QueuedLaunch => ({
    class: 'agent',
    mode: 'launch',
    by: 's-00',
    at: '2026-09-27T09:00:00.000Z',
    reason: 'machine-limit',
    live: 18,
    limit: 18,
    ...patch,
  });
  const QUEUE_TIP = 'Waiting for a free agent slot on this machine. It starts by itself when a slot frees.';
  const openTooltip = async (): Promise<HTMLElement> => {
    act(() => row().focus());
    return waitFor(() => {
      const element = document.querySelector<HTMLElement>('[data-session-tooltip]');
      if (element === null) throw new Error('тултипа нет');
      return element;
    });
  };

  it('ожидающая запуска с queued (потолок 18/18): «queued · limit 18/18» вместо «not started»', () => {
    renderRow(makeSession('s-01', 'a', { lifecycle: 'pending', queued: entry() }));
    expect(screen.getByText('queued · limit 18/18')).toBeTruthy();
    expect(screen.queryByText(S.states.pending)).toBeNull();
  });

  it('давление памяти: «queued · low memory»', () => {
    renderRow(makeSession('s-01', 'a', { lifecycle: 'pending', queued: entry({ reason: 'memory-critical' }) }));
    expect(screen.getByText('queued · low memory')).toBeTruthy();
    expect(screen.queryByText(S.states.pending)).toBeNull();
  });

  it('тултип ожидающей в очереди объясняет, чего она ждёт и что стартует сама', async () => {
    renderRow(makeSession('s-01', 'a', { lifecycle: 'pending', queued: entry() }));
    expect((await openTooltip()).textContent).toContain(QUEUE_TIP);
  });

  it('спящая, которую письмо подняло в очередь: слово очереди, а не сна; тултип про очередь, без «Resume wakes it»', async () => {
    renderRow(
      makeSession('s-01', 'a', {
        lifecycle: 'sleeping',
        autoSleep: { reason: 'idle', at: '2026-09-27T09:00:00.000Z', waitTarget: null },
        queued: entry({ class: 'mail', mode: 'resume', by: 'wake' }),
      }),
    );
    expect(screen.getByText('queued · limit 18/18')).toBeTruthy();
    expect(screen.queryByText('asleep · idle')).toBeNull();
    const text = (await openTooltip()).textContent ?? '';
    expect(text).toContain(QUEUE_TIP);
    expect(text).not.toContain('Asleep to free memory');
  });

  // Итог важнее очереди, как в `agentStatus` (единый источник статусов): слово — итога, а тултип по-прежнему объясняет очередь.
  it('спящая в очереди, но с итогом: слово итога, тултип очереди на месте', async () => {
    renderRow(makeSession('s-01', 'a', { lifecycle: 'sleeping', result: 'done', queued: entry({ class: 'mail', mode: 'resume', by: 'wake' }) }));
    expect(screen.getByText(S.states.done)).toBeTruthy();
    expect(screen.queryByText(/^queued/)).toBeNull();
    expect((await openTooltip()).textContent).toContain(QUEUE_TIP);
  });

  // `transitionSession` снимает запись при подъёме и закрытии; если она осталась, жизненный цикл главнее (как в `agentStatus`).
  it('остаток записи очереди у живой и закрытой сессии слова очереди не даёт', () => {
    renderRow(makeSession('s-01', 'a', { lifecycle: 'active', queued: entry() }), { activity: 'idle' });
    expect(screen.queryByText(/^queued/)).toBeNull();
    expect(screen.getByText(S.states.idle)).toBeTruthy();
    cleanup();
    renderRow(makeSession('s-01', 'a', { lifecycle: 'closed', queued: entry() }));
    expect(screen.queryByText(/^queued/)).toBeNull();
    expect(screen.getByText(S.states.closed)).toBeTruthy();
  });

  it('ожидающая без записи очереди: «not started», тултип очереди не несёт', async () => {
    renderRow(makeSession('s-01', 'a', { lifecycle: 'pending' }));
    expect(screen.getByText(S.states.pending)).toBeTruthy();
    expect((await openTooltip()).textContent).not.toContain('Waiting for a free agent slot');
  });
});

describe('SessionRow — CLI status', () => {
  afterEach(() => setAppLocale('en'));

  it.each([
    ['en', 'CLI needs input'],
    ['ru', 'CLI ждёт ввода'],
  ] as const)('shows a localized advisory in %s without changing the state dot', (locale, label) => {
    setAppLocale(locale);
    renderRow(makeSession('s-01', 'agent', { provider: 'opencode' }), {
      activity: 'idle', terminalStatus: { state: 'blocked', kind: 'permission' },
    });
    expect(screen.getByText(label)).toBeTruthy();
    expect(row().querySelector('[data-testid="agent-state-dot"]')?.getAttribute('data-state')).toBe('idle');
  });

  it.each([
    ['closed', { lifecycle: 'closed' }],
    ['sleeping', { lifecycle: 'sleeping' }],
    ['queued', { lifecycle: 'pending' }],
    ['explicit result', { result: 'done' }],
  ] as Array<[string, Partial<WorkSession>]>)('does not override %s', (_name, patch) => {
    renderRow(makeSession('s-01', 'agent', patch), {
      activity: 'idle', terminalStatus: { state: 'blocked' },
    });
    expect(screen.queryByText('CLI needs input')).toBeNull();
  });

  it('does not repeat canonical working or override an authoritative wait', () => {
    renderRow(makeSession('s-01', 'working'), { activity: 'working', terminalStatus: { state: 'working' } });
    renderRow(makeSession('s-02', 'waiting'), { activity: 'blocked', terminalStatus: { state: 'blocked' } });
    expect(screen.queryByText(/CLI (is working|needs input)/)).toBeNull();
  });
});

// Браузер сессии (страницы сервиса): глобус, пока агент работает в панели, и пауза у панели со страницами.
describe('SessionRow — отметки браузера хозяина', () => {
  const FRESH = NOW.getTime() - 1000;
  const STALE = NOW.getTime() - PAGE_LEASE_MS - 1;
  const panel = (patch: Partial<OwnerBrowser>): void =>
    useServicePages.setState({ panels: { [KEY]: { 'session:s-01': { paused: false, agentAt: null, pages: 1, ...patch } } } });
  const browsing = (): HTMLElement | null => row().querySelector<HTMLElement>('[data-agent-browsing]');
  const paused = (): HTMLElement | null => row().querySelector<HTMLElement>('[data-agents-paused]');

  afterEach(() => useServicePages.setState({ panels: {} }));

  it('свежий agentAt — глобус тем же размером, что значок письма, с подписью и без мигания', () => {
    panel({ agentAt: FRESH });
    renderRow(makeSession('s-01', 'a'));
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
    renderRow(makeSession('s-01', 'a'));
    expect(browsing()).toBeNull();
    expect(paused()).toBeNull();
  });

  it('пауза со страницами — значок паузы, глобуса нет даже при свежем agentAt', () => {
    panel({ paused: true, agentAt: FRESH, pages: 2 });
    renderRow(makeSession('s-01', 'a'));
    expect(browsing()).toBeNull();
    const found = paused();
    expect(found).not.toBeNull();
    expect(found?.getAttribute('role')).toBe('img');
    expect(found?.getAttribute('title')).toBe(S.sidebar.agentsPaused);
    expect(found?.getAttribute('aria-label')).toBe('Agents are paused in this browser');
    expect(found?.querySelector('svg.lucide-pause')?.classList.contains('size-[11px]')).toBe(true);
  });

  it('пауза без страниц и отсутствие панели — отметок нет', () => {
    panel({ paused: true, agentAt: FRESH, pages: 0 });
    renderRow(makeSession('s-01', 'a'));
    expect(browsing()).toBeNull();
    expect(paused()).toBeNull();
    cleanup();
    useServicePages.setState({ panels: {} });
    renderRow(makeSession('s-01', 'a'));
    expect(browsing()).toBeNull();
    expect(paused()).toBeNull();
  });

  it('панель другого хозяина или другой работы строку не отмечает', () => {
    useServicePages.setState({
      panels: {
        [KEY]: { 'session:s-02': { paused: true, agentAt: FRESH, pages: 1 }, 'room:s-01': { paused: true, agentAt: FRESH, pages: 1 } },
        other: { 'session:s-01': { paused: true, agentAt: FRESH, pages: 1 } },
      },
    });
    renderRow(makeSession('s-01', 'a'));
    expect(browsing()).toBeNull();
    expect(paused()).toBeNull();
  });
});


it('G27 shows Completed for a finished guest while its card remains active', () => {
  setAppLocale('en');
  renderRow(makeSession('s-guest', 'Synthetic guest', { lifecycle: 'active', guest: { state: 'closed' } }));
  expect(screen.getByText('Completed')).toBeTruthy();
});
