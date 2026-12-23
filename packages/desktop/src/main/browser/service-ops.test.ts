/**
 * Порт страниц сервиса (план 2026-12-11-browser-service-pages, задача 1.5a) через `createServiceAgentOps`: настоящие
 * хранилище, реестр и эмуляция над подставными хозяином страниц и инспектором. Окна нет.
 */
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WebContents } from 'electron';
import { AGENT_LIMITS } from '@parley/protocol';
import type { BrowserAgentOpEvent, BrowserAgentOwner, BrowserAgentResult } from '@parley/protocol';
import type { BrowserOwner } from '../../shared/layout-types.js';
import { workKey } from '../../shared/work-keys.js';
import type { InputGuard } from './agent-input.js';
import type { PageRecord } from './agent-pages.js';
import { createAgentOps, PAGE_RELOADED_NOTE, type AgentOpsDeps } from './agent-ops.js';
import { createAgentWindow } from './agent-window.js';
import { basicAuthHint, createBasicAuth, type BasicAuth } from './basic-auth.js';
import { CLIENT_CERT_HINT, type ClientCert } from './client-cert.js';
import { createEmulation } from './emulation.js';
import type { Inspector } from './inspector.js';
import type { PageHost } from './page-host.js';
import { desktopPagesPath, openPageStore, type PageStore, type StoredPage } from './page-store.js';
import { BACKGROUND_NOTE, createServiceAgentOps, createServicePort, POPUP_NO_ROOM, popupOpened, servicePopup } from './service-ops.js';
import { createServicePages, GUEST_PANEL, GUEST_UNKNOWN, PAGES_BUSY, pageCrashed, pageEmpty, type ServicePagesDeps } from './service-pages.js';

const REF = { projectPath: '/proj', workId: 'w-1', sessionId: 's-02' };
const WORK = workKey(REF.projectPath, REF.workId);
const OWN: BrowserOwner = { kind: 'session', sessionId: 's-02' };
const OTHER: BrowserOwner = { kind: 'session', sessionId: 's-09' };
const SITE = 'http://127.0.0.1:5173';
const PAGE = `${SITE}/a`;
const AUTH_URL = 'http://user:pw@127.0.0.1:5173/a';
const PAIR = { username: 'user', password: 'pw' };
const PENDING = { requestId: 'r1', webContentsId: 100, host: '127.0.0.1:5173', realm: 'Stand', isProxy: false, retry: false };
const BASIC_AUTH_HINT = basicAuthHint(PENDING);
const SIZE_800 = { width: 800, height: 600, mobile: false, dpr: 1 } as const;

const NOT_HTTP = 'Only http(s) pages can be opened: pass an absolute URL such as https://example.com/ or http://localhost:5173/.';
const PANEL_FULL = 'This browser panel already has 5 pages, the most Parley allows. Close one of your pages with browser_close, or ask the human to close one.';
const PAUSED = 'The human paused agents in this browser panel (paused by the human).';
const BY_HUMAN = 'Page t1 was opened by the human, not by an agent: only the human can close it. Close pages that you opened with browser_open.';

/** PNG-заглушка: подпись и размеры в IHDR (24 байта). */
function png(width: number, height: number): Buffer {
  const data = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(data);
  data.writeUInt32BE(width, 16);
  data.writeUInt32BE(height, 20);
  return data;
}

/** Подставной гость: событиями управляет тест. */
function fakeGuest(id: number, log: string[], behaviour: { loading: boolean; zoom: number; load(): Promise<void> }) {
  let destroyed = false;
  let crashed = false;
  let url = 'about:blank';
  let loading = behaviour.loading;
  const emitter = new EventEmitter();
  return Object.assign(emitter, {
    id,
    loadURL: vi.fn((next: string): Promise<void> => {
      url = next;
      log.push(`loadURL ${next}`);
      emitter.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
      return behaviour.load();
    }),
    reload: vi.fn(),
    reloadIgnoringCache: vi.fn(),
    navigationHistory: { canGoBack: () => false, canGoForward: () => false, goBack: vi.fn(), goForward: vi.fn() },
    isLoading: () => loading,
    finishLoading: () => {
      loading = false;
      emitter.emit('did-stop-loading');
    },
    isDestroyed: () => destroyed,
    isCrashed: () => crashed,
    crash: () => {
      crashed = true;
    },
    getURL: () => url,
    getTitle: () => 'Settings',
    getZoomFactor: () => behaviour.zoom,
    die: () => {
      destroyed = true;
      emitter.emit('destroyed');
    },
  });
}

function fakeHost(log: string[]) {
  const guests: Array<ReturnType<typeof fakeGuest>> = [];
  const destroys: Array<ReturnType<typeof vi.fn>> = [];
  /** Границы представления каждого гостя: что в них ставили. */
  const resizes: Array<ReturnType<typeof vi.fn>> = [];
  const state = {
    guests,
    destroys,
    resizes,
    /** Последние границы представления: в них окно документа. */
    bounds: { width: 400, height: 900 },
    /** Масштаб страниц. */
    zoom: 1,
    /** Следующие гости ещё грузятся, когда `loadURL` уже ответил. */
    loading: false,
    load: (): Promise<void> => Promise.resolve(),
    create: vi.fn<PageHost['create']>(async ({ size }) => {
      log.push(`create ${size.width}x${size.height}`);
      state.bounds = size;
      const guest = fakeGuest(100 + guests.length, log, state);
      const destroy = vi.fn(() => {
        if (!guest.isDestroyed()) guest.die();
      });
      const resize = vi.fn((next: { width: number; height: number }) => {
        log.push(`bounds ${next.width}x${next.height}`);
        state.bounds = next;
      });
      guests.push(guest);
      destroys.push(destroy);
      resizes.push(resize);
      return { contents: guest as unknown as WebContents, resize, destroy };
    }),
  };
  return state;
}

let home: string;
let store: PageStore;

const openStore = (): Promise<PageStore> => openPageStore({ file: desktopPagesPath(home), layoutsFile: path.join(home, 'desktop', 'layouts.json') });

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), 'hh-service-ops-'));
  store = await openStore();
});

afterEach(async () => {
  vi.useRealTimers();
  await store.flushed();
  await rm(home, { recursive: true, force: true });
});

function setup(options: { livePages?: number; loadMs?: number; tailMs?: number; clientCert?: Pick<ClientCert, 'isPending' | 'onPending'>; profiles?: NonNullable<ServicePagesDeps['profiles']> & { isGuest(workKey: string, sessionId: string): Promise<boolean> }; auth?: BasicAuth } = {}) {
  /** Порядок событий: что делали с гостем, CDP и basic-auth. */
  const log: string[] = [];
  const host = fakeHost(log);
  /** Ответы CDP: `shot` — снимок, `failing` — метод, который отказывает, `layout` — вёрстка страницы. */
  const cdp = {
    shot: async (): Promise<unknown> => ({ data: png(500, 700).toString('base64') }),
    failing: null as string | null,
    layout: { width: 400, height: 900 },
  };
  /** Окно документа: `view` — размер, отставший от границ; без него окно уже в границах. */
  const win = { view: null as { width: number; height: number } | null };
  const inGuest = vi.fn<AgentOpsDeps['inGuest']>(async () => {
    const { width, height } = win.view ?? host.bounds;
    return [width / host.zoom, height / host.zoom];
  });
  const send = vi.fn<(id: number, method: string, params?: Record<string, unknown>) => Promise<unknown>>(async (_id, method) => {
    log.push(`send ${method}`);
    if (method === cdp.failing) throw new Error('CDP refused');
    if (method === 'Page.getLayoutMetrics') {
      const { width, height } = cdp.layout;
      return {
        layoutViewport: { clientWidth: width, clientHeight: height },
        cssLayoutViewport: { clientWidth: width, clientHeight: height, pageX: 0, pageY: 0 },
        cssContentSize: { x: 0, y: 0, width, height },
      };
    }
    if (method === 'Page.captureScreenshot') return cdp.shot();
    return {};
  });
  const inspector: AgentOpsDeps['inspector'] = {
    send: send as unknown as Inspector['send'],
    snapshot: () => ({ epoch: 1, capture: 'on', console: [], network: [] }),
    responseBody: async () => null,
    onEvent: (id, method, listener) => {
      const entry = { id, method, listener };
      chooserListeners.push(entry);
      return () => {
        const at = chooserListeners.indexOf(entry);
        if (at >= 0) chooserListeners.splice(at, 1);
      };
    },
  };
  /** Подписки окна операции на события CDP гостя. */
  const chooserListeners: Array<{ id: number; method: string; listener: (params: unknown) => void }> = [];
  const emulation = createEmulation({ inspector });
  const set = vi.spyOn(emulation, 'set');
  const basicAuth = {
    requestOf: vi.fn<BasicAuth['requestOf']>((id) => (basicAuth.isPending(id) ? PENDING : null)),
    answerPending: vi.fn<BasicAuth['answerPending']>(() => null),
    remember: vi.fn<BasicAuth['remember']>((id) => {
      log.push(`remember ${id}`);
    }),
    holdForPage: vi.fn<BasicAuth['holdForPage']>(() => {
      log.push('holdForPage');
    }),
    claimPage: vi.fn<BasicAuth['claimPage']>((id) => {
      log.push(`claimPage ${id}`);
    }),
    dropPage: vi.fn<BasicAuth['dropPage']>(),
    isPending: vi.fn<BasicAuth['isPending']>(() => false),
    onPending: vi.fn<BasicAuth['onPending']>(() => () => undefined),
  };
  const agentWindow = createAgentWindow(options.tailMs === undefined ? {} : { tailMs: options.tailMs });
  const pages = createServicePages({
    store,
    host,
    emulation,
    basicAuth: options.auth ?? basicAuth,
    ...(options.livePages === undefined ? {} : { livePages: options.livePages }),
    ...(options.loadMs === undefined ? {} : { loadMs: options.loadMs }),
    ...(options.profiles === undefined ? {} : { profiles: options.profiles }),
  });
  const state = { allowed: true };
  const deps = {
    store,
    pages,
    inspector,
    emulation,
    basicAuth: options.auth ?? basicAuth,
    agentWindow,
    ...(options.profiles === undefined ? {} : { profiles: options.profiles }),
    ...(options.clientCert === undefined ? {} : { clientCert: options.clientCert }),
    agentsAllowed: async () => state.allowed,
    activity: () => undefined,
    saveImage: async (): Promise<string | null> => '/drops/shot.png',
    image: {
      resize: (data: Buffer) => data,
      stitch: (parts: Buffer[]) => parts[0] as Buffer,
      crop: (data: Buffer) => data,
      cropRect: (data: Buffer) => data,
    },
    inGuest,
    scripts: {} as AgentOpsDeps['scripts'],
    storage: {} as AgentOpsDeps['storage'],
    downloads: { list: () => [], dirOf: () => '/downloads' },
  };
  const ops = createServiceAgentOps(deps);
  const request = (op: BrowserAgentOpEvent['op'], args: unknown = {}, owners: BrowserAgentOwner[] = [OWN]): BrowserAgentOpEvent => ({ opId: 'op-1', ref: REF, label: 'S02', owners, op, args });
  const run = (op: BrowserAgentOpEvent['op'], args: unknown = {}): Promise<BrowserAgentResult> => ops.run(request(op, args));
  const open = (url = PAGE): Promise<BrowserAgentResult> => run('open', { url });
  return { ops, deps, run, open, request, host, pages, cdp, win, inGuest, send, set, basicAuth, agentWindow, state, log, chooserListeners };
}

