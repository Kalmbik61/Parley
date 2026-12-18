/**
 * Реестр сервиса (план 2026-12-11-browser-service-pages, задача 1.4): доступ к страницам из настоящего хранилища,
 * оживление гостя по требованию через подставного хозяина страниц, предел живых страниц.
 */
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WebContents } from 'electron';
import { AGENT_LIMITS } from '@parley/protocol';
import type { BrowserAgentOpEvent } from '@parley/protocol';
import type { BrowserOwner } from '../../shared/layout-types.js';
import { workKey } from '../../shared/work-keys.js';
import type { PageRecord } from './agent-pages.js';
import type { BasicAuth } from './basic-auth.js';
import type { PageHost } from './page-host.js';
import { desktopPagesPath, openPageStore, type PageStore, type StoredPage } from './page-store.js';
import type { PageRestart } from './agent-ops.js';
import { AGENT_SEEN_MS, createServicePages, DEFAULT_PAGE_SIZE, GUEST_PANEL, PAGE_LEASE_MS, PAGES_BUSY, pageCrashed, pageEmpty, pageSize, SERVICE_LIVE_PAGES, type ServicePages, type ServicePagesDeps } from './service-pages.js';

const SESSION: BrowserOwner = { kind: 'session', sessionId: 's-01' };
const OTHER: BrowserOwner = { kind: 'session', sessionId: 's-02' };
const ROOM: BrowserOwner = { kind: 'room', roomId: 'r-01' };
const SITE = 'http://127.0.0.1:5173';
const REF = { projectPath: '/p', workId: 'w-01', sessionId: 's-01' };
const WORK = workKey(REF.projectPath, REF.workId);
const NO_PAGE = (id: string): string => `There is no page ${id} in your browsers: call browser_tabs.`;

const request = (owners: BrowserOwner[] = [SESSION]): BrowserAgentOpEvent => ({ opId: 'op-1', ref: REF, label: 'S01', owners, op: 'snapshot', args: {} });
const signal = (): AbortSignal => new AbortController().signal;

/** Обещание с ручным ответом. */
function deferred(): { promise: Promise<void>; resolve: () => void; reject: (error: Error) => void } {
  let resolve: () => void = () => {};
  let reject: (error: Error) => void = () => {};
  const promise = new Promise<void>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

/** Подставной гость: событиями управляет тест, загрузки записываются. `loading` — ответ `isLoading()`, `url` — `getURL()`. */
function fakeGuest(id: number, load: () => Promise<void>, loading: boolean) {
  let destroyed = false;
  let crashed = false;
  let devTools = false;
  const emitter = new EventEmitter();
  return Object.assign(emitter, {
    id,
    /** По умолчанию — адрес с документом; пустой адрес ставит тест. */
    url: `${SITE}/a`,
    getURL(): string {
      return this.url;
    },
    loadURL: vi.fn<(url: string) => Promise<void>>(() => load()),
    navigationHistory: { canGoBack: vi.fn(() => false), canGoForward: vi.fn(() => false) },
    isLoading: () => loading,
    isDestroyed: () => destroyed,
    isCrashed: () => crashed,
    crash: () => {
      crashed = true;
    },
    isDevToolsOpened: () => devTools,
    openDevTools: () => {
      devTools = true;
    },
    die: () => {
      destroyed = true;
      emitter.emit('destroyed');
    },
  });
}

function fakeHost() {
  const guests: Array<ReturnType<typeof fakeGuest>> = [];
  const destroys: Array<ReturnType<typeof vi.fn>> = [];
  const state = {
    guests,
    destroys,
    /** Ответ `loadURL` следующих гостей. */
    load: (): Promise<void> => Promise.resolve(),
    /** Следующие гости ещё грузятся, когда `loadURL` уже ответил. */
    loading: false,
    create: vi.fn<PageHost['create']>(async () => {
      const guest = fakeGuest(100 + guests.length, state.load, state.loading);
      const destroy = vi.fn(() => {
        if (!guest.isDestroyed()) guest.die();
      });
      guests.push(guest);
      destroys.push(destroy);
      return { contents: guest as unknown as WebContents, resize: vi.fn(), destroy };
    }),
  };
  return state;
}

let home: string;
let store: PageStore;

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), 'hh-service-pages-'));
  store = await openPageStore({ file: desktopPagesPath(home), layoutsFile: path.join(home, 'desktop', 'layouts.json') });
});

afterEach(async () => {
  vi.useRealTimers();
  await store.flushed();
  await rm(home, { recursive: true, force: true });
});

function setup(extra: Partial<ServicePagesDeps> = {}) {
  const host = fakeHost();
  const clock = { now: 1_000_000 };
  const pages = createServicePages({ store, host, now: () => clock.now, ...extra });
  return { host, clock, pages };
}

function added(owner: BrowserOwner = SESSION, url = `${SITE}/a`, work = WORK): StoredPage {
  const result = store.add(work, owner, { url });
  if (!result.ok) throw new Error(`страница не добавлена: ${result.reason}`);
  return result.page;
}

const recordOf = (pages: ServicePages, page: StoredPage, owner: BrowserOwner = SESSION): PageRecord => pages.pageOf(request([owner]), page.agentId);

/** Добавляет страницу и оживляет её. */
async function opened(pages: ServicePages, owner: BrowserOwner = SESSION, url = `${SITE}/a`): Promise<{ page: StoredPage; record: PageRecord }> {
  const page = added(owner, url);
  const record = recordOf(pages, page, owner);
  await pages.ensureLive(record, signal());
  return { page, record };
}

describe('реестр сервиса: доступ и список', () => {
  it('pageOf: своя страница — запись с seen: true, без гостя, с адресом из хранилища; объект один', () => {
    const { pages, host } = setup();
    const page = added();

    const record = pages.pageOf(request(), page.agentId);
    expect(record).toStrictEqual({
      agentId: 't1',
      webContentsId: null,
      workKey: WORK,
      owner: SESSION,
      pageId: page.id,
      visible: false,
      lastUrl: `${SITE}/a`,
      lastTitle: '',
      humanBusy: false,
      seen: true,
    });
    expect(pages.pageOf(request(), page.agentId)).toBe(record);
    expect(pages.fresh(record)).toBe(record);
    expect(pages.listed(request()).records[0]).toBe(record);
    expect(pages.live(record)).toBeNull();
    expect(host.create).not.toHaveBeenCalled();
  });

  it('pageOf: неизвестный id и страница чужого хозяина — no_tab с одним и тем же текстом', () => {
    const { pages } = setup();
    const foreign = added(OTHER);

    expect(() => pages.pageOf(request(), 't9')).toThrow(expect.objectContaining({ code: 'no_tab', message: NO_PAGE('t9') }));
    expect(() => pages.pageOf(request(), foreign.agentId)).toThrow(expect.objectContaining({ code: 'no_tab', message: NO_PAGE(foreign.agentId) }));
  });

  it('pageOf: панель на паузе — access_denied; isPaused читает хранилище', () => {
    const { pages } = setup();
    const page = added();
    expect(pages.isPaused(WORK, SESSION)).toBe(false);

    store.setPaused(WORK, SESSION, true);
    expect(pages.isPaused(WORK, SESSION)).toBe(true);
    expect(() => pages.pageOf(request(), page.agentId)).toThrow(
      expect.objectContaining({ code: 'access_denied', message: 'The human paused agents in this browser panel (paused by the human).' }),
    );
  });

  it('после store.remove — no_tab, fresh — undefined', () => {
    const { pages } = setup();
    const page = added();
    const record = recordOf(pages, page);

    store.remove(WORK, page.id);
    expect(() => pages.pageOf(request(), page.agentId)).toThrow(expect.objectContaining({ code: 'no_tab' }));
    expect(pages.fresh(record)).toBeUndefined();
  });

  it('fresh: новая страница с тем же id — другая: у прежней записи undefined, у новой — она сама', () => {
    const { pages } = setup();
    const page = added();
    const old = recordOf(pages, page);
    store.remove(WORK, page.id);
    const again = store.add(WORK, SESSION, { id: page.id, url: `${SITE}/b` });
    if (!again.ok) throw new Error(`страница не добавлена: ${again.reason}`);

    expect(pages.fresh(old)).toBeUndefined();
    const next = recordOf(pages, again.page);
    expect(next).not.toBe(old);
    expect(pages.fresh(next)).toBe(next);
    expect(pages.fresh(old)).toBeUndefined();
  });

  it('listed: только доступные и не на паузе, по номеру — t2 раньше t10; known всегда true', () => {
    const { pages } = setup();
    // Панель s-01 заведена первой и получает t1 и t7–t10: порядок панелей с порядком номеров не совпадает.
    added(SESSION);
    for (let i = 0; i < 5; i += 1) added(OTHER);
    for (let i = 0; i < 4; i += 1) added(SESSION);
    added(ROOM);
    const ids = (owners: BrowserOwner[]): string[] => pages.listed(request(owners)).records.map((record) => record.agentId);

    expect(ids([SESSION, OTHER])).toEqual(['t1', 't2', 't3', 't4', 't5', 't6', 't7', 't8', 't9', 't10']);
    expect(ids([SESSION])).toEqual(['t1', 't7', 't8', 't9', 't10']);
    store.setPaused(WORK, SESSION, true);
    expect(ids([SESSION, ROOM])).toEqual(['t11']);
  });

  it('listed: у работы без страниц пусто и known: true', () => {
    const { pages } = setup();
    expect(pages.listed(request())).toEqual({ records: [], known: true });
  });

  it('agentIdFor отдаёт id из хранилища, неизвестная страница — исключение; записи окна ничего не меняют', () => {
    const { pages } = setup();
    const page = added();
    const record = recordOf(pages, page);

    expect(pages.agentIdFor(WORK, page.id)).toBe('t1');
    expect(() => pages.agentIdFor(WORK, 'bp-000000')).toThrow('Unknown browser page: bp-000000');
    pages.register({ kind: 'hello', generation: 'g-1' });
    pages.register({ kind: 'gone', generation: 'g-1', workKey: WORK, pageId: page.id });
    expect(pages.pageOf(request(), 't1')).toBe(record);
  });
});

