import { Calendar, Pencil, Play } from 'lucide-react';
import type { AgentSummary } from '@parley/protocol';
import { S } from '../../shared/strings.js';
import { Button } from '../ui/button.js';
import { AgentAvatar } from './AgentAvatar.js';

export interface AgentCardProps {
  agent: AgentSummary;
  /** Подпись провайдера из providers.store; если нет — id или умолчание окна. */
  providerLabel: string;
  /** Текст расписания: интервал или neutral-строка. */
  scheduleText: string;
  canRun: boolean;
  canSchedule: boolean;
  onRun: () => void;
  onSchedule: () => void;
  onEdit: () => void;
}

export function AgentCard({ agent, providerLabel, scheduleText, canRun, canSchedule, onRun, onSchedule, onEdit }: AgentCardProps): JSX.Element {
  const modeLabel = S.parleyAgents.modes[agent.mode] ?? agent.mode;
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
      <div className="mt-auto flex min-w-0 flex-wrap items-center gap-2">
        {canRun && (
          <Button type="button" size="sm" aria-label={`${S.parleyAgents.card.run}: ${agent.name}`} onClick={onRun}>
            <Play aria-hidden size={14} className="mr-1" />
            {S.parleyAgents.card.run}
          </Button>
        )}
        {canSchedule && (
          <Button type="button" size="sm" variant="outline" aria-label={`${S.parleyAgents.card.schedule}: ${agent.name}`} onClick={onSchedule}>
            <Calendar aria-hidden size={14} className="mr-1" />
            {S.parleyAgents.card.schedule}
          </Button>
        )}
        <span className="flex-1" />
        <Button type="button" size="sm" variant="ghost" aria-label={`${S.parleyAgents.edit}: ${agent.name}`} onClick={onEdit}>
          <Pencil aria-hidden size={14} />
        </Button>
      </div>
    </article>
  );
}
