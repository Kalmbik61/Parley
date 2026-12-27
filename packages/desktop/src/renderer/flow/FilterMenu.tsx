/** Фильтр над доской: поиск, меню приоритета и исполнителя, включённые фильтры по одному и счётчик. */
import { Fragment } from 'react';
import { X } from 'lucide-react';
import { S } from '../../shared/strings.js';
import { Button } from '../ui/button.js';
import {
  DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem,
  DropdownMenuSeparator, DropdownMenuTrigger,
} from '../ui/dropdown-menu.js';
import { Input } from '../ui/input.js';
import { KeyHint } from './KeyHint.js';
import { LabelChip } from './TaskLabels.js';
import type { TaskLabelView } from './task-extras.js';
import { usePlanningData } from './planning.js';
import { NO_FILTERS, PRIORITIES, hasFilters, type FlowFilters } from './filters.js';

export interface WhoOption { value: string; label: string }

const priorityName = (value: (typeof PRIORITIES)[number]): string => (value === 'none' ? S.flow.view.noPriority : S.flow.priority[value]);

export function FilterMenu({ filters, onChange, options, labels, shown, total, open, onOpenChange }: {
  open: boolean; onOpenChange(open: boolean): void;
  filters: FlowFilters; onChange(next: FlowFilters): void; options: readonly WhoOption[]; labels: readonly TaskLabelView[]; shown: number; total: number;
}): JSX.Element {
  const words = S.flow.view;
  const toggleLabel = (id: string, on: boolean): FlowFilters => ({ ...filters, labelIds: on ? [...filters.labelIds, id] : filters.labelIds.filter(row => row !== id) });
  const planning = usePlanningData();
  const chips: { key: string; label: string; next: FlowFilters; unavailable?: boolean }[] = [
    ...filters.priorities.map(value => ({ key: value, label: priorityName(value), next: { ...filters, priorities: filters.priorities.filter(row => row !== value) } })),
    // Удалённая метка задачи не прячет: фильтр показан недоступным, пока человек его не уберёт.
    ...filters.labelIds.map(id => {
      const found = labels.find(label => label.id === id);
      return { key: `label-${id}`, label: found?.name ?? words.labelGone, next: toggleLabel(id, false), unavailable: found === undefined };
    }),
    ...([['goalId', planning.goals, words.goalGone], ['cycleId', planning.cycles, words.cycleGone]] as const).flatMap(([key, list, gone]) => {
      const id = filters[key];
      if (id == null) return [];
      const found = list?.find(item => item.id === id);
      return [{ key, label: found?.name ?? gone, next: { ...filters, [key]: null }, unavailable: found === undefined }];
    }),
    ...(filters.who === null ? [] : [{ key: 'who', label: options.find(row => row.value === filters.who)?.label ?? words.nobody, next: { ...filters, who: null } }]),
    ...(filters.query.trim() === '' ? [] : [{ key: 'query', label: words.searchFor(filters.query.trim()), next: { ...filters, query: '' } }]),
  ];
  return (
    <>
      <Input type="search" className="h-8 w-72" value={filters.query} placeholder={words.search} aria-label={words.search}
        onChange={event => onChange({ ...filters, query: event.target.value })} />
      <DropdownMenu open={open} onOpenChange={onOpenChange}>
        <DropdownMenuTrigger asChild>
          <Button type="button" size="sm" variant="secondary" aria-keyshortcuts="F">{words.filter}<KeyHint>F</KeyHint></Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="max-h-80 overflow-y-auto">
          <DropdownMenuLabel>{S.flow.panel.priority}</DropdownMenuLabel>
          {PRIORITIES.map(value => (
            <DropdownMenuCheckboxItem key={value} checked={filters.priorities.includes(value)} onSelect={event => event.preventDefault()}
              onCheckedChange={on => onChange({ ...filters, priorities: on ? [...filters.priorities, value] : filters.priorities.filter(row => row !== value) })}>
              {priorityName(value)}
            </DropdownMenuCheckboxItem>
          ))}
          {labels.length > 0 && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuLabel>{S.flow.extras.labels}</DropdownMenuLabel>
              {labels.map(label => (
                <DropdownMenuCheckboxItem key={label.id} checked={filters.labelIds.includes(label.id)} onSelect={event => event.preventDefault()}
                  onCheckedChange={on => onChange(toggleLabel(label.id, on === true))}>
                  <LabelChip label={label} />
                </DropdownMenuCheckboxItem>
              ))}
            </>
          )}
          {([['goalId', planning.goals, S.flow.goals.title, words.anyGoal], ['cycleId', planning.cycles?.filter(cycle => cycle.state !== 'closed'), S.flow.cycles.title, words.anyCycle]] as const)
            .map(([key, list, title, any]) => list != null && list.length > 0 && (
              <Fragment key={key}>
                <DropdownMenuSeparator />
                <DropdownMenuLabel>{title}</DropdownMenuLabel>
                <DropdownMenuRadioGroup value={filters[key] ?? ''} onValueChange={value => onChange({ ...filters, [key]: value === '' ? null : value })}>
                  <DropdownMenuRadioItem value="">{any}</DropdownMenuRadioItem>
                  {list.map(item => <DropdownMenuRadioItem key={item.id} value={item.id}>{item.name}</DropdownMenuRadioItem>)}
                </DropdownMenuRadioGroup>
              </Fragment>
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
          data-unavailable={chip.unavailable === true ? '' : undefined}
          className="inline-flex h-6 items-center gap-1 rounded-full bg-muted px-2 text-xs hover:bg-foreground/10 data-[unavailable]:line-through data-[unavailable]:text-muted-foreground">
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
