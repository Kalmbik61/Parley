// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { GuestError, type GuestChannel } from '@parley/remote-client/guest';
import { createBrowserPlatform, createGuestAdapter, KeyNotSaved, type GuestAdapter, type GuestDoor } from './platform.js';
import { GuestPage, type GuestBrowserSlotProps } from './GuestPage.js';
import { fakeChannel, feed, quiet, type FakeReply } from './fake-channel.js';

beforeEach(() => vi.useFakeTimers());
const open: GuestAdapter[] = [];
afterEach(() => { cleanup(); for (const adapter of open.splice(0)) adapter.dispose(); vi.useRealTimers(); vi.unstubAllGlobals(); });
const wait = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const press = async (name: string) => { fireEvent.click(screen.getByRole('button', { name })); await wait(); };

/** The real adapter over fake connections: each `connect` of it takes the next step. */
function door(steps: (() => GuestChannel | Error)[] = [], patch: Partial<GuestDoor> = {}) {
  let next = 0;
  const names: string[] = [];
  const forget = vi.fn(async () => {});
  const value: GuestDoor = {
    kind: 'link', name: null, forget, close: () => {},
    open(name) {
      names.push(name);
      const adapter = createGuestAdapter({ platform: createBrowserPlatform(), open: async () => {
        const step = steps[Math.min(next++, steps.length - 1)]!();
        if (step instanceof Error) throw step;
        return step;
      } });
      open.push(adapter);
      return adapter;
    },
    ...patch,
  };
  return { value, names, forget, connections: () => next };
}
const session = (reply: FakeReply = quiet, entered: { name?: string; rights?: 'write' | 'view' } = {}) => {
  const channel = fakeChannel(reply, entered);
  return { ...channel, step: () => channel.channel };
};

it.each([
  ['en', 'You are invited to a conversation with an agent', 'Your name', 'Enter', 'Connected'],
  ['ru', 'Вас пригласили в разговор с агентом', 'Как вас зовут', 'Войти', 'На связи'],
] as const)('asks a new person for a name and lets them in (%s)', async (language, heading, label, enter, connected) => {
  const d = door([session().step]);
  render(<GuestPage door={d.value} language={language} />);
  expect(screen.getByRole('heading').textContent).toBe(heading);
  expect(screen.getByRole<HTMLButtonElement>('button', { name: enter }).disabled).toBe(true);
  expect(d.connections()).toBe(0);
  fireEvent.change(screen.getByLabelText(label), { target: { value: '  Alex  ' } });
  await press(enter);
  expect(d.names).toEqual(['Alex']);
  expect(screen.getByText(connected)).toBeTruthy();
  expect(screen.getByRole('log')).toBeTruthy();
});

it('lets a person with a key in at once, without a name', async () => {
  const d = door([session().step], { name: 'Alex' });
  render(<GuestPage door={d.value} />);
  await wait();
  expect(screen.queryByLabelText('Your name')).toBeNull();
  expect(d.names).toEqual(['Alex']);
  expect(screen.getByRole('log')).toBeTruthy();
});

it.each([
  ['none', 'Open the full link', 'Откройте полную ссылку'],
  ['storage', 'This browser does not let the page save data', 'Браузер не даёт сохранить данные'],
] as const)('explains the %s entry instead of an empty page', (kind, en, ru) => {
  const view = render(<GuestPage door={door([], { kind }).value} />);
  expect(screen.getByRole('heading').textContent).toBe(en);
  view.unmount();
  render(<GuestPage door={door([], { kind }).value} language="ru" />);
  expect(screen.getByRole('heading').textContent).toBe(ru);
});

it('offers to try again when no place is left', async () => {
  const d = door([() => new GuestError('full'), session().step], { name: 'Alex' });
  render(<GuestPage door={d.value} />);
  await wait();
  expect(screen.getByRole('heading').textContent).toBe('No places left');
  expect(document.activeElement).toBe(screen.getByRole('heading'));
  expect(screen.queryByRole('log')).toBeNull();
  await press('Try again');
  expect(screen.getByRole('log')).toBeTruthy();
});

