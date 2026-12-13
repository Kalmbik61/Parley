import { DndContext, PointerSensor, useSensor, useSensors } from '@dnd-kit/core';
import { Profiler } from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlanItem } from '@parley/core';
import type { BacklogSnapshot } from '@parley/protocol';
import { S } from '../../shared/strings.js';
import { useWorksStore } from '../store/works.js';
import { useBoardStore } from './board-store.js';
import { useHostStore } from '../store/host.js';
import { useActivityStore } from '../store/activity.js';
import { useConsentsStore } from '../store/consents.js';
import { useDispatchStore } from './dispatch-store.js';
import type { DispatchView } from '@parley/protocol';
import { activityMap, makeActivity, makeNeed, makeRoom, makeSession, makeWork } from '../test-utils/work-fixtures.js';
import { BoardCardView } from './BoardCardView.js';
import type { BoardCard, BoardProject, BacklogRow } from './board-model.js';
import type { BacklogState } from '@parley/protocol';
import { targetInfo, type TargetInfo } from './target-info.js';

const actions = vi.hoisted(() => ({ moveCard: vi.fn(async () => undefined), returnCard: vi.fn(async () => undefined) }));
vi.mock('./board-actions.js', () => actions);
vi.mock('sonner', () => ({ toast: vi.fn() }));
vi.mock('../attention/focus-target.js', () => ({ applyFocusTarget: vi.fn(), buildFocusTargetDeps: vi.fn(() => ({})) }));

const bridge = { call: vi.fn(), on: vi.fn(() => () => {}) };
const make = (state: BacklogState, patch: Partial<BacklogRow> = {}): BoardCard => {
  const item: BacklogRow = { id: 'b-001', title: 'Task', details: '', checked: state === 'done', section: null, ...patch };
  const snapshot = { projectPath: '/p', sharedProjectPath: '/p', version: 'v1', items: [item] } as unknown as BacklogSnapshot;
  const project: BoardProject = { key: '/p', projectPath: '/p', paths: ['/p'], title: 'p', inbox: false, snapshot, live: true };
  return { project, item, state, index: 0 };
};
const live: TargetInfo = { label: 'S01', word: '', gone: false, focus: { kind: 'room', projectPath: '/p', workId: 'w-01', roomId: 'r-01' } };
const gone: TargetInfo = { ...live, gone: true };
const names = (): string[] => [...document.querySelectorAll('[data-card-action]')].map(el => el.getAttribute('data-card-action') ?? '');
const openMenu = (): void => { fireEvent.keyDown(screen.getByLabelText(S.board.cardMenu), { key: 'Enter' }); };

beforeEach(() => {
  useWorksStore.setState({ entries: [makeWork('w-01', { projectPath: '/p', sessions: [makeSession('s-01', 'Claude')] })] });
  useActivityStore.setState({ byRef: {} });
  actions.moveCard.mockClear();
  actions.returnCard.mockClear();
  useBoardStore.setState({ sending: new Map() });
  useDispatchStore.setState({ supported: false, rows: new Map() });
  bridge.call.mockReset();
  bridge.call.mockResolvedValue([]);
});
afterEach(cleanup);

