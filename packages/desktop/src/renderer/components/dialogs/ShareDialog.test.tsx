import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { LINK_BROWSER_POLICY, refKey, type SessionLinkStatus } from '@parley/protocol';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setAppLocale } from '../../../shared/app-locale.js';
import { encodeIpcError } from '../../../shared/ipc-error.js';
import type { RelayInfo } from '../../../shared/relay-setup-types.js';
import { useFeedStore } from '../../chat/store.js';
import { closeShare, openShare } from '../../store/share.js';
import { useUiStore } from '../../store/ui.js';
import { useWorksStore } from '../../store/works.js';
import { createFakeBridge } from '../../test-utils/fake-bridge.js';
import { chooseOption, installRadixSelectPolyfills } from '../../test-utils/radix-select.js';
import { makeSession, makeWork } from '../../test-utils/work-fixtures.js';
import { ShareDialogHost } from './ShareDialog.js';

installRadixSelectPolyfills();
// Radix Checkbox measures itself; jsdom has no ResizeObserver.
globalThis.ResizeObserver ??= class { observe(): void {} unobserve(): void {} disconnect(): void {} };

const ref = { projectPath: '/tmp/synthetic-project', workId: 'w-test', sessionId: 's-test' };
const DAY = 86_400_000;
const NEVER = Number.MAX_SAFE_INTEGER;
const URL_ONE = 'https://guest.example.test/#synthetic-secret';
type On = Extract<SessionLinkStatus, { state: 'on' }>;
const on = (patch: Partial<On> = {}): On => ({
  state: 'on', linkId: 'link-one', rights: 'write', maxPeople: 2, expiresAt: Date.now() + DAY, showHistory: false, browser: false, url: URL_ONE,
  people: [{ personId: 'person-one', name: 'Ann', rights: 'write', connected: true, removed: false }], ...patch,
});
const ready = { enabled: true, process: 'running' as const, error: null, status: { running: true, host: 'online' as const, relay: 'connected' as const, relayUrl: 'relay.example.test', devices: 0, version: 'test' } };
const hosted: RelayInfo = { address: 'relay.example.test', guestMode: 'hosted', guestOrigins: ['https://relay.example.test'] } as RelayInfo;

let link: ReturnType<typeof linkApi>;
let bridge: ReturnType<typeof createFakeBridge>;
function linkApi() {
  let current: SessionLinkStatus = { state: 'none' };
  const answer = () => Promise.resolve(current);
  return {
    set(next: SessionLinkStatus) { current = next; },
    status: vi.fn(answer),
    create: vi.fn(async (params: object) => { current = on({ people: [], maxPeople: 1 }); void params; return current; }),
    update: vi.fn(async (params: Record<string, unknown>) => { const { ref, browser, ...change } = params; void ref; current = { ...(current as On), ...change, ...(browser === undefined ? {} : { browser: browser !== null }) } as On; return current; }),
    close: vi.fn(async () => { current = { state: 'none' }; return current; }),
    personRights: vi.fn(answer),
    personRemove: vi.fn(async () => { current = { ...(current as On), people: (current as On).people.map(person => ({ ...person, removed: true, connected: false })) }; return current; }),
  };
}

beforeEach(() => {
  setAppLocale('en');
  link = linkApi();
  bridge = createFakeBridge();
  Object.assign(bridge.link, link);
  bridge.setRemoteHandler('state', () => ready);
  bridge.setRelaySetupHandler('info', () => hosted);
  window.parley = bridge;
  useWorksStore.setState({ entries: [makeWork(ref.workId, { projectPath: ref.projectPath, sessions: [makeSession(ref.sessionId, 'Synthetic session')] })] });
  useFeedStore.setState({ feeds: {} });
});
afterEach(() => { cleanup(); closeShare(); vi.restoreAllMocks(); vi.useRealTimers(); setAppLocale('en'); });

