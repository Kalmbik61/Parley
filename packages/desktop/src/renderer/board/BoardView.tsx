/** Вид доски: шапка с фильтром и Refresh, четыре колонки, пустая доска и открытая карточка. */
import { useEffect, useMemo, useState } from 'react';
import type { ScheduleView } from '@parley/protocol';
import { S } from '../../shared/strings.js';
import type { ParleyBridge } from '../../shared/bridge.js';
import type { DragItem } from '../layout/dnd.js';
import { useHostSupports } from '../lib/capabilities.js';
import { useParleyAgentsStore } from '../parley-agents/agents-store.js';
import { ScheduleForm } from '../parley-agents/ScheduleForm.js';
import { folderName } from '../sidebar/sort.js';
import { useActivityStore } from '../store/activity.js';
import { useWorksStore } from '../store/works.js';
import { boardColumns, boardProjects, cardKey, filterProjects, findBacklogCard, resolveTaken } from './board-model.js';
import type { BoardCard, BoardFilter, BoardProject } from './board-model.js';
import { useBoardProjects, useBoardStore } from './board-store.js';
import { startColumnRule } from './board-actions.js';
import { BoardCardView } from './BoardCardView.js';
import { BoardColumn } from './BoardColumn.js';
import { CardDialog } from './CardDialog.js';
import { useDispatchStore } from './dispatch-store.js';
import { cardDispatch } from './dispatch-text.js';
import { NewTaskForm } from './NewTaskForm.js';
import { ProjectMenu } from './ProjectMenu.js';
import { SuggestedStrip } from './SuggestedStrip.js';
import { targetInfo } from './target-info.js';

type RuleColumn = 'in-progress' | 'review';

function columnRule(schedules: readonly ScheduleView[], project: BoardProject, column: RuleColumn): ScheduleView | undefined {
  if (project.inbox) return undefined;
  const rules = schedules.filter(row => row.kind === 'column' && row.columnKey === column);
  return rules.find(row => row.projectPath === project.projectPath)
    ?? rules.find(row => row.projectPath === project.key || project.paths.includes(row.projectPath));
}

const filterValue = (filter: BoardFilter, keys: ReadonlyMap<string, string>): string => {
  if (filter.kind === 'inbox') return 'inbox';
  // Проекта фильтра среди проектов доски нет: селект показывает его отдельным пунктом, а не «All projects».
  if (filter.kind === 'project') return keys.get(filter.path) ?? `p:${filter.path}`;
  return 'all';
};

