import { Plus } from 'lucide-react';
import type { AgentMode, AgentSummary, ScheduleView } from '@parley/protocol';
import { S } from '../../shared/strings.js';
import type { ProviderInfo } from '../store/providers.js';
import { AgentCard } from './AgentCard.js';
import { everyText } from './schedule-text.js';

export interface AgentGalleryProps {
  agents: AgentSummary[];
  schedules: ScheduleView[];
  providers: ProviderInfo[];
  canRun: boolean;
  canSchedule: boolean;
  onNew: () => void;
  onRun: (stem: string) => void;
  onSchedule: (stem: string) => void;
  onEdit: (stem: string) => void;
}

function modeOk(provider: ProviderInfo, mode: AgentMode): boolean {
  if (provider.agentModes !== undefined) {
    return provider.agentModes[mode].ok;
  }
  // Old host without agentModes: only reads was supported, indicated by agentRuns.
  if (mode === 'reads') {
    return provider.agentRuns === true;
  }
  return false;
}

function providerLabel(providers: ProviderInfo[], agent: AgentSummary): string {
  if (agent.provider !== undefined && agent.provider !== '') {
    const found = providers.find((p) => p.id === agent.provider);
    return found?.label ?? agent.provider;
  }
  const defaultProvider = providers.find((p) => modeOk(p, agent.mode));
  return defaultProvider?.label ?? S.parleyAgents.providerDefault;
}

function scheduleText(schedules: ScheduleView[], stem: string): string {
  const schedule = schedules.find((s) => s.agent === stem);
  if (schedule === undefined) return S.parleyAgents.card.noSchedule;
  return everyText(schedule.everyMinutes);
}

export function AgentGallery({ agents, schedules, providers, canRun, canSchedule, onNew, onRun, onSchedule, onEdit }: AgentGalleryProps): JSX.Element {
  return (
    <div className="grid grid-cols-1 min-[640px]:grid-cols-2 min-[900px]:grid-cols-3 gap-3">
      {agents.map((agent) => (
        <AgentCard
          key={agent.id}
          agent={agent}
          providerLabel={providerLabel(providers, agent)}
          scheduleText={scheduleText(schedules, agent.stem)}
          canRun={canRun}
          canSchedule={canSchedule}
          onRun={() => onRun(agent.stem)}
          onSchedule={() => onSchedule(agent.stem)}
          onEdit={() => onEdit(agent.stem)}
        />
      ))}
      <button
        type="button"
        onClick={onNew}
        className="flex min-h-[180px] flex-col items-center justify-center gap-2 rounded-2xl border-2 border-dashed border-border p-4 text-muted-foreground hover:bg-accent"
        aria-label={S.parleyAgents.newAgent}
        data-new-agent
      >
        <span className="flex h-11 w-11 items-center justify-center rounded-xl bg-muted text-foreground">
          <Plus aria-hidden size={20} />
        </span>
        <span className="font-medium text-foreground">{S.parleyAgents.newAgent}</span>
      </button>
    </div>
  );
}