function added(url = PAGE, extra: { openedBy?: 'agent'; viewport?: typeof SIZE_800 } = {}, owner: BrowserOwner = OWN): StoredPage {
  const result = store.add(WORK, owner, { url, ...extra });
  if (!result.ok) throw new Error(`страница не добавлена: ${result.reason}`);
  return result.page;
}

/** Страницы панели сессии в хранилище. */
const stored = (): StoredPage[] => store.panels(WORK)['session:s-02']?.pages ?? [];

const refusal = (code: string, message: string): unknown => ({ ok: false, error: { code, message } });

const openAnswer = (patch: Record<string, unknown> = {}): unknown => ({
  ok: true,
  result: { tab: 't1', owner: OWN, url: PAGE, reused: false, loaded: true, title: 'Settings', notes: [BACKGROUND_NOTE], ...patch },
});

/** Только шаги, порядок которых проверяют тесты учётных данных. */
const authSteps = (log: string[]): string[] => log.filter((line) => /^(holdForPage|create|claimPage|loadURL|remember)/.test(line));

describe('open без окна', () => {
  const ROOM = { kind: 'room', roomId: 'r-1' } as const;

  it.each([
    ['без ссылки — в комнате', false, {}, ROOM],
    ['со ссылкой — в своей панели, её и видит гость', true, {}, OWN],
    ['со ссылкой и явной комнатой — в комнате', true, { room: 'r-1' }, ROOM],
  ])('участник одной комнаты открывает по умолчанию: %s', async (_name, linked, args, owner) => {
    const { ops, request } = setup();
    if (linked) store.shelve(WORK, OWN, 'link-1');

    await expect(ops.run(request('open', { url: PAGE, ...args }, [OWN, ROOM]))).resolves.toMatchObject({ ok: true, result: { owner } });
    expect(Object.keys(store.panels(WORK))).toEqual([owner === OWN ? 'session:s-02' : 'room:r-1']);
  });

  it('страница грузится в фоне: loaded, заголовок гостя, заметка о фоне и ни слова о перезагрузке; в хранилище — страница агента с адресом без учётных данных', async () => {
    const { open, host } = setup();

    await expect(open(AUTH_URL)).resolves.toStrictEqual(openAnswer());
    expect(BACKGROUND_NOTE).toBe('Opened in the background: the human sees this page only after opening the browser panel.');
    expect(stored()).toStrictEqual([{ id: expect.stringMatching(/^bp-/), agentId: 't1', url: PAGE, openedBy: 'agent' }]);
    expect(host.create).toHaveBeenCalledTimes(1);
    expect(host.guests[0]!.loadURL.mock.calls).toEqual([[PAGE]]);
  });

  it('страница, показанная человеку, — без заметки о фоне', async () => {
    const { open, pages } = setup();
    await open();
    pages.setShown(WORK, stored()[0]!.id, true);

    await expect(open()).resolves.toStrictEqual(openAnswer({ reused: true, notes: [] }));
  });

  it('подсказки о входе и сертификате — после заметки о фоне, заметки окна операции — последними', async () => {
    const clientCert = { isPending: () => true, onPending: () => () => undefined };
    const { open, basicAuth, agentWindow } = setup({ clientCert });
    basicAuth.isPending.mockReturnValue(true);
    const take = vi.spyOn(agentWindow, 'take').mockReturnValueOnce(['The page started download d1.']);

    await expect(open()).resolves.toStrictEqual(openAnswer({ notes: [BACKGROUND_NOTE, BASIC_AUTH_HINT, CLIENT_CERT_HINT, 'The page started download d1.'] }));
    expect(take).toHaveBeenCalledWith(`${WORK}\n${stored()[0]!.id}`);
  });

  it('тот же адрес с другим фрагментом — та же страница: reused, новой записи и нового гостя нет', async () => {
    const { open, host } = setup();
    await open();

    await expect(open(`${PAGE}#part`)).resolves.toStrictEqual(openAnswer({ reused: true, url: `${PAGE}#part` }));
    expect(stored()).toHaveLength(1);
    expect(host.create).toHaveBeenCalledTimes(1);
  });

  it('гость переиспользованной страницы был выгружен — страница оживает, ответ говорит о перезагрузке первой заметкой', async () => {
    const { open, pages, host } = setup();
    await open();
    pages.unload(WORK, stored()[0]!.id);

    await expect(open()).resolves.toStrictEqual(openAnswer({ reused: true, notes: [PAGE_RELOADED_NOTE, BACKGROUND_NOTE] }));
    expect(host.create).toHaveBeenCalledTimes(2);
  });

  it('шестая страница панели — bad_request с текстом предела, записей пять', async () => {
    const { open, host } = setup();
    for (let i = 1; i <= 5; i += 1) await expect(open(`${SITE}/p${i}`)).resolves.toMatchObject({ ok: true });

    await expect(open(`${SITE}/p6`)).resolves.toEqual(refusal('bad_request', PANEL_FULL));
    expect(stored()).toHaveLength(5);
    expect(host.create).toHaveBeenCalledTimes(5);
  });

  it('не http(s) — bad_request, записи нет', async () => {
    const { open, host } = setup();

    await expect(open('file:///etc/hosts')).resolves.toEqual(refusal('bad_request', NOT_HTTP));
    expect(stored()).toEqual([]);
    expect(host.create).not.toHaveBeenCalled();
  });

  it('панель на паузе — access_denied, новой записи нет', async () => {
    const { open, host } = setup();
    added();
    store.setPaused(WORK, OWN, true);

    await expect(open(`${SITE}/b`)).resolves.toEqual(refusal('access_denied', PAUSED));
    expect(stored()).toHaveLength(1);
    expect(host.create).not.toHaveBeenCalled();
  });
});

describe('open: учётные данные из адреса', () => {
  it('новая страница: holdForPage — до создания гостя, claimPage — до загрузки адреса; remember не зовётся', async () => {
    const { open, basicAuth, log } = setup();
    await open(AUTH_URL);
    const pageId = stored()[0]!.id;

    expect(authSteps(log)).toEqual(['holdForPage', 'create 400x900', 'claimPage 100', `loadURL ${PAGE}`]);
    expect(basicAuth.holdForPage.mock.calls).toEqual([[pageId, SITE, PAIR]]);
    expect(basicAuth.claimPage.mock.calls).toEqual([[100, pageId]]);
    expect(basicAuth.remember).not.toHaveBeenCalled();
  });

  it('живая переиспользованная страница: пара — её гостю (remember), holdForPage не зовётся', async () => {
    const { open, basicAuth } = setup();
    await open();

    await open(AUTH_URL);
    expect(basicAuth.remember.mock.calls).toEqual([[100, SITE, PAIR]]);
    expect(basicAuth.holdForPage).not.toHaveBeenCalled();
  });

  it('выгруженная переиспользованная страница: пара ждёт нового гостя и привязывается к нему же в задаче', async () => {
    const { open, pages, log } = setup();
    await open();
    pages.unload(WORK, stored()[0]!.id);
    log.length = 0;

    await open(AUTH_URL);
    expect(authSteps(log)).toEqual(['holdForPage', 'create 400x900', 'claimPage 101', `loadURL ${PAGE}`, 'remember 101']);
  });
});