describe('BoardCardView', () => {
  it('previews only the snapshot for this card and visit to Review', () => {
    const first = make('review', { taken: 'w-01/s-01', review: '2026-12-13T10:00:00Z' });
    const second = make('review', { id: 'b-002', taken: first.item.taken, review: '2026-12-13T11:00:00Z' });
    const manual = make('review', { id: 'b-003', taken: first.item.taken, review: second.item.review });
    useWorksStore.setState({ entries: [makeWork('w-01', { projectPath: '/p', sessions: [makeSession('s-01', 'Author', {
      summarySource: 'agent', resultAt: second.item.review, summary: 'Second submission',
      boardReports: [
        { cardIds: ['b-001'], reviewAt: '2026-12-13T09:00:00Z', summary: 'Earlier visit', artifacts: [] },
        { cardIds: ['b-001'], reviewAt: first.item.review!, summary: 'First submission', artifacts: [] },
        { cardIds: ['b-002'], reviewAt: second.item.review!, summary: 'Second submission', artifacts: [] },
      ],
    })] })] });
    render(<ul>{[first, second, manual].map(card => (
      <BoardCardView key={card.item.id} bridge={bridge} card={card} target={null} onOpen={vi.fn()} />
    ))}</ul>);

    const [firstView, secondView, manualView] = screen.getAllByRole('listitem').map(element => within(element));
    expect(firstView!.getByText(/Submitted report · .*Author/)).toBeTruthy();
    expect(firstView!.getByText('First submission')).toBeTruthy();
    expect(firstView!.queryByText('Earlier visit')).toBeNull();
    expect(firstView!.queryByText('Second submission')).toBeNull();
    expect(secondView!.getByText(/Submitted report · .*Author/)).toBeTruthy();
    expect(secondView!.getByText('Second submission')).toBeTruthy();
    expect(manualView!.queryByText(/submission/i)).toBeNull();
    expect(manualView!.getByRole('button', { name: S.board.reviewResult.open })).toBeTruthy();
  });

  it('shows the closed author’s latest report before Accept with the dispatch cache empty', () => {
    const review = '2026-12-13T10:00:00Z';
    useWorksStore.setState({ entries: [makeWork('w-01', { projectPath: '/p', sessions: [makeSession('s-01', 'Author', {
      lifecycle: 'closed', resultAt: review, summarySource: 'agent', summary: 'Implemented the result.\nVerified the fix.',
    })] })] });
    const card = make('review', { taken: 'w-01/s-01', review });
    const open = vi.fn();
    render(<ul><BoardCardView bridge={bridge} card={card} target={null} onOpen={open} /></ul>);

    const excerpt = screen.getByText(/Implemented the result/);
    const accept = screen.getByRole('button', { name: S.board.accept });
    expect(excerpt.compareDocumentPosition(accept) & window.Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: S.board.reviewResult.open }));
    expect(open).toHaveBeenCalledWith(card);
    expect(bridge.call).not.toHaveBeenCalled();
  });

  it('кнопки по колонкам', () => {
    render(<ul><BoardCardView bridge={bridge} card={make('review', { taken: 'w-01/s-01' })} target={live} onOpen={vi.fn()} /></ul>);
    expect(names()).toEqual(['accept', 'return']);
    cleanup();
    render(<ul><BoardCardView bridge={bridge} card={make('backlog')} target={null} onOpen={vi.fn()} /></ul>);
    expect(names()).toEqual(['send-to']);
    openMenu();
    expect(names()).toEqual(['send-to', 'done']);
  });

  it('Accept переводит в done, Return открывает поле и шлёт замечание', () => {
    render(<ul><BoardCardView bridge={bridge} card={make('review', { taken: 'w-01/s-01' })} target={live} onOpen={vi.fn()} /></ul>);
    fireEvent.click(screen.getByText(S.board.accept));
    expect(actions.moveCard).toHaveBeenCalledWith(bridge, expect.anything(), 'done');
    fireEvent.click(screen.getByText(S.board.return));
    fireEvent.change(screen.getByLabelText(S.board.returnNote), { target: { value: 'fix' } });
    fireEvent.click(screen.getByText(S.board.returnSend));
    expect(actions.returnCard).toHaveBeenCalledWith(bridge, expect.anything(), '/p', 'fix');
  });

  it('закрытая цель — Back to backlog на виду, Return выключен', () => {
    render(<ul><BoardCardView bridge={bridge} card={make('in-progress', { taken: 'w-01/s-01' })} target={gone} onOpen={vi.fn()} /></ul>);
    expect(names()).toEqual(['back-visible']);
    fireEvent.click(screen.getByText(S.board.backToBacklog));
    expect(actions.moveCard).toHaveBeenCalledWith(bridge, expect.anything(), 'backlog');
    cleanup();
    useWorksStore.setState({ entries: [makeWork('w-01', { projectPath: '/p', sessions: [
      makeSession('s-01', 'Claude', { lifecycle: 'closed' }),
    ] })] });
    render(<ul><BoardCardView bridge={bridge} card={make('review', { taken: 'w-01/s-01' })} target={gone} onOpen={vi.fn()} /></ul>);
    const button = screen.getByText(S.board.return).closest('button')!;
    expect(button.hasAttribute('disabled')).toBe(true);
    expect(button.getAttribute('title')).toBe(S.board.targetGone);
  });

  it('цель пропала посреди Return… — поле уходит, Accept и Return… возвращаются', () => {
    const works = useWorksStore.getState().entries;
    render(<ul><BoardCardView bridge={bridge} card={make('review', { taken: 'w-01/s-01' })} target={live} onOpen={vi.fn()} /></ul>);
    fireEvent.click(screen.getByText(S.board.return));
    fireEvent.change(screen.getByLabelText(S.board.returnNote), { target: { value: 'half-typed' } });
    act(() => { useWorksStore.setState({ entries: [] }); });
    expect(screen.queryByLabelText(S.board.returnNote)).toBeNull();
    expect(names()).toEqual(['accept', 'return']);
    expect(screen.getByText(S.board.return).closest('button')!.hasAttribute('disabled')).toBe(true);
    fireEvent.click(screen.getByText(S.board.accept));
    expect(actions.moveCard).toHaveBeenCalledWith(bridge, expect.anything(), 'done');
    // Цель вернулась: Return… открывает пустое поле, замечание прежней попытки не осталось.
    act(() => { useWorksStore.setState({ entries: works }); });
    fireEvent.click(screen.getByText(S.board.return));
    expect((screen.getByLabelText(S.board.returnNote) as HTMLTextAreaElement).value).toBe('');
  });

  it('карточка Backlog в очереди отправки показывает цель, а Send to… выключен', () => {
    const card = make('backlog');
    act(() => { useBoardStore.getState().setSending('/p#b-001', 'S01'); });
    render(<ul><BoardCardView bridge={bridge} card={card} target={null} onOpen={vi.fn()} /></ul>);
    expect(screen.getByText(S.board.sending('S01'))).toBeTruthy();
    expect(screen.getByText(S.board.sendTo).closest('button')!.hasAttribute('disabled')).toBe(true);
  });
});