describe('реестр сервиса: оживление', () => {
  it('холодная страница: один host.create с размером по умолчанию, загрузка её адреса, live отдаёт гостя, takeReloaded — истина один раз', async () => {
    const { pages, host } = setup();
    const { record } = await opened(pages);

    expect(host.create).toHaveBeenCalledTimes(1);
    expect(host.create.mock.calls[0]![0].size).toEqual({ width: 400, height: 900 });
    expect(DEFAULT_PAGE_SIZE).toEqual({ width: 400, height: 900 });
    expect(host.guests[0]!.loadURL.mock.calls).toEqual([[`${SITE}/a`]]);
    expect(pages.live(record)).toBe(host.guests[0]);
    expect(record.webContentsId).toBe(100);
    expect(pages.takeReloaded(record)).toBe(true);
    expect(pages.takeReloaded(record)).toBe(false);
  });

  it('размер гостя — из хранилища', async () => {
    const { pages, host } = setup();
    const page = added();
    store.patch(WORK, page.id, { size: { width: 640, height: 480 } });

    await pages.ensureLive(recordOf(pages, page), signal());
    expect(host.create.mock.calls[0]![0].size).toEqual({ width: 640, height: 480 });
  });

  it('popup и favicon гостя уходят вызывающему вместе с записью', async () => {
    const popup = vi.fn();
    const favicon = vi.fn();
    const { pages, host } = setup({ popup, favicon });
    const { record } = await opened(pages);

    const options = host.create.mock.calls[0]![0];
    options.popup('https://example.test/');
    options.favicon('data:image/png;base64,AA==');
    expect(popup.mock.calls).toEqual([[record, 'https://example.test/']]);
    expect(favicon.mock.calls).toEqual([[record, 'data:image/png;base64,AA==']]);
  });

  it('два одновременных ensureLive — одно создание и одна загрузка; второй ждёт загрузку, хотя гость уже есть', async () => {
    const { pages, host } = setup();
    const load = deferred();
    host.load = () => load.promise;
    const record = recordOf(pages, added());
    let done = 0;
    const first = pages.ensureLive(record, signal()).then(() => (done += 1));
    await vi.waitFor(() => expect(pages.live(record)).not.toBeNull());
    const second = pages.ensureLive(record, signal()).then(() => (done += 1));

    await new Promise((resolve) => setImmediate(resolve));
    expect(done).toBe(0);
    load.resolve();
    await Promise.all([first, second]);
    expect(host.create).toHaveBeenCalledTimes(1);
    expect(host.guests[0]!.loadURL).toHaveBeenCalledTimes(1);
  });

  it('живая страница — без действий', async () => {
    const { pages, host } = setup();
    const { record } = await opened(pages);

    await pages.ensureLive(record, signal());
    expect(host.create).toHaveBeenCalledTimes(1);
    expect(host.destroys[0]).not.toHaveBeenCalled();
    expect(host.guests[0]!.loadURL).toHaveBeenCalledTimes(1);
  });

  it('страница без адреса — отказ без создания и без признака «загружена заново»', async () => {
    const { pages, host } = setup();
    const record = recordOf(pages, added(SESSION, ''));

    await expect(pages.ensureLive(record, signal())).rejects.toMatchObject({ code: 'tab_not_loaded', message: pageEmpty('t1') });
    expect(host.create).not.toHaveBeenCalled();
    expect(pages.takeReloaded(record)).toBe(false);
  });

  it('страницы нет в хранилище — no_tab', async () => {
    const { pages, host } = setup();
    const page = added();
    const record = recordOf(pages, page);
    store.remove(WORK, page.id);

    await expect(pages.ensureLive(record, signal())).rejects.toMatchObject({ code: 'no_tab', message: NO_PAGE('t1') });
    expect(host.create).not.toHaveBeenCalled();
  });

  it('уже оборванный сигнал — его причина, гость не создаётся', async () => {
    const { pages, host } = setup();
    const record = recordOf(pages, added());
    const reason = new Error('stopped');

    await expect(pages.ensureLive(record, AbortSignal.abort(reason))).rejects.toBe(reason);
    expect(host.create).not.toHaveBeenCalled();
  });

  it('загрузка дольше loadMs — ensureLive отвечает по сроку, гость жив', async () => {
    const { pages, host } = setup({ loadMs: 50 });
    host.load = () => new Promise<void>(() => {});
    const record = recordOf(pages, added());
    vi.useFakeTimers();
    let done = false;
    const pending = pages.ensureLive(record, signal()).then(() => {
      done = true;
    });

    await vi.advanceTimersByTimeAsync(49);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(pages.live(record)).toBe(host.guests[0]);
    expect(pages.takeReloaded(record)).toBe(true);
  });

  it('срок загрузки по умолчанию — AGENT_LIMITS.loadMs; после ответа таймеров не остаётся', async () => {
    const { pages, host } = setup();
    host.load = () => new Promise<void>(() => {});
    const record = recordOf(pages, added());
    vi.useFakeTimers();
    let done = false;
    const pending = pages.ensureLive(record, signal()).then(() => {
      done = true;
    });

    await vi.advanceTimersByTimeAsync(AGENT_LIMITS.loadMs - 1);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(vi.getTimerCount()).toBe(0);
  });

  it('отказ загрузки (ERR_ABORTED и настоящий сбой) — ensureLive отвечает, гость жив', async () => {
    const { pages, host } = setup();
    host.load = () => Promise.reject(new Error('ERR_ABORTED (-3)'));
    const { record } = await opened(pages);

    expect(pages.live(record)).toBe(host.guests[0]);
    expect(host.destroys[0]).not.toHaveBeenCalled();
    expect(pages.takeReloaded(record)).toBe(true);
  });

  it.each([
    ['отклонён ERR_ABORTED', (): Promise<void> => Promise.reject(new Error('ERR_ABORTED (-3)'))],
    ['выполнен', (): Promise<void> => Promise.resolve()],
  ])('loadURL %s, а страница ещё грузится, — ensureLive ждёт did-stop-loading', async (_name, load) => {
    const { pages, host } = setup();
    host.load = load;
    host.loading = true;
    const record = recordOf(pages, added());
    let done = false;
    const pending = pages.ensureLive(record, signal()).then(() => {
      done = true;
    });
    await vi.waitFor(() => expect(host.guests[0]?.listenerCount('did-stop-loading')).toBe(1));

    await new Promise((resolve) => setImmediate(resolve));
    expect(done).toBe(false);
    host.guests[0]!.emit('did-stop-loading');
    await pending;
    expect(host.guests[0]!.listenerCount('did-stop-loading')).toBe(0);
    expect(pages.takeReloaded(record)).toBe(true);
  });

  it('страница грузится до самого loadMs — ensureLive отвечает по сроку, слушателя и таймера не остаётся', async () => {
    const { pages, host } = setup({ loadMs: 50 });
    host.loading = true;
    const record = recordOf(pages, added());
    vi.useFakeTimers();
    let done = false;
    const pending = pages.ensureLive(record, signal()).then(() => {
      done = true;
    });

    await vi.advanceTimersByTimeAsync(49);
    expect(done).toBe(false);
    expect(host.guests[0]!.listenerCount('did-stop-loading')).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(host.guests[0]!.listenerCount('did-stop-loading')).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('выгрузка, пока ждали did-stop-loading, кончает ожидание и снимает слушателя', async () => {
    const { pages, host } = setup();
    host.loading = true;
    const page = added();
    const record = recordOf(pages, page);
    const pending = expect(pages.ensureLive(record, signal())).rejects.toMatchObject({ code: 'tab_not_loaded' });
    await vi.waitFor(() => expect(host.guests[0]?.listenerCount('did-stop-loading')).toBe(1));

    pages.unload(WORK, page.id);
    await pending;
    expect(host.guests[0]!.listenerCount('did-stop-loading')).toBe(0);
  });

  it('обрыв сигналом во время загрузки — причина сигнала; загрузка идёт дальше, второй гость не создаётся', async () => {
    const { pages, host } = setup();
    const load = deferred();
    host.load = () => load.promise;
    const record = recordOf(pages, added());
    const control = new AbortController();
    const reason = new Error('stopped');
    const first = expect(pages.ensureLive(record, control.signal)).rejects.toBe(reason);
    await vi.waitFor(() => expect(pages.live(record)).not.toBeNull());

    control.abort(reason);
    await first;
    const second = pages.ensureLive(record, signal());
    load.resolve();
    await second;
    expect(host.create).toHaveBeenCalledTimes(1);
    expect(pages.takeReloaded(record)).toBe(true);
  });

  it('отказ host.create — tab_not_loaded, страница без гостя; следующая попытка создаёт', async () => {
    const { pages, host } = setup();
    host.create.mockRejectedValueOnce(new Error('The browser page was not ready within 10000 ms.'));
    const record = recordOf(pages, added());

    await expect(pages.ensureLive(record, signal())).rejects.toMatchObject({
      code: 'tab_not_loaded',
      message: 'Page t1 could not be loaded (The browser page was not ready within 10000 ms.): retry in a moment.',
    });
    expect(pages.live(record)).toBeNull();
    expect(record.webContentsId).toBeNull();
    expect(pages.takeReloaded(record)).toBe(false);

    await pages.ensureLive(record, signal());
    expect(host.create).toHaveBeenCalledTimes(2);
    expect(pages.live(record)).toBe(host.guests[0]);
  });

  it('страница убрана из хранилища, пока создавался гость, — гость уничтожен, no_tab, адрес не грузится', async () => {
    const { pages, host } = setup();
    const page = added();
    const record = recordOf(pages, page);
    const pending = expect(pages.ensureLive(record, signal())).rejects.toMatchObject({ code: 'no_tab' });
    store.remove(WORK, page.id);

    await pending;
    expect(host.destroys[0]).toHaveBeenCalledTimes(1);
    expect(host.guests[0]!.loadURL).not.toHaveBeenCalled();
    expect(record.webContentsId).toBeNull();
  });

  it('страница убрана из хранилища, пока грузился адрес, — гость уничтожен, no_tab', async () => {
    const { pages, host } = setup();
    const load = deferred();
    host.load = () => load.promise;
    const page = added();
    const record = recordOf(pages, page);
    const pending = expect(pages.ensureLive(record, signal())).rejects.toMatchObject({ code: 'no_tab' });
    await vi.waitFor(() => expect(pages.live(record)).not.toBeNull());

    store.remove(WORK, page.id);
    load.resolve();
    await pending;
    expect(host.destroys[0]).toHaveBeenCalled();
    expect(record.webContentsId).toBeNull();
  });

  it('unload во время создания — гость уничтожен, ждущий получает tab_not_loaded', async () => {
    const { pages, host } = setup();
    const page = added();
    const record = recordOf(pages, page);
    const pending = expect(pages.ensureLive(record, signal())).rejects.toMatchObject({ code: 'tab_not_loaded' });
    pages.unload(WORK, page.id);

    await pending;
    expect(host.destroys[0]).toHaveBeenCalledTimes(1);
    expect(host.guests[0]!.loadURL).not.toHaveBeenCalled();
  });

  it('гость умер, пока грузился адрес, — tab_not_loaded, не дожидаясь загрузки; следующий вызов создаёт заново', async () => {
    const { pages, host } = setup();
    host.load = () => new Promise<void>(() => {});
    const record = recordOf(pages, added());
    const pending = expect(pages.ensureLive(record, signal())).rejects.toMatchObject({
      code: 'tab_not_loaded',
      message: 'Page t1 was unloaded while it was loading: retry in a moment.',
    });
    await vi.waitFor(() => expect(pages.live(record)).not.toBeNull());

    host.guests[0]!.die();
    await pending;
    expect(pages.live(record)).toBeNull();
    host.load = () => Promise.resolve();
    await pages.ensureLive(record, signal());
    expect(pages.live(record)).toBe(host.guests[1]);
  });

  it('destroyed гостя — live отдаёт null; следующий ensureLive создаёт гостя заново и снова ставит признак', async () => {
    const { pages, host } = setup();
    const { record } = await opened(pages);
    expect(pages.takeReloaded(record)).toBe(true);

    host.guests[0]!.die();
    expect(pages.live(record)).toBeNull();
    expect(record.webContentsId).toBeNull();

    await pages.ensureLive(record, signal());
    expect(host.create).toHaveBeenCalledTimes(2);
    expect(pages.live(record)).toBe(host.guests[1]);
    expect(pages.takeReloaded(record)).toBe(true);
  });
});

describe('реестр сервиса: адрес и заголовок', () => {
  it('переход главного кадра — новый адрес в записи и в хранилище, пара user:pass в хранилище не попадает', async () => {
    const { pages, host } = setup();
    const { page, record } = await opened(pages);
    const guest = host.guests[0]!;
    const stored = (): string | undefined => store.page(WORK, page.id)?.page.url;

    guest.emit('did-navigate', {}, 'http://user:pass@127.0.0.1:5173/b', 200, 'OK');
    expect(record.lastUrl).toBe('http://user:pass@127.0.0.1:5173/b');
    expect(stored()).toBe(`${SITE}/b`);
    await store.flushed();
    expect(await readFile(desktopPagesPath(home), 'utf8')).not.toContain('user:pass');

    guest.emit('did-navigate-in-page', {}, `${SITE}/b#part`, true);
    expect(record.lastUrl).toBe(`${SITE}/b#part`);
    expect(stored()).toBe(`${SITE}/b#part`);

    guest.emit('did-navigate-in-page', {}, `${SITE}/frame`, false);
    expect(record.lastUrl).toBe(`${SITE}/b#part`);
    expect(stored()).toBe(`${SITE}/b#part`);
  });

  it('запись без гостя берёт адрес из хранилища, у живой остаётся записанный событиями перехода', async () => {
    const { pages, host } = setup();
    const page = added();
    const record = recordOf(pages, page);

    store.patch(WORK, page.id, { url: `${SITE}/b` });
    expect(recordOf(pages, page).lastUrl).toBe(`${SITE}/b`);
    store.patch(WORK, page.id, { url: `${SITE}/c` });
    expect(pages.listed(request()).records[0]?.lastUrl).toBe(`${SITE}/c`);

    await pages.ensureLive(record, signal());
    // about:blank хранилище не держит: у живой записи он, в файле прежний адрес.
    host.guests[0]!.emit('did-navigate', {}, 'about:blank', 200, 'OK');
    expect(recordOf(pages, page).lastUrl).toBe('about:blank');
    expect(pages.listed(request()).records[0]?.lastUrl).toBe('about:blank');
    expect(store.page(WORK, page.id)?.page.url).toBe(`${SITE}/c`);
  });

  it('about:blank — в записи, а хранилище держит прежний адрес', async () => {
    const { pages, host } = setup();
    const { page, record } = await opened(pages);

    host.guests[0]!.emit('did-navigate', {}, 'about:blank', 200, 'OK');
    expect(record.lastUrl).toBe('about:blank');
    expect(store.page(WORK, page.id)?.page.url).toBe(`${SITE}/a`);
  });

  it('заголовок — в записи; события выгруженного гостя ничего не меняют', async () => {
    const { pages, host } = setup();
    const { page, record } = await opened(pages);
    const guest = host.guests[0]!;
    guest.emit('page-title-updated', {}, 'Settings', true);
    expect(record.lastTitle).toBe('Settings');

    pages.unload(WORK, page.id);
    guest.emit('page-title-updated', {}, 'Old', true);
    guest.emit('did-navigate', {}, `${SITE}/old`, 200, 'OK');
    expect(record.lastTitle).toBe('Settings');
    expect(record.lastUrl).toBe(`${SITE}/a`);
    expect(store.page(WORK, page.id)?.page.url).toBe(`${SITE}/a`);
  });
});

describe('реестр сервиса: предел живых страниц', () => {
  /** Три страницы s-01 при пределе в две: первые две оживлены с разницей в секунду. */
  async function full() {
    const ctx = setup({ livePages: 2 });
    const first = await opened(ctx.pages);
    ctx.clock.now += 1000;
    const second = await opened(ctx.pages);
    const third = recordOf(ctx.pages, added());
    return { ...ctx, first, second, third };
  }

  it('предел занят — выгружается страница с самым давним обращением вне аренды', async () => {
    const { pages, host, clock, first, second, third } = await full();
    clock.now += PAGE_LEASE_MS;

    await pages.ensureLive(third, signal());
    expect(pages.live(first.record)).toBeNull();
    expect(host.destroys[0]).toHaveBeenCalledTimes(1);
    expect(pages.live(second.record)).toBe(host.guests[1]);
    expect(pages.live(third)).toBe(host.guests[2]);
    expect(store.page(WORK, first.page.id)).not.toBeNull();
  });

  it('touch продлевает аренду: выгружается другая', async () => {
    const { pages, clock, first, second, third } = await full();
    clock.now += PAGE_LEASE_MS;
    pages.touch(first.record);

    await pages.ensureLive(third, signal());
    expect(pages.live(first.record)).not.toBeNull();
    expect(pages.live(second.record)).toBeNull();
  });

  it('все в аренде — tab_not_loaded с PAGES_BUSY, ни одна не выгружена; по истечении аренды место находится', async () => {
    const { pages, host, clock, third } = await full();
    // Первой странице до конца аренды остаётся миллисекунда.
    clock.now += PAGE_LEASE_MS - 1001;

    await expect(pages.ensureLive(third, signal())).rejects.toMatchObject({ code: 'tab_not_loaded', message: PAGES_BUSY });
    expect(host.create).toHaveBeenCalledTimes(2);
    for (const destroy of host.destroys) expect(destroy).not.toHaveBeenCalled();

    clock.now += 1;
    await pages.ensureLive(third, signal());
    expect(host.create).toHaveBeenCalledTimes(3);
  });

  it('показанная страница не выгружается; после скрытия аренда считается от него', async () => {
    const { pages, host, clock, first, second, third } = await full();
    pages.setShown(WORK, first.page.id, true);
    pages.setShown(WORK, second.page.id, true);
    expect(first.record.visible).toBe(true);
    clock.now += PAGE_LEASE_MS * 2;
    await expect(pages.ensureLive(third, signal())).rejects.toMatchObject({ message: PAGES_BUSY });

    pages.setShown(WORK, first.page.id, false);
    expect(first.record.visible).toBe(false);
    clock.now += PAGE_LEASE_MS - 1;
    await expect(pages.ensureLive(third, signal())).rejects.toMatchObject({ message: PAGES_BUSY });
    for (const destroy of host.destroys) expect(destroy).not.toHaveBeenCalled();

    clock.now += 1;
    await pages.ensureLive(third, signal());
    expect(pages.live(first.record)).toBeNull();
    expect(pages.live(second.record)).not.toBeNull();
  });

  it('грузящаяся страница занимает место и не выгружается', async () => {
    const { pages, host, clock } = setup({ livePages: 1 });
    const load = deferred();
    host.load = () => load.promise;
    const first = recordOf(pages, added());
    const pending = pages.ensureLive(first, signal());
    const second = recordOf(pages, added());
    clock.now += PAGE_LEASE_MS * 2;

    // Гость первой ещё создаётся, потом грузит адрес: в обоих случаях место занято.
    await expect(pages.ensureLive(second, signal())).rejects.toMatchObject({ message: PAGES_BUSY });
    await vi.waitFor(() => expect(pages.live(first)).not.toBeNull());
    await expect(pages.ensureLive(second, signal())).rejects.toMatchObject({ message: PAGES_BUSY });
    load.resolve();
    await pending;
    expect(host.create).toHaveBeenCalledTimes(1);
  });

  it('убранная из хранилища страница место не занимает', async () => {
    const { pages, host } = setup({ livePages: 1 });
    const first = await opened(pages);
    store.remove(WORK, first.page.id);

    await opened(pages);
    expect(host.destroys[0]).toHaveBeenCalledTimes(1);
    expect(host.create).toHaveBeenCalledTimes(2);
  });

  it('по умолчанию живых страниц не больше двенадцати', async () => {
    const { pages, host } = setup();
    expect(SERVICE_LIVE_PAGES).toBe(12);
    const owners = [SESSION, OTHER, ROOM];
    for (let i = 0; i < 12; i += 1) await opened(pages, owners[i % 3]);

    await expect(opened(pages, SESSION)).rejects.toMatchObject({ message: PAGES_BUSY });
    expect(host.create).toHaveBeenCalledTimes(12);
  });

  it('touch ставит agentAt панели, setShown его не меняет', async () => {
    const { pages, clock } = setup();
    const { page, record } = await opened(pages);
    expect(pages.agentAt(WORK, SESSION)).toBeNull();

    pages.setShown(WORK, page.id, true);
    expect(pages.agentAt(WORK, SESSION)).toBeNull();
    pages.touch(record);
    expect(pages.agentAt(WORK, SESSION)).toBe(clock.now);
    expect(pages.agentAt(WORK, OTHER)).toBeNull();

    const touched = clock.now;
    clock.now += 5000;
    pages.setShown(WORK, page.id, false);
    expect(pages.agentAt(WORK, SESSION)).toBe(touched);
  });

  it('agentSeen: первая операция панели зовёт его, следующие AGENT_SEEN_MS — нет, через срок — снова; у другой панели свой счёт', async () => {
    const agentSeen = vi.fn<(workKey: string) => void>();
    const { pages, clock } = setup({ agentSeen });
    const { record } = await opened(pages, SESSION);
    const other = await opened(pages, OTHER);
    agentSeen.mockClear();

    pages.touch(record);
    expect(agentSeen).toHaveBeenCalledTimes(1);
    expect(agentSeen).toHaveBeenLastCalledWith(WORK);
    // agentAt уже свежий, когда зовётся agentSeen: окно получит снимок с ним.
    clock.now += AGENT_SEEN_MS - 1;
    pages.touch(record);
    pages.touch(record);
    expect(agentSeen).toHaveBeenCalledTimes(1);

    // Другая панель считает своё время.
    pages.touch(other.record);
    expect(agentSeen).toHaveBeenCalledTimes(2);

    clock.now += 1;
    pages.touch(record);
    expect(agentSeen).toHaveBeenCalledTimes(3);
  });

  it('agentSeen: срок считается от прошлого сообщения, а не от прошлой операции', async () => {
    const agentSeen = vi.fn<(workKey: string) => void>();
    const { pages, clock } = setup({ agentSeen });
    const { record } = await opened(pages, SESSION);
    agentSeen.mockClear();

    // Агент работает без пауз: операция каждые 20 с.
    for (let i = 0; i < 7; i += 1) {
      pages.touch(record);
      clock.now += 20_000;
    }
    // Операции в 0, 20, 40, 60, 80, 100, 120 с: сообщения в 0, 60 и 120 с.
    expect(agentSeen).toHaveBeenCalledTimes(3);
  });

  it('agentSeen: finished тоже считается операцией и подчиняется тому же сроку', async () => {
    const agentSeen = vi.fn<(workKey: string) => void>();
    const { pages } = setup({ agentSeen });
    const { record } = await opened(pages, SESSION);
    agentSeen.mockClear();

    pages.touch(record);
    pages.finished(record);
    expect(agentSeen).toHaveBeenCalledTimes(1);
  });
});

describe('реестр сервиса: выгрузка по сроку', () => {
  /** Страница, открытая агентом, с живым гостем. */
  async function openedByAgent(pages: ServicePages, owner: BrowserOwner = SESSION): Promise<{ page: StoredPage; record: PageRecord }> {
    const result = store.add(WORK, owner, { url: `${SITE}/a`, openedBy: 'agent' });
    if (!result.ok) throw new Error(`страница не добавлена: ${result.reason}`);
    const record = recordOf(pages, result.page, owner);
    await pages.ensureLive(record, signal());
    return { page: result.page, record };
  }

  it('срок вышел: гость уничтожен, changed вызван, запись на месте; следующий ensureLive даёт нового гостя и «загружена заново» один раз', async () => {
    const changed = vi.fn();
    const { pages, host, clock } = setup({ changed });
    const { page, record } = await openedByAgent(pages);
    expect(pages.takeReloaded(record)).toBe(true);
    clock.now += PAGE_LEASE_MS;
    changed.mockClear();

    pages.sweep();
    expect(host.destroys[0]).toHaveBeenCalledTimes(1);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(changed).toHaveBeenCalledWith(record);
    expect(pages.live(record)).toBeNull();
    expect(record.webContentsId).toBeNull();
    expect(store.page(WORK, page.id)).not.toBeNull();

    await pages.ensureLive(record, signal());
    expect(host.create).toHaveBeenCalledTimes(2);
    expect(pages.live(record)).not.toBeNull();
    expect(pages.takeReloaded(record)).toBe(true);
    expect(pages.takeReloaded(record)).toBe(false);
  });

  it('срок не вышел — гость на месте', async () => {
    const { pages, host, clock } = setup();
    await openedByAgent(pages);
    clock.now += PAGE_LEASE_MS - 1;

    pages.sweep();
    expect(host.destroys[0]).not.toHaveBeenCalled();
  });

  it('touch сдвигает срок', async () => {
    const { pages, host, clock } = setup();
    const { record } = await openedByAgent(pages);
    clock.now += PAGE_LEASE_MS - 1;
    pages.touch(record);
    clock.now += PAGE_LEASE_MS - 1;

    pages.sweep();
    expect(host.destroys[0]).not.toHaveBeenCalled();

    clock.now += 1;
    pages.sweep();
    expect(host.destroys[0]).toHaveBeenCalledTimes(1);
  });

  it('показанная в окне страница на месте и после срока; после скрытия срок считается от скрытия', async () => {
    const { pages, host, clock } = setup();
    const { page } = await openedByAgent(pages);
    pages.setShown(WORK, page.id, true);
    clock.now += PAGE_LEASE_MS * 2;

    pages.sweep();
    expect(host.destroys[0]).not.toHaveBeenCalled();

    pages.setShown(WORK, page.id, false);
    clock.now += PAGE_LEASE_MS - 1;
    pages.sweep();
    expect(host.destroys[0]).not.toHaveBeenCalled();

    clock.now += 1;
    pages.sweep();
    expect(host.destroys[0]).toHaveBeenCalledTimes(1);
  });

  it('страница, открытая человеком, по сроку не выгружается', async () => {
    const { pages, host, clock } = setup();
    await opened(pages);
    clock.now += PAGE_LEASE_MS * 2;

    pages.sweep();
    expect(host.destroys[0]).not.toHaveBeenCalled();
  });

  it('идёт оживление — гость на месте', async () => {
    const { pages, host, clock } = setup();
    const gate = deferred();
    host.load = () => gate.promise;
    const opening = openedByAgent(pages);
    await vi.waitFor(() => expect(host.guests[0]?.loadURL).toHaveBeenCalled());
    clock.now += PAGE_LEASE_MS * 2;

    pages.sweep();
    expect(host.destroys[0]).not.toHaveBeenCalled();

    gate.resolve();
    await opening;
  });

  it('открыты DevTools — гость на месте', async () => {
    const { pages, host, clock } = setup();
    await openedByAgent(pages);
    host.guests[0]!.openDevTools();
    clock.now += PAGE_LEASE_MS * 2;

    pages.sweep();
    expect(host.destroys[0]).not.toHaveBeenCalled();
  });

  it('упавший гость не тронут', async () => {
    const { pages, host, clock } = setup();
    await openedByAgent(pages);
    host.guests[0]!.crash();
    clock.now += PAGE_LEASE_MS * 2;

    pages.sweep();
    expect(host.destroys[0]).not.toHaveBeenCalled();
  });

  it('из двух страниц выгружается только та, у которой вышел срок', async () => {
    const { pages, host, clock } = setup();
    await openedByAgent(pages);
    const second = await openedByAgent(pages, OTHER);
    clock.now += PAGE_LEASE_MS - 1;
    pages.touch(second.record);
    clock.now += 1;

    pages.sweep();
    expect(host.destroys[0]).toHaveBeenCalledTimes(1);
    expect(host.destroys[1]).not.toHaveBeenCalled();
    expect(pages.live(second.record)).not.toBeNull();
  });
});

describe('реестр сервиса: пауза, выгрузка, уборка', () => {
  it('pauseFor — пауза в хранилище и запись; чужой id — null', async () => {
    const { pages } = setup();
    const { record } = await opened(pages);

    expect(pages.pauseFor(999)).toBeNull();
    expect(pages.isPaused(WORK, SESSION)).toBe(false);
    expect(pages.pauseFor(100)).toBe(record);
    expect(store.panels(WORK)['session:s-01']?.paused).toBe(true);
  });

  it('setHumanBusy ставит humanBusy записи', () => {
    const { pages } = setup();
    const page = added();
    const record = recordOf(pages, page);

    pages.setHumanBusy(WORK, page.id, true);
    expect(record.humanBusy).toBe(true);
    pages.setHumanBusy(WORK, page.id, false);
    expect(record.humanBusy).toBe(false);
  });

  it('unload уничтожает гостя, страница остаётся в хранилище', async () => {
    const { pages, host } = setup();
    const { page, record } = await opened(pages);

    pages.unload(WORK, page.id);
    expect(host.destroys[0]).toHaveBeenCalledTimes(1);
    expect(pages.live(record)).toBeNull();
    expect(record.webContentsId).toBeNull();
    expect(store.page(WORK, page.id)).not.toBeNull();
    expect(pages.fresh(record)).toBe(record);
  });

  it('prune() уничтожает гостей страниц, убранных store.remove и store.removeWork, остальных не трогает', async () => {
    const { pages, host } = setup();
    const removed = await opened(pages);
    const kept = await opened(pages);
    const otherWork = workKey('/p', 'w-02');
    const gone = added(SESSION, `${SITE}/c`, otherWork);
    const goneRecord = pages.pageOf({ ...request(), ref: { ...REF, workId: 'w-02' } }, gone.agentId);
    await pages.ensureLive(goneRecord, signal());

    store.remove(WORK, removed.page.id);
    store.removeWork(otherWork);
    pages.prune();
    expect(host.destroys[0]).toHaveBeenCalledTimes(1);
    expect(host.destroys[1]).not.toHaveBeenCalled();
    expect(host.destroys[2]).toHaveBeenCalledTimes(1);
    expect(pages.live(kept.record)).toBe(host.guests[1]);
    expect(pages.live(goneRecord)).toBeNull();
  });

  it('prune(keep) уничтожает гостей хозяев с ответом false, записи в файле остаются', async () => {
    const { pages, host } = setup();
    const mine = await opened(pages, SESSION);
    const other = await opened(pages, OTHER);
    const keep = vi.fn((_workKey: string, owner: BrowserOwner) => owner.kind === 'session' && owner.sessionId === 's-01');

    pages.prune(keep);
    expect(keep.mock.calls).toEqual([
      [WORK, SESSION],
      [WORK, OTHER],
    ]);
    expect(host.destroys[0]).not.toHaveBeenCalled();
    expect(host.destroys[1]).toHaveBeenCalledTimes(1);
    expect(pages.live(mine.record)).not.toBeNull();
    expect(pages.live(other.record)).toBeNull();
    await store.flushed();
    expect(await readFile(desktopPagesPath(home), 'utf8')).toContain(other.page.id);
  });
});

describe('реестр сервиса: подготовка гостя и размер', () => {
  const VIEWPORT = { width: 800, height: 600, mobile: false, dpr: 1 } as const;

  /** Реестр с подставными эмуляцией и basic-auth; `calls` — порядок шагов до загрузки адреса. */
  function prepared() {
    const calls: string[] = [];
    const emulation = {
      set: vi.fn<NonNullable<ServicePagesDeps['emulation']>['set']>(async () => {
        calls.push('emulation.set');
        return { scale: 1 };
      }),
    };
    const basicAuth = {
      claimPage: vi.fn<NonNullable<ServicePagesDeps['basicAuth']>['claimPage']>(() => {
        calls.push('claimPage');
      }),
    };
    const ctx = setup({ emulation, basicAuth });
    ctx.host.load = () => {
      calls.push('loadURL');
      return Promise.resolve();
    };
    return { ...ctx, calls, emulation, basicAuth };
  }

  /** Страница со своим размером вьюпорта. */
  function sized(): StoredPage {
    const result = store.add(WORK, SESSION, { url: `${SITE}/a`, viewport: VIEWPORT });
    if (!result.ok) throw new Error(`страница не добавлена: ${result.reason}`);
    return result.page;
  }

  it('pageSize: viewport (повёрнутый пресет — повёрнутым), иначе последний размер показанной области, иначе 400 × 900', () => {
    const size = { width: 640, height: 480 };

    expect(pageSize({ viewport: { preset: 'mobile-m', rotated: true, dpr: 2 }, size })).toStrictEqual({ width: 812, height: 375 });
    expect(pageSize({ viewport: VIEWPORT })).toStrictEqual({ width: 800, height: 600 });
    expect(pageSize({ size })).toEqual(size);
    expect(pageSize({})).toEqual({ width: 400, height: 900 });
  });

  it('гость создаётся в размере viewport; пара и эмуляция — до загрузки адреса', async () => {
    const { pages, host, calls, emulation, basicAuth } = prepared();
    const page = sized();

    await pages.ensureLive(recordOf(pages, page), signal());
    expect(host.create.mock.calls[0]![0].size).toEqual({ width: 800, height: 600 });
    expect(calls).toEqual(['claimPage', 'emulation.set', 'loadURL']);
    expect(basicAuth.claimPage.mock.calls).toEqual([[100, page.id]]);
    expect(emulation.set.mock.calls).toEqual([[100, VIEWPORT, { width: 800, height: 600 }]]);
  });

  it('у страницы без viewport эмуляция не ставится', async () => {
    const { pages, calls } = prepared();

    await opened(pages);
    expect(calls).toEqual(['claimPage', 'loadURL']);
  });

  it('эмуляция отказала — гость уничтожен, tab_not_loaded, адрес не грузится; следующая попытка создаёт заново', async () => {
    const { pages, host, emulation } = prepared();
    emulation.set.mockRejectedValueOnce(new Error('CDP refused'));
    const record = recordOf(pages, sized());

    await expect(pages.ensureLive(record, signal())).rejects.toMatchObject({ code: 'tab_not_loaded', message: 'Page t1 could not be loaded (CDP refused): retry in a moment.' });
    expect(host.destroys[0]).toHaveBeenCalledTimes(1);
    expect(host.guests[0]!.loadURL).not.toHaveBeenCalled();
    expect(record.webContentsId).toBeNull();

    await pages.ensureLive(record, signal());
    expect(pages.live(record)).toBe(host.guests[1]);
  });

  it.each([
    ['страницу убрали', 'no_tab', (_pages: ServicePages, pageId: string) => void store.remove(WORK, pageId)],
    ['страницу выгрузили', 'tab_not_loaded', (pages: ServicePages, pageId: string) => pages.unload(WORK, pageId)],
  ])('%s, пока ставилась эмуляция, — %s, гость уничтожен, адрес не грузится', async (_name, code, act) => {
    const { pages, host, emulation } = prepared();
    const held = deferred();
    emulation.set.mockImplementationOnce(() => held.promise.then(() => ({ scale: 1 })));
    const page = sized();
    const pending = expect(pages.ensureLive(recordOf(pages, page), signal())).rejects.toMatchObject({ code });
    await vi.waitFor(() => expect(emulation.set).toHaveBeenCalled());

    act(pages, page.id);
    held.resolve();
    await pending;
    expect(host.destroys[0]).toHaveBeenCalledTimes(1);
    expect(host.guests[0]!.loadURL).not.toHaveBeenCalled();
  });

  it('record: тот же объект, что получает операция агента; гостя не создаёт; страницы нет — null', () => {
    const { pages, host } = setup();
    const page = added();

    // Первым спрашивает человек: операция агента получает уже заведённую им запись.
    const record = pages.record(WORK, page.id);
    expect(record).not.toBeNull();
    expect(recordOf(pages, page)).toBe(record);
    expect(pages.record(WORK, page.id)).toBe(record);
    expect(host.create).not.toHaveBeenCalled();

    expect(pages.record(WORK, 'bp-000000')).toBeNull();
    store.remove(WORK, page.id);
    expect(pages.record(WORK, page.id)).toBeNull();
  });

  it('recordOf: запись страницы с этим гостем; чужой id и выгруженный гость — null', async () => {
    const { pages } = setup();
    const { page, record } = await opened(pages);

    expect(pages.recordOf(100)).toBe(record);
    expect(pages.recordOf(999)).toBeNull();
    pages.unload(WORK, page.id);
    expect(pages.recordOf(100)).toBeNull();
  });

  it('resize ставит границы живого гостя; без гостя — false', async () => {
    const { pages, host } = setup();
    const { page, record } = await opened(pages);
    const guest = await (host.create.mock.results[0]!.value as ReturnType<PageHost['create']>);

    expect(pages.resize(record, { width: 500, height: 700 })).toBe(true);
    expect(vi.mocked(guest.resize).mock.calls).toEqual([[{ width: 500, height: 700 }]]);
    pages.unload(WORK, page.id);
    expect(pages.resize(record, { width: 640, height: 480 })).toBe(false);
    expect(guest.resize).toHaveBeenCalledTimes(1);
  });
});

describe('реестр сервиса: состояние страницы и переход (задача 1.6b)', () => {
  const URL_A = `${SITE}/a`;
  const START = { isMainFrame: true, isSameDocument: false };

  type State = 'гость жив, документ есть' | 'гость жив, документа нет' | 'гость упал' | 'гостя нет, адрес есть' | 'гостя нет, адреса нет';
  type Outcome = 'выход' | 'гость с адресом' | 'гость без адреса' | 'отказ: упала' | 'отказ: пустая';

  /** Страница `t1` в нужном состоянии; признак «загружена заново» уже забран. */
  async function inState(state: State) {
    const ctx = setup();
    const record = recordOf(ctx.pages, added(SESSION, state === 'гостя нет, адреса нет' ? '' : URL_A));
    if (state === 'гость жив, документ есть' || state === 'гость упал') await ctx.pages.ensureLive(record, signal());
    if (state === 'гость жив, документа нет') await ctx.pages.ensureLive(record, signal(), 'blank');
    if (state === 'гость упал') ctx.host.guests[0]!.crash();
    ctx.pages.takeReloaded(record);
    return { ...ctx, record };
  }

  it.each<[State, PageRestart | undefined, Outcome]>([
    ['гость жив, документ есть', undefined, 'выход'],
    ['гость жив, документ есть', 'address', 'выход'],
    ['гость жив, документ есть', 'blank', 'выход'],
    ['гость жив, документа нет', undefined, 'гость с адресом'],
    ['гость жив, документа нет', 'address', 'гость с адресом'],
    ['гость жив, документа нет', 'blank', 'выход'],
    ['гость упал', undefined, 'отказ: упала'],
    ['гость упал', 'address', 'гость с адресом'],
    ['гость упал', 'blank', 'гость без адреса'],
    ['гостя нет, адрес есть', undefined, 'гость с адресом'],
    ['гостя нет, адрес есть', 'address', 'гость с адресом'],
    ['гостя нет, адрес есть', 'blank', 'гость без адреса'],
    ['гостя нет, адреса нет', undefined, 'отказ: пустая'],
    ['гостя нет, адреса нет', 'address', 'отказ: пустая'],
    ['гостя нет, адреса нет', 'blank', 'гость без адреса'],
  ])('%s, restart %s — %s', async (state, restart, outcome) => {
    const { pages, host, record } = await inState(state);
    const before = host.guests.length;
    const previous = pages.live(record);
    const answer = pages.ensureLive(record, signal(), restart);

    if (outcome === 'отказ: упала' || outcome === 'отказ: пустая') {
      await expect(answer).rejects.toMatchObject({ code: 'tab_not_loaded', message: outcome === 'отказ: упала' ? pageCrashed('t1') : pageEmpty('t1') });
      expect(host.guests).toHaveLength(before);
      expect(pages.live(record)).toBe(previous);
      return;
    }
    await answer;
    if (outcome === 'выход') {
      expect(host.guests).toHaveLength(before);
      expect(pages.live(record)).toBe(previous);
      expect(pages.takeReloaded(record)).toBe(false);
      return;
    }
    expect(host.guests).toHaveLength(before + 1);
    const guest = host.guests[before]!;
    expect(pages.live(record)).toBe(guest);
    expect(record.webContentsId).toBe(guest.id);
    // Прежний гость, если был, уничтожен.
    if (before > 0) expect(host.destroys[before - 1]).toHaveBeenCalledTimes(1);
    expect(guest.loadURL.mock.calls).toEqual(outcome === 'гость с адресом' ? [[URL_A]] : []);
    expect(pages.takeReloaded(record)).toBe(outcome === 'гость с адресом');
  });

  it('тексты отказов', () => {
    expect(pageCrashed('t3')).toBe('Page t3 crashed: load it again with browser_navigate (reload: true, or a url), or close it with browser_close.');
    expect(pageEmpty('t3')).toBe('Page t3 has no address yet: give it one with browser_navigate (url).');
  });

  it('гость без адреса создаётся как обычный — пара и эмуляция viewport, — но адрес не грузится', async () => {
    const claimPage = vi.fn();
    const set = vi.fn(async () => ({ scale: 1 }));
    const { pages, host } = setup({ basicAuth: { claimPage }, emulation: { set } });
    const viewport = { width: 800, height: 600, mobile: false, dpr: 1 } as const;
    const result = store.add(WORK, SESSION, { url: URL_A, viewport });
    if (!result.ok) throw new Error(`страница не добавлена: ${result.reason}`);

    await pages.ensureLive(recordOf(pages, result.page), signal(), 'blank');
    expect(host.create.mock.calls[0]![0].size).toEqual({ width: 800, height: 600 });
    expect(claimPage.mock.calls).toEqual([[100, result.page.id]]);
    expect(set.mock.calls).toEqual([[100, viewport, { width: 800, height: 600 }]]);
    expect(host.guests[0]!.loadURL).not.toHaveBeenCalled();
  });

  it('гостю без адреса тоже нужно место: все в аренде — PAGES_BUSY', async () => {
    const { pages, host } = setup({ livePages: 1 });
    await opened(pages);
    const record = recordOf(pages, added());

    await expect(pages.ensureLive(record, signal(), 'blank')).rejects.toMatchObject({ code: 'tab_not_loaded', message: PAGES_BUSY });
    expect(host.create).toHaveBeenCalledTimes(1);
  });

  it('начало перехода главного кадра снимает «документа нет»: следующая операция гостя не трогает', async () => {
    const { pages, host, record } = await inState('гость жив, документа нет');

    host.guests[0]!.emit('did-start-navigation', START);
    await pages.ensureLive(record, signal());
    expect(host.create).toHaveBeenCalledTimes(1);
    expect(pages.live(record)).toBe(host.guests[0]);
  });

  it.each([
    ['дочернего кадра', { isMainFrame: false, isSameDocument: false }],
    ['внутри документа', { isMainFrame: true, isSameDocument: true }],
  ])('переход %s документа гостю не даёт: гостя заменяет гость с адресом и даёт «загружена заново»', async (_name, details) => {
    const { pages, host, record } = await inState('гость жив, документа нет');

    host.guests[0]!.emit('did-start-navigation', details);
    await pages.ensureLive(record, signal());
    expect(host.destroys[0]).toHaveBeenCalledTimes(1);
    expect(host.guests[1]!.loadURL.mock.calls).toEqual([[URL_A]]);
    expect(pages.takeReloaded(record)).toBe(true);
  });

  it('гость без адреса не оставляет прежнего, не забранного признака «загружена заново»', async () => {
    const { pages, host } = setup();
    const { record } = await opened(pages);
    host.guests[0]!.crash();

    await pages.ensureLive(record, signal(), 'blank');
    expect(pages.takeReloaded(record)).toBe(false);
  });

  it.each<[string, PageRestart | undefined, number]>([
    ['переход получает нового гостя', 'address', 2],
    ['прочая операция — отказ', undefined, 1],
  ])('идёт чужое оживление, и его гость упал: после него состояние смотрят заново — %s', async (_name, restart, creates) => {
    const { pages, host } = setup();
    const load = deferred();
    host.load = () => load.promise;
    const record = recordOf(pages, added());
    const first = pages.ensureLive(record, signal());
    await vi.waitFor(() => expect(pages.live(record)).not.toBeNull());
    const second = pages.ensureLive(record, signal(), restart);
    const answered = restart === undefined ? expect(second).rejects.toMatchObject({ message: pageCrashed('t1') }) : expect(second).resolves.toBeUndefined();

    host.guests[0]!.crash();
    host.load = () => Promise.resolve();
    load.resolve();
    await first;
    await answered;
    expect(host.create).toHaveBeenCalledTimes(creates);
  });
});

describe('реестр сервиса: гость без документа не переживает свою операцию (доработка 1.6b)', () => {
  it('finished убирает гостя без документа: страница снова без гостя, место свободно, время операции отмечено', async () => {
    const { pages, host, clock } = setup({ livePages: 1 });
    const page = added();
    const record = recordOf(pages, page);
    await pages.ensureLive(record, signal(), 'blank');

    pages.finished(record);
    expect(host.destroys[0]).toHaveBeenCalledTimes(1);
    expect(pages.live(record)).toBeNull();
    expect(record.webContentsId).toBeNull();
    expect(pages.agentAt(WORK, SESSION)).toBe(clock.now);
    // Аренды нет у того, чего нет: другой странице место находится сразу.
    await opened(pages);
    expect(host.create).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['с адресом', undefined],
    ['без адреса, переход которого начался', 'blank' as const],
  ])('finished не трогает гостя %s', async (_name, restart) => {
    const { pages, host } = setup();
    const record = recordOf(pages, added());
    await pages.ensureLive(record, signal(), restart);
    host.guests[0]!.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });

    pages.finished(record);
    expect(pages.live(record)).toBe(host.guests[0]);
    expect(host.destroys[0]).not.toHaveBeenCalled();
  });

  it('обрыв, пока фабрика создаёт гостя без адреса, — гостя нет и после её ответа; следующая операция работает', async () => {
    const { pages, host } = setup();
    const factory = deferred();
    const create = host.create.getMockImplementation()!;
    host.create.mockImplementationOnce(async (options) => {
      await factory.promise;
      return create(options);
    });
    const record = recordOf(pages, added());
    const control = new AbortController();
    const reason = new Error('stopped');
    const answer = expect(pages.ensureLive(record, control.signal, 'blank')).rejects.toBe(reason);

    control.abort(reason);
    await answer;
    factory.resolve();
    await vi.waitFor(() => expect(host.destroys[0]).toHaveBeenCalledTimes(1));
    expect(pages.live(record)).toBeNull();
    expect(record.webContentsId).toBeNull();

    await pages.ensureLive(record, signal());
    expect(pages.live(record)).toBe(host.guests[1]);
  });

  it('обрыв, пока гостю без адреса ставится эмуляция, — гость уничтожен сразу', async () => {
    const held = deferred();
    const set = vi.fn(() => held.promise.then(() => ({ scale: 1 })));
    const { pages, host } = setup({ emulation: { set } });
    const result = store.add(WORK, SESSION, { url: `${SITE}/a`, viewport: { width: 800, height: 600, mobile: false, dpr: 1 } });
    if (!result.ok) throw new Error(`страница не добавлена: ${result.reason}`);
    const record = recordOf(pages, result.page);
    const control = new AbortController();
    const reason = new Error('stopped');
    const answer = expect(pages.ensureLive(record, control.signal, 'blank')).rejects.toBe(reason);
    await vi.waitFor(() => expect(set).toHaveBeenCalled());

    control.abort(reason);
    expect(host.destroys[0]).toHaveBeenCalledTimes(1);
    expect(pages.live(record)).toBeNull();
    await answer;
    held.resolve();
  });

  it('обрыв после того, как гость без адреса создан, его не убирает: это дело finished', async () => {
    const { pages, host } = setup();
    const record = recordOf(pages, added());
    const control = new AbortController();
    await pages.ensureLive(record, control.signal, 'blank');

    control.abort(new Error('stopped'));
    expect(pages.live(record)).toBe(host.guests[0]);
  });
});

