import { Plus, Search } from 'lucide-react';
import { useMemo, useState } from 'react';
import type { AgentMode, AgentSummary, ScheduleView } from '@parley/protocol';
import type { ParleyBridge } from '../../shared/bridge.js';
import { S } from '../../shared/strings.js';
import type { ProviderInfo } from '../store/providers.js';
import { Input } from '../ui/input.js';
import { AgentCard } from './AgentCard.js';
import type { AgentInitialDraft } from './agent-draft.js';
import { useParleyAgentsStore } from './agents-store.js';
import { everyText } from './schedule-text.js';

export interface AgentGalleryProps {
  bridge: ParleyBridge;
  agents: AgentSummary[];
  schedules: ScheduleView[];
  providers: ProviderInfo[];
  canRun: boolean;
  canSchedule: boolean;
  onNew: () => void;
  onRun: (stem: string) => void;
  onSchedule: (stem: string) => void;
  onEdit: (stem: string) => void;
  onDuplicate: (draft: AgentInitialDraft) => void;
}

type Filter = 'all' | 'scheduled';

const FILTER_BUTTON = 'shrink-0 rounded-md px-2 py-1 text-sm text-muted-foreground hover:bg-accent';
const FILTER_ON = 'shrink-0 rounded-md bg-card px-2 py-1 text-sm font-medium shadow-sm';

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

export function AgentGallery({ bridge, agents, schedules, providers, canRun, canSchedule, onNew, onRun, onSchedule, onEdit, onDuplicate }: AgentGalleryProps): JSX.Element {
  const [filter, setFilter] = useState<Filter>('all');
  const [query, setQuery] = useState('');
  const A = S.parleyAgents;

  const scheduledStems = useMemo(() => {
    const set = new Set<string>();
    for (const schedule of schedules) set.add(schedule.agent);
    return set;
  }, [schedules]);

  const trimmedQuery = query.trim();
  const normalizedQuery = trimmedQuery.toLowerCase();

  const filtered = useMemo(() => {
    let list = agents;
    if (filter === 'scheduled') {
      list = list.filter((agent) => scheduledStems.has(agent.stem));
    }
    if (normalizedQuery !== '') {
      list = list.filter((agent) =>
        agent.name.toLowerCase().includes(normalizedQuery) ||
        agent.description.toLowerCase().includes(normalizedQuery)
      );
    }
    return list;
  }, [agents, filter, scheduledStems, normalizedQuery]);

  const allCount = agents.length;
  const scheduledCount = useMemo(() => agents.filter((agent) => scheduledStems.has(agent.stem)).length, [agents, scheduledStems]);

  const handleDuplicate = async (agent: AgentSummary): Promise<void> => {
    const { agent: detail } = await bridge.call('agents.get', { stem: agent.stem });
    if (detail === null) throw new Error('agent gone');
    const draft: AgentInitialDraft = {
      name: `${agent.name} copy`,
      description: detail.description,
      mode: detail.mode,
      color: detail.color,
      provider: detail.provider,
      tools: detail.tools,
      instructions: detail.instructions,
      stem: '',
    };
    onDuplicate(draft);
  };

  const handleDelete = async (stem: string): Promise<void> => {
    await bridge.call('agents.delete', { stem });
    await useParleyAgentsStore.getState().load(bridge);
  };

  return (
    <div className="flex min-w-0 flex-col gap-3">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span className="inline-flex shrink-0 items-center rounded-lg bg-muted p-0.5" role="group" aria-label={A.listTitle}>
          <button
            type="button"
            className={filter === 'all' ? FILTER_ON : FILTER_BUTTON}
            aria-pressed={filter === 'all'}
            onClick={() => setFilter('all')}
          >
            {A.filterAll} ({allCount})
          </button>
          <button
            type="button"
            className={filter === 'scheduled' ? FILTER_ON : FILTER_BUTTON}
            aria-pressed={filter === 'scheduled'}
            onClick={() => setFilter('scheduled')}
          >
            {A.filterScheduled} ({scheduledCount})
          </button>
        </span>
        <span className="relative min-w-[12rem] flex-1">
          <Search aria-hidden size={14} className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-muted-foreground" />
          <Input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={A.searchPlaceholder}
            className="pl-9"
            aria-label={A.searchPlaceholder}
          />
        </span>
      </div>
      {filtered.length === 0 && agents.length > 0 && (
        <p className="text-sm text-muted-foreground">{A.noResults}</p>
      )}
      <div className="grid grid-cols-1 min-[640px]:grid-cols-2 min-[900px]:grid-cols-3 gap-3">
        {filtered.map((agent) => (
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
            onDuplicate={() => handleDuplicate(agent)}
            onDelete={() => handleDelete(agent.stem)}
          />
        ))}
        <button
          type="button"
          onClick={onNew}
          className="flex min-h-[180px] flex-col items-center justify-center gap-2 rounded-2xl border-2 border-dashed border-border p-4 text-muted-foreground hover:bg-accent"
          aria-label={A.newAgent}
          data-new-agent
        >
          <span className="flex h-11 w-11 items-center justify-center rounded-xl bg-muted text-foreground">
            <Plus aria-hidden size={20} />
          </span>
          <span className="font-medium text-foreground">{A.newAgent}</span>
        </button>
      </div>
    </div>
  );
}