describe('BoardCardView — перетаскивание', () => {
  /** Карточка под настоящим `DndContext` с порогом 4 px, как в окне; `started` — его `onDragStart`. */
  const mount = (card: BoardCard, onOpen = vi.fn()): { started: ReturnType<typeof vi.fn>; onOpen: ReturnType<typeof vi.fn> } => {
    const started = vi.fn();
    function Wrap(): JSX.Element {
      const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }));
      return (
        <DndContext sensors={sensors} onDragStart={started}>
          <ul><BoardCardView bridge={bridge} card={card} target={null} onOpen={onOpen} /></ul>
        </DndContext>
      );
    }
    render(<Wrap />);
    return { started, onOpen };
  };
  /** Тащит карточку за порог и не отпускает: жест остаётся на документе, пока его не закончит `afterEach`. */
  const dragFrom = (card: BoardCard): { started: ReturnType<typeof vi.fn> } => {
    const { started } = mount(card);
    const li = document.querySelector('[data-board-card]');
    if (li === null) throw new Error('карточки нет');
    fireEvent.pointerDown(li, { isPrimary: true, button: 0, clientX: 10, clientY: 10 });
    fireEvent.pointerMove(document, { isPrimary: true, clientX: 30, clientY: 10 });
    return { started };
  };

  // Начатый жест dnd-kit вешает на document перехват click (`stopPropagation` в capture-фазе) и снимает его через 50 мс после
  // pointerup. Тест, не отпустивший карточку, оставил бы его жить дольше `cleanup()`: он съедал бы клик следующего теста.
  afterEach(async () => {
    fireEvent.pointerUp(document, { isPrimary: true });
    await new Promise((resolve) => setTimeout(resolve, 60));
  });

  it('карточка Backlog тянется за порог 4 px, предмет — card с проектом, номером и заголовком', async () => {
    const { started } = dragFrom(make('backlog'));
    await act(async () => {});
    expect(started).toHaveBeenCalledTimes(1);
    const event = started.mock.calls[0]?.[0] as { active: { data: { current?: { item?: unknown } } } };
    expect(event.active.data.current?.item).toEqual({ kind: 'card', projectPath: '/p', id: 'b-001', index: 0, title: 'Task' });
  });

  it('карточка в sending и карточки Review, In progress, Done не тащатся', async () => {
    useBoardStore.setState({ sending: new Map([['/p#b-001', 'S01']]) });
    let result = dragFrom(make('backlog'));
    await act(async () => {});
    expect(result.started).not.toHaveBeenCalled();
    cleanup();
    useBoardStore.setState({ sending: new Map() });
    for (const state of ['in-progress', 'review', 'done'] as const) {
      result = dragFrom(make(state));
      await act(async () => {});
      expect(result.started).not.toHaveBeenCalled();
      cleanup();
    }
  });

  it('клик по заголовку открывает карточку: порог 4 px его не съедает', () => {
    const { started, onOpen } = mount(make('backlog'));
    const title = screen.getByText('Task');
    // Клик без сдвига: нажатие и отпускание на месте, затем click. Жест не начинается, перехвата click нет.
    fireEvent.pointerDown(title, { isPrimary: true, button: 0, clientX: 10, clientY: 10 });
    fireEvent.pointerUp(document, { isPrimary: true, clientX: 10, clientY: 10 });
    fireEvent.click(title);
    expect(started).not.toHaveBeenCalled();
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it('In progress и Review показывают ход и значки с подсказкой-подписью', () => {
    const sessions = ['lead', 'front', 'back', 'tests', 'docs', 'review'].map((label, i) => makeSession(`s-0${i + 1}`, label));
    const room = { ...makeRoom('r-01', 'Room'), members: sessions.map(session => session.id), lead: 's-01' };
    const entry = makeWork('w-01', { projectPath: '/p', sessions, rooms: [room] });
    const items: PlanItem[] = [1, 2, 3, 4].map(id => ({
      id, title: `Item ${id}`, owner: 's-01', scope: 'src', after: [], criteria: [], verifier: null,
      status: id === 1 ? 'verified' : 'in_progress', evidence: null, note: null, log: [],
    }));
    entry.map.plans = [{
      id: 'pl-01', roomId: room.id, rev: 1, mode: 'verified', status: 'active', goal: 'Goal', items, backlog: [],
      acceptedAt: '2026-12-13T10:00:00Z', completedAt: null, cancelledAt: null, completionSummary: null,
    }];
    const activity = activityMap(sessions.map(session => makeActivity({
      projectPath: '/p', workId: 'w-01', sessionId: session.id,
    }, 'working')));
    useWorksStore.setState({ entries: [entry] });
    useActivityStore.setState({ byRef: activity });
    const withPlan = targetInfo({ kind: 'room', entry, room }, activity, new Date());
    for (const state of ['in-progress', 'review'] as const) {
      render(<ul><BoardCardView bridge={bridge} card={make(state, { taken: 'w-01/r-01' })} target={state === 'review' ? null : withPlan} onOpen={vi.fn()} /></ul>);
      const line = document.querySelector('[data-board-plan]') as HTMLElement;
      expect(line.textContent).toContain('1/4 verified');
      const group = screen.getByRole('group', { name: S.roomBoard.working });
      expect(within(group).getByTitle('S02 front').querySelector('[data-agent-colour]')).toBeTruthy();
      expect(within(group).getByTitle('S03 back')).toBeTruthy();
      expect(group.textContent).toContain(S.roomBoard.moreItems(2));
      cleanup();
    }
  });

  it('без plan карточка как раньше', () => {
    render(<ul><BoardCardView bridge={bridge} card={make('in-progress', { taken: 'w-01/s-01' })} target={live} onOpen={vi.fn()} /></ul>);
    expect(document.querySelector('[data-board-plan]')).toBeNull();
    cleanup();
    const withPlan: TargetInfo = { ...live, plan: { progress: '0/1 verified', working: [], more: 0 } };
    render(<ul><BoardCardView bridge={bridge} card={make('backlog')} target={withPlan} onOpen={vi.fn()} /></ul>);
    expect(document.querySelector('[data-board-plan]')).toBeNull();
    cleanup();
    render(<ul><BoardCardView bridge={bridge} card={make('in-progress', { taken: 'w-01/s-01' })} target={withPlan} onOpen={vi.fn()} /></ul>);
    expect(document.querySelector('[data-board-plan]')?.textContent).toBe('0/1 verified');
    expect(screen.queryByRole('group', { name: S.roomBoard.working })).toBeNull();
  });
});