export function BoardView({ bridge }: { bridge: ParleyBridge }): JSX.Element {
  const supported = useBoardStore(state => state.supported);
  const cardToOpen = useBoardStore(state => state.cardToOpen);
  const filter = useBoardStore(state => state.filter);
  const setFilter = useBoardStore(state => state.setFilter);
  const refresh = useBoardStore(state => state.refresh);
  const projects = useBoardProjects();
  const rulesSupported = useHostSupports('board.dispatch.startRule');
  const editRulesSupported = useHostSupports('agents.saveSchedule');
  const schedules = useParleyAgentsStore(state => state.schedules);
  const [ruleForm, setRuleForm] = useState<{ id: string | null; projectPath: string; column: RuleColumn } | null>(null);
  const entries = useWorksStore(state => state.entries);
  const activity = useActivityStore(state => state.byRef);
  const [showOlder, setShowOlder] = useState(false);
  const [openKey, setOpenKey] = useState<string | null>(null);
  // Форма одна на всё время, пока открыта; `dictate` считает нажатия Dictate и форму не пересоздаёт.
  const [form, setForm] = useState<{ dictate: number } | null>(null);

  const now = new Date();
  const today = now.toISOString().slice(0, 10);
  const columns = useMemo(() => boardColumns(projects, filter, today), [projects, filter, today]);

  const all = [...columns.backlog, ...columns.inProgress, ...columns.review, ...columns.done, ...columns.olderDone];
  const linkedCard = cardToOpen === null ? undefined : all.find(card => card.item.id === cardToOpen.id
    && !card.project.inbox && (card.project.projectPath === cardToOpen.projectPath || card.project.paths.includes(cardToOpen.projectPath)));
  const linkedKey = linkedCard ? cardKey(linkedCard) : null;
  useEffect(() => {
    if (linkedKey === null || useBoardStore.getState().cardToOpen !== cardToOpen) return;
    setOpenKey(linkedKey);
    useBoardStore.setState({ cardToOpen: null });
  }, [cardToOpen, linkedKey]);

  if (!supported) {
    return <div className="p-(--space-4) text-sm text-muted-foreground">{S.board.unavailable}</div>;
  }

  // Любой путь группы (ключ, основная копия, worktree) ведёт к одному пункту списка.
  const keys = new Map<string, string>();
  for (const project of projects) {
    if (project.inbox) continue;
    for (const path of [project.key, ...project.paths]) keys.set(path, `p:${project.key}`);
  }
  const filtered = filterProjects(projects, filter);
  const single = filter.kind === 'project' ? (filtered[0] ?? null) : null;
  const stale = projects.filter(project => !project.live);
  const missingPath = filter.kind === 'project' && !keys.has(filter.path) ? filter.path : null;
  const empty = all.length === 0;
  const doneCards = showOlder ? [...columns.done, ...columns.olderDone] : columns.done;
  const opened = openKey === null ? null : (all.find(card => cardKey(card) === openKey) ?? null);

  const infoFor = (card: BoardCard) =>
    card.state !== 'review' && (card.state === 'in-progress' || opened === card)
      ? targetInfo(resolveTaken(card.item.taken, card.project, entries), activity, now)
      : null;
  const ruleFor = (card: BoardCard): ScheduleView | undefined => {
    if (!rulesSupported || (card.state !== 'backlog' && card.state !== 'review')) return undefined;
    const rule = columnRule(schedules, card.project, card.state === 'backlog' ? 'in-progress' : 'review');
    return rule?.state === 'active' ? rule : undefined;
  };
  const renderCard = (card: BoardCard): JSX.Element => {
    const rule = ruleFor(card);
    return <BoardCardView key={cardKey(card)} bridge={bridge} card={card} target={infoFor(card)} onOpen={next => setOpenKey(cardKey(next))}
      rule={rule === undefined ? undefined : { agent: rule.agentName ?? rule.agent, projectPath: rule.projectPath }} />;
  };
  const ruleProjects = filtered.filter(project => !project.inbox);
  const ruleControls = (column: RuleColumn) => rulesSupported && editRulesSupported ? ruleProjects.map(project => {
    const rule = columnRule(schedules, project, column);
    return {
      key: project.key, project: project.title, agent: rule === undefined ? null : (rule.agentName ?? rule.agent),
      open: () => setRuleForm({ id: rule?.id ?? null, projectPath: rule?.projectPath ?? project.projectPath, column }),
    };
  }) : [];
  const inProgressDrop = {
    projectPaths: rulesSupported ? ruleProjects.filter(project => columnRule(schedules, project, 'in-progress')?.state === 'active').map(project => project.projectPath) : [],
    onCard: ({ projectPath, id, index, title }: Extract<DragItem, { kind: 'card' }>): void => {
      const { slots, inboxPath, sending } = useBoardStore.getState();
      const card = findBacklogCard(boardProjects(slots, inboxPath), projectPath, id, index, title);
      if (card === null || sending.has(cardKey(card))) return;
      const rule = columnRule(useParleyAgentsStore.getState().schedules, card.project, 'in-progress');
      const rows = useDispatchStore.getState().rows.get(card.project.projectPath) ?? [];
      if (rule?.state === 'active' && cardDispatch(rows, id).alive === null) void startColumnRule(bridge, card, rule.projectPath);
    },
  };

  const onFilter = (value: string): void => {
    if (value === 'all') setFilter({ kind: 'all' });
    else if (value === 'inbox') setFilter({ kind: 'inbox' });
    else {
      const project = projects.find(row => `p:${row.key}` === value);
      if (project) setFilter({ kind: 'project', path: project.key });
    }
  };
  const onRefresh = (): void => {
    for (const project of stale) for (const path of project.paths) void refresh(bridge, path);
  };

  // Открытая форма остаётся как есть: New task её не трогает, Dictate включает диктовку в ней же.
  const openForm = (): void => setForm(current => current ?? { dictate: 0 });
  const dictateIntoForm = (): void => setForm(current => ({ dictate: (current?.dictate ?? 0) + 1 }));

  const backlogTop = (
    <>
      {form !== null && (
        <NewTaskForm bridge={bridge} projects={projects} defaultPath={single !== null ? single.projectPath : null}
          dictate={form.dictate} onClose={() => setForm(null)} />
      )}
      <SuggestedStrip bridge={bridge} projects={filtered} />
    </>
  );

  return (
    <div className="relative flex h-full min-h-0 flex-col gap-3 overflow-hidden p-(--space-3)">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <h2 className="shrink-0 font-heading text-lg">{S.board.title}</h2>
        <select
          aria-label={S.board.filter}
          className="min-w-0 max-w-[260px] truncate rounded-md bg-background px-2 py-1 text-sm"
          value={filterValue(filter, keys)}
          onChange={event => onFilter(event.target.value)}
        >
          <option value="all">{S.board.allProjects}</option>
          {projects.map(project => (
            <option key={project.key} value={project.inbox ? 'inbox' : `p:${project.key}`}>{project.title}</option>
          ))}
          {missingPath !== null && <option value={`p:${missingPath}`}>{folderName(missingPath)}</option>}
        </select>
        {stale.length > 0 && (
          <button type="button" className="shrink-0 rounded-md px-2 py-1 text-sm hover:bg-accent" onClick={onRefresh}>{S.board.refresh}</button>
        )}
        <button type="button" className="shrink-0 rounded-md px-2 py-1 text-sm hover:bg-accent" onClick={openForm}>{S.board.newTask}</button>
        <button type="button" className="shrink-0 rounded-md px-2 py-1 text-sm hover:bg-accent" onClick={dictateIntoForm}>{S.board.dictate}</button>
        {single !== null && (
          <div className="ml-auto">
            <ProjectMenu bridge={bridge} project={single} onOpenFile={path => { void bridge.app.openBacklog(path); }} />
          </div>
        )}
      </div>
      {stale.length > 0 && <p className="text-xs text-muted-foreground">{S.board.liveUnavailable}</p>}
      {empty ? (
        <div className="flex flex-col gap-1 text-sm">
          <p>{S.board.empty}</p>
          <p className="text-muted-foreground">{S.board.emptyHint}</p>
        </div>
      ) : null}
      <div className="scrollbar-sleek flex min-h-0 flex-1 gap-3 overflow-x-auto">
        <BoardColumn title={S.board.columns.backlog} count={columns.backlog.length} top={backlogTop}>{columns.backlog.map(renderCard)}</BoardColumn>
        <BoardColumn title={S.board.columns.inProgress} count={columns.inProgress.length} rules={ruleControls('in-progress')} drop={inProgressDrop}>
          {columns.inProgress.map(renderCard)}
        </BoardColumn>
        <BoardColumn title={S.board.columns.review} count={columns.review.length} rules={ruleControls('review')}>
          {columns.review.map(renderCard)}
        </BoardColumn>
        <BoardColumn title={S.board.columns.done} count={columns.done.length}>
          {doneCards.map(renderCard)}
          {columns.olderDone.length > 0 && (
            <li>
              <button type="button" className="text-xs text-muted-foreground hover:underline" onClick={() => setShowOlder(value => !value)}>
                {showOlder ? S.board.hideOlder : S.board.showOlder(columns.olderDone.length)}
              </button>
            </li>
          )}
        </BoardColumn>
      </div>
      {ruleForm !== null && <ScheduleForm bridge={bridge} id={ruleForm.id} columnRule={ruleForm} onClose={() => setRuleForm(null)} />}
      <CardDialog bridge={bridge} card={opened} target={opened === null ? null : infoFor(opened)} onClose={() => setOpenKey(null)} />
    </div>
  );
}
