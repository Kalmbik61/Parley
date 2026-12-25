/** Display: порядок в колонке и состав карточки. Выбор раскладки добавит таблица. */
import { S } from '../../shared/strings.js';
import { Button } from '../ui/button.js';
import {
  DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem,
  DropdownMenuSeparator, DropdownMenuTrigger,
} from '../ui/dropdown-menu.js';
import type { CardFields, FlowDisplay, FlowSort } from './filters.js';

export function DisplayMenu({ display, onChange }: { display: FlowDisplay; onChange(next: FlowDisplay): void }): JSX.Element {
  const words = S.flow.view;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild><Button type="button" size="sm" variant="secondary">{words.display}</Button></DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        <DropdownMenuLabel>{words.order}</DropdownMenuLabel>
        <DropdownMenuRadioGroup value={display.sort} onValueChange={sort => onChange({ ...display, sort: sort as FlowSort })}>
          {(['manual', 'priority', 'due'] as const).map(sort => <DropdownMenuRadioItem key={sort} value={sort}>{words.sort[sort]}</DropdownMenuRadioItem>)}
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        <DropdownMenuLabel>{words.onCard}</DropdownMenuLabel>
        {(Object.keys(display.fields) as (keyof CardFields)[]).map(field => (
          <DropdownMenuCheckboxItem key={field} checked={display.fields[field]} onSelect={event => event.preventDefault()}
            onCheckedChange={on => onChange({ ...display, fields: { ...display.fields, [field]: on } })}>
            {words.fields[field]}
          </DropdownMenuCheckboxItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