describe('open: отказы и уборка', () => {
  it('все живые страницы в аренде — bad_request с PAGES_BUSY, созданная запись убрана', async () => {
    const { open, basicAuth, host } = setup({ livePages: 1 });
    await open();
    const first = stored()[0]!.id;

    await expect(open(`${SITE}/b`)).resolves.toEqual(refusal('bad_request', PAGES_BUSY));
    expect(stored().map((page) => page.id)).toEqual([first]);
    expect(basicAuth.dropPage).toHaveBeenCalledTimes(1);
    expect(basicAuth.dropPage.mock.calls[0]![0]).not.toBe(first);
    expect(host.create).toHaveBeenCalledTimes(1);
  });

  it('переиспользованная страница не убирается и при занятом пределе', async () => {
    const { open, basicAuth } = setup({ livePages: 1 });
    await open();
    added(`${SITE}/b`, { openedBy: 'agent' });

    await expect(open(`${SITE}/b`)).resolves.toEqual(refusal('bad_request', PAGES_BUSY));
    expect(stored()).toHaveLength(2);
    expect(basicAuth.dropPage).not.toHaveBeenCalled();
  });

  it('гость не создался — tab_not_loaded, запись убрана, dropPage зван', async () => {
    const { open, basicAuth, host } = setup();
    host.create.mockRejectedValueOnce(new Error('no window'));

    await expect(open(AUTH_URL)).resolves.toEqual(refusal('tab_not_loaded', 'Page t1 could not be loaded (no window): retry in a moment.'));
    expect(stored()).toEqual([]);
    expect(basicAuth.dropPage.mock.calls).toEqual([[basicAuth.holdForPage.mock.calls[0]![0]]]);
  });

  it('отказ на переиспользованной странице её не убирает', async () => {
    const { open, basicAuth, host } = setup();
    const page = added(PAGE, { openedBy: 'agent' });
    host.create.mockRejectedValueOnce(new Error('no window'));

    await expect(open()).resolves.toMatchObject({ ok: false, error: { code: 'tab_not_loaded' } });
    expect(stored().map(({ id }) => id)).toEqual([page.id]);
    expect(basicAuth.dropPage).not.toHaveBeenCalled();
  });

  it('выключатель посреди загрузки — access_denied, новая страница убрана вместе с гостем', async () => {
    const { ops, open, host } = setup();
    host.load = () => new Promise<void>(() => {});
    const answer = open();
    await vi.waitFor(() => expect(host.guests[0]?.loadURL).toHaveBeenCalled());

    ops.accessChanged(false);
    await expect(answer).resolves.toMatchObject({ ok: false, error: { code: 'access_denied' } });
    expect(stored()).toEqual([]);
    expect(host.destroys[0]).toHaveBeenCalled();
  });
});

