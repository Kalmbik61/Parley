/**
 * Поля задачи в панели: название и описание правятся на месте и сохраняются при выходе из поля; Esc отменяет правку.
 * Если задачу изменили в другом окне, введённый текст не пропадает: видны обе версии.
 */
import { Fragment, useId, useRef, useState } from 'react';
import { S } from '../../shared/strings.js';
import { useWorksStore } from '../store/works.js';
import { Button } from '../ui/button.js';
import { usePlanningData } from './planning.js';
import type { FlowTask } from './task-model.js';
import type { TaskPatch } from './TaskPanel.js';

/** `false` — правка не записана: текст остаётся в поле. */
type Save = (patch: TaskPatch) => Promise<boolean>;

/** Поле выглядит текстом задачи: рамка и фон появляются при наведении и фокусе. */
const plain = 'w-full rounded-[10px] border border-transparent bg-transparent px-1.5 hover:bg-foreground/5 focus-visible:border-ring focus-visible:bg-card focus-visible:outline-offset-0';

/** Фокус на панель: иначе он уйдёт на начало страницы, и Esc панель не закроет. `false` — панели нет. */
function keepFocus(element: HTMLElement): boolean {
  const panel = element.closest<HTMLElement>('[data-task-panel]');
  panel?.focus();
  return panel !== null;
}

function TextField({ label, value, multiline, required, placeholder, className, save }: {
  label: string; value: string; multiline?: boolean; required?: boolean; placeholder?: string; className: string; save(next: string): Promise<boolean>;
}): JSX.Element {
  /** `base` — что было в задаче, когда начали править. */
  const [edit, setEdit] = useState<{ base: string; draft: string } | null>(null);
  const cancelled = useRef(false);
  const conflict = edit !== null && value !== edit.base && value !== edit.draft && edit.draft !== edit.base;
  const commit = async (draft: string): Promise<void> => {
    if (draft === value || (required === true && draft.trim() === '')) { setEdit(null); return; }
    if (await save(draft)) setEdit(null);
  };
  const props = {
    'aria-label': label, placeholder, value: edit === null ? value : edit.draft,
    rows: multiline === true ? 2 : 1,
    className: `${plain} resize-none [field-sizing:content] ${className}`,
    onFocus: () => setEdit(current => current ?? { base: value, draft: value }),
    onChange: (event: { target: { value: string } }) => setEdit(current => ({ base: current?.base ?? value, draft: event.target.value })),
    onBlur: () => {
      if (cancelled.current) { cancelled.current = false; return; }
      // Чужую правку не затираем молча: выбор за человеком.
      if (edit === null || edit.draft === edit.base) { setEdit(null); return; }
      if (value === edit.base) void commit(edit.draft);
    },
    onKeyDown: (event: React.KeyboardEvent<HTMLElement>) => {
      // Название — одна строка по смыслу: Enter сохраняет, перенос не вставляет.
      if (event.key === 'Enter' && multiline !== true) { event.preventDefault(); (event.target as HTMLElement).blur(); return; }
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      cancelled.current = true;
      setEdit(null);
      // Фокус остаётся в панели: следующий Esc закроет её.
      const field = event.target as HTMLElement;
      if (!keepFocus(field)) field.blur();
    },
  };
  return (
    <div className="flex flex-col gap-1">
      <textarea {...props} />
      {conflict && (
        <div role="alert" className="flex flex-col gap-1 rounded-md border border-destructive/40 p-2 text-xs">
          <span>{S.flow.panel.changedElsewhere}</span>
          <span className="whitespace-pre-wrap [overflow-wrap:anywhere]" data-theirs="">{value}</span>
          <div className="flex gap-1.5">
            <Button type="button" size="sm" onClick={event => { keepFocus(event.currentTarget); void commit(edit.draft); }}>{S.flow.panel.keepMine}</Button>
            <Button type="button" size="sm" variant="secondary" onClick={event => { keepFocus(event.currentTarget); setEdit(null); }}>{S.flow.panel.takeTheirs}</Button>
          </div>
        </div>
      )}
    </div>
  );
}

