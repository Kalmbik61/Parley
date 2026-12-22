import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Check, ChevronDown, Copy, GitBranch, Globe, Link, Lock, MessageSquare, RefreshCw, Server, Settings, UserPlus, Users, UserX, X } from 'lucide-react';
import { guestBrowserPolicySchema, guestOwnerMethodSchemas, guestPreviewStatusSchema, type GuestPreviewStatus, type GuestBrowserPolicy, type GuestOwnerResults, type GuestSessionAvailability, type GuestSessionChoice, type SessionRef } from '@parley/protocol';
import type { ParleyBridge } from '../../../shared/bridge.js';
import { decodeIpcError } from '../../../shared/ipc-error.js';
import { S } from '../../../shared/strings.js';
import { GuestPreview } from './GuestPreview.js';
import type { RemoteState } from '../../../shared/remote-types.js';
import type { RelayInfo } from '../../../shared/relay-setup-types.js';
import { openWhenListed } from '../../lib/open-when-listed.js';
import { useHostSupports } from '../../lib/capabilities.js';
import { useHostStore } from '../../store/host.js';
import { useWorksStore } from '../../store/works.js';
import { useUiStore } from '../../store/ui.js';
import { Button } from '../../ui/button.js';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogTitle } from '../../ui/dialog.js';
import { Input } from '../../ui/input.js';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../../ui/select.js';
import { Textarea } from '../../ui/textarea.js';
import { TooltipProvider } from '../../ui/tooltip.js';
import { GuestModeChoice, checkGuestModes, withGuestMode, type GuestMode } from './GuestModeChoice.js';
import { AgentRowsEditor } from './AgentRowsEditor.js';
import { chosenEffort, chosenModel, infoOf, providerIdOf, roleOf, roleSource, useAgentRows, useDialogProviders, useProjectRoles } from './agent-rows.js';

type Status = GuestOwnerResults['guest.sessions.status'];
type InviteStatus = GuestOwnerResults['guest.invite.status'];
/** What a dialog needs to know about the link it replaces; the origin is only known for the newest link. */
type Prior = { guestName: string; webOrigin?: string };

// Guest errors may contain a secret URL. Neither render nor log the raw IPC error.
function failureText(error: unknown): string {
  const { code, data } = decodeIpcError(error);
  if (code === 'conflict') return data?.reason === 'name_taken' ? S.guestAccess.nameTaken : data?.reason === 'guest_limit' ? S.guestAccess.guestLimit
    : data?.reason === 'sender_blocked' ? S.guestAccess.senderBlocked : S.guestAccess.conflict;
  return code === 'bad_request' ? S.guestAccess.invalid : S.guestAccess.failed;
}

function useGuestSession(ref: SessionRef) {
  return useWorksStore(state => state.entries.find(entry => entry.projectPath === ref.projectPath && entry.map.work.id === ref.workId)?.map.sessions.find(session => session.id === ref.sessionId));
}

function useRemoteAccess(): { reason: string | null; relayAddress: string | null | undefined } {
  const [state, setState] = useState<RemoteState | null>();
  useEffect(() => {
    let live = true;
    let epoch = 0;
    const remote = window.parley.remote;
    const refresh = async (): Promise<void> => {
      const current = ++epoch;
      try {
        const next = await remote.call('state', {});
        if (live && current === epoch) setState(next);
      } catch { if (live && current === epoch) setState(null); }
    };
    const off = remote.on(event => {
      if (live && event.event === 'state') { ++epoch; setState(event.data); }
    });
    void refresh();
    window.addEventListener('focus', refresh);
    return () => { live = false; off(); window.removeEventListener('focus', refresh); };
  }, []);
  const text = S.guestAccess;
  const reason = state === undefined ? text.remoteChecking
    : state === null ? text.remoteUnavailable
    : !state.enabled ? text.remoteDisabled
    : state.status?.host === 'incompatible' ? text.remoteHostUnsupported
    : state.process !== 'running' || !state.status?.running || state.status.host !== 'online' || state.status.relay !== 'connected' ? text.remoteUnavailable
    : null;
  return { reason, relayAddress: state === undefined ? undefined : state?.status?.relayUrl ?? null };
}

function RemoteAccessNotice({ reason, onOpenSettings }: { reason: string | null; onOpenSettings?: (() => void) | undefined }): JSX.Element | null {
  if (reason === null) return null;
  return <div className="flex min-w-0 flex-col gap-2">
    <p role="status" className="break-words text-xs">{reason}</p>
    {reason !== S.guestAccess.remoteChecking ? <Button type="button" variant="outline" size="icon-xs" className="self-start" aria-label={S.guestAccess.remoteSettings} title={S.guestAccess.remoteSettings} onClick={() => { onOpenSettings?.(); useUiStore.getState().openSettingsDialog('remote'); }}><Settings className="size-3.5" aria-hidden="true" /></Button> : null}
  </div>;
}

