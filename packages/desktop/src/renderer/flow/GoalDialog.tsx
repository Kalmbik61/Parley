/** Новая цель и правка, а также удаление: перед ним названо число задач, которые останутся на доске (8.2в). */
import { useState } from 'react';
import { S } from '../../shared/strings.js';
import { Button } from '../ui/button.js';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../ui/dialog.js';
import type { GoalView } from './Goals.js';

export interface GoalDraft { name: string; result: string; dueDate: string }

const field = 'w-full rounded-xl border border-input bg-background px-3 py-1.5 text-sm';

/** `save` возвращает `false`, когда записать не вышло: набранное остаётся, причину показывает вызывающий. */
export function GoalDialog({ goal, today, onSave, onClose }: {
  /** Правка; без неё — новая цель. */
  goal?: GoalView | undefined;
  today: string;
  onSave(draft: GoalDraft): Promise<boolean>;
  onClose(): void;
}): JSX.Element {
  const G = S.flow.goals;
  const [draft, setDraft] = useState<GoalDraft>({ name: goal?.name ?? '', result: goal?.result ?? '', dueDate: goal?.dueDate ?? '' });
  const [wrong, setWrong] = useState(false);
  const [busy, setBusy] = useState(false);
  const patch = (next: Partial<GoalDraft>): void => setDraft(current => ({ ...current, ...next }));
  const submit = async (): Promise<void> => {
    if (busy) return;
    const clean = { name: draft.name.trim(), result: draft.result.trim(), dueDate: draft.dueDate };
    // Прошлый срок у правки не меняем насильно: его ставили раньше.
    if (clean.name === '' || clean.result === '' || clean.dueDate === '' || (clean.dueDate <= today && clean.dueDate !== goal?.dueDate)) { setWrong(true); return; }
    setBusy(true);
    try {
      if (await onSave(clean)) onClose();
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{goal === undefined ? G.new : G.editTitle}</DialogTitle>
          <DialogDescription>{G.intro}</DialogDescription>
        </DialogHeader>
        <form className="flex flex-col gap-2 text-sm" noValidate onSubmit={event => { event.preventDefault(); void submit(); }}>
          <label className="flex flex-col gap-1">{G.name}<input className={field} autoFocus value={draft.name} onChange={event => patch({ name: event.target.value })} /></label>
          <label className="flex flex-col gap-1">{G.how}<textarea className={`${field} min-h-[70px] [field-sizing:content]`} value={draft.result} placeholder={G.howHint} onChange={event => patch({ result: event.target.value })} /></label>
          <label className="flex flex-col gap-1">{G.byWhen}<input type="date" className={field} value={draft.dueDate} onChange={event => patch({ dueDate: event.target.value })} /></label>
          {wrong && <p role="alert" className="m-0 text-destructive">{G.needs}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>{S.board.cancel}</Button>
            <Button type="submit" disabled={busy}>{goal === undefined ? G.create : G.save}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function DeleteGoalDialog({ goal, onDelete, onClose }: { goal: GoalView; onDelete(): Promise<boolean>; onClose(): void }): JSX.Element {
  const G = S.flow.goals;
  const [busy, setBusy] = useState(false);
  return (
    <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{G.removeTitle(goal.name)}</DialogTitle>
          <DialogDescription>{G.removeHint(goal.tasks.length)}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>{S.board.cancel}</Button>
          <Button type="button" variant="destructive" disabled={busy} onClick={() => {
            setBusy(true);
            void onDelete().then(done => { if (done) onClose(); }).finally(() => setBusy(false));
          }}>{G.remove}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
