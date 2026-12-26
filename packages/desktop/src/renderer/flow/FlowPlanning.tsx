/** Разделы Goals и Cycles на настоящем хосте: ответы хоста становятся видами экранов, действия — его командами. */
import { useEffect, useState } from 'react';
import type { TaskMethodResults } from '@parley/protocol';
import type { ParleyBridge } from '../../shared/bridge.js';
import { decodeIpcError } from '../../shared/ipc-error.js';
import { localDay } from '../../shared/local-day.js';
import { CycleDialog } from './CycleDialog.js';
import { CyclePage } from './CyclePage.js';
import { Cycles, type CycleOutcome, type CycleView } from './Cycles.js';
import { FinishCycle } from './FinishCycle.js';
import { DeleteGoalDialog, GoalDialog } from './GoalDialog.js';
import { GoalPage } from './GoalPage.js';
import { Goals, type GoalView } from './Goals.js';
import { planningWrite, type HostCycle, type Planning } from './planning.js';
import type { FlowTask } from './task-model.js';

type Report = TaskMethodResults['tasks.cycle.report']['report'];

export interface PlanningActions {
  openTask(taskId: string): void;
  addTask(to: { goalId?: string; cycleId?: string }): void;
  showOnBoard(filter: { goalId?: string; cycleId?: string }): void;
}

interface Props {
  bridge: ParleyBridge;
  projectId: string;
  seq: number;
  tasks: readonly FlowTask[];
  planning: Planning;
  workKey: string | undefined;
  actions: PlanningActions;
}

const command = (projectId: string): { projectId: string; commandId: string } => ({ projectId, commandId: crypto.randomUUID() });

export function FlowGoals({ bridge, projectId, tasks, planning, workKey, actions }: Props): JSX.Element {
  const [openId, setOpenId] = useState<string | null>(null);
  const [editing, setEditing] = useState<'new' | 'edit' | 'delete' | null>(null);
  const today = localDay();
  const goals: GoalView[] = (planning.goals ?? []).map(goal => ({
    ...goal, documents: goal.documents, tasks: tasks.filter(task => task.goalId === goal.id),
  }));
  const goal = goals.find(item => item.id === openId);
  const change = (target: GoalView): { projectId: string; commandId: string; goalId: string; version: number } =>
    ({ ...command(projectId), goalId: target.id, version: planning.goals!.find(item => item.id === target.id)!.version });
  const write = async (run: () => Promise<unknown>): Promise<boolean> => (await planningWrite(run)) === 'done';
  /** Файлы проекта: путь проверяет хост. */
  const choose = async (): Promise<string[]> => {
    try {
      return await bridge.app.chooseFiles();
    } catch (error) {
      console.warn('[parley] chooseFiles', decodeIpcError(error).message);
      return [];
    }
  };
  const dialogs = (
    <>
      {(editing === 'new' || (editing === 'edit' && goal !== undefined)) && (
        <GoalDialog goal={editing === 'edit' ? goal : undefined} today={today} onClose={() => setEditing(null)}
          onSave={draft => write(() => (editing === 'edit' ? bridge.call('tasks.goal.update', { ...change(goal!), ...draft })
            : bridge.call('tasks.goal.create', { ...command(projectId), ...draft })))} />
      )}
      {editing === 'delete' && goal !== undefined && (
        <DeleteGoalDialog goal={goal} onClose={() => setEditing(null)} onDelete={() => write(() => bridge.call('tasks.goal.remove', change(goal)))} />
      )}
    </>
  );
  if (goal === undefined) return <><Goals goals={goals} today={today} onOpen={setOpenId} onNew={() => setEditing('new')} />{dialogs}</>;
  return (
    <div onKeyDown={event => { if (event.key === 'Escape' && !event.defaultPrevented && editing === null) { event.preventDefault(); setOpenId(null); } }}>
      <GoalPage goal={goal} today={today} workKey={workKey} actions={{
        back: () => setOpenId(null),
        showOnBoard: target => actions.showOnBoard({ goalId: target.id }),
        edit: () => setEditing('edit'),
        remove: () => setEditing('delete'),
        assess: (target, assessment) => { if (assessment !== target.assessment) void write(() => bridge.call('tasks.goal.update', { ...change(target), assessment })); },
        openTask: task => actions.openTask(task.id),
        addTask: target => actions.addTask({ goalId: target.id }),
        linkDocument: target => { void choose().then(async paths => {
          // Каждая привязка растит версию цели: следующая идёт с новой.
          let { version } = change(target);
          for (const path of paths) {
            const ok = await write(async () => {
              const result = await bridge.call('tasks.goal.document.add', { ...change(target), version, path });
              version = result.goals.find(item => item.id === target.id)!.version;
            });
            if (!ok) return;
          }
        }); },
        findDocument: (target, document) => { void choose().then(([path]) => {
          if (path !== undefined) void write(() => bridge.call('tasks.goal.document.relink', { ...change(target), documentId: document.id, path }));
        }); },
        moveDocument: (target, documentId, afterDocumentId) => { void write(() => bridge.call('tasks.goal.document.move', { ...change(target), documentId, afterDocumentId })); },
        removeDocument: (target, documentId) => { void write(() => bridge.call('tasks.goal.document.remove', { ...change(target), documentId })); },
      }} />
      {dialogs}
    </div>
  );
}

