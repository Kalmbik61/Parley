import { useEffect, useId, useRef, useState } from 'react';
import { ChevronDown, Server } from 'lucide-react';
import type { GuestPreviewStatus, SessionRef } from '@parley/protocol';
import { S } from '../../../shared/strings.js';
import { Button } from '../../ui/button.js';
import { Input } from '../../ui/input.js';
import { useWorksStore } from '../../store/works.js';

/** Opening or dismissing this control never launches or stops a server. */
export function GuestPreview({
  sessionRef,
  disabled = false,
  onAddress,
  embedded = false,
}: {
  sessionRef: SessionRef;
  disabled?: boolean;
  onAddress?(url: string): void;
  embedded?: boolean;
}): JSX.Element {
  const text = S.guestAccess.preview;
  const directory = useWorksStore(
    (state) =>
      state.entries
        .find(
          (entry) =>
            entry.projectPath === sessionRef.projectPath && entry.map.work.id === sessionRef.workId,
        )
        ?.map.sessions.find((session) => session.id === sessionRef.sessionId)?.workspace?.path,
  );
  const id = useId();
  const [port, setPort] = useState('5173');
  const [copyDependencies, setCopyDependencies] = useState(false);
  const [status, setStatus] = useState<GuestPreviewStatus>({ state: 'stopped' });
  const [pending, setPending] = useState<'start' | 'stop' | null>(null);
  const epoch = useRef(0);
  const action = useRef(false);
  const available = typeof window.parley.guest?.previewStatus === 'function';
  useEffect(() => {
    let live = true;
    const refresh = async () => {
      if (!available || action.current) return;
      const token = epoch.current;
      try {
        const next = await window.parley.guest.previewStatus({ ref: sessionRef });
        if (live && token === epoch.current) {
          setStatus(next);
          if (next.url) setPort(new URL(next.url).port);
        }
      } catch {
        if (live && token === epoch.current) setStatus({ state: 'failed', reason: 'unavailable' });
      }
    };
    void refresh();
    const timer = window.setInterval(() => {
      void refresh();
    }, 1000);
    return () => {
      live = false;
      ++epoch.current;
      window.clearInterval(timer);
    };
  }, [available, sessionRef.projectPath, sessionRef.workId, sessionRef.sessionId]);
  const act = async (kind: 'start' | 'stop') => {
    const token = ++epoch.current;
    action.current = true;
    setPending(kind);
    setStatus({ state: kind === 'start' ? 'starting' : 'stopping' });
    try {
      const next =
        kind === 'start'
          ? await window.parley.guest.previewStart({
              ref: sessionRef,
              port: Number(port),
              copyDependencies,
            })
          : await window.parley.guest.previewStop({ ref: sessionRef });
      if (token === epoch.current) setStatus(next);
    } catch {
      if (token === epoch.current)
        setStatus({
          state: 'failed',
          reason: kind === 'stop' ? 'cleanup_incomplete' : 'startup_failed',
        });
    } finally {
      if (token === epoch.current) {
        setPending(null);
        action.current = false;
      }
    }
  };
  const validPort = /^\d+$/.test(port) && Number(port) >= 1024 && Number(port) <= 65535;
  return (
    <fieldset className={embedded ? 'space-y-2' : 'space-y-2 rounded border p-3'}>
      <legend className={embedded ? 'sr-only' : 'px-1 text-sm'}>{text.title}</legend>
      <p className="text-xs text-muted-foreground">{text.help}</p>
      <label htmlFor={`${id}-port`}>
        {text.port}
        <Input
          id={`${id}-port`}
          type="number"
          min="1024"
          max="65535"
          value={port}
          disabled={pending !== null || status.state === 'running'}
          onChange={(event) => setPort(event.target.value)}
        />
      </label>
      <label className="flex items-start gap-2 text-sm">
        <input
          type="checkbox"
          checked={copyDependencies}
          disabled={pending !== null || status.state === 'running'}
          onChange={(event) => setCopyDependencies(event.target.checked)}
        />
        {text.copyDependencies}
      </label>
      <p role="status" className="text-sm">
        {text.states[status.state]}
      </p>
      {!available ? (
        <p className="text-xs">{text.reasons.unavailable}</p>
      ) : status.reason ? (
        <p role="alert" className="text-xs">
          {text.reasons[status.reason]}
        </p>
      ) : null}
      {status.detail ? <p className="text-xs">{text.details[status.detail]}</p> : null}
      {directory &&
      ['dependencies_missing', 'dependencies_unsafe'].includes(status.reason ?? '') ? (
        <p className="text-xs">
          {text.manualDependencies}
          <code className="block break-all">{directory}</code>
        </p>
      ) : null}
      {status.url ? (
        <div className="flex min-w-0 items-center gap-2">
          <code className="break-all text-xs">{status.url}</code>
          {onAddress ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => onAddress(status.url!)}
              disabled={disabled}
            >
              {text.useAddress}
            </Button>
          ) : null}
        </div>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={
            !available ||
            disabled ||
            !validPort ||
            pending !== null ||
            !['stopped', 'failed'].includes(status.state)
          }
          onClick={() => {
            void act('start');
          }}
        >
          {text.start}
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={!available || pending === 'stop' || status.state === 'stopped'}
          onClick={() => {
            void act('stop');
          }}
        >
          {text.stop}
        </Button>
      </div>
    </fieldset>
  );
}

/** Optional setup: collapsed controls neither poll nor launch a site. */
export function GuestPreviewDisclosure(props: {
  sessionRef: SessionRef;
  disabled?: boolean;
  onAddress?(url: string): void;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  return (
    <details className="group min-w-0" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="flex w-fit cursor-pointer list-none items-center gap-1 text-sm text-muted-foreground hover:text-foreground [&::-webkit-details-marker]:hidden">
        <ChevronDown
          className="size-3.5 transition-transform group-open:rotate-180"
          aria-hidden="true"
        />
        <Server className="size-3.5" aria-hidden="true" />
        {S.guestAccess.preview.title}
      </summary>
      {open ? (
        <div className="pt-2">
          <GuestPreview {...props} embedded />
        </div>
      ) : null}
    </details>
  );
}
