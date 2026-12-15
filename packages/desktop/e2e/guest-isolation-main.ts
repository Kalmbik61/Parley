import { createServer } from 'node:http';
import path from 'node:path';
import { app, BrowserWindow, session, type WebContents } from 'electron';
import { createGuestProfile, type GuestPage, type GuestProfile } from '../src/main/browser/guest-profile.js';
import { BROWSER_PARTITION } from '../src/shared/browser-types.js';
import { cabinetResponse, CABINET_ORIGIN } from './guest-demo-network.mjs';

const home = process.env.PARLEY_ISOLATION_HOME;
if (!home) throw new Error('A temporary isolation home is required.');
app.setPath('userData', path.join(home, 'user-data'));
app.setPath('sessionData', path.join(home, 'session-data'));
app.on('window-all-closed', () => {});

type Identity = 'owner' | 'a' | 'b';
const profiles = new Map<Identity, GuestProfile>();
const pages = new Map<Identity, GuestPage>();
let owner: BrowserWindow;
let control: BrowserWindow;
const policy = { startUrl: CABINET_ORIGIN + '/', allowedOrigins: [CABINET_ORIGIN] };
const contents = (who: Identity): WebContents => who === 'owner' ? owner.webContents : pages.get(who)!.contents;

// Real Chromium local/session storage, IndexedDB and cookies; no state lives in the harness.
function storageScript(value?: string): string {
  return `(async () => {
    const value = ${JSON.stringify(value) ?? 'undefined'};
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('guest-isolation', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('values');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      if (value !== undefined) {
        localStorage.setItem('isolation', value);
        sessionStorage.setItem('isolation', value);
        document.cookie = 'isolation=' + value + '; Path=/; Secure; SameSite=Strict';
        await new Promise((resolve, reject) => {
          const tx = db.transaction('values', 'readwrite');
          tx.objectStore('values').put(value, 'isolation');
          tx.oncomplete = resolve;
          tx.onerror = () => reject(tx.error);
        });
        const login = await fetch('/api/login', { method: 'POST' });
        if (!login.ok) throw new Error('Synthetic login failed');
      }
      const indexed = await new Promise((resolve, reject) => {
        const request = db.transaction('values').objectStore('values').get('isolation');
        request.onsuccess = () => resolve(request.result ?? null);
        request.onerror = () => reject(request.error);
      });
      return { local: localStorage.getItem('isolation'), session: sessionStorage.getItem('isolation'), indexed,
        cookie: document.cookie, login: (await fetch('/api/profile', { method: 'POST' })).status };
    } finally { db.close(); }
  })()`;
}

async function refused(action: () => unknown): Promise<string> {
  try { await action(); return 'accepted'; }
  catch (error) { return error instanceof Error ? error.message : String(error); }
}

