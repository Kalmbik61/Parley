import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { S } from '../../../shared/strings.js';
import { createFakeBridge } from '../../test-utils/fake-bridge.js';
import { useHostStore } from '../../store/host.js';
import { useProvidersStore } from '../../store/providers.js';
import { NativeSignIn } from './NativeSignIn.js';

vi.mock('./SignInTerminal.js', () => ({
  SignInTerminal: ({ running }: { running: boolean }) => <div data-testid="terminal" data-running={running} />,
}));
let bridge: ReturnType<typeof createFakeBridge>;
beforeEach(() => {
  bridge = createFakeBridge();
  window.parley = bridge;
  useProvidersStore.setState({ providers: [{ id: 'codex', label: 'Codex', available: true, needs: null,
    version: '1', limits: null, nativeSignIn: { signingIn: false } }], signInOutput: {}, signInResult: {} });
});
afterEach(cleanup);

it('waits for readiness, cancels, clears old results and retries after exit', async () => {
  let ready!: () => void;
  bridge.setHandler('providers.signIn', () => new Promise((resolve) => { ready = () => resolve({ ok: true }); }));
  bridge.setHandler('providers.cancelSignIn', () => ({ ok: true }));
  bridge.setHandler('providers.list', () => ({ providers: useProvidersStore.getState().providers }));
  const stop = useProvidersStore.getState().init(bridge);
  await useProvidersStore.getState().reload();
  useProvidersStore.setState({ signInOutput: { codex: 'old code' }, signInResult: { codex: { exitCode: 0, signedIn: true } } });
  const view = render(<NativeSignIn provider="codex" running={false} onReload={async () => {}} />);
  fireEvent.click(screen.getByText(S.accounts.signIn));
  expect(useProvidersStore.getState().signInOutput.codex).toBeUndefined();
  expect(useProvidersStore.getState().signInResult.codex).toBeUndefined();
  expect(screen.getByTestId('terminal').getAttribute('data-running')).toBe('false');
  expect((screen.getByText(S.accounts.cancel) as HTMLButtonElement).disabled).toBe(true);
  ready();
  await waitFor(() => expect(screen.getByTestId('terminal').getAttribute('data-running')).toBe('true'));
  fireEvent.click(screen.getByText(S.accounts.cancel));
  await waitFor(() => expect(bridge.calls.some((c) => c.method === 'providers.cancelSignIn')).toBe(true));
  bridge.emit('providers.signInOutput', { provider: 'codex', data: 'temporary code' });
  bridge.emit('providers.signInExit', { provider: 'codex', exitCode: 0, signedIn: null });
  await waitFor(() => expect(screen.getByText(S.providerCard.nativeLogin.unverified)).toBeTruthy());
  expect(screen.queryByText(S.accounts.signInDone)).toBeNull();
  expect(useProvidersStore.getState().signInOutput.codex).toBeUndefined();
  expect(screen.queryByTestId('terminal')).toBeNull();
  view.unmount();
  stop();
  expect(useProvidersStore.getState().signInResult).toEqual({});
});

it('releases optimism when launch fails', async () => {
  bridge.setHandler('providers.signIn', () => { throw new Error('fixture'); });
  render(<NativeSignIn provider="codex" running={false} onReload={async () => {}} />);
  fireEvent.click(screen.getByText(S.accounts.signIn));
  await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
  expect(useProvidersStore.getState().providers[0]?.nativeSignIn?.signingIn).toBe(false);
  fireEvent.click(screen.getByText(S.accounts.signIn));
  await waitFor(() => expect(bridge.calls.filter((c) => c.method === 'providers.signIn')).toHaveLength(2));
});

it('ignores a launch rejection from a previous host connection', async () => {
  let reject!: (error: Error) => void;
  bridge.setHandler('providers.signIn', () => new Promise((_resolve, no) => { reject = no; }));
  const view = render(<NativeSignIn provider="codex" running={false} onReload={async () => {}} />);
  fireEvent.click(screen.getByText(S.accounts.signIn));
  view.unmount();
  useHostStore.setState({ connections: useHostStore.getState().connections + 1 });
  // A subsequent host/process owns the shared state now.
  useProvidersStore.getState().beginSignIn('codex');
  await act(async () => { reject(new Error('old request')); });
  expect(useProvidersStore.getState().providers[0]?.nativeSignIn?.signingIn).toBe(true);
});


it.each([
  { exitCode: 129, signedIn: true, message: () => S.accounts.signInFailed },
  { exitCode: 0, signedIn: true, message: () => S.accounts.signInDone },
  { exitCode: 0, signedIn: null, message: () => S.providerCard.nativeLogin.unverified },
])('shows the login outcome for exit $exitCode with account state $signedIn', ({ exitCode, signedIn, message }) => {
  useProvidersStore.setState({ providers: [], signInOutput: {}, signInResult: { codex: { exitCode, signedIn } } });
  render(<NativeSignIn provider="codex" running={false} onReload={async () => {}} />);
  expect(screen.getByRole('status').textContent).toBe(message());
});