async function open(): Promise<void> {
  render(<ShareDialogHost />);
  act(() => openShare(ref));
  await screen.findByRole('dialog');
  await act(async () => {});
}
const select = (name: string): HTMLElement => screen.getByRole('combobox', { name });
const button = (name: string): HTMLButtonElement => screen.getByRole('button', { name }) as HTMLButtonElement;
const createReady = () => waitFor(() => expect(button('Create link').disabled).toBe(false));
const near = (value: number, expected: number) => expect(Math.abs(value - expected)).toBeLessThan(5000);
const setMode = (mode: string | null) => useFeedStore.setState({ feeds: { [refKey(ref)]: { items: [], revision: 1, mode, decisions: null, status: 'ready' } } });

it('asks only for the term, the number of people and the rights, and creates with the defaults', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  await open();
  await createReady();
  expect(screen.getAllByRole('combobox').map(item => item.textContent)).toEqual(['1 day', '1', 'Write to the agent']);
  // The page address is known from the Relay: nothing to type, and «Advanced» stays closed.
  expect(screen.queryByLabelText('Guest page address (HTTPS)')).toBeNull();
  expect(screen.getByText('Advanced').closest('details')!.open).toBe(false);
  fireEvent.click(button('Create link'));
  await waitFor(() => expect(link.create).toHaveBeenCalledOnce());
  const sent = link.create.mock.calls[0]![0] as Record<string, unknown>;
  expect(sent).toEqual({ ref, rights: 'write', maxPeople: 1, expiresAt: expect.any(Number), showHistory: false, webOrigin: 'https://relay.example.test' });
  near(sent['expiresAt'] as number, Date.now() + DAY);
  expect((await screen.findByLabelText('Link') as HTMLInputElement).value).toBe(URL_ONE);
  fireEvent.click(button('Copy'));
  await screen.findByRole('button', { name: 'Copied' });
  expect(writeText).toHaveBeenCalledWith(URL_ONE);
});

it('sends every chosen value, with an address typed when the Relay does not name the page', async () => {
  bridge.setRelaySetupHandler('info', () => ({ address: 'relay.example.test', guestMode: 'external', guestOrigins: [] }) as unknown as RelayInfo);
  await open();
  await createReady();
  await chooseOption(select('Link works for'), 'No time limit');
  await chooseOption(select('People who can join'), '16');
  await chooseOption(select('What they can do'), 'Only watch');
  expect(screen.queryByRole('note')).toBeNull();
  fireEvent.click(screen.getByText('Advanced'));
  fireEvent.click(screen.getByRole('checkbox', { name: 'Show the whole conversation' }));
  fireEvent.click(button('Create link'));
  expect((await screen.findByRole('alert')).textContent).toBe('Enter an address like https://guest.example.com.');
  expect(link.create).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText('Guest page address (HTTPS)'), { target: { value: 'https://page.example.test/' } });
  fireEvent.click(button('Create link'));
  await waitFor(() => expect(link.create).toHaveBeenCalledWith({ ref, rights: 'view', maxPeople: 16, expiresAt: NEVER, showHistory: true, webOrigin: 'https://page.example.test' }));
});

it('offers the other page addresses of the Relay under Advanced', async () => {
  bridge.setRelaySetupHandler('info', () => ({ address: 'relay.example.test', guestMode: 'external', guestOrigins: ['https://one.example.test', 'https://two.example.test'] }) as unknown as RelayInfo);
  await open();
  await createReady();
  fireEvent.click(screen.getByText('Advanced'));
  await chooseOption(select('Guest page'), 'https://two.example.test');
  await chooseOption(select('Link works for'), '7 days');
  fireEvent.click(button('Create link'));
  await waitFor(() => expect(link.create).toHaveBeenCalled());
  const sent = link.create.mock.calls[0]![0] as Record<string, unknown>;
  expect(sent['webOrigin']).toBe('https://two.example.test');
  near(sent['expiresAt'] as number, Date.now() + 7 * DAY);
});

