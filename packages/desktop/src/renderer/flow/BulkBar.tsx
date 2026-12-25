/** Общие действия с выбранными задачами: статус, приоритет, срок, метки. */
import { useContext } from 'react';
import { S } from '../../shared/strings.js';
import { Button } from '../ui/button.js';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger,
} from '../ui/dropdown-menu.js';
import { DUE_PRESETS, dayFromNow } from './due.js';
import { PRIORITIES } from './filters.js';
import { columnTitle } from './move-text.js';
import { LabelsContext } from './task-extras.js';
import { FLOW_COLUMNS, type FlowTask } from './task-model.js';

/** Больше хост за одну команду не принимает. */
export const BULK_MAX = 200;

export interface BulkControl {
  patch(ids: readonly string[], patch: { priority?: FlowTask['priority']; dueDate?: string | null; addLabelIds?: string[]; removeLabelIds?: string[] }): void | Promise<unknown>;
  /** Возвращает задачи, с которых надо снять выбор: их переносят только по одной. */
  move(ids: readonly string[], to: FlowTask['column']): Promise<readonly string[]>;
}

function Pick<T extends string>({ label, name, options, onPick, disabled }: {
  label: string; name: string; options: readonly (readonly [T, string])[]; onPick(value: T): void; disabled: boolean;
}): JSX.Element {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild><Button type="button" size="sm" disabled={disabled} data-bulk={name}>{label}</Button></DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        {options.map(([value, text]) => <DropdownMenuItem key={value} data-bulk-value={value} onSelect={() => onPick(value)}>{text}</DropdownMenuItem>)}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function BulkBar({ ids, tasks, control, onDeselect, onClear }: {
  /** Задачи доски: снять предлагаем только метки, что есть у выбранных. */
  tasks: readonly FlowTask[];
  ids: readonly string[]; control: BulkControl; onDeselect(ids: readonly string[]): void; onClear(): void;
}): JSX.Element {
  const many = ids.length > BULK_MAX;
  const labels = useContext(LabelsContext);
  const chosen = tasks.filter(task => ids.includes(task.id));
  return (
    <div role="toolbar" aria-label={S.flow.bulk.title} data-bulk-bar="" className="flex flex-wrap items-center gap-1.5 rounded-lg border border-border bg-card p-1.5 text-sm">
      <span className="px-1" aria-live="polite" data-bulk-count="">{S.flow.bulk.selected(ids.length)}</span>
      {many && <span className="text-xs text-destructive">{S.flow.bulk.tooMany(BULK_MAX)}</span>}
      <Pick label={S.flow.status} name="status" disabled={many} options={FLOW_COLUMNS.map(column => [column, columnTitle(column)] as const)}
        onPick={to => { void control.move(ids, to).then(onDeselect); }} />
      <Pick label={S.flow.panel.priority} name="priority" disabled={many}
        options={PRIORITIES.map(value => [value, value === 'none' ? S.flow.view.noPriority : S.flow.priority[value]] as const)}
        onPick={priority => { void control.patch(ids, { priority }); }} />
      <Pick label={S.flow.dueMenu.title} name="due" disabled={many}
        options={[...DUE_PRESETS.map(([name]) => [name, S.flow.dueMenu[name]] as const), ['none', S.flow.dueMenu.none] as const]}
        onPick={name => { const preset = DUE_PRESETS.find(row => row[0] === name); void control.patch(ids, { dueDate: preset === undefined ? null : dayFromNow(preset[1]) }); }} />
      <Pick label={S.flow.extras.labels} name="labels" disabled={many || labels.length === 0}
        options={[
          // Добавить — то, чего хоть у одной нет; снять — то, что хоть у одной есть.
          ...labels.filter(label => chosen.some(task => !task.labelIds.includes(label.id))).map(label => [`+${label.id}`, S.flow.bulk.addLabel(label.name)] as const),
          ...labels.filter(label => chosen.some(task => task.labelIds.includes(label.id))).map(label => [`-${label.id}`, S.flow.bulk.removeLabel(label.name)] as const),
        ]}
        onPick={value => { void control.patch(ids, value.startsWith('+') ? { addLabelIds: [value.slice(1)] } : { removeLabelIds: [value.slice(1)] }); }} />
      <Button type="button" size="sm" variant="ghost" data-bulk="clear" onClick={onClear}>{S.flow.bulk.clear}</Button>
    </div>
  );
}
