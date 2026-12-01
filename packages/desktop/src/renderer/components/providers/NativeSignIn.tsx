import { useState } from 'react';
import { S } from '../../../shared/strings.js';
import { useHostStore } from '../../store/host.js';
import { useProvidersStore } from '../../store/providers.js';
import { Button } from '../../ui/button.js';
import { SignInTerminal } from './SignInTerminal.js';

/** Built-in CLI login uses the host-owned PTY, never a work session. */
export function NativeSignIn({ provider, running, onReload }: {
  provider: string;
  running: boolean;
  onReload: () => Promise<void>;
}): JSX.Element {
  const sharedRunning = useProvidersStore((state) => state.providers.find((row) => row.id === provider)?.nativeSignIn?.signingIn);
  const result = useProvidersStore((state) => state.signInResult[provider]);
  const [runs, setRuns] = useState(0);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const connections = useHostStore((state) => state.connections);
  const active = sharedRunning ?? running;
  const start = async (): Promise<void> => {
    setPending(true);
    setFailed(false);
    setRuns((value) => value + 1);
    useProvidersStore.getState().beginSignIn(provider);
    try {
      await window.parley.call('providers.signIn', { provider });
    } catch {
      if (useHostStore.getState().connections !== connections) return;
      setFailed(true);
      useProvidersStore.getState().failSignIn(provider);
    } finally {
      if (useHostStore.getState().connections === connections) {
        setPending(false);
        void onReload().catch(() => {});
      }
    }
  };
  const cancel = async (): Promise<void> => {
    setFailed(false);
    try {
      await window.parley.call('providers.cancelSignIn', { provider });
    } catch {
      if (useHostStore.getState().connections !== connections) return;
      setFailed(true);
      void onReload().catch(() => {});
    }
  };
  return (
    <div className="space-y-2">
      {provider === 'qwen' || provider === 'opencode' ? (
        <p className="text-xs text-muted-foreground">{S.providerCard.nativeLogin[provider]}</p>
      ) : null}
      <Button type="button" size="sm" variant="outline" disabled={pending}
        onClick={() => void (active ? cancel() : start())}>
        {active ? S.accounts.cancel : S.accounts.signIn}
      </Button>
      {active || pending ? (
        <SignInTerminal key={runs} provider={provider} running={active && !pending} />
      ) : null}
      {failed ? <p role="alert" className="text-xs text-destructive">{S.accounts.signInStartFailed}</p> : null}
      {!active && result !== undefined ? (
        <p role="status" className="text-xs">
          {result.exitCode !== 0 || result.signedIn === false ? S.accounts.signInFailed
            : result.signedIn === true ? S.accounts.signInDone : S.providerCard.nativeLogin.unverified}
        </p>
      ) : null}
    </div>
  );
}
