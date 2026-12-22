/**
 * «Share»: access to an ordinary session by a link (plan 2026-12-22, stage 4). Without a link — how long it lives, how
 * many people may join and what they can do; with one — its address, term, people and the ways to end it. The address
 * holds the link secret: it lives only in this dialog's state and never reaches a log, an error or the window storage.
 */
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Check, ChevronDown, Copy, Link, Settings, Share2 } from 'lucide-react';
import { LINK_BROWSER_POLICY, refKey, type LinkOwnerParams, type SessionLinkStatus, type SessionRef } from '@parley/protocol';
import { guestWebOriginSchema } from '@parley/protocol/remote';
import { decodeIpcError } from '../../../shared/ipc-error.js';
import { S } from '../../../shared/strings.js';
import { useFeed, useFeedSubscription } from '../../chat/use-feed.js';
import { closeShare, useShareable, useShareStore } from '../../store/share.js';
import { useUiStore } from '../../store/ui.js';
import { useWorksStore } from '../../store/works.js';
import { Button } from '../../ui/button.js';
import { Checkbox } from '../../ui/checkbox.js';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogTitle } from '../../ui/dialog.js';
import { Input } from '../../ui/input.js';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../../ui/select.js';
import { guestPagesOf, useRemoteAccess, type GuestPages, type RemoteBlock } from './share-access.js';

type OnStatus = Extract<SessionLinkStatus, { state: 'on' }>;
type Rights = OnStatus['rights'];
type NewLink = Omit<LinkOwnerParams<'link.create'>, 'ref'>;
type Term = 'hour' | 'day' | 'week' | 'never';
/** How the agent of the session treats risky actions: that decides what the warning says. */
type Autonomy = 'asks' | 'auto' | 'never-asks' | 'unknown';

const READ_MS = 3000;
/** `LINK_NO_EXPIRY` of the core link store, which the renderer does not load. */
const NO_EXPIRY = Number.MAX_SAFE_INTEGER;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const TERM_MS: Record<Exclude<Term, 'never'>, number> = { hour: HOUR, day: 24 * HOUR, week: 7 * 24 * HOUR };
const TERMS: readonly Term[] = ['hour', 'day', 'week', 'never'];
const PEOPLE = Array.from({ length: 16 }, (_, at) => String(at + 1));
const expiresIn = (term: Term): number => (term === 'never' ? NO_EXPIRY : Date.now() + TERM_MS[term]);

function timeLeft(ms: number): string {
  if (ms <= HOUR) return S.share.minutes(Math.max(1, Math.ceil(ms / MINUTE)));
  return ms <= 48 * HOUR ? S.share.hours(Math.ceil(ms / HOUR)) : S.share.days(Math.ceil(ms / (24 * HOUR)));
}

/** The error may carry the link address: only its reason is read. */
function failureText(error: unknown): string {
  const reason = decodeIpcError(error).data?.['reason'];
  return reason === 'unsupported_version' ? S.share.relayUnsupported
    : reason === 'unavailable' ? S.share.remoteUnavailable
    : reason === 'link_limit' ? S.share.linkLimit
    : reason === 'session-unavailable' ? S.share.sessionUnavailable
    : reason === 'closed' ? S.share.ended
    : S.share.failed;
}

function useAutonomy(ref: SessionRef): Autonomy {
  useFeedSubscription(ref, true);
  const mode = useFeed(ref)?.mode ?? null;
  const kimi = useWorksStore(state => state.entries.find(entry => entry.projectPath === ref.projectPath && entry.map.work.id === ref.workId)
    ?.map.sessions.find(session => session.id === ref.sessionId)?.kimiPermissionMode);
  // Codex names its mode «approval policy · sandbox».
  if (mode === 'bypassPermissions' || mode?.startsWith('never') === true || kimi === 'yolo' || kimi === 'auto') return 'never-asks';
  if (mode === 'auto') return 'auto';
  // Before the first turn the feed names no mode: promise no questions then.
  return mode === null && kimi !== 'manual' ? 'unknown' : 'asks';
}

function Choice({ label, value, options, disabled, onChange, placeholder, hideLabel = false }: {
  label: string; value: string; options: ReadonlyArray<readonly [string, string]>; disabled: boolean;
  onChange(value: string): void; placeholder?: string; hideLabel?: boolean;
}): JSX.Element {
  const id = useId();
  return <div className="flex min-w-0 flex-col gap-1">
    {hideLabel ? null : <label htmlFor={id} className="text-sm">{label}</label>}
    <Select value={value} onValueChange={onChange} disabled={disabled}>
      <SelectTrigger id={id} {...(hideLabel ? { 'aria-label': label } : {})}><SelectValue placeholder={placeholder} /></SelectTrigger>
      <SelectContent>{options.map(([key, text]) => <SelectItem key={key} value={key}>{text}</SelectItem>)}</SelectContent>
    </Select>
  </div>;
}

