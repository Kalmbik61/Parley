/** История задачи страницами из `tasks.history`, обычными фразами. */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { TaskEventView } from '@parley/protocol';
import { S } from '../../shared/strings.js';
import { relativeTimeAgo } from '../lib/relative-time.js';
import { providerName } from '../board/dispatch-text.js';
import { Button } from '../ui/button.js';
import { columnTitle } from './move-text.js';
import type { FlowBridge } from './task-store.js';

export function eventText(event: TaskEventView): string {
  const words = S.flow.history;
  const data = event.data ?? {};
  switch (event.kind) {
    case 'created': return words.created;
    case 'column': return event.toColumn === null ? words.changed('') : words.moved(columnTitle(event.toColumn));
    case 'assigned': return words.taken(typeof data['taken'] === 'string' ? data['taken'] : '');
    case 'submitted': return words.submitted;
    case 'closed': return words.closed;
    case 'cycle-entered': return words.cycleEntered;
    case 'cycle-left': return words.cycleLeft;
    case 'attempt-started': {
      const agent = data['agent'] as { provider?: unknown; role?: unknown } | undefined;
      const who = typeof agent?.role === 'string' ? agent.role : typeof agent?.provider === 'string' ? providerName(agent.provider) : '';
      return words.started(who);
    }
    case 'attempt-ended': return words.ended;
    case 'removed': return data['to'] === undefined ? words.removed : words.transferred;
    case 'updated': {
      const names = Object.keys((data['after'] ?? {}) as Record<string, unknown>);
      if (names.length === 1 && names[0] === 'position') return words.reordered;
      return words.changed(names.map(name => words.fields[name as keyof typeof words.fields] ?? name).join(', '));
    }
  }
}

export function TaskHistory({ bridge, projectId, taskId, version }: { bridge: FlowBridge; projectId: string; taskId: string; version: number }): JSX.Element {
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
        {events.map(event => (
          <li key={event.seq} className="[overflow-wrap:anywhere]">
            {eventText(event)} <span className="text-xs text-muted-foreground">{relativeTimeAgo(event.at, now)}</span>
          </li>
        ))}
      </ul>
      {next !== null && <div><Button type="button" size="sm" variant="secondary" onClick={() => { void load(next); }}>{S.flow.panel.more}</Button></div>}
    </section>
  );
}
