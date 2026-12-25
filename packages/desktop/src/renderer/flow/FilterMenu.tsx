/** Фильтр над доской: поиск, меню приоритета и исполнителя, включённые фильтры по одному и счётчик. */
import { X } from 'lucide-react';
import { S } from '../../shared/strings.js';
import { Button } from '../ui/button.js';
import {
  DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem,
  DropdownMenuSeparator, DropdownMenuTrigger,
} from '../ui/dropdown-menu.js';
import { Input } from '../ui/input.js';
import { NO_FILTERS, PRIORITIES, hasFilters, type FlowFilters } from './filters.js';

export interface WhoOption { value: string; label: string }

const priorityName = (value: (typeof PRIORITIES)[number]): string => (value === 'none' ? S.flow.view.noPriority : S.flow.priority[value]);

export function FilterMenu({ filters, onChange, options, shown, total }: {
  filters: FlowFilters; onChange(next: FlowFilters): void; options: readonly WhoOption[]; shown: number; total: number;
}): JSX.Element {
  const words = S.flow.view;
  const chips: { key: string; label: string; next: FlowFilters }[] = [
    ...filters.priorities.map(value => ({ key: value, label: priorityName(value), next: { ...filters, priorities: filters.priorities.filter(row => row !== value) } })),
    ...(filters.who === null ? [] : [{ key: 'who', label: options.find(row => row.value === filters.who)?.label ?? words.nobody, next: { ...filters, who: null } }]),
    ...(filters.query.trim() === '' ? [] : [{ key: 'query', label: words.searchFor(filters.query.trim()), next: { ...filters, query: '' } }]),
  ];
  return (
    <>
      <Input type="search" className="h-8 w-60" value={filters.query} placeholder={words.search} aria-label={words.search}
        onChange={event => onChange({ ...filters, query: event.target.value })} />
      <DropdownMenu>
        <DropdownMenuTrigger asChild><Button type="button" size="sm" variant="secondary">{words.filter}</Button></DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="max-h-80 overflow-y-auto">
          <DropdownMenuLabel>{S.flow.panel.priority}</DropdownMenuLabel>
          {PRIORITIES.map(value => (
            <DropdownMenuCheckboxItem key={value} checked={filters.priorities.includes(value)} onSelect={event => event.preventDefault()}
              onCheckedChange={on => onChange({ ...filters, priorities: on ? [...filters.priorities, value] : filters.priorities.filter(row => row !== value) })}>
              {priorityName(value)}
            </DropdownMenuCheckboxItem>
          ))}
          <DropdownMenuSeparator />
          <DropdownMenuLabel>{words.who}</DropdownMenuLabel>
          <DropdownMenuRadioGroup value={filters.who ?? ''} onValueChange={value => onChange({ ...filters, who: value === '' ? null : value })}>
            <DropdownMenuRadioItem value="">{words.anyone}</DropdownMenuRadioItem>
            <DropdownMenuRadioItem value="nobody">{words.nobody}</DropdownMenuRadioItem>
            {options.map(row => <DropdownMenuRadioItem key={row.value} value={row.value}>{row.label}</DropdownMenuRadioItem>)}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
      {chips.map(chip => (
        <button key={chip.key} type="button" data-filter-chip={chip.key} aria-label={words.remove(chip.label)} onClick={() => onChange(chip.next)}
          className="inline-flex h-6 items-center gap-1 rounded-full bg-muted px-2 text-xs hover:bg-foreground/10">
          {chip.label}<X className="size-3" aria-hidden="true" />
        </button>
      ))}
      {hasFilters(filters) && (
        <>
          <span className="text-xs text-muted-foreground" role="status" data-flow-shown="">{words.shown(shown, total)}</span>
          <Button type="button" size="sm" variant="secondary" onClick={() => onChange(NO_FILTERS)}>{words.clear}</Button>
        </>
      )}
    </>
  );
}
