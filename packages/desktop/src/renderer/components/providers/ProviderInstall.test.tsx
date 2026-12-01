import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { setAppLocale } from '../../../shared/app-locale.js';
import { S } from '../../../shared/strings.js';
import { InstallActivitySegment } from '../../shell/InstallActivitySegment.js';
import { useHostStore } from '../../store/host.js';
import { useProvidersStore, type ProviderInfo } from '../../store/providers.js';
import { useUiStore } from '../../store/ui.js';
import { createFakeBridge } from '../../test-utils/fake-bridge.js';
import { ProviderInstall } from './ProviderInstall.js';

const provider = (id: string, phase?: NonNullable<ProviderInfo['installActivity']>['phase']): ProviderInfo => ({
  id, label: id, available: false, needs: 'cli', version: null, limits: null,
  ...(phase === undefined ? {} : { installActivity: { phase } }),
});
const showCard = () => render(<ProviderInstall id="codex" name="Codex" missing onReload={async () => {}} />);
beforeEach(() => {
  useProvidersStore.setState({ providers: [] });
  useHostStore.setState({ status: { state: 'connected', hostVersion: '0.40.0', methods: [] } });
  useUiStore.getState().closeSettingsDialog();
  setAppLocale('en');
});
afterEach(() => { cleanup(); setAppLocale('en'); });

it('receives first activity while Settings is closed, restores the same card, and completes without losing the popover', async () => {
  const bridge = createFakeBridge();
  let snapshot = [provider('codex')];
  bridge.setHandler('providers.list', () => ({ providers: snapshot }));
  const stop = useProvidersStore.getState().init(bridge);
  try {
    render(<InstallActivitySegment />);
    await waitFor(() => expect(useProvidersStore.getState().loaded).toBe(true));
    expect(screen.queryByRole('button', { name: S.statusBar.installations })).toBeNull();
    snapshot = [provider('codex', 'downloading'), provider('claude', 'installing')];
    act(() => bridge.emit('providers.changed', {}));
    fireEvent.click(await screen.findByRole('button', { name: S.statusBar.installations }));
    const popover = screen.getByRole('dialog', { name: S.statusBar.installations });
    expect(within(popover).getByText('Downloading installer')).toBeTruthy();
    expect(within(popover).getByText('Running installer')).toBeTruthy();
    fireEvent.click(popover.querySelector('[data-install-provider="codex"]')!);
    expect(useUiStore.getState().settingsProvider).toBe('codex');
    const card = showCard();
    expect(card.container.querySelector('[data-install-running]')).not.toBeNull();
    expect(screen.queryByRole('button', { name: 'Install…' })).toBeNull();
    card.unmount();
    act(() => useUiStore.getState().closeSettingsDialog());
    fireEvent.click(screen.getByRole('button', { name: S.statusBar.installations }));
    snapshot = [provider('codex', 'succeeded'), provider('claude', 'failed')];
    act(() => bridge.emit('providers.changed', {}));
    await screen.findByText('CLI installed');
    expect(screen.getByRole('dialog', { name: S.statusBar.installations })).toBeTruthy();
    expect(document.querySelector('[data-install-activity] .animate-spin')).toBeNull();
    fireEvent.keyDown(screen.getByRole('dialog', { name: S.statusBar.installations }), { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('button', { name: S.statusBar.installations })).toBeNull());
    act(() => useProvidersStore.setState({ providers: [provider('codex', 'succeeded'), provider('claude', 'installing')] }));
    expect(screen.getByRole('button', { name: S.statusBar.installations }).textContent).toContain('1');
    fireEvent.click(screen.getByRole('button', { name: S.statusBar.installations }));
    expect(document.querySelectorAll('[data-install-provider]')).toHaveLength(1);
    cleanup();
    const remount = showCard();
    expect(remount.container.querySelector('[data-install-result="ok"]')).not.toBeNull();
    act(() => useProvidersStore.setState({ providers: [provider('codex', 'failed')] }));
    expect(remount.container.querySelector('[data-install-result="failed"]')).not.toBeNull();
    expect(screen.getByRole('button', { name: 'Install…' })).toBeTruthy();
  } finally { stop(); }
});

it('keeps a local request running while the previous failed snapshot is replaced, then uses host busy progress', async () => {
  const bridge = createFakeBridge();
  window.parley = bridge;
  let finish!: (value: { state: 'busy' }) => void;
  bridge.setHandler('providers.install', () => new Promise((resolve) => { finish = resolve; }));
  useProvidersStore.setState({ providers: [provider('codex', 'failed')] });
  showCard();
  fireEvent.click(screen.getByRole('button', { name: 'Install…' }));
  fireEvent.click(screen.getByRole('button', { name: 'Install', exact: true }));
  expect(screen.queryByRole('button', { name: 'Install…' })).toBeNull();
  act(() => useProvidersStore.setState({ providers: [provider('codex', 'verifying')] }));
  await act(async () => { finish({ state: 'busy' }); });
  expect(screen.queryByRole('button', { name: 'Install…' })).toBeNull();
  expect(screen.getByText('Checking CLI')).toBeTruthy();
  expect(bridge.calls.filter((call) => call.method === 'providers.install')).toHaveLength(1);
});

it('supports old hosts, disconnected snapshots, RU labels and reduced motion', () => {
  const card = showCard();
  expect(screen.getByRole('button', { name: 'Install…' })).toBeTruthy();
  card.unmount();
  setAppLocale('ru');
  useProvidersStore.setState({ providers: [provider('codex', 'verifying')] });
  const view = render(<><InstallActivitySegment /><ProviderInstall id="codex" name="Codex" missing onReload={vi.fn()} /></>);
  expect(screen.getByRole('button', { name: 'Установка CLI' })).toBeTruthy();
  expect(screen.getByText('Проверка CLI')).toBeTruthy();
  expect(view.container.querySelector('[data-install-activity] svg')?.classList.contains('motion-reduce:animate-none')).toBe(true);
  act(() => useHostStore.setState({ status: { state: 'disconnected', reason: 'closed' } }));
  expect(view.container.querySelector('[data-install-running]')).toBeNull();
});