const control = `${plain} h-[30px] text-[13px] text-foreground`;

/** Свойства — компактные строки «название — значение». */
export function TaskProps({ part, projectPath, task, status, save }: {
  /** Название с описанием и свойства — разные куски: в полном виде они в разных колонках. */
  part: 'title' | 'fields'; projectPath: string; task: FlowTask; status: string; save: Save;
}): JSX.Element {
  const entries = useWorksStore(s => s.entries);
  // Служебные пространства команд не предлагаем; уже выбранное у задачи остаётся в списке.
  const works = entries.filter(entry => entry.projectPath === projectPath && (entry.map.work.flowTask === undefined || entry.map.work.id === task.workId));
  const id = useId();
  const planning = usePlanningData();
  const name = 'text-[12.5px] text-muted-foreground';
  if (part === 'title') {
    return (
      <div className="flex flex-col gap-1">
        <TextField label={S.board.taskField} value={task.title} required className="-mx-1.5 text-[19px] font-semibold leading-tight"
          save={title => save({ title: title.trim() })} />
        <TextField label={S.board.detailsField} value={task.description} multiline placeholder={S.flow.panel.addDescription}
          className="-mx-1.5 text-sm" save={description => save({ description })} />
      </div>
    );
  }
  return (
    <div className="grid grid-cols-[82px_minmax(0,1fr)] items-center gap-x-2 gap-y-0.5 text-[13px]">
      <span className={name}>{S.flow.table.status}</span>
      <span className="px-1.5 py-1">{status}</span>
      <label className={name} htmlFor={`${id}-priority`}>{S.flow.panel.priority}</label>
      <select id={`${id}-priority`} className={control} value={task.priority} data-task-field="priority"
        onChange={event => { void save({ priority: event.target.value as FlowTask['priority'] }); }}>
        {(['urgent', 'high', 'medium', 'low', 'none'] as const).map(value => (
          <option key={value} value={value}>{value === 'none' ? S.flow.panel.none : S.flow.priority[value]}</option>
        ))}
      </select>
      <label className={name} htmlFor={`${id}-due`}>{S.flow.panel.due}</label>
      <input id={`${id}-due`} type="date" className={control} value={task.dueDate ?? ''} data-task-field="due"
        onChange={event => { void save({ dueDate: event.target.value === '' ? null : event.target.value }); }} />
      {([
        ['goalId', 'goal', planning.goals, task.goalId, S.flow.view.goal, S.flow.view.noGoal],
        ['cycleId', 'cycle', planning.cycles, task.cycleId, S.flow.view.cycle, S.flow.view.noCycle],
      ] as const).map(([key, field, list, value, title, none]) => list !== null && (
        <Fragment key={key}>
          <label className={name} htmlFor={`${id}-${field}`}>{title}</label>
          <select id={`${id}-${field}`} className={control} value={value ?? ''} data-task-field={field}
            onChange={event => { void save({ [key]: event.target.value === '' ? null : event.target.value }); }}>
            <option value="">{none}</option>
            {/* Завершённый цикл виден, только если задача в нём: добавить в него нельзя. */}
            {list.filter(item => item.id === value || !('state' in item) || item.state !== 'closed').map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
        </Fragment>
      ))}
      <label className={name} htmlFor={`${id}-workspace`}>{S.flow.panel.workspace}</label>
      <select id={`${id}-workspace`} className={control} value={task.workId ?? ''} data-task-field="workspace"
        onChange={event => { void save({ workId: event.target.value === '' ? null : event.target.value }); }}>
        <option value="">{S.flow.panel.none}</option>
        {task.workId !== null && !works.some(entry => entry.map.work.id === task.workId) && <option value={task.workId}>{task.workId}</option>}
        {works.map(entry => <option key={entry.map.work.id} value={entry.map.work.id}>{entry.map.work.title}</option>)}
      </select>
    </div>
  );
}
