import { useState } from 'react';
import type { Result } from '@parley/protocol';
import { S } from '../../../shared/strings.js';
import { useProvidersStore } from '../../store/providers.js';
import { Button } from '../../ui/button.js';
import { SignInTerminal } from './SignInTerminal.js';

type GrokAuth = NonNullable<Result<'providers.list'>['providers'][number]['grokAuth']>;

export function GrokSignIn({ auth, onReload }: { auth: GrokAuth; onReload: () => Promise<void> }): JSX.Element | null {
  const shared = useProvidersStore((state) => state.providers.find((provider) => provider.id === 'grok')?.grokAuth);
  const result = useProvidersStore((state) => state.signInResult.grok);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { signingIn, signedIn, cachedLogin } = shared ?? auth;

  const start = async (): Promise<void> => {
    setPending(true);
    setError(null);
    useProvidersStore.getState().beginSignIn('grok');
    try {
      await window.parley.call('providers.signIn', { provider: 'grok' });
    } catch {
      setError(S.accounts.signInStartFailed);
      useProvidersStore.setState((state) => ({
        providers: state.providers.map((provider) => provider.grokAuth === undefined ? provider
          : { ...provider, grokAuth: { ...provider.grokAuth, signingIn: false } }),
      }));
    } finally {
      setPending(false);
      void onReload().catch(() => {});
    }
  };
  const cancel = async (): Promise<void> => {
    try {
      await window.parley.call('providers.cancelSignIn', { provider: 'grok' });
    } catch {
      void onReload().catch(() => {});
    }
  };

  if (signedIn === true && !signingIn) return null;
  const message = result !== undefined && result.exitCode >= 128 ? S.providerCard.grok.canceled
    : result !== undefined && result.exitCode !== 0 ? S.accounts.signInFailed
    : signedIn === false ? S.providerCard.grok.required
    : cachedLogin === true ? S.providerCard.grok.cachedLogin : S.providerCard.grok.unverified;
  return (
    <div className="space-y-2" data-grok-auth={signedIn === null ? 'unverified' : 'sign-in'}>
      {signingIn ? (
        <>
          <Button type="button" size="sm" variant="outline" disabled={pending} onClick={() => void cancel()}>{S.accounts.cancel}</Button>
          <SignInTerminal provider="grok" running={!pending} />
        </>
      ) : (
        <>
          <p role="status" className="text-xs text-muted-foreground">{message}</p>
          <Button type="button" size="sm" variant="outline" disabled={pending} onClick={() => void start()}>{S.providerCard.grok.signIn}</Button>
        </>
      )}
      {error === null ? null : <p role="alert" className="text-xs text-destructive">{error}</p>}
    </div>
  );
}
