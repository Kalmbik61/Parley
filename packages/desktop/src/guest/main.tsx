import { createRoot } from 'react-dom/client';
import { createGuestKeyStore } from '@parley/remote-client/guest';
import { GuestPage } from './GuestPage.js';
import { GuestBrowser } from './GuestBrowser.js';
import { createBrowserPlatform, createGuestAdapter, readGuestEntry, guestReturnKey, GuestEntryError, type GuestAdapter } from './platform.js';
import './styles.css';

async function start() {
  let adapter: GuestAdapter | undefined;
  let entryStatus: 'expired' | 'unavailable' = 'unavailable';
  try {
    const platform = createBrowserPlatform();
    const store = createGuestKeyStore(sessionStorage, location.origin, platform);
    const entry = await readGuestEntry({
      href: location.href, origin: location.origin,
      replaceUrl: url => history.replaceState(null, '', url),
    }, sessionStorage, store, Date.now());
    if (entry) adapter = createGuestAdapter({ platform, store, entry, origin: location.origin, onForget: () => sessionStorage.removeItem(guestReturnKey(location.origin)) });
  } catch (error) {
    if (error instanceof GuestEntryError) entryStatus = error.status;
    // Even an invalid fragment or unavailable browser storage must not leave a secret in the URL.
    try { history.replaceState(null, '', location.href.split('#')[0]!); } catch { /* Entry stays closed. */ }
  }
  const language = navigator.language.startsWith('ru') ? 'ru' : 'en';
  createRoot(document.getElementById('root')!).render(<GuestPage {...(adapter ? { adapter } : {})} language={language} entryStatus={entryStatus} renderBrowser={props => <GuestBrowser {...props} />} />);
  window.addEventListener('pagehide', () => adapter?.dispose(), { once: true });
  window.addEventListener('pageshow', event => { if (event.persisted) location.reload(); });
}
void start();
