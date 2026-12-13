import { DndContext, PointerSensor, useSensor, useSensors, type CollisionDetection, type DragEndEvent } from '@dnd-kit/core';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BacklogSnapshot, DispatchView } from '@parley/protocol';
import type { ParleyBridge } from '../../shared/bridge.js';
import { S } from '../../shared/strings.js';
import { layoutCollision } from '../layout/dnd.js';
import { useParleyAgentsStore } from '../parley-agents/agents-store.js';
import { makeSchedule } from '../parley-agents/fixtures.js';
import { useHostStore } from '../store/host.js';
import { useActivityStore } from '../store/activity.js';
import { useUiStore } from '../store/ui.js';
import { useWorksStore } from '../store/works.js';
import { fakeDictationDeps } from '../test-utils/dictation.js';
import { makeRoom, makeSession, makeWork } from '../test-utils/work-fixtures.js';
import { useDictationStore } from '../voice/dictation-store.js';
import type { BacklogRow } from './board-model.js';
import { useBoardStore } from './board-store.js';
import type { BoardSlot } from './board-store.js';
import { useDispatchStore } from './dispatch-store.js';
import { BoardView } from './BoardView.js';

const focus = vi.hoisted(() => ({ applyFocusTarget: vi.fn(() => true), buildFocusTargetDeps: vi.fn(() => ({})) }));
vi.mock('../attention/focus-target.js', () => focus);

const snap = (projectPath: string, items: Partial<BacklogRow>[]): BacklogSnapshot => ({
  projectPath, sharedProjectPath: projectPath, version: 'v1', file: { relativePath: '.parley/backlog.md', exists: true }, rule: 'problems',
  diagnostics: [], suggestions: [],
  items: items.map((item, i) => ({ id: `b-${String(i + 1).padStart(3, '0')}`, title: `Item ${i + 1}`, details: '', checked: false, section: null, ...item })),
});
const slot = (snapshot: BacklogSnapshot, live = true): BoardSlot => ({ snapshot, live });
const call = vi.fn();
const bridge = { call, on: vi.fn(() => () => {}) } as unknown as ParleyBridge;
const column = (name: string): HTMLElement => screen.getByRole('region', { name });
const today = (): string => new Date().toISOString().slice(0, 10);

function fill(slots: [string, BoardSlot][], inboxPath: string | null = null): void {
  useBoardStore.setState({ supported: true, slots: new Map(slots), inboxPath, filter: { kind: 'all' } });
}

/** Голос окна включён, диктовка подставная; снимается в `afterEach`, чтобы запись не пережила тест. */
let disposeDictation: (() => void) | null = null;
function startDictation(): void {
  useUiStore.setState({ ui: { ...useUiStore.getState().ui, voice: { enabled: true, model: 'small', language: 'auto' } } });
  disposeDictation = useDictationStore.getState().configure(fakeDictationDeps('spoken task'));
}
const taskField = (): HTMLTextAreaElement => screen.getByRole('textbox', { name: S.board.taskField }) as HTMLTextAreaElement;

beforeEach(() => {
  useBoardStore.setState({ supported: true, slots: new Map(), inboxPath: null, filter: { kind: 'all' }, cardToOpen: null });
  useWorksStore.setState({ entries: [] });
  useActivityStore.setState({ byRef: {} });
  useDispatchStore.setState({ supported: false, rows: new Map() });
  focus.applyFocusTarget.mockClear();
  call.mockClear();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  disposeDictation?.();
  disposeDictation = null;
});