describe('реестр сервиса: страница ждёт человека (задача 1.7)', () => {
  /** Ожидание пароля или сертификата, как его отдаёт `humanWait`. */
  function fakeHuman() {
    const pending = new Set<number>();
    const listeners = new Map<number, () => void>();
    return {
      pending,
      listeners,
      isPending: (id: number) => pending.has(id),
      onPending: (id: number, listener: () => void) => {
        listeners.set(id, listener);
        return () => void listeners.delete(id);
      },
      start(id: number): void {
        pending.add(id);
        listeners.get(id)?.();
      },
    };
  }

  const never = (): Promise<void> => new Promise<void>(() => undefined);

  it.each<[string, (human: ReturnType<typeof fakeHuman>) => void]>([
    ['подписчик оповещён прямо из loadURL', (human) => human.start(100)],
    ['страница уже ждёт сразу после loadURL', (human) => void human.pending.add(100)],
  ])('оживление кончается сразу, а не по сроку loadMs: %s', async (_name, begin) => {
    const human = fakeHuman();
    const { pages, host } = setup({ humanWait: human, loadMs: 600_000 });
    host.loading = true;
    host.load = () => {
      begin(human);
      return never();
    };
    const record = recordOf(pages, added());

    await pages.ensureLive(record, signal());
    expect(pages.live(record)).toBe(host.guests[0]);
    expect(pages.takeReloaded(record)).toBe(true);
    expect(human.listeners.size).toBe(0);
  });

  it('пароль спросили во время загрузки — оживление кончается этим, подписка снята', async () => {
    const human = fakeHuman();
    const { pages, host } = setup({ humanWait: human, loadMs: 600_000 });
    host.loading = true;
    host.load = never;
    const record = recordOf(pages, added());
    let done = false;
    const answer = pages.ensureLive(record, signal()).then(() => {
      done = true;
    });
    await vi.waitFor(() => expect(host.guests[0]?.loadURL).toHaveBeenCalled());
    expect(done).toBe(false);

    human.start(100);
    await answer;
    expect(human.listeners.size).toBe(0);
    // Гость, ждущий человека, грузится: конец операции его не убирает.
    pages.finished(record);
    expect(pages.live(record)).toBe(host.guests[0]);
  });

  it.each(['about:blank', ''])('finished убирает гостя, чей переход не дал документа (адрес «%s», загрузки нет)', async (url) => {
    const { pages, host } = setup();
    const record = recordOf(pages, added());
    await pages.ensureLive(record, signal(), 'blank');
    host.guests[0]!.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
    host.guests[0]!.url = url;

    pages.finished(record);
    expect(host.destroys[0]).toHaveBeenCalledTimes(1);
    expect(pages.live(record)).toBeNull();
    expect(record.webContentsId).toBeNull();
  });

  it.each([
    ['ещё грузится на пустом адресе', true, 'about:blank'],
    ['ушёл на адрес', false, `${SITE}/b`],
  ])('finished не трогает гостя, который %s', async (_name, loading, url) => {
    const { pages, host } = setup();
    host.loading = loading;
    const record = recordOf(pages, added());
    await pages.ensureLive(record, signal(), 'blank');
    host.guests[0]!.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
    host.guests[0]!.url = url;

    pages.finished(record);
    expect(pages.live(record)).toBe(host.guests[0]);
    expect(host.destroys[0]).not.toHaveBeenCalled();
  });

  it('finished не обрывает идущее оживление, гость которого ещё не получил адрес', async () => {
    const held = deferred();
    const set = vi.fn(() => held.promise.then(() => ({ scale: 1 })));
    const { pages, host } = setup({ emulation: { set } });
    const result = store.add(WORK, SESSION, { url: `${SITE}/a`, viewport: { width: 800, height: 600, mobile: false, dpr: 1 } });
    if (!result.ok) throw new Error(`страница не добавлена: ${result.reason}`);
    const record = recordOf(pages, result.page);
    const answer = pages.ensureLive(record, signal());
    await vi.waitFor(() => expect(set).toHaveBeenCalled());
    host.guests[0]!.url = 'about:blank';

    // Операция, ждавшая это оживление, оборвалась и кончилась.
    pages.finished(record);
    expect(host.destroys[0]).not.toHaveBeenCalled();
    held.resolve();
    await answer;
    expect(host.guests[0]!.loadURL.mock.calls).toEqual([[`${SITE}/a`]]);
  });
});

