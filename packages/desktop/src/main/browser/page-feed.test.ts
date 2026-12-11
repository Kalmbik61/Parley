/**
 * Лента страниц сервиса (план 2026-12-11-browser-service-pages, задача 2.1a): поверх настоящих хранилища, реестра,
 * пароля и сертификата; подставные только гости.
 */
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Certificate, WebContents } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserOwner } from '../../shared/layout-types.js';
import { workKey } from '../../shared/work-keys.js';
import type { PageRecord } from './agent-pages.js';
import { createBasicAuth } from './basic-auth.js';
import { createClientCert, type CertChoiceStore } from './client-cert.js';
import { createPageFeed, type PageFeed, type PageFeedListener } from './page-feed.js';
import type { PageHost } from './page-host.js';
import { desktopPagesPath, openPageStore, type PageStore, type StoredPage } from './page-store.js';
import { createServicePages } from './service-pages.js';

const SESSION: BrowserOwner = { kind: 'session', sessionId: 's-01' };
const ROOM: BrowserOwner = { kind: 'room', roomId: 'r-01' };
const SITE = 'http://127.0.0.1:5173';
const WORK = workKey('/p', 'w-01');
const NOW = 1_000_000;
const MAIN = { name: 'главное окно' } as unknown as WebContents;
const CERT = { fingerprint: 'sha256/fp-1', subjectName: 'Subject', issuerName: 'Issuer', serialNumber: '01', validExpiry: 2001 };
const NO_CHOICES: CertChoiceStore = {
  load: async () => undefined,
  get: () => null,
  set: async () => undefined,
  delete: async () => undefined,
  clear: async () => undefined,
};

let home: string;
let store: PageStore;

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), 'hh-page-feed-'));
  store = await openPageStore({ file: desktopPagesPath(home), layoutsFile: path.join(home, 'desktop', 'layouts.json') });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await store.flushed();
  await rm(home, { recursive: true, force: true });
});

function fakeGuest(id: number) {
  let destroyed = false;
  const emitter = new EventEmitter();
  return Object.assign(emitter, {
    id,
    getURL: () => `${SITE}/a`,
    loadURL: async () => undefined,
    isLoading: () => false,
    isDestroyed: () => destroyed,
    isCrashed: () => false,
    navigationHistory: { canGoBack: () => false, canGoForward: () => false },
    die: () => {
      destroyed = true;
      emitter.emit('destroyed');
    },
  });
}

function setup() {
  let auths = 0;
  let certs = 0;
  const basicAuth = createBasicAuth({ newId: () => `a${++auths}`, mainWindow: () => MAIN });
  const clientCert = createClientCert({ isGuest: () => false, store: NO_CHOICES, newId: () => `c${++certs}`, mainWindow: () => MAIN });
  const guests: Array<ReturnType<typeof fakeGuest>> = [];
  const host: Pick<PageHost, 'create'> = {
    async create() {
      const guest = fakeGuest(100 + guests.length);
      guests.push(guest);
      const contents = guest as unknown as WebContents;
      // Как настоящая фабрика: окна-хозяина у страницы нет.
      basicAuth.attach(contents, { hostless: true });
      clientCert.attach(contents, { hostless: true });
      return { contents, resize: () => undefined, destroy: () => guest.die() };
    },
  };
  let feed: PageFeed | null = null;
  const pages = createServicePages({ store, host, basicAuth, now: () => NOW, changed: (record) => feed?.changed(record), agentSeen: (workKey) => feed?.agentSeen(workKey) });
  const panels = vi.fn(store.panels);
  const created = createPageFeed({ store: { panels, page: store.page, onChange: store.onChange }, pages, basicAuth, clientCert });
  feed = created;
  return { feed: created, pages, basicAuth, clientCert, guests, panels };
}

function added(owner: BrowserOwner = SESSION, extra: Partial<Parameters<PageStore['add']>[2]> = {}): StoredPage {
  const result = store.add(WORK, owner, { url: `${SITE}/a`, ...extra });
  if (!result.ok) throw new Error(`страница не добавлена: ${result.reason}`);
  return result.page;
}

async function opened(world: ReturnType<typeof setup>): Promise<{ page: StoredPage; record: PageRecord }> {
  const page = added();
  const record = world.pages.pageOf({ opId: 'op-1', ref: { projectPath: '/p', workId: 'w-01', sessionId: 's-01' }, label: 'S01', owners: [SESSION], op: 'snapshot', args: {} }, page.agentId);
  await world.pages.ensureLive(record, new AbortController().signal);
  return { page, record };
}