const rightsOptions = (): ReadonlyArray<readonly [Rights, string]> => [['write', S.share.write], ['view', S.share.view]];
const termOptions = (): ReadonlyArray<readonly [Term, string]> => TERMS.map(term => [term, S.share.durations[term]]);

function Warning({ autonomy }: { autonomy: Autonomy }): JSX.Element {
  return <div role="note" className="flex flex-col gap-1 rounded-lg bg-destructive/10 px-3 py-2 text-xs text-destructive">
    <p>{S.share.warning}</p>
    <p>{{ 'never-asks': S.share.noPrompts, auto: S.share.autoMode, asks: S.share.prompts, unknown: S.share.unknownMode }[autonomy]}</p>
  </div>;
}

/** The shared browser of the session; only people who write get it. */
function BrowserChoice({ checked, writes, disabled, onChange }: {
  checked: boolean; writes: boolean; disabled: boolean; onChange(value: boolean): void;
}): JSX.Element {
  const id = useId();
  return <>
    <label className="flex items-center gap-2 text-sm"><Checkbox checked={checked} disabled={disabled} aria-describedby={id} onCheckedChange={value => onChange(value === true)} />{S.share.browser}</label>
    <p id={id} className="text-xs text-muted-foreground">{writes ? S.share.browserHelp : S.share.browserNeedsWrite}</p>
  </>;
}

function RemoteNotice({ text, settings, onClose }: { text: string | null; settings: boolean; onClose(): void }): JSX.Element | null {
  if (text === null) return null;
  return <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs">
    <p role="status" className="min-w-0 flex-1 break-words">{text}</p>
    {settings ? <Button type="button" size="xs" variant="outline" onClick={() => { onClose(); useUiStore.getState().openSettingsDialog('remote'); }}>
      <Settings className="size-3.5" aria-hidden="true" />{S.share.remoteSettings}
    </Button> : null}
  </div>;
}

const blockText = (block: RemoteBlock): string | null => block === null ? null
  : block === 'checking' ? S.share.remoteChecking
  : block === 'disabled' ? S.share.remoteDisabled
  : block === 'host-unsupported' ? S.share.remoteHostUnsupported
  : S.share.remoteUnavailable;

/** The guest page addresses the Relay names; `null` — still asking. */
function useGuestPages(relayAddress: string | null | undefined): GuestPages | null {
  const [known, setKnown] = useState<{ address: string | null; pages: GuestPages }>();
  useEffect(() => {
    if (relayAddress === undefined) return;
    let stale = false;
    const done = (pages: GuestPages | null): void => {
      if (!stale) setKnown({ address: relayAddress, pages: pages ?? { mode: 'unknown', origins: [] } });
    };
    void (async () => {
      try { done(guestPagesOf(await window.parley.relaySetup.call('info', { verify: true }), relayAddress)); } catch { done(null); }
    })();
    return () => { stale = true; };
  }, [relayAddress]);
  return known !== undefined && known.address === relayAddress ? known.pages : null;
}

