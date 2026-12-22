import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setAppLocale } from '../../../shared/app-locale.js';
import { encodeIpcError } from '../../../shared/ipc-error.js';
import { createFakeBridge } from '../../test-utils/fake-bridge.js';
import { GuestAccessBar, GuestAccessDialog } from './GuestAccess.js';

const ref = { projectPath: '/tmp/synthetic-project', workId: 'w-test', sessionId: 's-test' };
const open = { state: 'revoked' as const, result: { state: 'none' as const }, continuation: { available: true } };
const saved = { ...open, state: 'closed' as const, result: { state: 'published' as const, branch: 'guest/synthetic-result' } };
const REPLACED = 'Guest sessions were replaced by a link. Finish this one to get the edits; then share an ordinary session.';
let guest: { status: ReturnType<typeof vi.fn>; finish: ReturnType<typeof vi.fn>; request: ReturnType<typeof vi.fn> };

beforeEach(() => {
  setAppLocale('en');
  guest = { status: vi.fn().mockResolvedValue(open), finish: vi.fn().mockResolvedValue(saved), request: vi.fn() };
  window.parley = Object.assign(createFakeBridge(), { guest });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.useRealTimers(); setAppLocale('en'); });

const bar = (): HTMLElement => screen.getByRole('region', { name: 'Guest session' });
const settle = (): Promise<void> => act(async () => {});

it('offers only Finish and says that links replaced guest sessions', async () => {
  render(<GuestAccessBar sessionRef={ref} />);
  await settle();
  expect(within(bar()).getByText(REPLACED)).toBeTruthy();
  expect(within(bar()).getByRole('button', { name: 'Finish', description: /Getting the result closes/ })).toBeTruthy();
  expect(within(bar()).getAllByRole('button')).toHaveLength(1);
});

it('says the same in Russian', async () => {
  setAppLocale('ru');
  render(<GuestAccessBar sessionRef={ref} />);
  await settle();
  expect(screen.getByText('Гостевые сессии заменены ссылкой. Завершите эту, чтобы забрать правки; дальше делитесь обычной сессией.')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Завершить' })).toBeTruthy();
});

it('shows the saved result after Finish and has nothing left to press', async () => {
  const onStatusChange = vi.fn();
  render(<GuestAccessBar sessionRef={ref} onStatusChange={onStatusChange} />);
  await settle();
  fireEvent.click(screen.getByRole('button', { name: 'Finish' }));
  await settle();
  expect(guest.finish).toHaveBeenCalledWith({ ref });
  expect(screen.getByText('Completed')).toBeTruthy();
  expect(screen.getByText('guest/synthetic-result')).toBeTruthy();
  expect(screen.queryByRole('button')).toBeNull();
  expect(onStatusChange).toHaveBeenLastCalledWith(saved);
});

it('keeps Finish for a result that is not saved yet and for pending cleanup', async () => {
  guest.status.mockResolvedValue({ ...saved, result: { state: 'recoverable', error: 'synthetic' } });
  render(<GuestAccessBar sessionRef={ref} />);
  await settle();
  expect(screen.getByRole('button', { name: 'Finish' })).toBeTruthy();
  expect(screen.getByRole('alert')).toBeTruthy();
  cleanup();
  guest.status.mockResolvedValue({ ...saved, previousResult: { state: 'published', branch: 'guest/earlier' }, result: { ...saved.result, cleanup: 'pending' } });
  render(<GuestAccessBar sessionRef={ref} />);
  await settle();
  expect(screen.getByRole('button', { name: 'Finish' })).toBeTruthy();
  expect(screen.getByText('guest/earlier')).toBeTruthy();
  expect(screen.getByText('Temporary data cleanup is pending')).toBeTruthy();
});

it.each([['conflict', 'The session state changed. Try again.'], ['failed', 'The guest operation failed. Check Host, Relay and Remote access, then retry.']] as const)('explains a %s refusal without its raw text and lets Finish be retried', async (code, message) => {
  guest.finish.mockRejectedValueOnce(encodeIpcError({ code, message: 'synthetic-secret' }));
  render(<GuestAccessBar sessionRef={ref} />);
  await settle();
  fireEvent.click(screen.getByRole('button', { name: 'Finish' }));
  await settle();
  expect(screen.getByRole('alert').textContent).toBe(message);
  expect(document.body.textContent).not.toContain('synthetic-secret');
  expect((screen.getByRole('button', { name: 'Finish' }) as HTMLButtonElement).disabled).toBe(false);
});

it('does not claim a state after a failed read, and recovers on the next one', async () => {
  vi.useFakeTimers();
  render(<GuestAccessBar sessionRef={ref} />);
  await settle();
  guest.status.mockRejectedValueOnce(new Error('synthetic'));
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  expect(screen.getByText('Session state unknown')).toBeTruthy();
  expect((screen.getByRole('button', { name: 'Finish' }) as HTMLButtonElement).disabled).toBe(true);
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  expect(screen.getByText(REPLACED)).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();
});

it('takes the status of its owner without a polling loop of its own', async () => {
  const rendered = render(<GuestAccessBar sessionRef={ref} ownerStatus={open} />);
  await settle();
  rendered.rerender(<GuestAccessBar sessionRef={ref} ownerStatus={saved} />);
  expect(screen.getByText('Completed')).toBeTruthy();
  expect(guest.status).not.toHaveBeenCalled();
});

it('shows the same bar in the dialog of the session menu', async () => {
  const onOpenChange = vi.fn();
  render(<GuestAccessDialog sessionRef={ref} onOpenChange={onOpenChange} />);
  await settle();
  expect(within(screen.getByRole('dialog', { name: 'Guest session' })).getByRole('button', { name: 'Finish' })).toBeTruthy();
  fireEvent.click(screen.getAllByRole('button', { name: 'Close' })[0]!);
  expect(onOpenChange).toHaveBeenCalledWith(false);
});
