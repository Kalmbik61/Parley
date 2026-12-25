/**
 * «Изменилось» на Overview (8.1б, данные — 8.1г): одна строка на задачу. Раскрытие отмечает прочитанным до последнего
 * показанного события, а не до конца журнала: пришедшее во время чтения остаётся новым.
 */
import type { TaskEventView } from '@parley/protocol';
import { S } from '../../shared/strings.js';
import { relativeTimeAgo } from '../lib/relative-time.js';
import { Button } from '../ui/button.js';
import { Chevron, SUMMARY } from './disclosure.js';
import { eventText } from './TaskHistory.js';

export interface ChangedRow { taskId: string; number: string; title: string; events: readonly TaskEventView[] }

export function Changed({ rows, more = 0, who, onRead, onOpen, onHide, now = new Date() }: {
  rows: readonly ChangedRow[];
  /** Сколько задач с новым не поместилось. */
  more?: number;
  /** Имя сессии или комнаты по адресу. */
  who?: (ref: string) => string;
  onRead(taskId: string, seq: number): void;
  onOpen(taskId: string): void;
  onHide(taskId: string, seq: number): void;
  now?: Date;
}): JSX.Element {
  const N = S.flow.needs;
  return (
    <section aria-label={N.changed} className="flex min-w-0 flex-col gap-1.5 rounded-3xl border border-border bg-card px-4 py-3.5" data-changed>
      <h2 className="m-0 text-base font-semibold">{N.changed}</h2>
      {rows.length === 0 && <p className="m-0 text-sm text-muted-foreground">{N.nothingNew}</p>}
      {rows.map(row => {
        const seq = Math.max(...row.events.map(event => event.seq));
        const last = row.events.find(event => event.seq === seq)!;
        return (
          <details key={row.taskId} className="group min-w-0" data-changed-task={row.number} onToggle={event => { if (event.currentTarget.open) onRead(row.taskId, seq); }}>
            <summary className={`${SUMMARY} w-full`}>
              <Chevron />
              <span className="min-w-0 flex-1 truncate">{row.number} {row.title}</span>
              <span className="shrink-0 text-xs text-muted-foreground">{relativeTimeAgo(last.at, now)}</span>
            </summary>
            <ul className="m-0 my-1.5 list-none p-0 pl-5 text-sm [overflow-wrap:anywhere]">
              {row.events.map(event => <li key={event.seq}>{eventText(event, who)}</li>)}
            </ul>
            <div className="flex gap-1.5 pb-1 pl-5">
              <Button type="button" size="sm" variant="outline" onClick={() => onOpen(row.taskId)}>{N.open}</Button>
              <Button type="button" size="sm" variant="ghost" onClick={() => onHide(row.taskId, seq)}>{N.hide}</Button>
            </div>
          </details>
        );
      })}
      {more > 0 && <p className="m-0 text-xs text-muted-foreground">{N.more(more)}</p>}
    </section>
  );
}
