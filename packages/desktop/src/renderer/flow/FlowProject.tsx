/**
 * Вкладка Flow для проекта в базе: стор задач, записи, правило колонки, предложения и панель задачи. Проект в файлах
 * стор называет `files` — тогда рисуется прежняя доска (`fallback`).
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import type { ScheduleView } from '@parley/protocol';
import { S } from '../../shared/strings.js';
import type { ParleyBridge } from '../../shared/bridge.js';
import type { RuleControl } from '../board/BoardColumn.js';
import { startColumnRule } from '../board/board-actions.js';
import type { BoardProject } from '../board/board-model.js';
import { useBoardStore } from '../board/board-store.js';
import { columnRule } from '../board/column-rule.js';
import { SuggestedStrip } from '../board/SuggestedStrip.js';
import { useHostSupports } from '../lib/capabilities.js';
import { useParleyAgentsStore } from '../parley-agents/agents-store.js';
import { ScheduleForm } from '../parley-agents/ScheduleForm.js';
import { useHostStore } from '../store/host.js';
import { Input } from '../ui/input.js';
import { FlowBoard } from './FlowBoard.js';
import { MoveDialog } from './MoveDialog.js';
import { createTaskActions, type MoveQuestion } from './task-actions.js';
import { taskCard } from './task-activity.js';
import { tasksByColumn, type FlowTask } from './task-model.js';
import { applyingBridge, createTaskStore } from './task-store.js';
import type { TaskCardActions } from './TaskCard.js';
import type { FlowDragControl } from './FlowDrag.js';
import { moveOption } from './move-text.js';
import { TaskPanel } from './TaskPanel.js';

type RuleColumn = 'in-progress' | 'review';

export function FlowProject({ bridge, project, header, fallback }: {
  bridge: ParleyBridge; project: BoardProject;
  /** Выбор проекта над доской. */
  header: ReactNode; fallback: ReactNode;
}): JSX.Element {
  const { projectPath } = project;
  const [store] = useState(() => createTaskStore(bridge, projectPath));
  const state = useSyncExternalStore(store.subscribe, store.getState);
  const [writer] = useState(() => applyingBridge(bridge, store));
  const connections = useHostStore(s => s.connections);
  const [connected] = useState(connections);
  useEffect(() => () => store.close(), [store]);
  useEffect(() => { if (connections !== connected) void store.reconnect(); }, [connections, connected, store]);

  const rulesSupported = useHostSupports('board.dispatch.startRule');
  const editRules = useHostSupports('agents.saveSchedule');
  const schedules = useParleyAgentsStore(s => s.schedules);
  const inProgress = rulesSupported ? columnRule(schedules, project, 'in-progress') : undefined;
  const review = rulesSupported ? columnRule(schedules, project, 'review') : undefined;
  const active = (rule: ScheduleView | undefined): string | undefined => (rule?.state === 'active' ? rule.agentName ?? rule.agent : undefined);
  const [ruleForm, setRuleForm] = useState<{ id: string | null; projectPath: string; column: RuleColumn } | null>(null);

  const [question, setQuestion] = useState<(MoveQuestion & { answer(value: { note: string } | null): void }) | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [draft, setDraft] = useState<string | null>(null);
  // Правило и проект меняются чаще, чем должны перерисовываться карточки: действия читают их в момент нажатия.
  // Действия живут столько же, сколько стор: они помнят незаконченную запись.
  const latest = useRef(project);
  latest.current = project;
  const actions = useMemo(() => createTaskActions(writer, store, {
    ask: asked => new Promise(resolve => setQuestion({ ...asked, answer: value => { setQuestion(null); resolve(value); } })),
    ruleAgent: () => active(columnRule(useParleyAgentsStore.getState().schedules, latest.current, 'in-progress')),
  }), [writer, store]);
  const cardActions = useMemo((): TaskCardActions => ({
    onOpen: task => setOpenId(task.id),
    onAccept: task => { void actions.move(task, 'done', { confirmed: true }); },
    onReturn: (task, note) => actions.move(task, 'in-progress', { note }),
    onBackToBacklog: task => { void actions.move(task, 'backlog'); },
    onToReview: task => { void actions.move(task, 'review'); },
    onMarkDone: task => { void actions.move(task, 'done'); },
    onStartRule: task => {
      const rule = columnRule(useParleyAgentsStore.getState().schedules, latest.current, task.column === 'review' ? 'review' : 'in-progress');
      if (rule !== undefined) void startColumnRule(bridge, taskCard(task, projectPath), rule.projectPath);
    },
    onPriority: (task, priority) => { void actions.setPriority(task, priority); },
  }), [actions, bridge, projectPath]);
  // Порядок колонки выбирает человек только при ручной сортировке.
  const [sorted, setSorted] = useState(false);
  const drag = useMemo((): FlowDragControl => ({
    projectPath,
    plan(task, to) {
      const facts = actions.moveState(task);
      const priority = to.priority !== undefined && to.priority !== task.priority ? S.flow.priorityLabel(to.priority === 'none' ? S.flow.panel.none : S.flow.priority[to.priority]) : null;
      if (to.column === task.column && sorted) return { allowed: priority !== null, placed: false, text: priority ?? S.flow.sortedOrder };
      const option = moveOption(facts, to.column, actions.names(task));
      return { allowed: option.allowed, placed: !sorted, text: priority === null ? option.text : `${option.text}. ${priority}` };
    },
    drop(task, to, before) {
      void (async () => {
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
  const control = (column: RuleColumn, rule: ScheduleView | undefined): RuleControl[] => (rulesSupported && editRules ? [{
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

  if (state.status === 'files') return <>{fallback}</>;
  const opened = state.tasks.find(task => task.id === openId);
  const submit = (): void => {
    const title = draft?.trim() ?? '';
    if (title === '') return;
    // Поле, закрытое пока шла запись, не открывается снова.
    void actions.create(title).then(done => { if (done) setDraft(current => (current === null ? null : '')); });
  };
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex min-w-0 items-center gap-2 px-(--space-3) pt-(--space-3)">{header}</div>
      <div className="min-h-0 flex-1">
        <FlowBoard bridge={bridge} projectPath={projectPath} tasks={state.tasks} status={state.status} offline={state.offline}
          today={new Date().toISOString().slice(0, 10)} onRefresh={() => { void store.refresh(); }} actions={cardActions} ruleFor={ruleFor}
          rules={{ 'in-progress': control('in-progress', inProgress), review: control('review', review) }}
          onAdd={() => setDraft(current => current ?? '')} drag={drag} onSortChange={sort => setSorted(sort !== 'manual')}
          suggestions={(
            <>
              {draft !== null && (
                <Input autoFocus value={draft} aria-label={S.flow.newTitle} placeholder={S.flow.newTitle} data-flow-new=""
                  onChange={event => setDraft(event.target.value)}
                  onKeyDown={event => {
                    if (event.key === 'Enter') { event.preventDefault(); submit(); }
                    if (event.key === 'Escape') setDraft(null);
                  }} />
              )}
              <SuggestedStrip bridge={bridge} projects={[project]} />
            </>
          )}
          panel={opened !== undefined && state.projectId !== null && (
            <TaskPanel bridge={writer} board={bridge} projectId={state.projectId} projectPath={projectPath} task={opened}
              actions={cardActions} onClose={() => setOpenId(null)} />
          )} />
      </div>
      {question !== null && <MoveDialog question={question} onAnswer={question.answer} />}
      {ruleForm !== null && <ScheduleForm bridge={bridge} id={ruleForm.id} columnRule={ruleForm} onClose={() => setRuleForm(null)} />}
    </div>
  );
}
