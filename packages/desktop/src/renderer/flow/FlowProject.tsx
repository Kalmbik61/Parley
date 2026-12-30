/**
 * Вкладка Flow для проекта в базе: стор задач, записи, правило колонки, предложения и панель задачи. Проект, ещё не
 * переехавший из файлов, стор называет `files` — тогда рисуется перенос (`fallback`).
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import type { ScheduleView } from '@parley/protocol';
import { S } from '../../shared/strings.js';
import type { ParleyBridge } from '../../shared/bridge.js';
import type { RuleControl } from '../board/BoardColumn.js';
import { startColumnRule } from '../board/board-actions.js';
import { boardProjects, findBacklogCard, type BoardProject } from '../board/board-model.js';
import { scheduleSend } from '../board/board-send.js';
import { DelegateDialog } from '../board/DelegateDialog.js';
import { cardDispatch } from '../board/dispatch-text.js';
import { useDispatchStore } from '../board/dispatch-store.js';
import { useBoardProjects, useBoardStore } from '../board/board-store.js';
import { columnRule } from '../board/column-rule.js';
import { SuggestedStrip } from '../board/SuggestedStrip.js';
import { MoreHorizontal } from 'lucide-react';
import { toast } from 'sonner';
import { useHostSupports } from '../lib/capabilities.js';
import { Button } from '../ui/button.js';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../ui/dropdown-menu.js';
import { KeyHint } from './KeyHint.js';
import { FlowSettings } from './FlowSettings.js';
import { useParleyAgentsStore } from '../parley-agents/agents-store.js';
import { ScheduleForm } from '../parley-agents/ScheduleForm.js';
import { useHostStore } from '../store/host.js';
import { useWorksStore, listedWorks } from '../store/works.js';
import { tabId } from '../layout/ids.js';
import { openTab } from '../layout/tree.js';
import { useLayoutStore } from '../layout/store.js';
import { workKey } from '../../shared/work-keys.js';
import { localDay } from '../../shared/local-day.js';
import { LabelsContext, useLabels } from './task-extras.js';
import { useViews } from './views.js';
import { FlowCycles, FlowGoals } from './FlowPlanning.js';
import { FlowOverview } from './FlowOverview.js';
import { useOverview } from './overview-data.js';
import { metricLabel, metricTasks, type MetricKey } from './Overview.js';
import { taskMetrics } from '@parley/core/task-metrics';
import { PlanningContext, usePlanning } from './planning.js';
import { NewTask, useNewTaskDrafts, withAsked, type NewTaskRequest } from './NewTask.js';
import { FlowBoard } from './FlowBoard.js';
import type { BulkControl } from './BulkBar.js';
import { MoveDialog } from './MoveDialog.js';
import { createTaskActions, type MoveQuestion } from './task-actions.js';
import { taskCard } from './task-activity.js';
import { tasksByColumn, type FlowTask } from './task-model.js';
import { applyingBridge, createTaskStore } from './task-store.js';
import type { TaskCardActions } from './TaskCard.js';
import type { FlowDragControl } from './FlowDrag.js';
import { moveOption } from './move-text.js';
import { TaskPanel } from './TaskPanel.js';
import { TaskTeam } from './TaskTeam.js';
import { decodeIpcError } from '../../shared/ipc-error.js';

type RuleColumn = 'in-progress' | 'review';
type FlowSection = 'overview' | 'board' | 'goals' | 'cycles';

/** Вкладки сжимаются прокруткой: выбранная остаётся на виду. */
const showTab = (node: HTMLElement | null): void => node?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
const openCards = new Map<string, string>();

/** Куда перенести задачу: прочие проекты, уже переехавшие в базу. Читаются, пока открыта панель задачи. */
function useTransferTargets(bridge: ParleyBridge, own: string, open: boolean): { projectId: string; title: string }[] {
  const others = useBoardProjects().filter(row => row.key !== own);
  const paths = others.map(row => row.projectPath).join('\n');
  const latest = useRef(others);
  latest.current = others;
  const [targets, setTargets] = useState<{ projectId: string; title: string }[]>([]);
  useEffect(() => {
    if (!open) return;
    let stale = false;
    void Promise.all(latest.current.map(async row => {
      try {
        const state = await bridge.call('tasks.transition.get', { projectPath: row.projectPath });
        return state.mode === 'db' ? [{ projectId: state.projectId, title: row.title }] : [];
      } catch {
        return [];
      }
    })).then(found => { if (!stale) setTargets(found.flat()); });
    return () => { stale = true; };
  }, [bridge, open, paths]);
  return targets;
}

