/**
 * Блок «Scheduled agents · this workspace» в карточке Workspace: только расписания этой работы. Строка открывает сессию
 * последнего запуска, а без сессии (запуск без неё или его ещё не было) — историю расписания. Сессии запусков в общем
 * списке карточки не стоят (`sidebarEntry`), поэтому «ждёт вас» виден здесь.
 */
import { useState } from 'react';
import { CalendarClock, Plus } from 'lucide-react';
import type { WindowWorkMap } from '@parley/core';
import { refKey, type ScheduleView } from '@parley/protocol';
import type { ParleyBridge } from '../../shared/bridge.js';
import { S } from '../../shared/strings.js';
import { sessionAttention } from '../attention/derive.js';
import { hostMethods } from '../lib/capabilities.js';
import { isoMs } from '../lib/iso-time.js';
import { useNow } from '../lib/use-now.js';
import { cn } from '../lib/cn.js';
import { AgentAvatar } from '../parley-agents/AgentAvatar.js';
import { AgentProviderWords } from '../parley-agents/AgentProvider.js';
import { useParleyAgentsStore } from '../parley-agents/agents-store.js';
import { openRunSession, ScheduleHistory } from '../parley-agents/ScheduleHistory.js';
import { ScheduleForm } from '../parley-agents/ScheduleForm.js';
import { localScheduleTime, scheduleExpired, scheduleResultEntries, scheduleWhenText } from '../parley-agents/schedule-text.js';
import { useActivityStore } from '../store/activity.js';
import { useHostStore } from '../store/host.js';
import { useWorksStore } from '../store/works.js';

interface Props {
  bridge: ParleyBridge;
  projectPath: string;
  map: Pick<WindowWorkMap, 'work'>;
  /** Кнопка добавления — только в карточке активной работы. */
  canAdd: boolean;
}

export function ScheduledAgents({ bridge, projectPath, map, canAdd }: Props): JSX.Element | null {
  const L = S.parleyAgents.schedules;
  const workId = map.work.id;
  const all = useParleyAgentsStore(s => s.schedules);
  const schedules = all.filter(row => row.projectPath === projectPath && row.workId === workId);
  const methods = hostMethods(useHostStore(s => s.status));
  const add = canAdd && methods.has('agents.saveSchedule');
  const [history, setHistory] = useState<ScheduleView | null>(null);
  const [adding, setAdding] = useState(false);
  if (schedules.length === 0 && !add) return null;
  return (
    // Клики и клавиши блока и его диалогов (порталы всплывают по дереву React) не доходят до карточки.
    <div role="group" aria-label={`${L.cardTitle} ${L.cardScope}: ${map.work.title}`} data-scheduled-agents className="mt-1 flex cursor-default flex-col gap-px"
      onClick={event => event.stopPropagation()} onDoubleClick={event => event.stopPropagation()}
      onKeyDown={event => event.stopPropagation()} onContextMenu={event => event.stopPropagation()}>
      {schedules.length > 0 && <div className="flex min-w-0 items-center gap-1.5 pl-[26px] text-[11px] leading-5">
        <CalendarClock className="size-[13px] shrink-0 text-(--color-accent-2-700)" aria-hidden="true" />
        <span className="min-w-0 truncate"><span className="font-semibold">{L.cardTitle}</span> <span className="text-muted-foreground">{L.cardScope}</span></span>
      </div>}
      {schedules.map(schedule => <Row key={schedule.id} schedule={schedule}
        onOpen={() => { if (!openRunSession(schedule.lastDispatch) && methods.has('agents.scheduleHistory')) setHistory(schedule); }} />)}
      {add && <button type="button" onClick={() => setAdding(true)}
        className="flex h-6 w-full items-center gap-1.5 rounded-full pl-[26px] text-left text-[11px] text-muted-foreground hover:bg-foreground/6 hover:text-(--color-text)">
        <span className="inline-flex w-[13px] shrink-0 justify-center"><Plus className="size-[11px]" aria-hidden="true" /></span>
        {L.addToWorkspace}
      </button>}
      {history !== null && <ScheduleHistory bridge={bridge} scheduleId={history.id}
        name={history.name || history.agentName || history.agent} onClose={() => setHistory(null)} />}
      {adding && <ScheduleForm bridge={bridge} id={null} place={{ projectPath, workId, title: map.work.title }} onClose={() => setAdding(false)} />}
    </div>
  );
}

function Row({ schedule, onOpen }: { schedule: ScheduleView; onOpen: () => void }): JSX.Element {
  const L = S.parleyAgents.schedules;
  const now = useNow(60_000);
  const color = useParleyAgentsStore(s => s.agents.find(row => row.stem === schedule.agent)?.color ?? 'slate');
  const row = schedule.lastDispatch;
  const sessionId = row?.runRef?.split('/')[1];
  const session = useWorksStore(s => sessionId === undefined ? undefined : s.entries
    .find(entry => entry.projectPath === row?.workProjectPath && entry.map.work.id === row.workId)
    ?.map.sessions.find(item => item.id === sessionId));
  const live = useActivityStore(s => session === undefined || row === undefined ? undefined
    : s.byRef[refKey({ projectPath: row.workProjectPath, workId: row.workId, sessionId: session.id })]);
  const name = schedule.name || schedule.agentName || schedule.agent;
  const needsYou = session !== undefined && sessionAttention(session, live?.activity ?? null) === 'needs-you';
  const paused = schedule.state === 'paused' || scheduleExpired(schedule, now.getTime());
  const [last] = scheduleResultEntries({
    runs: schedule.lastRun == null ? [] : [schedule.lastRun],
    dispatches: row === undefined ? [] : [row],
  });
  const state = needsYou ? L.needsYou : schedule.running ? L.state.running : paused ? L.state.paused : last?.state ?? L.noRuns;
  // На паузе время следующего запуска не показывается (m-14515).
  const next = !paused && schedule.kind === 'timer' && isoMs(schedule.nextDueAt) !== null
    ? ` · ${localScheduleTime(new Date(schedule.nextDueAt))}` : '';
  return (
    <button type="button" title={schedule.task} onClick={onOpen} data-card-schedule={schedule.id}
      className="flex w-full min-w-0 items-center gap-1.5 rounded-md py-0.5 pl-[26px] pr-1 text-left text-[11px] leading-4 hover:bg-foreground/6">
      <AgentAvatar agent={{ name, color }} size="xs" />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="min-w-0 flex-1 truncate">{name}</span>
          <span className={cn('max-w-[55%] shrink-0 truncate', needsYou ? 'font-semibold text-primary' : 'text-muted-foreground')}>{state}</span>
        </span>
        <span className="flex min-w-0 text-muted-foreground"><AgentProviderWords provider={schedule.provider} model={schedule.model} /></span>
        <span className="truncate text-muted-foreground">{scheduleWhenText(schedule)}{next}</span>
      </span>
    </button>
  );
}
