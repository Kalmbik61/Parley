import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import type { McpDiscoveryRow, McpDiscoverResult, McpOriginParams, McpRecordDraft, McpRegistryEntry, Result } from '@parley/protocol';
import type { ParleyBridge } from '../../../shared/bridge.js';
import { S } from '../../../shared/strings.js';
import { useUiStore, type McpMoveBackup } from '../../store/ui.js';
import { Input } from '../../ui/input.js';
import { Button } from '../../ui/button.js';

interface McpSettingsProps {
  bridge: ParleyBridge;
  samplingProvider: string | undefined;
  samplingLocked?: string | undefined;
  samplingError?: string | undefined;
  saveSamplingProvider: (id: string) => Promise<void>;
}

type Source = McpDiscoveryRow['sources'][number];
type Provider = Result<'providers.list'>['providers'][number];

const selectClass = 'h-9 w-full min-w-0 rounded-full border border-input bg-background px-3 text-sm disabled:opacity-50';

function sourceRef({ provider, file, name }: Source): McpOriginParams {
  return { provider, file, name };
}

function sourceKey(source: McpOriginParams): string {
  return JSON.stringify([source.provider, source.file, source.name]);
}

function Caption({ children }: { children: ReactNode }): JSX.Element {
  return <p className="text-xs text-muted-foreground">{children}</p>;
}

function SamplingProvider({
  bridge, samplingProvider, samplingLocked, samplingError, saveSamplingProvider,
}: McpSettingsProps): JSX.Element {
  const text = S.mcpSettings;
  const [providers, setProviders] = useState<Provider[]>([]);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    let alive = true;
    void bridge.call('providers.list', {}).then(({ providers }) => {
      if (alive) setProviders(providers);
    }).catch(() => {});
    return () => { alive = false; };
  }, [bridge]);

  const choices = new Map<string, { label: string; disabled: boolean }>();
  choices.set('claude', { label: 'Claude Code', disabled: false });
  choices.set('codex', { label: 'Codex', disabled: true });
  for (const { id, label, family } of providers) {
    if (family === 'claude' || family === 'codex' || id === 'claude' || id === 'codex') {
      choices.set(id, { label, disabled: id === 'codex' || family === 'codex' });
    }
  }
  if (samplingProvider !== undefined && !choices.has(samplingProvider)) {
    choices.set(samplingProvider, { label: samplingProvider, disabled: true });
  }
  const save = async (id: string): Promise<void> => {
    if (choices.get(id)?.disabled !== false || saving) return;
    setSaving(true);
    try {
      await saveSamplingProvider(id);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="grid gap-1.5">
      <label className="grid gap-1">
        <span className="font-medium">{text.samplingProvider}</span>
        <select
          className={selectClass}
          value={samplingProvider ?? ''}
          disabled={samplingProvider === undefined || samplingLocked !== undefined || saving}
          onChange={(event) => { void save(event.currentTarget.value); }}
        >
          {samplingProvider === undefined ? <option value="">—</option> : null}
          {[...choices].map(([id, { label, disabled }]) => <option key={id} value={id} disabled={disabled}>{label}</option>)}
        </select>
      </label>
      <Caption>{text.codexHint}</Caption>
      {samplingProvider !== undefined && choices.get(samplingProvider)?.disabled ? <Caption>{text.samplingUnavailable}</Caption> : null}
      {samplingLocked !== undefined ? <Caption>{text.locked(samplingLocked)}</Caption> : null}
      {samplingError !== undefined ? <p role="alert" className="text-xs text-destructive">{samplingError}</p> : null}
    </div>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }): JSX.Element {
  return <label className="grid min-w-0 gap-1"><span>{label}</span>{children}</label>;
}

const textareaClass = 'min-h-14 w-full min-w-0 rounded-md border border-input bg-background px-2 py-1.5 text-sm';
const lines = (value: string): string[] => value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
const field = (data: FormData, name: string): string => String(data.get(name) ?? '');

