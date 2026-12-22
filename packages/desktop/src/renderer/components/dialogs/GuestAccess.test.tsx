import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setAppLocale } from '../../../shared/app-locale.js';
import { encodeIpcError } from '../../../shared/ipc-error.js';
import type { RelaySetupCalls } from '../../../shared/relay-setup-types.js';
import { useWorksStore } from '../../store/works.js';
import { useHostStore } from '../../store/host.js';
import { useUiStore } from '../../store/ui.js';
import { installRadixSelectPolyfills, chooseOption } from '../../test-utils/radix-select.js';
import { createFakeBridge } from '../../test-utils/fake-bridge.js';
import { makeSession, makeWork } from '../../test-utils/work-fixtures.js';
import { GuestAccessBar, GuestCreateDialog } from './GuestAccess.js';

installRadixSelectPolyfills();

const ref = { projectPath: '/tmp/synthetic-project', workId: 'w-test', sessionId: 's-test' };
const issued = { admissionId: 'a-test', generation: 1, expiresAt: Date.now() + 3600000, url: 'https://guest.example.test/#synthetic-secret' };
const status = { state: 'prepared' as const, result: { state: 'none' as const }, continuation: { available: true } };
const remoteReady = { enabled: true, process: 'running' as const, error: null, status: { running: true, host: 'online' as const, relay: 'connected' as const, relayUrl: 'relay.example.test', devices: 0, version: 'test' } };
let guest: ReturnType<typeof guestApi>;
function guestApi() {
  return {
    availability: vi.fn().mockResolvedValue({ available: true }),
    create: vi.fn().mockResolvedValue({ ref }),
    status: vi.fn().mockResolvedValue(status),
    resume: vi.fn().mockResolvedValue({ ref }),
    finish: vi.fn().mockResolvedValue({ ...status, state: 'closed', result: { state: 'published', branch: 'guest/synthetic-result' } }),
    invite: vi.fn().mockResolvedValue(issued), replace: vi.fn().mockResolvedValue({ ...issued, generation: 2 }),
    inviteStatus: vi.fn().mockResolvedValue({ state: 'none' }),
    revoke: vi.fn().mockResolvedValue({ ok: true }), request: vi.fn(),
  };
}
beforeEach(() => {
  setAppLocale('en');
  guest = guestApi();
  const bridge = Object.assign(createFakeBridge(), { guest });
  bridge.setRemoteHandler('state', () => remoteReady);
  window.parley = bridge;
  useHostStore.setState({ status: { state: 'connected', hostVersion: 'test', methods: [] }, connections: 1 });
  useWorksStore.setState({ entries: [makeWork(ref.workId, { projectPath: ref.projectPath, sessions: [makeSession(ref.sessionId, 'Synthetic guest', { guest: { state: 'prepared' }, guestLaunch: { version: 1, copyId: 'copy-test', base: 'a'.repeat(40) }, role: { source: 'builtin', name: 'executor' } })] })] });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); setAppLocale('en'); });

it('uses the owner status immediately without a second status polling loop', async () => {
  vi.useFakeTimers();
  const onStatusChange = vi.fn();
  const rendered = render(<GuestAccessBar sessionRef={ref} ownerStatus={status} onStatusChange={onStatusChange} />);
  await act(async () => {});
  expect(screen.getByRole('button', { name: 'Issue invitation' })).toBeTruthy();
  expect(guest.status).not.toHaveBeenCalled();
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  expect(guest.status).not.toHaveBeenCalled();
  expect(guest.inviteStatus).toHaveBeenCalledTimes(2);
  rendered.rerender(<GuestAccessBar sessionRef={ref} ownerStatus={{ ...status, state: 'shared', presence: 'connected' }} onStatusChange={onStatusChange} />);
  expect(screen.getByText('Connected')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Issue invitation' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Finish' }));
  await act(async () => {});
  expect(onStatusChange).toHaveBeenCalledWith(expect.objectContaining({ state: 'closed', result: { state: 'published', branch: 'guest/synthetic-result' } }));
});

it.each(['resolve', 'reject'])('does not send a late manual status read back over a newer owner phase (%s)', async outcome => {
  const onStatusChange = vi.fn();
  const rendered = render(<GuestAccessBar sessionRef={ref} ownerStatus={status} onStatusChange={onStatusChange} />);
  await screen.findByRole('button', { name: 'Issue invitation' });
  let complete!: (value: typeof status) => void;
  let fail!: (error: Error) => void;
  guest.status.mockImplementationOnce(() => new Promise((resolve, reject) => { complete = resolve; fail = reject; }));
  fireEvent.click(screen.getByRole('button', { name: 'Refresh status' }));
  rendered.rerender(<GuestAccessBar sessionRef={ref} ownerStatus={{ ...status, state: 'shared', presence: 'connected' }} onStatusChange={onStatusChange} />);
  await act(async () => { if (outcome === 'resolve') complete(status); else fail(new Error('synthetic stale read')); });
  expect(screen.getByText('Connected')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Issue invitation' })).toBeNull();
  expect(onStatusChange).not.toHaveBeenCalled();
});

it('hides unused-link replacement as soon as the owner phase is shared', async () => {
  guest.inviteStatus.mockResolvedValue({ ...issued, routeId: 'r-test', webOrigin: 'https://guest.example.test', guestName: 'Synthetic', state: 'invited' });
  const onStatusChange = vi.fn();
  const rendered = render(<GuestAccessBar sessionRef={ref} ownerStatus={{ ...status, state: 'issued' }} onStatusChange={onStatusChange} />);
  await screen.findByRole('button', { name: 'Replace unused link' });
  rendered.rerender(<GuestAccessBar sessionRef={ref} ownerStatus={{ ...status, state: 'shared', presence: 'connected' }} onStatusChange={onStatusChange} />);
  expect(screen.queryByRole('button', { name: 'Replace unused link' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Finish' }).textContent).toBe('Finish');
});

it.each(['en', 'ru'] as const)('keeps %s access controls compact with optional details and visible warnings', async locale => {
  setAppLocale(locale);
  const ru = locale === 'ru';
  render(<GuestAccessBar sessionRef={ref} />);
  const bar = screen.getByRole('region', { name: ru ? 'Гостевая сессия' : 'Guest session' });
  await within(bar).findByText(ru ? 'Подготовка' : 'Preparation');
  const details = within(bar).getByText(ru ? 'Подробности сессии' : 'Session details').closest('details')!;
  expect(details).not.toBeNull();
  expect(details.open).toBe(false);
  expect(details.textContent).toContain('builtin:executor');
  expect(details.textContent).toContain('a'.repeat(40));
  expect(within(bar).getByText(ru ? 'Подготовка приватна. Общая переписка начинается после входа гостя.' : 'Preparation is private. The shared conversation begins when the guest enters.').closest('details')).toBeNull();
  expect(within(bar).getByText(/Getting the result closes|Получение результата сначала/).closest('details')).toBe(details);
  expect(within(bar).getByRole('button', { name: ru ? 'Завершить' : 'Finish', description: /Getting the result closes|Получение результата сначала/ })).toBeTruthy();
  for (const name of ru ? ['Закрыть доступ всем', 'Обновить статус'] : ['Close access for everyone', 'Refresh status']) {
    const button = within(bar).getByRole('button', { name });
    expect(button.title).toBe(name);
    expect(button.querySelector('svg')).not.toBeNull();
    expect(button.textContent).toBe('');
  }
  fireEvent.click(details.querySelector('summary')!);
  expect(within(bar).getByRole('button', { name: ru ? 'Выдать приглашение' : 'Issue invitation' })).toBeTruthy();
});

it('issues through the private API and forgets the URL when the copy window closes', async () => {
  const persist = vi.fn();
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: persist });
  vi.stubGlobal('sessionStorage', { getItem: () => null, setItem: persist });
  const copy = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: copy } });
  render(<GuestAccessBar sessionRef={ref} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Issue invitation' }));
  fireEvent.change(screen.getByLabelText('Guest name'), { target: { value: 'Synthetic guest' } });
  fireEvent.change(screen.getByLabelText('Guest connection address (HTTPS)'), { target: { value: 'https://guest.example.test' } });
  fireEvent.click(screen.getByRole('button', { name: 'Issue link' }));
  await waitFor(() => expect(guest.invite).toHaveBeenCalledWith(expect.objectContaining({ ref, guestName: 'Synthetic guest', webOrigin: 'https://guest.example.test', expiresAt: expect.any(Number) })));
  expect(screen.getByLabelText('Invitation link')).toHaveProperty('value', issued.url);
  expect(screen.getByRole('button', { name: 'Copy link' }).textContent).toBe('');
  expect(screen.getByRole('button', { name: 'Copy link' }).title).toBe('Copy link');
  fireEvent.click(screen.getByRole('button', { name: 'Copy link' }));
  await waitFor(() => expect(copy).toHaveBeenCalledWith(issued.url));
  fireEvent.click(screen.getByRole('button', { name: 'Forget link' }));
  await waitFor(() => expect(screen.queryByDisplayValue(issued.url)).toBeNull());
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Issue invitation' })));
  expect(persist).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});

