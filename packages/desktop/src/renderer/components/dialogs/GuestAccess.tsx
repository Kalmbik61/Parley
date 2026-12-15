import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { guestOwnerMethodSchemas, type GuestOwnerResults, type GuestSessionAvailability, type GuestSessionChoice, type SessionRef } from '@parley/protocol';
import type { ParleyBridge } from '../../../shared/bridge.js';
import { decodeIpcError } from '../../../shared/ipc-error.js';
import { S } from '../../../shared/strings.js';
import type { RemoteState } from '../../../shared/remote-types.js';
import { openWhenListed } from '../../lib/open-when-listed.js';
import { useHostSupports } from '../../lib/capabilities.js';
import { useHostStore } from '../../store/host.js';
import { useWorksStore } from '../../store/works.js';
import { useUiStore } from '../../store/ui.js';
import { Button } from '../../ui/button.js';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogTitle } from '../../ui/dialog.js';
import { Input } from '../../ui/input.js';
import { Textarea } from '../../ui/textarea.js';
import { TooltipProvider } from '../../ui/tooltip.js';
import { AgentRowsEditor } from './AgentRowsEditor.js';
import { chosenEffort, chosenModel, infoOf, providerIdOf, roleOf, roleSource, useAgentRows, useDialogProviders, useProjectRoles } from './agent-rows.js';

type Status = GuestOwnerResults['guest.sessions.status'];
type InviteStatus = GuestOwnerResults['guest.invite.status'];

// Guest errors may contain a secret URL. Neither render nor log the raw IPC error.
function failureText(error: unknown): string {
  const code = decodeIpcError(error).code;
  return code === 'conflict' ? S.guestAccess.conflict : code === 'bad_request' ? S.guestAccess.invalid : S.guestAccess.failed;
}

function useGuestSession(ref: SessionRef) {
  return useWorksStore(state => state.entries.find(entry => entry.projectPath === ref.projectPath && entry.map.work.id === ref.workId)?.map.sessions.find(session => session.id === ref.sessionId));
}

function useRemoteAccessReason(): string | null {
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
  if (state === undefined) return text.remoteChecking;
  if (state === null) return text.remoteUnavailable;
  if (!state.enabled) return text.remoteDisabled;
  if (state.status?.host === 'incompatible') return text.remoteHostUnsupported;
  if (state.process !== 'running' || !state.status?.running || state.status.host !== 'online' || state.status.relay !== 'connected') return text.remoteUnavailable;
  return null;
}

function RemoteAccessNotice({ reason, onOpenSettings }: { reason: string | null; onOpenSettings?: (() => void) | undefined }): JSX.Element | null {
  if (reason === null) return null;
  return <div className="flex min-w-0 flex-col gap-2">
    <p role="status" className="break-words text-xs">{reason}</p>
    {reason !== S.guestAccess.remoteChecking ? <Button type="button" variant="outline" size="sm" className="h-auto min-h-8 self-start whitespace-normal" onClick={() => { onOpenSettings?.(); useUiStore.getState().openSettingsDialog('remote'); }}>{S.guestAccess.remoteSettings}</Button> : null}
  </div>;
}

