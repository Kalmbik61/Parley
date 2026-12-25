/**
 * Настройки Flow проекта (8.4г): порог застоя. Человек задаёт дни, хост хранит часы. Значение читается при открытии, а
 * сохраняется от увиденного: если его сменили в другом окне, ничего не затирается. Точка входа — у того, кто открывает.
 */
import { useCallback, useEffect, useState } from 'react';
import type { ParleyBridge } from '../../shared/bridge.js';
import { decodeIpcError } from '../../shared/ipc-error.js';
import { S } from '../../shared/strings.js';
import { Button } from '../ui/button.js';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../ui/dialog.js';

const DAYS_MAX = 30;

export function FlowSettings({ bridge, projectId, onClose }: { bridge: Pick<ParleyBridge, 'call'>; projectId: string; onClose(): void }): JSX.Element {
  const words = S.flow.settings;
  const [hours, setHours] = useState<number | null>(null);
  const [days, setDays] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const read = useCallback(async (): Promise<void> => {
    const { stallHours } = await bridge.call('tasks.views', { projectId });
    setHours(stallHours);
    // Порог не из окна может быть не кратен суткам: показываем дробь, а без правки не переписываем.
    setDays(String(Number((stallHours / 24).toFixed(2))));
  }, [bridge, projectId]);
  useEffect(() => { void read().catch(() => setError(words.failed)); }, [read, words]);

  const save = async (): Promise<void> => {
    if (busy || hours === null) return;
    if (Number(days) === Number((hours / 24).toFixed(2))) { onClose(); return; }
    const value = Number(days);
    if (!Number.isInteger(value) || value < 1 || value > DAYS_MAX) { setError(words.needs); return; }
    setBusy(true);
    try {
      await bridge.call('tasks.settings', { projectId, commandId: crypto.randomUUID(), stallHours: value * 24, previous: hours });
      onClose();
    } catch (failure) {
      const conflict = decodeIpcError(failure).data?.['code'] === 'task-conflict';
      setError(conflict ? words.changed : words.failed);
      if (conflict) await read().catch(() => {});
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
      <DialogContent>
        <DialogHeader><DialogTitle>{words.title}</DialogTitle><DialogDescription>{words.intro}</DialogDescription></DialogHeader>
        <form className="flex flex-col gap-2 text-sm" noValidate onSubmit={event => { event.preventDefault(); void save(); }}>
          <label className="flex flex-col gap-1">
            {words.stalled}
            <input type="number" min={1} max={DAYS_MAX} step={1} disabled={hours === null} value={days}
              className="w-28 rounded-xl border border-input bg-background px-3 py-1.5 text-sm"
              onChange={event => { setDays(event.target.value); setError(null); }} />
          </label>
          <p className="m-0 text-muted-foreground">{hours === null && error === null ? words.loading : words.stalledHint}</p>
          {error !== null && <p role="alert" className="m-0 text-destructive">{error}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>{S.board.cancel}</Button>
            <Button type="submit" disabled={busy || hours === null}>{words.save}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
