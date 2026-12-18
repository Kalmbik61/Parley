import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { GuestConversation, type GuestDraftAttachment } from '../renderer/chat/GuestConversation.js';
import type { GuestClientMessage } from '@parley/remote-client/guest';
import type { GuestAdapter, GuestConnectionState, GuestStatus } from './platform.js';
import { Eye, Globe, LogOut, MessageSquare, Monitor, Settings2, Users } from 'lucide-react';
import { Button } from '../renderer/ui/button.js';
import { BROWSER_ICON_BUTTON } from '../renderer/browser/BrowserChromeParts.js';
import { Resizer } from '../renderer/shell/Resizer.js';
import parleyMark from '../renderer/assets/providers/parley.svg';

export interface GuestBrowserSlotProps {
  adapter: GuestAdapter;
  language: 'ru' | 'en';
  visible: boolean;
  onDraftAttachments: (attachments: readonly GuestDraftAttachment[]) => void;
}
const words = {
  ru: {
    title: 'Гостевая сессия', language: 'Язык', theme: 'Тема', system: 'Системная', light: 'Светлая', dark: 'Тёмная',
    introduction: 'Рабочая сессия по приглашению', computer: 'Если в сессии есть браузер, он общий с владельцем Workspace и работает на компьютере владельца. Входы из основного браузера Parley владельца вам не передаются.',
    recipients: 'Отправленные сообщения, файлы и материалы браузера увидят владелец Workspace и его агент.',
    ownerVisibility: 'Владелец видит те же вкладки и может управлять ими. Он также технически может видеть вашу работу в браузере, включая материалы, ещё не отправленные в чат.',
    consent: 'Нажав «Войти», вы привяжете эту вкладку к приглашению и откроете общий разговор. Возвращайтесь в этой же вкладке.',
    details: 'О сессии', leave: 'Выйти и очистить эту вкладку', forget: 'Забыть приглашение', left: 'Вы вышли из сессии',
    enter: 'Войти', chat: 'Чат', browser: 'Браузер', shared: 'Общий разговор с владельцем и агентом',
    noBrowser: 'Браузер недоступен в этой сессии. Вы можете продолжить разговор в чате.',
    browserWaiting: 'Панель браузера подключается. Чат остаётся доступен.',
    closed: 'Материалы этой вкладки очищены. Для нового входа потребуется новое приглашение владельца.',
    invalid: 'Откройте полную ссылку из сообщения владельца. Если она больше не действует, попросите новую.',
    status: { ready: 'Готово ко входу', connecting: 'Подключение…', preparing: 'Ожидаем окончания подготовки…', connected: 'Подключено', reconnecting: 'Связь потеряна. Восстанавливаем соединение…', revoked: 'Доступ закрыт', expired: 'Срок приглашения истёк', unavailable: 'Приглашение недоступно', left: 'Вы вышли из сессии' },
  },
  en: {
    title: 'Guest workspace', language: 'Language', theme: 'Theme', system: 'System', light: 'Light', dark: 'Dark',
    introduction: 'An invitation to work together', computer: 'If the session has a browser, you share it with the Workspace owner and it runs on their computer. Sign-ins from the owner’s main Parley browser are not shared with you.',
    recipients: 'The Workspace owner and their agent will see the messages, files and browser materials you send.',
    ownerVisibility: 'The owner sees the same tabs and can control them. They can also technically see your browser activity, including material you have not sent to the chat.',
    consent: 'Choosing Enter binds this tab to the invitation and opens the shared conversation. Return using this same tab.',
    details: 'Session details', leave: 'Leave and clear this tab', forget: 'Forget invitation', left: 'You left the session',
    enter: 'Enter', chat: 'Chat', browser: 'Browser', shared: 'Shared conversation with the owner and agent',
    noBrowser: 'Browser access is unavailable in this session. You can continue in chat.',
    browserWaiting: 'The browser panel is connecting. Chat remains available.',
    closed: 'Materials in this tab have been cleared. Ask the owner for a new invitation to enter again.',
    invalid: 'Open the full link from the owner’s message. If it no longer works, ask for a new invitation.',
    status: { ready: 'Ready to enter', connecting: 'Connecting…', preparing: 'Waiting for preparation to finish…', connected: 'Connected', reconnecting: 'Connection lost. Reconnecting…', revoked: 'Access closed', expired: 'Invitation expired', unavailable: 'Invitation unavailable', left: 'You left the session' },
  },
};
const missing: GuestConnectionState = { status: 'unavailable', browser: false };
const emptySubscribe = () => () => {};
const missingState = () => missing;
export function GuestPage({ adapter, language: initialLanguage = 'en', entryStatus, renderBrowser }: {
  adapter?: GuestAdapter;
  language?: 'ru' | 'en';
  entryStatus?: 'expired' | 'unavailable';
  renderBrowser?: (props: GuestBrowserSlotProps) => ReactNode;
}): JSX.Element {
  const [language, setLanguage] = useState(initialLanguage);
  const [theme, setTheme] = useState('system');
  const [wide, setWide] = useState(() => window.matchMedia?.('(min-width: 800px)').matches ?? false);
  const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth);
  const [preferredChatWidth, setChatWidth] = useState(400);
  const chatRef = useRef<HTMLElement>(null);
  const maxChatWidth = Math.max(280, viewportWidth - 400);
  const chatWidth = Math.min(preferredChatWidth, maxChatWidth);
  const [pageVisible, setPageVisible] = useState(() => !document.hidden);
  const [panel, setPanel] = useState<'chat' | 'browser'>('chat');
  const [draftAttachments, setDraftAttachments] = useState<readonly GuestDraftAttachment[]>([]);
  const state = useSyncExternalStore(adapter?.subscribeState ?? emptySubscribe, adapter?.getState ?? missingState);
  const exchange = useMemo(() => adapter ? (message: GuestClientMessage) => adapter.exchange(message) : undefined, [adapter, state.connectionId]);
  const [hasConnected, setHasConnected] = useState(false);
  const [entered, setEntered] = useState(false);
  const status: GuestStatus = adapter ? state.status : entryStatus ?? 'unavailable';
  const terminal = ['revoked', 'expired', 'unavailable', 'left'].includes(status);
  const active = entered || !['ready', 'connecting'].includes(status);
  const compact = !terminal;
  const copy = words[language];
  useEffect(() => { if (status === 'connected') setHasConnected(true); }, [status]);
  const statusRef = useRef<HTMLElement | null>(null);
  useEffect(() => { if (entered) statusRef.current?.focus(); }, [entered]);
  const previousTerminal = useRef(terminal);
  useEffect(() => {
    if (terminal) { setDraftAttachments([]); if (!previousTerminal.current) statusRef.current?.focus(); }
    previousTerminal.current = terminal;
  }, [terminal]);
  useEffect(() => {
    const media = window.matchMedia?.('(min-width: 800px)');
    const resize = () => setWide(media?.matches ?? false);
    const resizeViewport = () => setViewportWidth(window.innerWidth);
    const visibility = () => setPageVisible(!document.hidden);
    media?.addEventListener('change', resize);
    window.addEventListener('resize', resizeViewport);
    document.addEventListener('visibilitychange', visibility);
    return () => { media?.removeEventListener('change', resize); window.removeEventListener('resize', resizeViewport); document.removeEventListener('visibilitychange', visibility); };
  }, []);
  useEffect(() => {
    document.documentElement.lang = language;
    document.title = `${copy.title} · Parley`;
  }, [language, copy.title]);
  useEffect(() => {
    const media = window.matchMedia?.('(prefers-color-scheme: dark)');
    const apply = () => document.documentElement.classList.toggle('dark', theme === 'dark' || (theme === 'system' && media?.matches === true));
    apply(); media?.addEventListener('change', apply);
    return () => media?.removeEventListener('change', apply);
  }, [theme]);
  const connectionStatus = !terminal && <p className={`guest-status guest-status-${status}`} role="status" aria-live="polite" tabIndex={-1} ref={node => { statusRef.current = node; }}>{copy.status[status]}</p>;
  const preferences = <div className="guest-preferences">
    <label><span>{copy.language}</span><select aria-label={copy.language} value={language} onChange={event => setLanguage(event.target.value as 'ru' | 'en')}><option value="ru">Русский</option><option value="en">English</option></select></label>
    <label><span>{copy.theme}</span><select aria-label={copy.theme} value={theme} onChange={event => setTheme(event.target.value)}><option value="system">{copy.system}</option><option value="light">{copy.light}</option><option value="dark">{copy.dark}</option></select></label>
    {active && compact && <aside className="guest-disclosure"><strong>{copy.computer}</strong><span>{copy.ownerVisibility}</span><span>{copy.recipients}</span></aside>}
    {adapter && !terminal && <Button className="guest-leave" variant="outline" size="sm" onClick={() => adapter.leave()}><LogOut size={14} aria-hidden="true" />{active ? copy.leave : copy.forget}</Button>}
  </div>;
  return <div className="guest-page" data-theme={theme} lang={language}>
    <header className={`guest-header${compact ? ' guest-header-active' : ''}`}>
      <div className="guest-brand"><img className="guest-mark" src={parleyMark} alt="" /><div><strong>Parley</strong>{compact ? connectionStatus : <span>{copy.title}</span>}</div></div>
      {compact ? <details className="guest-details" onKeyDown={event => {
        if (event.key === 'Escape') { event.currentTarget.open = false; event.currentTarget.querySelector('summary')?.focus(); event.stopPropagation(); }
      }}><summary className={BROWSER_ICON_BUTTON} aria-label={copy.details} title={copy.details}><Settings2 size={16} aria-hidden="true" /><span className="sr-only">{copy.details}</span></summary>{preferences}</details> : preferences}
    </header>
    {!compact && connectionStatus}
    {terminal ? <main className="guest-welcome"><h1 role="status" aria-live="polite" tabIndex={-1} ref={node => { statusRef.current = node; }}>{copy.status[status]}</h1><p>{adapter ? copy.closed : copy.invalid}</p></main>
      : !active ? <main className="guest-welcome">
        <h1>{copy.introduction}</h1>
        <aside className="guest-entry-disclosure"><p><Monitor size={16} aria-hidden="true" />{copy.computer}</p><p><Eye size={16} aria-hidden="true" />{copy.ownerVisibility}</p><p><Users size={16} aria-hidden="true" />{copy.recipients}</p></aside><p className="guest-consent">{copy.consent}</p>
        <Button className="guest-enter" autoFocus disabled={status === 'connecting'} onClick={() => { setEntered(true); void adapter?.connect(); }}>{copy.enter}</Button>
      </main> : <>
        <nav className="guest-tabs" aria-label={copy.title} hidden={wide}>
          <button type="button" aria-pressed={panel === 'chat'} onClick={() => setPanel('chat')}><MessageSquare size={14} aria-hidden="true" />{copy.chat}</button>
          <button type="button" aria-pressed={panel === 'browser'} onClick={() => setPanel('browser')}><Globe size={14} aria-hidden="true" />{copy.browser}</button>
        </nav>
        <main className="guest-workspace" data-panel={panel}>
          <section ref={chatRef} className="guest-chat guest-panel" aria-label={copy.chat} style={wide ? { width: chatWidth } : undefined}>
            {exchange && (hasConnected || status === 'connected') ? <GuestConversation exchange={exchange} language={language} author="guest" visible={pageVisible && (wide || panel === 'chat')} disabled={status !== 'connected'} draftAttachments={draftAttachments} onDraftConsumed={() => setDraftAttachments([])} /> : <p className="guest-pending">{copy.status[status]}</p>}
          </section>
          {wide && <Resizer side="left" width={chatWidth} min={280} max={maxChatWidth} target={chatRef} onCommit={setChatWidth} />}
          <section className="guest-browser guest-panel" aria-label={copy.browser}>
            {adapter && renderBrowser ? renderBrowser({ adapter, language, visible: (wide || panel === 'browser') && pageVisible && status === 'connected', onDraftAttachments: attachments => { setDraftAttachments(previous => [...previous, ...attachments]); setPanel('chat'); } })
              : <div className="guest-browser-empty"><Globe size={32} aria-hidden="true" /><p>{state.browser ? copy.browserWaiting : copy.noBrowser}</p></div>}
          </section>
        </main>
      </>}
  </div>;
}