describe('open: срок загрузки', () => {
  /** Страница, которая так и не догружается. */
  function endless(options: { loadMs?: number } = {}) {
    const ctx = setup(options);
    ctx.host.loading = true;
    vi.useFakeTimers();
    const progress = { done: false };
    const answer = ctx.open().then((result) => {
      progress.done = true;
      return result;
    });
    return { ...ctx, answer, progress };
  }

  it('страница грузится дольше срока — loaded: false, запись остаётся', async () => {
    const { host, answer, progress } = endless();
    host.load = () => new Promise<void>(() => {});

    await vi.advanceTimersByTimeAsync(AGENT_LIMITS.loadMs - 1);
    expect(progress.done).toBe(false);
    // Срок оживления, затем нулевой остаток ожидания в задаче.
    await vi.advanceTimersByTimeAsync(2);
    await expect(answer).resolves.toStrictEqual(openAnswer({ loaded: false }));
    expect(stored()).toHaveLength(1);
  });

  it('срок один на весь вызов: после оживления задача ждёт только остаток', async () => {
    const { answer, progress } = endless({ loadMs: 5_000 });

    await vi.advanceTimersByTimeAsync(AGENT_LIMITS.loadMs - 1);
    expect(progress.done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(answer).resolves.toStrictEqual(openAnswer({ loaded: false }));
  });

  it('страница догрузилась в остатке срока — loaded: true', async () => {
    const { host, answer } = endless({ loadMs: 5_000 });

    await vi.advanceTimersByTimeAsync(7_000);
    host.guests[0]!.finishLoading();
    await expect(answer).resolves.toStrictEqual(openAnswer());
  });
});

describe('open: Stop во время открытия', () => {
  it('страница, созданная этим вызовом, остаётся в панели на паузе: пауза не пропадает, следующий open отклонён', async () => {
    const { ops, open, host, basicAuth } = setup();
    host.load = () => new Promise<void>(() => {});
    const answer = open();
    await vi.waitFor(() => expect(host.guests[0]?.loadURL).toHaveBeenCalled());

    ops.stop(100);
    await expect(answer).resolves.toEqual(refusal('access_denied', 'Stopped by the human: agents are paused in this browser panel (paused by the human).'));
    expect(store.panels(WORK)['session:s-02']?.paused).toBe(true);
    expect(stored()).toHaveLength(1);
    expect(basicAuth.dropPage).not.toHaveBeenCalled();
    await expect(open(`${SITE}/b`)).resolves.toEqual(refusal('access_denied', PAUSED));
  });
});

describe('close без окна', () => {
  const CLOSED = { ok: true, result: { tab: 't1', url: PAGE, done: 'Closed t1.' } };

  it('страница агента с гостем: запись убрана, гость уничтожен', async () => {
    const { open, run, host, basicAuth } = setup();
    await open();
    const pageId = stored()[0]!.id;

    await expect(run('close', { tab: 't1' })).resolves.toStrictEqual(CLOSED);
    expect(stored()).toEqual([]);
    expect(host.destroys[0]).toHaveBeenCalledTimes(1);
    expect(basicAuth.dropPage.mock.calls).toEqual([[pageId]]);
  });

  it('страница агента без гостя закрывается, не загружаясь', async () => {
    const { run, host, basicAuth } = setup();
    const page = added(PAGE, { openedBy: 'agent' });

    await expect(run('close', { tab: 't1' })).resolves.toStrictEqual(CLOSED);
    expect(stored()).toEqual([]);
    expect(host.create).not.toHaveBeenCalled();
    expect(basicAuth.dropPage.mock.calls).toEqual([[page.id]]);
  });

  it('упавшую страницу агента закрывают: запись убрана, гость уничтожен', async () => {
    const { open, run, host } = setup();
    await open();
    host.guests[0]!.crash();

    await expect(run('close', { tab: 't1' })).resolves.toStrictEqual(CLOSED);
    expect(stored()).toEqual([]);
    expect(host.destroys[0]).toHaveBeenCalledTimes(1);
    expect(host.create).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['с гостем', true],
    ['без гостя', false],
  ])('страница человека %s — access_denied, запись на месте', async (_name, loaded) => {
    const { open, run, host } = setup();
    added();
    if (loaded) await open();

    await expect(run('close', { tab: 't1' })).resolves.toEqual(refusal('access_denied', BY_HUMAN));
    expect(stored()).toHaveLength(1);
    expect(host.create).toHaveBeenCalledTimes(loaded ? 1 : 0);
    if (loaded) expect(host.destroys[0]).not.toHaveBeenCalled();
  });

  it('выключатель и пауза — access_denied и на пути без гостя', async () => {
    const { ops, run, state, host } = setup();
    added(PAGE, { openedBy: 'agent' });
    const off = { ok: false, error: { code: 'access_denied', message: expect.stringContaining('Let agents use the browser') } };

    state.allowed = false;
    await expect(run('close', { tab: 't1' })).resolves.toEqual(off);
    state.allowed = true;
    // Флаг выключателя при настройке, ещё читающейся как «можно».
    ops.accessChanged(false);
    await expect(run('close', { tab: 't1' })).resolves.toEqual(off);
    ops.accessChanged(true);
    store.setPaused(WORK, OWN, true);
    await expect(run('close', { tab: 't1' })).resolves.toEqual(refusal('access_denied', PAUSED));

    expect(stored()).toHaveLength(1);
    expect(host.create).not.toHaveBeenCalled();
  });

  it('страница чужого хозяина — no_tab, запись на месте', async () => {
    const { run } = setup();
    added(PAGE, { openedBy: 'agent' }, OTHER);

    await expect(run('close', { tab: 't1' })).resolves.toEqual(refusal('no_tab', 'There is no page t1 in your browsers: call browser_tabs.'));
    expect(store.panels(WORK)['session:s-09']?.pages).toHaveLength(1);
  });

  it('страницу убрали между проверкой доступа и закрытием — no_tab «уже закрыта»', async () => {
    const { deps, pages, request } = setup();
    added(PAGE, { openedBy: 'agent' });
    const event = request('close', { tab: 't1' });
    const runner = {
      access: async () => {
        const record = pages.pageOf(event, 't1');
        store.remove(WORK, record.pageId);
        return record;
      },
      run: vi.fn(),
    };

    await expect(createServicePort(deps).close(event, { tab: 't1' }, runner)).rejects.toMatchObject({ code: 'no_tab', message: 'Page t1 is already closed: call browser_tabs.' });
    expect(runner.run).not.toHaveBeenCalled();
  });
});

describe('resize без окна', () => {
  it('свой размер: эмуляция с областью в этот размер, границы гостя, viewport в хранилище — и после повторного открытия файла', async () => {
    const { open, run, set, host } = setup();
    await open();

    await expect(run('resize', { tab: 't1', width: 800, height: 600 })).resolves.toStrictEqual({
      ok: true,
      result: { tab: 't1', url: PAGE, viewport: { width: 800, height: 600, emulated: true } },
    });
    expect(set.mock.calls).toEqual([[100, SIZE_800, { width: 800, height: 600 }]]);
    expect(host.resizes[0]!.mock.calls).toEqual([[{ width: 800, height: 600 }]]);
    expect(stored()[0]!.viewport).toEqual(SIZE_800);
    await store.flushed();
    expect((await openStore()).panels(WORK)['session:s-02']?.pages[0]?.viewport).toEqual(SIZE_800);
  });

  it.each([
    ['последний размер показанной области', { width: 640, height: 480 }, { width: 640, height: 480 }],
    ['400 × 900, если страницу не показывали', null, { width: 400, height: 900 }],
  ])('fit: эмуляция снята, границы — %s, viewport убран', async (_name, shown, expected) => {
    const { open, run, set, host } = setup();
    await open();
    if (shown !== null) store.patch(WORK, stored()[0]!.id, { size: shown });
    await run('resize', { tab: 't1', width: 800, height: 600 });

    await expect(run('resize', { tab: 't1', fit: true })).resolves.toStrictEqual({ ok: true, result: { tab: 't1', url: PAGE, viewport: null } });
    expect(set).toHaveBeenLastCalledWith(100, null, expected);
    expect(host.resizes[0]).toHaveBeenLastCalledWith(expected);
    expect(stored()[0]).not.toHaveProperty('viewport');
  });

  it('эмуляция отказала — отказ, границы и хранилище прежние', async () => {
    const { open, run, cdp, host } = setup();
    await open();
    cdp.failing = 'Emulation.setDeviceMetricsOverride';

    await expect(run('resize', { tab: 't1', width: 800, height: 600 })).resolves.toEqual(refusal('unsupported', 'CDP refused'));
    expect(host.resizes[0]).not.toHaveBeenCalled();
    expect(stored()[0]).not.toHaveProperty('viewport');
  });
});

describe('resize fit: ответ, когда окно страницы приняло размер', () => {
  const FITTED = { ok: true, result: { tab: 't1', url: PAGE, viewport: null } };

  /** Открытая страница, для которой `fit` — это 400 × 900. */
  async function opened() {
    const ctx = setup();
    await ctx.open();
    return ctx;
  }

  /** Страница в 800 × 600, окно которой не сразу берёт новые границы; дальше — подставные таймеры. */
  async function lagging() {
    const ctx = await opened();
    await ctx.run('resize', { tab: 't1', width: 800, height: 600 });
    ctx.win.view = { width: 800, height: 600 };
    vi.useFakeTimers();
    const progress = { done: false };
    const answer = ctx.run('resize', { tab: 't1', fit: true }).then((result) => {
      progress.done = true;
      return result;
    });
    return { ...ctx, answer, progress };
  }

  it('отвечает только после того, как окно страницы показало размер', async () => {
    const { win, inGuest, host, answer, progress } = await lagging();

    await vi.advanceTimersByTimeAsync(300);
    expect(progress.done).toBe(false);
    win.view = null;
    await vi.advanceTimersByTimeAsync(50);
    expect(progress.done).toBe(true);
    await expect(answer).resolves.toStrictEqual(FITTED);
    expect(inGuest).toHaveBeenCalledWith(host.guests[0], '[innerWidth, innerHeight]');
  });

  it('вёрстка у́же окна на полосу прокрутки — размер показан, ждать нечего', async () => {
    const { run, cdp, inGuest } = await opened();
    cdp.layout = { width: 384, height: 900 };

    await expect(run('resize', { tab: 't1', fit: true })).resolves.toStrictEqual(FITTED);
    expect(inGuest).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['масштаб 1,25 и innerWidth 320 при границах 400', 1.25, [320, 720]],
    ['расхождение в пиксель', 1, [399, 901]],
  ])('%s — размер показан', async (_name, zoom, inner) => {
    const { run, host, inGuest } = await opened();
    host.zoom = zoom;
    inGuest.mockResolvedValue(inner);

    await expect(run('resize', { tab: 't1', fit: true })).resolves.toStrictEqual(FITTED);
    expect(inGuest).toHaveBeenCalledTimes(1);
  });

  it('расхождение в два пикселя — ещё не тот размер: страницу спрашивают снова', async () => {
    const { run, inGuest } = await opened();
    inGuest.mockResolvedValueOnce([398, 900]);

    await expect(run('resize', { tab: 't1', fit: true })).resolves.toStrictEqual(FITTED);
    expect(inGuest).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['не показала размер', (): void => undefined],
    ['отказывает на вопрос о размере', (inGuest: ReturnType<typeof setup>['inGuest']): void => void inGuest.mockRejectedValue(new Error('Script failed to execute'))],
    ['не отвечает на вопрос о размере', (inGuest: ReturnType<typeof setup>['inGuest']): void => void inGuest.mockImplementation(() => new Promise<never>(() => {}))],
  ])('страница %s — по истечении resizeMs fit отвечает как обычно', async (_name, silence) => {
    const { inGuest, answer, progress } = await lagging();
    silence(inGuest);

    await vi.advanceTimersByTimeAsync(AGENT_LIMITS.resizeMs - 1);
    expect(progress.done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(answer).resolves.toStrictEqual(FITTED);
    expect(stored()[0]).not.toHaveProperty('viewport');
  });

  it('один замолчавший вызов не занимает весь срок: страницу спрашивают снова', async () => {
    const { win, inGuest, answer, progress } = await lagging();
    win.view = null;
    inGuest.mockImplementationOnce(() => new Promise<never>(() => {}));

    await vi.advanceTimersByTimeAsync(499);
    expect(progress.done).toBe(false);
    // Срок вызова (500 мс), затем шаг опроса.
    await vi.advanceTimersByTimeAsync(51);
    expect(progress.done).toBe(true);
    await expect(answer).resolves.toStrictEqual(FITTED);
  });

  it('обрыв операции — отказ, и страницу больше не опрашивают', async () => {
    const { ops, inGuest, answer } = await lagging();
    await vi.advanceTimersByTimeAsync(100);

    ops.accessChanged(false);
    await expect(answer).resolves.toMatchObject({ ok: false, error: { code: 'access_denied' } });
    const asked = inGuest.mock.calls.length;
    await vi.advanceTimersByTimeAsync(AGENT_LIMITS.resizeMs);
    expect(inGuest.mock.calls.length).toBe(asked);
  });
});

describe('оживление страницы со своим размером', () => {
  it('гость создаётся в размере viewport, эмуляция ставится до загрузки адреса', async () => {
    const { open, set, log } = setup();
    added(PAGE, { openedBy: 'agent', viewport: SIZE_800 });

    await expect(open()).resolves.toMatchObject({ ok: true, result: { reused: true, loaded: true } });
    expect(log[0]).toBe('create 800x600');
    expect(set.mock.calls).toEqual([[100, SIZE_800, { width: 800, height: 600 }]]);
    expect(log.indexOf('send Emulation.setDeviceMetricsOverride')).toBeGreaterThan(-1);
    expect(log.indexOf('send Emulation.setDeviceMetricsOverride')).toBeLessThan(log.indexOf(`loadURL ${PAGE}`));
  });

  it('эмуляция отказала — гость уничтожен, tab_not_loaded, адрес не грузился', async () => {
    const { open, cdp, host } = setup();
    added(PAGE, { openedBy: 'agent', viewport: SIZE_800 });
    cdp.failing = 'Emulation.setDeviceMetricsOverride';

    await expect(open()).resolves.toEqual(refusal('tab_not_loaded', 'Page t1 could not be loaded (CDP refused): retry in a moment.'));
    expect(host.destroys[0]).toHaveBeenCalledTimes(1);
    expect(host.guests[0]!.loadURL).not.toHaveBeenCalled();
    expect(stored()).toHaveLength(1);
  });
});

describe('снимок в своём размере', () => {
  const SHOT = { tab: 't1', width: 500, height: 700 };

  /** Открытая страница; `held` — снимок CDP, который кончает тест. */
  async function holding() {
    const ctx = setup();
    await ctx.open();
    const held = { finish: (): void => undefined };
    ctx.cdp.shot = () =>
      new Promise((resolve) => {
        held.finish = () => resolve({ data: png(500, 700).toString('base64') });
      });
    const answer = ctx.run('screenshot', SHOT);
    await vi.waitFor(() => expect(ctx.log).toContain('send Page.captureScreenshot'));
    return { ...ctx, held, answer };
  }

  it('границы ставятся до Page.captureScreenshot и возвращаются после возврата эмуляции', async () => {
    const { open, run, host, log } = setup();
    await open();
    log.length = 0;

    await expect(run('screenshot', SHOT)).resolves.toMatchObject({ ok: true, result: { width: 500, height: 700, viewport: { width: 500, height: 700 } } });
    expect(host.resizes[0]!.mock.calls).toEqual([[{ width: 500, height: 700 }], [{ width: 400, height: 900 }]]);
    expect(log.indexOf('bounds 500x700')).toBeLessThan(log.indexOf('send Page.captureScreenshot'));
    expect(log.indexOf('send Emulation.clearDeviceMetricsOverride')).toBeGreaterThan(log.indexOf('send Page.captureScreenshot'));
    expect(log.indexOf('bounds 400x900')).toBeGreaterThan(log.indexOf('send Emulation.clearDeviceMetricsOverride'));
  });

  it('снимок отказал — границы всё равно возвращены', async () => {
    const { open, run, cdp, host, pages } = setup();
    await open();
    // У показанной страницы отказ снимка не повторяется.
    pages.setShown(WORK, stored()[0]!.id, true);
    cdp.shot = () => Promise.reject(new Error('Unable to capture screenshot'));

    await expect(run('screenshot', SHOT)).resolves.toEqual(refusal('unsupported', 'Unable to capture screenshot'));
    expect(host.resizes[0]!.mock.calls).toEqual([[{ width: 500, height: 700 }], [{ width: 400, height: 900 }]]);
  });

  it('операцию оборвали посреди снимка — границы возвращаются, когда снимок кончился', async () => {
    const { ops, host, held, answer } = await holding();

    ops.accessChanged(false);
    await expect(answer).resolves.toMatchObject({ ok: false, error: { code: 'access_denied' } });
    expect(host.resizes[0]).toHaveBeenCalledTimes(1);
    held.finish();
    await vi.waitFor(() => expect(host.resizes[0]!.mock.calls).toEqual([[{ width: 500, height: 700 }], [{ width: 400, height: 900 }]]));
  });

  /** Снимок, после которого окно документа застревает в размере снимка; дальше — подставные таймеры. */
  async function stuck(after: (ctx: ReturnType<typeof setup>) => void = () => undefined) {
    const ctx = setup();
    await ctx.open();
    ctx.cdp.shot = async () => {
      ctx.win.view = { width: 500, height: 700 };
      after(ctx);
      return { data: png(500, 700).toString('base64') };
    };
    vi.useFakeTimers();
    const progress = { done: false };
    const answer = ctx.run('screenshot', SHOT).then((result) => {
      progress.done = true;
      return result;
    });
    return { ...ctx, answer, progress };
  }

  it('отвечает только после того, как страница вернулась в свой размер', async () => {
    const { win, answer, progress } = await stuck();

    await vi.advanceTimersByTimeAsync(300);
    expect(progress.done).toBe(false);
    win.view = null;
    await vi.advanceTimersByTimeAsync(50);
    expect(progress.done).toBe(true);
    await expect(answer).resolves.toMatchObject({ ok: true });
  });

  it.each([
    ['размер так и не вернулся', (): void => undefined],
    ['вопрос о размере отказывает', (ctx: ReturnType<typeof setup>): void => void ctx.inGuest.mockRejectedValue(new Error('Script failed to execute'))],
  ])('%s — по истечении resizeMs ответ снимка прежний', async (_name, after) => {
    const { answer, progress } = await stuck(after);

    await vi.advanceTimersByTimeAsync(AGENT_LIMITS.resizeMs - 1);
    expect(progress.done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(answer).resolves.toMatchObject({ ok: true, result: { width: 500, height: 700 } });
  });

  it('у страницы со своим viewport после снимка размер не спрашивают: его держит эмуляция', async () => {
    const { open, run, host, inGuest } = setup();
    await open();
    await run('resize', { tab: 't1', width: 800, height: 600 });

    await expect(run('screenshot', SHOT)).resolves.toMatchObject({ ok: true });
    expect(host.resizes[0]).toHaveBeenLastCalledWith({ width: 800, height: 600 });
    expect(inGuest).not.toHaveBeenCalled();
  });

  it('viewport, изменённый за время снимка, не затирается прежним размером', async () => {
    const { host, held, answer } = await holding();

    store.patch(WORK, stored()[0]!.id, { viewport: SIZE_800 });
    held.finish();
    await expect(answer).resolves.toMatchObject({ ok: true });
    expect(host.resizes[0]).toHaveBeenLastCalledWith({ width: 800, height: 600 });
  });

  it('страницу убрали за время снимка — возвращать нечего', async () => {
    const { pages, host, held, answer } = await holding();

    store.remove(WORK, stored()[0]!.id);
    pages.prune();
    held.finish();
    await answer;
    expect(host.resizes[0]).toHaveBeenCalledTimes(1);
  });
});

describe('tabs и ввод', () => {
  it('страницы берутся из хранилища: о работе никто не сообщал, а заметки о неизвестной работе нет; без гостя — loaded: false и адрес из файла', async () => {
    const { run, host } = setup();
    added();

    await expect(run('tabs')).resolves.toStrictEqual({
      ok: true,
      result: { tabs: [{ id: 't1', owner: OWN, url: PAGE, title: '', viewport: null, loaded: false, visible: false, loopback: true }], notes: [] },
    });
    expect(host.create).not.toHaveBeenCalled();
  });

  it('у работы без страниц — пустой список без заметок', async () => {
    const { run } = setup();

    await expect(run('tabs')).resolves.toStrictEqual({ ok: true, result: { tabs: [], notes: [] } });
  });

  it('шаг перед вводом включает странице эмуляцию фокуса и фокус не одалживает', async () => {
    const { deps, send } = setup();
    const lendFocus = vi.fn();
    const guard = { signal: new AbortController().signal, deadline: 0, check: () => undefined, lendFocus } as InputGuard;

    await createServicePort(deps).focus('t1')({ id: 100 } as WebContents, guard);
    expect(send.mock.calls).toEqual([[100, 'Emulation.setFocusEmulationEnabled', { enabled: true }]]);
    expect(lendFocus).not.toHaveBeenCalled();
  });
});

describe('ввод на странице сервиса: первый ввод в документ ждёт кадр (задача 1.6b)', () => {
  const PRESS = { tab: 't1', action: 'press', key: 'Enter' };
  const OK = { ok: true };

  /** Открытая страница; в `log` кадр записывается строкой `frame`. */
  async function opened() {
    const ctx = setup();
    await ctx.open();
    ctx.inGuest.mockImplementation(async () => {
      ctx.log.push('frame');
      return undefined;
    });
    ctx.log.length = 0;
    return ctx;
  }

  /** Что дошло до страницы из ввода и ожидания кадра. */
  const inputSteps = (log: string[]): string[] => log.filter((line) => line === 'frame' || line.startsWith('send Input.'));

  it('первый ввод ждёт кадр один раз и до первой команды Input, второй — не ждёт; после did-navigate — снова ждёт', async () => {
    const { run, log, inGuest, host } = await opened();

    await expect(run('action', PRESS)).resolves.toMatchObject(OK);
    expect(inputSteps(log)).toEqual(['frame', 'send Input.dispatchKeyEvent', 'send Input.dispatchKeyEvent']);
    expect(inGuest.mock.calls).toEqual([[host.guests[0], expect.stringContaining('requestAnimationFrame(() => requestAnimationFrame(')]]);

    await expect(run('action', PRESS)).resolves.toMatchObject(OK);
    expect(inGuest).toHaveBeenCalledTimes(1);

    host.guests[0]!.emit('did-navigate', {}, PAGE, 200, 'OK');
    log.length = 0;
    await expect(run('action', PRESS)).resolves.toMatchObject(OK);
    expect(inputSteps(log)).toEqual(['frame', 'send Input.dispatchKeyEvent', 'send Input.dispatchKeyEvent']);
  });

  it('каждая операция ввода включает эмуляцию фокуса до первой команды Input', async () => {
    const { run, log } = await opened();

    for (let i = 0; i < 2; i += 1) {
      log.length = 0;
      await expect(run('action', PRESS)).resolves.toMatchObject(OK);
      expect(log.indexOf('send Emulation.setFocusEmulationEnabled')).toBeGreaterThan(-1);
      expect(log.indexOf('send Emulation.setFocusEmulationEnabled')).toBeLessThan(log.indexOf('send Input.dispatchKeyEvent'));
    }
  });

  it('документ сменился за время ожидания — отметка не ставится, следующая команда ждёт снова', async () => {
    const { run, inGuest, host } = await opened();
    inGuest.mockImplementationOnce(async () => {
      host.guests[0]!.emit('did-navigate', {}, PAGE, 200, 'OK');
      return undefined;
    });

    await expect(run('action', PRESS)).resolves.toMatchObject(OK);
    // keyDown ждал прежний документ, keyUp — уже новый.
    expect(inGuest).toHaveBeenCalledTimes(2);
  });

  it('inGuest отказывает — ввод проходит, операция не отказывает', async () => {
    const { run, inGuest, log } = await opened();
    inGuest.mockRejectedValue(new Error('Script failed to execute'));

    await expect(run('action', PRESS)).resolves.toMatchObject(OK);
    expect(inputSteps(log)).toEqual(['send Input.dispatchKeyEvent', 'send Input.dispatchKeyEvent']);
    expect(inGuest).toHaveBeenCalledTimes(1);
  });

  it('inGuest молчит — ввод проходит через 500 мс, и вторая команда уже не ждёт', async () => {
    const { run, inGuest, log } = await opened();
    inGuest.mockImplementation(() => new Promise<never>(() => {}));
    vi.useFakeTimers();
    const answer = run('action', PRESS);

    await vi.advanceTimersByTimeAsync(499);
    expect(inputSteps(log)).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(inputSteps(log)).toEqual(['send Input.dispatchKeyEvent', 'send Input.dispatchKeyEvent']);
    await vi.advanceTimersByTimeAsync(AGENT_LIMITS.settleMs);
    await expect(answer).resolves.toMatchObject(OK);
  });

  it('действие на странице, которую человек ни разу не видел, проходит', async () => {
    const { run, log } = setup();
    added();

    await expect(run('action', PRESS)).resolves.toMatchObject({ ok: true, result: { tab: 't1' } });
    expect(log).toContain('send Input.dispatchKeyEvent');
  });

  it('два ввода в две страницы идут одновременно: вторая не ждёт первую и не получает human_busy', async () => {
    const { open, run, send } = setup();
    await open();
    await open(`${SITE}/b`);
    const answers = send.getMockImplementation()!;
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    send.mockImplementation(async (id, method, params) => {
      if (id === 100 && method === 'Input.dispatchKeyEvent') await held;
      return answers(id, method, params);
    });
    let firstDone = false;
    const first = run('action', PRESS).then((result) => {
      firstDone = true;
      return result;
    });
    await vi.waitFor(() => expect(send.mock.calls.some(([id, method]) => id === 100 && method === 'Input.dispatchKeyEvent')).toBe(true));

    await expect(run('action', { ...PRESS, tab: 't2' })).resolves.toMatchObject(OK);
    expect(firstDone).toBe(false);
    release();
    await expect(first).resolves.toMatchObject(OK);
  });
});

describe('navigate на странице без гостя, упавшей и пустой (задача 1.6b)', () => {
  const navigated = (url: string, notes: string[] = []): unknown => ({ ok: true, result: { tab: 't1', url, title: 'Settings', loaded: true, notes } });

  it('url на странице без гостя: прежний адрес не грузится, заметки «загружена заново» нет', async () => {
    const { run, host } = setup();
    added();

    await expect(run('navigate', { tab: 't1', url: `${SITE}/b` })).resolves.toStrictEqual(navigated(`${SITE}/b`));
    expect(host.create).toHaveBeenCalledTimes(1);
    expect(host.guests[0]!.loadURL.mock.calls).toEqual([[`${SITE}/b`]]);
    // Переход начался — гость остаётся за страницей.
    expect(host.destroys[0]).not.toHaveBeenCalled();
  });

  it('путь от / на странице без гостя считается от её адреса', async () => {
    const { run, host } = setup();
    added();

    await expect(run('navigate', { tab: 't1', url: '/b?x=1' })).resolves.toStrictEqual(navigated(`${SITE}/b?x=1`));
    expect(host.guests[0]!.loadURL.mock.calls).toEqual([[`${SITE}/b?x=1`]]);
  });

  const RELOADS: Array<[string, Record<string, unknown>]> = [
    ['reload', { reload: true }],
    ['reload с hard', { reload: true, hard: true }],
  ];

  it.each(RELOADS)('%s поднимает упавшую страницу: новый гость грузит её адрес один раз, заметки о перезагрузке нет', async (_name, args) => {
    const { open, run, host } = setup();
    await open();
    host.guests[0]!.crash();

    await expect(run('navigate', { tab: 't1', ...args })).resolves.toStrictEqual(navigated(PAGE));
    expect(host.destroys[0]).toHaveBeenCalledTimes(1);
    expect(host.guests[1]!.loadURL.mock.calls).toEqual([[PAGE]]);
    expect(host.guests[1]!.reload).not.toHaveBeenCalled();
    expect(host.guests[1]!.reloadIgnoringCache).not.toHaveBeenCalled();
    // Переход начался — гость остаётся за страницей.
    expect(host.destroys[1]).not.toHaveBeenCalled();
  });

  it.each(RELOADS)('%s на странице без гостя: адрес грузится один раз, без reload и без заметки', async (_name, args) => {
    const { run, host } = setup();
    added();

    await expect(run('navigate', { tab: 't1', ...args })).resolves.toStrictEqual(navigated(PAGE));
    expect(host.create).toHaveBeenCalledTimes(1);
    expect(host.guests[0]!.loadURL.mock.calls).toEqual([[PAGE]]);
    expect(host.guests[0]!.reload).not.toHaveBeenCalled();
    expect(host.guests[0]!.reloadIgnoringCache).not.toHaveBeenCalled();
    expect(host.destroys[0]).not.toHaveBeenCalled();
  });

  it.each<[string, Record<string, unknown>, 'reload' | 'reloadIgnoringCache']>([
    ['reload', { reload: true }, 'reload'],
    ['reload с hard', { reload: true, hard: true }, 'reloadIgnoringCache'],
  ])('%s живой страницы — метод гостя, без loadURL', async (_name, args, method) => {
    const { open, run, host } = setup();
    await open();
    const guest = host.guests[0]!;
    guest.loadURL.mockClear();

    await expect(run('navigate', { tab: 't1', ...args })).resolves.toStrictEqual(navigated(PAGE));
    expect(guest[method]).toHaveBeenCalledTimes(1);
    expect(guest.loadURL).not.toHaveBeenCalled();
    expect(host.create).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['back', { back: true }, 'There is no page to go back to.'],
    ['forward', { forward: true }, 'There is no page to go forward to.'],
  ])('%s на странице без гостя: оживление грузит адрес, заметка о перезагрузке первой', async (_name, args, note) => {
    const { run, host } = setup();
    added();

    await expect(run('navigate', { tab: 't1', ...args })).resolves.toStrictEqual(navigated(PAGE, [PAGE_RELOADED_NOTE, note]));
    expect(host.guests[0]!.loadURL.mock.calls).toEqual([[PAGE]]);
  });

  it.each(RELOADS)('%s страницы без адреса — tab_not_loaded со своим текстом, гостя не остаётся', async (_name, args) => {
    const { run, host, pages, request } = setup();
    added('');

    await expect(run('navigate', { tab: 't1', ...args })).resolves.toEqual(refusal('tab_not_loaded', pageEmpty('t1')));
    for (const guest of host.guests) {
      expect(guest.loadURL).not.toHaveBeenCalled();
      expect(guest.reload).not.toHaveBeenCalled();
      expect(guest.reloadIgnoringCache).not.toHaveBeenCalled();
    }
    expect(pages.live(pages.pageOf(request('tabs'), 't1'))).toBeNull();
  });

  it('url на упавшей странице: новый гость грузит только новый адрес', async () => {
    const { open, run, host } = setup();
    await open();
    host.guests[0]!.crash();

    await expect(run('navigate', { tab: 't1', url: `${SITE}/b` })).resolves.toStrictEqual(navigated(`${SITE}/b`));
    expect(host.guests[1]!.loadURL.mock.calls).toEqual([[`${SITE}/b`]]);
  });

  it('snapshot на упавшей странице — tab_not_loaded с советом перейти', async () => {
    const { open, run, host } = setup();
    await open();
    host.guests[0]!.crash();

    await expect(run('snapshot', { tab: 't1' })).resolves.toEqual(refusal('tab_not_loaded', pageCrashed('t1')));
    expect(host.create).toHaveBeenCalledTimes(1);
  });

  it('пустая страница: snapshot — tab_not_loaded со своим текстом, navigate с url проходит', async () => {
    const { run, host } = setup();
    added('');

    await expect(run('snapshot', { tab: 't1' })).resolves.toEqual(refusal('tab_not_loaded', pageEmpty('t1')));
    expect(host.create).not.toHaveBeenCalled();
    await expect(run('navigate', { tab: 't1', url: PAGE })).resolves.toStrictEqual(navigated(PAGE));
    expect(host.guests[0]!.loadURL.mock.calls).toEqual([[PAGE]]);
  });

  /** Страница без гостя после отказавшего перехода: гостя не осталось, `tabs` показывает её прежней. */
  async function expectNoGuest(ctx: ReturnType<typeof setup>): Promise<void> {
    expect(ctx.host.destroys[0]).toHaveBeenCalledTimes(1);
    expect(ctx.host.guests[0]!.loadURL).not.toHaveBeenCalled();
    expect(ctx.pages.live(ctx.pages.pageOf(ctx.request('tabs'), 't1'))).toBeNull();
    await expect(ctx.run('tabs')).resolves.toMatchObject({ ok: true, result: { tabs: [{ id: 't1', url: PAGE, loaded: false }] } });
  }

  it('негодный адрес — bad_request, гостя без документа не остаётся и место под живую страницу свободно', async () => {
    const ctx = setup({ livePages: 1 });
    added();

    await expect(ctx.run('navigate', { tab: 't1', url: 'ftp://example.test/' })).resolves.toMatchObject({ ok: false, error: { code: 'bad_request' } });
    await expectNoGuest(ctx);
    await expect(ctx.open(`${SITE}/b`)).resolves.toMatchObject({ ok: true });
  });

  it('guard.check отказал до начала перехода — гостя тоже не остаётся', async () => {
    const ctx = setup();
    const page = added();
    const answers = ctx.send.getMockImplementation()!;
    // Окно операции открывается после проверок гостя и до задачи: человек занимает страницу в этот момент.
    ctx.send.mockImplementation((id, method, params) => {
      if (method === 'Page.setInterceptFileChooserDialog') ctx.pages.setHumanBusy(WORK, page.id, true);
      return answers(id, method, params);
    });

    await expect(ctx.run('navigate', { tab: 't1', url: `${SITE}/b` })).resolves.toMatchObject({ ok: false, error: { code: 'human_busy' } });
    await expectNoGuest(ctx);
  });

  it('отказ проверки гостя после его создания (страницу занял человек) — гостя не остаётся', async () => {
    const ctx = setup();
    ctx.pages.setHumanBusy(WORK, added().id, true);

    await expect(ctx.run('navigate', { tab: 't1', url: `${SITE}/b` })).resolves.toMatchObject({ ok: false, error: { code: 'human_busy' } });
    await expectNoGuest(ctx);
  });

  it('после отказавшего перехода следующая операция поднимает страницу с адресом и говорит о перезагрузке', async () => {
    const { run, host } = setup();
    added();
    await run('navigate', { tab: 't1', url: 'ftp://example.test/' });

    await expect(run('resize', { tab: 't1', width: 800, height: 600 })).resolves.toMatchObject({ ok: true, result: { notes: [PAGE_RELOADED_NOTE] } });
    expect(host.guests[1]!.loadURL.mock.calls).toEqual([[PAGE]]);
  });
});

describe('перехват выбора файла (задача 2.7a)', () => {
  const CHOOSER_METHOD = 'Page.setInterceptFileChooserDialog';

  it('конец окна операции и хвоста не снимает перехват: enabled: false не шлётся', async () => {
    const ctx = setup({ tailMs: 20 });
    added();
    await expect(ctx.run('navigate', { tab: 't1', url: `${SITE}/b` })).resolves.toMatchObject({ ok: true });
    // Окно операции включало перехват; ждём, пока кончится хвост и подписка на заметку будет снята.
    await vi.waitFor(() => expect(ctx.chooserListeners).toEqual([]));
    const calls = ctx.send.mock.calls.filter(([, method]) => method === CHOOSER_METHOD);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every(([, , params]) => (params as { enabled: boolean }).enabled)).toBe(true);
  });
});

describe('новое окно страницы (задача 1.7)', () => {
  const POPUP = `${SITE}/popup`;

  function popups() {
    const tails: Array<() => void> = [];
    const agentWindow = createAgentWindow({
      setTimer: (fn) => {
        tails.push(fn);
        return () => undefined;
      },
    });
    const opener = added(PAGE, { openedBy: 'agent' });
    const record: PageRecord = {
      agentId: opener.agentId,
      webContentsId: 100,
      workKey: WORK,
      owner: OWN,
      pageId: opener.id,
      visible: false,
      lastUrl: PAGE,
      lastTitle: '',
      humanBusy: false,
      seen: true,
    };
    const begin = (): (() => void) => agentWindow.begin({ pageKey: 'key', webContentsId: 100, workKey: WORK, sessionId: 's-02', agentId: opener.agentId });
    return { popup: servicePopup({ store, agentWindow }), agentWindow, record, begin, tails };
  }

  it('тексты', () => {
    expect(popupOpened('t2')).toBe('The page opened a new page: t2. It loads when you first use it.');
    expect(POPUP_NO_ROOM).toBe('The page tried to open a new page, but this browser panel already has 5 pages.');
  });

  it('вне операции агента просьба отбрасывается, и после хвоста операции — тоже', () => {
    const { popup, record, begin, tails } = popups();
    popup(record, POPUP);
    const end = begin();
    end();
    tails[0]!();
    popup(record, POPUP);
    expect(stored()).toHaveLength(1);
  });

  it('у страницы без гостя просьба отбрасывается', () => {
    const { popup, record, begin } = popups();
    begin();
    popup({ ...record, webContentsId: null }, POPUP);
    expect(stored()).toHaveLength(1);
  });

  it.each([
    ['во время операции агента', false],
    ['в хвосте операции', true],
  ])('%s: в той же панели — страница агента, агенту заметка с её id', (_name, ended) => {
    const { popup, agentWindow, record, begin } = popups();
    const end = begin();
    if (ended) end();

    popup(record, POPUP);
    expect(stored()).toStrictEqual([
      expect.objectContaining({ agentId: 't1' }),
      { id: expect.stringMatching(/^bp-/), agentId: 't2', url: POPUP, openedBy: 'agent' },
    ]);
    expect(agentWindow.take('key')).toEqual([popupOpened('t2')]);
  });

  it('панель полна: записи нет, агенту заметка', () => {
    const { popup, agentWindow, record, begin } = popups();
    for (let i = 0; i < 4; i += 1) added(`${SITE}/${i}`);
    begin();

    popup(record, POPUP);
    expect(stored()).toHaveLength(AGENT_LIMITS.panelPages);
    expect(agentWindow.take('key')).toEqual([POPUP_NO_ROOM]);
  });

  it('другой отказ хранилища — ни записи, ни заметки', () => {
    const { popup, agentWindow, record, begin } = popups();
    begin();

    popup(record, 'file:///etc/hosts');
    expect(stored()).toHaveLength(1);
    expect(agentWindow.take('key')).toEqual([]);
  });
});

describe('страница, ждущая человека (доработка 1.7)', () => {
  it('waits порта: подсказка пароля, подсказка сертификата, иначе null; пароль — первым', () => {
    const clientCert = { isPending: vi.fn(() => false), onPending: () => () => undefined };
    const { deps, basicAuth } = setup({ clientCert });
    const waits = createServicePort(deps).waits!;
    const contents = { id: 100 } as WebContents;

    expect(waits(contents)).toBeNull();
    clientCert.isPending.mockReturnValue(true);
    expect(waits(contents)).toBe(CLIENT_CERT_HINT);
    basicAuth.isPending.mockReturnValue(true);
    expect(waits(contents)).toBe(BASIC_AUTH_HINT);
    expect(basicAuth.isPending).toHaveBeenLastCalledWith(100);
  });

  it('open страницы, ждущей пароль, отвечает loaded: false с подсказкой', async () => {
    const { open, host, basicAuth } = setup({ loadMs: 10 });
    host.loading = true;
    basicAuth.isPending.mockReturnValue(true);

    await expect(open()).resolves.toStrictEqual(openAnswer({ loaded: false, notes: [BACKGROUND_NOTE, BASIC_AUTH_HINT] }));
  });

  it.each<[BrowserAgentOpEvent['op'], Record<string, unknown>]>([
    ['snapshot', {}],
    ['screenshot', {}],
    ['console', {}],
    ['resize', { width: 800, height: 600 }],
  ])('%s на ждущей странице — tab_not_loaded с подсказкой, страницу ни о чём не спрашивают', async (op, args) => {
    const { open, run, send, basicAuth } = setup();
    await open();
    basicAuth.isPending.mockReturnValue(true);
    send.mockClear();

    await expect(run(op, { tab: 't1', ...args })).resolves.toEqual(refusal('tab_not_loaded', BASIC_AUTH_HINT));
    expect(send).not.toHaveBeenCalled();
  });

  it('close закрывает ждущую страницу', async () => {
    const { open, run, host, basicAuth } = setup();
    await open();
    basicAuth.isPending.mockReturnValue(true);

    await expect(run('close', { tab: 't1' })).resolves.toMatchObject({ ok: true, result: { done: 'Closed t1.' } });
    expect(stored()).toEqual([]);
    expect(host.destroys[0]).toHaveBeenCalledTimes(1);
  });

  /** Открытая страница, чей гость остался без документа: так выглядит первая загрузка, ждущая пароль. */
  async function withoutDocument() {
    const ctx = setup();
    await ctx.open();
    const guest = ctx.host.guests[0]!;
    guest.getURL = () => 'about:blank';
    ctx.send.mockClear();
    return { ...ctx, guest };
  }

  it('tabs: гость без документа — страница не загружена, адрес из записи, запись не переписана, отладчик не спрошен', async () => {
    const ctx = await withoutDocument();

    await expect(ctx.run('tabs')).resolves.toMatchObject({ ok: true, result: { tabs: [{ id: 't1', url: PAGE, title: '', loaded: false, viewport: null, visible: false }] } });
    expect(ctx.pages.pageOf(ctx.request('tabs'), 't1').lastUrl).toBe(PAGE);
    expect(ctx.send).not.toHaveBeenCalled();
  });

  it.each([
    ['reload', { reload: true }],
    ['reload с hard', { reload: true, hard: true }],
  ])('navigate %s у гостя без документа грузит адрес страницы, а не перезагружает пустую', async (_name, args) => {
    const { run, guest } = await withoutDocument();

    await expect(run('navigate', { tab: 't1', ...args })).resolves.toMatchObject({ ok: true });
    expect(guest.loadURL.mock.calls).toEqual([[PAGE], [PAGE]]);
    expect(guest.reload).not.toHaveBeenCalled();
    expect(guest.reloadIgnoringCache).not.toHaveBeenCalled();
  });

  it.each([
    ['порт сервиса — loaded: false', false],
    ['порт без waits — loaded: true, как раньше', true],
  ])('navigate reload ждущей страницы, не начавший перехода: %s, подсказка в notes', async (_name, withoutWaits) => {
    const ctx = await withoutDocument();
    ctx.basicAuth.isPending.mockReturnValue(true);
    // Повторный loadURL того же адреса в Electron нового перехода не начинает: did-start-navigation не приходит.
    ctx.guest.loadURL.mockImplementationOnce(() => Promise.resolve());
    const port = createServicePort(ctx.deps);
    const ops = createAgentOps({ ...ctx.deps, pages: withoutWaits ? { ...port, waits: null } : port });

    await expect(ops.run(ctx.request('navigate', { tab: 't1', reload: true }))).resolves.toMatchObject({
      ok: true,
      result: { loaded: withoutWaits, notes: [BASIC_AUTH_HINT] },
    });
    expect(ctx.guest.loadURL.mock.calls).toEqual([[PAGE], [PAGE]]);
  });
});

describe('операции агента над панелью гостевой сессии (G46)', () => {
  /** Все сессии гостевые; ответ известен только после вопроса хосту. */
  function guestProfiles(fail = false) {
    const asked = new Set<string>();
    return {
      isGuest: vi.fn(async (_work: string, sessionId: string) => {
        if (fail) throw new Error('works sync not ready');
        asked.add(sessionId);
        return true;
      }),
      known: (_work: string, sessionId: string) => (asked.has(sessionId) ? true : undefined),
      session: async () => null,
    };
  }

  it.each([false, true])('open, операции страницы и close — отказ с причиной, tabs страницу не показывает (хост молчит: %s)', async (fail) => {
    const { open, run, host } = setup({ profiles: guestProfiles(fail) });
    // Молчащий хост называется причиной: сказать «гостевая» нечем (G51, N2).
    const reason = fail ? GUEST_UNKNOWN : GUEST_PANEL;
    const denied = { ok: false, error: { code: 'access_denied', message: reason } };

    await expect(open()).resolves.toStrictEqual(denied);
    expect(stored()).toStrictEqual([]);

    const added = store.add(WORK, OWN, { url: PAGE });
    if (!added.ok) throw new Error(added.reason);
    const tab = added.page.agentId;
    for (const [op, args] of [['snapshot', { tab }], ['screenshot', { tab }], ['navigate', { tab, url: PAGE }], ['cookies', { tab, action: 'list' }], ['close', { tab }]] as const) {
      await expect(run(op, args), op).resolves.toStrictEqual(denied);
    }
    await expect(run('tabs')).resolves.toStrictEqual({ ok: true, result: { tabs: [], notes: [reason] } });
    expect(host.create).not.toHaveBeenCalled();
  });
});

describe('операции агента над панелью с общим браузером по ссылке', () => {
  function linkProfiles(log: () => string[]) {
    return {
      isGuest: async () => false,
      known: () => false,
      session: async () => null,
      opened: vi.fn(async (_work: string, _session: string, url: string) => void log().push(`opened ${url}`)),
    };
  }

  it('агент работает в панели; адрес open и navigate открывается участнику до загрузки', async () => {
    const events: { log: string[] } = { log: [] };
    const profiles = linkProfiles(() => events.log);
    const t = setup({ profiles });
    events.log = t.log;

    await expect(t.open('http://user:pass@127.0.0.1:5173/a')).resolves.toMatchObject({ ok: true });
    expect(profiles.opened.mock.calls).toEqual([[WORK, 's-02', `${SITE}/a`]]);
    profiles.opened.mockClear();
    t.log.length = 0;

    await expect(t.run('navigate', { tab: 't1', url: 'http://localhost:3000/api' })).resolves.toMatchObject({ ok: true });
    expect(t.log.filter((line) => line.startsWith('opened') || line.startsWith('loadURL'))).toEqual([
      'opened http://localhost:3000/api',
      'loadURL http://localhost:3000/api',
    ]);
  });

  it('пауза, выключенный доступ, чужая вкладка и путь без сайта участнику ничего не открывают', async () => {
    const events: { log: string[] } = { log: [] };
    const profiles = linkProfiles(() => events.log);
    const t = setup({ profiles });
    events.log = t.log;
    await t.open();
    profiles.opened.mockClear();

    await t.run('navigate', { tab: 't1', url: '/next' });
    await t.run('navigate', { tab: 't9', url: 'http://localhost:3000/' });
    t.state.allowed = false;
    await t.run('navigate', { tab: 't1', url: 'http://localhost:3000/' });
    await t.open('http://localhost:3001/');
    t.state.allowed = true;
    store.setPaused(WORK, { kind: 'session', sessionId: 's-02' }, true);
    await t.run('navigate', { tab: 't1', url: 'http://localhost:3000/' });
    await t.open('http://localhost:3001/');
    expect(profiles.opened).not.toHaveBeenCalled();
  });
});

describe('auth: пара агента на ждущий запрос basic auth', () => {
  const SECRET = { username: 'login-7f3a', password: 'pass-9c1e' };
  const noRequest = 'Page t1 does not ask for HTTP basic auth now: take a browser_snapshot to see what it shows.';

  /** Открытая страница сервиса и настоящий `createBasicAuth`: `ask` — событие `login` гостя, страница грузится, пока ждёт. */
  async function waiting() {
    const auth = createBasicAuth();
    const ctx = setup({ auth });
    await ctx.open();
    const guest = ctx.host.guests[0]!;
    // Страница, ждущая пару, грузится, пока тест не кончит загрузку.
    let loading = true;
    guest.isLoading = () => loading;
    const finishLoading = (): void => {
      loading = false;
      guest.emit('did-stop-loading');
    };
    auth.attach(guest as unknown as WebContents, { hostless: true });
    const ask = (info: { host?: string; port?: number; isProxy?: boolean; url?: string } = {}) => {
      const callback = vi.fn();
      const { url = PAGE, ...rest } = info;
      guest.emit('login', { preventDefault: () => undefined }, { url }, { scheme: 'basic', isProxy: false, host: '127.0.0.1', port: 5173, realm: 'Stand', ...rest }, callback);
      return callback;
    };
    const answer = (host = '127.0.0.1:5173') => ctx.run('auth', { tab: 't1', host, ...SECRET });
    return { ...ctx, auth, guest, ask, answer, finishLoading };
  }

  const done = (patch: Record<string, unknown>): unknown => ({
    ok: true,
    result: { tab: 't1', url: PAGE, title: 'Settings', host: '127.0.0.1:5173', rejected: false, loaded: true, notes: [], ...patch },
  });

  it('принятая пара: callback один раз, rejected: false, loaded: true, пары в ответе нет', async () => {
    const ctx = await waiting();
    const callback = ctx.ask();
    callback.mockImplementation(() => queueMicrotask(() => ctx.finishLoading()));

    const result = await ctx.answer();

    expect(result).toStrictEqual(done({}));
    expect(callback.mock.calls).toEqual([[SECRET.username, SECRET.password]]);
    for (const secret of Object.values(SECRET)) expect(JSON.stringify(result)).not.toContain(secret);
  });

  it('запрос прокси отвечается так же', async () => {
    const ctx = await waiting();
    const callback = ctx.ask({ isProxy: true, host: 'proxy.test', port: 3128 });
    callback.mockImplementation(() => queueMicrotask(() => ctx.finishLoading()));

    await expect(ctx.answer('proxy.test:3128')).resolves.toStrictEqual(done({ host: 'proxy.test:3128' }));
    expect(callback.mock.calls).toEqual([[SECRET.username, SECRET.password]]);
  });

  it('отклонённая пара: rejected: true и подсказка с фразой о непринятой паре', async () => {
    const ctx = await waiting();
    ctx.ask().mockImplementation(() => queueMicrotask(() => ctx.ask()));

    await expect(ctx.answer()).resolves.toStrictEqual(
      done({ rejected: true, loaded: false, notes: [basicAuthHint({ host: '127.0.0.1:5173', isProxy: false, retry: true })] }),
    );
  });

  it('после ответа спрашивает другой хост: rejected: false, подсказка называет его', async () => {
    const ctx = await waiting();
    ctx.ask().mockImplementation(() => queueMicrotask(() => ctx.ask({ url: 'http://frame.test/app' })));

    await expect(ctx.answer()).resolves.toStrictEqual(
      done({ loaded: false, notes: [basicAuthHint({ host: 'frame.test', isProxy: false, retry: false })] }),
    );
  });

  it('назван другой хост — отказ, callback не вызван, запрос ждёт, пары в тексте нет', async () => {
    const ctx = await waiting();
    const callback = ctx.ask();

    const result = await ctx.answer('other.test');

    expect(result).toEqual(refusal('bad_request', 'Page t1 asks for HTTP basic auth for 127.0.0.1:5173, not for the host you passed: nothing was sent.'));
    for (const secret of Object.values(SECRET)) expect(JSON.stringify(result)).not.toContain(secret);
    expect(callback).not.toHaveBeenCalled();
    expect(ctx.auth.requestOf(ctx.guest.id)?.host).toBe('127.0.0.1:5173');
  });

  it('хост в другом регистре и с пробелами по краям — тот же: пара уходит', async () => {
    const ctx = await waiting();
    const callback = ctx.ask({ url: 'http://stand.test/app' });
    callback.mockImplementation(() => queueMicrotask(() => ctx.finishLoading()));

    await expect(ctx.answer(' STAND.test ')).resolves.toStrictEqual(done({ host: 'stand.test' }));
    expect(callback.mock.calls).toEqual([[SECRET.username, SECRET.password]]);
  });

  it('никто не спрашивает — bad_request, пара не запоминается', async () => {
    const ctx = await waiting();
    const remember = vi.spyOn(ctx.auth, 'remember');

    await expect(ctx.answer()).resolves.toEqual(refusal('bad_request', noRequest));
    expect(remember).not.toHaveBeenCalled();
    expect(ctx.ask()).not.toHaveBeenCalled();
    expect(ctx.auth.requestOf(ctx.guest.id)?.retry).toBe(false);
  });

  it('поле длиннее 1024 — bad_request без самой пары в тексте', async () => {
    const ctx = await waiting();
    const callback = ctx.ask();
    const long = SECRET.password.repeat(200);

    const result = await ctx.run('auth', { tab: 't1', host: '127.0.0.1:5173', username: SECRET.username, password: long });

    expect(result).toMatchObject({ ok: false, error: { code: 'bad_request' } });
    for (const secret of Object.values(SECRET)) expect(JSON.stringify(result)).not.toContain(secret);
    expect(callback).not.toHaveBeenCalled();
  });

  it.each<[string, string, (ctx: Awaited<ReturnType<typeof waiting>>) => void]>([
    ['выключатель агентов', 'access_denied', (ctx) => { ctx.state.allowed = false; }],
    ['пауза панели', 'access_denied', () => store.setPaused(WORK, OWN, true)],
    ['человек занят на странице', 'human_busy', (ctx) => ctx.pages.setHumanBusy(WORK, stored()[0]!.id, true)],
  ])('%s — %s, запрос остаётся ждать', async (_name, code, block) => {
    const ctx = await waiting();
    const callback = ctx.ask();
    block(ctx);

    await expect(ctx.answer()).resolves.toMatchObject({ ok: false, error: { code } });
    expect(callback).not.toHaveBeenCalled();
  });
});