describe('BoardView', () => {
  it('четыре колонки с числами', () => {
    fill([['/p', slot(snap('/p', [{}, {}, { taken: 'w-01/s-01' }, { taken: 'w-01/s-01', review: '2026-11-01T00:00:00Z' }, { checked: true, done: today() }]))]]);
    render(<BoardView bridge={bridge} />);
    const count = (name: string): string | null => column(name).querySelector('[data-board-count]')!.textContent;
    expect(count(S.board.columns.backlog)).toBe('2');
    expect(count(S.board.columns.inProgress)).toBe('1');
    expect(count(S.board.columns.review)).toBe('1');
    expect(count(S.board.columns.done)).toBe('1');
  });

  it('фильтр по проекту и No project', () => {
    fill([['/a', slot(snap('/a', [{ title: 'From A' }]))], ['/b', slot(snap('/b', [{ title: 'From B' }]))], ['/inbox', slot(snap('/inbox', [{ title: 'Loose' }]))]], '/inbox');
    render(<BoardView bridge={bridge} />);
    const select = screen.getByLabelText(S.board.filter) as HTMLSelectElement;
    expect(screen.getByText('From A')).toBeTruthy();
    expect(screen.getByText('Loose')).toBeTruthy();
    fireEvent.change(select, { target: { value: 'p:/a' } });
    expect(screen.getByText('From A')).toBeTruthy();
    expect(screen.queryByText('From B')).toBeNull();
    fireEvent.change(select, { target: { value: 'inbox' } });
    expect(screen.getByText('Loose')).toBeTruthy();
    expect(screen.queryByText('From A')).toBeNull();
  });

  it('Show older раскрывает старые Done', () => {
    fill([['/p', slot(snap('/p', [{ title: 'Fresh', checked: true, done: today() }, { title: 'Ancient', checked: true, done: '2020-01-01' }]))]]);
    render(<BoardView bridge={bridge} />);
    expect(screen.queryByText('Ancient')).toBeNull();
    fireEvent.click(screen.getByText(S.board.showOlder(1)));
    expect(screen.getByText('Ancient')).toBeTruthy();
    fireEvent.click(screen.getByText(S.board.hideOlder));
    expect(screen.queryByText('Ancient')).toBeNull();
  });

  it('In progress показывает цель и состояние, закрытая цель помечена', () => {
    const open = makeSession('s-01', 'backend');
    const closed = makeSession('s-02', 'old', { lifecycle: 'closed' });
    useWorksStore.setState({ entries: [makeWork('w-01', { projectPath: '/p', sessions: [open, closed] })] });
    fill([['/p', slot(snap('/p', [{ title: 'Live', taken: 'w-01/s-01' }, { title: 'Dead', taken: 'w-01/s-02' }]))]]);
    render(<BoardView bridge={bridge} />);
    const cards = within(column(S.board.columns.inProgress));
    expect(cards.getByText(/^S01/)).toBeTruthy();
    expect(cards.getAllByText(S.board.targetGone).length).toBe(1);
  });

  it('клик по цели открывает комнату', () => {
    const lead = makeSession('s-01', 'lead');
    const room = { ...makeRoom('r-01', 'Planning'), members: ['s-01'], lead: 's-01' };
    useWorksStore.setState({ entries: [makeWork('w-01', { projectPath: '/p', sessions: [lead], rooms: [room] })] });
    fill([['/p', slot(snap('/p', [{ taken: 'w-01/r-01' }]))]]);
    render(<BoardView bridge={bridge} />);
    fireEvent.click(screen.getByText('Planning'));
    expect(focus.applyFocusTarget).toHaveBeenCalledWith({ kind: 'room', projectPath: '/p', workId: 'w-01', roomId: 'r-01' }, expect.anything());
  });

  it('пустая доска приглашает записать задачу', () => {
    fill([['/p', slot(snap('/p', []))]]);
    render(<BoardView bridge={bridge} />);
    expect(screen.getByText(S.board.empty)).toBeTruthy();
    expect(screen.getByText(S.board.emptyHint)).toBeTruthy();
  });

  it('старый хост — только unavailable', () => {
    useBoardStore.setState({ supported: false });
    render(<BoardView bridge={bridge} />);
    expect(screen.getByText(S.board.unavailable)).toBeTruthy();
    expect(screen.queryByLabelText(S.board.filter)).toBeNull();
    expect(screen.queryByRole('region')).toBeNull();
  });

  it('проект без live — Refresh и подсказка', () => {
    fill([['/p', slot(snap('/p', [{}]), false)]]);
    render(<BoardView bridge={bridge} />);
    expect(screen.getByText(S.board.liveUnavailable)).toBeTruthy();
    expect(screen.getByText(S.board.refresh)).toBeTruthy();
  });

  it('ссылка на карточку ждёт снимок нужного проекта и открывает карточку один раз', async () => {
    fill([['/p', slot(snap('/p', []))], ['/other', slot(snap('/other', [{ id: 'b-031', title: 'Wrong project' }]))]]);
    useBoardStore.setState({ filter: { kind: 'project', path: '/p' }, cardToOpen: { projectPath: '/p', id: 'b-031' } });
    render(<BoardView bridge={bridge} />);
    expect(screen.queryByRole('dialog')).toBeNull();
    act(() => useBoardStore.getState().apply(snap('/p', [{ id: 'b-031', title: 'Scheduled task', details: 'Created from a timer' }])));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Created from a timer')).toBeTruthy();
    expect(useBoardStore.getState().cardToOpen).toBeNull();
  });

  it('открытая карточка показывает историю', () => {
    const lead = makeSession('s-01', 'backend');
    useWorksStore.setState({ entries: [makeWork('w-01', { projectPath: '/p', sessions: [lead] })] });
    const stamp = new Date(Date.now() - 3 * 3600_000).toISOString();
    fill([['/p', slot(snap('/p', [{ title: 'Open me', details: 'Long details', by: 'S09', taken: 'w-01/s-01', created: stamp, sent: stamp, review: stamp }]))]]);
    render(<BoardView bridge={bridge} />);
    fireEvent.click(screen.getByText('Open me'));
    const dialog = within(screen.getByRole('dialog'));
    expect(dialog.getByText('Long details')).toBeTruthy();
    expect(dialog.getByText(S.board.activity)).toBeTruthy();
    expect(dialog.getByText(/^Created /)).toBeTruthy();
    expect(dialog.getByText(/^Sent to S01/)).toBeTruthy();
    expect(dialog.getByText(/^Reported done /)).toBeTruthy();
    expect(dialog.getByText(new RegExp(S.board.byAgent('S09')))).toBeTruthy();
  });

  describe('Review across checkouts with the same work and session IDs', () => {
    const review = '2026-12-13T10:00:00Z';
    const main = makeWork('w-01', { projectPath: '/repo', sessions: [
      makeSession('s-01', 'Main checkout'), makeSession('s-02', 'Reviewer'),
    ] });
    const author = makeSession('s-01', 'Linked author', {
      boardReports: [
        { cardIds: ['b-001'], reviewAt: '2026-12-13T09:00:00Z', summary: 'Earlier submission', artifacts: [] },
        { cardIds: ['b-001'], reviewAt: review, summary: 'Current submission', artifacts: [] },
      ],
    });
    const linked = makeWork('w-01', { projectPath: '/repo/wt', sessions: [author] });
    const archived = makeWork('w-01', { projectPath: '/repo/wt', status: 'archived', sessions: [author] });
    const run: DispatchView = {
      id: 'bd1', cardProjectPath: '/repo', workProjectPath: '/repo/wt', cardId: 'b-001', workId: 'w-01',
      trigger: 'delegate', target: { kind: 'role', role: 'builtin:executor' }, provider: 'claude', model: null,
      worktree: false, prompt: '', state: 'done', reason: null, detail: '', attempts: 1,
      startAt: '2026-12-13T09:30:00Z', createdAt: '2026-12-13T09:30:00Z', updatedAt: review,
      label: null, runRef: 'w-01/s-01', lastSeenAt: null, doneAt: review,
    };
    const snapshot = snap('/repo', [{ taken: 'w-01/s-01', review }]);
    const reviewColumn = () => within(column(S.board.columns.review));
    const openReturn = () => {
      fireEvent.click(reviewColumn().getByRole('button', { name: S.board.return }));
      fireEvent.change(reviewColumn().getByRole('textbox', { name: S.board.returnNote }), { target: { value: 'Please revise' } });
    };

    beforeEach(() => {
      fill([['/repo', slot(snapshot)]]);
      useWorksStore.setState({ entries: [main, linked] });
      useDispatchStore.setState({ supported: true, rows: new Map([['/repo', [run]]]) });
      call.mockResolvedValue(snapshot);
    });

    it.each([
      ['archived', [main, archived], 'Current submission'],
      ['missing', [main], S.board.reviewResult.noTarget],
    ] as const)('discards an open Return when the exact author is %s and the main duplicate stays active', (_state, entries, summary) => {
      render(<BoardView bridge={bridge} />);
      openReturn();
      act(() => {
        fill([['/repo', slot(snapshot)]]);
        useWorksStore.setState({ entries: [...entries] });
      });
      const reviewCard = reviewColumn();
      expect(reviewCard.getByText(summary)).toBeTruthy();
      expect(reviewCard.queryByRole('textbox', { name: S.board.returnNote })).toBeNull();
      expect(reviewCard.queryByRole('button', { name: /Main checkout/ })).toBeNull();
      const feedback = reviewCard.getByRole<HTMLButtonElement>('button', { name: S.board.return });
      expect(feedback.disabled).toBe(true);
      fireEvent.click(feedback);
      expect(call).not.toHaveBeenCalled();
      fireEvent.click(reviewCard.getByRole('button', { name: S.board.reviewResult.open }));
      expect(within(screen.getByRole('dialog')).queryByRole('button', { name: S.board.openSession })).toBeNull();
    });

    it('discards feedback when the resolved checkout changes with the same taken reference', () => {
      render(<BoardView bridge={bridge} />);
      openReturn();
      act(() => {
        useDispatchStore.setState({ rows: new Map([['/repo', [{ ...run, workProjectPath: '/repo' }]]]) });
      });
      const reviewCard = reviewColumn();
      expect(reviewCard.queryByRole('textbox', { name: S.board.returnNote })).toBeNull();
      fireEvent.click(reviewCard.getByRole('button', { name: S.board.return }));
      expect(reviewCard.getByRole<HTMLTextAreaElement>('textbox', { name: S.board.returnNote }).value).toBe('');
      expect(call).not.toHaveBeenCalled();
    });

    it('discards feedback on another visit to Review by the same author', () => {
      render(<BoardView bridge={bridge} />);
      openReturn();
      act(() => useBoardStore.getState().apply(snap('/repo', [{ taken: 'w-01/s-01', review: '2026-12-13T11:00:00Z' }])));
      const reviewCard = reviewColumn();
      expect(reviewCard.queryByRole('textbox', { name: S.board.returnNote })).toBeNull();
      fireEvent.click(reviewCard.getByRole('button', { name: S.board.return }));
      expect(reviewCard.getByRole<HTMLTextAreaElement>('textbox', { name: S.board.returnNote }).value).toBe('');
      expect(call).not.toHaveBeenCalled();
    });

    it('opens and sends feedback to the author of the current submission in the linked checkout', async () => {
      fill([['/repo', slot(snapshot)], ['/repo/wt', slot({ ...snapshot, projectPath: '/repo/wt' })]]);
      useDispatchStore.setState({ rows: new Map([['/repo', [run, {
        ...run, id: 'bd2', trigger: 'rule:review', workProjectPath: '/repo', runRef: 'w-01/s-02',
        createdAt: review, updatedAt: '2026-12-13T10:05:00Z', doneAt: '2026-12-13T10:05:00Z',
      }]]]) });
      render(<BoardView bridge={bridge} />);
      const reviewCard = reviewColumn();
      const authorFocus = { kind: 'session', ref: { projectPath: '/repo/wt', workId: 'w-01', sessionId: 's-01' } };
      expect(reviewCard.getByText('Current submission')).toBeTruthy();
      expect(reviewCard.queryByText('Earlier submission')).toBeNull();
      fireEvent.click(reviewCard.getByRole('button', { name: /Linked author/ }));
      expect(focus.applyFocusTarget).toHaveBeenLastCalledWith(authorFocus, expect.anything());
      fireEvent.click(reviewCard.getByRole('button', { name: S.board.reviewResult.open }));
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: S.board.openSession }));
      expect(focus.applyFocusTarget).toHaveBeenCalledTimes(2);
      expect(focus.applyFocusTarget).toHaveBeenLastCalledWith(authorFocus, expect.anything());
      openReturn();
      fireEvent.click(reviewCard.getByRole('button', { name: S.board.returnSend }));
      await waitFor(() => expect(call.mock.calls).toEqual([
        ['rooms.send', expect.objectContaining({ projectPath: '/repo/wt', workId: 'w-01', roomId: null, to: ['s-01'],
          text: expect.stringContaining('Please revise') })],
        ['backlog.move', { projectPath: '/repo', id: 'b-001', version: 'v1', to: 'in-progress' }],
      ]));
    });
  });

  it('taken указывает на несуществующую сессию — карточка помечена targetGone', () => {
    useWorksStore.setState({ entries: [makeWork('w-01', { projectPath: '/p', sessions: [makeSession('s-01', 'backend')] })] });
    fill([['/p', slot(snap('/p', [{ title: 'Lost', taken: 'w-01/s-09' }]))]]);
    render(<BoardView bridge={bridge} />);
    expect(within(column(S.board.columns.inProgress)).getByText(S.board.targetGone)).toBeTruthy();
  });

  it('потерянная цель — в истории открытой карточки номер вместо подписи', () => {
    const stamp = new Date(Date.now() - 3 * 3600_000).toISOString();
    useWorksStore.setState({ entries: [makeWork('w-01', { projectPath: '/p' })] });
    fill([['/p', slot(snap('/p', [{ title: 'Lost', taken: 'w-01/s-09', sent: stamp }]))]]);
    render(<BoardView bridge={bridge} />);
    fireEvent.click(screen.getByText('Lost'));
    expect(within(screen.getByRole('dialog')).getByText(/^Sent to w-01\/s-09/)).toBeTruthy();
  });

  it('фильтр по проекту без снимка — в списке его пункт', () => {
    fill([['/a', slot(snap('/a', [{ title: 'From A' }]))]]);
    useBoardStore.setState({ filter: { kind: 'project', path: '/gone/old-project' } });
    render(<BoardView bridge={bridge} />);
    const select = screen.getByLabelText(S.board.filter) as HTMLSelectElement;
    expect(select.value).toBe('p:/gone/old-project');
    expect(within(select).getByText('old-project')).toBeTruthy();
    expect(screen.queryByText('From A')).toBeNull();
  });

  it('карточка Review показывает, когда сообщили о готовности', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-03T12:00:00.000Z'));
    useWorksStore.setState({ entries: [makeWork('w-01', { projectPath: '/p', sessions: [makeSession('s-01', 'backend')] })] });
    fill([['/p', slot(snap('/p', [{ taken: 'w-01/s-01', review: '2026-11-03T09:00:00.000Z' }]))]]);
    render(<BoardView bridge={bridge} />);
    expect(within(column(S.board.columns.review)).getByText(S.board.reported('3h ago'))).toBeTruthy();
  });

  it('карточка Done показывает дату', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-03T12:00:00.000Z'));
    fill([['/p', slot(snap('/p', [{ checked: true, done: '2026-11-02' }]))]]);
    render(<BoardView bridge={bridge} />);
    expect(within(column(S.board.columns.done)).getByText(S.board.doneOn('2026-11-02'))).toBeTruthy();
  });

  it('Refresh подписывает проект без live заново', () => {
    fill([['/p', slot(snap('/p', [{}]), false)]]);
    render(<BoardView bridge={bridge} />);
    fireEvent.click(screen.getByText(S.board.refresh));
    expect(call).toHaveBeenCalledWith('backlog.subscribe', { projectPath: '/p' });
  });

  it('New task при форме, открытой через Dictate, не стирает введённое и не трогает запись', async () => {
    startDictation();
    fill([['/p', slot(snap('/p', []))]]);
    render(<BoardView bridge={bridge} />);
    fireEvent.click(screen.getByText(S.board.dictate));
    await waitFor(() => expect(useDictationStore.getState().phase).toBe('recording'));
    fireEvent.change(taskField(), { target: { value: 'Keep me' } });
    fireEvent.click(screen.getByText(S.board.newTask));
    expect(taskField().value).toBe('Keep me');
    expect(useDictationStore.getState().phase).toBe('recording');
  });

  it('Dictate при форме, открытой через New task, включает диктовку в ней же и не стирает введённое', async () => {
    startDictation();
    fill([['/p', slot(snap('/p', []))]]);
    render(<BoardView bridge={bridge} />);
    fireEvent.click(screen.getByText(S.board.newTask));
    fireEvent.change(taskField(), { target: { value: 'Keep me' } });
    fireEvent.click(screen.getByText(S.board.dictate));
    await waitFor(() => expect(useDictationStore.getState().phase).toBe('recording'));
    expect(useDictationStore.getState().targetId).toBe('board:new-task');
    expect(taskField().value).toBe('Keep me');
  });
});