/** The URL lives only in this dialog's state; dismissing also discards late IPC responses. */
function InvitationDialog({ sessionRef, replace, prior, remoteReason, onOpenSettings, onClose, onCloseAutoFocus }: {
  sessionRef: SessionRef; replace: boolean; prior: InviteStatus | null; remoteReason: string | null; onOpenSettings?: (() => void) | undefined; onClose(): void; onCloseAutoFocus(event: Event): void;
}): JSX.Element {
  const text = S.guestAccess;
  const id = useId();
  const [name, setName] = useState(prior && prior.state !== 'none' ? prior.guestName : '');
  const [origin, setOrigin] = useState(prior && prior.state !== 'none' ? prior.webOrigin : '');
  const [hours, setHours] = useState('1');
  const browserAvailable = useHostSupports('guest.browser.verify');
  const [browser, setBrowser] = useState(false);
  const [startUrl, setStartUrl] = useState('');
  const [allowedOrigins, setAllowedOrigins] = useState('');
  const [url, setUrl] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const live = useRef(true);
  const submitting = useRef(false);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  const close = (): void => { live.current = false; setUrl(null); onClose(); };
  const submit = async (): Promise<void> => {
    if (submitting.current || !live.current || remoteReason !== null) return;
    const duration = Number(hours);
    let webOrigin: string;
    try {
      const parsed = new URL(origin);
      if (parsed.protocol !== 'https:' || parsed.origin !== origin || parsed.username || parsed.password) throw new Error();
      webOrigin = parsed.origin;
      if (!name.trim() || name.trim().length > 128 || !Number.isFinite(duration) || duration <= 0 || !Number.isSafeInteger(Date.now() + Math.round(duration * 3600000))) throw new Error();
    } catch { setError(text.invalid); return; }
    let browserChoice: { startUrl: string; allowedOrigins: string[] } | undefined;
    if (browser) {
      try {
        if (!browserAvailable) throw new Error();
        const start = new URL(startUrl);
        if (start.protocol !== 'https:' || start.port || start.username || start.password) throw new Error();
        const origins = allowedOrigins.split('\n').map(value => value.trim()).filter(Boolean);
        for (const value of origins) {
          const parsed = new URL(value);
          if (parsed.protocol !== 'https:' || parsed.port || parsed.username || parsed.password || parsed.origin !== value) throw new Error();
        }
        browserChoice = { startUrl, allowedOrigins: [...new Set([start.origin, ...origins])] };
      } catch { setError(text.browserInvalid); return; }
    }
    submitting.current = true; setBusy(true); setError(null);
    try {
      const params = { ref: sessionRef, guestName: name.trim(), webOrigin, expiresAt: Date.now() + Math.round(duration * 3600000), ...(browserChoice ? { browser: browserChoice } : {}) };
      if (!guestOwnerMethodSchemas['guest.invite.create'].safeParse(params).success) { setError(browser ? text.browserInvalid : text.invalid); return; }
      const issued = await (replace ? window.parley.guest.replace(params) : window.parley.guest.invite(params));
      if (live.current) setUrl(issued.url);
    } catch (error) {
      const failure = decodeIpcError(error);
      if (live.current) setError(failure.data?.reason === 'unsupported_version' ? text.relayUnsupported : failure.data?.reason === 'unavailable' ? text.remoteUnavailable : failureText(error));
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
      <DialogTitle>{url === null ? replace ? text.replace : text.issue : text.copyTitle}</DialogTitle>
      <DialogDescription>{url === null ? replace ? text.replaceWarning : text.preparation : text.ephemeral}</DialogDescription>
      {url === null ? <form className="flex min-w-0 flex-col gap-3" onSubmit={event => { event.preventDefault(); if (!busy) void submit(); }}>
        <RemoteAccessNotice reason={remoteReason} onOpenSettings={() => { close(); onOpenSettings?.(); }} />
        <label htmlFor={`${id}-name`}>{text.name}<Input id={`${id}-name`} value={name} maxLength={128} disabled={busy} onChange={event => setName(event.target.value)} /></label>
        <label htmlFor={`${id}-origin`}>{text.origin}<Input id={`${id}-origin`} type="url" value={origin} disabled={busy} onChange={event => setOrigin(event.target.value)} placeholder="https://guest.example.test" /></label>
        <label htmlFor={`${id}-expiry`}>{text.expiry}<Input id={`${id}-expiry`} type="number" min="0.01" step="any" value={hours} disabled={busy} onChange={event => setHours(event.target.value)} /></label>
        <label className="flex items-center gap-2"><input type="checkbox" checked={browser} disabled={busy || (!browserAvailable && !browser)} onChange={event => setBrowser(event.target.checked)} />{text.browserEnable}</label>
        {browserAvailable ? <p className="text-xs text-muted-foreground">{text.browserHelp}</p> : <p className="text-xs text-muted-foreground">{text.noBrowser}</p>}
        {browser ? <>
          <label htmlFor={`${id}-start`}>{text.startUrl}<Input id={`${id}-start`} type="url" value={startUrl} disabled={busy || !browserAvailable} onChange={event => setStartUrl(event.target.value)} /></label>
          <label htmlFor={`${id}-origins`}>{text.allowedOrigins}<Textarea id={`${id}-origins`} value={allowedOrigins} disabled={busy || !browserAvailable} onChange={event => setAllowedOrigins(event.target.value)} /></label>
        </> : null}
        {error === null ? null : <p role="alert">{error}</p>}
        <DialogFooter><Button variant="outline" type="button" onClick={close}>{S.common.cancel}</Button><Button type="submit" disabled={busy || remoteReason !== null || (browser && !browserAvailable)}>{replace ? text.replaceLink : text.issueLink}</Button></DialogFooter>
      </form> : <>
        <label htmlFor={`${id}-url`}>{text.link}<Input id={`${id}-url`} readOnly value={url} onFocus={event => event.target.select()} /></label>
        {error === null ? null : <p role="alert">{error}</p>}
        {copied ? <p role="status">{text.copied}</p> : null}
        <DialogFooter><Button onClick={() => void copy()}>{text.copy}</Button><Button variant="outline" onClick={close}>{text.forget}</Button></DialogFooter>
      </>}
    </DialogContent>
  </Dialog>;
}

/** Owner controls; G14 inserts this bar without giving the guest a Desktop bridge. */
export function GuestAccessBar({ sessionRef, onOpenSettings }: { sessionRef: SessionRef; onOpenSettings?: (() => void) | undefined }): JSX.Element {
  const text = S.guestAccess;
  const remoteReason = useRemoteAccessReason();
  const session = useGuestSession(sessionRef);
  const connections = useHostStore(state => state.connections);
  const ref = useMemo(() => sessionRef, [sessionRef.projectPath, sessionRef.workId, sessionRef.sessionId]);
  const [status, setStatus] = useState<Status | null>(null);
  const [invitation, setInvitation] = useState<InviteStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [dialog, setDialog] = useState<'issue' | 'replace' | null>(null);
  const epoch = useRef(0);
  const mutating = useRef(false);
  const invitationButton = useRef<HTMLButtonElement>(null);
  const refreshButton = useRef<HTMLButtonElement>(null);
  const refresh = useCallback(async (force = false): Promise<void> => {
    if (mutating.current && !force) return;
    const current = ++epoch.current;
    try {
      if (!window.parley.guest) throw new Error();
      const [next, invite] = await Promise.all([window.parley.guest.status({ ref }), window.parley.guest.inviteStatus({ ref })]);
      if (current !== epoch.current) return;
      setStatus(next); setInvitation(invite); setError(null);
    } catch { if (current === epoch.current) setError(S.guestAccess.statusFailed); }
  }, [ref]);
  useEffect(() => {
    setStatus(null); setInvitation(null); setError(null); setDialog(null);
    void refresh();
    const timer = window.setInterval(() => void refresh(), 5000);
    const focus = (): void => { void refresh(); };
    window.addEventListener('focus', focus);
    return () => { ++epoch.current; window.clearInterval(timer); window.removeEventListener('focus', focus); };
  }, [refresh, connections]);
  const act = async (action: 'revoke' | 'finish'): Promise<void> => {
    if (mutating.current) return;
    mutating.current = true;
    setBusy(true); setError(null);
    // Invalidate a status read started before the mutation.
    const current = ++epoch.current;
    try {
      if (action === 'finish') {
        const next = await window.parley.guest.finish({ ref });
        if (current === epoch.current) setStatus(next);
      } else {
        await window.parley.guest.revoke({ ref });
        await refresh(true);
      }
    } catch (error) { if (current === epoch.current) setError(failureText(error)); }
    finally { mutating.current = false; setBusy(false); }
  };
  const closed = status?.state === 'closed' || status?.state === 'revoked' || invitation?.state === 'expired' || invitation?.state === 'revoked';
  const shared = status?.state === 'shared';
  const state = error ? text.statusUnknown : closed ? text.closed : shared ? status.presence === 'connected' ? text.connected : status.presence === 'disconnected' ? text.disconnected : text.shared : status?.state === 'issued' ? text.issued : status?.state === 'pending' ? text.pending : status?.state === 'prepared' ? text.prepared : text.unknown;
  const canReplace = invitation?.state === 'invited' || invitation?.state === 'replacement_required';
  return <section aria-label={text.title} className="flex min-w-0 flex-col gap-2 rounded border p-3 text-sm">
    <p role="status" className="font-medium">{state}</p>
    <p className="text-xs text-muted-foreground">{closed ? text.private : shared ? text.privacy : text.preparation}</p>
    <dl className="flex min-w-0 flex-col gap-1 break-words text-xs">
      <div><dt className="inline">{text.role}: </dt><dd className="inline">{session?.role ? `${session.role.source}:${session.role.name}` : text.defaultRole}</dd></div>
      <div><dt className="inline">{text.base}: </dt><dd className="inline break-all">{session?.guestLaunch?.base ?? text.head}</dd></div>
      {invitation && invitation.state !== 'none' ? <div><dt className="inline">{text.expiryLabel}: </dt><dd className="inline">{new Date(invitation.expiresAt).toLocaleString()}</dd></div> : null}
      {status ? <div><dt className="inline">{text.result}: </dt><dd className="inline">{text.results[status.result.state]}{status.result.branch ? <> · <code className="break-all">{status.result.branch}</code></> : null}</dd></div> : null}
    </dl>
    {status?.result.error ? <p role="alert">{text.failed}</p> : null}
    {status?.result.cleanup === 'pending' ? <p role="status">{text.cleanupPending}</p> : null}
    {status && !status.continuation.available ? <p role="status">{text.continuationUnavailable}</p> : null}
    {error ? <p role="alert">{error}</p> : null}
    {!closed ? <RemoteAccessNotice reason={remoteReason} onOpenSettings={onOpenSettings} /> : null}
    <div className="flex flex-wrap gap-2">
      {!closed && status?.state === 'prepared' && invitation?.state === 'none' ? <Button ref={invitationButton} className="h-auto min-h-8 whitespace-normal" size="sm" disabled={busy || error !== null || remoteReason !== null} onClick={() => setDialog('issue')}>{text.issue}</Button> : null}
      {!closed && canReplace ? <Button ref={invitationButton} className="h-auto min-h-8 whitespace-normal" size="sm" disabled={busy || error !== null || remoteReason !== null} onClick={() => setDialog('replace')}>{text.replace}</Button> : null}
      {!closed && status ? <Button className="h-auto min-h-8 whitespace-normal" size="sm" variant="outline" disabled={busy || error !== null} onClick={() => void act('revoke')}>{text.revoke}</Button> : null}
      {status && status.result.state !== 'published' && status.result.state !== 'empty' ? <Button className="h-auto min-h-8 whitespace-normal" size="sm" variant="outline" disabled={busy || status.result.state === 'capturing' || error !== null} onClick={() => void act('finish')}>{text.finish}</Button> : null}
      <Button ref={refreshButton} className="h-auto min-h-8 whitespace-normal" size="sm" variant="outline" disabled={busy} onClick={() => void refresh()}>{text.refresh}</Button>
    </div>
    {status && status.result.state !== 'published' && status.result.state !== 'empty' ? <p className="text-xs text-muted-foreground">{text.finishWarning}</p> : null}
    {dialog === null ? null : <InvitationDialog key={`${ref.sessionId}-${dialog}`} sessionRef={ref} replace={dialog === 'replace'} prior={invitation} remoteReason={remoteReason} onOpenSettings={onOpenSettings} onClose={() => { setDialog(null); void refresh(); }} onCloseAutoFocus={event => { event.preventDefault(); (invitationButton.current ?? refreshButton.current)?.focus(); }} />}
  </section>;
}

export function GuestAccessDialog({ sessionRef, onOpenChange, onCloseAutoFocus }: { sessionRef: SessionRef; onOpenChange(open: boolean): void; onCloseAutoFocus?(event: Event): void }): JSX.Element {
  return <Dialog open onOpenChange={onOpenChange}><DialogContent onCloseAutoFocus={onCloseAutoFocus} className="max-h-[85vh] overflow-y-auto sm:max-w-lg">
    <DialogTitle>{S.guestAccess.title}</DialogTitle><DialogDescription>{S.guestAccess.privacy}</DialogDescription>
    <GuestAccessBar sessionRef={sessionRef} onOpenSettings={() => onOpenChange(false)} />
    <DialogFooter><DialogClose asChild><Button variant="outline">{S.common.close}</Button></DialogClose></DialogFooter>
  </DialogContent></Dialog>;
}

export function GuestCreateDialog({ bridge, work, onOpenChange, onCloseAutoFocus }: {
  bridge: ParleyBridge; work: { projectPath: string; workId: string }; onOpenChange(open: boolean): void; onCloseAutoFocus?(event: Event): void;
}): JSX.Element {
  const text = S.guestAccess;
  const remoteReason = useRemoteAccessReason();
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
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState<SessionRef | null>(null);
  const live = useRef(true);
  const submitting = useRef(false);
  const pending = useRef(new Set<() => void>());
  const choice: GuestSessionChoice | null = provider === null ? null : {
    ...work, provider,
    ...(row.role === null ? {} : { role: { source: roleSource(env, row), name: row.role.slice(row.role.indexOf(':') + 1) } }),
    ...(row.modelTouched ? { model: chosenModel(row, info) } : {}),
    ...(row.effortTouched ? { effort: chosenEffort(row, info) } : {}),
  };
  const choiceKey = JSON.stringify(choice);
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
        const next = window.parley.guest ? await window.parley.guest.availability(input) : { available: false, reason: S.guestAccess.unsupported };
        if (!stale) setAvailability(next);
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
      const available = await window.parley.guest.availability(choice);
      if (!live.current) return;
      setAvailability(available);
      if (!available.available) return;
      const result = await window.parley.guest.create({ ...choice, label, prompt });
      if (live.current) setCreated(result.ref);
    } catch (error) { if (live.current) setError(failureText(error)); }
    finally { submitting.current = false; if (live.current) setBusy(false); }
  };
  return <Dialog open onOpenChange={open => { if (!open) close(); }}><DialogContent onCloseAutoFocus={onCloseAutoFocus} className="max-h-[85vh] overflow-y-auto sm:max-w-2xl">
    <DialogTitle>{text.title}</DialogTitle><DialogDescription>{text.privacy}</DialogDescription>
    {created ? <>
      <GuestAccessBar sessionRef={created} onOpenSettings={close} />
      <DialogFooter><Button onClick={() => { openWhenListed(created.projectPath, created.workId, { kind: 'session', sessionId: created.sessionId }, pending.current); onOpenChange(false); }}>{text.openChat}</Button></DialogFooter>
    </> : <form className="flex min-h-0 flex-col gap-3 overflow-y-auto" onSubmit={event => { event.preventDefault(); void submit(); }}>
      <RemoteAccessNotice reason={remoteReason} onOpenSettings={close} />
      <TooltipProvider><AgentRowsEditor agents={agents} env={env} results={{}} lead={null} showRowWorktree={false} worktreeAvailable={false} worktree={false} busy={busy} groupLocked={busy} minRows={1} maxRows={1} providerCard={providerCard} onProviderCard={setProviderCard} reloadProviders={reloadProviders} onLead={() => {}} onUpdate={updateAgent} onRemove={removeAgent} onAdd={addAgent} onClearError={() => setError(null)} /></TooltipProvider>
      <p className="break-words text-xs">{text.role}: {role?.name ?? text.defaultRole} · {role?.readOnly ? text.readOnly : text.writable}<br />{text.base}: <span className="break-all">{availability?.available ? availability.baseCommit ?? text.head : text.head}</span></p>
      <label htmlFor={`${id}-label`}>{text.label}<Input id={`${id}-label`} value={label} maxLength={256} disabled={busy} onChange={event => setLabel(event.target.value)} /></label>
      <label htmlFor={`${id}-prompt`}>{text.prompt}<Textarea id={`${id}-prompt`} value={prompt} maxLength={16384} disabled={busy} onChange={event => setPrompt(event.target.value)} /></label>
      <p className="text-xs">{text.browserHelp}</p>
      <p role="status" className="break-words text-xs">{availability === null ? text.checking : availability.available ? text.preparation : availability.reason ?? text.unsupported}</p>
      {error || providersError ? <p role="alert">{error ?? providersError}</p> : null}
      <DialogFooter><Button type="button" variant="outline" onClick={close}>{S.common.cancel}</Button><Button type="submit" disabled={busy || providersLoading || providers === null || providersError !== null || info?.available !== true || row.roleMissing !== null || availability?.available !== true}>{busy ? text.preparing : text.prepare}</Button></DialogFooter>
    </form>}
  </DialogContent></Dialog>;
}
