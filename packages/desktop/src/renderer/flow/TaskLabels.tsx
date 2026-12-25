/** Метки задачи в панели (6.4б): назначить, создать, переименовать, перекрасить, удалить. */
import { useState } from 'react';
import { X } from 'lucide-react';
import { S } from '../../shared/strings.js';
import { Button } from '../ui/button.js';
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../ui/dropdown-menu.js';
import { labelColor, type TaskLabelView } from './task-extras.js';
import type { Edit } from './task-edit.js';
import type { FlowBridge } from './task-store.js';
import type { FlowTask } from './task-model.js';

const COLORS = ['clay', 'olive', 'slate', 'plum', 'ochre', 'teal'] as const;
const field = 'min-w-0 flex-1 rounded-md border border-input bg-background px-2 py-1 text-sm';

export function LabelChip({ label }: { label: TaskLabelView }): JSX.Element {
  return (
    <span className="inline-flex min-w-0 max-w-full items-center gap-1 rounded-full border border-border px-2 text-xs" data-label={label.name}>
      <span className="size-2 shrink-0 rounded-full" style={{ backgroundColor: labelColor(label.color) }} aria-hidden="true" />
      <span className="truncate">{label.name}</span>
    </span>
  );
}

export function TaskLabels({ bridge, task, labels, edit, write }: {
  bridge: FlowBridge; task: FlowTask; labels: readonly TaskLabelView[]; edit: Edit;
  /** Правка самих меток проекта: без версии задачи. */
  write(call: (commandId: string) => Promise<unknown>): Promise<boolean>;
}): JSX.Element {
  const T = S.flow.extras;
  const [name, setName] = useState('');
  const [managing, setManaging] = useState(false);
  const [removing, setRemoving] = useState<string | null>(null);
  const projectId = task.projectId;
  const chosen = labels.filter(label => task.labelIds.includes(label.id));
  const set = (labelIds: string[]): Promise<boolean> => edit(change => bridge.call('tasks.labels.set', { ...change, labelIds }));
  const create = async (): Promise<void> => {
    let created: string | undefined;
    const done = await write(async commandId => {
      const result = await bridge.call('tasks.label.create', { projectId, commandId, name: name.trim(), color: COLORS[labels.length % COLORS.length]! });
      created = result.labels.find(label => label.name === name.trim())?.id;
    });
    if (!done || created === undefined) return;
    setName('');
    await set([...task.labelIds, created]);
  };
  return (
    <section aria-label={T.labels} className="flex min-w-0 flex-col gap-1.5">
      <h3 className="text-xs font-medium uppercase text-muted-foreground">{T.labels}</h3>
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        {chosen.map(label => (
          <span key={label.id} className="inline-flex min-w-0 items-center">
            <LabelChip label={label} />
            <button type="button" aria-label={T.unset(label.name)} className="inline-flex size-6 items-center justify-center rounded-full hover:bg-foreground/10"
              onClick={() => { void set(task.labelIds.filter(id => id !== label.id)); }}><X className="size-3" aria-hidden="true" /></button>
          </span>
        ))}
        <DropdownMenu>
          <DropdownMenuTrigger asChild><Button type="button" size="sm" variant="secondary">{T.addLabel}</Button></DropdownMenuTrigger>
          <DropdownMenuContent align="start">
            {labels.map(label => (
              <DropdownMenuCheckboxItem key={label.id} checked={task.labelIds.includes(label.id)}
                onCheckedChange={on => { void set(on ? [...task.labelIds, label.id] : task.labelIds.filter(id => id !== label.id)); }}>
                <LabelChip label={label} />
              </DropdownMenuCheckboxItem>
            ))}
            <DropdownMenuItem onSelect={() => setManaging(value => !value)}>{managing ? T.doneEditing : T.editLabels}</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <form className="flex min-w-0 gap-1.5" onSubmit={event => { event.preventDefault(); if (name.trim() !== '') void create(); }}>
        <input className={field} value={name} maxLength={64} aria-label={T.newLabel} placeholder={T.newLabel} onChange={event => setName(event.target.value)} />
        <Button type="submit" size="sm" variant="secondary" disabled={name.trim() === ''}>{T.add}</Button>
      </form>
      {managing && labels.map(label => (
        <div key={`${label.id}:${label.version}`} className="flex min-w-0 flex-wrap items-center gap-1.5" data-label-edit={label.name}>
          <input className={field} defaultValue={label.name} maxLength={64} aria-label={T.renameLabel(label.name)}
            onBlur={event => {
              const next = event.target.value.trim();
              if (next !== '' && next !== label.name) void write(commandId => bridge.call('tasks.label.update', { projectId, commandId, labelId: label.id, version: label.version, name: next }));
            }} />
          <select className="rounded-md border border-input bg-background py-1 text-sm" value={label.color} aria-label={T.colorOf(label.name)}
            onChange={event => {
              const color = event.target.value as (typeof COLORS)[number];
              void write(commandId => bridge.call('tasks.label.update', { projectId, commandId, labelId: label.id, version: label.version, color }));
            }}>
            {COLORS.map(color => <option key={color} value={color}>{T.colors[color]}</option>)}
          </select>
          <Button type="button" size="sm" variant={removing === label.id ? 'destructive' : 'secondary'}
            onClick={() => {
              if (removing !== label.id) { setRemoving(label.id); return; }
              void write(commandId => bridge.call('tasks.label.remove', { projectId, commandId, labelId: label.id, version: label.version }));
            }}>{removing === label.id ? T.removeEverywhere : T.remove}</Button>
        </div>
      ))}
    </section>
  );
}