async function within<T>(work: Promise<T>, label: string, ms = 5_000): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} did not complete within ${ms}ms`)), ms);
    })]);
  } finally { clearTimeout(timer); }
}

const harness = {
  async create() {
    await app.whenReady();
    const ownerSession = session.fromPartition(BROWSER_PARTITION);
    // Only the synthetic owner's temporary session gets this handler. No real site is contacted.
    await ownerSession.protocol.handle('https', async (request) => {
      const cookies = await ownerSession.cookies.get({ url: CABINET_ORIGIN });
      const response = cabinetResponse(request.url, request.method, cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join(';'));
      if (!response) throw new Error('The isolation fixture cannot access external sites.');
      if (new URL(request.url).pathname === '/api/login') {
        await ownerSession.cookies.set({ url: CABINET_ORIGIN, name: 'guest_demo_login', value: 'synthetic-only', secure: true, httpOnly: true, sameSite: 'strict' });
      }
      return new Response(response.body, { status: response.status, headers: response.headers });
    });
    owner = new BrowserWindow({ show: false, webPreferences: { session: ownerSession, sandbox: true, contextIsolation: true, nodeIntegration: false } });
    await owner.loadURL(policy.startUrl);
    for (const who of ['a', 'b'] as const) {
      const profile = await createGuestProfile(policy);
      profiles.set(who, profile);
      pages.set(who, profile.page(profile.list()[0]!.id)!);
    }
    const a = contents('a').session;
    const b = contents('b').session;
    return {
      distinct: a !== b && a !== ownerSession && b !== ownerSession,
      persistent: [ownerSession.isPersistent(), a.isPersistent(), b.isPersistent()],
      crossPages: [profiles.get('a')!.page(pages.get('b')!.id), profiles.get('b')!.page(pages.get('a')!.id)],
    };
  },
  seed: (who: Identity, value: string) => contents(who).executeJavaScript(storageScript(value)),
  read: (who: Identity) => contents(who).executeJavaScript(storageScript()),
  cookies: () => Promise.all((['owner', 'a', 'b'] as const).map(async (who) =>
    (await contents(who).session.cookies.get({ url: CABINET_ORIGIN })).map((cookie) => `${cookie.name}=${cookie.value}`).sort())),
  popup: (who: 'a' | 'b') => contents(who).executeJavaScript(`window.open(${JSON.stringify(policy.startUrl + '?popup=' + who)}, '_blank'); void 0`, true),
  pageCounts: () => [profiles.get('a')!.list().length, profiles.get('b')!.list().length],
  async popupState(who: 'a' | 'b') {
    const profile = profiles.get(who)!;
    const popup = profile.list().find((page) => page.id !== pages.get(who)!.id)!;
    const page = profile.page(popup.id)!;
    if (page.contents.isLoading()) await new Promise<void>((resolve) => page.contents.once('did-stop-loading', resolve));
    const { local, indexed, cookie, login } = await page.contents.executeJavaScript(storageScript());
    return { ownSession: page.contents.session === contents(who).session,
      foreignPage: profiles.get(who === 'a' ? 'b' : 'a')!.page(page.id), local, indexed, cookie, login };
  },
  async internalAccess() {
    let requests = 0;
    const server = createServer((_request, response) => { requests++; response.end('synthetic internal service'); });
    try {
      await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('No synthetic service port.');
      const url = `http://127.0.0.1:${address.port}/internal`;
      const page = pages.get('a')!;
      const api = await refused(() => page.navigate(url));
      const navigation = new Promise<boolean>((resolve) => page.contents.once('will-frame-navigate', (event) => resolve(event.defaultPrevented)));
      await page.contents.executeJavaScript(`location.href = ${JSON.stringify(url)}; void 0`);
      const renderer = await within(navigation, 'Blocked renderer navigation');
      const fetch = await page.contents.executeJavaScript(`fetch(${JSON.stringify(url)}).then(() => false, () => true)`);
      return { api, renderer, fetch, requests, url: page.contents.getURL() };
    } finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
  },
  async disposeA() {
    const profile = profiles.get('a')!;
    const page = pages.get('a')!;
    const ses = page.contents.session;
    const live = profile.list().map((state) => profile.page(state.id)!.contents);
    await within(profile.dispose(), 'GuestProfile.dispose', 10_000);
    const cookies = await ses.cookies.get({ url: CABINET_ORIGIN });
    const network = await within(ses.fetch(policy.startUrl, { bypassCustomProtocolHandlers: true }).then(() => 'accepted', () => 'rejected'), 'Disposed session fetch');
    return {
      destroyed: live.map((c) => c.isDestroyed()), pages: profile.list(), oldPage: profile.page(page.id),
      cookies,
      open: await refused(() => profile.open()), navigate: await refused(() => page.navigate(policy.startUrl)),
      reload: await refused(() => page.reload()),
      network: network === 'rejected',
    };
  },
  async reenter() {
    const old = contents('b').session;
    const profile = await createGuestProfile(policy);
    profiles.set('a', profile);
    pages.set('a', profile.page(profile.list()[0]!.id)!);
    if (contents('a').session === old) throw new Error('Re-entry reused another guest session.');
    return harness.read('a');
  },
};

declare global { var guestIsolation: typeof harness; }
globalThis.guestIsolation = harness;
app.whenReady().then(() => {
  control = new BrowserWindow({ show: false, webPreferences: { sandbox: true } });
  return control.loadURL('about:blank');
});