const DAY_MS = 86_400_000;
const points = (report: Report, today: string): CycleView['points'] => [...report.days, { day: today, ...report.end }];

function view(cycle: HostCycle, report: Report | undefined, tasks: readonly FlowTask[], names: ReadonlyMap<string, string>): CycleView {
  const closed = cycle.state === 'closed';
  const finishedDay = (cycle.finishedAt ?? report?.at ?? cycle.endDate).slice(0, 10);
  return {
    id: cycle.id, version: cycle.version, name: cycle.name, purpose: cycle.purpose, startDate: cycle.startDate, endDate: cycle.endDate,
    state: closed ? 'finished' : cycle.state === 'active' ? 'active' : 'planned',
    tasks: tasks.filter(task => task.cycleId === cycle.id),
    added: report?.tasks.filter(task => task.added).map(task => task.taskId) ?? [],
    points: report === undefined ? [] : points(report, closed ? finishedDay : localDay()),
    ...(closed && report !== undefined ? { report: {
      finishedAt: cycle.finishedAt ?? report.at,
      total: report.totals.total, done: report.totals.done, unaccepted: report.totals.closed.unaccepted, added: report.totals.added,
      days: Math.max(1, Math.round((Date.parse(finishedDay) - Date.parse(report.startDate)) / DAY_MS) + 1),
      points: points(report, finishedDay),
      items: report.tasks.flatMap(task => {
        const outcome: CycleOutcome | null = task.outcome === 'done' ? task.closedKind ?? 'manual'
          : task.outcome === 'moved' || task.outcome === 'no-cycle' ? task.outcome : null;
        return outcome === null ? [] : [{ taskId: task.taskId, number: task.number, title: task.title, outcome,
          movedTo: task.targetCycleId === null ? undefined : names.get(task.targetCycleId) }];
      }),
    } } : {}),
  };
}

export function FlowCycles({ bridge, projectId, seq, tasks, planning, actions }: Props): JSX.Element {
  const [openId, setOpenId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [finishing, setFinishing] = useState(false);
  const [reports, setReports] = useState<ReadonlyMap<string, Report>>(new Map());
  const today = localDay();
  const list = planning.cycles ?? [];
  // Числа идущего и завершённых считает хост; у запланированного считать нечего.
  const wanted = list.filter(cycle => cycle.state !== 'planned').map(cycle => cycle.id).join(' ');
  useEffect(() => {
    let stale = false;
    for (const cycleId of wanted === '' ? [] : wanted.split(' ')) {
      void bridge.call('tasks.cycle.report', { projectId, cycleId }).then(
        result => { if (!stale) setReports(current => new Map(current).set(cycleId, result.report)); }, () => {});
    }
    return () => { stale = true; };
  }, [bridge, projectId, wanted, seq]);
  const names = new Map(list.map(cycle => [cycle.id, cycle.name]));
  const cycles = list.map(cycle => view(cycle, reports.get(cycle.id), tasks, names));
  const cycle = cycles.find(item => item.id === openId);
  const running = cycles.find(item => item.state === 'active');
  const next = cycles.filter(item => item.state === 'planned' && item.id !== openId).sort((a, b) => a.startDate.localeCompare(b.startDate))[0];
  const dialogs = (
    <>
      {creating && (
        <CycleDialog today={today} onClose={() => setCreating(false)}
          onSave={async draft => (await planningWrite(() => bridge.call('tasks.cycle.create', { ...command(projectId), ...draft }))) === 'done'} />
      )}
      {finishing && cycle !== undefined && (
        <FinishCycle cycle={cycle} next={next} today={today} onClose={() => setFinishing(false)}
          working={new Map(cycle.tasks.flatMap(task => (task.execution.owner?.ref == null ? [] : [[task.id, task.execution.owner.ref.split('/').at(-1)!] as const])))}
          onFinish={finish => planningWrite(() => bridge.call('tasks.cycle.finish', { ...command(projectId), ...finish }))} />
      )}
    </>
  );
  if (cycle === undefined) return <><Cycles cycles={cycles} onOpen={setOpenId} onNew={() => setCreating(true)} />{dialogs}</>;
  return (
    <div onKeyDown={event => { if (event.key === 'Escape' && !event.defaultPrevented && !finishing) { event.preventDefault(); setOpenId(null); } }}>
      <CyclePage cycle={cycle} running={running} today={today} actions={{
        back: () => setOpenId(null),
        showOnBoard: target => actions.showOnBoard({ cycleId: target.id }),
        start: target => { void planningWrite(() => bridge.call('tasks.cycle.start', { ...command(projectId), cycleId: target.id, version: target.version })); },
        finish: () => setFinishing(true),
        addTask: target => actions.addTask({ cycleId: target.id }),
        openTask: actions.openTask,
      }} />
      {dialogs}
    </div>
  );
}