export function FlowProject({ bridge, project, header, fallback, visible }: {
  bridge: ParleyBridge; project: BoardProject;
  /** Вкладка активна: доске достаются её клавиши. */
  visible?: boolean | undefined;
  /** Выбор проекта над доской. */
  header: ReactNode; fallback: ReactNode;
}): JSX.Element {
  const { projectPath } = project;
  const [store] = useState(() => createTaskStore(bridge, projectPath));
  const state = useSyncExternalStore(store.subscribe, store.getState);
  const [writer] = useState(() => applyingBridge(bridge, store));
  const connections = useHostStore(s => s.connections);
  const [connected] = useState(connections);
  const labels = useLabels(bridge, state.projectId, state.seq);
  const views = useViews(bridge, state.projectId, state.seq);
  const planning = usePlanning(bridge, state.projectId, state.seq);
  // Выбранный раздел окно помнит по проекту; раздел, которого хост не умеет, не показывается.
  const sectionKey = `parley.flow.section:${projectPath}`;
  const [chosen, setChosen] = useState<FlowSection>(() => (localStorage.getItem(sectionKey) as FlowSection | null) ?? 'overview');
  const [metricKey, setMetricKey] = useState<MetricKey>();
  // Растёт от щелчка по выбранной вкладке: открытая цель или цикл закрываются, остаётся список.
  const [again, setAgain] = useState(0);
  const dashboard = useOverview(bridge, state.projectId, state.seq, chosen === 'overview' || metricKey !== undefined);
  const waiting = dashboard.needs.filter(item => item.snoozedUntil === null).length;
  const sections: FlowSection[] = [...(dashboard.supported ? ['overview' as const] : []), 'board', ...(planning.goals === null ? [] : ['goals' as const]), ...(planning.cycles === null ? [] : ['cycles' as const])];
  const section = sections.includes(chosen) ? chosen : sections[0]!;
  const choose = useCallback((next: FlowSection): void => { localStorage.setItem(sectionKey, next); setChosen(next); }, [sectionKey]);
  const [show, setShow] = useState<{ goalId?: string; cycleId?: string }>();
  /** Цель и цикл задачи, которую добавляют со страницы цели или цикла. */
  const preset = useRef<{ goalId?: string; cycleId?: string }>({});
  const limits = useRef(views.limits);
  limits.current = views.limits;
  useEffect(() => () => store.close(), [store]);
  useEffect(() => { if (connections !== connected) void store.reconnect(); }, [connections, connected, store]);

  const settingsSupported = useHostSupports('tasks.settings');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const rulesSupported = useHostSupports('board.dispatch.startRule');
  const editRules = useHostSupports('agents.saveSchedule');
  const schedules = useParleyAgentsStore(s => s.schedules);
  const inProgress = rulesSupported ? columnRule(schedules, project, 'in-progress') : undefined;
  const review = rulesSupported ? columnRule(schedules, project, 'review') : undefined;
  const active = (rule: ScheduleView | undefined): string | undefined => (rule?.state === 'active' ? rule.agentName ?? rule.agent : undefined);
  const [ruleForm, setRuleForm] = useState<{ id: string | null; projectPath: string; column: RuleColumn } | null>(null);

  const [question, setQuestion] = useState<(MoveQuestion & { answer(value: { note: string } | null): void }) | null>(null);
  // Открытая карточка переживает перезапуск хоста: оболочка на это время снимается целиком.
  const [openId, setOpenId] = useState<string | null>(() => openCards.get(project.projectPath) ?? null);
  useEffect(() => {
    if (openId === null) openCards.delete(project.projectPath);
    else openCards.set(project.projectPath, openId);
  }, [openId, project.projectPath]);
  const [adding, setAdding] = useState(false);
  const [assigning, setAssigning] = useState<string | null>(null);
  const requested = useNewTaskDrafts(s => s.requested);
  useEffect(() => {
    if (requested === null || !project.paths.includes(requested.path)) return;
    const { drafts, patch } = useNewTaskDrafts.getState();
    // Набранное человеком не затираем: цель встаёт после него.
    patch(projectPath, withAsked(drafts[projectPath], requested.text));
    useNewTaskDrafts.setState({ requested: null });
    preset.current = {};
    setAdding(true);
  }, [requested, project.paths, projectPath]);
  // Диалог назначения берёт карточку из снимка доски: номер один и тот же.
  const slots = useBoardStore(s => s.slots);
  const inboxPath = useBoardStore(s => s.inboxPath);
  const assigned = assigning === null ? null : findBacklogCard(boardProjects(slots, inboxPath), projectPath, assigning, 0, '');
  const entries = useWorksStore(s => listedWorks(s.entries));
  const activeKey = useLayoutStore(s => s.activeWorkKey);
  // Работы проекта; активная — первой, она и будет по умолчанию.
  const works = entries.filter(entry => project.paths.includes(entry.projectPath) && entry.map.work.status !== 'archived')
    .map(entry => ({ id: workKey(entry.projectPath, entry.map.work.id), title: entry.map.work.title, entry }))
    .sort((a, b) => Number(b.id === activeKey) - Number(a.id === activeKey));
  const create = async (request: NewTaskRequest): Promise<void> => {
    const work = works.find(item => item.id === request.workId)?.entry;
    const criteria = request.criteria ?? [];
    // Отдельного поля для критериев у задачи одного агента нет: он читает их в описании.
    // Первая строка уже стала названием: в описании она не повторяется.
    const [first = '', ...rest] = request.description.split('\n');
    const body = first.trim() === request.title ? rest.join('\n').trim() : request.description;
    const description = request.who !== 'agent' || criteria.length === 0 ? body : [body, `${S.flow.newTask.doneWhen}\n${criteria.map(line => `- ${line}`).join('\n')}`].filter(part => part !== '').join('\n\n');
    let agent;
    if (request.who === 'agent') {
      const [agents, providers] = await Promise.all([bridge.call('agents.list', {}), bridge.call('providers.list', {})]);
      const chosen = agents.agents.find(item => item.id === request.agent);
      const ready = chosen === undefined || chosen.mode === 'reads' ? [] : providers.providers.filter(item => item.agentModes?.[chosen.mode as 'own'].ok === true);
      const provider = ready.find(item => item.id === chosen?.provider) ?? ready[0];
      if (chosen === undefined || provider === undefined || work === undefined) throw new Error('the agent cannot start');
      agent = { role: chosen.id, provider: provider.id, model: null, workId: work.map.work.id, workProjectPath: work.projectPath, worktree: false };
    }
    const created = await actions.create({
      commandId: request.commandId, title: request.title, description, priority: request.priority, dueDate: request.dueDate,
      workId: work?.map.work.id ?? null,
      ...(request.goalId === undefined ? {} : { goalId: request.goalId }), ...(request.cycleId === undefined ? {} : { cycleId: request.cycleId }),
      ...(request.attachments.length === 0 ? {} : { attachments: request.attachments }),
      ...(agent === undefined ? {} : { agent }),
    });
    if (request.who !== 'team') return;
    // Задача уже есть; повтор тем же ключом не создаст вторую и снова отдаст запрос команде.
    const ask = async (commandId: string): Promise<void> => {
      try {
        const version = store.getState().tasks.find(task => task.id === created.task.id)?.version ?? created.task.version;
        await writer.call('tasks.flow.request' as never, {
          projectId: created.task.projectId, commandId, taskId: created.task.id, version, intake: { criteria, wishes: request.wishes ?? '', created: true },
        } as never);
      } catch (error) {
        // Задача уже на доске: форма закрывается, чтобы вторая не появилась, а причину и повтор даёт сообщение.
        toast.error(S.flow.newTask.teamRefused(created.task.number, decodeIpcError(error).message), {
          duration: Infinity, action: { label: S.flow.newTask.askTeamAgain, onClick: () => { void ask(crypto.randomUUID()); } },
        });
      }
    };
    await ask(`${request.commandId}:team`);
  };
  // «A team» включается, когда хост говорит, что движок готов. Пустая причина — ответа ещё нет: выбор выключен молча.
  const [teamReason, setTeamReason] = useState<string | undefined>('');
  const { projectId } = state;
  useEffect(() => {
    if (!adding || projectId === null) return;
    let stale = false;
    void bridge.call('tasks.flow.check', { projectId }).then(
      result => { if (!stale) setTeamReason(result.problems[0]?.text); },
      error => { if (!stale) setTeamReason(decodeIpcError(error).message); });
    return () => { stale = true; };
  }, [adding, bridge, projectId]);
  // Правило и проект меняются чаще, чем должны перерисовываться карточки: действия читают их в момент нажатия.
  // Действия живут столько же, сколько стор: они помнят незаконченную запись.
  const latest = useRef(project);
  latest.current = project;
  const actions = useMemo(() => createTaskActions(writer, store, {
    ask: asked => new Promise(resolve => setQuestion({ ...asked, answer: value => { setQuestion(null); resolve(value); } })),
    ruleAgent: () => active(columnRule(useParleyAgentsStore.getState().schedules, latest.current, 'in-progress')),
    scheduled: task => {
      const { alive } = cardDispatch(useDispatchStore.getState().rows.get(projectPath) ?? [], task.number);
      return alive?.state === 'waiting' ? alive.id : undefined;
    },
  }), [writer, store]);
  const cardActions = useMemo((): TaskCardActions => ({
    onOpen: task => setOpenId(task.id),
    onAccept: task => actions.move(task, 'done', { confirmed: true }),
    onReturn: (task, note) => actions.move(task, 'in-progress', { note }),
    onMove: (task, to) => actions.move(task, to),
    onDue: (task, date) => actions.setDue(task, date),
    onDelete: task => actions.remove(task),
    onSend: (task, target) => scheduleSend(bridge, taskCard(task, projectPath), target),
    ...(project.inbox ? {} : { onAssign: (task: FlowTask) => setAssigning(task.number) }),
    onStartRule: task => {
      const rule = columnRule(useParleyAgentsStore.getState().schedules, latest.current, task.column === 'review' ? 'review' : 'in-progress');
      if (rule !== undefined) void startColumnRule(bridge, taskCard(task, projectPath), rule.projectPath);
    },
    onPriority: (task, priority) => actions.setPriority(task, priority),
    onPlan: (task, to) => actions.setPlanning(task, to),
  }), [actions, bridge, projectPath, project.inbox]);
  const bulk = useMemo((): BulkControl => ({ patch: (ids, patch) => actions.bulkPatch(ids, patch), move: (ids, to) => actions.bulkMove(ids, to) }), [actions]);
  // Порядок колонки выбирает человек только при ручной сортировке.
  const [sorted, setSorted] = useState(false);
  const drag = useMemo((): FlowDragControl => ({
    projectPath,
    plan(task, to) {
      const facts = actions.moveState(task);
      const priority = to.priority !== undefined && to.priority !== task.priority ? S.flow.priorityLabel(to.priority === 'none' ? S.flow.panel.none : S.flow.priority[to.priority]) : null;
      if (to.column === task.column && sorted) return { allowed: priority !== null, placed: false, text: priority ?? S.flow.sortedOrder };
      const option = moveOption(facts, to.column, actions.names(task));
      // Лимит переносу не мешает, но предупреждает ещё до броска.
      const limit = limits.current[to.column];
      const after = tasksByColumn(store.getState().tasks.filter(row => row.archivedAt === null))[to.column].length + 1;
      const over = to.column !== task.column && limit !== null && after > limit ? S.flow.views.overLimit(after, limit) : null;
      return { allowed: option.allowed, placed: !sorted, text: [option.text, priority, over].filter(part => part !== null).join('. ') };
    },
    drop(task, to, before) {
      return (async () => {
        const column = tasksByColumn(store.getState().tasks)[to.column].map(row => row.id);
        const place = sorted ? null : before;
        // Бросок на своё же место ничего не пишет.
        const stays = to.column === task.column && (sorted || (column[column.indexOf(task.id) + 1] ?? null) === place);
        if (!stays && !await actions.move(task, to.column, { before: place })) return;
        if (to.priority !== undefined && to.priority !== task.priority) {
          const fresh = store.getState().tasks.find(row => row.id === task.id);
          if (fresh !== undefined) await actions.setPriority(fresh, to.priority);
        }
      })();
    },
  }), [actions, store, projectPath, sorted]);
  const inProgressAgent = active(inProgress);
  const reviewAgent = active(review);
  const ruleFor = useCallback((task: FlowTask) => (task.column === 'backlog' ? inProgressAgent : task.column === 'review' ? reviewAgent : undefined),
    [inProgressAgent, reviewAgent]);
  // «Входящим» агента не назначить и правило колонки не завести: у них нет своего проекта с кодом.
  const control = (column: RuleColumn, rule: ScheduleView | undefined): RuleControl[] => (rulesSupported && editRules && !project.inbox ? [{
    key: project.key, project: project.title, agent: rule === undefined ? null : (rule.agentName ?? rule.agent),
    open: () => setRuleForm({ id: rule?.id ?? null, projectPath: rule?.projectPath ?? projectPath, column }),
  }] : []);

  // Ссылка на карточку извне (сессия, уведомление) открывает панель.
  const cardToOpen = useBoardStore(s => s.cardToOpen);
  useEffect(() => {
    if (cardToOpen === null || !project.paths.includes(cardToOpen.projectPath)) return;
    const task = state.tasks.find(row => row.number === cardToOpen.id);
    if (task === undefined) return;
    setOpenId(task.id);
    useBoardStore.setState({ cardToOpen: null });
  }, [cardToOpen, state.tasks, project]);
  const transferTargets = useTransferTargets(bridge, project.key, openId !== null);

  if (state.status === 'files') return <>{fallback}</>;

  const opened = state.tasks.find(task => task.id === openId);
  const panel = opened !== undefined && state.projectId !== null && (
            <TaskPanel bridge={writer} board={bridge} projectId={state.projectId} projectPath={projectPath} task={opened}
              tasks={state.tasks} files={bridge.app} workKey={works[0]?.id} transferTargets={transferTargets}
              actions={cardActions} backLabel={S.flow.view.sections[section]} team={wide => <TaskTeam key={`team:${opened.id}`} bridge={bridge} projectPath={projectPath} task={opened} seq={state.seq} wide={wide} />} onClose={() => setOpenId(null)} />
  );
  const planningProps = state.projectId === null ? null : {
    bridge, projectId: state.projectId, seq: state.seq, tasks: state.tasks, planning, workKey: works[0]?.id,
    actions: {
      openTask: setOpenId,
      addTask: (to: { goalId?: string; cycleId?: string }) => { preset.current = to; setAdding(true); },
      showOnBoard: (filter: { goalId?: string; cycleId?: string }) => { setMetricKey(undefined); setShow(filter); choose('board'); },
    },
  };
  // Список за числом считается из тех же строк, что и плитка: после Return на открытой доске меняются оба.
  const numbers = dashboard.overview;
  const metric = metricKey === undefined || numbers === null ? undefined : {
    label: metricLabel(metricKey),
    ids: new Set(metricTasks(taskMetrics(state.tasks.filter(task => task.archivedAt === null),
      { now: dashboard.now, timeZone: numbers.timeZone, stallHours: numbers.stallHours }), metricKey).map(task => task.id)),
    back: () => { setMetricKey(undefined); choose('overview'); },
    clear: () => setMetricKey(undefined),
  };
  return (
    <LabelsContext.Provider value={labels}>
    <PlanningContext.Provider value={planning}>
    <div className="flex h-full min-h-0 flex-col">
      {/* Узкая область: вкладки уходят вторым рядом, «New task» и «•••» остаются в первом. */}
      <div className="@container min-w-0 px-(--space-3) pt-(--space-3)">
      <div className="flex min-w-0 flex-wrap items-center gap-2 @min-[640px]:flex-nowrap">
        {header}
        {sections.length > 1 && (
          <nav aria-label={S.flow.view.layout} className="flex min-w-0 gap-1 overflow-x-auto [scrollbar-width:none] @max-[640px]:order-last @max-[640px]:w-full [&>*]:shrink-0">
            {sections.map(item => (
              <Button key={item} type="button" size="xs" variant={item === section ? 'secondary' : 'ghost'} data-flow-section={item}
                aria-current={item === section ? 'page' : undefined} ref={item === section ? showTab : undefined} onClick={() => { setMetricKey(undefined); if (item === section) setAgain(count => count + 1); choose(item); }}>
                {S.flow.view.sections[item]}{item === 'overview' && waiting > 0 && <span className="ml-1 text-muted-foreground" data-waiting-count="">{waiting}</span>}
              </Button>
            ))}
          </nav>
        )}
        <div className="ml-auto flex shrink-0 items-center gap-1">
          {state.projectId !== null && (
            <Button type="button" size="sm" data-new-task="" aria-keyshortcuts="N" onClick={() => { preset.current = {}; setAdding(true); }}>
              {S.flow.newTask.title}<span className="@max-[420px]:hidden"><KeyHint>N</KeyHint></span>
            </Button>
          )}
          {settingsSupported && state.projectId !== null && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button type="button" size="icon-xs" variant="ghost" data-flow-menu="" aria-label={S.board.projectMenu} title={S.board.projectMenu}>
                  <MoreHorizontal aria-hidden="true" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem data-flow-settings="" onSelect={() => setSettingsOpen(true)}>{S.flow.settings.title}</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>
      </div>
      </div>
      {settingsOpen && state.projectId !== null && <FlowSettings bridge={bridge} projectId={state.projectId} project={project} onClose={() => setSettingsOpen(false)} />}
      {/* Overview, как и доска, не размонтируется: возврат с доски сохраняет место прокрутки и набранный ответ. */}
      {dashboard.supported && state.projectId !== null && (
        <div className={section === 'overview' ? '@container relative flex min-h-0 flex-1' : 'hidden'}>
          <div className="@container min-w-0 flex-1 overflow-y-auto p-(--space-3)" data-overview-scroll="">
            <FlowOverview bridge={bridge} project={project} projectId={state.projectId} tasks={state.tasks.filter(task => task.archivedAt === null)} data={dashboard}
              planning={planning} inProgressLimit={views.limits['in-progress']} actions={actions} cardActions={cardActions} onOpen={setOpenId} onAssign={task => setAssigning(task.number)}
              onMetric={key => { setShow({}); setMetricKey(key); choose('board'); }} onCycle={() => choose('cycles')}
              onNewTask={() => { preset.current = {}; setAdding(true); }} onNewGoal={() => choose('goals')} />
          </div>
          {section === 'overview' && panel}
        </div>
      )}
      {(section === 'goals' || section === 'cycles') && planningProps !== null && (
        <div className="@container relative flex min-h-0 flex-1">
          <div className="min-w-0 flex-1 overflow-y-auto p-(--space-3)">
            {section === 'goals' ? <FlowGoals key={again} {...planningProps} /> : <FlowCycles key={again} {...planningProps} />}
          </div>
          {panel}
        </div>
      )}
      {/* Доска не размонтируется: фильтр, выбор и прокрутка переживают уход в другой раздел. */}
      <div className={section === 'board' ? 'min-h-0 flex-1' : 'hidden'}>
        <FlowBoard keys={visible === true && section === 'board'} bridge={bridge} projectPath={projectPath} tasks={state.tasks} status={state.status} offline={state.offline}
          today={localDay()} onRefresh={() => { void store.refresh(); }} actions={cardActions} ruleFor={ruleFor}
          rules={{ 'in-progress': control('in-progress', inProgress), review: control('review', review) }}
          onAdd={() => { preset.current = {}; setAdding(true); }} views={views} show={show} metric={metric} bulk={bulk} drag={drag} onSortChange={sort => setSorted(sort !== 'manual')}
          suggestions={<SuggestedStrip bridge={bridge} projects={[project]} />}
          panel={section === 'board' && panel} />
      </div>
      <NewTask open={adding} onClose={() => setAdding(false)} onReopen={() => setAdding(true)} bridge={bridge} projectPath={projectPath} noProject={project.inbox}
        workspaces={works} preset={preset.current} teamUnavailable={teamReason} teamStartsNow={views.flow?.checkBeforeStart === false} onCreate={create}
        onCreateAgent={works[0] === undefined ? undefined : () => {
          setAdding(false);
          useLayoutStore.getState().apply(works[0]!.id, layout => openTab(layout, { kind: 'agents', id: tabId.agents() }));
          useLayoutStore.getState().setActiveWork(works[0]!.id);
        }} />
      {assigned !== null && <DelegateDialog bridge={bridge} card={assigned} open onClose={() => setAssigning(null)} />}
      {question !== null && <MoveDialog question={question} onAnswer={question.answer} />}
      {ruleForm !== null && <ScheduleForm bridge={bridge} id={ruleForm.id} columnRule={ruleForm} onClose={() => setRuleForm(null)} />}
    </div>
    </PlanningContext.Provider>
    </LabelsContext.Provider>
  );
}
