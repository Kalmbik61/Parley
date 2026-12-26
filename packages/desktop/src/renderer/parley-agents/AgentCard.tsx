import { Calendar, MoreVertical, Play } from 'lucide-react';
import { useRef, useState } from 'react';
import type { AgentActivityItem, AgentSummary, ScheduleView } from '@parley/protocol';
import { S } from '../../shared/strings.js';
import { decodeIpcError } from '../../shared/ipc-error.js';
import { projectName } from '../lib/project-name.js';
import { useUiStore } from '../store/ui.js';
import { Button } from '../ui/button.js';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from '../ui/dropdown-menu.js';
import { AgentAvatar } from './AgentAvatar.js';
import { AgentProvider } from './AgentProvider.js';
import { hostSentence } from './run-text.js';
import { scheduleRunBlocked, scheduleWhenText } from './schedule-text.js';

export interface AgentCardProps {
  agent: AgentSummary;
  providerId: string | undefined;
  /** Строки расписаний подтверждённого списка; `null` — списка ещё нет. */
  scheduleLines: string[] | null;
  activityState: AgentActivityItem['state'] | undefined;
  canRun: boolean;
  timers: readonly ScheduleView[] | null;
  now: number;
  runSchedule: ((schedule: ScheduleView) => Promise<'run' | 'card' | undefined>) | undefined;
  onViewSchedules: (() => void) | undefined;
  canSchedule: boolean;
  onRun: () => void;
  onSchedule: () => void;
  onEdit: () => void;
  onDuplicate: () => Promise<void>;
  onDelete: () => Promise<void>;
}

function failureText(err: unknown, fallback: string): string {
  const info = decodeIpcError(err);
  const message = info.code === 'failed' ? '' : info.message.trim();
  return message === '' ? fallback : message;
}

