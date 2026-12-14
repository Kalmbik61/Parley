import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, CircleAlert, LoaderCircle, MoreHorizontal } from 'lucide-react';
import type {
  McpDiscoveryRow,
  McpDiscoverResult,
  McpOriginParams,
  McpRecordDraft,
  McpRegistryEntry,
} from '@parley/protocol';
import type { ParleyBridge } from '../../../shared/bridge.js';
import { decodeIpcError } from '../../../shared/ipc-error.js';
import { providerName, S } from '../../../shared/strings.js';
import { useUiStore, type McpMoveBackup } from '../../store/ui.js';
import { providerIsConnected, useProvidersStore } from '../../store/providers.js';
import { AgentIcon } from '../AgentIcon.js';
import { Button } from '../../ui/button.js';
import { Checkbox } from '../../ui/checkbox.js';
import { Switch } from '../../ui/switch.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../../ui/dropdown-menu.js';
import { McpRecordForm } from './McpRecordForm.js';

export type McpFooterMode = 'idle' | 'selection' | 'form';
interface McpSettingsProps {
  bridge: ParleyBridge;
  samplingProvider: string | undefined;
  footer: HTMLElement | null;
  onFooterModeChange: (mode: McpFooterMode) => void;
}
type Source = McpDiscoveryRow['sources'][number];
type ProviderRow = { row: McpDiscoveryRow; source: Source; key: string };
const sourceRef = ({ provider, file, name }: Source): McpOriginParams => ({ provider, file, name });
const sourceKey = ({ provider, file, name }: McpOriginParams): string =>
  JSON.stringify([provider, file, name]);

// Only the launch target belongs in a list: later arguments and URL queries can contain credentials.
function connectionLabel(transport: Source['transport']): string {
  if (transport.kind === 'stdio') {
    const target = transport.args.find(
      (arg, index, args) =>
        !arg.startsWith('-') &&
        args
          .slice(0, index)
          .every((flag) => flag === '-y' || flag === '--yes' || flag === '--no-install'),
    );
    return [transport.command, target].filter(Boolean).join(' ');
  }
  try {
    const url = new URL(transport.url);
    url.search = '';
    url.hash = '';
    url.username = '';
    url.password = '';
    return url.toString();
  } catch {
    return S.mcpSettings.transport[transport.kind];
  }
}

