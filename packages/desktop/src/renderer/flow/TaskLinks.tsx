/** Связи задачи в панели (6.4б): кого держит, кто держит её, что рядом. Перенос связи не запрещают. */
import { useState } from 'react';
import { X } from 'lucide-react';
import { S } from '../../shared/strings.js';
import { Button } from '../ui/button.js';
import type { TaskDetailsView } from './task-extras.js';
import type { Edit } from './task-edit.js';
import type { FlowBridge } from './task-store.js';
import type { FlowTask } from './task-model.js';

const KINDS = ['blocked-by', 'blocks', 'related'] as const;
const select = 'min-w-0 rounded-md border border-input bg-background py-1 text-sm';

export function TaskLinks({ bridge, task, tasks, links, edit }: {
  bridge: FlowBridge; task: FlowTask; tasks: readonly FlowTask[]; links: TaskDetailsView['links']; edit: Edit;
}): JSX.Element {
  const T = S.flow.extras;
  const [kind, setKind] = useState<(typeof KINDS)[number]>('blocked-by');
  const [other, setOther] = useState('');
  const choices = tasks.filter(row => row.id !== task.id);
  const otherTaskId = choices.some(row => row.id === other) ? other : '';
  return (
    <section aria-label={T.links} className="flex min-w-0 flex-col gap-1">
      <h3 className="text-xs font-medium uppercase text-muted-foreground">{T.links}</h3>
      {links.map(link => (
        <div key={`${link.kind}:${link.taskId}`} className="flex min-w-0 items-center gap-1.5 text-sm" data-link={`${link.kind} ${link.number}`}>
          <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
            <span className="text-muted-foreground">{T.linkKind[link.kind]}</span> {link.number} {link.title}
            {link.column === 'done' && <span className="text-muted-foreground"> · {T.closed}</span>}
          </span>
          <button type="button" className="inline-flex size-7 shrink-0 items-center justify-center rounded-full hover:bg-foreground/10" aria-label={T.unlink(link.number)}
            onClick={() => { void edit(change => bridge.call('tasks.link.remove', { ...change, otherTaskId: link.taskId, kind: link.kind })); }}>
            <X className="size-3.5" aria-hidden="true" />
          </button>
        </div>
      ))}
      <form className="flex min-w-0 flex-wrap gap-1.5" onSubmit={event => {
        event.preventDefault();
        if (otherTaskId !== '') void edit(change => bridge.call('tasks.link.add', { ...change, otherTaskId, kind })).then(done => { if (done) setOther(''); });
      }}>
        <select className={select} value={kind} aria-label={T.linkType} onChange={event => setKind(event.target.value as typeof kind)}>
          {KINDS.map(item => <option key={item} value={item}>{T.linkKind[item]}</option>)}
        </select>
        <select className={`${select} flex-1`} value={otherTaskId} aria-label={T.linkTask} onChange={event => setOther(event.target.value)}>
          <option value="">{T.pickTask}</option>
          {choices.map(row => <option key={row.id} value={row.id}>{row.number} {row.title}</option>)}
        </select>
        <Button type="submit" size="sm" variant="secondary" disabled={otherTaskId === ''}>{T.add}</Button>
      </form>
    </section>
  );
}
