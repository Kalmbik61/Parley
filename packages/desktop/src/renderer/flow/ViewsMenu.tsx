/** Сохранённые виды доски: применить, сохранить, переименовать, удалить. */
import { useState } from 'react';
import { S } from '../../shared/strings.js';
import { Button } from '../ui/button.js';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../ui/dialog.js';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from '../ui/dropdown-menu.js';
import { Input } from '../ui/input.js';
import { fromSettings, viewSettings, type SavedView, type ViewSettings, type ViewsControl } from './views.js';

export function ViewsMenu({ control, current, selected, onSelect }: {
  control: ViewsControl; current: ViewSettings; selected: string | null; onSelect(view: SavedView | { id: string }): void;
}): JSX.Element {
  const words = S.flow.views;
  const [asking, setAsking] = useState<'new' | 'rename' | 'delete' | null>(null);
  const [name, setName] = useState('');
  const view = control.views.find(row => row.id === selected);
  // Фильтр или раскладку поменяли после выбора вида: имя без пометки выдавало бы доску за этот вид.
  const applied = view === undefined ? undefined : fromSettings(view.settings);
  const changed = applied !== undefined && JSON.stringify(viewSettings(applied.display, applied.filters)) !== JSON.stringify(current);
  const ask = (kind: 'new' | 'rename' | 'delete'): void => { setName(kind === 'rename' ? view?.name ?? '' : ''); setAsking(kind); };
  const confirm = async (): Promise<void> => {
    const kind = asking;
    setAsking(null);
    if (kind === 'new') {
      const id = await control.create(name.trim(), current);
      if (id !== null) onSelect({ id });
    } else if (view !== undefined) {
      await (kind === 'rename' ? control.update(view, { name: name.trim() }) : control.remove(view));
    }
  };
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button type="button" size="sm" variant="secondary" data-views="" className="max-w-56"><span className="truncate">{view === undefined ? words.title : changed ? words.changed(view.name) : view.name}</span></Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="max-h-80 max-w-72 overflow-y-auto">
          {control.views.length > 0 && (
            <>
              <DropdownMenuRadioGroup value={view?.id ?? ''} onValueChange={id => { const row = control.views.find(item => item.id === id); if (row !== undefined) onSelect(row); }}>
                {control.views.map(row => <DropdownMenuRadioItem key={row.id} value={row.id}><span className="truncate">{row.name}</span></DropdownMenuRadioItem>)}
              </DropdownMenuRadioGroup>
              <DropdownMenuSeparator />
            </>
          )}
          <DropdownMenuItem data-view-action="new" onSelect={() => ask('new')}>{words.save}</DropdownMenuItem>
          {view !== undefined && (
            <>
              <DropdownMenuItem data-view-action="update" onSelect={() => { void control.update(view, { settings: current }); }}>{words.update}</DropdownMenuItem>
              <DropdownMenuItem data-view-action="rename" onSelect={() => ask('rename')}>{words.rename}</DropdownMenuItem>
              <DropdownMenuItem data-view-action="delete" onSelect={() => ask('delete')}>{words.remove}</DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      {asking !== null && (
        <Dialog open onOpenChange={open => { if (!open) setAsking(null); }}>
          <DialogContent>
            <form className="flex min-w-0 flex-col gap-3" onSubmit={event => { event.preventDefault(); if (asking === 'delete' || name.trim() !== '') void confirm(); }}>
              <DialogHeader>
                <DialogTitle>{asking === 'new' ? words.save : asking === 'rename' ? words.rename : words.remove}</DialogTitle>
                <DialogDescription>{asking === 'delete' ? words.removeText(view?.name ?? '') : words.nameText}</DialogDescription>
              </DialogHeader>
              {asking !== 'delete' && <Input autoFocus value={name} maxLength={64} aria-label={words.name} onChange={event => setName(event.target.value)} />}
              <DialogFooter>
                <Button type="button" variant="secondary" onClick={() => setAsking(null)}>{S.board.cancel}</Button>
                <Button type="submit" data-view-confirm="" disabled={asking !== 'delete' && name.trim() === ''}>{S.flow.confirmMove}</Button>
              </DialogFooter>
            </form>
          </DialogContent>
        </Dialog>
      )}
    </>
  );
}
