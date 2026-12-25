/** Счётчик колонки и её мягкий лимит: лимит только предупреждает, переносу не мешает. */
import { useState } from 'react';
import { S } from '../../shared/strings.js';
import { Button } from '../ui/button.js';
import { Input } from '../ui/input.js';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover.js';

export function ColumnCount({ title, shown, total, limit, onLimit }: {
  title: string;
  /** Видно с учётом фильтра. */
  shown: number;
  /** Всего в колонке: с ним сравнивается лимит. */
  total: number;
  limit: number | null;
  onLimit?: ((limit: number | null) => void) | undefined;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState('');
  const over = limit !== null && total > limit;
  const text = limit === null ? String(shown) : `${shown} / ${limit}`;
  const color = over ? 'font-medium text-destructive' : 'text-muted-foreground';
  if (onLimit === undefined) return <span className={`text-xs ${color}`} data-flow-count="">{text}</span>;
  const set = (next: number | null): void => { setOpen(false); onLimit(next); };
  const number = Number(value);
  const valid = Number.isInteger(number) && number >= 1 && number <= 9999;
  return (
    <Popover open={open} onOpenChange={next => { if (next) setValue(limit === null ? '' : String(limit)); setOpen(next); }}>
      <PopoverTrigger asChild>
        <button type="button" className={`rounded text-xs hover:bg-foreground/10 ${color}`} data-flow-count="" data-over={over ? '' : undefined}
          title={over ? S.flow.views.overLimit(total, limit) : S.flow.views.limitOf(title)} aria-label={`${S.flow.views.limitOf(title)}: ${text}`}>{text}</button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-56">
        <form className="flex flex-col gap-2 text-sm" onSubmit={event => { event.preventDefault(); if (valid) set(number); }}>
          <label className="flex flex-col gap-1">{S.flow.views.limit}
            <Input type="number" min={1} max={9999} value={value} autoFocus onChange={event => setValue(event.target.value)} />
          </label>
          <div className="flex gap-1.5">
            <Button type="submit" size="sm" disabled={!valid}>{S.flow.confirmMove}</Button>
            {limit !== null && <Button type="button" size="sm" variant="secondary" onClick={() => set(null)}>{S.flow.views.noLimit}</Button>}
          </div>
        </form>
      </PopoverContent>
    </Popover>
  );
}