export function AgentCard({ agent, providerId, scheduleLines, activityState, timers, now, runSchedule, onViewSchedules, canRun, canSchedule, onRun, onSchedule, onEdit, onDuplicate, onDelete }: AgentCardProps): JSX.Element {
  const A = S.parleyAgents;
  const L = A.schedules;
  const modeLabel = A.modes[agent.mode] ?? agent.mode;
  const activityText = activityState === undefined ? null
    : activityState === 'running' ? S.parleyAgents.filterWorking
    : activityState === 'waits' ? S.parleyAgents.filterWaits
    : S.parleyAgents.runs.states[activityState];
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pending = useRef(new Set<string>());
  const [starting, setStarting] = useState<readonly string[]>([]);
  const [started, setStarted] = useState(false);
  const locked = busy || confirmDelete;
  const hasTimers = timers !== null && timers.length > 0;
  const timer = timers?.length === 1 ? timers[0] : undefined;
  const runUnavailable = !hasTimers ? null
    : runSchedule === undefined ? L.runUnavailable
      : timer === undefined ? null : scheduleRunBlocked(timer, now);

  const startTimer = async (schedule: ScheduleView): Promise<void> => {
    if (runSchedule === undefined || pending.current.has(schedule.id) || scheduleRunBlocked(schedule, Date.now()) !== null) return;
    pending.current.add(schedule.id);
    setStarting([...pending.current]);
    setStarted(false);
    setError(null);
    try {
      if (await runSchedule(schedule) === 'run') setStarted(true);
    } catch (err: unknown) {
      setError(hostSentence(err, L.failed.runNow));
    } finally {
      pending.current.delete(schedule.id);
      setStarting([...pending.current]);
    }
  };

  const duplicate = async (): Promise<void> => {
    if (busy) return;
    setBusy(true); setError(null);
    try {
      await onDuplicate();
    } catch (err: unknown) {
      console.warn('[parley] duplicate agent', err);
      setError(failureText(err, S.parleyAgents.duplicateFailed));
    } finally {
      setBusy(false);
    }
  };

  const remove = async (): Promise<void> => {
    if (busy) return;
    setBusy(true); setError(null);
    try {
      await onDelete();
    } catch (err: unknown) {
      console.warn('[parley] delete agent', err);
      setError(failureText(err, S.parleyAgents.deleteFailed));
      setBusy(false);
      setConfirmDelete(false);
    }
  };

  return (
    <article
      className="flex min-w-0 flex-col gap-2 rounded-2xl border border-border bg-card p-3"
      data-agent={agent.stem}
    >
      <div className="flex min-w-0 items-start gap-2.5">
        <AgentAvatar agent={agent} />
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <h3 className="truncate font-medium" title={agent.name}>{agent.name}</h3>
          <div className="flex min-w-0 flex-wrap items-center gap-1">
            <span className="rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground">{modeLabel}</span>
            <AgentProvider provider={providerId} />
            {agent.role !== undefined && (
              <span className="rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground" data-agent-role={agent.role}>{S.parleyAgents.flowRole(S.parleyAgents.roles[agent.role])}</span>
            )}
            {agent.model !== undefined && agent.provider === providerId && (
              <span className="max-w-full truncate rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground" title={agent.model} data-agent-model="">{agent.model}</span>
            )}
          </div>
        </div>
      </div>
      <p className="line-clamp-2 text-sm text-muted-foreground" title={agent.description}>{agent.description}</p>
      {scheduleLines?.map((line, index) => (
        <div key={index} className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
          <Calendar aria-hidden size={12} />
          <span className="truncate" title={line}>{line}</span>
        </div>
      ))}
      {activityText != null && <p className="text-xs text-muted-foreground">{activityText}</p>}
      {runUnavailable !== null && <p className="break-words text-xs text-muted-foreground">{runUnavailable}</p>}
      {error !== null && <p role="alert" className="break-words text-xs text-destructive">{error}</p>}
      {started && error === null && <p role="status" className="text-xs text-muted-foreground">{L.runStarted}</p>}
      {confirmDelete ? (
        <div className="space-y-2 rounded-xl border border-destructive/40 p-3" role="group" aria-label={`${S.parleyAgents.menu.delete}: ${agent.name}`} data-agent-confirm>
          <p className="break-words text-xs">{S.parleyAgents.deleteConfirm(agent.name)}</p>
          <div className="flex flex-wrap gap-2">
            <Button type="button" size="sm" variant="outline" autoFocus disabled={busy} onClick={() => setConfirmDelete(false)}>{S.common.cancel}</Button>
            <Button type="button" size="sm" variant="destructive" disabled={busy} onClick={() => void remove()}>{S.parleyAgents.deleteConfirmButton}</Button>
          </div>
        </div>
      ) : (
        <div className="mt-auto flex min-w-0 flex-wrap items-center gap-1">
          {timers !== null && timers.length > 1 && runSchedule !== undefined ? (
            <DropdownMenu modal={false}>
              <DropdownMenuTrigger asChild>
                <Button type="button" size="sm" className="gap-1 px-2" aria-label={`${A.card.run}: ${agent.name}`} disabled={locked}>
                  <Play aria-hidden size={14} />
                  {A.card.run}
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="max-w-[min(24rem,calc(100vw-2rem))]">
                <DropdownMenuLabel>{A.card.chooseSchedule}</DropdownMenuLabel>
                {timers.map(schedule => {
                  const reason = scheduleRunBlocked(schedule, now);
                  return (
                    <DropdownMenuItem key={schedule.id} disabled={reason !== null || starting.includes(schedule.id)}
                      className="min-w-0 flex-col items-start" onSelect={() => void startTimer(schedule)}>
                      <span className="break-words" title={schedule.projectPath}>
                        {schedule.name || agent.name} · {projectName(schedule.projectPath)} · {scheduleWhenText(schedule)}
                      </span>
                      {reason !== null && <span className="text-xs text-muted-foreground">{reason}</span>}
                    </DropdownMenuItem>
                  );
                })}
                {onViewSchedules !== undefined && <DropdownMenuItem onSelect={onViewSchedules}>{A.card.viewSchedules}</DropdownMenuItem>}
              </DropdownMenuContent>
            </DropdownMenu>
          ) : (hasTimers || canRun) && (
            <Button type="button" size="sm" className="gap-1 px-2" aria-label={`${A.card.run}: ${agent.name}`}
              disabled={locked || timers === null || runUnavailable !== null || (timer !== undefined && starting.includes(timer.id))}
              onClick={timers === null ? undefined : timer === undefined ? onRun : () => void startTimer(timer)}>
              <Play aria-hidden size={14} />
              {A.card.run}
            </Button>
          )}
          {canRun && (timers === null || hasTimers) && (
            <Button type="button" size="sm" variant="outline" className="px-2"
              aria-label={`${A.card.manualRun}: ${agent.name}`} disabled={locked} onClick={onRun}>
              {A.card.manualRun}
            </Button>
          )}
          {runSchedule !== undefined && runUnavailable !== null && onViewSchedules !== undefined && (
            <Button type="button" size="sm" variant="ghost" className="px-2" onClick={onViewSchedules}>
              {A.card.viewSchedules}
            </Button>
          )}
          {canSchedule && (
            <Button type="button" size="sm" variant="outline" className="gap-1 px-2" aria-label={`${S.parleyAgents.card.schedule}: ${agent.name}`} disabled={locked} onClick={onSchedule}>
              <Calendar aria-hidden size={14} />
              {S.parleyAgents.card.schedule}
            </Button>
          )}
          {agent.mode === 'session' && (
            <Button type="button" size="sm" variant="outline" className="px-2" disabled={locked} onClick={() => useUiStore.getState().openNewSessionDialog(undefined, {
              preset: { role: agent.id, provider: agent.provider },
            })}>
              {S.parleyAgents.card.openAsSession}
            </Button>
          )}
          <span className="flex-1" />
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button type="button" size="sm" variant="ghost" className="px-2" aria-label={`${S.parleyAgents.edit}: ${agent.name}`} disabled={locked} data-agent-menu>
                <MoreVertical aria-hidden size={16} />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem aria-label={`${S.parleyAgents.menu.edit}: ${agent.name}`} onClick={onEdit}>
                {S.parleyAgents.menu.edit}
              </DropdownMenuItem>
              <DropdownMenuItem aria-label={`${S.parleyAgents.menu.duplicate}: ${agent.name}`} onClick={() => void duplicate()}>
                {S.parleyAgents.menu.duplicate}
              </DropdownMenuItem>
              <DropdownMenuItem aria-label={`${S.parleyAgents.menu.delete}: ${agent.name}`} onClick={() => setConfirmDelete(true)}>
                {S.parleyAgents.menu.delete}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      )}
    </article>
  );
}
