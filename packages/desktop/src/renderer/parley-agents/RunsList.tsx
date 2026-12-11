/**
 * Список запусков агентов: строка — значок состояния (у идущего вращающееся кольцо), агент, слово состояния, время и
 * одна строка проекта, задачи и итога; длинное режется, полный текст — в `title` и в подробностях. Список берётся из
 * стора, который обновляет `AgentsSync` по `agents.changed`; здесь только вид. Время — относительное, раз в минуту.
 */
import { useEffect, useState } from 'react';
import { Clock, Play, Square, Zap } from 'lucide-react';
import type { AgentActivityItem, AgentActivityState, AgentRunView, Result } from '@parley/protocol';
import { displayLocale } from '../../shared/app-locale.js';
import type { ParleyBridge } from '../../shared/bridge.js';
import { S } from '../../shared/strings.js';
import { AgentStateDot } from '../components/AgentStateDot.js';
import { useNow } from '../lib/use-now.js';
import { projectName } from '../lib/project-name.js';
import { relativeTime } from '../lib/relative-time.js';
import { BLOCK, BLOCK_BODY, BLOCK_HEADING } from './block-style.js';
import { useHostStore } from '../store/host.js';
import { AgentAvatar } from './AgentAvatar.js';
import { useParleyAgentsStore } from './agents-store.js';
import { CardRunDetails } from './CardRunDetails.js';
import { RunDetails } from './RunDetails.js';
import { runDot, runDurationText, runStateText } from './run-text.js';

export interface RunsListProps {
  runs: readonly AgentRunView[];
  /** Имя агента по имени файла; нет — показывается само имя файла. */
  agentName: (stem: string) => string;
  onOpen: (runId: string) => void;
  /** Последнее чтение запусков не удалось. */
  readFailed?: boolean;
}

export function RunsList({ runs, agentName, onOpen, readFailed = false }: RunsListProps): JSX.Element {
  const R = S.parleyAgents.runs;
  const now = useNow(60_000);
  return (
    <section aria-label={R.title} className={BLOCK}>
      <h3 className={BLOCK_HEADING}>{R.title}</h3>
      <div className={BLOCK_BODY}>
      {readFailed && <p role="alert" className="text-xs text-destructive">{R.readFailed}</p>}
      {runs.length === 0 ? <p className="text-sm text-muted-foreground">{R.empty}</p> : (
        <ul className="flex flex-col gap-1">
          {runs.map((run) => {
            const name = agentName(run.agent);
            const state = runStateText(run);
            const second = `${projectName(run.projectPath)} · ${run.task}`;
            return (
              <li key={run.id} className="min-w-0" data-run={run.id} data-run-state={run.state}>
                <button type="button" aria-label={`${R.open}: ${name}, ${state}`}
                  className="flex w-full min-w-0 flex-col gap-0.5 rounded-lg bg-card px-2.5 py-1.5 text-left text-sm hover:bg-accent"
                  onClick={() => onOpen(run.id)}>
                  <span className="flex min-w-0 items-center gap-2">
                    <AgentStateDot state={runDot(run.state)} lifecycle="closed" />
                    <span className="min-w-0 flex-1 truncate font-medium" title={name}>{name}</span>
                    <span className="max-w-[55%] shrink truncate text-xs text-muted-foreground" title={state} data-run-state-text>{state}</span>
                    <span className="shrink-0 text-xs text-muted-foreground">{relativeTime(run.createdAt, now)}</span>
                  </span>
                  <span className="block truncate text-xs text-muted-foreground" title={`${run.projectPath} · ${run.task}`}>{second}</span>
                  {run.summary !== '' && <span className="block truncate text-xs" title={run.summary} data-run-summary>{run.summary.replace(/\s+/g, ' ')}</span>}
                </button>
              </li>
            );
          })}
        </ul>
      )}
      </div>
    </section>
  );
}

