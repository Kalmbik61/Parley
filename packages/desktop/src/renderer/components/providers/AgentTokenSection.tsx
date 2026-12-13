/**
 * Settings → Providers → Claude: токен `claude setup-token` для агентов, которые работают в отдельной копии (задача 12.11 плана
 * agents v2). Parley команду не запускает: человек копирует её в свой терминал. Токен уходит хосту и в окне не остаётся, обратно
 * приходит только время подключения.
 */
import { useId, useState } from 'react';
import type { Result } from '@parley/protocol';
import { S } from '../../../shared/strings.js';
import { hostMethods } from '../../lib/capabilities.js';
import { useHostStore } from '../../store/host.js';
import { Button } from '../../ui/button.js';
import { Input } from '../../ui/input.js';

const COMMAND = 'claude setup-token';

export function AgentTokenSection({ provider, onReload }: {
  provider: Result<'providers.list'>['providers'][number];
  onReload: () => Promise<void>;
}): JSX.Element | null {
  const methods = hostMethods(useHostStore((state) => state.status));
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputId = useId();
  if (provider.agentToken === undefined || !methods.has('providers.setAgentToken')) return null;
  const text = S.providerCard.agentToken;
  const savedAt = provider.agentToken?.savedAt ?? null;

  /** Ошибка — только своими словами: ответ хоста или текст сбоя в окно не попадают. */
  const run = async (failed: string, task: () => Promise<string | null>): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      setError(await task());
    } catch {
      setError(failed);
    } finally {
      setBusy(false);
    }
  };
  const connect = (): Promise<void> => run(text.saveFailed, async () => {
    const answer = await window.parley.call('providers.setAgentToken', { provider: 'claude', token });
    if (!answer.ok) return text.problem[answer.problem];
    setToken('');
    await onReload();
    return null;
  });
  const remove = (): Promise<void> => run(text.removeFailed, async () => {
    await window.parley.call('providers.clearAgentToken', { provider: 'claude' });
    await onReload();
    return null;
  });
  const copy = (): Promise<void> => run(text.copyFailed, async () => {
    await navigator.clipboard.writeText(COMMAND);
    setCopied(true);
    return null;
  });

  return (
    <section className="space-y-3 border-t border-border pt-4 text-sm text-foreground" aria-label={text.title} data-agent-token={savedAt === null ? 'off' : 'on'}>
      <div className="flex flex-wrap items-baseline gap-x-2">
        <h3 className="font-heading">{text.title}</h3>
        <span role="status" className="ml-auto text-xs text-muted-foreground">{savedAt === null ? text.off : text.on(savedAt)}</span>
      </div>
      <p className="text-xs text-muted-foreground">{text.about}</p>
      <div className="space-y-2">
        <p className="text-xs">{text.step}</p>
        <div className="flex flex-wrap items-center gap-2">
          <code className="min-w-0 flex-1 break-all rounded-lg bg-muted p-2 text-xs">{COMMAND}</code>
          <Button type="button" size="xs" variant="outline" disabled={busy} onClick={() => void copy()}>
            {copied ? S.providerCard.copied : S.providerCard.copyCommand}
          </Button>
        </div>
      </div>
      <p className="text-xs text-muted-foreground">{text.access}</p>
      <form className="space-y-2" onSubmit={(event) => { event.preventDefault(); if (!busy && token.trim() !== '') void connect(); }}>
        <label className="block text-xs" htmlFor={inputId}>{text.label}</label>
        <Input id={inputId} type="password" autoComplete="off" spellCheck={false} value={token} disabled={busy} onChange={(event) => setToken(event.target.value)} />
        <div className="flex flex-wrap gap-2">
          <Button type="submit" size="sm" disabled={busy || token.trim() === ''}>{savedAt === null ? text.connect : S.providerCard.replace}</Button>
          {savedAt === null ? null : (
            <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void remove()}>{S.providerCard.remove}</Button>
          )}
        </div>
      </form>
      {error === null ? null : <p role="alert" className="text-xs text-destructive">{error}</p>}
      <p className="text-xs text-muted-foreground">{text.revoke}</p>
    </section>
  );
}