it.each([
  ['expired', 'The link has expired or access is closed'],
  ['revoked', 'The owner closed your access'],
] as const)('shows the refusal %s and nothing of the conversation', async (code, title) => {
  render(<GuestPage door={door([() => new GuestError(code)], { name: 'Alex' }).value} />);
  await wait();
  expect(screen.getByRole('heading').textContent).toBe(title);
  expect(screen.queryByRole('log')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
});

it('takes the conversation away when the owner removes the person', async () => {
  const s = session(message => message.type === 'link.feed' ? feed({ items: [{ kind: 'message', n: 1, at: '2026-01-01T00:00:00Z', author: { kind: 'owner', name: 'Robin' }, text: 'Synthetic line', files: 0 }] }) : quiet(message));
  render(<GuestPage door={door([s.step], { name: 'Alex' }).value} />);
  await wait();
  expect(screen.getByText('Synthetic line')).toBeTruthy();
  await act(async () => { s.push({ type: 'guest.error', code: 'revoked' }); await vi.advanceTimersByTimeAsync(0); });
  expect(screen.queryByText('Synthetic line')).toBeNull();
  expect(screen.getByRole('heading').textContent).toBe('The owner closed your access');
});

it('says that the owner’s computer is offline, keeps the conversation and repeats the message once it is back', async () => {
  // The first connection dies on the message before answering it.
  const first = session(message => {
    if (message.type !== 'chat.send') return quiet(message);
    first.drop();
    return undefined;
  });
  const second = session();
  const d = door([first.step, () => new GuestError(), second.step], { name: 'Alex' });
  render(<GuestPage door={d.value} />);
  await wait();
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Once' } });
  await press('Send');
  expect(screen.getByText('The owner’s computer is offline, trying again')).toBeTruthy();
  expect(screen.getByRole('log')).toBeTruthy();
  expect(screen.getByRole<HTMLTextAreaElement>('textbox').value).toBe('Once');
  await wait(1000);
  await wait(2000);
  expect(screen.getByText('Connected')).toBeTruthy();
  const sends = [...first.sent, ...second.sent].filter(message => message.type === 'chat.send');
  expect(sends).toHaveLength(2);
  expect(sends[1]).toEqual(sends[0]);
  expect(screen.getByRole<HTMLTextAreaElement>('textbox').value).toBe('');
});

it('says offline before the first connection too', async () => {
  render(<GuestPage door={door([() => new GuestError()], { name: 'Alex' }).value} language="ru" />);
  await wait();
  expect(screen.getByText('Компьютер владельца не на связи, пробуем снова')).toBeTruthy();
});

it('follows the rights while the person is in', async () => {
  let rights: 'write' | 'view' = 'write';
  const s = session(message => message.type === 'link.feed' ? feed({ rights }) : quiet(message));
  render(<GuestPage door={door([s.step], { name: 'Alex' }).value} />);
  await wait();
  expect(screen.getByRole('textbox')).toBeTruthy();
  rights = 'view';
  await wait(3000);
  expect(screen.getByText('You can only watch')).toBeTruthy();
  expect(screen.queryByRole('textbox')).toBeNull();
  rights = 'write';
  await wait(3000);
  expect(screen.getByRole('textbox')).toBeTruthy();
});

it('leaves and comes back with the same key', async () => {
  const d = door([session().step, session().step], { name: 'Alex' });
  render(<GuestPage door={d.value} />);
  await wait();
  await press('Leave');
  expect(screen.getByRole('heading').textContent).toBe('You left');
  expect(screen.queryByRole('log')).toBeNull();
  await press('Come back');
  expect(screen.getByRole('log')).toBeTruthy();
  expect(d.forget).not.toHaveBeenCalled();
});

it('forgets the device only after the warning about a free place', async () => {
  const s = session();
  const d = door([s.step], { name: 'Alex' });
  render(<GuestPage door={d.value} />);
  await wait();
  await press('Forget on this device');
  expect(screen.getByText(/a free place/)).toBeTruthy();
  await press('Cancel');
  expect(d.forget).not.toHaveBeenCalled();
  await press('Forget on this device');
  await press('Forget');
  expect(d.forget).toHaveBeenCalledOnce();
  expect(screen.getByRole('heading').textContent).toBe('This device is forgotten');
  expect(screen.queryByRole('log')).toBeNull();
});

const capable: FakeReply = message => message.type === 'guest.hello' ? { type: 'guest.capabilities', protocol: 1, features: ['chat', 'browser'] } : quiet(message);
const slot = () => vi.fn((props: GuestBrowserSlotProps) => <input aria-label="Synthetic browser control" data-visible={props.visible} />);

it('has no browser panel without the browser', async () => {
  const browser = slot();
  render(<GuestPage door={door([session().step], { name: 'Alex' }).value} renderBrowser={browser} />);
  await wait();
  expect(browser).not.toHaveBeenCalled();
  expect(screen.queryByRole('button', { name: 'Browser' })).toBeNull();
});

it('switches between chat and browser on a narrow screen and keeps the draft', async () => {
  const browser = slot();
  render(<GuestPage door={door([session(capable).step], { name: 'Alex' }).value} renderBrowser={browser} />);
  await wait();
  fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'Draft' } });
  expect(browser.mock.lastCall?.[0].visible).toBe(false);
  await press('Browser');
  expect(browser.mock.lastCall?.[0].visible).toBe(true);
  act(() => browser.mock.lastCall?.[0].onDraftAttachments([{ name: 'Synthetic.txt', mime: 'text/plain', data: new Uint8Array([65]) }]));
  expect(screen.getByRole('button', { name: 'Chat' }).getAttribute('aria-pressed')).toBe('true');
  expect(screen.getByText('Synthetic.txt')).toBeTruthy();
  expect(screen.getByLabelText<HTMLTextAreaElement>('Message').value).toBe('Draft');
});