const FILTERS = ['all', 'running', 'waits', 'failed'] as const;
type Filter = (typeof FILTERS)[number];
type Activity = Result<'agents.activity'>;
const LIMIT = 200;
const OPEN_STATES: ReadonlySet<AgentActivityState> = new Set(['queued', 'running', 'waits']);
const ACTIVITY_DOTS = {
  queued: 'pending', running: 'working', waits: 'blocked', done: 'done',
  nothing: 'idle', failed: 'failed', cancelled: 'exited',
} as const;
const SOURCE_ICON = { run: Play, schedule: Clock, card: Square, rule: Zap };

const itemKey = (item: AgentActivityItem): string => `${item.kind}:${item.id}`;

function sourceLabel(source: AgentActivityItem['source']): string {
  const label = S.parleyAgents.runs.activity.sources[source.kind];
  return source.name === undefined || source.name === '' ? label : `${label} · ${source.name}`;
}

function groupOf(item: AgentActivityItem, now: Date): { key: string; label: string } {
  const groups = S.parleyAgents.runs.activity.groups;
  if (OPEN_STATES.has(item.state)) return { key: 'now', label: groups.now };
  const started = new Date(item.startedAt);
  const day = started.toDateString();
  if (day === now.toDateString()) return { key: 'today', label: groups.today };
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  if (day === yesterday.toDateString()) return { key: 'yesterday', label: groups.yesterday };
  return { key: day, label: started.toLocaleDateString(displayLocale(), { dateStyle: 'medium' }) };
}