/** The URL lives only in this dialog's state; dismissing also discards late IPC responses. */
function InvitationDialog({ sessionRef, trusted, replace, replaceId, prior, remoteReason, relayAddress, onOpenSettings, onClose, onCloseAutoFocus }: {
  sessionRef: SessionRef; trusted: boolean; replace: boolean; replaceId?: string | undefined; prior: Prior | null; remoteReason: string | null; relayAddress: string | null | undefined; onOpenSettings?: (() => void) | undefined; onClose(): void; onCloseAutoFocus(event: Event): void;
}): JSX.Element {
  const text = S.guestAccess;
  const id = useId();
  const lockedOrigin = replace && prior?.webOrigin !== undefined;
  const [name, setName] = useState(prior?.guestName ?? '');
  const [client, setClient] = useState<{ address: typeof relayAddress; mode: RelayInfo['guestMode']; origin: string; origins: string[] }>({
    address: relayAddress, mode: 'unknown', origin: replace ? prior?.webOrigin ?? '' : '', origins: [],
  });
  const currentClient: typeof client = client.address === relayAddress ? client : { address: relayAddress, origin: '', mode: 'unknown', origins: [] };
  const { origin, mode, origins } = currentClient;
  const originEdited = useRef(false);
  const relayEpoch = useRef(0);
  const [hours, setHours] = useState('1');
  const browserAvailable = useHostSupports('guest.browser.verify');
  const [siteChoice, setSiteMode] = useState<'chat' | 'ready' | 'copy'>();
  // Браузер гостя по умолчанию — браузер этой сессии (G49).
  const siteMode = siteChoice ?? (browserAvailable ? 'ready' : 'chat');
  const browser = siteMode !== 'chat';
  const [preview, setPreview] = useState<GuestPreviewStatus>({ state: 'stopped' });
  const previewEpoch = useRef(0);
  const selectionEpoch = useRef(0);
  const previewAddress = useRef<string>();
  const acceptPreview = useCallback((status: GuestPreviewStatus) => {
    const address = status.state === 'running' ? status.url : undefined;
    if (address !== previewAddress.current) ++previewEpoch.current;
    previewAddress.current = address;
    setPreview(status);
  }, []);
  const [startUrl, setStartUrl] = useState('');
  const [allowedOrigins, setAllowedOrigins] = useState('');
  const [allowPublicSites, setAllowPublicSites] = useState(false);
  const siteUrl = siteMode === 'ready' ? startUrl : siteMode === 'copy' && preview.state === 'running' ? preview.url : undefined;
  const copyReady = siteMode !== 'copy' || (preview.state === 'running' && !!preview.url);
  const [url, setUrl] = useState<string | null>(null);
  const [issuedBrowser, setIssuedBrowser] = useState<GuestBrowserPolicy>();
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const live = useRef(true);
  const submitting = useRef(false);
  const changeSiteMode = (next: 'chat' | 'ready' | 'copy'): void => {
    ++selectionEpoch.current;
    setSiteMode(next);
    acceptPreview({ state: 'stopped' });
    setAllowedOrigins('');
    setAllowPublicSites(false);
    setError(null);
  };
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  useEffect(() => {
    let stale = false;
    ++relayEpoch.current;
    originEdited.current = false;
    setClient(current => current.address === relayAddress ? current : { address: relayAddress, mode: 'unknown', origin: '', origins: [] });
    if (lockedOrigin || url !== null || relayAddress === undefined) return;
    const check = async (): Promise<void> => {
      try {
        const info = await window.parley.relaySetup?.call?.('info', { verify: true });
        if (stale || !live.current || !info || info.address !== relayAddress || relayAddress === null) return;
        const mode = info.guestMode === 'hosted' || info.guestMode === 'external' || info.guestMode === 'off' ? info.guestMode : 'unknown';
        const origins = [...new Set((mode === 'hosted' || mode === 'external') && Array.isArray(info.guestOrigins) ? info.guestOrigins.flatMap(value => {
          try {
            const parsed = new URL(value);
            if (parsed.protocol !== 'https:' || parsed.username || parsed.password || (mode === 'hosted' && parsed.origin !== new URL(`https://${relayAddress}`).origin)) return [];
            return [parsed.origin];
          } catch { return []; }
        }) : [])];
        setClient(current => ({ address: relayAddress, mode, origins, origin: originEdited.current ? current.origin : origins[0] ?? '' }));
      } catch { /* Older main processes may not support info; keep manual entry. */ }
    };
    void check();
    return () => { stale = true; };
  }, [relayAddress, lockedOrigin, url]);
  const changeOrigin = (origin: string): void => { originEdited.current = true; setClient({ address: relayAddress, mode, origins, origin }); };
  const close = (): void => { live.current = false; setUrl(null); onClose(); };
  const submit = async (): Promise<void> => {
    if (submitting.current || !live.current || remoteReason !== null || mode === 'off') return;
    const duration = Number(hours);
    let webOrigin: string;
    try {
      const parsed = new URL(origin);
      if (parsed.protocol !== 'https:' || parsed.origin !== origin || parsed.username || parsed.password) throw new Error();
      webOrigin = parsed.origin;
      if (!name.trim() || name.trim().length > 128 || !Number.isFinite(duration) || duration <= 0 || !Number.isSafeInteger(Date.now() + Math.round(duration * 3600000))) throw new Error();
    } catch { setError(text.invalid); return; }
    let browserChoice: GuestBrowserPolicy | undefined;
    if (browser) {
      try {
        if (!browserAvailable) throw new Error();
        if (!copyReady) throw new Error();
        // Без адреса гость видит уже открытые вкладки панели; с адресом main открывает его вкладкой.
        const startUrl = siteUrl || undefined;
        const origins = siteMode === 'ready' ? allowedOrigins.split('\n').map(value => value.trim()).filter(Boolean) : [];
        const parsed = guestBrowserPolicySchema.safeParse({ ...(startUrl ? { startUrl } : {}), allowedOrigins: [...new Set([...(startUrl ? [new URL(startUrl).origin] : []), ...origins])], allowPublicSites: siteMode === 'ready' && allowPublicSites });
        if (!parsed.success) throw new Error();
        browserChoice = parsed.data;
      } catch { setError(text.browserInvalid); return; }
    }
    submitting.current = true; setBusy(true); setError(null);
    const currentRelay = relayEpoch.current;
    const currentSelection = selectionEpoch.current;
    const currentPreview = previewEpoch.current;
    try {
      if (siteMode === 'copy') {
        let latest: GuestPreviewStatus;
        try { latest = guestPreviewStatusSchema.parse(await window.parley.guest.previewStatus({ ref: sessionRef })); }
        catch {
          if (live.current && currentSelection === selectionEpoch.current) { acceptPreview({ state: 'failed', reason: 'unavailable' }); setError(text.failed); }
          return;
        }
        if (!live.current || currentSelection !== selectionEpoch.current || currentRelay !== relayEpoch.current) return;
        if (currentPreview !== previewEpoch.current) return;
        acceptPreview(latest);
        if (latest.state !== 'running' || !latest.url || latest.url !== siteUrl) { setError(text.copyNotReady); return; }
      }
      const params = { ref: sessionRef, guestName: name.trim(), webOrigin, expiresAt: Date.now() + Math.round(duration * 3600000), ...(browserChoice ? { browser: browserChoice } : {}) };
      const replaceParams = { ...params, ...(replaceId === undefined ? {} : { admissionId: replaceId }) };
      if (!guestOwnerMethodSchemas[replace ? 'guest.invite.replace' : 'guest.invite.create'].safeParse(replace ? replaceParams : params).success) { setError(browser ? text.browserInvalid : text.invalid); return; }
      const issued = await (replace ? window.parley.guest.replace(replaceParams) : window.parley.guest.invite(params));
      if (live.current && currentRelay === relayEpoch.current && currentSelection === selectionEpoch.current) { setIssuedBrowser(browserChoice); setUrl(issued.url); }
    } catch (error) {
      const failure = decodeIpcError(error);
      if (live.current && currentRelay === relayEpoch.current) setError(failure.data?.reason === 'unsupported_version' ? text.relayUnsupported : failure.data?.reason === 'unavailable' ? text.remoteUnavailable : failureText(error));
    }
    finally { submitting.current = false; if (live.current) setBusy(false); }
  };
  const copy = async (): Promise<void> => {
    if (url === null) return;
    try { await navigator.clipboard.writeText(url); if (live.current) setCopied(true); }
    catch { if (live.current) setError(text.failed); }
  };
  return <Dialog open onOpenChange={open => { if (!open) close(); }}>
    <DialogContent onCloseAutoFocus={onCloseAutoFocus} className="max-h-[85vh] overflow-y-auto sm:max-w-lg">
      <DialogTitle className="flex items-center gap-2 pr-6"><Link className="size-5 shrink-0" aria-hidden="true" />{url === null ? replace ? text.replace : text.issue : text.copyTitle}</DialogTitle>
      <DialogDescription className="shrink-0">{url === null ? replace ? text.replaceWarning : text.preparation : text.ephemeral}</DialogDescription>
      {url === null ? <form className="flex min-w-0 flex-col gap-3" onSubmit={event => { event.preventDefault(); if (!busy) void submit(); }}>
        <RemoteAccessNotice reason={remoteReason ?? (lockedOrigin ? null : mode === 'off' ? text.relayGuestsOff : mode === 'unknown' ? text.relayGuestsUnknown : null)} onOpenSettings={() => { close(); onOpenSettings?.(); }} />
        <div className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2">
          <label className="min-w-0 text-sm" htmlFor={`${id}-name`}>{text.name}<Input id={`${id}-name`} value={name} maxLength={128} disabled={busy} onChange={event => setName(event.target.value)} /></label>
          <label className="min-w-0 text-sm" htmlFor={`${id}-expiry`}>{text.expiry}<Input id={`${id}-expiry`} type="number" min="0.01" step="any" value={hours} disabled={busy} onChange={event => setHours(event.target.value)} /></label>
        </div>
        {origins.length > 1 ? <>
          <label htmlFor={`${id}-origin-choice`}>{text.origin}</label>
          <Select value={origins.includes(origin) ? origin : 'manual'} onValueChange={value => changeOrigin(value === 'manual' ? '' : value)} disabled={busy}>
            <SelectTrigger id={`${id}-origin-choice`}><SelectValue /></SelectTrigger>
            <SelectContent>{origins.map(value => <SelectItem key={value} value={value}>{value}</SelectItem>)}<SelectItem value="manual">{text.manualOrigin}</SelectItem></SelectContent>
          </Select>
        </> : null}
        {origins.length <= 1 || !origins.includes(origin) ? <label htmlFor={`${id}-origin`}>{origins.length > 1 ? text.manualOrigin : text.origin}<Input id={`${id}-origin`} type="url" value={origin} disabled={busy} onChange={event => changeOrigin(event.target.value)} placeholder="https://guest.example.test" /></label> : null}
        <p className="text-xs text-muted-foreground">{text.connectionHelp}</p>
        {trusted ? <p role="note" className="text-xs text-destructive">{text.trustedWarning}</p> : null}
        <fieldset className="space-y-2">
          <legend className="text-sm">{text.siteChoice}</legend>
          <div className="grid min-w-0 grid-cols-1 gap-2 sm:grid-cols-3">
            {([
              ['chat', text.chatOnly, MessageSquare],
              ['ready', text.readySite, Globe],
              ...(trusted ? [] : [['copy', text.copySite, Server] as const]),
            ] as const).map(([value, label, Icon]) => <label key={value} className="relative flex min-w-0 cursor-pointer items-center gap-2 rounded-xl border border-border p-2 pr-6 text-sm transition-colors hover:bg-accent focus-within:ring-2 focus-within:ring-primary/50 has-[:checked]:border-primary/50 has-[:checked]:bg-primary/10 has-[:checked]:text-primary has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-50 sm:flex-col sm:justify-start sm:px-2 sm:text-center">
              <input className="absolute inset-0 z-10 m-0 h-full w-full cursor-pointer opacity-0 disabled:cursor-not-allowed" type="radio" name={`${id}-site`} value={value} checked={siteMode === value} disabled={busy || (value !== 'chat' && !browserAvailable)} onChange={() => changeSiteMode(value)} />
              <Icon className="size-4 shrink-0" aria-hidden="true" />
              <span className="min-w-0 break-words whitespace-normal leading-snug">{label}</span>
              {siteMode === value ? <Check className="absolute right-1.5 top-1.5 size-3 text-primary" aria-hidden="true" /> : null}
            </label>)}
          </div>
        </fieldset>
        {!browserAvailable ? <p className="text-xs text-muted-foreground">{text.noBrowser}</p> : null}
        {siteMode === 'ready' ? <>
          <label htmlFor={`${id}-start`}>{text.startUrl}<Input id={`${id}-start`} type="url" value={startUrl} disabled={busy || !browserAvailable} onChange={event => setStartUrl(event.target.value)} placeholder="http://localhost:3000" /></label>
          <p className="text-xs text-muted-foreground">{trusted ? text.readyHelpTrusted : text.readyHelp}</p>
          <details className="group min-w-0">
            <summary className="flex w-fit cursor-pointer items-center gap-1 text-sm text-muted-foreground"><ChevronDown className="size-3.5 group-open:rotate-180" aria-hidden="true" />{text.advanced}</summary>
            <div className="space-y-2 pt-2">
              <label className="flex items-center gap-2"><input type="checkbox" checked={allowPublicSites} disabled={busy || !browserAvailable} onChange={event => setAllowPublicSites(event.target.checked)} />{text.publicSites}</label>
              <p className="text-xs text-muted-foreground">{text.localWarning}</p>
              <label htmlFor={`${id}-origins`}>{text.allowedOrigins}<Textarea id={`${id}-origins`} value={allowedOrigins} disabled={busy || !browserAvailable} onChange={event => setAllowedOrigins(event.target.value)} /></label>
            </div>
          </details>
          <p className="text-xs text-muted-foreground">{allowPublicSites ? text.publicHelp : text.specifiedSites}</p>
        </> : null}
        {siteMode === 'copy' ? <GuestPreview sessionRef={sessionRef} disabled={busy || !browserAvailable} stopDisabled={busy} onStatus={acceptPreview} /> : null}
        {siteMode !== 'copy' || !copyReady ? <p className="break-all text-xs"><span>{text.guestSite}</span> {siteMode === 'chat' ? text.chatOnly : siteUrl || (siteMode === 'ready' ? text.openTabs : text.copyNotReady)}</p> : null}
        {browser ? <p className="text-xs text-muted-foreground">{text.sharedBrowser}</p> : null}
        {error === null ? null : <p role="alert">{error}</p>}
        <DialogFooter><Button variant="outline" type="button" onClick={close}>{S.common.cancel}</Button><Button type="submit" disabled={busy || remoteReason !== null || mode === 'off' || !copyReady || (browser && !browserAvailable)}><Link className="size-4" aria-hidden="true" />{replace ? text.replaceLink : text.issueLink}</Button></DialogFooter>
      </form> : <>
        <div className="space-y-1.5">
          <p className="text-xs text-muted-foreground">{text.connectionHelp}</p>
          <label htmlFor={`${id}-url`} className="text-sm">{text.link}</label>
          <div className="flex min-w-0 items-center gap-2">
            <Input id={`${id}-url`} className="min-w-0" readOnly value={url} onFocus={event => event.target.select()} />
            <Button size="icon-xs" className="shrink-0" onClick={() => void copy()} aria-label={text.copy} title={text.copy}>{copied ? <Check className="size-3.5" aria-hidden="true" /> : <Copy className="size-3.5" aria-hidden="true" />}</Button>
          </div>
        </div>
        {error === null ? null : <p role="alert">{error}</p>}
        {copied ? <p role="status">{text.copied}</p> : null}
        <DialogFooter><Button variant="outline" onClick={close}><X className="size-4" aria-hidden="true" />{text.forget}</Button></DialogFooter>
        {siteMode !== 'copy' || siteUrl !== issuedBrowser?.startUrl ? <p className="break-all text-xs"><span>{text.guestSite}</span> {issuedBrowser ? issuedBrowser.startUrl ?? text.openTabs : text.chatOnly}</p> : null}
        {issuedBrowser?.allowPublicSites ? <p className="text-xs">{text.publicHelp}</p> : null}
        {siteMode === 'copy' ? <GuestPreview sessionRef={sessionRef} onStatus={acceptPreview} /> : null}
      </>}
    </DialogContent>
  </Dialog>;
}

