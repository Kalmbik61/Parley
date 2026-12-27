/**
 * Список запусков агентов: строка — значок состояния (у идущего вращающееся кольцо), агент, слово состояния, время и
 * одна строка проекта, задачи и итога; длинное режется, полный текст — в `title` и в подробностях. Список берётся из
 * стора, который обновляет `AgentsSync` по `agents.changed`; здесь только вид. Время — относительное, раз в минуту.
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowLeft, ChevronRight, Clock, Play, Square, Zap } from 'lucide-react';
import type { AgentActivityItem, AgentActivityState, AgentRunView, Result } from '@parley/protocol';
import { displayLocale } from '../../shared/app-locale.js';
import type { ParleyBridge } from '../../shared/bridge.js';
import { S } from '../../shared/strings.js';
import { AgentStateDot } from '../components/AgentStateDot.js';
import { useNow } from '../lib/use-now.js';
import { projectName } from '../lib/project-name.js';
import { relativeTime } from '../lib/relative-time.js';
import { Button } from '../ui/button.js';
import { BLOCK, BLOCK_BODY, BLOCK_HEADING } from './block-style.js';
import { useHostStore } from '../store/host.js';
import { AgentAvatar } from './AgentAvatar.js';
import { AgentProviderWords } from './AgentProvider.js';
import { useParleyAgentsStore } from './agents-store.js';
import { CardRunDetails } from './CardRunDetails.js';
import { RunDetails } from './RunDetails.js';
import { RunStatus } from './RunStatus.js';
import { activityReasonText, runDot, runDurationText, runStateText } from './run-text.js';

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
    <section aria-label={R.title} className={`${BLOCK} max-w-[800px]`}>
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
                  className={`flex w-full min-w-0 flex-col gap-0.5 rounded-md border border-border bg-card px-2.5 py-1.5 text-left text-sm hover:bg-card-hover ${FOCUS}`}
                  onClick={() => onOpen(run.id)}>
                  <span className="flex min-w-0 items-center gap-2">
                    <AgentStateDot state={runDot(run.state)} lifecycle="closed" />
                    <span className="min-w-0 truncate font-medium" title={name}>{name}</span>
                    <span className="max-w-[55%] shrink truncate text-xs text-muted-foreground" title={state} data-run-state-text>{state}</span>
                    <span className="shrink-0 text-xs text-muted-foreground">{relativeTime(run.createdAt, now)}</span>
                  </span>
                  <span className="block truncate text-xs text-muted-foreground" title={`${run.projectPath} · ${run.task}`}>{second}</span>
                  <span className="flex min-w-0 text-xs text-muted-foreground"><AgentProviderWords provider={run.provider} model={run.model} /></span>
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
const PRIORITY: Record<AgentActivityState, number> = {
  waits: 0, running: 1, queued: 2, done: 3, nothing: 3, failed: 3, cancelled: 3,
};
const FOCUS = 'focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ring';
const SOURCE_ICON = { run: Play, schedule: Clock, card: Square, rule: Zap };

const itemKey = (item: Pick<AgentActivityItem, 'kind' | 'id'>): string => `${item.kind}:${item.id}`;

function sourceLabel(source: AgentActivityItem['source']): string {
  const label = S.parleyAgents.runs.activity.sources[source.kind];
  return source.name === undefined || source.name === '' ? label : `${label} · ${source.name}`;
}

function groupOf(item: AgentActivityItem, now: Date): { key: string; label: string } {
  const groups = S.parleyAgents.runs.activity.groups;
  if (item.state === 'waits') return { key: 'waits', label: groups.waits };
  if (item.state === 'running' || item.state === 'queued') return { key: 'in-progress', label: groups.inProgress };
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
  const [selection, setSelection] = useState<Pick<AgentActivityItem, 'kind' | 'id' | 'source'> | null>(null);
  const details = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLElement>(null);
  const activeFilter = useRef<HTMLButtonElement>(null);
  const opener = useRef<string | null>(null);
  const selectedKey = selection === null ? null : itemKey(selection);
  const selected = selectedKey === null ? undefined
    : data?.visible.items.find(item => itemKey(item) === selectedKey)
      ?? data?.all.items.find(item => itemKey(item) === selectedKey);

  useLayoutEffect(() => {
    if (selectedKey !== null) {
      details.current?.focus();
    } else if (opener.current !== null) {
      const row = Array.from(list.current?.querySelectorAll<HTMLElement>('[data-activity]') ?? [])
        .find(element => element.dataset.activity === opener.current);
      (row?.querySelector('button') ?? activeFilter.current)?.focus();
      opener.current = null;
    }
  }, [selectedKey]);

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
  const grouped = new Map<string, { label: string; items: AgentActivityItem[] }>();
  // Старый хост отдаёт активные и завершённые записи одним порядком по времени.
  const ordered = [...items].sort((a, b) => PRIORITY[a.state] - PRIORITY[b.state] || b.startedAt.localeCompare(a.startedAt));
  for (const item of ordered) {
    const { key, label } = groupOf(item, now);
    const group = grouped.get(key);
    if (group === undefined) grouped.set(key, { label, items: [item] });
    else group.items.push(item);
  }
  const agentOf = (stem: string) => agents.find(agent => agent.stem === stem) ?? { name: stem, color: 'slate' as const };
  const close = (): void => { setSelection(null); };
  // В широком окне подробности есть всегда: без выбора — у первой строки. В узком список и подробности сменяют друг друга по клику.
  const first = grouped.values().next().value?.items[0];
  const shown = selection ?? first ?? null;
  const shownKey = shown === null ? null : itemKey(shown);
  const shownItem = selection === null ? first : selected;

  return (
    <div className="@container/runs flex min-h-0 min-w-0 flex-1">
      <div className="flex min-h-0 min-w-0 flex-1 gap-3">
        <section ref={list} aria-label={R.title}
          className={`min-h-0 min-w-0 max-w-[800px] flex-1 flex-col gap-2 ${selection === null ? 'flex' : 'hidden @min-[690px]/runs:flex'}`}>
          <div aria-label={R.title} role="group" className="flex shrink-0 flex-wrap items-center gap-1 rounded-md bg-muted p-1">
            {FILTERS.map(key => {
              const count = key === 'all' ? undefined : counts?.[key];
              return (
                <button key={key} type="button" ref={key === filter ? activeFilter : undefined} aria-pressed={filter === key}
                  className={`rounded-md px-2 py-1 text-xs font-medium text-muted-foreground hover:bg-accent aria-pressed:bg-card aria-pressed:text-foreground aria-pressed:shadow-xs ${FOCUS}`}
                  onClick={() => { if (key !== filter) { setFailed(false); setFilter(key); } }}>
                  {A.filters[key]}{count !== undefined && <> <span className="tabular-nums">{count}</span></>}
                </button>
              );
            })}
            {counts !== undefined && <span className="ml-auto px-2 py-1 text-xs text-muted-foreground">{A.counterPeriod}</span>}
          </div>
          {failed && <p role="alert" className="text-xs text-destructive">{R.readFailed}</p>}
          <div className="scrollbar-sleek min-h-0 flex-1 space-y-3 overflow-y-auto pb-3">
            {!failed && items.length === 0 && (
              <p role="status" className="rounded-md border border-dashed border-border p-3 text-sm text-muted-foreground">
                {data?.filter !== filter ? A.loading : filter === 'all' ? R.empty : A.noMatches}
              </p>
            )}
            {[...grouped].map(([key, group]) => (
              <section key={key} className="space-y-1">
                <div className="flex items-baseline gap-2 px-1 text-xs text-muted-foreground">
                  <h3 className="font-semibold">{group.label}</h3>
                  {(key === 'waits' || key === 'in-progress') && <span className="tabular-nums">{group.items.length}</span>}
                </div>
                <ul className="grid gap-1">
                  {group.items.map(item => {
                    const id = itemKey(item);
                    const agent = agentOf(item.agent);
                    const SourceIcon = SOURCE_ICON[item.source.kind];
                    const source = sourceLabel(item.source);
                    const status = R.states[item.state];
                    const reason = activityReasonText(item);
                    const action = item.state === 'waits' ? A.actions.review : PRIORITY[item.state] < 3 ? A.actions.view : A.actions.result;
                    const hasDuration = item.notStarted !== true && (
                      item.endedAt !== undefined || item.state === 'running' || item.state === 'waits'
                    );
                    const time = hasDuration
                      ? runDurationText({ startedAt: item.startedAt, endedAt: item.endedAt ?? null }, now.getTime())
                      : relativeTime(item.endedAt ?? item.startedAt, now);
                    return (
                      <li key={id} className="min-w-0" data-activity={id} data-run-state={item.state}>
                        <button type="button" aria-pressed={shownKey === id} aria-label={A.openRow(action, agent.name, status ?? item.state, item.title)}
                          className={`flex w-full min-w-0 flex-col gap-0.5 rounded-md border border-border bg-card px-2.5 py-1.5 text-left hover:bg-card-hover aria-pressed:border-ring aria-pressed:bg-accent ${FOCUS}`}
                          onClick={() => { opener.current = id; setSelection({ kind: item.kind, id: item.id, source: item.source }); }}>
                          <span className="flex w-full min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                            <span className="flex min-w-0 max-w-full items-center gap-1.5">
                              <AgentAvatar agent={agent} size="xs" />
                              <span className="truncate text-sm font-semibold" title={agent.name}>{agent.name}</span>
                            </span>
                            <RunStatus state={item.state} label={status ?? item.state} />
                            <time className="shrink-0 text-xs tabular-nums text-muted-foreground" dateTime={item.endedAt ?? item.startedAt}
                              title={new Date(item.endedAt ?? item.startedAt).toLocaleString(displayLocale())}>{time}</time>
                          </span>
                          <span className="flex w-full min-w-0 items-center gap-2">
                            <span className="min-w-0 flex-1 truncate text-sm" title={item.title}>{item.title}</span>
                            <span className={`inline-flex shrink-0 items-center gap-0.5 rounded-full px-2 py-0.5 text-xs font-semibold ${item.state === 'waits' ? 'bg-primary text-primary-foreground' : 'bg-primary/10 text-primary'}`}>
                              {action}<ChevronRight size={13} aria-hidden />
                            </span>
                          </span>
                          <span className="flex w-full min-w-0 items-center gap-1 text-xs text-muted-foreground">
                            <SourceIcon size={12} className="shrink-0" aria-hidden />
                            <span className="truncate" title={source}>{source}</span>
                            {reason !== undefined && reason !== status && <span className="min-w-0 truncate" title={reason}>· {reason}</span>}
                          </span>
                          {item.provider !== undefined && <span className="flex w-full min-w-0 text-xs text-muted-foreground">
                            <AgentProviderWords provider={item.provider} model={item.model} />
                          </span>}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </section>
            ))}
          </div>
        </section>
        {shown !== null && (
          <div ref={details} tabIndex={-1} role="region" aria-label={R.details.title}
            className={`min-h-0 min-w-0 flex-1 rounded-md border border-border bg-card outline-none ${selection === null ? 'hidden @min-[690px]/runs:block' : ''}`}>
            {shown.kind === 'run'
              ? <RunDetails bridge={bridge} runId={shown.id} stepsAvailable={stepsAvailable} sourceLabel={sourceLabel(shownItem?.source ?? shown.source)} onClose={close} />
              : shownItem !== undefined
                ? <CardRunDetails key={shownItem.id} item={shownItem} agentName={agentOf(shownItem.agent).name} sourceLabel={sourceLabel(shownItem.source)} onClose={close} />
                : <div className="flex flex-col gap-2 p-(--space-3)">
                    <Button type="button" size="sm" variant="ghost" className="self-start @min-[690px]/runs:hidden" onClick={close}><ArrowLeft aria-hidden />{R.details.back}</Button>
                    <p role="status" className="text-sm text-muted-foreground">{R.details.gone}</p>
                  </div>}
          </div>
        )}
      </div>
    </div>
  );
}