function LinkForm({ replace, initial, autonomy, busy, error, onSubmit, onCancel, onClose }: {
  replace: boolean; initial: OnStatus | null; autonomy: Autonomy; busy: boolean; error: string | null;
  onSubmit(link: NewLink): void; onCancel(): void; onClose(): void;
}): JSX.Element {
  const id = useId();
  const { block, relayAddress } = useRemoteAccess();
  const pages = useGuestPages(relayAddress);
  const [term, setTerm] = useState<Term>('day');
  const [people, setPeople] = useState(String(initial?.maxPeople ?? 1));
  const [rights, setRights] = useState<Rights>(initial?.rights ?? 'write');
  const [showHistory, setShowHistory] = useState(initial?.showHistory ?? false);
  const [browser, setBrowser] = useState(false);
  const [typed, setTyped] = useState<{ address: typeof relayAddress; origin: string } | null>(null);
  const [invalid, setInvalid] = useState(false);
  // An address typed for one Relay says nothing about another.
  const origin = typed !== null && typed.address === relayAddress ? typed.origin : pages?.origins[0] ?? '';
  const off = pages?.mode === 'off';
  const blocked = busy || block !== null || pages === null || off;
  const submit = (): void => {
    const webOrigin = origin.trim().replace(/\/+$/, '');
    if (!guestWebOriginSchema.safeParse(webOrigin).success) { setInvalid(true); return; }
    setInvalid(false);
    onSubmit({ rights, maxPeople: Number(people), expiresAt: expiresIn(term), showHistory, webOrigin,
      ...(browser && rights === 'write' ? { browser: LINK_BROWSER_POLICY } : {}) });
  };
  return <form className="flex min-w-0 flex-col gap-3" onSubmit={event => { event.preventDefault(); if (!blocked) submit(); }}>
    {replace ? <p role="note" className="text-sm">{S.share.replaceWarning}</p> : null}
    <RemoteNotice text={blockText(block) ?? (off ? S.share.guestsOff : null)} settings={block !== 'checking'} onClose={onClose} />
    <Choice label={S.share.duration} value={term} options={termOptions()} disabled={busy} onChange={value => setTerm(value as Term)} />
    <Choice label={S.share.people} value={people} options={PEOPLE.map(count => [count, count])} disabled={busy} onChange={setPeople} />
    <Choice label={S.share.rights} value={rights} options={rightsOptions()} disabled={busy} onChange={value => setRights(value as Rights)} />
    {rights === 'write' ? <Warning autonomy={autonomy} /> : null}
    {/* Asked in sight only when the Relay does not name the page itself: without it there is no link. */}
    {pages !== null && !off && pages.origins.length === 0 ? <label className="text-sm" htmlFor={`${id}-address`}>{S.share.address}
      <Input id={`${id}-address`} type="url" value={origin} disabled={busy} placeholder="https://guest.example.com"
        onChange={event => setTyped({ address: relayAddress, origin: event.target.value })} />
    </label> : null}
    <details className="group min-w-0">
      <summary className="flex w-fit cursor-pointer list-none items-center gap-1 text-sm text-muted-foreground hover:text-foreground [&::-webkit-details-marker]:hidden"><ChevronDown className="size-3.5 transition-transform group-open:rotate-180" aria-hidden="true" />{S.share.advanced}</summary>
      <div className="flex min-w-0 flex-col gap-2 pt-2">
        <label className="flex items-center gap-2 text-sm"><Checkbox checked={showHistory} disabled={busy} onCheckedChange={value => setShowHistory(value === true)} />{S.share.history}</label>
        <p className="text-xs text-muted-foreground">{S.share.historyHelp}</p>
        <BrowserChoice checked={browser && rights === 'write'} writes={rights === 'write'} disabled={busy || rights !== 'write'} onChange={setBrowser} />
        {pages !== null && pages.origins.length > 1 ? <Choice label={S.share.addressChoice} value={origin} options={pages.origins.map(value => [value, value])} disabled={busy}
          onChange={value => setTyped({ address: relayAddress, origin: value })} /> : null}
      </div>
    </details>
    {invalid || error !== null ? <p role="alert" className="text-sm text-destructive">{invalid ? S.share.invalidAddress : error}</p> : null}
    <DialogFooter>
      <Button type="button" variant="ghost" onClick={replace ? onCancel : onClose}>{S.common.cancel}</Button>
      <Button type="submit" disabled={blocked}><Link className="size-4" aria-hidden="true" />{replace ? S.share.replace : S.share.create}</Button>
    </DialogFooter>
  </form>;
}

function Confirm({ text, action, busy, onCancel, onConfirm }: { text: string; action: string; busy: boolean; onCancel(): void; onConfirm(): void }): JSX.Element {
  return <div role="alertdialog" aria-label={text} className="flex min-w-0 flex-col gap-2 rounded-lg bg-destructive/10 px-3 py-2">
    <p className="break-words text-sm">{text}</p>
    <div className="flex flex-wrap justify-end gap-2">
      <Button type="button" size="xs" variant="ghost" autoFocus onClick={onCancel}>{S.common.cancel}</Button>
      <Button type="button" size="xs" variant="destructive" disabled={busy} onClick={onConfirm}>{action}</Button>
    </div>
  </div>;
}

