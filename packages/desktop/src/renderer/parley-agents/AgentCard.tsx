import { Calendar, MoreVertical, Play } from 'lucide-react';
import { useState } from 'react';
import type { AgentActivityItem, AgentSummary } from '@parley/protocol';
import { S } from '../../shared/strings.js';
import { decodeIpcError } from '../../shared/ipc-error.js';
import { useUiStore } from '../store/ui.js';
import { Button } from '../ui/button.js';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../ui/dropdown-menu.js';
import { AgentAvatar } from './AgentAvatar.js';

export interface AgentCardProps {
  agent: AgentSummary;
  /** Подпись провайдера из providers.store; если нет — id или умолчание окна. */
  providerLabel: string;
  /** Текст расписания: интервал или neutral-строка. */
  scheduleText: string;
  activityState: AgentActivityItem['state'] | undefined;
  canRun: boolean;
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

export function AgentCard({ agent, providerLabel, scheduleText, activityState, canRun, canSchedule, onRun, onSchedule, onEdit, onDuplicate, onDelete }: AgentCardProps): JSX.Element {
  const modeLabel = S.parleyAgents.modes[agent.mode] ?? agent.mode;
  const activityText = activityState === undefined ? null
    : activityState === 'running' ? S.parleyAgents.filterWorking
    : activityState === 'waits' ? S.parleyAgents.filterWaits
    : S.parleyAgents.runs.states[activityState];
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const locked = busy || confirmDelete;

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
          <div className="flex min-w-0 flex-wrap gap-1">
            <span className="rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground">{modeLabel}</span>
            <span className="rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground">{providerLabel}</span>
          </div>
        </div>
      </div>
      <p className="line-clamp-2 text-sm text-muted-foreground" title={agent.description}>{agent.description}</p>
      <div className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
        <Calendar aria-hidden size={12} />
        <span className="truncate">{scheduleText}</span>
      </div>
      {activityText != null && <p className="text-xs text-muted-foreground">{activityText}</p>}
      {error !== null && <p role="alert" className="break-words text-xs text-destructive">{error}</p>}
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
          {canRun && (agent.mode === 'reads' || agent.mode === 'session') && (
            <Button type="button" size="sm" className="gap-1 px-2" aria-label={`${S.parleyAgents.card.run}: ${agent.name}`} disabled={locked} onClick={onRun}>
              <Play aria-hidden size={14} />
              {S.parleyAgents.card.run}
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
