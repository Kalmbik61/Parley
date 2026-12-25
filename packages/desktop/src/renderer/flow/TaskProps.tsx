/**
 * Поля задачи в панели: название и описание правятся на месте и сохраняются при выходе из поля; Esc отменяет правку.
 * Если задачу изменили в другом окне, введённый текст не пропадает: видны обе версии.
 */
import { useId, useRef, useState } from 'react';
import { S } from '../../shared/strings.js';
import { useWorksStore } from '../store/works.js';
import { Button } from '../ui/button.js';
import { Input } from '../ui/input.js';
import { Textarea } from '../ui/textarea.js';
import type { FlowTask } from './task-model.js';
import type { TaskPatch } from './TaskPanel.js';

/** `false` — правка не записана: текст остаётся в поле. */
type Save = (patch: TaskPatch) => Promise<boolean>;

function TextField({ label, value, multiline, required, save }: {
  label: string; value: string; multiline?: boolean; required?: boolean; save(next: string): Promise<boolean>;
}): JSX.Element {
  const id = useId();
  /** `base` — что было в задаче, когда начали править. */
  const [edit, setEdit] = useState<{ base: string; draft: string } | null>(null);
  const cancelled = useRef(false);
  const conflict = edit !== null && value !== edit.base && value !== edit.draft && edit.draft !== edit.base;
  const commit = async (draft: string): Promise<void> => {
    if (draft === value || (required === true && draft.trim() === '')) { setEdit(null); return; }
    if (await save(draft)) setEdit(null);
  };
  const props = {
    id, value: edit === null ? value : edit.draft,
    onFocus: () => setEdit(current => current ?? { base: value, draft: value }),
    onChange: (event: { target: { value: string } }) => setEdit(current => ({ base: current?.base ?? value, draft: event.target.value })),
    onBlur: () => {
      if (cancelled.current) { cancelled.current = false; return; }
      // Чужую правку не затираем молча: выбор за человеком.
      if (edit === null || edit.draft === edit.base) { setEdit(null); return; }
      if (value === edit.base) void commit(edit.draft);
    },
    onKeyDown: (event: React.KeyboardEvent<HTMLElement>) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      cancelled.current = true;
      setEdit(null);
      // Фокус остаётся в панели: следующий Esc закроет её.
      const field = event.target as HTMLElement;
      const panel = field.closest<HTMLElement>('[data-task-panel]');
      if (panel === null) field.blur(); else panel.focus();
    },
  };
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={id} className="text-xs font-medium text-muted-foreground">{label}</label>
      {multiline === true ? <Textarea rows={4} {...props} /> : <Input {...props} />}
      {conflict && (
        <div role="alert" className="flex flex-col gap-1 rounded-md border border-destructive/40 p-2 text-xs">
          <span>{S.flow.panel.changedElsewhere}</span>
          <span className="whitespace-pre-wrap [overflow-wrap:anywhere]" data-theirs="">{value}</span>
          <div className="flex gap-1.5">
            <Button type="button" size="sm" onClick={() => { void commit(edit.draft); }}>{S.flow.panel.keepMine}</Button>
            <Button type="button" size="sm" variant="secondary" onClick={() => setEdit(null)}>{S.flow.panel.takeTheirs}</Button>
          </div>
        </div>
      )}
    </div>
  );
}

const select = 'h-8 rounded-md border bg-background px-2 text-sm text-foreground';

export function TaskProps({ projectPath, task, save }: { projectPath: string; task: FlowTask; save: Save }): JSX.Element {
  const entries = useWorksStore(s => s.entries);
  const works = entries.filter(entry => entry.projectPath === projectPath);
  const field = 'flex flex-col gap-1 text-xs font-medium text-muted-foreground';
  return (
    <div className="flex flex-col gap-3">
      <TextField label={S.board.taskField} value={task.title} required save={title => save({ title: title.trim() })} />
      <TextField label={S.board.detailsField} value={task.description} multiline save={description => save({ description })} />
      <div className="grid grid-cols-2 gap-2">
        <label className={field}>{S.flow.panel.priority}
          <select className={select} value={task.priority} data-task-field="priority"
            onChange={event => { void save({ priority: event.target.value as FlowTask['priority'] }); }}>
            {(['urgent', 'high', 'medium', 'low', 'none'] as const).map(value => (
              <option key={value} value={value}>{value === 'none' ? S.flow.panel.none : S.flow.priority[value]}</option>
            ))}
          </select>
        </label>
        <label className={field}>{S.flow.panel.due}
          <Input type="date" value={task.dueDate ?? ''} data-task-field="due"
            onChange={event => { void save({ dueDate: event.target.value === '' ? null : event.target.value }); }} />
        </label>
        <label className={`${field} col-span-2`}>{S.flow.panel.workspace}
          <select className={select} value={task.workId ?? ''} data-task-field="workspace"
            onChange={event => { void save({ workId: event.target.value === '' ? null : event.target.value }); }}>
            <option value="">{S.flow.panel.none}</option>
            {task.workId !== null && !works.some(entry => entry.map.work.id === task.workId) && <option value={task.workId}>{task.workId}</option>}
            {works.map(entry => <option key={entry.map.work.id} value={entry.map.work.id}>{entry.map.work.title}</option>)}
          </select>
        </label>
      </div>
    </div>
  );
}
