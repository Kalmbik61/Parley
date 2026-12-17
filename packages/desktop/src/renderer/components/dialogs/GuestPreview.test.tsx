import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { GuestPreviewStatus } from '@parley/protocol';
import { setAppLocale } from '../../../shared/app-locale.js';
import { createFakeBridge } from '../../test-utils/fake-bridge.js';
import { GuestPreview } from './GuestPreview.js';

const ref = { projectPath: '/synthetic/project', workId: 'w-test', sessionId: 's-test' };
let state: GuestPreviewStatus;
let start: ReturnType<typeof vi.fn>;
let stop: ReturnType<typeof vi.fn>;
beforeEach(() => {
  state = { state: 'stopped' };
  start = vi.fn(async () => {
    state = { state: 'running', url: 'http://127.0.0.1:5174' };
    return state;
  });
  stop = vi.fn(async () => {
    state = { state: 'stopped' };
    return state;
  });
  const bridge = createFakeBridge();
  bridge.guest.previewStatus = vi.fn(async () => state);
  bridge.guest.previewStart = start;
  bridge.guest.previewStop = stop;
  window.parley = bridge;
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  setAppLocale('en');
});

it.each(['en', 'ru'] as const)(
  'launches only on owner action and exposes status, address and stop (%s)',
  async (locale) => {
    setAppLocale(locale);
    const address = vi.fn();
    const view = render(<GuestPreview sessionRef={ref} onStatus={address} />);
    await waitFor(() => expect(window.parley.guest.previewStatus).toHaveBeenCalledWith({ ref }));
    expect(start).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText(locale === 'en' ? 'Local port' : 'Локальный порт'), {
      target: { value: '5174' },
    });
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(
      screen.getByRole('button', {
        name: locale === 'en' ? 'Start npm run dev' : 'Запустить npm run dev',
      }),
    );
    await waitFor(() =>
      expect(start).toHaveBeenCalledWith({ ref, port: 5174, copyDependencies: true }),
    );
    expect(await screen.findByText('http://127.0.0.1:5174')).toBeTruthy();
    expect(address).toHaveBeenCalledWith({ state: 'running', url: 'http://127.0.0.1:5174' });
    fireEvent.click(
      screen.getByRole('button', { name: locale === 'en' ? 'Stop site' : 'Остановить сайт' }),
    );
    await waitFor(() => expect(stop).toHaveBeenCalledWith({ ref }));
    await waitFor(() => expect(screen.queryByText('http://127.0.0.1:5174')).toBeNull());
    view.unmount();
    expect(stop).toHaveBeenCalledTimes(1);
  },
);

it('shows the concrete dependency error and rejects invalid ports without sending a launch', async () => {
  setAppLocale('en');
  start.mockResolvedValue({ state: 'failed', reason: 'dependencies_missing' });
  render(<GuestPreview sessionRef={ref} onStatus={vi.fn()} />);
  const port = screen.getByLabelText('Local port');
  fireEvent.change(port, { target: { value: '80' } });
  expect(
    (screen.getByRole('button', { name: 'Start npm run dev' }) as HTMLButtonElement).disabled,
  ).toBe(true);
  expect(start).not.toHaveBeenCalled();
  fireEvent.change(port, { target: { value: '5173' } });
  fireEvent.click(screen.getByRole('button', { name: 'Start npm run dev' }));
  expect(await screen.findByRole('alert')).toHaveProperty(
    'textContent',
    expect.stringContaining('Dependencies are missing'),
  );
});


it('can stop an in-flight launch and ignores its late running response', async () => {
  let finish!: (status: GuestPreviewStatus) => void;
  start.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  const onStatus = vi.fn();
  render(<GuestPreview sessionRef={ref} onStatus={onStatus} />);
  await act(async () => {});
  fireEvent.click(screen.getByRole('button', { name: 'Start npm run dev' }));
  fireEvent.click(screen.getByRole('button', { name: 'Stop site' }));
  await waitFor(() => expect(stop).toHaveBeenCalledWith({ ref }));
  await act(async () => { finish({ state: 'running', url: 'http://127.0.0.1:5173' }); });
  expect(onStatus).toHaveBeenLastCalledWith({ state: 'stopped' });
  expect(screen.queryByText('http://127.0.0.1:5173')).toBeNull();
});

it.each([
  { state: 'running', url: 'https://untrusted.example.test' },
  { state: 'unrecognized' },
])('validates preview IPC responses before exposing readiness: %j', async next => {
  start.mockResolvedValue(next);
  const onStatus = vi.fn();
  render(<GuestPreview sessionRef={ref} onStatus={onStatus} />);
  await act(async () => {});
  fireEvent.click(screen.getByRole('button', { name: 'Start npm run dev' }));
  await screen.findByRole('alert');
  expect(onStatus).toHaveBeenLastCalledWith({ state: 'failed', reason: 'startup_failed' });
  expect(screen.queryByText('https://untrusted.example.test')).toBeNull();
});

it('waits for a slow status read without overlapping polls or discarding its running URL', async () => {
  vi.useFakeTimers();
  let finish!: (status: GuestPreviewStatus) => void;
  const previewStatus = vi.fn().mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  window.parley.guest.previewStatus = previewStatus;
  const onStatus = vi.fn();
  render(<GuestPreview sessionRef={ref} onStatus={onStatus} />);
  await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
  expect(previewStatus).toHaveBeenCalledTimes(1);
  await act(async () => { finish({ state: 'running', url: 'http://127.0.0.1:5173' }); });
  expect(onStatus).toHaveBeenLastCalledWith({ state: 'running', url: 'http://127.0.0.1:5173' });
});