describe('реестр сервиса: гость без документа (доработка 1.7)', () => {
  it('documentless: гость на пустом адресе — да; гость с адресом и страница без гостя — нет', async () => {
    const { pages, host } = setup();
    const page = added();
    const record = recordOf(pages, page);
    expect(pages.documentless?.(record)).toBe(false);

    await pages.ensureLive(record, signal());
    expect(pages.documentless?.(record)).toBe(false);
    for (const url of ['about:blank', '']) {
      host.guests[0]!.url = url;
      expect(pages.documentless?.(record)).toBe(true);
    }

    pages.unload(WORK, page.id);
    expect(pages.documentless?.(record)).toBe(false);
  });
});

describe('реестр сервиса: состояние страницы для ленты (задача 2.1a)', () => {
  const ICON = 'data:image/png;base64,AA==';
  const FAILURE = { code: -105, description: 'ERR_NAME_NOT_RESOLVED', url: 'http://nope.test/' };
  const EMPTY = { webContentsId: null, url: `${SITE}/a`, title: '', loading: false, canGoBack: false, canGoForward: false, crashed: false, loadError: null, favicon: null };
  const fail = (guest: EventEmitter, code = FAILURE.code, isMainFrame = true): boolean =>
    guest.emit('did-fail-load', {}, code, FAILURE.description, FAILURE.url, isMainFrame);

  it('stateOf: страницы нет в хранилище — null; без гостя — адрес из хранилища и пустое остальное, гость не создаётся', () => {
    const { pages, host } = setup();
    expect(pages.stateOf(WORK, 'bp-000000')).toBeNull();

    const page = added();
    expect(pages.stateOf(WORK, page.id)).toStrictEqual(EMPTY);
    expect(host.create).not.toHaveBeenCalled();
  });

  it('stateOf: с гостем — адрес и заголовок из записи, загрузка и история у гостя; после выгрузки остаётся только заголовок', async () => {
    const { pages, host } = setup();
    const { page } = await opened(pages);
    const guest = host.guests[0]!;
    guest.emit('page-title-updated', {}, 'Заголовок');
    guest.isLoading = () => true;
    guest.navigationHistory.canGoBack.mockReturnValue(true);

    expect(pages.stateOf(WORK, page.id)).toStrictEqual({ ...EMPTY, webContentsId: 100, title: 'Заголовок', loading: true, canGoBack: true });
    guest.navigationHistory.canGoBack.mockReturnValue(false);
    guest.navigationHistory.canGoForward.mockReturnValue(true);
    expect(pages.stateOf(WORK, page.id)).toMatchObject({ canGoBack: false, canGoForward: true });

    pages.unload(WORK, page.id);
    expect(pages.stateOf(WORK, page.id)).toStrictEqual({ ...EMPTY, title: 'Заголовок' });
  });

  it('stateOf: упавшая страница — crashed, гость остаётся её гостем', async () => {
    const { pages, host } = setup();
    const { page } = await opened(pages);

    host.guests[0]!.crash();
    expect(pages.stateOf(WORK, page.id)).toStrictEqual({ ...EMPTY, webContentsId: 100, crashed: true });
  });

  it('stateOf: ошибка загрузки главного кадра; подкадр и ERR_ABORTED (-3) её не ставят; did-navigate сбрасывает', async () => {
    const { pages, host } = setup();
    const { page } = await opened(pages);
    const guest = host.guests[0]!;

    fail(guest, -105, false);
    fail(guest, -3);
    expect(pages.stateOf(WORK, page.id)?.loadError).toBeNull();
    fail(guest);
    expect(pages.stateOf(WORK, page.id)?.loadError).toStrictEqual(FAILURE);
    fail(guest, -3);
    expect(pages.stateOf(WORK, page.id)?.loadError).toStrictEqual(FAILURE);

    guest.emit('did-navigate', {}, `${SITE}/b`);
    expect(pages.stateOf(WORK, page.id)).toMatchObject({ url: `${SITE}/b`, loadError: null });
  });

  it('stateOf: значок гостя; переход в том же документе его держит, выгрузка сбрасывает; значок прежнего гостя не берётся', async () => {
    const { pages, host } = setup();
    const { page, record } = await opened(pages);
    const first = host.create.mock.calls[0]![0];

    first.favicon(ICON);
    host.guests[0]!.emit('did-navigate-in-page', {}, `${SITE}/a#b`, true);
    expect(pages.stateOf(WORK, page.id)?.favicon).toBe(ICON);
    fail(host.guests[0]!);
    pages.unload(WORK, page.id);
    expect(pages.stateOf(WORK, page.id)).toMatchObject({ favicon: null, loadError: null });
    await pages.ensureLive(record, signal());
    first.favicon(ICON);
    expect(pages.stateOf(WORK, page.id)).toMatchObject({ webContentsId: 101, favicon: null, loadError: null });
  });

  it.each([
    ['другой адрес того же origin', `${SITE}/b?2`],
    ['тот же адрес ещё раз (перезагрузка)', `${SITE}/a`],
  ])('значок переживает переход внутри сайта: %s', async (_name, url) => {
    const { pages, host } = setup();
    const { page } = await opened(pages);
    host.create.mock.calls[0]![0].favicon(ICON);
    fail(host.guests[0]!);

    host.guests[0]!.emit('did-navigate', {}, url);
    // Ошибка загрузки уходит на любом переходе, значок — нет.
    expect(pages.stateOf(WORK, page.id)).toMatchObject({ url, favicon: ICON, loadError: null });
    host.guests[0]!.emit('did-navigate', {}, url);
    expect(pages.stateOf(WORK, page.id)?.favicon).toBe(ICON);
  });

  it.each([
    ['другой порт', 'http://127.0.0.1:9999/a'],
    ['другая схема', 'https://127.0.0.1:5173/a'],
    ['другой хост', 'http://localhost:5173/a'],
    ['about:blank', 'about:blank'],
    ['неразбираемый адрес', 'не адрес'],
  ])('значок сбрасывается, когда сайт сменился: %s', async (_name, url) => {
    const { pages, host } = setup();
    const { page } = await opened(pages);
    host.create.mock.calls[0]![0].favicon(ICON);

    host.guests[0]!.emit('did-navigate', {}, url);
    expect(pages.stateOf(WORK, page.id)?.favicon).toBeNull();
  });

  it.each([
    ['did-start-loading', (guest: EventEmitter) => guest.emit('did-start-loading')],
    ['did-stop-loading', (guest: EventEmitter) => guest.emit('did-stop-loading')],
    ['did-navigate', (guest: EventEmitter) => guest.emit('did-navigate', {}, `${SITE}/b`)],
    ['did-navigate-in-page главного кадра', (guest: EventEmitter) => guest.emit('did-navigate-in-page', {}, `${SITE}/a#b`, true)],
    ['page-title-updated', (guest: EventEmitter) => guest.emit('page-title-updated', {}, 'Новый')],
    ['did-fail-load главного кадра', (guest: EventEmitter) => fail(guest)],
    ['render-process-gone', (guest: EventEmitter) => guest.emit('render-process-gone', {}, { reason: 'crashed' })],
  ])('changed зовётся на %s', async (_name, emit) => {
    const changed = vi.fn();
    const { pages, host } = setup({ changed });
    const { record } = await opened(pages);
    changed.mockClear();

    emit(host.guests[0]!);
    expect(changed.mock.calls).toEqual([[record]]);
  });

  it('changed: появление гостя, значок, выгрузка (один раз) и смерть гостя', async () => {
    const changed = vi.fn();
    const { pages, host } = setup({ changed });
    const { page, record } = await opened(pages);
    expect(changed.mock.calls).toEqual([[record]]);

    changed.mockClear();
    host.create.mock.calls[0]![0].favicon(ICON);
    expect(changed.mock.calls).toEqual([[record]]);

    changed.mockClear();
    pages.unload(WORK, page.id);
    pages.unload(WORK, page.id);
    expect(changed.mock.calls).toEqual([[record]]);

    await pages.ensureLive(record, signal());
    changed.mockClear();
    host.guests[1]!.die();
    expect(changed.mock.calls).toEqual([[record]]);
    expect(pages.stateOf(WORK, page.id)?.webContentsId).toBeNull();
  });

  it('changed не зовётся на подкадр, touch, finished и на события прежнего гостя', async () => {
    const changed = vi.fn();
    const { pages, host } = setup({ changed });
    const { page, record } = await opened(pages);
    changed.mockClear();

    fail(host.guests[0]!, -105, false);
    host.guests[0]!.emit('did-navigate-in-page', {}, `${SITE}/frame`, false);
    pages.touch(record);
    pages.finished(record);
    expect(changed).not.toHaveBeenCalled();

    pages.unload(WORK, page.id);
    await pages.ensureLive(record, signal());
    changed.mockClear();
    const old = host.guests[0]!;
    old.emit('did-start-loading');
    old.emit('did-stop-loading');
    old.emit('did-navigate', {}, `${SITE}/old`);
    old.emit('did-navigate-in-page', {}, `${SITE}/old`, true);
    old.emit('page-title-updated', {}, 'Старый');
    old.emit('render-process-gone', {}, { reason: 'crashed' });
    old.emit('destroyed');
    fail(old);
    host.create.mock.calls[0]![0].favicon(ICON);
    expect(changed).not.toHaveBeenCalled();
    expect(pages.stateOf(WORK, page.id)).toStrictEqual({ ...EMPTY, webContentsId: 101 });
  });
});