it.each([
  ['default', 'The agent stops at the first question, and only you can answer it: here or from your phone.'],
  [null, 'The mode is not known yet: the agent may act without asking.'],
  ['auto', 'This session runs in Auto mode: the agent does most things without asking.'],
  ['bypassPermissions', 'This session runs without permission prompts: the agent will not ask you about anything.'],
  ['never · danger-full-access', 'This session runs without permission prompts: the agent will not ask you about anything.'],
])('warns about a writing guest according to the permission mode %s', async (mode, line) => {
  setMode(mode);
  await open();
  const note = screen.getByRole('note');
  expect(within(note).getByText('Through the agent this person can reach your files, keys, git push and the sites you are signed in to in Parley’s browser.')).toBeTruthy();
  expect(within(note).getByText(line)).toBeTruthy();
});

it('takes a Kimi session in manual mode as asking before its first turn', async () => {
  useWorksStore.setState({ entries: [makeWork(ref.workId, { projectPath: ref.projectPath, sessions: [makeSession(ref.sessionId, 'Synthetic', { provider: 'kimi', kimiPermissionMode: 'manual' })] })] });
  await open();
  expect(screen.getByRole('note').textContent).toContain('stops at the first question');
});

it('takes a Kimi session started without prompts as never asking', async () => {
  useWorksStore.setState({ entries: [makeWork(ref.workId, { projectPath: ref.projectPath, sessions: [makeSession(ref.sessionId, 'Synthetic', { provider: 'kimi', kimiPermissionMode: 'yolo' })] })] });
  await open();
  expect(screen.getByRole('note').textContent).toContain('without permission prompts');
});

it('changes the term, the number of people and the rights of a live link', async () => {
  link.set(on());
  await open();
  expect(screen.getByText('Time left: 24 h')).toBeTruthy();
  expect(screen.getByText('Joined: 1 of 2')).toBeTruthy();
  await chooseOption(select('New term, counted from now'), '1 hour');
  await waitFor(() => expect(link.update).toHaveBeenCalledTimes(1));
  near((link.update.mock.calls[0]![0] as { expiresAt: number }).expiresAt, Date.now() + 3_600_000);
  await screen.findByText('Time left: 60 min');
  await chooseOption(select('New term, counted from now'), 'No time limit');
  await screen.findByText('No time limit', { selector: 'p' });
  await chooseOption(select('People who can join'), '5');
  await screen.findByText('Joined: 1 of 5');
  await chooseOption(select('Rights for new people'), 'Only watch');
  await waitFor(() => expect(link.update).toHaveBeenLastCalledWith({ ref, rights: 'view' }));
  // Somebody inside still writes: the warning stays.
  expect(screen.getByRole('note')).toBeTruthy();
});

const browserBox = () => screen.getByRole('checkbox', { name: 'Shared browser' }) as HTMLButtonElement;

it('creates with the shared browser only when it is ticked and the guest writes', async () => {
  await open();
  await createReady();
  fireEvent.click(screen.getByText('Advanced'));
  expect(browserBox().getAttribute('aria-checked')).toBe('false');
  expect(screen.getByText('A guest will see the tabs opened after you turn it on. Your current tabs come back when you turn the shared browser off. None of your site sign-ins are there.')).toBeTruthy();
  fireEvent.click(browserBox());
  await chooseOption(select('What they can do'), 'Only watch');
  expect(browserBox().disabled).toBe(true);
  expect(browserBox().getAttribute('aria-checked')).toBe('false');
  expect(screen.getByText('Needs the right to write to the agent.')).toBeTruthy();
  await chooseOption(select('What they can do'), 'Write to the agent');
  fireEvent.click(button('Create link'));
  await waitFor(() => expect(link.create).toHaveBeenCalledWith(expect.objectContaining({ browser: LINK_BROWSER_POLICY })));
});

