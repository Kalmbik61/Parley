import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { GuestPreviewStatus } from '@parley/protocol';
import { setAppLocale } from '../../../shared/app-locale.js';
import { createFakeBridge } from '../../test-utils/fake-bridge.js';
import { GuestPreview, GuestPreviewDisclosure } from './GuestPreview.js';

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
  setAppLocale('en');
});

it.each(['en', 'ru'] as const)(
  'launches only on owner action and exposes status, address and stop (%s)',
  async (locale) => {
    setAppLocale(locale);
    const address = vi.fn();
    const view = render(<GuestPreview sessionRef={ref} onAddress={address} />);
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
    fireEvent.click(
      screen.getByRole('button', {
        name: locale === 'en' ? 'Use this address' : 'Использовать адрес',
      }),
    );
    expect(address).toHaveBeenCalledWith('http://127.0.0.1:5174');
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
  render(<GuestPreview sessionRef={ref} onAddress={vi.fn()} />);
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

it.each(['en', 'ru'] as const)(
  'keeps optional copy-site setup collapsed and only reads status when expanded (%s)',
  async (locale) => {
    setAppLocale(locale);
    render(<GuestPreviewDisclosure sessionRef={ref} onAddress={vi.fn()} />);
    expect(window.parley.guest.previewStatus).not.toHaveBeenCalled();
    expect(screen.queryByRole('spinbutton')).toBeNull();
    const summary = screen.getByText(
      locale === 'en' ? 'Site from the guest copy' : 'Сайт из гостевой копии',
    );
    fireEvent.click(summary);
    await waitFor(() => expect(window.parley.guest.previewStatus).toHaveBeenCalledWith({ ref }));
    expect(start).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
    expect(screen.getByRole('spinbutton')).toBeTruthy();
    fireEvent.click(summary);
    await waitFor(() => expect(screen.queryByRole('spinbutton')).toBeNull());
    expect(stop).not.toHaveBeenCalled();
  },
);