describe('реестр сервиса: страницу смотрит приглашённый участник (G47b)', () => {
  it('удерживаемая страница не выгружается по сроку; после отпускания всех срок считается заново', async () => {
    const { pages, host, clock } = setup();
    const result = store.add(WORK, SESSION, { url: `${SITE}/a`, openedBy: 'agent' });
    if (!result.ok) throw new Error(result.reason);
    await pages.ensureLive(recordOf(pages, result.page), signal());
    const first = pages.hold(WORK, result.page.id);
    const second = pages.hold(WORK, result.page.id);
    clock.now += PAGE_LEASE_MS * 2;
    pages.sweep();
    first();
    first();
    clock.now += PAGE_LEASE_MS * 2;
    pages.sweep();
    expect(host.destroys[0]).not.toHaveBeenCalled();
    second();
    clock.now += PAGE_LEASE_MS - 1;
    pages.sweep();
    expect(host.destroys[0]).not.toHaveBeenCalled();
    clock.now += 1;
    pages.sweep();
    expect(host.destroys[0]).toHaveBeenCalledTimes(1);
  });

  it('нехватка места не выгружает удерживаемую страницу', async () => {
    const { pages, host, clock } = setup({ livePages: 1 });
    const { page } = await opened(pages);
    const release = pages.hold(WORK, page.id);
    clock.now += PAGE_LEASE_MS * 2;
    await expect(opened(pages, SESSION, `${SITE}/b`)).rejects.toThrow(PAGES_BUSY);
    release();
    clock.now += PAGE_LEASE_MS;
    await opened(pages, SESSION, `${SITE}/c`);
    expect(host.destroys[0]).toHaveBeenCalledTimes(1);
  });
});