it('switches the shared browser of a live link on and off', async () => {
  link.set(on());
  await open();
  fireEvent.click(browserBox());
  await waitFor(() => expect(link.update).toHaveBeenLastCalledWith({ ref, browser: LINK_BROWSER_POLICY }));
  await waitFor(() => expect(browserBox().getAttribute('aria-checked')).toBe('true'));
  await waitFor(() => expect(browserBox().disabled).toBe(false));
  fireEvent.click(browserBox());
  await waitFor(() => expect(link.update).toHaveBeenLastCalledWith({ ref, browser: null }));
});

it('keeps the focus on the shared browser while its own request runs', async () => {
  link.set(on());
  let done!: (status: SessionLinkStatus) => void;
  link.update.mockImplementationOnce(() => new Promise<SessionLinkStatus>(resolve => { done = resolve; }));
  await open();
  browserBox().focus();
  fireEvent.click(browserBox());
  expect(browserBox().disabled).toBe(false);
  expect(document.activeElement).toBe(browserBox());
  // A second press while the first is on its way asks for nothing.
  fireEvent.click(browserBox());
  expect(link.update).toHaveBeenCalledOnce();
  await act(async () => done(on({ browser: true })));
  expect(browserBox().getAttribute('aria-checked')).toBe('true');
  expect(document.activeElement).toBe(browserBox());
});

it('offers no shared browser when nobody can write, but still lets a live one be switched off', async () => {
  link.set(on({ rights: 'view', people: [] }));
  await open();
  expect(browserBox().disabled).toBe(true);
  expect(screen.getByText('Needs the right to write to the agent.')).toBeTruthy();
  cleanup();
  link.set(on({ rights: 'view', people: [], browser: true }));
  await open();
  expect(browserBox().disabled).toBe(false);
});

it('lists the people, changes their rights and removes one only after a confirmation', async () => {
  link.set(on({ people: [{ personId: 'person-one', name: 'Ann', rights: 'write', connected: true, removed: false }, { personId: 'person-two', name: 'Bob', rights: 'view', connected: false, removed: false }] }));
  await open();
  const [ann, bob] = within(screen.getByRole('list', { name: 'People' })).getAllByRole('listitem');
  expect(ann!.textContent).toContain('Ann · Online');
  expect(bob!.textContent).toContain('Bob · Offline');
  await chooseOption(select('Rights: Bob'), 'Write to the agent');
  await waitFor(() => expect(link.personRights).toHaveBeenCalledWith({ ref, personId: 'person-two', rights: 'write' }));
  fireEvent.click(button('Remove Ann'));
  const confirm = screen.getByRole('alertdialog');
  fireEvent.click(within(confirm).getByRole('button', { name: 'Cancel' }));
  expect(link.personRemove).not.toHaveBeenCalled();
  fireEvent.click(button('Remove Ann'));
  fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Remove' }));
  await waitFor(() => expect(link.personRemove).toHaveBeenCalledWith({ ref, personId: 'person-one' }));
  expect((await screen.findAllByText('· Removed', { exact: false })).length).toBeGreaterThan(0);
  expect(screen.queryByRole('button', { name: 'Remove Ann' })).toBeNull();
  expect(screen.getByText('A removed person could take a new place too. A new link is safer.')).toBeTruthy();
});

it('closes access only after a confirmation and returns to the three choices', async () => {
  link.set(on());
  await open();
  fireEvent.click(button('Close access'));
  expect(link.close).not.toHaveBeenCalled();
  fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Close access' }));
  await screen.findByRole('button', { name: 'Create link' });
  expect(link.close).toHaveBeenCalledWith({ ref });
});