export function McpSettings({
  bridge,
  samplingProvider,
  footer,
  onFooterModeChange,
}: McpSettingsProps): JSX.Element {
  const text = S.mcpSettings;
  const [discovery, setDiscovery] = useState<McpDiscoverResult>();
  const [entries, setEntries] = useState<McpRegistryEntry[]>();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [editor, setEditor] = useState<McpRegistryEntry | null>();
  const [deleting, setDeleting] = useState<string>();
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [active, setActive] = useState<string>();
  const [progress, setProgress] = useState<{ current: number; total: number }>();
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({});
  const [added, setAdded] = useState<Record<string, 'copy' | 'move'>>({});
  const [removed, setRemoved] = useState<Set<string>>(new Set());
  const [notice, setNotice] = useState<{ text: string; show?: boolean; failed?: boolean }>();
  const [error, setError] = useState<string>();
  const [listError, setListError] = useState(false);
  const [discoveryError, setDiscoveryError] = useState(false);
  const top = useRef<HTMLDivElement>(null);
  const providers = useProvidersStore((state) => state.providers);
  const reloadProviders = useProvidersStore((state) => state.reload);
  const backups = useUiStore((state) => state.mcpMoveBackups);
  const rememberMove = useUiStore((state) => state.rememberMcpMove);
  const forgetMove = useUiStore((state) => state.forgetMcpMove);

  useEffect(() => {
    let alive = true;
    void bridge
      .call('mcp.list', {})
      .then(({ records }) => {
        if (alive) setEntries(records);
      })
      .catch(() => {
        if (alive) setListError(true);
      });
    void bridge
      .call('mcp.discover', {})
      .then((result) => {
        if (alive) setDiscovery(result);
      })
      .catch(() => {
        if (alive) setDiscoveryError(true);
      });
    if (useProvidersStore.getState().providers.length === 0) void reloadProviders().catch(() => {});
    return () => {
      alive = false;
    };
  }, [bridge, reloadProviders]);
  const mode = editor !== undefined ? 'form' : selected.size > 0 ? 'selection' : 'idle';
  useEffect(() => {
    onFooterModeChange(mode);
  }, [mode, onFooterModeChange]);
  useEffect(
    () => () => {
      onFooterModeChange('idle');
    },
    [onFooterModeChange],
  );

  const refresh = async (): Promise<void> => {
    await Promise.all([
      bridge
        .call('mcp.list', {})
        .then(({ records }) => {
          setEntries(records);
          setListError(false);
        })
        .catch(() => setListError(true)),
      bridge
        .call('mcp.discover', {})
        .then((result) => {
          setDiscovery(result);
          setDiscoveryError(false);
        })
        .catch(() => setDiscoveryError(true)),
    ]);
  };
  const label = (id: string): string =>
    providerName(id, providers.find((provider) => provider.id === id)?.label ?? id);
  const groups = providers
    .filter(providerIsConnected)
    .map((provider) => ({
      provider,
      rows: (discovery?.rows ?? []).flatMap((row) =>
        row.sources
          .filter((source) => source.provider === provider.id)
          .map((source) => ({ row, source, key: sourceKey(source) })),
      ),
    }))
    .filter(({ rows }) => rows.length > 0);
  const wanted = groups
    .flatMap(({ rows }) => rows)
    .filter(({ row, key }) => selected.has(key) && row.inRegistry === null);
  const count = new Set(wanted.map(({ row }) => row.fingerprint)).size;
  const grok = wanted.some(({ source }) => source.provider === 'grok');
  const nameTaken = ({ row, source }: ProviderRow): boolean =>
    (entries ?? []).some(
      (entry) =>
        (entry.title === source.name || entry.origin?.name === source.name) &&
        entry.id !== row.inRegistry?.id,
    );
  const differentName = (item: ProviderRow): boolean =>
    nameTaken(item) ||
    groups.some(({ rows }) =>
      rows.some(
        (other) =>
          other.source.name === item.source.name && other.row.fingerprint !== item.row.fingerprint,
      ),
    );
  const resetResult = (): void => {
    setError(undefined);
    setNotice(undefined);
    setAdded({});
    setRemoved(new Set());
    setRowErrors({});
  };
  const run = async (action: () => Promise<void>, failure: string): Promise<void> => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    resetResult();
    try {
      await action();
    } catch {
      setError(failure);
    } finally {
      busyRef.current = false;
      setBusy(false);
      setActive(undefined);
      setProgress(undefined);
    }
  };
  const transfer = (kind: 'copy' | 'move'): Promise<void> =>
    run(async () => {
      const batches = new Map<string, ProviderRow[]>();
      for (const item of wanted)
        batches.set(item.row.fingerprint, [...(batches.get(item.row.fingerprint) ?? []), item]);
      const successes = new Set<string>();
      const failed = new Set<string>();
      const highlights: Record<string, 'copy' | 'move'> = {};
      let index = 0;
      for (const [fingerprint, sources] of batches) {
        let copied = false;
        const failures: Record<string, { message: string; differentValues: boolean }> = {};
        for (const { source, key } of sources) {
          setProgress({ current: ++index, total: wanted.length });
          setActive(key);
          try {
            const origin = sourceRef(source);
            const result =
              kind === 'copy'
                ? await bridge.call('mcp.import', { source: origin })
                : await bridge.call('mcp.move', { source: origin });
            if ('backupId' in result && typeof result.backupId === 'string')
              rememberMove({ id: result.id, source: origin, backupId: result.backupId });
            highlights[result.id] = kind;
            successes.add(fingerprint);
            copied = true;
          } catch (cause) {
            const differentValues = decodeIpcError(cause).data?.reason === 'different-values';
            failures[key] = {
              differentValues,
              message: differentValues
                ? text.differentValues
                : kind === 'copy'
                  ? text.copyError
                  : text.moveError,
            };
          }
        }
        const remaining = Object.fromEntries(
          Object.entries(failures)
            .filter(([, failure]) => kind === 'move' || !copied || failure.differentValues)
            .map(([key, failure]) => [key, failure.message]),
        );
        if (Object.keys(remaining).length) {
          setRowErrors((current) => ({ ...current, ...remaining }));
          failed.add(fingerprint);
        }
      }
      setSelected(new Set());
      setAdded(highlights);
      setNotice({
        text: text.transferResult(kind, successes.size, failed.size),
        show: successes.size > 0,
        failed: failed.size > 0,
      });
      await refresh();
    }, text.copyError);
  const restore = (backup: McpMoveBackup): Promise<void> =>
    run(async () => {
      await bridge.call('mcp.return', { source: backup.source, backupId: backup.backupId });
      forgetMove(backup.backupId);
      setNotice({ text: text.restoredNotice });
      await refresh();
    }, text.restoreError);
  const saveRecord = (record: McpRecordDraft): Promise<void> =>
    run(async () => {
      const create = editor === null;
      const result = await bridge.call('mcp.save', { record, create });
      setEditor(undefined);
      if (create) setAdded({ [result.id]: 'copy' });
      setNotice({
        text: create && result.status === 'auth-required' ? text.oauthHint : text.saved,
        show: create,
      });
      await refresh();
    }, text.saveError);
  const signIn = (id: string, clientId?: string, clientSecret?: string): Promise<void> =>
    run(async () => {
      const { authorizationUrl } = await bridge.call('mcp.signIn', {
        id,
        ...(clientId ? { clientId } : {}),
        ...(clientSecret ? { clientSecret } : {}),
      });
      await bridge.app.openExternal(authorizationUrl);
      setNotice({ text: text.signInOpened });
      await refresh();
    }, text.signInError);
  const workingStatus = (
    <span className="flex items-center gap-2">
      <LoaderCircle className="size-4 shrink-0 animate-spin" />
      {editor !== undefined ? text.checking : text.working}
    </span>
  );
  const footerContent =
    editor !== undefined ? (
      <>
        <div className="min-w-0 flex-1 text-xs text-muted-foreground" role="status">
          {busy ? workingStatus : (notice?.text ?? text.beforeSaveHint)}
        </div>
        <Button
          type="button"
          variant="outline"
          disabled={busy}
          onClick={() => {
            setEditor(undefined);
            setError(undefined);
          }}
        >
          {text.cancel}
        </Button>
        <Button type="submit" form="mcp-record-form" disabled={busy}>
          {text.save}
        </Button>
      </>
    ) : (
      <>
        <div className="min-w-0 flex-1 text-xs" role="status">
          {progress ? (
            <span className="flex items-center gap-2">
              <LoaderCircle className="size-4 shrink-0 animate-spin" />
              {text.adding(progress.current, progress.total)}
            </span>
          ) : busy ? (
            workingStatus
          ) : count ? (
            <>
              <strong>{text.selected(count)}</strong>
              <p className="text-muted-foreground">
                {grok
                  ? text.grokMoveHint
                  : wanted.length !== count
                    ? text.sameServerHint
                    : text.copyMoveHint}
              </p>
            </>
          ) : notice ? (
            <span
              className={`flex items-center gap-2 ${notice.failed ? 'text-destructive' : 'text-status-success-text'}`}
            >
              {notice.failed ? (
                <CircleAlert aria-hidden="true" className="size-4 shrink-0" />
              ) : (
                <Check aria-hidden="true" className="size-4 shrink-0" />
              )}
              <span>{notice.text}</span>
              {notice.show ? (
                <Button
                  type="button"
                  variant="link"
                  size="xs"
                  onClick={() =>
                    top.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })
                  }
                >
                  {text.show}
                </Button>
              ) : null}
            </span>
          ) : null}
        </div>
        {count && !busy ? (
          <>
            <Button type="button" variant="ghost" size="sm" onClick={() => setSelected(new Set())}>
              {text.clear}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={grok}
              onClick={() => {
                void transfer('move');
              }}
            >
              {text.move}
            </Button>
            <Button
              type="button"
              size="sm"
              onClick={() => {
                void transfer('copy');
              }}
            >
              {text.copy}
            </Button>
          </>
        ) : null}
      </>
    );

  return (
    <div ref={top} className="flex min-w-0 flex-col gap-5 pr-3 text-sm">
      {footer ? createPortal(footerContent, footer) : null}
      {editor !== undefined ? (
        <>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => {
                setEditor(undefined);
                setError(undefined);
              }}
            >
              {text.back}
            </Button>
            <h3 className="font-heading">{editor === null ? text.add : text.edit}</h3>
          </div>
          <McpRecordForm
            record={editor}
            records={entries ?? []}
            samplingProvider={label(samplingProvider ?? 'claude')}
            busy={busy}
            error={error}
            onSave={saveRecord}
            onSignIn={signIn}
          />
        </>
      ) : (
        <>
          {error ? (
            <p role="alert" className="text-xs text-destructive">
              {error}
            </p>
          ) : null}
          <section className="grid min-w-0 gap-2">
            <div className="flex items-start gap-2">
              <div className="min-w-0 flex-1">
                <h3 className="font-heading">{text.inParley}</h3>
                <p className="text-xs text-muted-foreground">{text.registryHint}</p>
              </div>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busy || entries === undefined}
                onClick={() => {
                  setSelected(new Set());
                  resetResult();
                  setEditor(null);
                }}
              >
                {text.add}
              </Button>
            </div>
            {listError ? (
              <p role="alert" className="text-xs text-destructive">
                {text.loadRegistryError}
              </p>
            ) : entries === undefined ? (
              <p>{text.loading}</p>
            ) : entries.length === 0 ? (
              <p className="rounded-2xl bg-card p-3 text-xs text-muted-foreground">
                {text.emptyRegistry}
              </p>
            ) : null}
            {entries?.length ? (
              <ul className="min-w-0 divide-y divide-border rounded-2xl bg-card">
                {[...entries]
                  .sort((a, b) => Number(b.id in added) - Number(a.id in added))
                  .map((entry) => {
                    const { id, title, enabled, auth, check } = entry;
                    const status = enabled ? (check?.status ?? 'unchecked') : 'disabled';
                    const stillAtProvider = discovery?.rows.some(
                      (row) => row.inRegistry?.id === id && row.sources.length > 0,
                    );
                    return (
                      <li
                        key={id}
                        className={`min-w-0 px-3 py-2 first:rounded-t-2xl last:rounded-b-2xl ${added[id] ? 'bg-status-success-background' : ''}`}
                      >
                        {deleting === id ? (
                          <div className="grid gap-2">
                            <p className="text-xs break-words">
                              {text.removeQuestion(title)}{' '}
                              {stillAtProvider ? text.providerKeepsCopy : text.onlyParleyCopy}
                            </p>
                            <div className="flex gap-2">
                              <Button
                                type="button"
                                size="xs"
                                variant="destructive"
                                disabled={busy}
                                onClick={() => {
                                  void run(async () => {
                                    const fingerprints = (discovery?.rows ?? [])
                                      .filter((row) => row.inRegistry?.id === id)
                                      .map((row) => row.fingerprint);
                                    await bridge.call('mcp.remove', { id });
                                    setDeleting(undefined);
                                    setRemoved(new Set(fingerprints));
                                    setNotice({ text: text.deleted(title) });
                                    await refresh();
                                  }, text.removeError);
                                }}
                              >
                                {text.remove}
                              </Button>
                              <Button
                                type="button"
                                size="xs"
                                variant="outline"
                                disabled={busy}
                                onClick={() => setDeleting(undefined)}
                              >
                                {text.cancel}
                              </Button>
                            </div>
                          </div>
                        ) : (
                          <div className="flex min-w-0 items-center gap-2">
                            <div className={`min-w-0 flex-1 ${enabled ? '' : 'opacity-60'}`}>
                              <div className="flex min-w-0 items-center gap-2">
                                <span className="truncate font-semibold" title={title}>
                                  {title}
                                </span>
                                {added[id] ? (
                                  <span className="shrink-0 text-xs font-medium text-status-success-text">
                                    {added[id] === 'move' ? text.moved : text.added}
                                  </span>
                                ) : null}
                              </div>
                              <p className="truncate text-xs text-muted-foreground">
                                {text.status[status]}
                                {check?.status === 'ok'
                                  ? ` · ${text.tools(check.tools)}`
                                  : ''} ·{' '}
                                {entry.origin
                                  ? text.from(label(entry.origin.provider))
                                  : text.manual}
                              </p>
                            </div>
                            {auth === 'oauth' && check?.status === 'auth-required' ? (
                              <Button
                                type="button"
                                size="xs"
                                variant="outline"
                                disabled={busy}
                                onClick={() => {
                                  void signIn(id);
                                }}
                              >
                                {text.signIn}
                              </Button>
                            ) : null}
                            <Switch
                              aria-label={text.enabledLabel(title)}
                              checked={enabled}
                              disabled={busy}
                              onCheckedChange={(enabled) => {
                                void run(async () => {
                                  await bridge.call('mcp.setEnabled', { id, enabled });
                                  await refresh();
                                }, text.enabledError);
                              }}
                            />
                            <DropdownMenu>
                              <DropdownMenuTrigger asChild>
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="icon-xs"
                                  className="size-7 shrink-0"
                                  aria-label={text.moreActions(title)}
                                  disabled={busy}
                                >
                                  <MoreHorizontal className="size-4" />
                                </Button>
                              </DropdownMenuTrigger>
                              <DropdownMenuContent align="end">
                                <DropdownMenuItem
                                  onSelect={() => {
                                    void run(async () => {
                                      await bridge.call('mcp.probe', { id });
                                      await refresh();
                                    }, text.checkError);
                                  }}
                                >
                                  {text.check}
                                </DropdownMenuItem>
                                <DropdownMenuItem
                                  onSelect={() => {
                                    setSelected(new Set());
                                    resetResult();
                                    setEditor(entry);
                                  }}
                                >
                                  {text.edit}
                                </DropdownMenuItem>
                                {auth === 'oauth' && check?.status !== 'auth-required' ? (
                                  <DropdownMenuItem
                                    onSelect={() => {
                                      void signIn(id);
                                    }}
                                  >
                                    {text.signIn}
                                  </DropdownMenuItem>
                                ) : null}
                                {backups
                                  .filter((backup) => backup.id === id)
                                  .map((backup) => (
                                    <DropdownMenuItem
                                      key={backup.backupId}
                                      onSelect={() => {
                                        void restore(backup);
                                      }}
                                    >
                                      {text.returnTo(label(backup.source.provider))}
                                    </DropdownMenuItem>
                                  ))}
                                <DropdownMenuItem
                                  onSelect={() => {
                                    resetResult();
                                    setDeleting(id);
                                  }}
                                >
                                  {text.remove}
                                </DropdownMenuItem>
                              </DropdownMenuContent>
                            </DropdownMenu>
                          </div>
                        )}
                      </li>
                    );
                  })}
              </ul>
            ) : null}
          </section>
          <section className="grid min-w-0 gap-3">
            <div>
              <h3 className="font-heading">{text.atProviders}</h3>
              <p className="text-xs text-muted-foreground">{text.providersHint}</p>
            </div>
            {discoveryError ? (
              <p role="alert" className="text-xs text-destructive">
                {text.loadDiscoveryError}
              </p>
            ) : discovery === undefined ? (
              <p className="text-xs">{text.loading}</p>
            ) : groups.length === 0 ? (
              <p className="text-xs text-muted-foreground">{text.emptyProviders}</p>
            ) : null}
            {discovery?.diagnostics.length ? (
              <p className="text-xs text-muted-foreground">{text.discoveryDiagnostic}</p>
            ) : null}
            {groups.map(({ provider, rows }) => {
              const free = rows.filter((item) => item.row.inRegistry === null && !nameTaken(item));
              const all = free.length > 0 && free.every(({ key }) => selected.has(key));
              return (
                <div key={provider.id} className="grid min-w-0 gap-1.5">
                  <div className="flex items-center gap-2">
                    <AgentIcon provider={provider.id} size={16} />
                    <strong>{label(provider.id)}</strong>
                    <span className="flex-1 text-xs text-muted-foreground">{rows.length}</span>
                    {free.length ? (
                      <Button
                        type="button"
                        size="xs"
                        variant="link"
                        disabled={busy}
                        onClick={() =>
                          setSelected((current) => {
                            const next = new Set(current);
                            for (const { key } of free) {
                              if (all) next.delete(key);
                              else next.add(key);
                            }
                            return next;
                          })
                        }
                      >
                        {all ? text.clear : text.selectAll}
                      </Button>
                    ) : null}
                  </div>
                  <ul className="min-w-0 divide-y divide-border rounded-2xl bg-card">
                    {rows.map((item) => {
                      const { row, source, key } = item;
                      const summary = connectionLabel(source.transport);
                      return (
                        <li
                          key={key}
                          className={`min-w-0 px-3 py-2 first:rounded-t-2xl last:rounded-b-2xl ${rowErrors[key] ? 'bg-destructive/10' : selected.has(key) ? 'bg-primary/10' : ''}`}
                        >
                          <label className="flex min-w-0 cursor-pointer items-center gap-2">
                            {active === key ? (
                              <LoaderCircle className="size-4 shrink-0 animate-spin" />
                            ) : row.inRegistry ? (
                              <Check
                                aria-hidden="true"
                                className="size-4 shrink-0 text-status-success-text"
                              />
                            ) : (
                              <Checkbox
                                aria-label={`${source.name} · ${label(source.provider)}`}
                                checked={selected.has(key)}
                                disabled={busy}
                                onCheckedChange={(checked) =>
                                  setSelected((current) => {
                                    const next = new Set(current);
                                    if (checked === true) next.add(key);
                                    else next.delete(key);
                                    return next;
                                  })
                                }
                              />
                            )}
                            <span className="min-w-0 flex-1">
                              <span className="block truncate font-semibold" title={source.name}>
                                {source.name}
                              </span>
                              <span
                                className="block truncate text-xs text-muted-foreground"
                                title={summary}
                              >
                                {summary}
                              </span>
                            </span>
                            {row.inRegistry ? (
                              <span className="shrink-0 text-xs text-status-success-text">
                                {text.alreadyInParley}
                              </span>
                            ) : null}
                          </label>
                          {differentName(item) ? (
                            <p className="mt-1 text-xs text-muted-foreground">
                              {text.differentConnection}
                            </p>
                          ) : null}
                          {removed.has(row.fingerprint) ? (
                            <p className="mt-1 text-xs text-muted-foreground">{text.removed}</p>
                          ) : null}
                          {rowErrors[key] ? (
                            <p role="alert" className="mt-1 text-xs text-destructive">
                              {rowErrors[key]}
                            </p>
                          ) : null}
                        </li>
                      );
                    })}
                  </ul>
                </div>
              );
            })}
          </section>
        </>
      )}
    </div>
  );
}
