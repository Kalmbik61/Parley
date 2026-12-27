/** Display: порядок в колонке и состав карточки. Раскладка — доска или таблица. */
import { S } from '../../shared/strings.js';
import { Button } from '../ui/button.js';
import {
  DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem,
  DropdownMenuSeparator, DropdownMenuTrigger,
} from '../ui/dropdown-menu.js';
import { KeyHint } from './KeyHint.js';
import type { CardFields, FlowDisplay, FlowLayout, FlowRows, FlowSort } from './filters.js';

import { usePlanningData } from './planning.js';

export function DisplayMenu({ display, onChange }: { display: FlowDisplay; onChange(next: FlowDisplay): void }): JSX.Element {
  const words = S.flow.view;
  const planning = usePlanningData();
  /** Цель и цикл предлагаются, только когда хост их отдаёт. */
  const has = (value: string): boolean => (value === 'goal' ? planning.goals !== null : value === 'cycle' ? planning.cycles !== null : true);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild><Button type="button" size="sm" variant="secondary">{words.display}</Button></DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        <DropdownMenuLabel>{words.layout}</DropdownMenuLabel>
        <DropdownMenuRadioGroup value={display.layout} onValueChange={layout => onChange({ ...display, layout: layout as FlowLayout })}>
          {(['board', 'table'] as const).map((layout, index) => (
            <DropdownMenuRadioItem key={layout} value={layout} aria-keyshortcuts={String(index + 1)}>
              {words.layouts[layout]}<KeyHint>{index + 1}</KeyHint>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        {display.layout === 'board' && (
          <>
            <DropdownMenuLabel>{words.rows}</DropdownMenuLabel>
            <DropdownMenuRadioGroup value={display.rows} onValueChange={rows => onChange({ ...display, rows: rows as FlowRows })}>
              {(['none', 'priority', 'goal', 'cycle'] as const).filter(has).map(value => <DropdownMenuRadioItem key={value} value={value}>{words.rowKinds[value]}</DropdownMenuRadioItem>)}
            </DropdownMenuRadioGroup>
            <DropdownMenuSeparator />
          </>
        )}
        <DropdownMenuLabel>{words.order}</DropdownMenuLabel>
        <DropdownMenuRadioGroup value={display.sort} onValueChange={sort => onChange({ ...display, sort: sort as FlowSort })}>
          {(['manual', 'priority', 'due'] as const).map(sort => <DropdownMenuRadioItem key={sort} value={sort}>{words.sort[sort]}</DropdownMenuRadioItem>)}
        </DropdownMenuRadioGroup>
        {display.layout === 'board' && <DropdownMenuSeparator />}
        {display.layout === 'board' && <DropdownMenuLabel>{words.onCard}</DropdownMenuLabel>}
        {display.layout === 'board' && (Object.keys(display.fields) as (keyof CardFields)[]).filter(has).map(field => (
          <DropdownMenuCheckboxItem key={field} checked={display.fields[field]} onSelect={event => event.preventDefault()}
            onCheckedChange={on => onChange({ ...display, fields: { ...display.fields, [field]: on } })}>
            {words.fields[field]}
          </DropdownMenuCheckboxItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