function LinkView({ status, autonomy, busy, error, sessionRef, act, onReplace, onClose }: {
  status: OnStatus; autonomy: Autonomy; busy: boolean; error: ReactNode; sessionRef: SessionRef;
  act(call: () => Promise<SessionLinkStatus>): Promise<boolean>; onReplace(): void; onClose(): void;
}): JSX.Element {
  const id = useId();
  const ref = sessionRef;
  const { block } = useRemoteAccess();
  const [copied, setCopied] = useState<string | null>(null);
  const [copyFailed, setCopyFailed] = useState(false);
  /** `'close'` or the id of the person about to be removed. */
  const [confirm, setConfirm] = useState<string | null>(null);
  const copy = (url: string): void => {
    navigator.clipboard.writeText(url).then(() => { setCopied(url); setCopyFailed(false); }, () => setCopyFailed(true));
  };
  const writes = status.rights === 'write' || status.people.some(person => !person.removed && person.rights === 'write');
  return <div className="flex min-w-0 flex-col gap-3">
    {status.url === null ? <>
      <p role="status" className="text-sm">{S.share.noAddress}</p>
      <RemoteNotice text={block === 'checking' ? null : blockText(block)} settings onClose={onClose} />
    </> : <div className="flex min-w-0 flex-col gap-1">
      <label htmlFor={`${id}-url`} className="text-sm">{S.share.link}</label>
      <div className="flex min-w-0 items-center gap-2">
        <Input id={`${id}-url`} className="min-w-0 flex-1" readOnly value={status.url} onFocus={event => event.target.select()} />
        <Button type="button" size="sm" className="shrink-0" onClick={() => copy(status.url!)}>
          {copied === status.url ? <Check className="size-3.5" aria-hidden="true" /> : <Copy className="size-3.5" aria-hidden="true" />}
          {copied === status.url ? S.share.copied : S.share.copy}
        </Button>
      </div>
    </div>}
    <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 text-sm">
      <p>{status.expiresAt === NO_EXPIRY ? S.share.never : S.share.left(timeLeft(status.expiresAt - Date.now()))}</p>
      <Choice hideLabel label={S.share.fromNow} placeholder={S.share.changeDuration} value="" options={termOptions()} disabled={busy}
        onChange={value => void act(() => window.parley.link.update({ ref, expiresAt: expiresIn(value as Term) }))} />
      <p>{S.share.joined(status.people.length, status.maxPeople)}</p>
      <Choice hideLabel label={S.share.people} value={String(status.maxPeople)} options={PEOPLE.map(count => [count, count])} disabled={busy}
        onChange={value => void act(() => window.parley.link.update({ ref, maxPeople: Number(value) }))} />
      {status.people.some(person => person.removed) ? <p role="note" className="col-span-2 text-xs text-muted-foreground">{S.share.removedPlace}</p> : null}
      <p>{S.share.newRights}</p>
      <Choice hideLabel label={S.share.newRights} value={status.rights} options={rightsOptions()} disabled={busy}
        onChange={value => void act(() => window.parley.link.update({ ref, rights: value as Rights }))} />
      <div className="col-span-2 flex min-w-0 flex-col gap-1">
        {/* A browser that is already on can be switched off even when nobody writes any more. */}
        {/* Not disabled by `busy`: that would drop the keyboard focus, and `act` ignores a second press. */}
        <BrowserChoice checked={status.browser} writes={writes} disabled={!writes && !status.browser}
          onChange={value => void act(() => window.parley.link.update({ ref, browser: value ? LINK_BROWSER_POLICY : null }))} />
      </div>
    </div>
    {writes ? <Warning autonomy={autonomy} /> : null}
    {status.people.length === 0 ? <p className="text-sm text-muted-foreground">{S.share.nobody}</p> : <ul aria-label={S.share.list} className="flex min-w-0 flex-col gap-2">
      {status.people.map(person => <li key={person.personId} className="flex min-w-0 flex-col gap-1">
        <div className="flex min-w-0 flex-wrap items-center gap-2 text-sm">
          <span className="min-w-0 flex-1 break-words">
            <span className={person.removed ? 'text-muted-foreground line-through' : 'font-medium'}>{person.name}</span>
            <span className="text-muted-foreground"> · {person.removed ? S.share.removed : person.connected ? S.share.online : S.share.offline}</span>
          </span>
          {person.removed ? null : <>
            <Choice hideLabel label={S.share.rightsOf(person.name)} value={person.rights} options={rightsOptions()} disabled={busy}
              onChange={value => void act(() => window.parley.link.personRights({ ref, personId: person.personId, rights: value as Rights }))} />
            <Button type="button" size="xs" variant="outline" aria-label={S.share.removeOf(person.name)} disabled={busy} onClick={() => setConfirm(person.personId)}>{S.share.remove}</Button>
          </>}
        </div>
        {confirm === person.personId && !person.removed ? <Confirm text={S.share.removeConfirm(person.name)} action={S.share.remove} busy={busy} onCancel={() => setConfirm(null)}
          onConfirm={() => void act(() => window.parley.link.personRemove({ ref, personId: person.personId })).then(() => setConfirm(null))} /> : null}
      </li>)}
    </ul>}
    {copyFailed ? <p role="alert" className="text-sm text-destructive">{S.share.failed}</p> : null}
    {error}
    {confirm === 'close' ? <Confirm text={S.share.closeConfirm} action={S.share.close} busy={busy} onCancel={() => setConfirm(null)}
      onConfirm={() => void act(() => window.parley.link.close({ ref })).then(() => setConfirm(null))} /> : null}
    <DialogFooter>
      <Button type="button" variant="outline" disabled={busy} onClick={onReplace}>{S.share.replace}</Button>
      <Button type="button" variant="destructive" disabled={busy} onClick={() => setConfirm('close')}>{S.share.close}</Button>
      <DialogClose asChild><Button type="button" variant="ghost">{S.common.close}</Button></DialogClose>
    </DialogFooter>
  </div>;
}