it('replaces a link from the same choices, saying what the old one loses', async () => {
  link.set(on({ rights: 'view', maxPeople: 3, showHistory: true, people: [] }));
  await open();
  fireEvent.click(button('Replace link'));
  expect(screen.getByRole('note').textContent).toBe('The old link stops working, and everyone who joined by it loses access.');
  fireEvent.click(button('Cancel'));
  expect(link.create).not.toHaveBeenCalled();
  fireEvent.click(button('Replace link'));
  await waitFor(() => expect(button('Replace link').disabled).toBe(false));
  expect(screen.getAllByRole('combobox').map(item => item.textContent)).toEqual(['1 day', '3', 'Only watch']);
  fireEvent.click(button('Replace link'));
  await waitFor(() => expect(link.create).toHaveBeenCalledWith(expect.objectContaining({ rights: 'view', maxPeople: 3, showHistory: true })));
  await screen.findByRole('button', { name: 'Close access' });
});

it('cannot create while remote access is off and leads to its settings', async () => {
  bridge.setRemoteHandler('state', () => ({ ...ready, enabled: false }));
  const openSettings = vi.spyOn(useUiStore.getState(), 'openSettingsDialog');
  await open();
  await screen.findByText('Remote access is off. Turn it on in settings.');
  expect(button('Create link').disabled).toBe(true);
  fireEvent.click(button('Remote access settings'));
  expect(openSettings).toHaveBeenCalledWith('remote');
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('says that a link without an address will get one, and why it has none', async () => {
  link.set(on({ url: null }));
  bridge.setRemoteHandler('state', () => ({ ...ready, status: { ...ready.status, relay: 'connecting' as const } }));
  await open();
  expect(screen.getByText('The link will appear when remote access is online.')).toBeTruthy();
  await screen.findByText('Remote access is not connected. Check it in settings.');
  expect(screen.queryByRole('button', { name: 'Copy' })).toBeNull();
});

it('reads the link every three seconds while open and stops when closed', async () => {
  vi.useFakeTimers();
  link.set(on({ people: [] }));
  render(<ShareDialogHost />);
  act(() => openShare(ref));
  await act(async () => {});
  expect(screen.getByText('Nobody has joined yet.')).toBeTruthy();
  link.set(on());
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  expect(screen.getByText('Joined: 1 of 2')).toBeTruthy();
  expect(link.status).toHaveBeenCalledTimes(2);
  act(() => closeShare());
  await act(async () => { await vi.advanceTimersByTimeAsync(9000); });
  expect(link.status).toHaveBeenCalledTimes(2);
});

it.each([
  ['unsupported_version', 'Your Relay is too old for session links. Update it.'],
  ['link_limit', 'There are 16 links already. Close one of them first.'],
  ['anything-else', 'Could not do that. Try again.'],
])('explains the refusal %s without showing or logging the raw error', async (reason, text) => {
  const log = [vi.spyOn(console, 'log'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'error')];
  link.create.mockRejectedValueOnce(encodeIpcError({ code: 'conflict', message: `failed ${URL_ONE}`, data: { reason } }));
  await open();
  await createReady();
  fireEvent.click(button('Create link'));
  expect((await screen.findByRole('alert')).textContent).toBe(text);
  expect(document.body.textContent).not.toContain('synthetic-secret');
  expect(log.flatMap(spy => spy.mock.calls).join(' ')).not.toContain('synthetic-secret');
});

it('closes once the work is archived', async () => {
  await open();
  act(() => useWorksStore.setState({ entries: [makeWork(ref.workId, { projectPath: ref.projectPath, status: 'archived', sessions: [makeSession(ref.sessionId, 'Synthetic session')] })] }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
});

it('speaks Russian', async () => {
  setAppLocale('ru');
  await open();
  await waitFor(() => expect(button('Создать ссылку').disabled).toBe(false));
  expect(screen.getAllByRole('combobox').map(item => item.textContent)).toEqual(['1 день', '1', 'Писать агенту']);
  expect(screen.getByRole('note').textContent).toContain('Через агента человек доберётся до ваших файлов, ключей, git push и сайтов, где вы вошли в браузере Parley.');
});