describe('BoardCardView · диспетчер', () => {
  const record = (patch: Partial<DispatchView> = {}): DispatchView => ({
    id: 'bd7', cardProjectPath: '/p', workProjectPath: '/p', cardId: 'b-001', workId: 'w-01', trigger: 'delegate',
    target: { kind: 'role', role: 'builtin:executor' }, provider: 'claude', model: null, worktree: false, prompt: '',
    state: 'waiting', reason: null, detail: '', startAt: new Date(Date.now() + 118_000).toISOString(), attempts: 0, label: null, runRef: null,
    lastSeenAt: null, doneAt: null, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), ...patch,
  });
  const put = (rows: DispatchView[], supported = true): void => { useDispatchStore.setState({ supported, rows: new Map([['/p', rows]]) }); };

  const mira = { stem: 'mira', name: 'Mira North', color: 'teal', mode: 'session' } as const;

  it.each(['active', 'archived'] as const)('uses the exact Review author dispatch when the linked work is %s', status => {
    const reviewAt = '2026-12-13T10:00:00Z';
    const repo = makeWork('w-01', { projectPath: '/p', sessions: [
      makeSession('s-01', 'Main', { boardReports: [{ cardIds: ['b-001'], reviewAt, summary: 'Main checkout report', artifacts: [] }] }),
    ] });
    const linked = makeWork('w-01', { projectPath: '/p/wt', status, sessions: [
      makeSession('s-01', 'Author', { lifecycle: 'closed',
        boardReports: [{ cardIds: ['b-001'], reviewAt, summary: 'Linked checkout report', artifacts: [] }] }),
    ] });
    useWorksStore.setState({ entries: [repo, linked] });
    const taken = 'w-01/s-01';
    const card = make('review', { taken, review: reviewAt });
    if (status === 'active') card.project = { ...card.project, paths: ['/p', '/p/wt'] };
    useDispatchStore.setState({ supported: true });
    render(<ul><BoardCardView bridge={bridge} card={card} target={null} onOpen={vi.fn()} /></ul>);

    expect(screen.queryByText('Main checkout report')).toBeNull();
    act(() => put([record({ state: 'done', runRef: taken, workProjectPath: '/p/wt' }),
      record({ id: 'bd8', state: 'done', trigger: 'rule:review', runRef: taken })]));
    expect(screen.getByText('Linked checkout report')).toBeTruthy();

    act(() => useWorksStore.setState({ entries: [repo] }));
    expect(screen.getByText(S.board.reviewResult.noTarget)).toBeTruthy();
    expect(screen.queryByText('Main checkout report')).toBeNull();
    expect(screen.queryByText('Linked checkout report')).toBeNull();
  });

  it('показывает ошибку текущего запуска правила под карточкой Review', () => {
    const review = '2026-12-01T00:00:00.000Z';
    put([record({ trigger: 'rule:review', state: 'failed', reason: 'start-failed', detail: 'Provider unavailable', createdAt: review })]);
    render(<ul><BoardCardView bridge={bridge} card={make('review', { review })} target={null} onOpen={vi.fn()} rule={{ agent: 'Reviewer', projectPath: '/p' }} /></ul>);
    expect(screen.getByText('Review run failed: Provider unavailable')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Start Reviewer' })).toBeNull();
  });

  it('длинная причина от CLI (12.10): обрезана тремя строками, целиком — по наведению, разметка и ссылки — просто текст', () => {
    const detail = `boom <img src=x> [link](https://example.invalid) ${'x'.repeat(180)}`;
    put([record({ state: 'failed', reason: 'start-failed', detail, attempts: 1 })]);
    render(<ul><BoardCardView bridge={bridge} card={make('backlog', {})} target={null} onOpen={vi.fn()} /></ul>);
    const line = document.querySelector<HTMLElement>('[data-board-dispatch="failed"]')!;
    expect(line.textContent).toContain(detail);
    expect(line.title).toBe(line.textContent);
    expect(line.className).toContain('line-clamp-3');
    expect(line.querySelector('a, img')).toBeNull();
  });

  it('не принимает запись исполнения или предыдущего визита в Review за текущий запуск проверки', () => {
    const review = '2026-12-01T00:00:00.000Z';
    put([
      record({ trigger: 'rule:in-progress', state: 'done' }),
      record({ id: 'bd8', trigger: 'rule:review', state: 'failed', createdAt: '2026-11-30T00:00:00.000Z' }),
    ]);
    render(<ul><BoardCardView bridge={bridge} card={make('review', { review })} target={null} onOpen={vi.fn()} rule={{ agent: 'Reviewer', projectPath: '/p' }} /></ul>);
    expect(screen.getByRole('button', { name: 'Start Reviewer' })).toBeTruthy();
    expect(screen.queryByText(/^Review run failed:/)).toBeNull();
  });

  it('показывает аватар, имя, провайдер, режим и полосу отсчёта', () => {
    vi.useFakeTimers();
    try {
      put([record({ agent: mira })]);
      render(<ul><BoardCardView bridge={bridge} card={make('backlog')} target={null} onOpen={vi.fn()} /></ul>);
      const identity = screen.getByText('Mira North').parentElement!.parentElement!;
      expect(within(identity).getByText('MN')).toBeTruthy();
      expect(within(identity).getByText('Claude · Works in a session')).toBeTruthy();
      expect(screen.getByText('Starts in 1:58')).toBeTruthy();
      const bar = screen.getByRole('progressbar') as HTMLProgressElement;
      const before = bar.value;
      act(() => { vi.advanceTimersByTime(2000); });
      expect(screen.getByText('Starts in 1:56')).toBeTruthy();
      expect(bar.value).toBeGreaterThan(before);
    } finally { cleanup(); vi.useRealTimers(); }
  });

  it('показывает итог агента в Review, пока сессия есть в карте работы', () => {
    act(() => { useWorksStore.setState({ entries: [makeWork('w-01', { projectPath: '/p', sessions: [
      makeSession('s-01', 'Mira North', { result: 'done', summary: 'Updated the docs' }),
    ] })] }); });
    put([record({ agent: mira, state: 'done', runRef: 'w-01/s-01' })]);
    render(<ul><BoardCardView bridge={bridge} card={make('review', { taken: 'w-01/s-01' })} target={live} onOpen={vi.fn()} /></ul>);
    expect(screen.getByText('Mira North')).toBeTruthy();
    expect(screen.getByText('Done · Updated the docs')).toBeTruthy();
    expect(names()).toEqual(['accept', 'return']);
  });

  const fixer = { stem: 'bug-fixer', name: 'Bug fixer', color: 'olive', mode: 'own' } as const;
  const session: TargetInfo = { label: 'S01', word: '', gone: false, focus: { kind: 'session', ref: { projectPath: '/p', workId: 'w-01', sessionId: 's-01' } } };

  it('own (11.5): итог — строка ветки с числом файлов и копированием имени; длинное имя обрезается с подсказкой', async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    const name = 'agent/b-001-1';
    put([record({ agent: fixer, state: 'done', runRef: 'w-01/s-01', branch: name, filesChanged: 3 })]);
    render(<ul><BoardCardView bridge={bridge} card={make('review', { taken: 'w-01/s-01' })} target={live} onOpen={vi.fn()} /></ul>);
    const line = document.querySelector('[data-board-branch="branch"]')!;
    expect(line.textContent).toBe(`${S.board.dispatch.branch}${name}3 files changed`);
    const code = line.querySelector('[data-board-branch-name]')!;
    expect(code.className).toContain('truncate');
    expect(code.getAttribute('title')).toBe(name);
    fireEvent.click(within(line as HTMLElement).getByRole('button', { name: S.board.dispatch.copyName }));
    expect(writeText).toHaveBeenCalledWith(name);
    expect(await within(line as HTMLElement).findByRole('button', { name: S.board.dispatch.copied })).toBeTruthy();
  });

  it('own (11.5): ветка уже была — ссылка refs/parley/… с подписью; ничего не изменилось — Nothing changed; 1 файл — единственное число', () => {
    const ref = 'refs/parley/agent-copies/bd7-1';
    put([record({ agent: fixer, state: 'done', reason: 'branch-exists', branch: ref, filesChanged: 1 })]);
    render(<ul><BoardCardView bridge={bridge} card={make('review')} target={null} onOpen={vi.fn()} /></ul>);
    const kept = document.querySelector('[data-board-branch="kept"]')!;
    expect(kept.textContent).toContain(`${S.board.dispatch.branchKept}${ref}`);
    expect(kept.textContent).toContain('1 file changed');
    expect(kept.textContent).toContain(S.board.dispatch.branchKeptHint);
    cleanup();
    put([record({ agent: fixer, state: 'done', detail: 'Nothing changed', branch: null, filesChanged: 0 })]);
    render(<ul><BoardCardView bridge={bridge} card={make('review')} target={null} onOpen={vi.fn()} /></ul>);
    expect(document.querySelector('[data-board-branch="nothing"]')!.textContent).toBe(S.board.dispatch.nothingChanged);
    cleanup();
    // Итог агента `session` строки ветки не имеет.
    put([record({ agent: mira, state: 'done', branch: 'agent/b-001-1', filesChanged: 2 })]);
    render(<ul><BoardCardView bridge={bridge} card={make('review')} target={null} onOpen={vi.fn()} /></ul>);
    expect(document.querySelector('[data-board-branch]')).toBeNull();
  });

  it('own: захват пропустил вложенные репозитории — строка итога называет их число; без пропусков строки нет', () => {
    put([record({ agent: fixer, state: 'done', runRef: 'w-01/s-01', branch: 'agent/b-001-1', filesChanged: 1, detail: 'Skipped 2 nested git repositories' })]);
    render(<ul><BoardCardView bridge={bridge} card={make('review', { taken: 'w-01/s-01' })} target={live} onOpen={vi.fn()} /></ul>);
    expect(document.querySelector('[data-board-dispatch="done"]')!.textContent).toBe(`${S.board.dispatch.agentDone} · ${S.board.dispatch.skippedRepositories(2)}`);
    cleanup();
    put([record({ agent: fixer, state: 'done', runRef: 'w-01/s-01', branch: 'agent/b-001-1', filesChanged: 1, detail: '' })]);
    render(<ul><BoardCardView bridge={bridge} card={make('review', { taken: 'w-01/s-01' })} target={live} onOpen={vi.fn()} /></ul>);
    expect(document.querySelector('[data-board-dispatch="done"]')!.textContent).toBe(S.board.dispatch.agentDone);
  });

  it('own (11.5): capturing — «Collecting the changes…»; живая запись own не ведёт в сессию, session ведёт', () => {
    put([record({ agent: fixer, state: 'capturing', runRef: 'w-01/s-01', attempts: 1 })]);
    render(<ul><BoardCardView bridge={bridge} card={make('review', { taken: 'w-01/s-01' })} target={session} onOpen={vi.fn()} /></ul>);
    expect(document.querySelector('[data-board-dispatch="capturing"]')!.textContent).toBe(S.board.dispatch.capturing);
    expect(screen.queryByRole('button', { name: 'S01 Claude' })).toBeNull();
    expect(document.querySelector('[data-board-target="own"]')!.textContent).toBe('S01 Claude');
    cleanup();
    put([record({ agent: fixer, state: 'running', runRef: 'w-01/s-01', attempts: 1 })]);
    render(<ul><BoardCardView bridge={bridge} card={make('in-progress', { taken: 'w-01/s-01' })} target={session} onOpen={vi.fn()} /></ul>);
    expect(screen.queryByRole('button', { name: 'S01' })).toBeNull();
    cleanup();
    put([record({ agent: mira, state: 'running', runRef: 'w-01/s-01', attempts: 1 })]);
    render(<ul><BoardCardView bridge={bridge} card={make('in-progress', { taken: 'w-01/s-01' })} target={session} onOpen={vi.fn()} /></ul>);
    expect(screen.getByRole('button', { name: 'S01' })).toBeTruthy();
  });

  it('own (11.6): «сессия закрыта» не показывается у записи own в capturing и done; у session и у живой own — как было', () => {
    useWorksStore.setState({ entries: [makeWork('w-01', { projectPath: '/p', sessions: [
      makeSession('s-01', 'Claude', { lifecycle: 'closed' }),
    ] })] });
    for (const state of ['capturing', 'done'] as const) {
      put([record({ agent: fixer, state, runRef: 'w-01/s-01', attempts: 1, branch: state === 'done' ? 'agent/b-001-1' : null, filesChanged: state === 'done' ? 1 : null })]);
      render(<ul><BoardCardView bridge={bridge} card={make('review', { taken: 'w-01/s-01' })} target={gone} onOpen={vi.fn()} /></ul>);
      expect(screen.queryByText(S.board.targetGone)).toBeNull();
      cleanup();
    }
    put([record({ agent: fixer, state: 'running', runRef: 'w-01/s-01', attempts: 1 })]);
    render(<ul><BoardCardView bridge={bridge} card={make('in-progress', { taken: 'w-01/s-01' })} target={gone} onOpen={vi.fn()} /></ul>);
    expect(screen.getByText(S.board.targetGone)).toBeTruthy();
    cleanup();
    put([record({ agent: mira, state: 'done', runRef: 'w-01/s-01', attempts: 1 })]);
    render(<ul><BoardCardView bridge={bridge} card={make('review', { taken: 'w-01/s-01' })} target={gone} onOpen={vi.fn()} /></ul>);
    expect(screen.getByText(S.board.targetGone)).toBeTruthy();
  });

  it('own (11.5): в Review во время capturing нет Accept и Return; после done — только Accept, Back to backlog в меню', () => {
    put([record({ agent: fixer, state: 'capturing', runRef: 'w-01/s-01', attempts: 1 })]);
    render(<ul><BoardCardView bridge={bridge} card={make('review', { taken: 'w-01/s-01' })} target={live} onOpen={vi.fn()} /></ul>);
    expect(screen.getByText(S.board.dispatch.capturing)).toBeTruthy();
    expect(names()).toEqual([]);
    cleanup();
    put([record({ agent: fixer, state: 'done', runRef: 'w-01/s-01', attempts: 1, branch: 'agent/b-001-1', filesChanged: 2 })]);
    render(<ul><BoardCardView bridge={bridge} card={make('review', { taken: 'w-01/s-01' })} target={live} onOpen={vi.fn()} /></ul>);
    expect(names()).toEqual(['accept']);
    openMenu();
    expect(names()).toEqual(['accept', 'backlog']);
    fireEvent.click(screen.getByText(S.board.accept));
    expect(actions.moveCard).toHaveBeenCalledWith(bridge, expect.anything(), 'done');
    cleanup();
    // Агент `session` в Review сохраняет Return.
    put([record({ agent: mira, state: 'done', runRef: 'w-01/s-01', attempts: 1 })]);
    render(<ul><BoardCardView bridge={bridge} card={make('review', { taken: 'w-01/s-01' })} target={live} onOpen={vi.fn()} /></ul>);
    expect(names()).toEqual(['accept', 'return']);
  });

  it('пунктирная кнопка без записи открывает существующий Delegate', async () => {
    put([]);
    bridge.call.mockResolvedValue({ providers: [], agents: [], roles: [], entries: [] });
    render(<ul><BoardCardView bridge={bridge} card={make('backlog')} target={null} onOpen={vi.fn()} /></ul>);
    const assign = screen.getByRole('button', { name: 'Assign an agent' });
    expect(assign.className).toContain('border-dashed');
    await act(async () => { fireEvent.click(assign); });
    expect(screen.getByText(S.board.dispatch.delegateTitle)).toBeTruthy();
  });

  it('добавляет текущий шаг только после появления карточки и показывает detail из активности', async () => {
    vi.useFakeTimers();
    const host = useHostStore.getState();
    const ref = { projectPath: '/p', workId: 'w-01', sessionId: 's-01' };
    let visible!: (show: boolean) => void;
    vi.stubGlobal('IntersectionObserver', class {
      constructor(private callback: IntersectionObserverCallback) {}
      observe(target: Element): void {
        visible = show => this.callback([{ target, isIntersecting: show } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
      }
      disconnect(): void {}
    });
    const at = new Date().toISOString();
    const current = { id: 'opaque', at, category: 'execute', status: 'running' };
    bridge.call.mockResolvedValue({ revision: 1, availability: 'available', current, recent: [current], truncated: false });
    useHostStore.setState({ status: { state: 'connected', hostVersion: '1', methods: ['feed.progress'] }, connections: 1 });
    useActivityStore.setState({ byRef: activityMap([makeActivity(ref, 'working', { lastEventAt: at })]) });
    put([record({ agent: mira, state: 'running', runRef: 'w-01/s-01', startAt: at })]);
    try {
      render(<ul><BoardCardView bridge={bridge} card={make('in-progress', { taken: 'w-01/s-01' })} target={live} onOpen={vi.fn()} /></ul>);
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(screen.getByText('Working · 0 sec')).toBeTruthy();
      expect(bridge.call).not.toHaveBeenCalled();
      act(() => { visible(true); });
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(bridge.call).toHaveBeenCalledTimes(1);
      expect(bridge.call).toHaveBeenCalledWith('feed.progress', { ref });
      expect(screen.getByText('Working · 0 sec · running a command')).toBeTruthy();
      act(() => { useActivityStore.setState({ byRef: activityMap([makeActivity(ref, 'blocked', {
        need: makeNeed('approval', { detail: 'pnpm install' }),
      })]) }); });
      expect(screen.getByText('Waits for you · pnpm install')).toBeTruthy();
      act(() => { useActivityStore.setState({ byRef: activityMap([makeActivity(ref, 'blocked')]) }); });
      expect(screen.getByText('Waits for you')).toBeTruthy();
      await act(async () => { await vi.advanceTimersByTimeAsync(12_000); });
      expect(bridge.call).toHaveBeenCalledTimes(1);
    } finally {
      cleanup();
      useHostStore.setState(host);
      useActivityStore.setState({ byRef: {} });
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('без флага записи не видны, карточка как сегодня', () => {
    put([record()], false);
    render(<ul><BoardCardView bridge={bridge} card={make('backlog')} target={null} onOpen={vi.fn()} /></ul>);
    expect(names()).toEqual(['send-to']);
    expect(document.querySelector('[data-board-dispatch]')).toBeNull();
  });

  it('waiting — Start now и Cancel зовут свои методы, «Send to…» нет', () => {
    put([record()]);
    render(<ul><BoardCardView bridge={bridge} card={make('backlog')} target={null} onOpen={vi.fn()} /></ul>);
    expect(names()).toEqual(['dispatch-start-now', 'dispatch-cancel']);
    expect(screen.getByText(/^Starts in 1:\d\d · Executor · Claude$/)).toBeTruthy();
    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(document.querySelector('[data-board-agent]')).toBeNull();
    fireEvent.click(screen.getByText(S.board.dispatch.startNow));
    expect(bridge.call).toHaveBeenCalledWith('board.dispatch.startNow', { rowId: 'bd7' });
    fireEvent.click(screen.getByText(S.board.dispatch.cancel));
    expect(bridge.call).toHaveBeenCalledWith('board.dispatch.cancel', { rowId: 'bd7' });
  });

  it('starting — строка без кнопок', () => {
    put([record({ state: 'starting' })]);
    render(<ul><BoardCardView bridge={bridge} card={make('backlog')} target={null} onOpen={vi.fn()} /></ul>);
    expect(names()).toEqual([]);
    expect(screen.getByText('Starting…')).toBeTruthy();
  });

  it('needs-you — Keep waiting и Back to backlog', () => {
    put([record({ state: 'needs-you', reason: 'silent', attempts: 1 })]);
    render(<ul><BoardCardView bridge={bridge} card={make('in-progress', { taken: 'w-01/s-01' })} target={live} onOpen={vi.fn()} /></ul>);
    expect(names()).toEqual(['dispatch-keep-waiting', 'back-visible']);
    expect(screen.getByText(S.board.dispatch.noActivity)).toBeTruthy();
    fireEvent.click(screen.getByText(S.board.dispatch.keepWaiting));
    expect(bridge.call).toHaveBeenCalledWith('board.dispatch.keepWaiting', { rowId: 'bd7' });
    fireEvent.click(screen.getByText(S.board.backToBacklog));
    expect(actions.moveCard).toHaveBeenCalledWith(bridge, expect.anything(), 'backlog');
  });

  it('failed — Start again и Clear; три попытки — Start again выключена с подсказкой', () => {
    put([record({ state: 'failed', reason: 'session-closed', attempts: 1 })]);
    render(<ul><BoardCardView bridge={bridge} card={make('backlog')} target={null} onOpen={vi.fn()} /></ul>);
    expect(names()).toEqual(['dispatch-start-again', 'dispatch-clear', 'send-to', 'delegate']);
    fireEvent.click(screen.getByText(S.board.dispatch.startAgain));
    expect(bridge.call).toHaveBeenCalledWith('board.dispatch.retry', { rowId: 'bd7' });
    cleanup();
    put([record({ state: 'failed', reason: 'session-closed', attempts: 3 })]);
    render(<ul><BoardCardView bridge={bridge} card={make('backlog')} target={null} onOpen={vi.fn()} /></ul>);
    const again = screen.getByText(S.board.dispatch.startAgain).closest('button')!;
    expect(again.hasAttribute('disabled')).toBe(true);
    expect(again.getAttribute('title')).toBe(S.board.dispatch.attemptsUsed(3));
  });

  it('return-failed на In progress — строка и Back to backlog', () => {
    put([record({ state: 'failed', reason: 'return-failed', detail: 'the session was closed' })]);
    render(<ul><BoardCardView bridge={bridge} card={make('in-progress', { taken: 'w-01/s-01' })} target={live} onOpen={vi.fn()} /></ul>);
    expect(screen.getByText(/move it back by hand\.$/)).toBeTruthy();
    expect(names()).toEqual(['back-visible']);
  });

  it('directs a cancelled scheduled card to Run now and keeps Clear available', () => {
    put([record({ trigger: 'schedule', state: 'cancelled', reason: 'start-failed' })]);
    render(<ul><BoardCardView bridge={bridge} card={make('backlog')} target={null} onOpen={vi.fn()} /></ul>);
    expect(screen.getByText(S.board.dispatch.scheduledCardRetry)).toBeTruthy();
    expect(names()).toEqual(['dispatch-clear', 'send-to', 'delegate']);
  });

  it('отсчёт тикает раз в секунду только у ждущей записи', () => {
    vi.useFakeTimers();
    try {
      const spy = vi.spyOn(globalThis, 'setInterval');
      put([record({ state: 'running', attempts: 1 })]);
      render(<ul><BoardCardView bridge={bridge} card={make('in-progress', { taken: 'w-01/s-01' })} target={live} onOpen={vi.fn()} /></ul>);
      expect(spy.mock.calls.filter(call => call[1] === 1000)).toHaveLength(0);
      cleanup();
      put([record({ startAt: new Date(Date.now() + 118_000).toISOString() })]);
      render(<ul><BoardCardView bridge={bridge} card={make('backlog')} target={null} onOpen={vi.fn()} /></ul>);
      expect(screen.getByText(/^Starts in 1:5[5-9]|^Starts in 1:58/)).toBeTruthy();
      act(() => { vi.advanceTimersByTime(3000); });
      expect(screen.getByText(/^Starts in 1:5[0-9]/)).toBeTruthy();
      expect(spy.mock.calls.filter(call => call[1] === 1000).length).toBeGreaterThan(0);
    } finally { vi.restoreAllMocks(); vi.useRealTimers(); }
  });

  it('длинная роль усекается с title', () => {
    put([record({ target: { kind: 'role', role: 'parley:' + 'x'.repeat(80) } })]);
    render(<ul><BoardCardView bridge={bridge} card={make('backlog')} target={null} onOpen={vi.fn()} /></ul>);
    const line = document.querySelector('[data-board-dispatch] span')!;
    expect(line.className).toContain('truncate');
    expect(line.getAttribute('title')).toContain('X' + 'x'.repeat(79));
  });

  it('running: сессия спрашивает человека или запуск ждёт согласия — «Waits for you», иначе From the board', () => {
    put([record({ state: 'running', attempts: 1, runRef: 'w-01/s-01' })]);
    const view = <ul><BoardCardView bridge={bridge} card={make('in-progress', { taken: 'w-01/s-01' })} target={live} onOpen={vi.fn()} /></ul>;
    render(view);
    expect(screen.getByText('From the board · attempt 1 of 3')).toBeTruthy();
    act(() => { useActivityStore.setState({ byRef: activityMap([makeActivity({ projectPath: '/p', workId: 'w-01', sessionId: 's-01' }, 'blocked')]) }); });
    expect(screen.getByText('Waits for you: the session asks you something')).toBeTruthy();
    act(() => { useActivityStore.setState({ byRef: {} }); });
    expect(screen.getByText('From the board · attempt 1 of 3')).toBeTruthy();
    useWorksStore.setState({ entries: [makeWork('w-01', { projectPath: '/p', sessions: [makeSession('s-01', 'Codex', { provider: 'codex', lifecycle: 'pending' })] })] });
    act(() => { useConsentsStore.setState({ cards: [{ id: 'c1', kind: 'folder-trust', state: 'pending', projectPath: '/p', folder: '/p', requestedBy: { source: 'launch' } } as never] }); });
    expect(screen.getByText('Waits for you: the launch needs your consent')).toBeTruthy();
    act(() => { useConsentsStore.setState({ cards: [] }); useActivityStore.setState({ byRef: {} }); });
  });

  it('карточка без записи не перерисовывается от активности и согласий', () => {
    let commits = 0;
    render(<ul><Profiler id="card" onRender={() => { commits += 1; }}><BoardCardView bridge={bridge} card={make('backlog')} target={null} onOpen={vi.fn()} /></Profiler></ul>);
    const before = commits;
    act(() => { useActivityStore.setState({ byRef: activityMap([makeActivity({ projectPath: '/p', workId: 'w-01', sessionId: 's-01' }, 'working')]) }); });
    act(() => { useConsentsStore.setState({ cards: [{ id: 'c2', kind: 'folder-trust', state: 'pending', projectPath: '/p', folder: '/p', requestedBy: { source: 'launch' } } as never] }); });
    expect(commits).toBe(before);
    act(() => { useConsentsStore.setState({ cards: [] }); useActivityStore.setState({ byRef: {} }); });
  });

  it('строки причин переносятся до трёх строк, отсчёт остаётся в одной; карточка без записи как раньше', () => {
    put([record({ state: 'failed', reason: 'session-closed', attempts: 1 })]);
    render(<ul><BoardCardView bridge={bridge} card={make('backlog')} target={null} onOpen={vi.fn()} /></ul>);
    const ended = document.querySelector('[data-board-dispatch="failed"]')!;
    expect(ended.className).toContain('line-clamp-3');
    expect(ended.className).toContain('[overflow-wrap:anywhere]');
    expect(ended.className).not.toContain('truncate');
    expect(ended.getAttribute('title')).toContain('the session was closed');
    cleanup();
    put([record({ state: 'needs-you', reason: 'reported-failed', detail: 'tests do not build', attempts: 1 })]);
    render(<ul><BoardCardView bridge={bridge} card={make('in-progress', { taken: 'w-01/s-01' })} target={live} onOpen={vi.fn()} /></ul>);
    expect(document.querySelector('[data-board-dispatch="needs-you"] span')!.className).toContain('line-clamp-3');
    cleanup();
    put([record({ reason: 'limit-work' })]);
    render(<ul><BoardCardView bridge={bridge} card={make('backlog')} target={null} onOpen={vi.fn()} /></ul>);
    const spans = [...document.querySelectorAll('[data-board-dispatch="waiting"] span')];
    expect(spans[0]!.className).toContain('truncate');
    expect(spans[1]!.className).toContain('line-clamp-3');
    cleanup();
    put([]);
    render(<ul><BoardCardView bridge={bridge} card={make('backlog')} target={null} onOpen={vi.fn()} /></ul>);
    expect(document.querySelector('[data-board-dispatch]')).toBeNull();
    expect(names()).toEqual(['send-to', 'delegate']);
  });

  it('запуск рецепта: комната ждёт плана — «Waits for you: the room plan»; план принят — снова From the board; в архиве — Failed', () => {
    const room = { ...makeRoom('r-01', 'Plan'), proposal: { id: 'p-01', from: 's-01', text: 'plan', rev: 0, at: '2026-12-08T10:00:00.000Z', plan: {} as never } };
    useWorksStore.setState({ entries: [makeWork('w-01', { projectPath: '/p', sessions: [makeSession('s-01', 'Lead')], rooms: [room] })] });
    put([record({ state: 'running', attempts: 1, runRef: 'w-01/r-01', target: { kind: 'recipe', recipeId: 'builtin:plan-build' } })]);
    render(<ul><BoardCardView bridge={bridge} card={make('in-progress', { taken: 'w-01/r-01' })} target={live} onOpen={vi.fn()} /></ul>);
    expect(screen.getByText('Waits for you: the room plan')).toBeTruthy();
    act(() => { useWorksStore.setState({ entries: [makeWork('w-01', { projectPath: '/p', sessions: [makeSession('s-01', 'Lead')], rooms: [{ ...room, proposal: { ...room.proposal, plan: undefined } }] })] }); });
    expect(screen.getByText("Waits for you: the room's decision")).toBeTruthy();
    act(() => { useWorksStore.setState({ entries: [makeWork('w-01', { projectPath: '/p', sessions: [makeSession('s-01', 'Lead')], rooms: [{ ...room, proposal: null }] })] }); });
    expect(screen.getByText('From the board · attempt 1 of 3')).toBeTruthy();
    cleanup();
    put([record({ state: 'failed', reason: 'room-archived', attempts: 1 })]);
    render(<ul><BoardCardView bridge={bridge} card={make('backlog')} target={null} onOpen={vi.fn()} /></ul>);
    expect(screen.getByText('Failed: the room was archived')).toBeTruthy();
  });
});
