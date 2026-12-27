import { Plus, Search } from 'lucide-react';
import { useMemo, useState } from 'react';
import type { AgentActivityItem, AgentSummary, ScheduleView } from '@parley/protocol';
import type { ParleyBridge } from '../../shared/bridge.js';
import { S } from '../../shared/strings.js';
import { useNow } from '../lib/use-now.js';
import { useHostSupports } from '../lib/capabilities.js';
import { useProvidersStore } from '../store/providers.js';
import { useUiStore } from '../store/ui.js';
import { useWorksStore, listedWorks } from '../store/works.js';
import { projectName } from '../lib/project-name.js';
import { Input } from '../ui/input.js';
import { AgentCard } from './AgentCard.js';
import type { AgentInitialDraft } from './agent-draft.js';
import { useParleyAgentsStore } from './agents-store.js';
import { providerForMode } from './provider-for-mode.js';
import { runSavedSchedule } from './ScheduleList.js';
import { scheduleWhenText } from './schedule-text.js';

export interface AgentGalleryProps {
  bridge: ParleyBridge;
  agents: AgentSummary[];
  /** null, пока у галереи нет подтверждённого списка расписаний. */
  schedules: ScheduleView[] | null;
  canRun: boolean;
  canRunSchedule?: boolean;
  onViewSchedules?: () => void;
  canSchedule: boolean;
  onNew: () => void;
  onRun: (stem: string) => void;
  onSchedule: (stem: string) => void;
  onEdit: (stem: string) => void;
  onDuplicate: (draft: AgentInitialDraft) => void;
}

type Filter = 'all' | 'scheduled' | 'running' | 'waits';

const FILTER_BUTTON = 'shrink-0 rounded-md px-2 py-1 text-sm text-muted-foreground hover:bg-accent';
const FILTER_ON = 'shrink-0 rounded-md bg-card px-2 py-1 text-sm font-medium shadow-sm';

export function AgentGallery({ bridge, agents, schedules, canRun, canRunSchedule = false, onViewSchedules, canSchedule, onNew, onRun, onSchedule, onEdit, onDuplicate }: AgentGalleryProps): JSX.Element {
  const providers = useProvidersStore(s => s.providers);
  const entries = useWorksStore(s => listedWorks(s.entries));
  const lastProvider = useUiStore(s => s.ui.lastProvider);
  const [selectedFilter, setFilter] = useState<Filter>('all');
  const activitySupported = useHostSupports('agents.activity');
  const activity = useParleyAgentsStore(s => activitySupported ? s.activity : null);
  const filterUnavailable = selectedFilter === 'scheduled' ? schedules === null
    : !activitySupported && (selectedFilter === 'running' || selectedFilter === 'waits');
  const filter = filterUnavailable ? 'all' : selectedFilter;
  const [query, setQuery] = useState('');
  const A = S.parleyAgents;
  const now = useNow(60_000).getTime();

  const scheduledStems = useMemo(() => {
    const set = new Set<string>();
    for (const schedule of schedules ?? []) set.add(schedule.agent);
    return set;
  }, [schedules]);

  const latestActivity = useMemo(() => {
    if (activity?.latestByAgent !== undefined) return new Map(Object.entries(activity.latestByAgent));
    const latest = new Map<string, AgentActivityItem>();
    // Старый хост отдаёт только ленту Runs, отсортированную по состоянию.
    for (const item of activity?.items ?? []) {
      const previous = latest.get(item.agent);
      if (previous === undefined || item.startedAt > previous.startedAt) latest.set(item.agent, item);
    }
    return new Map(Array.from(latest, ([stem, item]) => [stem, item.state]));
  }, [activity]);

  const groups = useMemo(() => ({
    all: agents,
    running: agents.filter(agent => latestActivity.get(agent.stem) === 'running'),
    waits: agents.filter(agent => latestActivity.get(agent.stem) === 'waits'),
    scheduled: agents.filter(agent => scheduledStems.has(agent.stem)),
  }), [agents, latestActivity, scheduledStems]);
  const filters: Filter[] = activitySupported ? ['all', 'running', 'waits'] : ['all'];
  if (schedules !== null) filters.push('scheduled');
  const labels = { all: A.filterAll, running: A.filterWorking, waits: A.filterWaits, scheduled: A.filterScheduled };
  const normalizedQuery = query.trim().toLowerCase();
  const filtered = normalizedQuery === '' ? groups[filter] : groups[filter].filter(agent =>
    agent.name.toLowerCase().includes(normalizedQuery) ||
    agent.description.toLowerCase().includes(normalizedQuery)
  );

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
      ...(detail.model === undefined ? {} : { model: detail.model }),
      ...(detail.role === undefined ? {} : { role: detail.role }),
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
        <span className="inline-flex max-w-full flex-wrap items-center rounded-lg bg-muted p-0.5" role="group" aria-label={A.listTitle}>
          {filters.map(key => (
            <button
              key={key}
              type="button"
              className={filter === key ? FILTER_ON : FILTER_BUTTON}
              aria-pressed={filter === key}
              onClick={() => setFilter(key)}
            >
              {labels[key]} ({groups[key].length})
            </button>
          ))}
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
      <p className="text-xs text-muted-foreground">{A.libraryHint}</p>
      {filtered.length === 0 && agents.length > 0 && (
        <p className="text-sm text-muted-foreground">{A.noResults}</p>
      )}
      <div className="grid grid-cols-1 min-[640px]:grid-cols-2 min-[900px]:grid-cols-3 gap-3">
        {filtered.map((agent) => {
          const agentSchedules = schedules?.filter(schedule => schedule.agent === agent.stem) ?? [];
          const timers = agentSchedules.filter(schedule => schedule.kind === 'timer');
          // Расписание по работам: «работа · когда»; у расписания без работы — имя проекта.
          const lines = schedules === null ? null : agentSchedules.length === 0 ? [A.card.noSchedule] : agentSchedules.map(schedule => {
            const work = entries.find(row => row.projectPath === schedule.projectPath && row.map.work.id === schedule.workId)?.map.work.title;
            return `${work ?? projectName(schedule.projectPath)} · ${scheduleWhenText(schedule)}`;
          });
          return (
            <AgentCard
              key={agent.id}
              agent={agent}
              providerId={agent.provider || providerForMode(providers, agent.mode, undefined, lastProvider)}
              scheduleLines={lines}
              activityState={latestActivity.get(agent.stem)}
              timers={schedules === null ? null : timers}
              now={now}
              runSchedule={canRunSchedule ? schedule => runSavedSchedule(bridge, schedule) : undefined}
              onViewSchedules={onViewSchedules}
              canRun={canRun}
              canSchedule={canSchedule}
              onRun={() => onRun(agent.stem)}
              onSchedule={() => onSchedule(agent.stem)}
              onEdit={() => onEdit(agent.stem)}
              onDuplicate={() => handleDuplicate(agent)}
              onDelete={() => handleDelete(agent.stem)}
            />
          );
        })}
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