describe('BoardView · правила колонок', () => {
  const rule = (columnKey: 'in-progress' | 'review', agentName: string, projectPath = '/p') => makeSchedule(columnKey + projectPath, {
    columnKey, kind: 'column', when: null, projectPath, workId: 'w-01', agentName, task: 'Handle this card',
  });
  const ipRule = rule('in-progress', 'Builder');
  const reviewRule = rule('review', 'Reviewer');
  const rect = { left: 24, top: 0, width: 80, height: 60, right: 104, bottom: 60 };
  // jsdom не вычисляет геометрию: зарегистрированным целям подставляем прямоугольник колонки.
  const collision: CollisionDetection = args => layoutCollision('work')({
    ...args, droppableRects: new Map(args.droppableContainers.map(container => [container.id, rect])),
  });

  function DragBoard({ onEnd }: { onEnd: (event: DragEndEvent) => void }): JSX.Element {
    const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }));
    return <DndContext sensors={sensors} collisionDetection={collision} onDragEnd={onEnd}><BoardView bridge={bridge} /></DndContext>;
  }

  async function dragCard(title = 'Item 1'): Promise<void> {
    const source = within(column(S.board.columns.backlog)).getByText(title).closest('li')!;
    fireEvent.pointerDown(source, { isPrimary: true, button: 0, clientX: 10, clientY: 10 });
    fireEvent.pointerMove(document, { isPrimary: true, clientX: 30, clientY: 10 });
    await act(async () => {});
    fireEvent.pointerMove(document, { isPrimary: true, clientX: 32, clientY: 10 });
    await act(async () => {});
    fireEvent.pointerUp(document, { isPrimary: true, clientX: 32, clientY: 10 });
    await act(async () => {});
  }

  beforeEach(() => {
    useHostStore.setState({ status: { state: 'connected', hostVersion: '1', methods: ['agents.saveSchedule', 'board.dispatch.startRule'] } });
    useDispatchStore.setState({ supported: true, rows: new Map() });
    useParleyAgentsStore.setState({
      schedules: [], agents: [{ stem: 'a', id: 'parley:a', name: 'Builder', description: '', hash: 'h', tools: [], color: 'clay', mode: 'session' }],
    });
    useWorksStore.setState({ entries: [makeWork('w-01', { projectPath: '/p' })] });
    call.mockImplementation(async (method: string) => {
      if (method === 'providers.list') return { providers: [{ id: 'claude', label: 'Claude', available: true, agentModes: { session: { ok: true } } }] };
      if (method === 'agents.schedules') return { schedules: [], budget: { spentMinutes: 0, reservedMinutes: 0, limitMinutes: 180 } };
      return { row: null };
    });
    fill([['/p', slot(snap('/p', [{}, { taken: 'w-01/s-01', review: '2026-12-01T00:00:00.000Z' }]))]]);
  });
  afterEach(() => {
    useHostStore.setState({ status: { state: 'connecting' } });
    useDispatchStore.setState({ supported: false, rows: new Map() });
    useParleyAgentsStore.setState({ agents: [], schedules: [] });
    call.mockReset();
  });

  it('показывает чипы и меню только у In progress и Review, а чип открывает правку правила', async () => {
    useParleyAgentsStore.setState({ schedules: [ipRule, reviewRule] });
    render(<DragBoard onEnd={vi.fn()} />);
    for (const key of ['backlog', 'inProgress', 'review', 'done'] as const) {
      const region = within(column(S.board.columns[key]));
      const agent = key === 'inProgress' ? 'Builder' : key === 'review' ? 'Reviewer' : null;
      const menu = region.queryByRole('button', { name: /column actions/i });
      if (agent === null) {
        expect(region.queryByRole('button', { name: /starts here/ })).toBeNull();
        expect(menu).toBeNull();
      } else {
        expect(region.getByRole('button', { name: `${agent} starts here` })).toBeTruthy();
        fireEvent.keyDown(menu!, { key: 'Enter' });
        expect(await screen.findByRole('menuitem', { name: 'Column rule…' })).toBeTruthy();
        fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
        await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
      }
    }
    fireEvent.click(screen.getByRole('button', { name: 'Reviewer starts here' }));
    expect(await screen.findByRole('dialog', { name: S.parleyAgents.schedules.form.titleEdit })).toBeTruthy();
    expect((screen.getByLabelText(S.parleyAgents.schedules.form.rulePrompt) as HTMLTextAreaElement).value).toBe('Handle this card');
  });

  it('из меню открывает новую форму с проектом и выбранной колонкой', async () => {
    render(<DragBoard onEnd={vi.fn()} />);
    fireEvent.keyDown(within(column(S.board.columns.inProgress)).getByRole('button', { name: /column actions/i }), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Column rule…' }));
    const dialog = await screen.findByRole('dialog', { name: S.parleyAgents.schedules.form.titleNew });
    expect(within(dialog).getByRole('combobox', { name: S.parleyAgents.schedules.form.columnKey }).textContent).toBe(S.board.columns.inProgress);
    expect(within(dialog).getByText('/p')).toBeTruthy();
    fireEvent.change(within(dialog).getByLabelText(S.parleyAgents.schedules.form.rulePrompt), { target: { value: 'Build this card' } });
    const save = within(dialog).getByRole<HTMLButtonElement>('button', { name: S.parleyAgents.schedules.form.save });
    await waitFor(() => expect(save.disabled).toBe(false));
    fireEvent.click(save);
    await waitFor(() => expect(call).toHaveBeenCalledWith('agents.saveSchedule', expect.objectContaining({
      id: null, kind: 'column', columnKey: 'in-progress', projectPath: '/p', workId: 'w-01', agent: 'a', task: 'Build this card', when: null,
    })));
  });

  it('бросок из Backlog делегирует через startRule и не двигает карточку', async () => {
    useParleyAgentsStore.setState({ schedules: [ipRule] });
    const ended = vi.fn();
    render(<DragBoard onEnd={ended} />);
    await dragCard();
    expect(ended).toHaveBeenCalledOnce();
    expect(ended.mock.calls[0]?.[0].over).not.toBeNull();
    expect(call.mock.calls).toEqual([['board.dispatch.startRule', { projectPath: '/p', cardId: 'b-001' }]]);
    expect(within(column(S.board.columns.backlog)).getByText('Item 1')).toBeTruthy();
  });

  it.each([
    ['без правила', []],
    ['с правилом другого проекта', [rule('in-progress', 'Other', '/other')]],
    ['с правилом на паузе', [{ ...ipRule, state: 'paused' as const }]],
  ] as const)('отклоняет бросок %s', async (_label, schedules) => {
    useParleyAgentsStore.setState({ schedules: [...schedules] });
    useBoardStore.setState(state => ({ slots: new Map([...state.slots, ['/other', slot(snap('/other', []))]]) }));
    const ended = vi.fn();
    render(<DragBoard onEnd={ended} />);
    await dragCard();
    expect(ended).toHaveBeenCalledOnce();
    expect(ended.mock.calls[0]?.[0].over).toBeNull();
    expect(call).not.toHaveBeenCalled();
  });

  it('Start в меню Backlog и на карточке Review использует startRule', async () => {
    useParleyAgentsStore.setState({ schedules: [ipRule, reviewRule] });
    render(<DragBoard onEnd={vi.fn()} />);
    fireEvent.keyDown(within(column(S.board.columns.backlog)).getByRole('button', { name: S.board.cardMenu }), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Start Builder' }));
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    fireEvent.click(within(column(S.board.columns.review)).getByRole('button', { name: 'Start Reviewer' }));
    await waitFor(() => expect(call.mock.calls).toEqual([
      ['board.dispatch.startRule', { projectPath: '/p', cardId: 'b-001' }],
      ['board.dispatch.startRule', { projectPath: '/p', cardId: 'b-002' }],
    ]));
  });
});
