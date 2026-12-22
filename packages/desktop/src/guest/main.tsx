import { createRoot } from 'react-dom/client';
import { GuestPage } from './GuestPage.js';
import { GuestBrowser } from './GuestBrowser.js';
import { createBrowserPlatform, readGuestDoor } from './platform.js';
import './styles.css';

// The link is taken out of the address bar here, before anything is drawn or sent.
const door = readGuestDoor({
  location: { href: location.href, origin: location.origin, replaceUrl: url => history.replaceState(null, '', url) },
  storage: () => localStorage,
  platform: createBrowserPlatform(),
});
const language = navigator.language.startsWith('ru') ? 'ru' : 'en';
createRoot(document.getElementById('root')!).render(<GuestPage door={door} language={language} renderBrowser={props => <GuestBrowser {...props} />} />);
window.addEventListener('pagehide', () => door.close(), { once: true });
window.addEventListener('pageshow', event => { if (event.persisted) location.reload(); });
// A new link pasted into this tab changes only the fragment, which loads nothing by itself.
window.addEventListener('hashchange', () => location.reload());
