import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Globe, LogOut, MessageSquare, Settings2, Trash2 } from 'lucide-react';
import type { GuestClientMessage } from '@parley/remote-client/guest';
import type { GuestDraftAttachment } from '../renderer/chat/GuestConversation.js';
import type { GuestAdapter, GuestConnectionState, GuestDoor } from './platform.js';
import { LinkChat } from './LinkChat.js';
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
    title: 'Разговор с агентом', language: 'Язык', theme: 'Тема', system: 'Системная', light: 'Светлая', dark: 'Тёмная', details: 'Настройки',
    invited: 'Вас пригласили в разговор с агентом', yourName: 'Как вас зовут', enter: 'Войти', seen: 'Владелец увидит ваше имя, сообщения и файлы.',
    browserSeen: 'Браузер разговора работает на компьютере владельца. Владелец видит те же вкладки и всё, что вы в них делаете.', signedAs: 'Вы вошли как',
    chat: 'Чат', browser: 'Браузер', leave: 'Выйти', back: 'Вернуться', retry: 'Попробовать снова', here: 'Продолжить здесь',
    forget: 'Забыть на этом устройстве', forgetWarning: 'Это устройство забудет вход. Чтобы войти снова, понадобятся ссылка и свободное место.', erase: 'Забыть', cancel: 'Отмена',
    status: { connecting: 'Подключаемся…', connected: 'На связи', reconnecting: 'Компьютер владельца не на связи, пробуем снова', full: 'Мест больше нет', expired: 'Срок ссылки вышел или доступ закрыт', revoked: 'Владелец закрыл вам доступ', left: 'Вы вышли', elsewhere: 'Разговор открыт в другой вкладке' },
    reconnectingHint: 'Если это надолго, возможно, доступ уже закрыт: спросите владельца.',
    help: { full: 'По этой ссылке уже вошли все, кого ждал владелец. Попросите добавить место.', expired: 'Попросите у владельца новую ссылку.', revoked: 'Если это ошибка, напишите владельцу.', left: 'Это устройство помнит вход: вернуться можно без имени.', elsewhere: 'Одновременно разговор открыт только в одной вкладке.' },
    none: 'Откройте полную ссылку', noneHelp: 'Скопируйте ссылку из сообщения владельца целиком. Если она не открывается, попросите новую.',
    storage: 'Браузер не даёт сохранить данные', storageHelp: 'Выйдите из приватного режима или разрешите этому сайту сохранять данные, потом откройте ссылку снова.',
    kept: 'Не удалось забыть это устройство', keptHelp: 'Браузер не дал удалить ключ: устройство всё ещё помнит вход. Разрешите этому сайту сохранять данные и попробуйте снова.',
    forgetting: 'Забываем это устройство…', forgotten: 'Это устройство забыто', forgottenHelp: 'Чтобы войти снова, откройте ссылку ещё раз. Понадобится свободное место.',
  },
  en: {
    title: 'Conversation with an agent', language: 'Language', theme: 'Theme', system: 'System', light: 'Light', dark: 'Dark', details: 'Settings',
    invited: 'You are invited to a conversation with an agent', yourName: 'Your name', enter: 'Enter', seen: 'The owner will see your name, messages and files.',
    browserSeen: 'The browser of this conversation runs on the owner’s computer. The owner sees the same tabs and everything you do in them.', signedAs: 'You are',
    chat: 'Chat', browser: 'Browser', leave: 'Leave', back: 'Come back', retry: 'Try again', here: 'Continue here',
    forget: 'Forget on this device', forgetWarning: 'This device will forget your entry. To enter again you need the link and a free place.', erase: 'Forget', cancel: 'Cancel',
    status: { connecting: 'Connecting…', connected: 'Connected', reconnecting: 'The owner’s computer is offline, trying again', full: 'No places left', expired: 'The link has expired or access is closed', revoked: 'The owner closed your access', left: 'You left', elsewhere: 'The conversation is open in another tab' },
    reconnectingHint: 'If this lasts, access may already be closed: ask the owner.',
    help: { full: 'Everyone the owner expected has already entered by this link. Ask for one more place.', expired: 'Ask the owner for a new link.', revoked: 'If this is a mistake, write to the owner.', left: 'This device remembers you: you can come back without a name.', elsewhere: 'The conversation is open in one tab at a time.' },
    none: 'Open the full link', noneHelp: 'Copy the whole link from the owner’s message. If it does not open, ask for a new one.',
    storage: 'This browser does not let the page save data', storageHelp: 'Leave private mode or allow this site to save data, then open the link again.',
    kept: 'This device could not be forgotten', keptHelp: 'The browser did not let the page delete the key: this device still remembers you. Allow this site to save data and try again.',
    forgetting: 'Forgetting this device…', forgotten: 'This device is forgotten', forgottenHelp: 'Open the link again to enter. You will need a free place.',
  },
};
type Copy = (typeof words)['en'];
const starting: GuestConnectionState = { status: 'connecting', browser: false };
const emptySubscribe = () => () => {};
const startingState = () => starting;