it('keeps result and privacy visible after access is revoked, without closing the agent', async () => {
  guest.status.mockResolvedValue({ ...status, state: 'shared' });
  guest.inviteStatus.mockResolvedValue({ ...issued, url: undefined, routeId: 'r-test', webOrigin: 'https://guest.example.test', guestName: 'Synthetic guest', state: 'active' });
  render(<GuestAccessBar sessionRef={ref} />);
  expect(await screen.findByText('Shared conversation')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Replace unused link' })).toBeNull();
  guest.status.mockResolvedValue({ ...status, state: 'revoked' });
  guest.inviteStatus.mockResolvedValue({ state: 'none' });
  fireEvent.click(screen.getByRole('button', { name: 'Close access for everyone' }));
  await waitFor(() => expect(guest.revoke).toHaveBeenCalledWith({ ref }));
  expect(await screen.findByText('Access closed')).toBeTruthy();
  expect(screen.getByText('Access has ended. Input is disabled. Shared history stays on this Mac.')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Finish' }));
  expect((await screen.findByText('guest/synthetic-result')).closest('details')).toBeNull();
  expect(guest.finish).toHaveBeenCalledWith({ ref });
});

it('does not display or log raw errors containing invitation credentials', async () => {
  guest.status.mockRejectedValue(encodeIpcError({ code: 'unavailable', message: issued.url }));
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  render(<GuestAccessBar sessionRef={ref} />);
  expect(await screen.findByRole('alert')).toBeTruthy();
  expect(document.body.textContent).not.toContain('synthetic-secret');
  expect(warn).not.toHaveBeenCalled();
});

it('localizes the controls and supports keyboard dismissal without retaining a late URL', async () => {
  setAppLocale('ru');
  let complete!: (value: typeof issued) => void;
  guest.invite.mockImplementation(() => new Promise(resolve => { complete = resolve; }));
  render(<GuestAccessBar sessionRef={ref} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Выдать приглашение' }));
  fireEvent.change(screen.getByLabelText('Имя гостя'), { target: { value: 'Гость' } });
  fireEvent.change(screen.getByLabelText('Адрес подключения гостя (HTTPS)'), { target: { value: 'https://guest.example.test' } });
  fireEvent.click(screen.getByRole('button', { name: 'Выдать ссылку' }));
  await waitFor(() => expect(guest.invite).toHaveBeenCalled());
  fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape', code: 'Escape' });
  await act(async () => { complete(issued); });
  expect(screen.queryByDisplayValue(issued.url)).toBeNull();
});

it('distinguishes a connected guest from shared access and a disconnected guest', async () => {
  guest.status.mockResolvedValue({ ...status, state: 'shared', presence: 'connected' });
  const { rerender } = render(<GuestAccessBar sessionRef={ref} />);
  expect(await screen.findByText('Connected')).toBeTruthy();
  guest.status.mockResolvedValue({ ...status, state: 'shared', presence: 'disconnected' });
  fireEvent.click(screen.getByRole('button', { name: 'Refresh status' }));
  expect(await screen.findByText('Connection lost')).toBeTruthy();
  guest.status.mockResolvedValue({ ...status, state: 'shared' });
  rerender(<GuestAccessBar sessionRef={ref} />);
  fireEvent.click(screen.getByRole('button', { name: 'Refresh status' }));
  expect(await screen.findByText('Shared conversation')).toBeTruthy();
  expect(screen.queryByText('Connected')).toBeNull();
});

it('does not claim a live guest connection after a status read fails', async () => {
  guest.status.mockResolvedValue({ ...status, state: 'shared', presence: 'connected' });
  render(<GuestAccessBar sessionRef={ref} />);
  expect(await screen.findByText('Connected')).toBeTruthy();
  guest.status.mockRejectedValue(new Error('synthetic offline'));
  fireEvent.click(screen.getByRole('button', { name: 'Refresh status' }));
  expect(await screen.findByRole('alert')).toBeTruthy();
  expect(screen.queryByText('Connected')).toBeNull();
});

it.each([false, true])('wraps guest provider choices, keeps rights visible and actions outside the scrolling form (readOnly=%s)', async readOnly => {
  const bridge = Object.assign(createFakeBridge(), { guest });
  window.parley = bridge;
  bridge.setRemoteHandler('state', () => remoteReady);
  const providers = ['claude', 'codex', 'glm', 'qwen', 'opencode', 'grok', 'kimi'];
  bridge.setHandler('providers.list', () => ({ providers: providers.map(id => ({ id, label: `Synthetic ${id}`, available: true })) }));
  const roleName = 'Synthetic role with a long name for a narrow guest dialog';
  bridge.setHandler('roles.list', () => ({ roles: [{ id: 'parley:long-role', name: roleName, description: '', source: 'parley', provider: 'claude', model: null, effort: null, readOnly }], partial: false, diagnostics: [] }));
  guest.availability.mockResolvedValue({ available: true, baseCommit: 'b'.repeat(40) });
  render(<GuestCreateDialog bridge={bridge} work={{ projectPath: ref.projectPath, workId: ref.workId }} onOpenChange={() => {}} />);
  await screen.findByText('b'.repeat(40));
  const group = screen.getByRole('radiogroup');
  expect(within(group).getAllByRole('radio')).toHaveLength(providers.length);
  // JSDOM has no layout: guard wrapping rules and the scroll/action boundary.
  expect(group.classList.contains('flex-wrap')).toBe(true);
  expect(group.classList.contains('min-w-0')).toBe(true);
  const role = screen.getByRole('combobox', { name: 'Role' });
  expect(role.classList.contains('max-w-full')).toBe(true);
  expect(role.classList.contains('[&>span]:whitespace-normal')).toBe(true);
  await chooseOption(screen.getByRole('combobox', { name: 'Role' }), new RegExp(roleName));
  expect(screen.getByRole('combobox', { name: 'Role' }).textContent).toContain(roleName);
  const details = (await screen.findByText('b'.repeat(40))).closest('details')!;
  expect(details).not.toBeNull();
  expect(details.open).toBe(false);
  const rights = screen.getByText(/Effective role:/);
  expect(rights.closest('details')).toBeNull();
  expect(rights.textContent).toContain(roleName);
  expect(rights.textContent).toContain(readOnly ? 'Read only' : 'Edits follow the selected role');
  fireEvent.click(within(details).getByText('Session details'));
  expect(details.open).toBe(true);
  expect(details.textContent).not.toContain(roleName);
  const form = screen.getByLabelText('Session name').closest('form')!;
  const prepare = screen.getByRole('button', { name: 'Prepare session' }) as HTMLButtonElement;
  expect(form.classList.contains('min-w-0')).toBe(true);
  expect(prepare.closest('form')).toBeNull();
  expect(prepare.form).toBe(form);
  expect(screen.getByRole('button', { name: 'Cancel' }).closest('form')).toBeNull();
});

it('uses one standard agent row, the actual copy base, and rechecks availability before creating', async () => {
  const bridge = Object.assign(createFakeBridge(), { guest });
  window.parley = bridge;
  bridge.setRemoteHandler('state', () => remoteReady);
  bridge.setHandler('providers.list', () => ({ providers: [{ id: 'claude', label: 'Claude', available: true }] }));
  bridge.setHandler('roles.list', () => ({ roles: [{ id: 'builtin:executor', name: 'Executor', description: 'Synthetic role', source: 'builtin', provider: 'claude', model: null, effort: null, readOnly: false }], partial: false, diagnostics: [] }));
  guest.availability.mockResolvedValue({ available: true, baseCommit: 'b'.repeat(40) });
  render(<GuestCreateDialog bridge={bridge} work={{ projectPath: ref.projectPath, workId: ref.workId }} onOpenChange={() => {}} />);
  expect(await screen.findByText('b'.repeat(40))).toBeTruthy();
  expect(screen.queryByText(/^The starting origin is included automatically/)).toBeNull();
  expect(screen.queryByRole('button', { name: 'Add agent' })).toBeNull();
  await chooseOption(screen.getByRole('combobox', { name: 'Role' }), /^Executor/);
  fireEvent.change(screen.getByLabelText('Private preparation prompt'), { target: { value: 'Synthetic preparation' } });
  await waitFor(() => expect((screen.getByRole('button', { name: 'Prepare session' }) as HTMLButtonElement).disabled).toBe(false));
  guest.availability.mockResolvedValue({ available: false, reason: 'Synthetic adapter unavailable' });
  fireEvent.click(screen.getByRole('button', { name: 'Prepare session' }));
  expect(await screen.findByText('Synthetic adapter unavailable')).toBeTruthy();
  expect(guest.create).not.toHaveBeenCalled();
  guest.availability.mockResolvedValue({ available: true, baseCommit: 'b'.repeat(40) });
  fireEvent(window, new Event('focus'));
  await waitFor(() => expect((screen.getByRole('button', { name: 'Prepare session' }) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(screen.getByRole('button', { name: 'Prepare session' }));
  await waitFor(() => expect(guest.create).toHaveBeenCalledWith({ projectPath: ref.projectPath, workId: ref.workId, provider: 'claude', role: { source: 'builtin', name: 'executor' }, label: '', prompt: 'Synthetic preparation' }));
});

function setupCreate(): ReturnType<typeof createFakeBridge> {
  const bridge = Object.assign(createFakeBridge(), { guest });
  window.parley = bridge;
  bridge.setRemoteHandler('state', () => remoteReady);
  bridge.setHandler('providers.list', () => ({ providers: [{ id: 'claude', label: 'Claude', available: true }] }));
  bridge.setHandler('roles.list', () => ({ roles: [], partial: false, diagnostics: [] }));
  return bridge;
}

it('sends mode "here" only when the owner picks it, and shows the warning with the folder', async () => {
  const bridge = setupCreate();
  guest.availability.mockResolvedValue({ available: true, baseCommit: 'b'.repeat(40) });
  render(<GuestCreateDialog bridge={bridge} work={{ projectPath: ref.projectPath, workId: ref.workId }} onOpenChange={() => {}} />);
  expect(await screen.findByText('b'.repeat(40))).toBeTruthy();
  expect((screen.getByRole('radio', { name: 'In a copy' }) as HTMLInputElement).checked).toBe(true);
  expect(screen.queryByText(/reads and changes the real files/)).toBeNull();
  fireEvent.click(screen.getByRole('radio', { name: 'Right here, without a copy' }));
  expect((await screen.findByText(/reads and changes the real files/)).textContent).toContain(ref.projectPath);
  await waitFor(() => expect(guest.availability).toHaveBeenLastCalledWith(expect.objectContaining({ mode: 'here' })));
  await waitFor(() => expect((screen.getByRole('button', { name: 'Prepare session' }) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(screen.getByRole('button', { name: 'Prepare session' }));
  await waitFor(() => expect(guest.create).toHaveBeenCalledWith(expect.objectContaining({ mode: 'here' })));
});

it('disables "In a copy" with the host reason and defaults to "here" when a copy is unavailable', async () => {
  const bridge = setupCreate();
  guest.availability.mockImplementation(async (input: { mode?: string }) => input.mode === 'here' ? { available: true } : { available: false, reason: 'Synthetic: not a git folder' });
  render(<GuestCreateDialog bridge={bridge} work={{ projectPath: ref.projectPath, workId: ref.workId }} onOpenChange={() => {}} />);
  expect(await screen.findByText('Synthetic: not a git folder')).toBeTruthy();
  expect((screen.getByRole('radio', { name: 'In a copy' }) as HTMLInputElement).disabled).toBe(true);
  expect((screen.getByRole('radio', { name: 'Right here, without a copy' }) as HTMLInputElement).checked).toBe(true);
});

it('shows an in-place result as edits made directly in the folder', async () => {
  guest.status.mockResolvedValue({ ...status, state: 'closed', result: { state: 'in-place', cleanup: 'done' } });
  render(<GuestAccessBar sessionRef={ref} />);
  expect(await screen.findByText('Changes were made directly in the folder')).toBeTruthy();
});

it('keeps browser support gated by Host methods and separates site origins from the guest client origin', async () => {
  render(<GuestAccessBar sessionRef={ref} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Issue invitation' }));
  expect((screen.getByRole('radio', { name: 'Session browser' }) as HTMLInputElement).disabled).toBe(true);
  act(() => useHostStore.setState({ status: { state: 'connected', hostVersion: 'test', methods: ['guest.browser.verify'] } }));
  fireEvent.click(screen.getByRole('radio', { name: 'Session browser' }));
  fireEvent.change(screen.getByLabelText('Guest name'), { target: { value: 'Synthetic' } });
  fireEvent.change(screen.getByLabelText('Guest connection address (HTTPS)'), { target: { value: 'https://guest.example.test:8443' } });
  fireEvent.change(screen.getByLabelText('Site to open (optional)'), { target: { value: 'https://site.example.test/path' } });
  fireEvent.click(screen.getByText('Advanced'));
  fireEvent.change(screen.getByLabelText('Additional exact site addresses (one per line)'), { target: { value: 'https://assets.example.test\nhttps://site.example.test' } });
  fireEvent.click(screen.getByRole('button', { name: 'Issue link' }));
  await waitFor(() => expect(guest.invite).toHaveBeenCalledWith(expect.objectContaining({ webOrigin: 'https://guest.example.test:8443', browser: { startUrl: 'https://site.example.test/path', allowedOrigins: ['https://site.example.test', 'https://assets.example.test'], allowPublicSites: false } })));
});

it('replaces only an unused link and rejects an invalid client origin before IPC', async () => {
  guest.status.mockResolvedValue({ ...status, state: 'issued' });
  guest.inviteStatus.mockResolvedValue({ admissionId: 'a-test', generation: 1, routeId: 'r-test', expiresAt: issued.expiresAt, webOrigin: 'https://guest.example.test', guestName: 'Synthetic', state: 'replacement_required' });
  render(<GuestAccessBar sessionRef={ref} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Replace unused link' }));
  fireEvent.change(screen.getByLabelText('Guest connection address (HTTPS)'), { target: { value: 'http://guest.example.test' } });
  fireEvent.click(screen.getByRole('button', { name: 'Replace link' }));
  expect(await screen.findByRole('alert')).toBeTruthy();
  expect(guest.replace).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText('Guest connection address (HTTPS)'), { target: { value: 'https://guest.example.test' } });
  fireEvent.click(screen.getByRole('button', { name: 'Replace link' }));
  await waitFor(() => expect(guest.replace).toHaveBeenCalledWith(expect.objectContaining({ ref, guestName: 'Synthetic' })));
  expect(guest.invite).not.toHaveBeenCalled();
});

function setRelayInfoHandler(bridge: ReturnType<typeof createFakeBridge>, handler: (params: RelaySetupCalls['info']['params']) => unknown): void {
  bridge.setRelaySetupHandler('info', async params => await handler(params) as RelaySetupCalls['info']['result']);
}

it('prefills the verified hosted HTTPS origin with its port and does not issue automatically', async () => {
  const bridge = window.parley as ReturnType<typeof createFakeBridge>;
  bridge.setRemoteHandler('state', () => ({ ...remoteReady, status: { ...remoteReady.status, relayUrl: 'relay.example.test:8443' } }));
  const info = vi.fn().mockResolvedValue({
    address: 'relay.example.test:8443', published: true, profile: null, suggestion: null,
    guestMode: 'hosted', guestOrigins: ['https://relay.example.test:8443/'],
  });
  setRelayInfoHandler(bridge, info);
  render(<GuestAccessBar sessionRef={ref} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Issue invitation' }));
  const origin = screen.getByLabelText('Guest connection address (HTTPS)');
  await waitFor(() => expect(origin).toHaveProperty('value', 'https://relay.example.test:8443'));
  expect(bridge.relaySetupCalls).toEqual([{ name: 'info', params: { verify: true } }]);
  expect(guest.invite).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText('Guest name'), { target: { value: 'Synthetic' } });
  fireEvent.click(screen.getByRole('button', { name: 'Issue link' }));
  await waitFor(() => expect(guest.invite).toHaveBeenCalledWith(expect.objectContaining({ webOrigin: 'https://relay.example.test:8443' })));
});

it('normalizes a single external origin and strips its trailing slash', async () => {
  const bridge = window.parley as ReturnType<typeof createFakeBridge>;
  setRelayInfoHandler(bridge, () => ({
    address: 'relay.example.test', published: true, profile: null, suggestion: null,
    guestMode: 'external', guestOrigins: ['https://client.example.test:9443/'],
  }));
  render(<GuestAccessBar sessionRef={ref} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Issue invitation' }));
  await waitFor(() => expect(screen.getByLabelText('Guest connection address (HTTPS)')).toHaveProperty('value', 'https://client.example.test:9443'));
  expect(guest.invite).not.toHaveBeenCalled();
});

it('offers a choice among several verified external origins and keeps manual entry available', async () => {
  const bridge = window.parley as ReturnType<typeof createFakeBridge>;
  setRelayInfoHandler(bridge, () => ({
    address: 'relay.example.test', published: true, profile: null, suggestion: null,
    guestMode: 'external', guestOrigins: ['https://first.example.test', 'https://second.example.test:8443'],
  }));
  render(<GuestAccessBar sessionRef={ref} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Issue invitation' }));
  const picker = await screen.findByRole('combobox', { name: 'Guest connection address (HTTPS)' });
  expect(picker.textContent).toContain('https://first.example.test');
  await chooseOption(picker, 'https://second.example.test:8443');
  expect(screen.getByRole('combobox', { name: 'Guest connection address (HTTPS)' }).textContent).toContain('https://second.example.test:8443');
  fireEvent.change(screen.getByLabelText('Guest name'), { target: { value: 'Synthetic' } });
  fireEvent.click(screen.getByRole('button', { name: 'Issue link' }));
  await waitFor(() => expect(guest.invite).toHaveBeenCalledWith(expect.objectContaining({ webOrigin: 'https://second.example.test:8443' })));
});

it('allows a manual external origin when the verified list is unknown', async () => {
  const bridge = window.parley as ReturnType<typeof createFakeBridge>;
  setRelayInfoHandler(bridge, () => ({ address: 'relay.example.test', guestMode: 'external', guestOrigins: [] }));
  render(<GuestAccessBar sessionRef={ref} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Issue invitation' }));
  await act(async () => {});
  fireEvent.change(screen.getByLabelText('Guest connection address (HTTPS)'), { target: { value: 'https://manual.example.test:9443' } });
  fireEvent.change(screen.getByLabelText('Guest name'), { target: { value: 'Synthetic' } });
  fireEvent.click(screen.getByRole('button', { name: 'Issue link' }));
  await waitFor(() => expect(guest.invite).toHaveBeenCalledWith(expect.objectContaining({ webOrigin: 'https://manual.example.test:9443' })));
});

it('allows manual entry alongside several verified external origins', async () => {
  const bridge = window.parley as ReturnType<typeof createFakeBridge>;
  setRelayInfoHandler(bridge, () => ({ address: 'relay.example.test', guestMode: 'external', guestOrigins: ['https://first.example.test', 'https://second.example.test'] }));
  render(<GuestAccessBar sessionRef={ref} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Issue invitation' }));
  await chooseOption(await screen.findByRole('combobox', { name: 'Guest connection address (HTTPS)' }), 'Enter another HTTPS origin');
  fireEvent.change(screen.getByLabelText('Enter another HTTPS origin'), { target: { value: 'https://manual.example.test' } });
  fireEvent.change(screen.getByLabelText('Guest name'), { target: { value: 'Synthetic' } });
  fireEvent.click(screen.getByRole('button', { name: 'Issue link' }));
  await waitFor(() => expect(guest.invite).toHaveBeenCalledWith(expect.objectContaining({ webOrigin: 'https://manual.example.test' })));
});

it.each([
  undefined,
  { address: 'other.example.test', guestMode: 'hosted', guestOrigins: ['https://other.example.test'] },
  { address: 'relay.example.test', guestMode: 'unknown', guestOrigins: ['https://old.example.test'] },
  { address: 'relay.example.test', guestMode: 'hosted', guestOrigins: ['https://other.example.test'] },
  { address: 'relay.example.test', guestMode: 'external', guestOrigins: ['http://client.example.test', 'https://user:secret@client.example.test', 'invalid'] },
])('does not prefill an unconfirmed, mismatched or invalid origin (%j)', async info => {
  const bridge = window.parley as ReturnType<typeof createFakeBridge>;
  setRelayInfoHandler(bridge, () => info);
  render(<GuestAccessBar sessionRef={ref} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Issue invitation' }));
  await act(async () => {});
  expect(screen.getByLabelText('Guest connection address (HTTPS)')).toHaveProperty('value', '');
  expect(guest.invite).not.toHaveBeenCalled();
});

it('clears the old origin immediately while a different Relay is being checked', async () => {
  const bridge = window.parley as ReturnType<typeof createFakeBridge>;
  setRelayInfoHandler(bridge, vi.fn()
    .mockResolvedValueOnce({ address: 'relay.example.test', guestMode: 'hosted', guestOrigins: ['https://relay.example.test'] })
    .mockImplementationOnce(() => new Promise(() => {})));
  render(<GuestAccessBar sessionRef={ref} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Issue invitation' }));
  await waitFor(() => expect(screen.getByLabelText('Guest connection address (HTTPS)')).toHaveProperty('value', 'https://relay.example.test'));
  act(() => bridge.emitRemote({ event: 'state', data: { ...remoteReady, status: { ...remoteReady.status, relayUrl: 'second.example.test' } } }));
  expect(screen.getByLabelText('Guest connection address (HTTPS)')).toHaveProperty('value', '');
  fireEvent.change(screen.getByLabelText('Guest name'), { target: { value: 'Synthetic' } });
  fireEvent.click(screen.getByRole('button', { name: 'Issue link' }));
  expect(guest.invite).not.toHaveBeenCalled();
});

it('discards an invitation response issued before a Relay change', async () => {
  const bridge = window.parley as ReturnType<typeof createFakeBridge>;
  let complete!: (value: typeof issued) => void;
  guest.invite.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
  render(<GuestAccessBar sessionRef={ref} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Issue invitation' }));
  fireEvent.change(screen.getByLabelText('Guest name'), { target: { value: 'Synthetic' } });
  fireEvent.change(screen.getByLabelText('Guest connection address (HTTPS)'), { target: { value: 'https://manual.example.test' } });
  fireEvent.click(screen.getByRole('button', { name: 'Issue link' }));
  await waitFor(() => expect(guest.invite).toHaveBeenCalledTimes(1));
  act(() => bridge.emitRemote({ event: 'state', data: { ...remoteReady, status: { ...remoteReady.status, relayUrl: 'second.example.test' } } }));
  await act(async () => { complete(issued); });
  expect(screen.queryByDisplayValue(issued.url)).toBeNull();
  expect(screen.getByLabelText('Guest connection address (HTTPS)')).toHaveProperty('value', '');
});

it('preserves an already displayed invitation URL when Relay settings change', async () => {
  const bridge = window.parley as ReturnType<typeof createFakeBridge>;
  render(<GuestAccessBar sessionRef={ref} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Issue invitation' }));
  fireEvent.change(screen.getByLabelText('Guest name'), { target: { value: 'Synthetic' } });
  fireEvent.change(screen.getByLabelText('Guest connection address (HTTPS)'), { target: { value: 'https://manual.example.test' } });
  fireEvent.click(screen.getByRole('button', { name: 'Issue link' }));
  expect(await screen.findByLabelText('Invitation link')).toHaveProperty('value', issued.url);
  act(() => bridge.emitRemote({ event: 'state', data: { ...remoteReady, status: { ...remoteReady.status, relayUrl: 'second.example.test' } } }));
  expect(screen.getByLabelText('Invitation link')).toHaveProperty('value', issued.url);
});

it('keeps manual entry working without the relaySetup bridge', async () => {
  window.parley = { ...window.parley, relaySetup: undefined } as unknown as typeof window.parley;
  render(<GuestAccessBar sessionRef={ref} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Issue invitation' }));
  fireEvent.change(screen.getByLabelText('Guest name'), { target: { value: 'Synthetic' } });
  fireEvent.change(screen.getByLabelText('Guest connection address (HTTPS)'), { target: { value: 'https://manual.example.test' } });
  fireEvent.click(screen.getByRole('button', { name: 'Issue link' }));
  await waitFor(() => expect(guest.invite).toHaveBeenCalledWith(expect.objectContaining({ webOrigin: 'https://manual.example.test' })));
});

it('keeps manual input for an unknown external list and ignores a late response after typing', async () => {
  const bridge = window.parley as ReturnType<typeof createFakeBridge>;
  let complete!: (value: unknown) => void;
  setRelayInfoHandler(bridge, () => new Promise(resolve => { complete = resolve; }));
  render(<GuestAccessBar sessionRef={ref} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Issue invitation' }));
  const origin = screen.getByLabelText('Guest connection address (HTTPS)');
  fireEvent.change(origin, { target: { value: 'https://manual.example.test' } });
  await act(async () => { complete({ address: 'relay.example.test', guestMode: 'hosted', guestOrigins: ['https://relay.example.test'] }); });
  expect(origin).toHaveProperty('value', 'https://manual.example.test');
  expect(guest.invite).not.toHaveBeenCalled();
});

it('keeps manual input when an older main bridge does not support info', async () => {
  const bridge = window.parley as ReturnType<typeof createFakeBridge>;
  setRelayInfoHandler(bridge, () => { throw new Error('unknown relay setup method'); });
  render(<GuestAccessBar sessionRef={ref} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Issue invitation' }));
  expect(await screen.findByText(/Guest support on this Relay could not be confirmed/)).toBeTruthy();
  const origin = screen.getByLabelText('Guest connection address (HTTPS)');
  expect(origin).toHaveProperty('value', '');
  fireEvent.change(origin, { target: { value: 'https://external.example.test' } });
  fireEvent.change(screen.getByLabelText('Guest name'), { target: { value: 'Synthetic' } });
  fireEvent.click(screen.getByRole('button', { name: 'Issue link' }));
  await waitFor(() => expect(guest.invite).toHaveBeenCalledWith(expect.objectContaining({ webOrigin: 'https://external.example.test' })));
});

it('does not replace an unused link origin from the current Relay settings', async () => {
  const bridge = window.parley as ReturnType<typeof createFakeBridge>;
  const info = vi.fn().mockResolvedValue({ address: 'new.example.test', guestMode: 'hosted', guestOrigins: ['https://new.example.test'] });
  setRelayInfoHandler(bridge, info);
  guest.status.mockResolvedValue({ ...status, state: 'issued' });
  guest.inviteStatus.mockResolvedValue({ admissionId: 'a-test', generation: 1, routeId: 'r-test', expiresAt: issued.expiresAt, webOrigin: 'https://prior.example.test', guestName: 'Synthetic', state: 'replacement_required' });
  render(<GuestAccessBar sessionRef={ref} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Replace unused link' }));
  expect(screen.getByLabelText('Guest connection address (HTTPS)')).toHaveProperty('value', 'https://prior.example.test');
  expect(info).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Replace link' }));
  await waitFor(() => expect(guest.replace).toHaveBeenCalledWith(expect.objectContaining({ webOrigin: 'https://prior.example.test' })));
});

it('resets the previous origin on a Relay change and discards the late answer of the old Relay', async () => {
  const bridge = window.parley as ReturnType<typeof createFakeBridge>;
  let finishOld!: (value: unknown) => void;
  let calls = 0;
  const info = vi.fn(() => {
    calls += 1;
    return calls === 1
      ? new Promise(resolve => { finishOld = resolve; })
      : Promise.resolve({ address: 'second.example.test:8443', guestMode: 'hosted', guestOrigins: ['https://second.example.test:8443'] });
  });
  setRelayInfoHandler(bridge, info);
  bridge.setRemoteHandler('state', () => ({ ...remoteReady, status: { ...remoteReady.status, relayUrl: 'first.example.test' } }));
  render(<GuestAccessBar sessionRef={ref} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Issue invitation' }));
  await waitFor(() => expect(info).toHaveBeenCalledTimes(1));
  act(() => bridge.emitRemote({ event: 'state', data: { ...remoteReady, status: { ...remoteReady.status, relayUrl: 'second.example.test:8443' } } }));
  const origin = screen.getByLabelText('Guest connection address (HTTPS)');
  await waitFor(() => expect(origin).toHaveProperty('value', 'https://second.example.test:8443'));
  await act(async () => { finishOld({ address: 'first.example.test', guestMode: 'hosted', guestOrigins: ['https://first.example.test'] }); });
  expect(origin).toHaveProperty('value', 'https://second.example.test:8443');
  expect(guest.invite).not.toHaveBeenCalled();
});

it.each(['en', 'ru'] as const)('explains when guest support is off and opens Remote settings (%s)', async locale => {
  setAppLocale(locale);
  const bridge = Object.assign(createFakeBridge(), { guest });
  bridge.setRemoteHandler('state', () => remoteReady);
  setRelayInfoHandler(bridge, () => ({ address: 'relay.example.test', published: true, profile: null, suggestion: null, guestMode: 'off', guestOrigins: [] }));
  window.parley = bridge;
  render(<GuestAccessBar sessionRef={ref} />);
  fireEvent.click(await screen.findByRole('button', { name: locale === 'en' ? 'Issue invitation' : 'Выдать приглашение' }));
  expect(await screen.findByText(locale === 'en'
    ? 'Guest connections are turned off on this Relay. Enable the guest page in Remote access settings before issuing a link.'
    : 'Гостевые подключения на этом ретрансляторе выключены. Включите гостевую страницу в настройках удалённого доступа перед выдачей ссылки.')).toBeTruthy();
  expect(screen.getByRole('button', { name: locale === 'en' ? 'Issue link' : 'Выдать ссылку' })).toHaveProperty('disabled', true);
  fireEvent.click(screen.getByRole('button', { name: locale === 'en' ? 'Remote access settings' : 'Настройки удалённого доступа' }));
  expect(useUiStore.getState().settingsSection).toBe('remote');
  expect(guest.invite).not.toHaveBeenCalled();
});

it('does not issue duplicate invitations from repeated keyboard submission', async () => {
  guest.invite.mockImplementation(() => new Promise(() => {}));
  render(<GuestAccessBar sessionRef={ref} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Issue invitation' }));
  const name = screen.getByLabelText('Guest name');
  name.focus();
  expect(document.activeElement).toBe(name);
  fireEvent.change(name, { target: { value: 'Synthetic' } });
  fireEvent.change(screen.getByLabelText('Guest connection address (HTTPS)'), { target: { value: 'https://guest.example.test' } });
  const form = screen.getByRole('button', { name: 'Issue link' }).closest('form')!;
  act(() => { fireEvent.submit(form); fireEvent.submit(form); });
  expect(guest.invite).toHaveBeenCalledTimes(1);
});

it('does not create after the preparation dialog is cancelled during availability recheck', async () => {
  const bridge = Object.assign(createFakeBridge(), { guest });
  window.parley = bridge;
  bridge.setRemoteHandler('state', () => remoteReady);
  bridge.setHandler('providers.list', () => ({ providers: [{ id: 'claude', label: 'Claude', available: true }] }));
  bridge.setHandler('roles.list', () => ({ roles: [], partial: false, diagnostics: [] }));
  const close = vi.fn();
  render(<GuestCreateDialog bridge={bridge} work={{ projectPath: ref.projectPath, workId: ref.workId }} onOpenChange={close} />);
  await waitFor(() => expect((screen.getByRole('button', { name: 'Prepare session' }) as HTMLButtonElement).disabled).toBe(false));
  let complete!: (value: { available: boolean }) => void;
  guest.availability.mockImplementation(() => new Promise(resolve => { complete = resolve; }));
  fireEvent.click(screen.getByRole('button', { name: 'Prepare session' }));
  fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape', code: 'Escape' });
  await act(async () => { complete({ available: true }); });
  expect(close).toHaveBeenCalledWith(false);
  expect(guest.create).not.toHaveBeenCalled();
});


it.each(['en', 'ru'] as const)('explains disabled Remote before preparation and opens existing settings (%s)', async locale => {
  setAppLocale(locale);
  const bridge = Object.assign(createFakeBridge(), { guest });
  bridge.setRemoteHandler('state', () => ({ enabled: false, process: 'off', error: null, status: null }));
  bridge.setHandler('providers.list', () => ({ providers: [{ id: 'claude', label: 'Claude', available: true }] }));
  bridge.setHandler('roles.list', () => ({ roles: [], partial: false, diagnostics: [] }));
  window.parley = bridge;
  const close = vi.fn();
  render(<GuestCreateDialog bridge={bridge} work={{ projectPath: ref.projectPath, workId: ref.workId }} onOpenChange={close} />);
  expect(await screen.findByText(locale === 'en'
    ? 'Remote access is off. You can prepare locally; enable it in settings before issuing an invitation.'
    : 'Удалённый доступ выключен. Можно подготовить сессию локально; перед выдачей приглашения включите его в настройках.')).toBeTruthy();
  expect(guest.create).not.toHaveBeenCalled();
  await waitFor(() => expect((screen.getByRole('button', { name: locale === 'en' ? 'Prepare session' : 'Подготовить сессию' }) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(screen.getByRole('button', { name: locale === 'en' ? 'Remote access settings' : 'Настройки удалённого доступа' }));
  expect(close).toHaveBeenCalledWith(false);
  expect(useUiStore.getState().settingsSection).toBe('remote');
  expect(useUiStore.getState().dialogs.settings).toBe(true);
  expect(bridge.remoteCalls).toEqual([{ name: 'state', params: {} }]);
});

it('blocks invitation while Remote is off and recovers from state events without polling', async () => {
  const bridge = Object.assign(createFakeBridge(), { guest });
  bridge.setRemoteHandler('state', () => ({ enabled: false, process: 'off', error: null, status: null }));
  window.parley = bridge;
  render(<GuestAccessBar sessionRef={ref} />);
  const issue = await screen.findByRole('button', { name: 'Issue invitation' });
  expect((issue as HTMLButtonElement).disabled).toBe(true);
  act(() => bridge.emitRemote({ event: 'state', data: remoteReady }));
  await waitFor(() => expect((issue as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(issue);
  fireEvent.change(screen.getByLabelText('Guest name'), { target: { value: 'Synthetic' } });
  fireEvent.change(screen.getByLabelText('Guest connection address (HTTPS)'), { target: { value: 'https://guest.example.test' } });
  act(() => bridge.emitRemote({ event: 'state', data: { ...remoteReady, process: 'error', status: null, error: issued.url } }));
  expect((screen.getByRole('button', { name: 'Issue link' }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.submit(screen.getByRole('button', { name: 'Issue link' }).closest('form')!);
  expect(guest.invite).not.toHaveBeenCalled();
  expect(document.body.textContent).not.toContain('synthetic-secret');
  expect(bridge.remoteCalls).toEqual([{ name: 'state', params: {} }]);
});

it.each(['en', 'ru'] as const)('explains a legacy Relay refusal without leaking its raw error (%s)', async locale => {
  setAppLocale(locale);
  guest.invite.mockRejectedValue(encodeIpcError({ code: 'conflict', message: issued.url, data: { reason: 'unsupported_version' } }));
  render(<GuestAccessBar sessionRef={ref} />);
  fireEvent.click(await screen.findByRole('button', { name: locale === 'en' ? 'Issue invitation' : 'Выдать приглашение' }));
  fireEvent.change(screen.getByLabelText(locale === 'en' ? 'Guest name' : 'Имя гостя'), { target: { value: 'Synthetic' } });
  fireEvent.change(screen.getByLabelText(locale === 'en' ? 'Guest connection address (HTTPS)' : 'Адрес подключения гостя (HTTPS)'), { target: { value: 'https://guest.example.test' } });
  fireEvent.click(screen.getByRole('button', { name: locale === 'en' ? 'Issue link' : 'Выдать ссылку' }));
  expect((await screen.findByRole('alert')).textContent).toBe(locale === 'en'
    ? 'This Relay does not support guest invitations. Update Relay before issuing a link. Local preparation remains available.'
    : 'Этот Relay не поддерживает гостевые приглашения. Обновите Relay перед выдачей ссылки. Локальная подготовка остаётся доступна.');
  expect(document.body.textContent).not.toContain('synthetic-secret');
  expect(screen.queryByDisplayValue(issued.url)).toBeNull();
});

it('explains an unavailable Remote connection and an incompatible Host', async () => {
  const bridge = Object.assign(createFakeBridge(), { guest });
  bridge.setRemoteHandler('state', () => { throw new Error(issued.url); });
  window.parley = bridge;
  render(<GuestAccessBar sessionRef={ref} />);
  expect(await screen.findByText('The Remote connection is unavailable. Check Bridge, Host and Relay in settings before issuing an invitation. Local preparation remains available.')).toBeTruthy();
  expect((screen.getByRole('button', { name: 'Issue invitation' }) as HTMLButtonElement).disabled).toBe(true);
  act(() => bridge.emitRemote({ event: 'state', data: { ...remoteReady, status: { ...remoteReady.status, host: 'incompatible' } } }));
  expect(await screen.findByText('Host does not support this Remote connection. Update Host before issuing an invitation.')).toBeTruthy();
  expect(document.body.textContent).not.toContain('synthetic-secret');
});


it('prepares locally with Remote disabled and keeps invitation issuance disabled afterward', async () => {
  const bridge = Object.assign(createFakeBridge(), { guest });
  bridge.setRemoteHandler('state', () => ({ enabled: false, process: 'off', error: null, status: null }));
  bridge.setHandler('providers.list', () => ({ providers: [{ id: 'claude', label: 'Claude', available: true }] }));
  bridge.setHandler('roles.list', () => ({ roles: [], partial: false, diagnostics: [] }));
  window.parley = bridge;
  render(<GuestCreateDialog bridge={bridge} work={{ projectPath: ref.projectPath, workId: ref.workId }} onOpenChange={() => {}} />);
  await waitFor(() => expect((screen.getByRole('button', { name: 'Prepare session' }) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(screen.getByRole('button', { name: 'Prepare session' }));
  await waitFor(() => expect(guest.create).toHaveBeenCalledTimes(1));
  expect((await screen.findByRole('button', { name: 'Issue invitation' }) as HTMLButtonElement).disabled).toBe(true);
  expect(guest.invite).not.toHaveBeenCalled();
  expect(bridge.remoteCalls.every(call => call.name === 'state')).toBe(true);
  const bar = screen.getByRole('region', { name: 'Guest session' });
  const body = bar.parentElement!;
  expect(body.classList.contains('overflow-y-auto')).toBe(true);
  expect(body.classList.contains('min-h-0')).toBe(true);
  expect(body.parentElement).toBe(screen.getByRole('dialog'));
  expect(body.contains(screen.getByRole('button', { name: 'Open conversation' }))).toBe(false);
});

it('keeps a newer disabled event when an earlier Remote state read completes late', async () => {
  const bridge = Object.assign(createFakeBridge(), { guest });
  let complete!: (value: typeof remoteReady) => void;
  bridge.setRemoteHandler('state', () => new Promise(resolve => { complete = resolve; }));
  window.parley = bridge;
  render(<GuestAccessBar sessionRef={ref} />);
  act(() => bridge.emitRemote({ event: 'state', data: { enabled: false, process: 'off', error: null, status: null } }));
  await act(async () => { complete(remoteReady); });
  expect((await screen.findByRole('button', { name: 'Issue invitation' }) as HTMLButtonElement).disabled).toBe(true);
  expect(screen.getByText('Remote access is off. You can prepare locally; enable it in settings before issuing an invitation.')).toBeTruthy();
});

it('keeps a Host connection refusal authoritative even when Remote looks connected', async () => {
  guest.invite.mockRejectedValue(encodeIpcError({ code: 'conflict', message: issued.url, data: { reason: 'unavailable' } }));
  render(<GuestAccessBar sessionRef={ref} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Issue invitation' }));
  fireEvent.change(screen.getByLabelText('Guest name'), { target: { value: 'Synthetic' } });
  fireEvent.change(screen.getByLabelText('Guest connection address (HTTPS)'), { target: { value: 'https://guest.example.test' } });
  fireEvent.click(screen.getByRole('button', { name: 'Issue link' }));
  expect((await screen.findByRole('alert')).textContent).toBe('The Remote connection is unavailable. Check Bridge, Host and Relay in settings before issuing an invitation. Local preparation remains available.');
  expect(screen.queryByDisplayValue(issued.url)).toBeNull();
  expect(document.body.textContent).not.toContain('synthetic-secret');
});


it.each(['en', 'ru'] as const)('issues exact local addresses and a public-site policy for an existing card (%s)', async locale => {
  setAppLocale(locale);
  const ru = locale === 'ru';
  useHostStore.setState({ status: { state: 'connected', hostVersion: 'test', methods: ['guest.browser.verify'] } });
  render(<GuestAccessBar sessionRef={ref} />);
  fireEvent.click(await screen.findByRole('button', { name: ru ? 'Выдать приглашение' : 'Issue invitation' }));
  fireEvent.change(screen.getByLabelText(ru ? 'Имя гостя' : 'Guest name'), { target: { value: 'Synthetic' } });
  fireEvent.change(screen.getByLabelText(ru ? 'Адрес подключения гостя (HTTPS)' : 'Guest connection address (HTTPS)'), { target: { value: 'https://guest.example.test' } });
  fireEvent.click(screen.getByRole('radio', { name: ru ? 'Браузер сессии' : 'Session browser' }));
  fireEvent.change(screen.getByLabelText(ru ? 'Сайт для открытия (необязательно)' : 'Site to open (optional)'), { target: { value: 'http://localhost:3100/demo' } });
  const advanced = screen.getByText(ru ? 'Дополнительно' : 'Advanced');
  expect(advanced.closest('details')).toHaveProperty('open', false);
  fireEvent.click(advanced);
  fireEvent.change(screen.getByLabelText(ru ? 'Дополнительные точные адреса сайтов (по одному в строке)' : 'Additional exact site addresses (one per line)'), { target: { value: 'http://127.0.0.1:4100\nhttp://localhost:3101' } });
  fireEvent.click(screen.getByRole('checkbox', { name: ru ? 'Любые публичные сайты' : 'Any public sites' }));
  expect(screen.getByText(ru ? /Локальный адрес/ : /Local addresses/)).toBeTruthy();
  fireEvent.click(advanced);
  expect(advanced.closest('details')).toHaveProperty('open', false);
  expect(screen.getAllByText(ru ? /Публичный режим разрешает/ : /Public mode allows/)).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: ru ? 'Выдать ссылку' : 'Issue link' }));
  await waitFor(() => expect(guest.invite).toHaveBeenCalledWith(expect.objectContaining({ browser: { startUrl: 'http://localhost:3100/demo', allowedOrigins: ['http://localhost:3100', 'http://127.0.0.1:4100', 'http://localhost:3101'], allowPublicSites: true } })));
});

it('shows completed results, resumes the same card, and keeps previous results after resume', async () => {
  const finished = { ...status, state: 'closed', result: { state: 'published', branch: 'guest/first-round', cleanup: 'done' }, continuation: { available: false } };
  guest.status.mockResolvedValue(finished);
  render(<GuestAccessBar sessionRef={ref} />);
  expect(await screen.findByText('Completed')).toBeTruthy();
  expect(screen.getByText('guest/first-round')).toBeTruthy();
  guest.status.mockResolvedValue({ ...status, previousResult: finished.result });
  fireEvent.click(screen.getByRole('button', { name: 'Resume' }));
  await waitFor(() => expect(guest.resume).toHaveBeenCalledWith({ ref }));
  await screen.findByText('Preparation');
  expect(screen.getByText('guest/first-round')).toBeTruthy();
});


it('uses ordinary Close only after Finish has saved the result', async () => {
  const bridge = window.parley as ReturnType<typeof createFakeBridge>;
  bridge.setHandler('sessions.close', () => ({ ok: true }));
  const rendered = render(<GuestAccessBar sessionRef={ref} ownerStatus={status} />);
  expect(screen.queryByRole('button', { name: 'Close' })).toBeNull();
  rendered.rerender(<GuestAccessBar sessionRef={ref} ownerStatus={{ ...status, state: 'closed', result: { state: 'published', branch: 'guest/synthetic' } }} />);
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  await waitFor(() => expect(bridge.calls).toContainEqual({ method: 'sessions.close', params: { ref } }));
  expect(guest.finish).not.toHaveBeenCalled();
});

it('keeps completed results visible after a failed Resume and offers retry', async () => {
  guest.status.mockResolvedValue({ ...status, state: 'closed', result: { state: 'published', branch: 'guest/retained' } });
  guest.resume.mockRejectedValue(new Error('synthetic failure'));
  render(<GuestAccessBar sessionRef={ref} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Resume' }));
  await screen.findByRole('alert');
  expect(screen.getByText('guest/retained')).toBeTruthy();
  expect((screen.getByRole('button', { name: 'Refresh status' }) as HTMLButtonElement).disabled).toBe(false);
  expect(screen.queryByRole('button', { name: 'Issue invitation' })).toBeNull();
});

it('shows a new round result alongside previousResult and offers Finish after Resume', async () => {
  const previousResult = { state: 'published' as const, branch: 'guest/previous' };
  const rendered = render(<GuestAccessBar sessionRef={ref} ownerStatus={{ ...status, previousResult }} />);
  expect(screen.getByRole('button', { name: 'Finish' })).toBeTruthy();
  rendered.rerender(<GuestAccessBar sessionRef={ref} ownerStatus={{ ...status, state: 'closed', previousResult, result: { state: 'published', branch: 'guest/current' } }} />);
  expect(screen.getByText('guest/previous')).toBeTruthy();
  expect(screen.getByText('guest/current')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Resume' })).toBeTruthy();
});

it.each(['http://169.254.169.254', 'https://user:pass@site.example.test', 'https://*.example.test', 'file:///tmp/synthetic'])('rejects a disallowed starting address before IPC (%s)', async startUrl => {
  useHostStore.setState({ status: { state: 'connected', hostVersion: 'test', methods: ['guest.browser.verify'] } });
  render(<GuestAccessBar sessionRef={ref} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Issue invitation' }));
  fireEvent.change(screen.getByLabelText('Guest name'), { target: { value: 'Synthetic' } });
  fireEvent.change(screen.getByLabelText('Guest connection address (HTTPS)'), { target: { value: 'https://guest.example.test' } });
  fireEvent.click(screen.getByRole('radio', { name: 'Session browser' }));
  fireEvent.change(screen.getByLabelText('Site to open (optional)'), { target: { value: startUrl } });
  fireEvent.submit(screen.getByRole('button', { name: 'Issue link' }).closest('form')!);
  await screen.findByRole('alert');
  expect(guest.invite).not.toHaveBeenCalled();
});

it('keeps preview Stop available in active-session details after the invitation is dismissed without polling collapsed cards', async () => {
  guest.status.mockResolvedValue({ ...status, state: 'shared' });
  const previewStatus = vi.fn().mockResolvedValue({ state: 'running', url: 'http://127.0.0.1:5173' });
  const previewStop = vi.fn().mockResolvedValue({ state: 'stopped' });
  window.parley.guest.previewStatus = previewStatus;
  window.parley.guest.previewStop = previewStop;
  render(<GuestAccessBar sessionRef={ref} />);
  await waitFor(() => expect(guest.status).toHaveBeenCalled());
  expect(previewStatus).not.toHaveBeenCalled();
  const details = screen.getByText('Session details').closest('details')!;
  details.open = true; fireEvent(details, new Event('toggle'));
  const stop = await screen.findByRole('button', { name: 'Stop site' });
  fireEvent.click(stop);
  await waitFor(() => expect(previewStop).toHaveBeenCalledWith({ ref }));
  details.open = false; fireEvent(details, new Event('toggle'));
  expect(screen.queryByRole('button', { name: 'Stop site' })).toBeNull();
});


it('offers three explicit site choices, defaults to the session browser and keeps copy launch visible', async () => {
  useHostStore.setState({ status: { state: 'connected', hostVersion: 'test', methods: ['guest.browser.verify'] } });
  window.parley.guest.previewStatus = vi.fn().mockResolvedValue({ state: 'stopped' });
  window.parley.guest.previewStart = vi.fn();
  render(<GuestAccessBar sessionRef={ref} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Issue invitation' }));
  const choices = screen.getByRole('group', { name: 'Guest site' });
  expect(within(choices).getAllByRole('radio')).toHaveLength(3);
  expect(screen.getByRole('radio', { name: 'Session browser' })).toHaveProperty('checked', true);
  expect(window.parley.guest.previewStatus).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('radio', { name: 'Start from the guest copy' }));
  expect(screen.getByRole('button', { name: 'Start npm run dev' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Issue link' })).toHaveProperty('disabled', true);
  expect(window.parley.guest.previewStart).not.toHaveBeenCalled();
});

it.each([
  ['en', 'Issue invitation', 'Guest name', 'Guest connection address (HTTPS)', 'Issue link', 'Tabs already open in the session browser.', /Sign-ins from your main Parley browser are not shared/],
  ['ru', 'Выдать приглашение', 'Имя гостя', 'Адрес подключения гостя (HTTPS)', 'Выдать ссылку', 'Уже открытые вкладки браузера сессии.', /Входы из основного браузера Parley не передаются/],
] as const)('issues the shared session browser without an address in %s', async (locale, issue, name, origin, submit, tabs, shared) => {
  setAppLocale(locale);
  useHostStore.setState({ status: { state: 'connected', hostVersion: 'test', methods: ['guest.browser.verify'] } });
  render(<GuestAccessBar sessionRef={ref} />);
  fireEvent.click(await screen.findByRole('button', { name: issue }));
  fireEvent.change(screen.getByLabelText(name), { target: { value: 'Synthetic' } });
  fireEvent.change(screen.getByLabelText(origin), { target: { value: 'https://guest.example.test' } });
  expect(screen.getByText(shared)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: submit }));
  await waitFor(() => expect(guest.invite).toHaveBeenCalledTimes(1));
  expect(guest.invite.mock.calls[0]![0].browser).toEqual({ allowedOrigins: [], allowPublicSites: false });
  expect(await screen.findByText(tabs)).toBeTruthy();
});

it('automatically issues only a running copy URL without carrying ready-site permissions', async () => {
  useHostStore.setState({ status: { state: 'connected', hostVersion: 'test', methods: ['guest.browser.verify'] } });
  const running = { state: 'running', url: 'http://127.0.0.1:5174' };
  window.parley.guest.previewStatus = vi.fn().mockResolvedValue({ state: 'stopped' });
  window.parley.guest.previewStart = vi.fn().mockImplementation(async () => {
    window.parley.guest.previewStatus = vi.fn().mockResolvedValue(running);
    return running;
  });
  window.parley.guest.previewStop = vi.fn().mockResolvedValue({ state: 'stopped' });
  render(<GuestAccessBar sessionRef={ref} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Issue invitation' }));
  fireEvent.change(screen.getByLabelText('Guest name'), { target: { value: 'Synthetic' } });
  fireEvent.change(screen.getByLabelText('Guest connection address (HTTPS)'), { target: { value: 'https://guest.example.test' } });
  fireEvent.click(screen.getByRole('radio', { name: 'Session browser' }));
  fireEvent.change(screen.getByLabelText('Site to open (optional)'), { target: { value: 'http://localhost:3000/project' } });
  fireEvent.click(screen.getByText('Advanced'));
  fireEvent.change(screen.getByLabelText('Additional exact site addresses (one per line)'), { target: { value: 'https://assets.example.test' } });
  fireEvent.click(screen.getByRole('checkbox', { name: 'Any public sites' }));
  fireEvent.click(screen.getByRole('radio', { name: 'Start from the guest copy' }));
  expect(screen.queryByLabelText('Site to open (optional)')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Start npm run dev' }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Issue link' })).toHaveProperty('disabled', false));
  expect(screen.getByRole('dialog').textContent?.split(running.url)).toHaveLength(2);
  fireEvent.click(screen.getByRole('button', { name: 'Issue link' }));
  await waitFor(() => expect(guest.invite).toHaveBeenCalledWith(expect.objectContaining({ browser: { startUrl: running.url, allowedOrigins: [running.url], allowPublicSites: false } })));
  expect(screen.getByLabelText('Invitation link')).toHaveProperty('value', issued.url);
  await waitFor(() => expect(screen.getByRole('button', { name: 'Stop site' })).toHaveProperty('disabled', false));
  expect(screen.getByRole('dialog').textContent?.split(running.url)).toHaveLength(2);
  expect(screen.getByRole('group', { name: 'Site from the guest copy' })).toBeTruthy();
});


async function openCopyInvitation(fakeTimers = false) {
  useHostStore.setState({ status: { state: 'connected', hostVersion: 'test', methods: ['guest.browser.verify'] } });
  render(<GuestAccessBar sessionRef={ref} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Issue invitation' }));
  fireEvent.change(screen.getByLabelText('Guest name'), { target: { value: 'Synthetic' } });
  fireEvent.change(screen.getByLabelText('Guest connection address (HTTPS)'), { target: { value: 'https://guest.example.test' } });
  if (fakeTimers) vi.useFakeTimers();
  fireEvent.click(screen.getByRole('radio', { name: 'Start from the guest copy' }));
  await act(async () => {});
}

it.each([
  { state: 'stopped' }, { state: 'starting' }, { state: 'stopping' },
  { state: 'failed', reason: 'startup_failed' }, { state: 'running' },
])('invalidates the copy URL when polling reports %j', async next => {
  const previewStatus = vi.fn().mockResolvedValue({ state: 'running', url: 'http://127.0.0.1:5173' });
  window.parley.guest.previewStatus = previewStatus;
  await openCopyInvitation(true);
  expect(screen.getByRole('button', { name: 'Issue link' })).toHaveProperty('disabled', false);
  previewStatus.mockResolvedValue(next);
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  expect(screen.getByRole('button', { name: 'Issue link' })).toHaveProperty('disabled', true);
  fireEvent.submit(screen.getByLabelText('Guest name').closest('form')!);
  expect(guest.invite).not.toHaveBeenCalled();
});

it.each(['stopped', 'missing-url', 'malformed', 'rejected'])(
  'rechecks copy readiness at submission and blocks %s before invitation IPC', async outcome => {
    const previewStatus = vi.fn().mockResolvedValue({ state: 'running', url: 'http://127.0.0.1:5173' });
    window.parley.guest.previewStatus = previewStatus;
    await openCopyInvitation();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Issue link' })).toHaveProperty('disabled', false));
    if (outcome === 'rejected') previewStatus.mockRejectedValue(new Error('synthetic secret'));
    else previewStatus.mockResolvedValue(outcome === 'stopped' ? { state: 'stopped' } : outcome === 'missing-url' ? { state: 'running' } : { state: 'running', url: 'https://untrusted.example.test' });
    fireEvent.click(screen.getByRole('button', { name: 'Issue link' }));
    await screen.findByRole('alert');
    expect(guest.invite).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Issue link' })).toHaveProperty('disabled', true);
    expect(document.body.textContent).not.toContain('synthetic secret');
  },
);

it.each(['Chat only', 'Session browser'])(
  'discards a late copy launch after switching to %s and clears prior permissions', async choice => {
    window.parley.guest.previewStatus = vi.fn().mockResolvedValue({ state: 'stopped' });
    let finish!: (status: { state: string; url: string }) => void;
    window.parley.guest.previewStart = vi.fn().mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    await openCopyInvitation();
    fireEvent.click(screen.getByRole('radio', { name: 'Session browser' }));
    fireEvent.change(screen.getByLabelText('Site to open (optional)'), { target: { value: 'http://localhost:3000/ready' } });
    fireEvent.click(screen.getByText('Advanced'));
    fireEvent.change(screen.getByLabelText('Additional exact site addresses (one per line)'), { target: { value: 'https://assets.example.test' } });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Any public sites' }));
    fireEvent.click(screen.getByRole('radio', { name: 'Start from the guest copy' }));
    fireEvent.click(screen.getByRole('button', { name: 'Start npm run dev' }));
    fireEvent.click(screen.getByRole('radio', { name: choice }));
    await act(async () => { finish({ state: 'running', url: 'http://127.0.0.1:5173' }); });
    expect(screen.getByRole('radio', { name: choice })).toHaveProperty('checked', true);
    if (choice === 'Session browser') {
      expect(screen.getByLabelText('Site to open (optional)')).toHaveProperty('value', 'http://localhost:3000/ready');
      fireEvent.click(screen.getByText('Advanced'));
      expect(screen.getByRole('checkbox', { name: 'Any public sites' })).toHaveProperty('checked', false);
      expect(screen.getByLabelText('Additional exact site addresses (one per line)')).toHaveProperty('value', '');
    }
    fireEvent.click(screen.getByRole('button', { name: 'Issue link' }));
    await waitFor(() => expect(guest.invite).toHaveBeenCalledTimes(1));
    const params = guest.invite.mock.calls[0]![0];
    if (choice === 'Chat only') expect(params).not.toHaveProperty('browser');
    else expect(params.browser).toEqual({ startUrl: 'http://localhost:3000/ready', allowedOrigins: ['http://localhost:3000'], allowPublicSites: false });
  },
);

it('blocks issuing immediately when stopping a running copy, including stop failure', async () => {
  window.parley.guest.previewStatus = vi.fn().mockResolvedValue({ state: 'running', url: 'http://127.0.0.1:5173' });
  let failStop!: (error: Error) => void;
  window.parley.guest.previewStop = vi.fn().mockImplementation(() => new Promise((_resolve, reject) => { failStop = reject; }));
  await openCopyInvitation();
  await waitFor(() => expect(screen.getByRole('button', { name: 'Issue link' })).toHaveProperty('disabled', false));
  fireEvent.click(screen.getByRole('button', { name: 'Stop site' }));
  expect(screen.getByRole('button', { name: 'Issue link' })).toHaveProperty('disabled', true);
  await act(async () => { failStop(new Error('synthetic stop error')); });
  expect(await screen.findByRole('alert')).toHaveProperty('textContent', expect.stringContaining('could not be cleaned up'));
  expect(screen.getByRole('button', { name: 'Issue link' })).toHaveProperty('disabled', true);
  expect(guest.invite).not.toHaveBeenCalled();
});

it('keeps chat invitations usable with an older preview bridge', async () => {
  await openCopyInvitation();
  expect(screen.getByRole('button', { name: 'Start npm run dev' })).toHaveProperty('disabled', true);
  expect(screen.getByRole('button', { name: 'Issue link' })).toHaveProperty('disabled', true);
  fireEvent.click(screen.getByRole('radio', { name: 'Chat only' }));
  fireEvent.click(screen.getByRole('button', { name: 'Issue link' }));
  await waitFor(() => expect(guest.invite).toHaveBeenCalledTimes(1));
  expect(guest.invite.mock.calls[0]![0]).not.toHaveProperty('browser');
});


it('accepts unchanged running polls during the final readiness check', async () => {
  const running = { state: 'running', url: 'http://127.0.0.1:5173' };
  const previewStatus = vi.fn().mockResolvedValue(running);
  window.parley.guest.previewStatus = previewStatus;
  window.parley.guest.previewStop = vi.fn().mockResolvedValue({ state: 'stopped' });
  await openCopyInvitation(true);
  let confirm!: (status: typeof running) => void;
  previewStatus.mockImplementationOnce(() => new Promise(resolve => { confirm = resolve; }));
  fireEvent.click(screen.getByRole('button', { name: 'Issue link' }));
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  await act(async () => { confirm(running); });
  expect(guest.invite).toHaveBeenCalledTimes(1);
});

it('locks Stop throughout the final readiness check and invitation request', async () => {
  const running = { state: 'running', url: 'http://127.0.0.1:5173' };
  const previewStatus = vi.fn().mockResolvedValue(running);
  window.parley.guest.previewStatus = previewStatus;
  window.parley.guest.previewStop = vi.fn().mockResolvedValue({ state: 'stopped' });
  await openCopyInvitation();
  let confirm!: (status: typeof running) => void;
  let finishInvite!: (value: typeof issued) => void;
  previewStatus.mockImplementationOnce(() => new Promise(resolve => { confirm = resolve; }));
  guest.invite.mockImplementationOnce(() => new Promise(resolve => { finishInvite = resolve; }));
  fireEvent.click(screen.getByRole('button', { name: 'Issue link' }));
  expect(screen.getByRole('button', { name: 'Stop site' })).toHaveProperty('disabled', true);
  fireEvent.click(screen.getByRole('button', { name: 'Stop site' }));
  expect(window.parley.guest.previewStop).not.toHaveBeenCalled();
  await act(async () => { confirm(running); });
  expect(guest.invite).toHaveBeenCalledTimes(1);
  expect(screen.getByRole('button', { name: 'Stop site' })).toHaveProperty('disabled', true);
  await act(async () => { finishInvite(issued); });
  await screen.findByLabelText('Invitation link');
  await waitFor(() => expect(screen.getByRole('button', { name: 'Stop site' })).toHaveProperty('disabled', false));
});

it('replaces a link with the selected copy policy and keeps the issued site distinct from later previews', async () => {
  guest.status.mockResolvedValue({ ...status, state: 'issued' });
  guest.inviteStatus.mockResolvedValue({ ...issued, routeId: 'r-test', webOrigin: 'https://guest.example.test', guestName: 'Synthetic', state: 'invited' });
  useHostStore.setState({ status: { state: 'connected', hostVersion: 'test', methods: ['guest.browser.verify'] } });
  window.parley.guest.previewStatus = vi.fn().mockResolvedValue({ state: 'running', url: 'http://127.0.0.1:5173' });
  render(<GuestAccessBar sessionRef={ref} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Replace unused link' }));
  expect(screen.getByRole('radio', { name: 'Session browser' })).toHaveProperty('checked', true);
  fireEvent.click(screen.getByRole('radio', { name: 'Start from the guest copy' }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Replace link' })).toHaveProperty('disabled', false));
  fireEvent.click(screen.getByRole('button', { name: 'Replace link' }));
  await waitFor(() => expect(guest.replace).toHaveBeenCalledWith(expect.objectContaining({ browser: { startUrl: 'http://127.0.0.1:5173', allowedOrigins: ['http://127.0.0.1:5173'], allowPublicSites: false } })));
  expect(guest.invite).not.toHaveBeenCalled();
  await screen.findByLabelText('Invitation link');
  await waitFor(() => expect(screen.getByRole('button', { name: 'Stop site' })).toHaveProperty('disabled', false));
  expect(screen.getByRole('dialog').textContent?.split('http://127.0.0.1:5173')).toHaveLength(2);
  window.parley.guest.previewStop = vi.fn().mockResolvedValue({ state: 'stopped' });
  window.parley.guest.previewStart = vi.fn().mockResolvedValue({ state: 'running', url: 'http://127.0.0.1:5174' });
  await waitFor(() => expect(screen.getByRole('button', { name: 'Stop site' })).toHaveProperty('disabled', false));
  fireEvent.click(screen.getByRole('button', { name: 'Stop site' }));
  await screen.findByText('Site stopped');
  fireEvent.click(screen.getByRole('button', { name: 'Start npm run dev' }));
  await screen.findByText('http://127.0.0.1:5174');
  expect(screen.getByText('Guest site:').parentElement?.textContent).toBe('Guest site: http://127.0.0.1:5173');
});

const link = (admissionId: string, guestName: string, state: 'invited' | 'pending' | 'active' | 'replacement_required' = 'active', presence: 'connected' | 'disconnected' = 'connected') =>
  ({ admissionId, guestName, state, presence, expiresAt: Date.now() + 3600000 });
const sharedWith = (...guests: ReturnType<typeof link>[]) => ({ ...status, state: 'shared' as const, presence: 'connected' as const, guests });
const openMethods = (...methods: string[]) => useHostStore.setState({ status: { state: 'connected', hostVersion: 'test', methods } });

it('lists every guest with state, presence and expiry and revokes one without closing access for all', async () => {
  guest.status.mockResolvedValue(sharedWith(link('a-1', 'Alice'), link('a-2', 'Bob', 'invited')));
  render(<GuestAccessBar sessionRef={ref} />);
  const list = await screen.findByRole('list', { name: 'Guests' });
  const rows = within(list).getAllByRole('listitem');
  expect(rows).toHaveLength(2);
  expect(rows[0]!.textContent).toContain('Alice');
  expect(rows[0]!.textContent).toContain('In chat');
  expect(rows[0]!.textContent).toContain('Connected');
  expect(rows[1]!.textContent).toContain('Invited');
  expect(rows[1]!.textContent).not.toContain('Connection lost');
  fireEvent.click(within(rows[0]!).getByRole('button', { name: 'Revoke the link of Alice' }));
  await waitFor(() => expect(guest.revoke).toHaveBeenCalledWith({ ref, admissionId: 'a-1' }));
  expect(guest.revoke).toHaveBeenCalledTimes(1);
  expect(screen.queryByText('Access has ended. Input is disabled. Shared history stays on this Mac.')).toBeNull();
});

it('closes access for everyone with its own button that sends no admission id', async () => {
  guest.status.mockResolvedValue(sharedWith(link('a-1', 'Alice')));
  render(<GuestAccessBar sessionRef={ref} />);
  await screen.findByRole('list', { name: 'Guests' });
  fireEvent.click(screen.getByRole('button', { name: 'Close access for everyone' }));
  await waitFor(() => expect(guest.revoke).toHaveBeenCalledWith({ ref }));
});

it('keeps input enabled when the last link ended and offers a new link while the round is open', async () => {
  guest.status.mockResolvedValue(sharedWith());
  guest.inviteStatus.mockResolvedValue({ ...issued, routeId: 'r-test', webOrigin: 'https://guest.example.test', guestName: 'Alice', state: 'expired' });
  render(<GuestAccessBar sessionRef={ref} />);
  expect(await screen.findByRole('button', { name: 'Issue invitation' })).toBeTruthy();
  expect(screen.queryByText('Access has ended. Input is disabled. Shared history stays on this Mac.')).toBeNull();
  expect(screen.queryByText('Access closed')).toBeNull();
});

it('replaces the unused link of the chosen guest by its admission id', async () => {
  guest.status.mockResolvedValue(sharedWith(link('a-1', 'Alice'), link('a-2', 'Bob', 'invited')));
  render(<GuestAccessBar sessionRef={ref} />);
  await screen.findByRole('list', { name: 'Guests' });
  expect(screen.queryByRole('button', { name: 'Replace the unused link of Alice' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Replace the unused link of Bob' }));
  expect((await screen.findByLabelText('Guest name') as HTMLInputElement).value).toBe('Bob');
  fireEvent.change(screen.getByLabelText('Guest connection address (HTTPS)'), { target: { value: 'https://guest.example.test' } });
  fireEvent.click(screen.getByRole('button', { name: 'Replace link' }));
  await waitFor(() => expect(guest.replace).toHaveBeenCalledWith(expect.objectContaining({ ref, guestName: 'Bob', admissionId: 'a-2' })));
  expect(guest.invite).not.toHaveBeenCalled();
});

it('invites another guest with a new link, not a replacement', async () => {
  guest.status.mockResolvedValue(sharedWith(link('a-1', 'Alice')));
  render(<GuestAccessBar sessionRef={ref} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Invite another guest' }));
  fireEvent.change(screen.getByLabelText('Guest name'), { target: { value: 'Bob' } });
  fireEvent.change(screen.getByLabelText('Guest connection address (HTTPS)'), { target: { value: 'https://guest.example.test' } });
  fireEvent.click(screen.getByRole('button', { name: 'Issue link' }));
  await waitFor(() => expect(guest.invite).toHaveBeenCalledWith(expect.objectContaining({ ref, guestName: 'Bob' })));
  expect(guest.replace).not.toHaveBeenCalled();
});

it.each([['name_taken', 'A live link with this name already exists. Choose another name.'], ['guest_limit', 'A session holds at most 8 live links. Revoke one first.']])('explains the %s refusal', async (reason, message) => {
  guest.status.mockResolvedValue(sharedWith(link('a-1', 'Alice')));
  guest.invite.mockRejectedValue(encodeIpcError({ code: 'conflict', message: 'Guest request failed', data: { reason } }));
  render(<GuestAccessBar sessionRef={ref} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Invite another guest' }));
  fireEvent.change(screen.getByLabelText('Guest name'), { target: { value: 'Alice' } });
  fireEvent.change(screen.getByLabelText('Guest connection address (HTTPS)'), { target: { value: 'https://guest.example.test' } });
  fireEvent.click(screen.getByRole('button', { name: 'Issue link' }));
  expect((await screen.findByRole('alert')).textContent).toBe(message);
});

it('shows the full-access warning of a trusted guest on every link issue and never for a sandboxed one', async () => {
  const warning = /the guest can reach the files and keys on this Mac/;
  guest.status.mockResolvedValue({ ...sharedWith(link('a-1', 'Alice')), trusted: true });
  render(<GuestAccessBar sessionRef={ref} />);
  for (let round = 0; round < 2; round += 1) {
    fireEvent.click(await screen.findByRole('button', { name: 'Invite another guest' }));
    expect((await screen.findByRole('note')).textContent).toMatch(warning);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('note')).toBeNull());
  }
  // The first link of an open round and the replacement of an unused one warn the same way.
  cleanup();
  guest.status.mockResolvedValue({ ...sharedWith(), trusted: true });
  render(<GuestAccessBar sessionRef={ref} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Issue invitation' }));
  expect((await screen.findByRole('note')).textContent).toMatch(warning);
  cleanup();
  guest.status.mockResolvedValue({ ...sharedWith(link('a-1', 'Alice', 'invited')), trusted: true });
  render(<GuestAccessBar sessionRef={ref} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Replace the unused link of Alice' }));
  expect((await screen.findByRole('note')).textContent).toMatch(warning);
  cleanup();
  guest.status.mockResolvedValue(sharedWith(link('a-1', 'Alice')));
  render(<GuestAccessBar sessionRef={ref} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Invite another guest' }));
  await screen.findByLabelText('Guest name');
  expect(screen.queryByRole('note')).toBeNull();
});

it('reopens a round that was closed for everyone', async () => {
  openMethods('guest.sessions.reopen');
  guest.status.mockResolvedValue({ ...status, state: 'revoked', guests: [] });
  guest.reopen = vi.fn().mockResolvedValue(sharedWith());
  (window.parley as unknown as { guest: typeof guest }).guest = guest;
  render(<GuestAccessBar sessionRef={ref} />);
  expect(await screen.findByText('Access has ended. Input is disabled. Shared history stays on this Mac.')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Reopen access' }));
  await waitFor(() => expect(guest.reopen).toHaveBeenCalledWith({ ref }));
  await waitFor(() => expect(screen.queryByText('Access has ended. Input is disabled. Shared history stays on this Mac.')).toBeNull());
});

it('hides reopen from a Host that does not know it', async () => {
  guest.status.mockResolvedValue({ ...status, state: 'revoked' });
  render(<GuestAccessBar sessionRef={ref} />);
  await screen.findByText('Access closed');
  expect(screen.queryByRole('button', { name: 'Reopen access' })).toBeNull();
});

it('lets the owner treat an uncertain delivery as interrupted', async () => {
  openMethods('guest.turns.dismiss');
  guest.status.mockResolvedValue({ ...sharedWith(link('a-1', 'Alice')), interruption: { turnId: 't-1', outcome: 'unknown' } });
  guest.dismiss = vi.fn().mockResolvedValue(sharedWith(link('a-1', 'Alice')));
  render(<GuestAccessBar sessionRef={ref} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Treat the delivery as interrupted' }));
  await waitFor(() => expect(guest.dismiss).toHaveBeenCalledWith({ ref, turnId: 't-1' }));
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Treat the delivery as interrupted' })).toBeNull());
});

it('tells the owner to stop and restart a live agent whose terminal may still hold the delivery', async () => {
  openMethods('guest.turns.dismiss');
  guest.status.mockResolvedValue({ ...sharedWith(link('a-1', 'Alice')), trusted: true as const, agent: { state: 'ready' as const }, uncertainTurnId: 't-owner' });
  guest.dismiss = vi.fn().mockRejectedValue(encodeIpcError({ code: 'conflict', message: 'Guest request failed', data: { reason: 'sender_blocked' } }));
  render(<GuestAccessBar sessionRef={ref} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Treat the delivery as interrupted' }));
  expect((await screen.findByRole('alert')).textContent).toBe('The agent terminal may still hold this delivery. Stop the agent in its terminal, then restart it here.');
});

it('lets the owner dismiss their own uncertain delivery while the last guest turn is settled', async () => {
  openMethods('guest.turns.dismiss');
  guest.status.mockResolvedValue({ ...sharedWith(link('a-1', 'Alice')), interruption: { turnId: 't-guest', outcome: 'done' }, uncertainTurnId: 't-owner' });
  guest.dismiss = vi.fn().mockResolvedValue(sharedWith(link('a-1', 'Alice')));
  render(<GuestAccessBar sessionRef={ref} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Treat the delivery as interrupted' }));
  await waitFor(() => expect(guest.dismiss).toHaveBeenCalledWith({ ref, turnId: 't-owner' }));
});

it('offers to restart the agent of a trusted guest without a process, and reports a refusal', async () => {
  openMethods('guest.sessions.restart');
  const stopped = { ...sharedWith(link('a-1', 'Alice')), trusted: true as const, agent: { state: 'stopped' as const } };
  guest.status.mockResolvedValue(stopped);
  guest.restart = vi.fn().mockRejectedValueOnce(encodeIpcError({ code: 'conflict', message: 'Guest request failed' })).mockResolvedValue({ ...stopped, agent: { state: 'ready' as const } });
  render(<GuestAccessBar sessionRef={ref} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Restart the agent' }));
  expect((await screen.findByRole('alert')).textContent).toBe('Guest state changed. Refresh the status before trying again.');
  fireEvent.click(screen.getByRole('button', { name: 'Refresh status' }));
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  fireEvent.click(screen.getByRole('button', { name: 'Restart the agent' }));
  await waitFor(() => expect(guest.restart).toHaveBeenCalledTimes(2));
  expect(guest.restart).toHaveBeenLastCalledWith({ ref });
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Restart the agent' })).toBeNull());
});

it('never offers a restart to a live trusted agent whose delivery is only uncertain', async () => {
  openMethods('guest.sessions.restart');
  guest.status.mockResolvedValue({ ...sharedWith(link('a-1', 'Alice')), trusted: true as const, agent: { state: 'ready' as const },
    continuation: { available: false, reason: 'The last delivery or terminal draft is uncertain' } });
  render(<GuestAccessBar sessionRef={ref} />);
  await screen.findByRole('list', { name: 'Guests' });
  expect(screen.queryByRole('button', { name: 'Restart the agent' })).toBeNull();
});

it('never offers an agent restart for a sandboxed guest', async () => {
  openMethods('guest.sessions.restart');
  guest.status.mockResolvedValue({ ...sharedWith(link('a-1', 'Alice')), agent: { state: 'stopped' as const } });
  render(<GuestAccessBar sessionRef={ref} />);
  await screen.findByRole('list', { name: 'Guests' });
  expect(screen.queryByRole('button', { name: 'Restart the agent' })).toBeNull();
});