export function ActivityRuns({ bridge, stepsAvailable, refreshToken = 0 }: { bridge: ParleyBridge; stepsAvailable: boolean; refreshToken?: number }): JSX.Element {
  const R = S.parleyAgents.runs;
  const A = R.activity;
  const now = useNow(1_000);
  const connections = useHostStore(s => s.connections);
  const agents = useParleyAgentsStore(s => s.agents);
  const [filter, setFilter] = useState<Filter>('all');
  const [data, setData] = useState<{ all: Activity; visible: Activity; filter: Filter }>();
  const [failed, setFailed] = useState(false);
  const [selected, setSelected] = useState<AgentActivityItem | null>(null);

  useEffect(() => {
    let ticket = 0;
    const read = (): void => {
      const request = ++ticket;
      const all = bridge.call('agents.activity', { limit: LIMIT });
      const visible = filter === 'all' ? all : bridge.call('agents.activity', { limit: LIMIT, state: filter });
      void Promise.all([all, visible]).then(
        ([all, visible]) => {
          if (request !== ticket) return;
          setData({ all, visible, filter });
          setSelected(previous => previous === null ? null
            : visible.items.find(item => itemKey(item) === itemKey(previous))
              ?? all.items.find(item => itemKey(item) === itemKey(previous)) ?? previous);
          setFailed(false);
        },
        () => { if (request === ticket) setFailed(true); },
      );
    };
    const runs = bridge.on('agents.changed', event => { if (event.what !== 'run-steps') read(); });
    const dispatch = bridge.on('board.dispatch.changed', read);
    const cards = bridge.on('backlog.changed', read);
    window.addEventListener('focus', read);
    read();
    return () => { ticket++; runs(); dispatch(); cards(); window.removeEventListener('focus', read); };
  }, [bridge, filter, connections, refreshToken]);

  const items = data?.filter === filter ? data.visible.items : [];
  const counts = data?.all.counters;
  const allCount = data?.all.items.length;
  const grouped = new Map<string, { label: string; items: AgentActivityItem[] }>();
  for (const item of items) {
    const { key, label } = groupOf(item, now);
    const group = grouped.get(key);
    if (group === undefined) grouped.set(key, { label, items: [item] });
    else group.items.push(item);
  }
  const groups = [...grouped.entries()].sort(([a], [b]) => Number(b === 'now') - Number(a === 'now'));
  const agentOf = (stem: string) => agents.find(agent => agent.stem === stem) ?? { name: stem, color: 'slate' as const };
  const close = (): void => { setSelected(null); };

  return (
    <div className="flex min-h-0 flex-1 flex-col md:grid md:grid-cols-[minmax(15rem,2fr)_minmax(0,3fr)]">
      <section aria-label={R.title} className={`min-h-0 min-w-0 flex-col gap-3 md:pr-3 ${selected === null ? 'flex' : 'hidden md:flex'}`}>
        <div aria-label={R.title} role="group" className="flex shrink-0 flex-wrap gap-1">
          {FILTERS.map(key => {
            const count = key === 'all' ? allCount === LIMIT ? `≥${LIMIT}` : allCount : counts?.[key];
            return (
              <button key={key} type="button" aria-pressed={filter === key}
                className="rounded-full bg-muted px-2 py-0.5 text-xs font-medium hover:bg-accent aria-pressed:bg-foreground aria-pressed:text-background"
                onClick={() => { if (key !== filter) { setFailed(false); setFilter(key); } }}>
                {A.filters[key]}{count !== undefined && ` ${count}`}
              </button>
            );
          })}
        </div>
        {failed && <p role="alert" className="text-xs text-destructive">{R.readFailed}</p>}
        <div className="scrollbar-sleek min-h-0 flex-1 space-y-4 overflow-y-auto pb-3">
          {!failed && items.length === 0 && (
            <p className="text-sm text-muted-foreground">{data?.filter !== filter ? A.loading : filter === 'all' ? R.empty : A.noMatches}</p>
          )}
          {groups.map(([key, group]) => (
            <section key={key} className="space-y-1">
              <h3 className="px-1 text-xs font-medium uppercase text-muted-foreground">{group.label}</h3>
              <ul className="space-y-1">
                {group.items.map(item => {
                  const id = itemKey(item);
                  const current = selected !== null && itemKey(selected) === id;
                  const agent = agentOf(item.agent);
                  const SourceIcon = SOURCE_ICON[item.source.kind];
                  const duration = item.endedAt === undefined && item.state !== 'running' && item.state !== 'waits'
                    ? R.details.notStarted : runDurationText({ startedAt: item.startedAt, endedAt: item.endedAt ?? null }, now.getTime());
                  return (
                    <li key={id} className="min-w-0" data-activity={id} data-run-state={item.state}>
                      <button type="button" aria-pressed={current} aria-label={`${R.open}: ${item.title}, ${agent.name}, ${R.states[item.state]}`}
                        className="flex w-full min-w-0 items-start gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-accent aria-pressed:bg-accent"
                        onClick={() => setSelected(item)}>
                        <AgentStateDot state={ACTIVITY_DOTS[item.state]} lifecycle="closed" className="mt-1" />
                        <span className="flex min-w-0 flex-1 flex-col gap-1">
                          <span className="truncate text-sm font-medium" title={item.title}>{item.title}</span>
                          <span className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
                            <AgentAvatar agent={agent} size="xs" />
                            <span className="truncate" title={agent.name}>{agent.name}</span>
                            <span aria-hidden>·</span>
                            <SourceIcon size={12} className="shrink-0" aria-hidden />
                            <span className="truncate" title={sourceLabel(item.source)}>{item.source.name || A.sources[item.source.kind]}</span>
                          </span>
                        </span>
                        <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{duration}</span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </section>
          ))}
        </div>
      </section>
      {selected !== null && (
        <div className="min-h-0 min-w-0 flex-1 md:border-l">
          {selected.kind === 'run'
            ? <RunDetails bridge={bridge} runId={selected.id} stepsAvailable={stepsAvailable} sourceLabel={sourceLabel(selected.source)} onClose={close} />
            : <CardRunDetails key={selected.id} item={selected} agentName={agentOf(selected.agent).name} sourceLabel={sourceLabel(selected.source)} onClose={close} />}
        </div>
      )}
    </div>
  );
}
