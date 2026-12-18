// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { GuestAdapter, GuestConnectionState } from './platform.js';
import { GuestPage, type GuestBrowserSlotProps } from './GuestPage.js';
vi.mock('../renderer/chat/GuestConversation.js', () => ({
  GuestConversation: ({ disabled }: { disabled: boolean }) => <textarea aria-label="Draft" disabled={disabled} />,
}));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
function fixture() {
  let state: GuestConnectionState = { status: 'ready', browser: false };
  const listeners = new Set<() => void>();
  const adapter: GuestAdapter = {
    exchange: vi.fn(), send: vi.fn(), subscribe: () => () => {}, subscribeFrame: () => () => {}, connect: vi.fn(async () => {}), dispose: vi.fn(), leave: vi.fn(),
    getState: () => state, subscribeState: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
  return { adapter, update(value: GuestConnectionState) { act(() => { state = value; for (const listener of listeners) listener(); }); } };
}
it('explains the remote computer and recipients before explicit entry', () => {
  const f = fixture(); render(<GuestPage adapter={f.adapter} language="ru" />);
  expect(screen.getByText(/компьютере владельца/i)).toBeTruthy();
  expect(screen.getByText(/владелец.*агент/i)).toBeTruthy();
  expect(f.adapter.connect).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Войти' }));
  expect(f.adapter.connect).toHaveBeenCalledTimes(1);
  expect(document.activeElement).toBe(screen.getByRole('status'));
});
it.each(['en', 'ru'] as const)('discloses the computer owner can see unsent browser work before entry in %s', language => {
  const f = fixture(); render(<GuestPage adapter={f.adapter} language={language} />);
  expect(screen.getByText(language === 'en'
    ? 'The owner sees the same tabs and can control them. They can also technically see your browser activity, including material you have not sent to the chat.'
    : 'Владелец видит те же вкладки и может управлять ими. Он также технически может видеть вашу работу в браузере, включая материалы, ещё не отправленные в чат.')).toBeTruthy();
  expect(f.adapter.connect).not.toHaveBeenCalled();
});
it.each(['en', 'ru'] as const)('uses the compact session header before entry and forgets the invitation in %s', language => {
  const f = fixture(); render(<GuestPage adapter={f.adapter} language={language} />);
  const header = screen.getByRole('banner');
  expect(header.contains(screen.getByRole('status'))).toBe(true);
  const summary = within(header).getByText(language === 'en' ? 'Session details' : 'О сессии').closest('summary')!;
  const details = summary.closest('details')!;
  expect(details.open).toBe(false);
  const warnings = language === 'en' ? [
    'If the session has a browser, you share it with the Workspace owner and it runs on their computer. Sign-ins from the owner’s main Parley browser are not shared with you.',
    'The owner sees the same tabs and can control them. They can also technically see your browser activity, including material you have not sent to the chat.',
    'The Workspace owner and their agent will see the messages, files and browser materials you send.',
  ] : [
    'Если в сессии есть браузер, он общий с владельцем Workspace и работает на компьютере владельца. Входы из основного браузера Parley владельца вам не передаются.',
    'Владелец видит те же вкладки и может управлять ими. Он также технически может видеть вашу работу в браузере, включая материалы, ещё не отправленные в чат.',
    'Отправленные сообщения, файлы и материалы браузера увидят владелец Workspace и его агент.',
  ];
  const main = screen.getByRole('main');
  for (const warning of warnings) {
    expect(within(main).getByText(warning)).toBeTruthy();
    expect(screen.getAllByText(warning)).toHaveLength(1);
  }
  expect(document.activeElement).toBe(screen.getByRole('button', { name: language === 'en' ? 'Enter' : 'Войти' }));
  fireEvent.click(summary);
  expect(details.open).toBe(true);
  expect(within(details).getByLabelText(language === 'en' ? 'Language' : 'Язык')).toBeTruthy();
  const theme = within(details).getByLabelText(language === 'en' ? 'Theme' : 'Тема');
  fireEvent.keyDown(theme, { key: 'Escape' });
  expect(details.open).toBe(false);
  expect(document.activeElement).toBe(summary);
  fireEvent.click(summary);
  expect(screen.queryByRole('button', { name: language === 'en' ? 'Leave and clear this tab' : 'Выйти и очистить эту вкладку' })).toBeNull();
  fireEvent.click(within(details).getByRole('button', { name: language === 'en' ? 'Forget invitation' : 'Забыть приглашение' }));
  expect(f.adapter.leave).toHaveBeenCalledOnce();
  expect(f.adapter.connect).not.toHaveBeenCalled();
});
it('keeps the draft mounted across panel switches and reconnects, then removes it on revocation', () => {
  const f = fixture(); render(<GuestPage adapter={f.adapter} language="en" />);
  f.update({ status: 'connected', browser: true });
  fireEvent.change(screen.getByLabelText('Draft'), { target: { value: 'Synthetic draft' } });
  fireEvent.click(screen.getByRole('button', { name: 'Browser' }));
  fireEvent.click(screen.getByRole('button', { name: 'Chat' }));
  expect((screen.getByLabelText('Draft') as HTMLTextAreaElement).value).toBe('Synthetic draft');
  f.update({ status: 'reconnecting', browser: false });
  expect((screen.getByLabelText('Draft') as HTMLTextAreaElement).value).toBe('Synthetic draft');
  expect((screen.getByLabelText('Draft') as HTMLTextAreaElement).disabled).toBe(true);
  f.update({ status: 'revoked', browser: false });
  expect(screen.queryByLabelText('Draft')).toBeNull();
  expect(screen.getByRole('status').textContent).toContain('Access closed');
});
it.each(['expired', 'unavailable'] as const)('shows a terminal %s state without exposing the chat', status => {
  const f = fixture(); render(<GuestPage adapter={f.adapter} language="en" />);
  f.update({ status, browser: false });
  expect(screen.queryByLabelText('Draft')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Enter' })).toBeNull();
});
it('provides both languages and explicit light and dark themes', () => {
  render(<GuestPage language="en" />);
  fireEvent.change(screen.getByLabelText('Language'), { target: { value: 'ru' } });
  expect(screen.getByText('Гостевая сессия')).toBeTruthy();
  fireEvent.change(screen.getByLabelText('Тема'), { target: { value: 'dark' } });
  expect(document.querySelector('.guest-page')?.getAttribute('data-theme')).toBe('dark');
  expect(document.documentElement.classList.contains('dark')).toBe(true);
  expect(document.documentElement.lang).toBe('ru');
  fireEvent.change(screen.getByLabelText('Тема'), { target: { value: 'light' } });
  expect(document.documentElement.classList.contains('dark')).toBe(false);
});

it('uses the bundled Desktop mark and keeps icon-only details accessible', () => {
  const f = fixture(); const { container } = render(<GuestPage adapter={f.adapter} language="en" />);
  const mark = container.querySelector<HTMLImageElement>('.guest-mark');
  expect(mark?.tagName).toBe('IMG');
  expect(mark?.getAttribute('src')).toContain('/assets/providers/parley.svg');
  expect(mark?.getAttribute('alt')).toBe('');
  f.update({ status: 'connected', browser: true });
  const summary = screen.getByText('Session details').closest('summary')!;
  expect(summary.getAttribute('title')).toBe('Session details');
  expect(summary.querySelector('svg')).toBeTruthy();
});

it('uses the Desktop divider on wide screens without remounting the draft', () => {
  const media = Object.assign(new EventTarget(), { matches: true });
  vi.stubGlobal('matchMedia', () => media);
  vi.stubGlobal('innerWidth', 1280);
  const f = fixture(); render(<GuestPage adapter={f.adapter} language="en" />);
  f.update({ status: 'connected', browser: true });
  const draft = screen.getByLabelText('Draft');
  const divider = screen.getByRole('separator');
  expect(divider.getAttribute('aria-orientation')).toBe('vertical');
  fireEvent.pointerDown(divider, { clientX: 400 });
  expect(screen.getByTestId('resize-overlay')).toBeTruthy();
  fireEvent.pointerMove(divider, { clientX: 2000 });
  fireEvent.pointerUp(divider);
  expect(screen.queryByTestId('resize-overlay')).toBeNull();
  expect(screen.getByRole('region', { name: 'Chat' }).style.width).toBe('880px');
  vi.stubGlobal('innerWidth', 800);
  fireEvent.resize(window);
  expect(screen.getByRole('region', { name: 'Chat' }).style.width).toBe('400px');
  act(() => { media.matches = false; media.dispatchEvent(new Event('change')); });
  expect(screen.queryByRole('separator')).toBeNull();
  expect(screen.getByLabelText('Draft')).toBe(draft);
});

it('offers local erasure during a network outage', () => {
  const f = fixture(); render(<GuestPage adapter={f.adapter} language="en" />);
  f.update({ status: 'reconnecting', browser: false });
  fireEvent.click(screen.getByText('Session details'));
  fireEvent.click(screen.getByRole('button', { name: 'Leave and clear this tab' }));
  expect(f.adapter.leave).toHaveBeenCalledOnce();
});

it('keeps active status in the compact header and puts preferences and visibility in session details', () => {
  const f = fixture(); render(<GuestPage adapter={f.adapter} language="en" />);
  f.update({ status: 'connected', browser: true });
  const header = screen.getByRole('banner');
  expect(header.contains(screen.getByRole('status'))).toBe(true);
  expect(screen.queryByRole('heading', { level: 2 })).toBeNull();
  const summary = screen.getByText('Session details').closest('summary')!;
  const details = summary.closest('details')!;
  expect(details.open).toBe(false);
  fireEvent.click(summary);
  expect(details.open).toBe(true);
  expect(details.contains(screen.getByLabelText('Language'))).toBe(true);
  expect(details.contains(screen.getByText(/including material you have not sent/))).toBe(true);
  fireEvent.keyDown(screen.getByLabelText('Language'), { key: 'Escape' });
  expect(details.open).toBe(false);
  expect(document.activeElement).toBe(summary);
  expect(screen.getByRole('status').textContent).toBe('Connected');
});

it('only offers panel switching on narrow screens and keeps both panels mounted on desktop', () => {
  const media = Object.assign(new EventTarget(), { matches: true });
  vi.stubGlobal('matchMedia', () => media);
  const f = fixture();
  const browser = vi.fn((props: GuestBrowserSlotProps) => <input aria-label="Synthetic browser control" data-visible={props.visible} />);
  render(<GuestPage adapter={f.adapter} language="en" renderBrowser={browser} />);
  f.update({ status: 'connected', browser: true });
  expect(screen.queryByRole('button', { name: 'Browser' })).toBeNull();
  const draft = screen.getByLabelText('Draft');
  act(() => { media.matches = false; media.dispatchEvent(new Event('change')); });
  fireEvent.click(screen.getByRole('button', { name: 'Browser' }));
  expect(browser.mock.lastCall?.[0].visible).toBe(true);
  act(() => { media.matches = true; media.dispatchEvent(new Event('change')); });
  expect(screen.queryByRole('button', { name: 'Chat' })).toBeNull();
  expect(screen.getByLabelText('Draft')).toBe(draft);
  expect(browser.mock.lastCall?.[0].visible).toBe(true);
});

it('shows the unavailable state once with a useful action and no initial focus capture', () => {
  render(<GuestPage language="en" />);
  expect(screen.getAllByText('Invitation unavailable')).toHaveLength(1);
  expect(screen.getByText('Open the full link from the owner’s message. If it no longer works, ask for a new invitation.')).toBeTruthy();
  expect(document.activeElement).toBe(document.body);
});

it('passes browser visibility and attachment drafts through the integration slot', () => {
  const f = fixture();
  const browser = vi.fn((props: GuestBrowserSlotProps) => <div data-visible={props.visible}>Browser controls</div>);
  render(<GuestPage adapter={f.adapter} language="en" renderBrowser={browser} />);
  f.update({ status: 'connected', browser: true, connectionId: 1 });
  expect(browser.mock.lastCall?.[0].visible).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: 'Browser' }));
  expect(browser.mock.lastCall?.[0].visible).toBe(true);
  act(() => browser.mock.lastCall?.[0].onDraftAttachments([{ name: 'Synthetic.txt', mime: 'text/plain', data: new Uint8Array([65]) }]));
  expect(screen.getByRole('button', { name: 'Chat' }).getAttribute('aria-pressed')).toBe('true');
  f.update({ status: 'reconnecting', browser: false, connectionId: 1 });
  expect(browser.mock.lastCall?.[0].visible).toBe(false);
});
