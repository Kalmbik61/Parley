/** Новый цикл (8.3г): название, цель периода и даты. Длина произвольна; конец не раньше начала. */
import { useState } from 'react';
import { daysBetween } from '@parley/core/task-metrics';
import { S } from '../../shared/strings.js';
import { Button } from '../ui/button.js';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../ui/dialog.js';

export interface CycleDraft { name: string; purpose: string; startDate: string; endDate: string }

/** Длиннее года хост цикл не принимает. */
export const cycleDraftValid = (draft: CycleDraft): boolean =>
  draft.name.trim() !== '' && draft.startDate !== '' && draft.endDate >= draft.startDate && daysBetween(draft.startDate, draft.endDate) < 366;

const field = 'w-full rounded-xl border border-input bg-background px-3 py-1.5 text-sm';

/** Поля цикла: те же в окне завершения, где новый цикл создаётся на месте. */
export function CycleFields({ draft, onChange }: { draft: CycleDraft; onChange(patch: Partial<CycleDraft>): void }): JSX.Element {
  const C = S.flow.cycles;
  return (
    <div className="flex min-w-0 flex-col gap-2 text-sm">
      <label className="flex flex-col gap-1">{S.flow.goals.name}<input className={field} value={draft.name} onChange={event => onChange({ name: event.target.value })} /></label>
      <label className="flex flex-col gap-1">{C.purpose}<input className={field} value={draft.purpose} onChange={event => onChange({ purpose: event.target.value })} /></label>
      <div className="flex flex-wrap gap-2">
        <label className="flex min-w-0 flex-1 flex-col gap-1">{C.startDate}<input type="date" className={field} value={draft.startDate} onChange={event => onChange({ startDate: event.target.value })} /></label>
        <label className="flex min-w-0 flex-1 flex-col gap-1">{C.endDate}<input type="date" className={field} value={draft.endDate} min={draft.startDate} onChange={event => onChange({ endDate: event.target.value })} /></label>
      </div>
    </div>
  );
}

export function CycleDialog({ today, onSave, onClose }: { today: string; onSave(draft: CycleDraft): Promise<boolean>; onClose(): void }): JSX.Element {
  const C = S.flow.cycles;
  const [draft, setDraft] = useState<CycleDraft>({ name: '', purpose: '', startDate: today, endDate: '' });
  const [wrong, setWrong] = useState(false);
  const [busy, setBusy] = useState(false);
  const submit = async (): Promise<void> => {
    if (busy) return;
    if (!cycleDraftValid(draft)) { setWrong(true); return; }
    setBusy(true);
    try {
      if (await onSave({ ...draft, name: draft.name.trim(), purpose: draft.purpose.trim() })) onClose();
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
      <DialogContent>
        <DialogHeader><DialogTitle>{C.new}</DialogTitle><DialogDescription>{C.intro}</DialogDescription></DialogHeader>
        <form className="flex flex-col gap-2 text-sm" noValidate onSubmit={event => { event.preventDefault(); void submit(); }}>
          <CycleFields draft={draft} onChange={patch => setDraft(current => ({ ...current, ...patch }))} />
          {wrong && <p role="alert" className="m-0 text-destructive">{C.needs}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>{S.board.cancel}</Button>
            <Button type="submit" disabled={busy}>{C.create}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