describe('реестр сервиса: панель гостевой сессии (G46)', () => {
  const profile = {} as import('electron').Session;
  /** s-01 — гостевая сессия, остальные — обычные. */
  const profiles = (): NonNullable<ServicePagesDeps['profiles']> => {
    const asked = new Set<string>();
    return {
      session: vi.fn(async (_work: string, sessionId: string) => {
        asked.add(sessionId);
        return sessionId === 's-01' ? profile : null;
      }),
      known: (_work, sessionId) => (asked.has(sessionId) ? sessionId === 's-01' : undefined),
    };
  };
  const revive = async (pages: ServicePages, page: StoredPage): Promise<void> => pages.ensureLive(pages.record(WORK, page.id)!, signal());

  it('гость панели гостевой сессии создаётся в её профиле и без basic-auth; обычной сессии и комнаты — в обычном разделе', async () => {
    const claimPage = vi.fn<BasicAuth['claimPage']>();
    const source = profiles();
    const { pages, host } = setup({ profiles: source, basicAuth: { claimPage } });
    await revive(pages, added(SESSION));
    await revive(pages, added(OTHER));
    await revive(pages, added(ROOM));

    const [guestPage, ordinary, room] = host.create.mock.calls.map(([options]) => options.guest);
    expect(guestPage?.session).toBe(profile);
    expect(ordinary).toBeUndefined();
    expect(room).toBeUndefined();
    expect(source.session).toHaveBeenCalledTimes(2);
    expect(claimPage).toHaveBeenCalledTimes(2);
  });

  it('профиль не дался — гостя нет вовсе, а не гость в обычном разделе', async () => {
    const { pages, host } = setup({ profiles: { session: async () => { throw new Error('works sync not ready'); }, known: () => undefined } });
    await expect(revive(pages, added(SESSION))).rejects.toThrow('works sync not ready');
    expect(host.create).not.toHaveBeenCalled();
  });

  it('агенту панель закрыта с причиной: pageOf отказывает, listed не показывает и говорит почему; комната доступна', async () => {
    const { pages } = setup({ profiles: profiles() });
    const own = added(SESSION);
    const room = added(ROOM);
    await revive(pages, own);
    const both = request([SESSION, ROOM]);

    expect(() => pages.pageOf(both, own.agentId)).toThrow(expect.objectContaining({ code: 'access_denied', message: GUEST_PANEL }));
    expect(pages.listed(both)).toMatchObject({ records: [{ agentId: room.agentId }], note: GUEST_PANEL });
    expect(pages.isGuestPanel(WORK, ROOM)).toBe(false);
  });

  it('про сессию ещё не спрашивали — агенту её панель тоже закрыта', () => {
    const { pages } = setup({ profiles: profiles() });
    const own = added(SESSION);
    expect(() => pages.pageOf(request(), own.agentId)).toThrow(expect.objectContaining({ code: 'access_denied' }));
  });
});