function RecordForm({ record, busy, error, onCancel, onSave }: {
  record: McpRegistryEntry | null;
  busy: boolean;
  error: string | undefined;
  onCancel: () => void;
  onSave: (draft: McpRecordDraft) => Promise<void>;
}): JSX.Element {
  const text = S.mcpSettings;
  const initial = record?.transport;
  const [kind, setKind] = useState<McpRecordDraft['transport']['kind']>(initial?.kind ?? 'stdio');
  const [scope, setScope] = useState<NonNullable<McpRecordDraft['scope']>>(record?.scope ?? 'session');
  const [policy, setPolicy] = useState<'ask' | 'allow' | 'list' | 'list-ask'>(
    typeof record?.policy === 'object' ? (record.policy.others === 'ask' ? 'list-ask' : 'list') : record?.policy ?? 'ask',
  );
  const [rowError, setRowError] = useState(false);
  const [env, setEnv] = useState(() => Object.keys(initial?.kind === 'stdio' ? initial.env : {}).map((key, index) => ({ index, key })));
  const [headers, setHeaders] = useState(() => Object.keys(initial !== undefined && initial.kind !== 'stdio' ? initial.headers : {}).map((key, index) => ({ index, key })));
  const nextRow = useRef(Math.max(env.length, headers.length));
  const envMode = kind === 'stdio';
  const [valueRows, setRows] = envMode ? [env, setEnv] : [headers, setHeaders];
  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (busy) return;
    const data = new FormData(event.currentTarget);
    const values = new Map<string, string>();
    for (const { index } of valueRows) {
      const key = field(data, `key-${index}`).trim();
      if (!key || values.has(key)) {
        setRowError(true);
        return;
      }
      values.set(key, field(data, `secret-${index}`));
    }
    setRowError(false);
    const cwd = field(data, 'cwd').trim();
    const transport: McpRecordDraft['transport'] = kind === 'stdio' ? {
      kind, command: field(data, 'command').trim(), args: field(data, 'args') === '' ? [] : field(data, 'args').split(/\r?\n/),
      env: Object.fromEntries(values), ...(cwd ? { cwd } : {}),
    } : { kind, url: field(data, 'url').trim(), headers: Object.fromEntries(values) };
    void onSave({
      id: field(data, 'id').trim(), title: field(data, 'title').trim(), transport,
      auth: envMode ? 'none' : field(data, 'auth') as McpRecordDraft['auth'],
      scope, projects: lines(field(data, 'projects')), policy: policy === 'list' ? { allow: lines(field(data, 'allowed')) }
        : policy === 'list-ask' ? { allow: lines(field(data, 'allowed')), others: 'ask' } : policy,
      sampling: field(data, 'sampling') as McpRecordDraft['sampling'], timeoutSec: Number(field(data, 'timeout')),
    });
  };

  return (
    <form onSubmit={submit} className="min-w-0 rounded-md border border-border p-3">
      <fieldset disabled={busy} className="grid min-w-0 gap-2.5">
        <Field label={text.id}>
          <Input name="id" readOnly={record !== null} defaultValue={record?.id} required pattern="[a-z0-9\-]{1,40}" title={text.idHint} maxLength={40} />
        </Field>
        <Field label={text.title}><Input name="title" autoFocus defaultValue={record?.title} required maxLength={200} /></Field>
        <Field label={text.transportLabel}>
          <select className={selectClass} value={kind} onChange={(event) => {
            const next = event.currentTarget.value as typeof kind;
            if (record === null && (kind === 'stdio') !== (next === 'stdio')) setScope(next === 'stdio' ? 'session' : 'shared');
            setKind(next);
          }}>
            {Object.entries(text.transport).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </Field>
        {envMode ? (
          <>
            <Field label={text.command}><Input name="command" defaultValue={initial?.kind === 'stdio' ? initial.command : ''} required /></Field>
            <Field label={text.args}><textarea className={textareaClass} name="args" defaultValue={initial?.kind === 'stdio' ? initial.args.join('\n') : ''} /></Field>
            <Field label={text.cwd}><Input name="cwd" defaultValue={initial?.kind === 'stdio' ? initial.cwd : ''} /></Field>
          </>
        ) : (
          <>
            <Field label={text.url}><Input name="url" type="url" defaultValue={initial?.kind !== 'stdio' ? initial?.url : ''} required /></Field>
            <Field label={text.auth}>
              <select className={selectClass} name="auth" defaultValue={record?.auth ?? 'none'}>
                {Object.entries(text.authValues).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select>
            </Field>
          </>
        )}
        <div key={envMode ? 'env' : 'headers'} className="grid min-w-0 gap-2">
          <p className="font-medium">{envMode ? text.env : text.headers}</p>
          {valueRows.map(({ index, key }) => (
            <div key={index} className="grid min-w-0 grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-2">
              <Field label={text.key}><Input name={`key-${index}`} defaultValue={key} maxLength={256} required /></Field>
              <Field label={text.secret}>
                <Input name={`secret-${index}`} type="password" autoComplete="new-password" placeholder={key ? text.keepSecret : undefined} />
              </Field>
              <Button type="button" variant="ghost" size="xs" className="col-span-2 justify-self-end" onClick={() => setRows(valueRows.filter((row) => row.index !== index))}>
                {text.removeValue}
              </Button>
            </div>
          ))}
          {rowError ? <p role="alert" className="text-xs text-destructive">{text.duplicateKey}</p> : null}
          <Button type="button" size="sm" variant="outline" className="justify-self-start" onClick={() => setRows([...valueRows, { index: nextRow.current++, key: '' }])}>
            {text.addValue}
          </Button>
        </div>
        <Field label={text.scope}>
          <select className={selectClass} value={scope} onChange={(event) => setScope(event.currentTarget.value as typeof scope)}>
            {Object.entries(text.scopeValues).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </Field>
        <Field label={text.projects}>
          <textarea className={textareaClass} name="projects" defaultValue={record?.projects.join('\n')} placeholder={text.allProjects} />
        </Field>
        <Field label={text.policy}>
          <select className={selectClass} value={policy} onChange={(event) => setPolicy(event.currentTarget.value as typeof policy)}>
            <option value="ask">{text.ask}</option>
            <option value="allow">{text.allow}</option>
            <option value="list">{text.allowList}</option>
            <option value="list-ask">{text.allowListAsk}</option>
          </select>
        </Field>
        {policy === 'list' || policy === 'list-ask' ? (
          <Field label={text.allowedTools}>
            <textarea className={textareaClass} name="allowed" defaultValue={typeof record?.policy === 'object' ? record.policy.allow.join('\n') : ''} />
          </Field>
        ) : null}
        <Field label={text.sampling}>
          <select className={selectClass} name="sampling" defaultValue={record?.sampling ?? 'ask'}>
            <option value="off">{text.off}</option>
            <option value="ask">{text.ask}</option>
            <option value="allow">{text.allow}</option>
          </select>
        </Field>
        <Field label={text.timeout}>
          <Input name="timeout" type="number" min={1} max={1800} required defaultValue={record?.timeoutSec ?? 600} />
        </Field>
        {error !== undefined ? <p role="alert" className="text-xs text-destructive">{error}</p> : null}
        <div className="flex flex-wrap gap-2">
          <Button size="sm" type="submit">{text.save}</Button>
          <Button size="sm" type="button" variant="outline" onClick={onCancel}>{text.cancel}</Button>
        </div>
      </fieldset>
    </form>
  );
}

export function McpSettings(props: McpSettingsProps): JSX.Element {
  const { bridge } = props;
  const text = S.mcpSettings;
  const [discovery, setDiscovery] = useState<McpDiscoverResult>();
  const [selected, setSelected] = useState<Record<string, string>>({});
  const [entries, setEntries] = useState<McpRegistryEntry[]>();
  const [listError, setListError] = useState(false);
  const [editor, setEditor] = useState<McpRegistryEntry | null>();
  const [deleting, setDeleting] = useState<string>();
  const backups = useUiStore((state) => state.mcpMoveBackups);
  const rememberMove = useUiStore((state) => state.rememberMcpMove);
  const forgetMove = useUiStore((state) => state.forgetMcpMove);
  const [busy, setBusy] = useState(false);
  const [discoveryError, setDiscoveryError] = useState(false);
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();

  useEffect(() => {
    let alive = true;
    void bridge.call('mcp.list', {}).then(({ records }) => {
      if (alive) setEntries(records);
    }).catch(() => {
      if (alive) setListError(true);
    });
    void bridge.call('mcp.discover', {}).then((result) => {
      if (alive) setDiscovery(result);
    }).catch(() => {
      if (alive) setDiscoveryError(true);
    });
    return () => { alive = false; };
  }, [bridge]);

  const refreshDiscovery = async (): Promise<void> => {
    try {
      setDiscovery(await bridge.call('mcp.discover', {}));
      setDiscoveryError(false);
    } catch {
      setDiscoveryError(true);
    }
  };

  const refreshRegistry = async (): Promise<void> => {
    try {
      setEntries((await bridge.call('mcp.list', {})).records);
      setListError(false);
    } catch {
      setListError(true);
    }
  };

  const wanted = (discovery?.rows ?? []).flatMap((row) => {
    const source = row.sources.find((item) => sourceKey(item) === selected[row.fingerprint]);
    return row.inRegistry === null && source !== undefined ? [{ fingerprint: row.fingerprint, source }] : [];
  });
  const run = async (action: () => Promise<void>, failure?: string): Promise<void> => {
    setBusy(true);
    setError(undefined);
    setNotice(undefined);
    try {
      await action();
    } catch {
      setError(failure ?? text.checkError);
    } finally {
      setBusy(false);
    }
  };

  const transfer = (kind: 'copy' | 'move'): Promise<void> => run(async () => {
    const failed: string[] = [];
    let successes = 0;
    for (const { fingerprint, source } of wanted) {
      const origin = sourceRef(source);
      try {
        if (kind === 'move') {
          const moved = await bridge.call('mcp.move', { source: origin });
          rememberMove({ source: origin, backupId: moved.backupId });
        } else {
          await bridge.call('mcp.import', { source: origin });
        }
        setSelected((current) => {
          const next = { ...current };
          delete next[fingerprint];
          return next;
        });
        successes += 1;
      } catch {
        // Сервер может повторить переданные ему секреты в сообщении или stderr.
        failed.push(source.name);
      }
    }
    if (failed.length > 0) setError(`${kind === 'move' ? text.moveError : text.copyError} ${failed.join(', ')}`);
    if (successes > 0) setNotice(kind === 'move' ? text.movedNotice : text.copiedNotice);
    await Promise.all([refreshRegistry(), refreshDiscovery()]);
  });

  const restore = (backup: McpMoveBackup): Promise<void> => run(async () => {
    await bridge.call('mcp.return', backup);
    forgetMove(backup.backupId);
    setNotice(text.restoredNotice);
    await refreshDiscovery();
  }, text.restoreError);

  const saveRecord = (record: McpRecordDraft): Promise<void> => run(async () => {
    const result = await bridge.call('mcp.save', { record, create: editor === null });
    setEditor(undefined);
    if (result.status === 'auth-required') setNotice(text.oauthHint);
    await Promise.all([refreshRegistry(), refreshDiscovery()]);
  }, text.saveError);

  const signIn = (id: string, clientId?: string, clientSecret?: string): Promise<void> => run(async () => {
    const { authorizationUrl } = await bridge.call('mcp.signIn', {
      id, ...(clientId ? { clientId } : {}), ...(clientSecret ? { clientSecret } : {}),
    });
    await bridge.app.openExternal(authorizationUrl);
    setNotice(text.signInOpened);
    await refreshRegistry();
  }, text.signInError);

  return (
    <div className="flex min-w-0 flex-col gap-4 text-sm">
      <SamplingProvider {...props} />
      {busy ? <p role="status" className="text-xs text-muted-foreground">{text.working}</p> : null}
      {notice !== undefined ? <p role="status" className="text-xs text-muted-foreground">{notice}</p> : null}
      {error !== undefined && editor === undefined ? <p role="alert" className="text-xs text-destructive [overflow-wrap:anywhere]">{error}</p> : null}

      <section className="grid min-w-0 gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="font-semibold">{text.inParley}</h3>
          <Button type="button" variant="outline" size="sm" disabled={busy || entries === undefined || editor !== undefined} onClick={() => { setError(undefined); setEditor(null); }}>
            {text.add}
          </Button>
        </div>
        {editor !== undefined ? (
          <RecordForm key={editor?.id ?? '-'} record={editor} busy={busy} error={error} onCancel={() => { setEditor(undefined); setError(undefined); }} onSave={saveRecord} />
        ) : null}
        {listError ? <p role="alert" className="text-xs text-destructive">{text.loadRegistryError}</p> : null}
        {entries === undefined && !listError ? <Caption>{text.loading}</Caption> : null}
        {entries?.length === 0 ? <Caption>{text.emptyRegistry}</Caption> : null}
        {entries?.length ? (
          <ul className="grid min-w-0 gap-2">
            {entries.map((entry) => {
              const { id, title, check, transport, enabled, auth } = entry;
              const status = enabled ? check?.status ?? 'unchecked' : 'disabled';
              return (
                <li key={id} className="grid min-w-0 gap-1.5 rounded-md border border-border px-3 py-2">
                  <p className="truncate font-medium" title={title}>{title}</p>
                  <div className="flex flex-wrap gap-x-3 text-xs text-muted-foreground">
                    <span>{text.status[status]}</span>
                    <span>{text.transport[transport.kind]}</span>
                    <span>{check?.status === 'ok' ? text.tools(check.tools) : text.unknownTools}</span>
                  </div>
                  <div className="flex flex-wrap gap-1">
                    <Button type="button" variant="outline" size="xs" disabled={busy} onClick={() => { void run(async () => {
                      await bridge.call('mcp.probe', { id });
                      await refreshRegistry();
                    }, text.checkError); }}>{text.check}</Button>
                    {auth === 'oauth' && transport.kind !== 'stdio' ? (
                      <Button type="button" variant="outline" size="xs" disabled={busy} onClick={() => { void signIn(id); }}>{text.signIn}</Button>
                    ) : null}
                    <Button type="button" variant="outline" size="xs" disabled={busy || editor !== undefined} onClick={() => {
                      setError(undefined);
                      setEditor(entry);
                    }}>{text.edit}</Button>
                    <Button type="button" variant="outline" size="xs" disabled={busy} onClick={() => { void run(async () => {
                      await bridge.call('mcp.setEnabled', { id, enabled: !enabled });
                      await refreshRegistry();
                    }, text.enabledError); }}>{enabled ? text.disable : text.enable}</Button>
                    <Button type="button" variant="outline" size="xs" disabled={busy || deleting === id || editor !== undefined} onClick={() => setDeleting(id)}>{text.remove}</Button>
                  </div>
                  {auth === 'oauth' && transport.kind !== 'stdio' ? (
                    <details className="min-w-0 text-xs text-muted-foreground">
                      <summary className="cursor-pointer">{text.oauthClient}</summary>
                      <form className="mt-2 grid min-w-0 gap-2" onSubmit={(event) => {
                        event.preventDefault();
                        if (busy) return;
                        const data = new FormData(event.currentTarget);
                        event.currentTarget.reset();
                        void signIn(id, field(data, 'clientId'), field(data, 'clientSecret'));
                      }}>
                        <Field label={text.clientId}><Input name="clientId" required disabled={busy} /></Field>
                        <Field label={text.clientSecret}><Input name="clientSecret" type="password" autoComplete="new-password" disabled={busy} /></Field>
                        <Button type="submit" variant="outline" size="sm" className="justify-self-start" disabled={busy}>{text.signInWithClient}</Button>
                      </form>
                    </details>
                  ) : null}
                  {deleting === id ? (
                    <div className="grid min-w-0 gap-1">
                      <p className="text-xs [overflow-wrap:anywhere]">{text.removeQuestion(title)}</p>
                      <div className="flex flex-wrap gap-2">
                        <Button type="button" size="xs" variant="destructive" disabled={busy} onClick={() => { void run(async () => {
                          await bridge.call('mcp.remove', { id });
                          setDeleting(undefined);
                          await Promise.all([refreshRegistry(), refreshDiscovery()]);
                        }, text.removeError); }}>{text.remove}</Button>
                        <Button type="button" size="xs" variant="outline" disabled={busy} onClick={() => setDeleting(undefined)}>{text.cancel}</Button>
                      </div>
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        ) : null}
      </section>

      <section className="grid min-w-0 gap-2">
        <h3 className="font-semibold">{text.atProviders}</h3>
        {discoveryError ? (
          <p role="alert" className="text-xs text-destructive">{text.loadDiscoveryError}</p>
        ) : discovery === undefined ? <Caption>{text.loading}</Caption> : null}
        {discovery?.diagnostics.length ? <Caption>{text.discoveryDiagnostic}</Caption> : null}
        {discovery?.rows.length === 0 ? <Caption>{text.emptyProviders}</Caption> : null}
        {discovery?.rows.length ? (
          <>
            <ul className="grid min-w-0 gap-2">
              {discovery.rows.map((row) => (
                <li key={row.fingerprint} className="grid min-w-0 gap-1.5 rounded-md border border-border px-3 py-2">
                  <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
                    <p className="min-w-0 truncate font-medium" title={row.title}>{row.title}</p>
                    <span className="text-xs text-muted-foreground">{text.transport[row.transport.kind]}</span>
                    {row.inRegistry !== null ? <span className="text-xs text-muted-foreground">{text.alreadyInParley}</span> : null}
                  </div>
                  {row.sources.map((source) => {
                    const key = sourceKey(source);
                    return (
                      <label key={key} className="flex min-w-0 items-start gap-2">
                        <input
                          type="checkbox"
                          className="mt-1"
                          aria-label={`${source.name} · ${source.provider} · ${source.file}`}
                          checked={selected[row.fingerprint] === key && row.inRegistry === null}
                          disabled={busy || row.inRegistry !== null}
                          onChange={(event) => {
                            const checked = event.currentTarget.checked;
                            setSelected((current) => {
                              const next = { ...current };
                              if (checked) next[row.fingerprint] = key;
                              else delete next[row.fingerprint];
                              return next;
                            });
                          }}
                        />
                        <span className="grid min-w-0 gap-0.5 text-xs">
                          <span className="truncate" title={source.name}>{text.source} · {source.provider} · {source.name}</span>
                          <span className="truncate text-muted-foreground" title={source.file}>{source.file}</span>
                        </span>
                      </label>
                    );
                  })}
                </li>
              ))}
            </ul>
            {wanted.length > 0 ? <Caption>{text.moveHint}</Caption> : null}
            {wanted.some(({ source }) => source.launchDisable === false) ? <Caption>{text.duplicateHint}</Caption> : null}
            {wanted.some(({ source }) => source.auth === 'oauth') ? <Caption>{text.oauthHint}</Caption> : null}
            <div className="flex flex-wrap gap-2">
              <Button type="button" size="sm" variant="outline" disabled={busy || !wanted.length} onClick={() => { void transfer('copy'); }}>
                {text.copy}
              </Button>
              <Button type="button" size="sm" variant="outline" disabled={busy || !wanted.length} onClick={() => { void transfer('move'); }}>
                {text.move}
              </Button>
            </div>
          </>
        ) : null}
        {backups.length > 0 ? (
          <>
            <ul className="grid min-w-0 gap-2">
              {backups.map((backup) => (
                <li key={backup.backupId} className="grid min-w-0 gap-1 rounded-md border border-border px-3 py-2">
                  <p className="truncate" title={backup.source.name}>{backup.source.name}</p>
                  <p className="truncate text-xs text-muted-foreground" title={backup.source.file}>{backup.source.provider} · {backup.source.file}</p>
                  <Button type="button" size="sm" variant="outline" className="justify-self-start" disabled={busy} onClick={() => { void restore(backup); }}>
                    {text.restore}
                  </Button>
                </li>
              ))}
            </ul>
            <Caption>{text.restoreHint}</Caption>
          </>
        ) : null}
      </section>
    </div>
  );
}
