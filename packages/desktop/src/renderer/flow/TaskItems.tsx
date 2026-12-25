/** Подзадачи задачи в панели (6.4б). На доску они не попадают: карточка показывает только прогресс. */
import { useState } from 'react';
import { ArrowDown, ArrowUp, X } from 'lucide-react';
import { S } from '../../shared/strings.js';
import { Button } from '../ui/button.js';
import type { TaskDetailsView } from './task-extras.js';
import type { Edit } from './task-edit.js';
import type { FlowBridge } from './task-store.js';

const icon = 'inline-flex size-7 shrink-0 items-center justify-center rounded-full hover:bg-foreground/10 disabled:opacity-40';

export function TaskItems({ bridge, items, edit }: { bridge: FlowBridge; items: TaskDetailsView['items']; edit: Edit }): JSX.Element {
  const T = S.flow.extras;
  const [text, setText] = useState('');
  const move = (itemId: string, afterItemId: string | null): void => { void edit(change => bridge.call('tasks.item.move', { ...change, itemId, afterItemId })); };
  return (
    <section aria-label={T.subtasks} className="flex min-w-0 flex-col gap-1">
      <h3 className="text-xs font-medium uppercase text-muted-foreground">
        {T.subtasks}{items.length > 0 && <span data-items-progress> {T.progress(items.filter(item => item.done).length, items.length)}</span>}
      </h3>
      {items.map((item, index) => (
        <div key={item.id} className="flex min-w-0 items-center gap-1.5" data-item={item.text}>
          <input type="checkbox" className="shrink-0" checked={item.done} aria-label={T.done(item.text)}
            onChange={event => { const done = event.target.checked; void edit(change => bridge.call('tasks.item.update', { ...change, itemId: item.id, done })); }} />
          {/* Растёт по тексту; переводов строки в подзадаче нет: Enter сохраняет, вставленные становятся пробелами. */}
          <textarea key={item.text} rows={1} className={`min-w-0 flex-1 resize-none rounded-md bg-transparent px-1 text-sm [field-sizing:content] ${item.done ? 'text-muted-foreground line-through' : ''}`}
            defaultValue={item.text} maxLength={4096} aria-label={T.itemText}
            onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); event.currentTarget.blur(); } }}
            onBlur={event => {
              const next = event.target.value.replace(/\s*[\r\n]+\s*/g, ' ').trim();
              if (next !== '' && next !== item.text) void edit(change => bridge.call('tasks.item.update', { ...change, itemId: item.id, text: next }));
            }} />
          <button type="button" className={icon} aria-label={T.up(item.text)} disabled={index === 0} onClick={() => move(item.id, items[index - 2]?.id ?? null)}><ArrowUp className="size-3.5" aria-hidden="true" /></button>
          <button type="button" className={icon} aria-label={T.down(item.text)} disabled={index === items.length - 1} onClick={() => move(item.id, items[index + 1]!.id)}><ArrowDown className="size-3.5" aria-hidden="true" /></button>
          <button type="button" className={icon} aria-label={T.removeItem(item.text)} onClick={() => { void edit(change => bridge.call('tasks.item.remove', { ...change, itemId: item.id })); }}><X className="size-3.5" aria-hidden="true" /></button>
        </div>
      ))}
      <form className="flex min-w-0 gap-1.5" onSubmit={event => {
        event.preventDefault();
        const next = text.trim();
        if (next !== '') void edit(change => bridge.call('tasks.item.add', { ...change, text: next })).then(done => { if (done) setText(''); });
      }}>
        <input className="min-w-0 flex-1 rounded-md border border-input bg-background px-2 py-1 text-sm" value={text} maxLength={4096} aria-label={T.newItem} placeholder={T.newItem}
          onChange={event => setText(event.target.value)} />
        <Button type="submit" size="sm" variant="secondary" disabled={text.trim() === ''}>{T.add}</Button>
      </form>
    </section>
  );
}
