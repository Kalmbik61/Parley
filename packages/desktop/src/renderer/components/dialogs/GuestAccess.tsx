/**
 * What is left of an earlier guest session: its history, and «Finish» that saves the result. Access by a link to an
 * ordinary session replaced invitations (plan 2026-12-22, stage 6).
 */
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { GitBranch, Lock, Users } from 'lucide-react';
import type { GuestOwnerResults, SessionRef } from '@parley/protocol';
import { decodeIpcError } from '../../../shared/ipc-error.js';
import { S } from '../../../shared/strings.js';
import { useHostStore } from '../../store/host.js';
import { Button } from '../../ui/button.js';
import { Dialog, DialogClose, DialogContent, DialogFooter, DialogTitle } from '../../ui/dialog.js';

type Status = GuestOwnerResults['guest.sessions.status'];

/** Owner controls of an earlier guest session, above its conversation. */
export function GuestAccessBar({ sessionRef, ownerStatus, onStatusChange }: {
  sessionRef: SessionRef; ownerStatus?: Status | null; onStatusChange?(status: Status): void;
}): JSX.Element {
  const text = S.guestAccess;
  const warningId = useId();
  const connections = useHostStore(state => state.connections);
  const ref = useMemo(() => sessionRef, [sessionRef.projectPath, sessionRef.workId, sessionRef.sessionId]);
  const [localStatus, setStatus] = useState<Status | null>(null);
  const controlled = ownerStatus !== undefined;
  const status = controlled ? ownerStatus : localStatus;
  const report = useRef(onStatusChange);
  report.current = onStatusChange;
  // Errors may carry what a guest wrote or an address: only a fixed text is shown.
  const [error, setError] = useState<{ text: string; read: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  /** An answer to an older read must not replace a newer state. */
  const epoch = useRef(0);
  const finishing = useRef(false);

  useEffect(() => {
    setStatus(null);
    setError(null);
    if (controlled) return () => { ++epoch.current; };
    const read = async (): Promise<void> => {
      if (finishing.current) return;
      const current = ++epoch.current;
      try {
        const next = await window.parley.guest.status({ ref });
        if (current !== epoch.current) return;
        setStatus(next); setError(null); report.current?.(next);
      } catch { if (current === epoch.current) setError({ text: S.guestAccess.statusFailed, read: true }); }
    };
    const refresh = (): void => void read();
    refresh();
    const timer = window.setInterval(refresh, 5000);
    window.addEventListener('focus', refresh);
    return () => { ++epoch.current; window.clearInterval(timer); window.removeEventListener('focus', refresh); };
  }, [ref, connections, controlled]);

  const finish = async (): Promise<void> => {
    if (finishing.current) return;
    finishing.current = true;
    setBusy(true); setError(null);
    const current = ++epoch.current;
    try {
      const next = await window.parley.guest.finish({ ref });
      if (current === epoch.current) { setStatus(next); report.current?.(next); }
    } catch (failure) {
      if (current === epoch.current) setError({ text: decodeIpcError(failure).code === 'conflict' ? S.guestAccess.conflict : S.guestAccess.failed, read: false });
    } finally { finishing.current = false; setBusy(false); }
  };

  const completed = status?.state === 'closed';
  const saved = status?.result.state === 'published' || status?.result.state === 'empty' || status?.result.state === 'in-place';
  const canFinish = status !== null && (!completed || !saved || status.result.cleanup === 'pending');
  return <section aria-label={text.title} className="flex min-w-0 shrink-0 flex-col gap-1.5 border-b border-border px-2 py-1.5 text-xs">
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      <p role="status" className="flex min-w-0 flex-1 items-center gap-1.5 font-medium">
        <Lock className="size-3.5 shrink-0" aria-hidden="true" />
        <span className="min-w-0 break-words">{error?.read === true ? text.statusUnknown : completed ? text.completed : text.replaced}</span>
      </p>
      {canFinish ? <Button size="xs" aria-describedby={warningId} disabled={busy || status.result.state === 'capturing' || error?.read === true} onClick={() => void finish()}>
        <GitBranch className="size-3.5" aria-hidden="true" />{text.finish}
      </Button> : null}
    </div>
    {canFinish ? <p id={warningId} className="text-muted-foreground">{text.finishWarning}</p> : null}
    {status ? [status.result, status.previousResult].map((result, index) => result && result.state !== 'none' ? <p key={index} role="status" className="flex flex-wrap items-center gap-1.5">
      <GitBranch className="size-3.5 shrink-0" aria-hidden="true" />{index === 1 ? `${text.previousResult}: ` : ''}{text.results[result.state]}{result.branch ? <code className="break-all">{result.branch}</code> : null}
    </p> : null) : null}
    {status?.result.error ? <p role="alert">{text.failed}</p> : null}
    {status?.result.cleanup === 'pending' ? <p role="status">{text.cleanupPending}</p> : null}
    {error === null ? null : <p role="alert">{error.text}</p>}
  </section>;
}

export function GuestAccessDialog({ sessionRef, onOpenChange, onCloseAutoFocus }: { sessionRef: SessionRef; onOpenChange(open: boolean): void; onCloseAutoFocus?(event: Event): void }): JSX.Element {
  return <Dialog open onOpenChange={onOpenChange}><DialogContent aria-describedby={undefined} onCloseAutoFocus={onCloseAutoFocus} className="max-h-[85vh] overflow-y-auto sm:max-w-lg">
    <DialogTitle className="flex items-center gap-2 pr-6"><Users className="size-5 shrink-0" aria-hidden="true" />{S.guestAccess.title}</DialogTitle>
    <GuestAccessBar sessionRef={sessionRef} />
    <DialogFooter><DialogClose asChild><Button variant="outline">{S.common.close}</Button></DialogClose></DialogFooter>
  </DialogContent></Dialog>;
}
