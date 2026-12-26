/** История задачи страницами из `tasks.history`, обычными фразами. */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { TaskEventView } from '@parley/protocol';
import { S } from '../../shared/strings.js';
import { resolveTaken, type BoardProject } from '../board/board-model.js';
import { sessionRowLabel } from '../lib/participant.js';
import { useWorksStore } from '../store/works.js';
import { relativeTimeAgo } from '../lib/relative-time.js';
import { providerName } from '../board/dispatch-text.js';
import { Button } from '../ui/button.js';
import { stopText } from './stop-text.js';
import { columnTitle } from './move-text.js';
import type { FlowBridge } from './task-store.js';

/** Строка хода команды; '' — запись служебная, человеку она ничего не говорит. */
function flowText(flow: string, data: Record<string, unknown>): string {
  const words = S.flow.team.full.journal;
  if (!(flow in words)) return '';
  const { stage, reason } = data;
  const detail = typeof stage === 'string' && stage in S.flow.team.stageName ? S.flow.team.stageName[stage as keyof typeof S.flow.team.stageName]
    : typeof reason === 'string' && reason in S.flow.team.reason ? stopText(reason as keyof typeof S.flow.team.reason) : '';
  const text = words[flow as keyof typeof words];
  return detail === '' ? text : `${text}: ${detail}`;
}

/** У задачи команды конец отрезка — это конец этапа, о нём уже есть своя запись. «Работа остановлена» читалась бы как сбой. */
export function readable(events: readonly TaskEventView[]): readonly TaskEventView[] {
  return events.some(event => typeof event.data?.['flow'] === 'string') ? events.filter(event => event.kind !== 'attempt-ended') : events;
}

/** `who` называет сессию или комнату по адресу `w-…/s-…`; нет такой — остаётся адрес. */
export function eventText(event: TaskEventView, who: (ref: string) => string = ref => ref): string {
  const words = S.flow.history;
  const data = event.data ?? {};
  // Ход команды называет себя сам: `flow` в записи точнее вида события.
  const flow = data['flow'];
  if (typeof flow === 'string') return flowText(flow, data);
  switch (event.kind) {
    case 'created': return words.created;
    case 'column': {
      if (event.toColumn === null) return words.changed('');
      const column = columnTitle(event.toColumn);
      return data['decision'] === 'return' && typeof data['note'] === 'string' ? words.returned(column, data['note']) : words.moved(column);
    }
    // Без имени (задачу взяла команда) строка называет колонку.
    case 'assigned': return typeof data['taken'] === 'string' ? words.taken(who(data['taken']))
      : event.toColumn === null ? '' : words.moved(columnTitle(event.toColumn));
    case 'submitted': return words.submitted;
    case 'closed': return words.closed;
    case 'cycle-entered': return words.cycleEntered;
    case 'cycle-left': return words.cycleLeft;
    case 'attempt-started': {
      const agent = data['agent'] as { provider?: unknown; role?: unknown } | undefined;
      const name = typeof agent?.role === 'string' ? agent.role.slice(agent.role.indexOf(':') + 1) : typeof agent?.provider === 'string' ? agent.provider : '';
      return words.started(providerName(name));
    }
    case 'attempt-ended': return words.ended;
    case 'removed': return data['to'] === undefined ? words.removed : words.transferred;
    case 'updated': {
      const names = Object.keys((data['after'] ?? {}) as Record<string, unknown>);
      if (names.length === 1 && names[0] === 'position') return words.reordered;
      // Служебная запись без полей человеку ничего не говорит: её в списке нет.
      return names.length === 0 ? '' : words.changed(names.map(name => words.fields[name as keyof typeof words.fields] ?? name).join(', '));
    }
  }
}

export function TaskHistory({ bridge, projectId, projectPath, taskId, version }: { bridge: FlowBridge; projectId: string; projectPath: string; taskId: string; version: number }): JSX.Element {
  const entries = useWorksStore(s => s.entries);
  const who = (ref: string): string => {
    const target = resolveTaken(ref, { paths: [projectPath], inbox: false } as unknown as BoardProject, entries);
    if (target === null) return ref;
    return target.kind === 'session' ? sessionRowLabel(target.session.id, target.session.label) : target.room.title;
  };
  const [events, setEvents] = useState<TaskEventView[]>([]);
  const [next, setNext] = useState<number | null>(null);
  const [failed, setFailed] = useState(false);
  const request = useRef(0);
  const load = useCallback(async (after: number | undefined): Promise<void> => {
    const ticket = ++request.current;
    try {
      const page = await bridge.call('tasks.history', { projectId, taskId, ...(after === undefined ? {} : { after }) });
      if (request.current !== ticket) return;
      setEvents(current => (after === undefined ? page.events : [...current, ...page.events]));
      setNext(page.nextAfter);
      setFailed(false);
    } catch {
      if (request.current === ticket) setFailed(true);
    }
  }, [bridge, projectId, taskId]);
  // Задача изменилась — история читается сначала.
  useEffect(() => { void load(undefined); }, [load, version]);
  const now = new Date();
  return (
    <section className="flex flex-col gap-1.5" aria-label={S.flow.panel.history}>
      <h3 className="text-xs font-medium uppercase text-muted-foreground">{S.flow.panel.history}</h3>
      {failed && <p role="status" className="text-xs text-destructive">{S.flow.panel.historyFailed}</p>}
      <ul className="flex flex-col gap-0.5 text-sm">
        {readable(events).map(event => ({ event, text: eventText(event, who) })).filter(row => row.text !== '').map(({ event, text }) => (
          <li key={event.seq} className="[overflow-wrap:anywhere]">
            {text} <span className="text-xs text-muted-foreground">{relativeTimeAgo(event.at, now)}</span>
          </li>
        ))}
      </ul>
      {next !== null && <div><Button type="button" size="sm" variant="secondary" onClick={() => { void load(next); }}>{S.flow.panel.more}</Button></div>}
    </section>
  );
}