/** Гость просит пароль; ответ — подставной `callback` Chromium. */
function login(guest: EventEmitter): ReturnType<typeof vi.fn> {
  const callback = vi.fn();
  guest.emit('login', { preventDefault: () => undefined }, { url: `${SITE}/a` }, { scheme: 'basic', isProxy: false, host: '127.0.0.1', port: 5173, realm: 'Stand' }, callback);
  return callback;
}

const AUTH = { requestId: 'a1', webContentsId: 100, host: '127.0.0.1:5173', realm: 'Stand', isProxy: false, retry: false };

function listener() {
  return { pages: vi.fn<PageFeedListener['pages']>(), state: vi.fn<PageFeedListener['state']>() };
}

describe('лента страниц: снимок и состояние', () => {
  it('pagesOf: панели с паузой, agentAt и страницами без size', async () => {
    const world = setup();
    const viewport = { width: 800, height: 600, mobile: false, dpr: 1 } as const;
    const first = added(SESSION, { viewport, openedBy: 'agent' });
    const second = added(ROOM, { url: '' });
    store.patch(WORK, first.id, { size: { width: 640, height: 480 } });
    store.setPaused(WORK, ROOM, true);
    const [record] = world.pages.listed({ opId: 'op-1', ref: { projectPath: '/p', workId: 'w-01', sessionId: 's-01' }, label: 'S01', owners: [SESSION], op: 'tabs', args: {} }).records;
    world.pages.touch(record!);

    expect(world.feed.pagesOf(WORK)).toStrictEqual({
      workKey: WORK,
      panels: {
        'session:s-01': { paused: false, agentAt: NOW, pages: [{ id: first.id, agentId: 't1', url: `${SITE}/a`, viewport, openedBy: 'agent' }] },
        'room:r-01': { paused: true, agentAt: null, pages: [{ id: second.id, agentId: 't2', url: '' }] },
      },
    });
    expect(world.feed.pagesOf('нет такой')).toStrictEqual({ workKey: 'нет такой', panels: {} });
  });

  it('stateOf: страницы нет — null; без гостя запросов нет', () => {
    const { feed } = setup();
    expect(feed.stateOf(WORK, 'bp-000000')).toBeNull();

    const page = added();
    expect(feed.stateOf(WORK, page.id)).toStrictEqual({
      workKey: WORK,
      pageId: page.id,
      webContentsId: null,
      url: `${SITE}/a`,
      title: '',
      loading: false,
      canGoBack: false,
      canGoForward: false,
      crashed: false,
      loadError: null,
      favicon: null,
      authRequest: null,
      certRequest: null,
    });
  });

  it('stateOf несёт ждущие запросы пароля и сертификата страницы без окна', async () => {
    const world = setup();
    const { page } = await opened(world);
    const guest = world.guests[0]!;
    expect(world.feed.stateOf(WORK, page.id)).toMatchObject({ webContentsId: 100, authRequest: null, certRequest: null });

    login(guest);
    world.clientCert.select(guest as unknown as WebContents, '127.0.0.1:18444', [CERT as unknown as Certificate], vi.fn());
    expect(world.feed.stateOf(WORK, page.id)).toMatchObject({
      authRequest: AUTH,
      certRequest: { requestId: 'c1', webContentsId: 100, host: '127.0.0.1:18444', pageHost: null, certificates: [CERT] },
    });
  });
});

