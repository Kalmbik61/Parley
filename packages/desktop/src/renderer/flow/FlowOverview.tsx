/** Раздел Overview на настоящем хосте: ответы хоста становятся видами экрана, действия — его командами. */
import { daysBetween, dayInZone, cyclePace } from '@parley/core/task-metrics';
import type { FlowWaitReason } from '@parley/core';
import type { ParleyBridge } from '../../shared/bridge.js';
import { applyFocusTarget, buildFocusTargetDeps } from '../attention/focus-target.js';
import { resolveTaken, type BoardProject } from '../board/board-model.js';
import { targetInfo } from '../board/target-info.js';
import { useActivityStore } from '../store/activity.js';
import { useWorksStore } from '../store/works.js';
import { Changed } from './Changed.js';
import { NeedsYou, type NeedsYouActions, type NeedsYouItem } from './NeedsYou.js';
import { Overview, type CurrentCycleView, type MetricKey } from './Overview.js';
import type { OverviewData } from './overview-data.js';
import { planningWrite, type Planning } from './planning.js';
import type { TaskActions } from './task-actions.js';
import type { FlowTask } from './task-model.js';
import type { TaskCardActions } from './TaskCard.js';
import { continuesInRow, stopText } from './stop-text.js';

const command = (projectId: string): { projectId: string; commandId: string } => ({ projectId, commandId: crypto.randomUUID() });

export function FlowOverview({ bridge, project, projectId, tasks, data, planning, inProgressLimit, actions, cardActions, onOpen, onAssign, onMetric, onCycle, onNewTask, onNewGoal }: {
  bridge: ParleyBridge;
  project: BoardProject;
  projectId: string;
  tasks: readonly FlowTask[];
  data: OverviewData;
  planning: Planning;
  inProgressLimit: number | null;
  actions: TaskActions;
  cardActions: TaskCardActions;
  onOpen(taskId: string): void;
  onAssign(task: FlowTask): void;
  onMetric(key: MetricKey): void;
  onCycle(): void;
  onNewTask(): void;
  onNewGoal(): void;
}): JSX.Element | null {
  const entries = useWorksStore(s => s.entries);
  const activity = useActivityStore(s => s.byRef);
  const { overview, now } = data;
  if (overview === null) return null;
  const byId = new Map(tasks.map(task => [task.id, task]));
  const owner = (ref: string | null | undefined): ReturnType<typeof targetInfo> => targetInfo(resolveTaken(ref ?? undefined, project, entries), activity, new Date(now));
  const who = (ref: string): string => owner(ref)?.label ?? ref;
  const items: NeedsYouItem[] = data.needs.map(item => {
    const target = owner(item.owner);
    // Остановка команды приходит кодом причины; записи диспетчера хост уже назвал словами.
    const team = item.cause.startsWith('team:');
    const text = item.kind === 'stop' && team && item.reason !== null ? [stopText(item.reason), item.text].filter(Boolean).join('\n') : item.text;
    return {
      cause: item.cause, kind: item.kind, taskId: item.taskId, number: item.number, title: item.title,
      who: target?.label, at: item.at ?? undefined, text: text ?? undefined, options: item.options,
      dueDate: item.dueDate ?? undefined, session: target !== null && !target.gone, team, resumable: team && !item.cause.startsWith('team:parse:') && item.reason !== null && continuesInRow(item.reason), snoozedUntil: item.snoozedUntil ?? undefined,
    };
  });
  const task = (item: NeedsYouItem): FlowTask | undefined => byId.get(item.taskId);
  const done = async (run: () => Promise<unknown>): Promise<boolean> => (await planningWrite(run)) === 'done';
  const snooze = (item: NeedsYouItem, value: boolean): void => {
    void done(() => bridge.call('tasks.needs.snooze', { ...command(projectId), taskId: item.taskId, cause: item.cause, snooze: value }));
  };
  const version = (item: NeedsYouItem): number => data.needs.find(row => row.cause === item.cause)!.version;
  const needsActions: NeedsYouActions = {
    open: item => onOpen(item.taskId),
    openSession: item => {
      const focus = owner(task(item)?.taken)?.focus;
      if (focus != null) applyFocusTarget(focus, buildFocusTargetDeps());
    },
    answer: (item, answer) => done(() => bridge.call('tasks.flow.answer', { ...command(projectId), taskId: item.taskId, questionId: item.cause.slice('question:'.length), answer })),
    start: item => done(() => bridge.call('tasks.flow.start', { ...command(projectId), taskId: item.taskId, version: version(item), proposalVersion: Number(item.cause.split(':').at(-1)) })),
    resume: item => {
      const row = data.needs.find(one => one.cause === item.cause)!;
      return done(() => bridge.call('tasks.flow.continue', { ...command(projectId), taskId: item.taskId, kind: 'continue', reason: row.reason as FlowWaitReason, attemptId: row.attemptId }));
    },
    reassign: item => { const row = task(item); if (row !== undefined) onAssign(row); },
    accept: async item => { const row = task(item); return row !== undefined && actions.move(row, 'done', { confirmed: true }); },
    returnWith: async (item, note) => { const row = task(item); return row !== undefined && await cardActions.onReturn?.(row, note) !== false; },
    closeFindings: async item => { const row = task(item); return row !== undefined && actions.move(row, 'done', { confirmed: true }); },
    setDue: async (item, date) => { const row = task(item); return row !== undefined && actions.setDue(row, date); },
    snooze: item => snooze(item, true),
    unsnooze: item => snooze(item, false),
  };
  const read = (taskId: string, seq: number): void => { void done(() => bridge.call('tasks.updates.read', { ...command(projectId), taskId, seq })); };
  const today = dayInZone(now, overview.timeZone);
  const running = planning.cycles?.find(cycle => cycle.state === 'active');
  const inCycle = running === undefined ? [] : tasks.filter(row => row.cycleId === running.id);
  const cycle: CurrentCycleView | null = running === undefined ? null : {
    id: running.id, name: running.name, purpose: running.purpose, total: inCycle.length, done: inCycle.filter(row => row.column === 'done').length,
    pace: Math.round(cyclePace(inCycle.length, running, today)), daysLeft: daysBetween(today, running.endDate) + 1,
  };
  return (
    <Overview tasks={tasks} now={now} timeZone={overview.timeZone} stallHours={overview.stallHours} inProgressLimit={inProgressLimit}
      needs={<NeedsYou items={items} actions={needsActions} now={new Date(now)} />}
      changed={<Changed rows={data.updates.rows} more={data.updates.more} who={who} onRead={read} onHide={read} onOpen={onOpen} now={new Date(now)} />}
      cycle={cycle} weeks={overview.weeks}
      usage={overview.usage.map(row => ({ name: row.agent ?? row.vendor, input: row.input, output: row.output, completeness: row.completeness, stale: row.stale }))}
      onMetric={onMetric} onCycle={onCycle} onNewTask={onNewTask} onNewGoal={onNewGoal} />
  );
}