function Forget({ copy, onForget }: { copy: Copy; onForget: () => void }): JSX.Element {
  const [asked, setAsked] = useState(false);
  if (!asked) return <Button className="guest-action" variant="ghost" size="sm" onClick={() => setAsked(true)}><Trash2 size={14} aria-hidden="true" />{copy.forget}</Button>;
  return <div role="group" aria-label={copy.forget} className="guest-confirm">
    <p>{copy.forgetWarning}</p>
    <Button variant="destructive" size="sm" onClick={onForget}>{copy.erase}</Button>
    <Button variant="outline" size="sm" autoFocus onClick={() => setAsked(false)}>{copy.cancel}</Button>
  </div>;
}

export function GuestPage({ door, language: initialLanguage = 'en', renderBrowser }: {
  door: GuestDoor;
  language?: 'ru' | 'en';
  renderBrowser?: (props: GuestBrowserSlotProps) => ReactNode;
}): JSX.Element {
  const [language, setLanguage] = useState(initialLanguage);
  const [theme, setTheme] = useState('system');
  const [wide, setWide] = useState(() => window.matchMedia?.('(min-width: 800px)').matches ?? false);
  const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth);
  const [preferredChatWidth, setChatWidth] = useState(400);
  const chatRef = useRef<HTMLElement>(null);
  const [panel, setPanel] = useState<'chat' | 'browser'>('chat');
  const [pageVisible, setPageVisible] = useState(() => !document.hidden);
  const [draftAttachments, setDraftAttachments] = useState<readonly GuestDraftAttachment[]>([]);
  const [adapter, setAdapter] = useState<GuestAdapter | null>(null);
  const [name, setName] = useState('');
  const [forgotten, setForgotten] = useState<'forgetting' | 'forgotten' | 'kept' | null>(null);
  const [hasConnected, setHasConnected] = useState(false);
  const [hasBrowser, setHasBrowser] = useState(false);
  const state = useSyncExternalStore(adapter?.subscribeState ?? emptySubscribe, adapter?.getState ?? startingState);
  const exchange = useMemo(() => adapter ? (message: GuestClientMessage) => adapter.exchange(message) : undefined, [adapter]);
  const copy = words[language];
  const { status } = state;
  // A person with a key goes in at once.
  useEffect(() => { if (door.name !== null) setAdapter(door.open(door.name)); }, [door]);
  useEffect(() => { void adapter?.connect(); }, [adapter]);
  const screen = door.kind !== 'link' ? door.kind : forgotten !== null ? forgotten : !adapter && door.name === null ? 'join'
    : status === 'connecting' || status === 'connected' || status === 'reconnecting' ? 'chat' : status;
  useEffect(() => {
    if (status !== 'connected') return;
    setHasConnected(true); setHasBrowser(state.browser);
    // A browser switched on again must not take the person out of the chat.
    if (!state.browser) setPanel('chat');
  }, [status, state.browser]);
  // A lost connection keeps the conversation on the screen; an end takes it away.
  useEffect(() => {
    if (screen !== 'chat') { setHasConnected(false); setHasBrowser(false); setDraftAttachments([]); setPanel('chat'); }
  }, [screen]);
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

  // The device is called forgotten only once the key is really gone.
  const forget = () => {
    setAdapter(null);
    setForgotten('forgetting');
    door.forget().then(() => setForgotten('forgotten'), () => setForgotten('kept'));
  };
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { heading.current?.focus(); }, [screen]);
  const maxChatWidth = Math.max(280, viewportWidth - 400);
  const chatWidth = Math.min(preferredChatWidth, maxChatWidth);
  const split = hasBrowser && wide;
  const notice = (title: string, help: string, actions?: ReactNode) => <main className="guest-welcome">
    <h1 tabIndex={-1} ref={heading}>{title}</h1>
    <p>{help}</p>
    {actions && <div className="guest-actions">{actions}</div>}
  </main>;

  return <div className="guest-page" data-theme={theme} lang={language}>
    <header className="guest-header">
      <div className="guest-brand"><img className="guest-mark" src={parleyMark} alt="" /><strong>Parley</strong>
        {screen === 'chat' && status !== 'reconnecting' && status !== 'storage' && status !== 'forgotten' && <p className={`guest-status guest-status-${status}`} role="status">{copy.status[status]}</p>}
      </div>
      <details className="guest-details" onKeyDown={event => {
        if (event.key === 'Escape') { event.currentTarget.open = false; event.currentTarget.querySelector('summary')?.focus(); event.stopPropagation(); }
      }}>
        <summary className={BROWSER_ICON_BUTTON} aria-label={copy.details} title={copy.details}><Settings2 size={16} aria-hidden="true" /></summary>
        <div className="guest-preferences">
          <label><span>{copy.language}</span><select aria-label={copy.language} value={language} onChange={event => setLanguage(event.target.value as 'ru' | 'en')}><option value="ru">Русский</option><option value="en">English</option></select></label>
          <label><span>{copy.theme}</span><select aria-label={copy.theme} value={theme} onChange={event => setTheme(event.target.value)}><option value="system">{copy.system}</option><option value="light">{copy.light}</option><option value="dark">{copy.dark}</option></select></label>
          {screen === 'chat' && <>
            {state.name !== undefined && <p className="guest-note">{copy.signedAs}: <strong>{state.name}</strong></p>}
            {hasBrowser && <p className="guest-note">{copy.browserSeen}</p>}
            {adapter && <Button className="guest-action" variant="outline" size="sm" onClick={() => adapter.leave()}><LogOut size={14} aria-hidden="true" />{copy.leave}</Button>}
            <Forget copy={copy} onForget={forget} />
          </>}
        </div>
      </details>
    </header>
    {screen === 'none' ? notice(copy.none, copy.noneHelp)
      : screen === 'storage' ? notice(copy.storage, copy.storageHelp)
      : screen === 'forgetting' ? <main className="guest-welcome"><p className="guest-pending" role="status">{copy.forgetting}</p></main>
      : screen === 'forgotten' ? notice(copy.forgotten, copy.forgottenHelp)
      : screen === 'kept' ? notice(copy.kept, copy.keptHelp, <Button onClick={forget}>{copy.retry}</Button>)
      : screen === 'join' ? <main className="guest-welcome">
        <h1>{copy.invited}</h1>
        <form className="guest-join" onSubmit={event => {
          event.preventDefault();
          if (name.trim()) setAdapter(door.open(name.trim()));
        }}>
          <label htmlFor="guest-name">{copy.yourName}</label>
          <input id="guest-name" autoFocus autoComplete="nickname" maxLength={64} value={name} onChange={event => setName(event.target.value)} />
          <Button type="submit" disabled={!name.trim()}>{copy.enter}</Button>
        </form>
        <p className="guest-note">{copy.seen}</p>
      </main>
      : screen === 'chat' ? <>
        {status === 'reconnecting' && <div role="status" className="guest-offline"><strong>{copy.status.reconnecting}</strong><span>{copy.reconnectingHint}</span></div>}
        {hasBrowser && !wide && <nav className="guest-tabs" aria-label={copy.title}>
          <button type="button" aria-pressed={panel === 'chat'} onClick={() => setPanel('chat')}><MessageSquare size={14} aria-hidden="true" />{copy.chat}</button>
          <button type="button" aria-pressed={panel === 'browser'} onClick={() => setPanel('browser')}><Globe size={14} aria-hidden="true" />{copy.browser}</button>
        </nav>}
        <main className="guest-workspace" data-panel={hasBrowser ? panel : 'chat'} data-browser={hasBrowser}>
          <section ref={chatRef} className="guest-chat guest-panel" aria-label={copy.chat} style={split ? { width: chatWidth } : undefined}>
            {exchange && hasConnected ? <LinkChat exchange={exchange} language={language} rights={state.rights ?? 'view'} connected={status === 'connected'} connectionId={state.connectionId ?? 0}
              visible={wide || panel === 'chat'} draftAttachments={draftAttachments} onDraftConsumed={() => setDraftAttachments([])} />
              : status === 'connecting' ? <p className="guest-pending">{copy.status.connecting}</p> : null}
          </section>
          {split && <Resizer side="left" width={chatWidth} min={280} max={maxChatWidth} target={chatRef} onCommit={setChatWidth} />}
          {hasBrowser && adapter && renderBrowser && <section className="guest-browser guest-panel" aria-label={copy.browser}>
            {renderBrowser({ adapter, language, visible: (wide || panel === 'browser') && pageVisible && status === 'connected', onDraftAttachments: attachments => { setDraftAttachments(previous => [...previous, ...attachments]); setPanel('chat'); } })}
          </section>}
        </main>
      </>
      : notice(copy.status[screen], copy.help[screen], <>
        {screen === 'full' && <Button onClick={() => void adapter?.connect()}>{copy.retry}</Button>}
        {screen === 'elsewhere' && <Button onClick={() => void adapter?.connect()}>{copy.here}</Button>}
        {screen === 'left' && <><Button onClick={() => void adapter?.connect()}>{copy.back}</Button><Forget copy={copy} onForget={forget} /></>}
      </>)}
  </div>;
}