describe('лента страниц: события', () => {
  it('изменение хранилища даёт pages с новым снимком', () => {
    const { feed } = setup();
    const seen = listener();
    feed.subscribe(seen);

    const page = added();
    store.setPaused(WORK, SESSION, true);

    expect(seen.pages.mock.calls.map(([snapshot]) => snapshot.panels['session:s-01']?.paused)).toEqual([false, true]);
    expect(seen.pages.mock.lastCall?.[0]).toStrictEqual({
      workKey: WORK,
      panels: { 'session:s-01': { paused: true, agentAt: null, pages: [{ id: page.id, agentId: 't1', url: `${SITE}/a` }] } },
    });
    expect(seen.state).not.toHaveBeenCalled();
  });

  it('agentSeen шлёт снимок страниц работы с новым agentAt; без подписчиков ничего не считается', () => {
    const world = setup();
    const page = added();
    const [record] = world.pages.listed({ opId: 'op-1', ref: { projectPath: '/p', workId: 'w-01', sessionId: 's-01' }, label: 'S01', owners: [SESSION], op: 'tabs', args: {} }).records;
    world.panels.mockClear();

    world.pages.touch(record!);
    // Подписчиков нет: снимок не собирается.
    expect(world.panels).not.toHaveBeenCalled();

    const seen = listener();
    world.feed.subscribe(seen);
    // Прошла минута: следующая операция снова сообщает окну; снимок несёт свежее agentAt.
    world.feed.agentSeen(WORK);
    expect(seen.pages).toHaveBeenCalledTimes(1);
    expect(seen.pages).toHaveBeenLastCalledWith({
      workKey: WORK,
      panels: { 'session:s-01': { paused: false, agentAt: NOW, pages: [{ id: page.id, agentId: 't1', url: `${SITE}/a` }] } },
    });
    expect(seen.state).not.toHaveBeenCalled();
  });

  it('изменение гостя даёт state этой страницы', async () => {
    const world = setup();
    const seen = listener();
    world.feed.subscribe(seen);

    const { page } = await opened(world);
    expect(seen.state.mock.lastCall?.[0]).toMatchObject({ workKey: WORK, pageId: page.id, webContentsId: 100, title: '' });

    world.guests[0]!.emit('page-title-updated', {}, 'Заголовок');
    expect(seen.state.mock.lastCall?.[0]).toMatchObject({ pageId: page.id, title: 'Заголовок' });

    world.pages.unload(WORK, page.id);
    expect(seen.state.mock.lastCall?.[0]).toMatchObject({ pageId: page.id, webContentsId: null });
  });

  it('появление и уход запроса пароля и сертификата дают state', async () => {
    const world = setup();
    await opened(world);
    const guest = world.guests[0]!;
    const seen = listener();
    world.feed.subscribe(seen);

    login(guest);
    expect(seen.state.mock.calls.map(([state]) => state.authRequest)).toEqual([AUTH]);
    world.basicAuth.answer('a1', null, MAIN);
    expect(seen.state.mock.lastCall?.[0].authRequest).toBeNull();

    seen.state.mockClear();
    world.clientCert.select(guest as unknown as WebContents, '127.0.0.1:18444', [CERT as unknown as Certificate], vi.fn());
    expect(seen.state.mock.lastCall?.[0].certRequest?.requestId).toBe('c1');
    world.clientCert.answer('c1', null, false, MAIN);
    expect(seen.state.mock.lastCall?.[0].certRequest).toBeNull();
    expect(seen.state).toHaveBeenCalledTimes(2);
  });

  it('запрос вкладки, которой нет среди страниц сервиса, событий не даёт', () => {
    const world = setup();
    const seen = listener();
    world.feed.subscribe(seen);
    const foreign = fakeGuest(7);
    world.basicAuth.attach(foreign as unknown as WebContents, { hostless: true });

    login(foreign);
    expect(seen.state).not.toHaveBeenCalled();
  });

  it('после закрытия страницы её state не шлётся', async () => {
    const world = setup();
    const { page, record } = await opened(world);
    const seen = listener();
    world.feed.subscribe(seen);

    store.remove(WORK, page.id);
    world.pages.prune();
    world.feed.changed(record);

    expect(seen.state).not.toHaveBeenCalled();
    expect(seen.pages.mock.lastCall?.[0]).toStrictEqual({ workKey: WORK, panels: {} });
  });

  it('без подписчиков ничего не считается; после отписки событий нет', async () => {
    const world = setup();
    const stateOf = vi.spyOn(world.pages, 'stateOf');

    await opened(world);
    login(world.guests[0]!);
    expect(world.panels).not.toHaveBeenCalled();
    expect(stateOf).not.toHaveBeenCalled();

    const seen = listener();
    const off = world.feed.subscribe(seen);
    off();
    added();
    world.guests[0]!.emit('page-title-updated', {}, 'Заголовок');
    expect(world.panels).not.toHaveBeenCalled();
    expect(seen.pages).not.toHaveBeenCalled();
    expect(seen.state).not.toHaveBeenCalled();
  });

  it('исключение одного подписчика другим не мешает', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const world = setup();
    const broken = (): never => {
      throw new Error('подписчик сломан');
    };
    world.feed.subscribe({ pages: broken, state: broken });
    const seen = listener();
    world.feed.subscribe(seen);

    await opened(world);

    expect(seen.pages).toHaveBeenCalled();
    expect(seen.state).toHaveBeenCalled();
  });
});