/** Owner controls; G14 inserts this bar without giving the guest a Desktop bridge. */
export function GuestAccessBar({ sessionRef, onOpenSettings, ownerStatus, onStatusChange }: {
  sessionRef: SessionRef; onOpenSettings?: (() => void) | undefined;
  ownerStatus?: Status | null; onStatusChange?(status: Status): void;
}): JSX.Element {
  const text = S.guestAccess;
  const finishWarningId = useId();
  const { reason: remoteReason, relayAddress } = useRemoteAccess();
  const session = useGuestSession(sessionRef);
  const connections = useHostStore(state => state.connections);
  const ref = useMemo(() => sessionRef, [sessionRef.projectPath, sessionRef.workId, sessionRef.sessionId]);
  const [localStatus, setStatus] = useState<Status | null>(null);
  const controlled = ownerStatus !== undefined;
  const status = controlled ? ownerStatus : localStatus;
  const source = useRef({ ownerStatus, onStatusChange });
  source.current = { ownerStatus, onStatusChange };
  const trusted = status?.trusted === true || session?.guestLaunch?.trusted === true;
  const [invitation, setInvitation] = useState<InviteStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [dialog, setDialog] = useState<{ replace: false } | { replace: true; admissionId?: string; prior: Prior | null } | null>(null);
  const canReopen = useHostSupports('guest.sessions.reopen');
  const canRestart = useHostSupports('guest.sessions.restart');
  const canDismiss = useHostSupports('guest.turns.dismiss');
  const [showPreview, setShowPreview] = useState(false);
  const epoch = useRef(0);
  const mutating = useRef(false);
  const invitationButton = useRef<HTMLButtonElement>(null);
  const refreshButton = useRef<HTMLButtonElement>(null);
  const refresh = useCallback(async (force = false, readStatus = true): Promise<void> => {
    if (mutating.current && !force) return;
    const current = ++epoch.current;
    const observed = source.current.ownerStatus;
    try {
      if (!window.parley.guest) throw new Error();
      const [next, invite] = await Promise.all([readStatus ? window.parley.guest.status({ ref }) : null, window.parley.guest.inviteStatus({ ref })]);
      if (current !== epoch.current) return;
      if (next !== null && observed === source.current.ownerStatus) {
        setStatus(next); source.current.onStatusChange?.(next);
      }
      setInvitation(invite); setError(null);
    } catch { if (current === epoch.current && (!readStatus || observed === source.current.ownerStatus)) setError(S.guestAccess.statusFailed); }
  }, [ref]);
  useEffect(() => {
    setStatus(null); setInvitation(null); setError(null); setDialog(null);
    const poll = (): void => { void refresh(false, !controlled); };
    poll();
    const timer = window.setInterval(poll, 5000);
    const focus = poll;
    window.addEventListener('focus', focus);
    return () => { ++epoch.current; window.clearInterval(timer); window.removeEventListener('focus', focus); };
  }, [refresh, connections, controlled]);
  const act = async (action: 'revoke' | 'revokeOne' | 'finish' | 'resume' | 'close' | 'reopen' | 'restart' | 'dismiss', arg?: string): Promise<void> => {
    if (mutating.current) return;
    mutating.current = true;
    setBusy(true); setError(null);
    // Invalidate a status read started before the mutation.
    const current = ++epoch.current;
    try {
      if (action === 'finish') {
        const next = await window.parley.guest.finish({ ref });
        if (current === epoch.current) { setStatus(next); source.current.onStatusChange?.(next); }
      } else if (action === 'resume') {
        await window.parley.guest.resume({ ref });
        if (current !== epoch.current) return;
        setInvitation(null);
        await refresh(true);
      } else if (action === 'close') {
        await window.parley.call('sessions.close', { ref });
      } else if (action === 'reopen' || action === 'restart' || action === 'dismiss') {
        const next = action === 'reopen' ? await window.parley.guest.reopen({ ref })
          : action === 'restart' ? await window.parley.guest.restart({ ref })
          : await window.parley.guest.dismiss({ ref, turnId: arg! });
        if (current !== epoch.current) return;
        setStatus(next); source.current.onStatusChange?.(next);
        await refresh(true, false);
      } else if (action === 'revokeOne') {
        await window.parley.guest.revoke({ ref, admissionId: arg! });
        await refresh(true);
      } else {
        await window.parley.guest.revoke({ ref });
        await refresh(true);
      }
    } catch (error) { if (current === epoch.current) setError(failureText(error)); }
    finally { mutating.current = false; setBusy(false); }
  };
  // Expiry or revoking one link ends only that link; input stays on until the round itself is closed.
  const closed = status?.state === 'closed' || status?.state === 'revoked';
  const shared = status?.state === 'shared';
  const completed = status?.state === 'closed';
  const resultSaved = status?.result.state === 'published' || status?.result.state === 'empty' || status?.result.state === 'in-place';
  const canFinish = status && (!completed || !resultSaved || status.result.cleanup === 'pending');
  const cardOpen = session?.lifecycle !== 'closed';
  const state = error ? text.statusUnknown : completed ? text.completed : closed ? text.closed : shared ? status.presence === 'connected' ? text.connected : status.presence === 'disconnected' ? text.disconnected : text.shared : status?.state === 'issued' ? text.issued : status?.state === 'pending' ? text.pending : status?.state === 'prepared' ? text.prepared : text.unknown;
  const links = status?.guests;
  const roundOpen = status !== null && !closed && status.result.state === 'none';
  // A Host without `guests` knows one link per round: keep the single-link controls for it.
  const canReplace = links === undefined && !shared && (invitation?.state === 'invited' || invitation?.state === 'replacement_required');
  const issueOffered = !closed && (links === undefined ? status?.state === 'prepared' && invitation?.state === 'none' : roundOpen && links.length === 0);
  const offeringLink = !closed && (canReplace || issueOffered);
  // The owner's own delivery may be the uncertain one; a Host without `uncertainTurnId` names only the last guest's.
  const uncertainTurnId = status?.uncertainTurnId ?? (status?.interruption?.outcome === 'unknown' ? status.interruption.turnId : undefined);
  const uncertain = uncertainTurnId !== undefined && !completed;
  // Restart is for an agent without a process; a live one that holds an uncertain delivery is stopped in its terminal first.
  const agentGone = trusted && roundOpen && status.agent?.state === 'stopped';
  const priorOf = (link: { admissionId: string; guestName: string }): Prior => invitation && invitation.state !== 'none' && invitation.admissionId === link.admissionId
    ? { guestName: link.guestName, webOrigin: invitation.webOrigin } : { guestName: link.guestName };
  return <section aria-label={text.title} className="flex min-w-0 shrink-0 flex-col gap-1.5 border-b border-border px-2 py-1.5 text-xs">
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      <p role="status" className="flex min-w-0 flex-1 items-center gap-1.5 font-medium">
        {!closed && shared ? <Users className="size-3.5 shrink-0" aria-hidden="true" /> : <Lock className="size-3.5 shrink-0" aria-hidden="true" />}{state}
      </p>
      {issueOffered ? <Button ref={invitationButton} size="xs" title={text.issue} disabled={busy || error !== null || remoteReason !== null} onClick={() => setDialog({ replace: false })}><Link className="size-3.5" aria-hidden="true" />{text.issue}</Button> : null}
      {roundOpen && links !== undefined && links.length > 0 ? <Button ref={invitationButton} size="xs" variant="outline" title={text.inviteMore} disabled={busy || error !== null || remoteReason !== null} onClick={() => setDialog({ replace: false })}><UserPlus className="size-3.5" aria-hidden="true" />{text.inviteMore}</Button> : null}
      {!closed && canReplace ? <Button ref={invitationButton} size="xs" aria-label={text.replace} title={text.replace} disabled={busy || status === null || error !== null || remoteReason !== null} onClick={() => setDialog({ replace: true, prior: invitation })}><Link className="size-3.5" aria-hidden="true" />{text.replaceLink}</Button> : null}
      {canFinish ? <Button size={offeringLink ? 'icon-xs' : 'xs'} variant={offeringLink ? 'outline' : 'default'} aria-label={text.finish} aria-describedby={finishWarningId} title={`${text.finish}. ${text.finishWarning}`} disabled={busy || status.result.state === 'capturing' || error !== null} onClick={() => void act('finish')}><GitBranch className="size-3.5" aria-hidden="true" />{offeringLink ? null : text.finish}</Button> : null}
      {completed && resultSaved && cardOpen ? <><Button size="xs" disabled={busy || error !== null || status.result.cleanup === 'pending'} onClick={() => void act('resume')}>{text.resume}</Button><Button size="xs" variant="outline" disabled={busy || error !== null || status.result.cleanup === 'pending'} onClick={() => void act('close')}>{text.close}</Button></> : null}
      {status?.state === 'revoked' && status.result.state === 'none' && cardOpen && canReopen ? <Button size="xs" disabled={busy || error !== null} onClick={() => void act('reopen')}>{text.reopen}</Button> : null}
      {!closed && status ? <Button size="icon-xs" variant="ghost" aria-label={text.revoke} title={text.revoke} disabled={busy || error !== null} onClick={() => void act('revoke')}><UserX className="size-3.5" aria-hidden="true" /></Button> : null}
      <Button ref={refreshButton} size="icon-xs" variant="ghost" aria-label={text.refresh} title={text.refresh} disabled={busy} onClick={() => void refresh()}><RefreshCw className="size-3.5" aria-hidden="true" /></Button>
    </div>
    {links !== undefined && links.length > 0 && !closed ? <ul aria-label={text.guests} className="flex min-w-0 flex-col gap-1">
      {links.map(link => <li key={link.admissionId} className="flex min-w-0 flex-wrap items-center gap-2">
        <span className="min-w-0 flex-1 break-words"><span className="font-medium">{link.guestName}</span> · {text.linkStates[link.state]}{link.state === 'pending' || link.state === 'active' ? ` · ${link.presence === 'connected' ? text.connected : text.disconnected}` : ''} · {text.expiryLabel}: {new Date(link.expiresAt).toLocaleString()}</span>
        {link.state === 'invited' || link.state === 'replacement_required' ? <Button size="xs" variant="outline" aria-label={text.replaceGuest(link.guestName)} title={text.replaceGuest(link.guestName)} disabled={busy || error !== null || remoteReason !== null} onClick={() => setDialog({ replace: true, admissionId: link.admissionId, prior: priorOf(link) })}>{text.replaceOne}</Button> : null}
        <Button size="xs" variant="outline" aria-label={text.revokeGuest(link.guestName)} title={text.revokeGuest(link.guestName)} disabled={busy || error !== null} onClick={() => void act('revokeOne', link.admissionId)}>{text.revokeOne}</Button>
      </li>)}
    </ul> : null}
    <p className="text-muted-foreground">{closed ? text.private : shared ? (trusted ? text.privacyTrusted : text.privacy) : text.preparation}</p>
    <details className="group min-w-0" onToggle={event => setShowPreview(event.currentTarget.open)}>
      <summary className="flex w-fit cursor-pointer list-none items-center gap-1 text-muted-foreground hover:text-foreground [&::-webkit-details-marker]:hidden"><ChevronDown className="size-3.5 transition-transform group-open:rotate-180" aria-hidden="true" />{text.details}</summary>
      <dl className="flex min-w-0 flex-col gap-1 break-words py-2">
        <div><dt className="inline">{text.role}: </dt><dd className="inline">{session?.role ? `${session.role.source}:${session.role.name}` : text.defaultRole}</dd></div>
        <div><dt className="inline">{text.base}: </dt><dd className="inline break-all">{session?.guestLaunch?.base ?? text.head}</dd></div>
        {invitation && invitation.state !== 'none' ? <div><dt className="inline">{text.expiryLabel}: </dt><dd className="inline">{new Date(invitation.expiresAt).toLocaleString()}</dd></div> : null}
        {status?.result.state === 'none' ? <div><dt className="inline">{text.result}: </dt><dd className="inline">{text.results.none}</dd></div> : null}
      </dl>
      {showPreview ? <GuestPreview sessionRef={ref} disabled={closed || busy} /> : null}
      {canFinish ? <p id={finishWarningId} className="pb-2 text-muted-foreground">{text.finishWarning}</p> : null}
    </details>
    {status ? [status.result, status.previousResult].map((result, index) => result && result.state !== 'none' ? <p key={index} role="status" className="flex flex-wrap items-center gap-1.5"><GitBranch className="size-3.5 shrink-0" aria-hidden="true" />{index === 1 ? `${text.previousResult}: ` : ''}{text.results[result.state]}{result.branch ? <code className="break-all">{result.branch}</code> : null}</p> : null) : null}
    {status?.result.error ? <p role="alert">{text.failed}</p> : null}
    {status?.result.cleanup === 'pending' ? <p role="status">{text.cleanupPending}</p> : null}
    {status && !closed && !status.continuation.available ? <p role="status">{text.continuationUnavailable}</p> : null}
    {status?.state === 'revoked' && status.result.state === 'none' && canReopen ? <p className="text-muted-foreground">{text.reopenHelp}</p> : null}
    {uncertain && canDismiss ? <div className="flex min-w-0 flex-wrap items-center gap-2"><p role="status" className="min-w-0 flex-1">{text.dismissHelp}</p><Button size="xs" variant="outline" disabled={busy || error !== null} onClick={() => void act('dismiss', uncertainTurnId)}>{text.dismissDelivery}</Button></div> : null}
    {agentGone && canRestart ? <div className="flex min-w-0 flex-wrap items-center gap-2"><p role="status" className="min-w-0 flex-1">{text.restartHelp}</p><Button size="xs" variant="outline" disabled={busy || error !== null} onClick={() => void act('restart')}>{text.restartAgent}</Button></div> : null}
    {error ? <p role="alert">{error}</p> : null}
    {!closed ? <RemoteAccessNotice reason={remoteReason} onOpenSettings={onOpenSettings} /> : null}
    {dialog === null ? null : <InvitationDialog key={`${ref.sessionId}-${dialog.replace ? `replace-${dialog.admissionId ?? ''}` : 'issue'}`} sessionRef={ref} trusted={trusted} replace={dialog.replace} replaceId={dialog.replace ? dialog.admissionId : undefined} prior={dialog.replace ? dialog.prior : null} remoteReason={remoteReason} relayAddress={relayAddress} onOpenSettings={onOpenSettings} onClose={() => { setDialog(null); void refresh(); }} onCloseAutoFocus={event => { event.preventDefault(); (invitationButton.current ?? refreshButton.current)?.focus(); }} />}
  </section>;
}