it('stays in the chat when a browser that was switched off comes back, and keeps the tab over a reconnect', async () => {
  const browser = slot();
  const first = session(capable);
  const second = session(capable);
  render(<GuestPage door={door([first.step, second.step], { name: 'Alex' }).value} renderBrowser={browser} />);
  await wait();
  await press('Browser');
  first.drop();
  await wait(1000);
  expect(screen.getByRole('button', { name: 'Browser' }).getAttribute('aria-pressed')).toBe('true');
  const turn = async (on: boolean) => {
    await act(async () => { second.push({ type: 'guest.capabilities', protocol: 1, features: on ? ['chat', 'browser'] : ['chat'] }); await vi.advanceTimersByTimeAsync(0); });
  };
  await turn(false);
  fireEvent.change(screen.getByLabelText('Message'), { target: { value: 'Half a wo' } });
  await turn(true);
  expect(screen.getByRole('button', { name: 'Chat' }).getAttribute('aria-pressed')).toBe('true');
  expect(browser.mock.lastCall?.[0].visible).toBe(false);
  expect(screen.getByLabelText<HTMLTextAreaElement>('Message').value).toBe('Half a wo');
});

it('puts chat and browser side by side on a wide screen', async () => {
  const media = Object.assign(new EventTarget(), { matches: true });
  vi.stubGlobal('matchMedia', () => media);
  vi.stubGlobal('innerWidth', 1280);
  const browser = slot();
  render(<GuestPage door={door([session(capable).step], { name: 'Alex' }).value} renderBrowser={browser} />);
  await wait();
  expect(screen.queryByRole('button', { name: 'Browser' })).toBeNull();
  expect(browser.mock.lastCall?.[0].visible).toBe(true);
  const divider = screen.getByRole('separator');
  fireEvent.pointerDown(divider, { clientX: 400 });
  fireEvent.pointerMove(divider, { clientX: 2000 });
  fireEvent.pointerUp(divider);
  expect(screen.getByRole('region', { name: 'Chat' }).style.width).toBe('880px');
});

it('provides both languages and explicit light and dark themes', () => {
  render(<GuestPage door={door([], { kind: 'none' }).value} />);
  fireEvent.change(screen.getByLabelText('Language'), { target: { value: 'ru' } });
  expect(screen.getByRole('heading').textContent).toBe('Откройте полную ссылку');
  expect(document.documentElement.lang).toBe('ru');
  fireEvent.change(screen.getByLabelText('Тема'), { target: { value: 'dark' } });
  expect(document.documentElement.classList.contains('dark')).toBe(true);
  fireEvent.change(screen.getByLabelText('Тема'), { target: { value: 'light' } });
  expect(document.documentElement.classList.contains('dark')).toBe(false);
});

it('uses no inner words on any screen', async () => {
  for (const language of ['en', 'ru'] as const) {
    for (const step of [() => new GuestError(), () => new GuestError('full'), session().step]) {
      const view = render(<GuestPage door={door([step], { name: 'Alex' }).value} language={language} />);
      await wait();
      expect(view.container.textContent).not.toMatch(/relay|host|route|маршрут/i);
      view.unmount();
    }
  }
});

it.each([
  ['en', 'This device could not be forgotten', 'This device is forgotten', 'Forget on this device', 'Forget', 'Try again'],
  ['ru', 'Не удалось забыть это устройство', 'Это устройство забыто', 'Забыть на этом устройстве', 'Забыть', 'Попробовать снова'],
] as const)('calls the device forgotten only once the key is erased (%s)', async (language, kept, forgotten, ask, erase, retry) => {
  let denied = true;
  const d = door([session().step], { name: 'Alex', forget: async () => { if (denied) throw new Error('denied'); } });
  render(<GuestPage door={d.value} language={language} />);
  await wait();
  await press(ask);
  await press(erase);
  expect(screen.getByRole('heading').textContent).toBe(kept);
  expect(screen.queryByText(forgotten)).toBeNull();
  await press(retry);
  expect(screen.getByRole('heading').textContent).toBe(kept);
  denied = false;
  await press(retry);
  expect(screen.getByRole('heading').textContent).toBe(forgotten);
});

it('explains the storage when the key could not be saved', async () => {
  render(<GuestPage door={door([() => new KeyNotSaved()], { name: 'Alex' }).value} />);
  await wait();
  expect(screen.getByRole('heading').textContent).toBe('This browser does not let the page save data');
  expect(screen.queryByText('The owner’s computer is offline, trying again')).toBeNull();
});