export function ShareDialog({ sessionRef, onClose }: { sessionRef: SessionRef; onClose(): void }): JSX.Element {
  const [status, setStatus] = useState<SessionLinkStatus | null>(null);
  const [readFailed, setReadFailed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [replacing, setReplacing] = useState(false);
  const autonomy = useAutonomy(sessionRef);
  /** An answer to an older read must not replace a newer state. */
  const epoch = useRef(0);
  const working = useRef(false);
  const key = refKey(sessionRef);
  const read = useCallback(async (): Promise<void> => {
    if (working.current) return;
    const at = ++epoch.current;
    try {
      const next = await window.parley.link.status({ ref: sessionRef });
      if (at === epoch.current) { setStatus(next); setReadFailed(false); }
    } catch { if (at === epoch.current) setReadFailed(true); }
    // `sessionRef` by value: its key.
  }, [key]);
  useEffect(() => {
    void read();
    const timer = window.setInterval(() => void read(), READ_MS);
    return () => { ++epoch.current; window.clearInterval(timer); };
  }, [read]);
  const act = async (call: () => Promise<SessionLinkStatus>): Promise<boolean> => {
    if (working.current) return false;
    working.current = true;
    const at = ++epoch.current;
    setBusy(true); setError(null);
    try {
      const next = await call();
      if (at === epoch.current) { setStatus(next); setReadFailed(false); }
      return true;
    } catch (failure) {
      setError(failureText(failure));
      return false;
    } finally { working.current = false; setBusy(false); }
  };
  const replace = replacing && status?.state === 'on';
  return <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
    <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-lg">
      <DialogTitle className="flex items-center gap-2 pr-6"><Share2 className="size-5 shrink-0" aria-hidden="true" />{S.share.title}</DialogTitle>
      <DialogDescription className="shrink-0">{S.share.intro}</DialogDescription>
      {readFailed ? <p role="alert" className="shrink-0 text-sm text-destructive">{S.share.statusFailed}</p> : null}
      {status === null ? readFailed ? null : <p role="status" className="text-sm text-muted-foreground">{S.share.loading}</p>
        : status.state === 'none' || replace ? <LinkForm replace={replace} initial={replace ? status as OnStatus : null} autonomy={autonomy} busy={busy} error={error}
          onSubmit={link => void act(() => window.parley.link.create({ ref: sessionRef, ...link })).then(done => { if (done) setReplacing(false); })}
          onCancel={() => { setReplacing(false); setError(null); }} onClose={onClose} />
        : <LinkView key={status.linkId} status={status} autonomy={autonomy} busy={busy} sessionRef={sessionRef} act={act}
          error={error === null ? null : <p role="alert" className="text-sm text-destructive">{error}</p>}
          onReplace={() => { setError(null); setReplacing(true); }} onClose={onClose} />}
    </DialogContent>
  </Dialog>;
}

export function ShareDialogHost(): JSX.Element | null {
  const ref = useShareStore(state => state.ref);
  const shareable = useShareable(ref);
  // The session was closed or its work archived while the window was open.
  useEffect(() => { if (ref !== null && !shareable) closeShare(); }, [ref, shareable]);
  return ref === null || !shareable ? null : <ShareDialog key={refKey(ref)} sessionRef={ref} onClose={closeShare} />;
}