export function GuestAccessDialog({ sessionRef, onOpenChange, onCloseAutoFocus }: { sessionRef: SessionRef; onOpenChange(open: boolean): void; onCloseAutoFocus?(event: Event): void }): JSX.Element {
  const trusted = useGuestSession(sessionRef)?.guestLaunch?.trusted === true;
  return <Dialog open onOpenChange={onOpenChange}><DialogContent onCloseAutoFocus={onCloseAutoFocus} className="max-h-[85vh] overflow-y-auto sm:max-w-lg">
    <DialogTitle className="flex items-center gap-2 pr-6"><Users className="size-5 shrink-0" aria-hidden="true" />{S.guestAccess.title}</DialogTitle><DialogDescription>{trusted ? S.guestAccess.privacyTrusted : S.guestAccess.privacy}</DialogDescription>
    <GuestAccessBar sessionRef={sessionRef} onOpenSettings={() => onOpenChange(false)} />
    <DialogFooter><DialogClose asChild><Button variant="outline">{S.common.close}</Button></DialogClose></DialogFooter>
  </DialogContent></Dialog>;
}

export function GuestCreateDialog({ bridge, work, onOpenChange, onCloseAutoFocus }: {
  bridge: ParleyBridge; work: { projectPath: string; workId: string }; onOpenChange(open: boolean): void; onCloseAutoFocus?(event: Event): void;
}): JSX.Element {
  const text = S.guestAccess;
  const { reason: remoteReason } = useRemoteAccess();
  const id = useId();
  const { agents, setAgents, updateAgent, addAgent, removeAgent } = useAgentRows(1, 1);
  const { providers, providersLoading, providersError, defaultId, reloadProviders } = useDialogProviders(true, bridge, setAgents);
  const roles = useProjectRoles(true, bridge, work.projectPath);
  const connections = useHostStore(state => state.connections);
  const env = { roles, providers, defaultId };
  const row = agents[0]!;
  const provider = providerIdOf(env, row);
  const role = roleOf(env, row);
  const info = infoOf(env, row);
  const [providerCard, setProviderCard] = useState<{ row: number; provider: string } | null>(null);
  const [label, setLabel] = useState('');
  const [prompt, setPrompt] = useState('');
  const [availability, setAvailability] = useState<GuestSessionAvailability | null>(null);
  const [mode, setMode] = useState<GuestMode>('copy');
  const [trusted, setTrusted] = useState(false);
  const [copyReason, setCopyReason] = useState<string | null>(null);
  const modeTouched = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState<SessionRef | null>(null);
  const live = useRef(true);
  const submitting = useRef(false);
  const pending = useRef(new Set<() => void>());
  const choice: GuestSessionChoice | null = provider === null ? null : {
    ...work, provider,
    ...(row.role === null ? { role: null } : { role: { source: roleSource(env, row), name: row.role.slice(row.role.indexOf(':') + 1) } }),
    ...(row.modelTouched ? { model: chosenModel(row, info) } : {}),
    ...(row.effortTouched ? { effort: chosenEffort(row, info) } : {}),
    ...(trusted ? { trusted: true as const } : {}),
  };
  const choiceKey = JSON.stringify(choice) + mode;
  const choiceRef = useRef(choice);
  choiceRef.current = choice;
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  useEffect(() => {
    let stale = false;
    setAvailability(null);
    const check = async (): Promise<void> => {
      const input = choiceRef.current;
      if (input === null || created !== null) return;
      try {
        if (!window.parley.guest) { if (!stale) setAvailability({ available: false, reason: S.guestAccess.unsupported }); return; }
        const { copy, selected } = await checkGuestModes(window.parley.guest.availability, input, mode);
        if (stale) return;
        setCopyReason(copy.available ? null : copy.reason);
        if (!copy.available && !modeTouched.current && mode === 'copy') { setMode('here'); return; }
        setAvailability(selected);
      } catch { if (!stale) setAvailability({ available: false, reason: S.guestAccess.unsupported }); }
    };
    void check();
    const timer = window.setInterval(() => void check(), 5000);
    window.addEventListener('focus', check);
    return () => { stale = true; window.clearInterval(timer); window.removeEventListener('focus', check); };
  }, [choiceKey, connections, created]);
  const close = (): void => { live.current = false; onOpenChange(false); };
  const submit = async (): Promise<void> => {
    if (choice === null || submitting.current || !live.current || availability?.available !== true) return;
    submitting.current = true; setBusy(true); setError(null);
    try {
      const available = await window.parley.guest.availability(withGuestMode(choice, mode));
      if (!live.current) return;
      setAvailability(available);
      if (!available.available) return;
      const result = await window.parley.guest.create({ ...withGuestMode(choice, mode), label, prompt });
      if (live.current) setCreated(result.ref);
    } catch (error) { if (live.current) setError(failureText(error)); }
    finally { submitting.current = false; if (live.current) setBusy(false); }
  };
  return <Dialog open onOpenChange={open => { if (!open) close(); }}><DialogContent onCloseAutoFocus={onCloseAutoFocus} className="max-h-[85vh] sm:max-w-2xl">
    <DialogTitle className="flex items-center gap-2 pr-6"><Lock className="size-5 shrink-0" aria-hidden="true" />{text.title}</DialogTitle><DialogDescription>{trusted ? text.privacyTrusted : text.privacy}</DialogDescription>
    {created ? <>
      <div className="min-h-0 min-w-0 overflow-y-auto"><GuestAccessBar sessionRef={created} onOpenSettings={close} /></div>
      <DialogFooter><Button onClick={() => { openWhenListed(created.projectPath, created.workId, { kind: 'session', sessionId: created.sessionId }, pending.current); onOpenChange(false); }}><MessageSquare className="size-4" aria-hidden="true" />{text.openChat}</Button></DialogFooter>
    </> : <><form id={`${id}-create`} className="flex min-h-0 min-w-0 flex-col gap-3 overflow-y-auto" onSubmit={event => { event.preventDefault(); void submit(); }}>
      <RemoteAccessNotice reason={remoteReason} onOpenSettings={close} />
      <TooltipProvider><AgentRowsEditor guestLayout agents={agents} env={env} results={{}} lead={null} showRowWorktree={false} worktreeAvailable={false} worktree={false} busy={busy} groupLocked={busy} minRows={1} maxRows={1} providerCard={providerCard} onProviderCard={setProviderCard} reloadProviders={reloadProviders} onLead={() => {}} onUpdate={updateAgent} onRemove={removeAgent} onAdd={addAgent} onClearError={() => setError(null)} /></TooltipProvider>
      <GuestModeChoice mode={mode} copyReason={copyReason} path={work.projectPath} disabled={busy} trusted={trusted} onTrusted={setTrusted} onMode={next => { modeTouched.current = true; setMode(next); }} />
      <p className="break-all text-xs">{text.role}: {role?.name ?? text.defaultRole} · {role?.readOnly ? text.readOnly : text.writable}</p>
      <details className="group min-w-0 text-xs">
        <summary className="flex w-fit cursor-pointer list-none items-center gap-1 text-muted-foreground hover:text-foreground [&::-webkit-details-marker]:hidden"><ChevronDown className="size-3.5 transition-transform group-open:rotate-180" aria-hidden="true" />{text.details}</summary>
        <p className="break-all py-2">{text.base}: <span>{availability?.available ? availability.baseCommit ?? text.head : text.head}</span></p>
      </details>
      <label htmlFor={`${id}-label`}>{text.label}<Input id={`${id}-label`} value={label} maxLength={256} disabled={busy} onChange={event => setLabel(event.target.value)} /></label>
      <label htmlFor={`${id}-prompt`}>{text.prompt}<Textarea id={`${id}-prompt`} value={prompt} maxLength={16384} disabled={busy} onChange={event => setPrompt(event.target.value)} /></label>
      <p role="status" className="break-words text-xs">{availability === null ? text.checking : availability.available ? text.preparation : availability.reason ?? text.unsupported}</p>
      {error || providersError ? <p role="alert">{error ?? providersError}</p> : null}
    </form>
      <DialogFooter><Button type="button" variant="outline" onClick={close}>{S.common.cancel}</Button><Button type="submit" form={`${id}-create`} disabled={busy || providersLoading || providers === null || providersError !== null || info?.available !== true || row.roleMissing !== null || availability?.available !== true}><Lock className="size-4" aria-hidden="true" />{busy ? text.preparing : text.prepare}</Button></DialogFooter>
    </>}
  </DialogContent></Dialog>;
}
