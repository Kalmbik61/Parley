/**
 * Общий браузер по ссылке (план 2026-12-22, Б2): настоящие хранилище, профили, реестр страниц и панель участника.
 * Два свойства при любом порядке шагов: участник не видит и не ведёт страницы владельца; адрес, оставленный за время
 * ссылки, в основном профиле не загружается.
 */
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { session, type Session, type WebContents } from 'electron';
import type { WorksSnapshot } from '@parley/protocol';
import { ownerKey } from '../../shared/browser-panels.js';
import type { BrowserOwner } from '../../shared/layout-types.js';
import { workKey as workKeyOf } from '../../shared/work-keys.js';
import { createGuestPanelProfiles } from './guest-panel-profiles.js';
import { createGuestPanels, type GuestPanel } from './guest-panel.js';
import type { GuestCage } from './guest-network.js';
import { createHumanPages } from './human-pages.js';
import type { PageHost } from './page-host.js';
import { createPageFeed, type PageFeed } from './page-feed.js';
import { openPageStore, type PageStore } from './page-store.js';
import { createServicePages } from './service-pages.js';

vi.mock('electron', () => ({ session: { fromPartition: vi.fn() }, webContents: { getAllWebContents: () => [] } }));

const ref = { projectPath: '/synthetic/project', workId: 'work', sessionId: 's-01' };
const WORK = workKeyOf(ref.projectPath, ref.workId);
const OWNER: BrowserOwner = { kind: 'session', sessionId: 's-01' };
const MINE = 'http://127.0.0.1:4000/mine';
const THEIRS = 'http://127.0.0.1:5000/theirs';
const LINK_RULES = { allowedOrigins: [] as string[], allowPublicSites: true };

let home: string;
/** Хранилища этого теста: их записи надо дождаться до уборки каталога. */
let stores: PageStore[];
const files = () => ({ file: path.join(home, 'pages.json'), layoutsFile: path.join(home, 'layouts.json') });

/** Что грузилось и в каком профиле: `main` — основной профиль владельца. */
let loads: Array<{ url: string; profile: 'main' | 'separate' }>;
/** Адреса, загруженные в основной профиль с начала отметки. */
const inMain = (from = 0): string[] => loads.slice(from).filter((load) => load.profile === 'main').map((load) => load.url);

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), 'hh-shared-'));
  loads = [];
  stores = [];
  vi.mocked(session.fromPartition).mockReset().mockImplementation(
    () =>
      Object.assign(new EventEmitter(), {
        setPermissionRequestHandler: vi.fn(),
        setPermissionCheckHandler: vi.fn(),
        setDevicePermissionHandler: vi.fn(),
        setDisplayMediaRequestHandler: vi.fn(),
        clearStorageData: vi.fn(async () => {}),
        clearAuthCache: vi.fn(async () => {}),
        closeAllConnections: vi.fn(async () => {}),
        clearCache: vi.fn(async () => {}),
      }) as unknown as Session,
  );
});

afterEach(async () => {
  await Promise.all(stores.map((store) => store.flushed()));
  await rm(home, { recursive: true, force: true });
});

const deferred = (): { promise: Promise<void>; resolve(): void } => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
};

/** Один запуск Desktop поверх файла панелей: всё, что в main стоит вокруг панели. */
async function desktop(world: { mark: string | null; host: string | null; guest?: boolean; former?: boolean }) {
  const store: PageStore = await openPageStore(files());
  stores.push(store);
  const state = { down: false, hostDown: false, createGate: null as Promise<void> | null, snapshotGate: null as Promise<void> | null };
  const snapshot = vi.fn(async () => {
    // Снимок берётся в миг вопроса: задержанный ответ остаётся прежним.
    const mark = world.mark;
    if (state.snapshotGate !== null) await state.snapshotGate;
    if (state.down) throw new Error('works sync not ready');
    const row = { id: ref.sessionId, lifecycle: 'active', ...(mark === null ? {} : { sharedBrowser: mark }), ...(world.guest === true ? { guest: { state: 'shared' } } : {}), ...(world.former === true ? { formerGuest: true } : {}) };
    return { entries: [{ projectPath: ref.projectPath, map: { work: { id: ref.workId }, sessions: [row] } }], branches: {} } as unknown as WorksSnapshot;
  });
  const askHost = vi.fn(async () => {
    if (state.hostDown) throw new Error('host is gone');
    return world.host;
  });
  const cages: Array<{ apply: ReturnType<typeof vi.fn<GuestCage['apply']>>; seal: ReturnType<typeof vi.fn<GuestCage['seal']>> }> = [];
  const cage = (): GuestCage => {
    const made = { apply: vi.fn<GuestCage['apply']>(async () => {}), seal: vi.fn<GuestCage['seal']>(async () => {}) };
    cages.push(made);
    return made;
  };
  let feed: PageFeed | null = null;
  const profiles = createGuestPanelProfiles({
    store,
    snapshot,
    cage,
    // Та же обвязка, что в `main/index.ts`.
    closing: (workKey, sessionId) => {
      for (const page of store.panels(workKey)[ownerKey({ kind: 'session', sessionId })]?.pages ?? []) pages.unload(workKey, page.id);
      pages.prune();
    },
  });
  let ids = 0;
  const host: Pick<PageHost, 'create'> = {
    create: async (options) => {
      if (state.createGate !== null) await state.createGate;
      const profile = options.guest === undefined ? 'main' : 'separate';
      let url = 'about:blank';
      let destroyed = false;
      const contents = Object.assign(new EventEmitter(), {
        id: ++ids,
        session: options.guest?.session ?? ({} as Session),
        getURL: () => url,
        getTitle: () => '',
        isDestroyed: () => destroyed,
        isCrashed: () => false,
        isLoading: () => false,
        navigationHistory: { canGoBack: () => false, canGoForward: () => false },
        loadURL: async (next: string) => {
          if (destroyed) throw new Error('destroyed');
          url = next;
          loads.push({ url: next, profile });
        },
      });
      return { contents: contents as unknown as WebContents, resize: () => {}, destroy: () => void (destroyed = true) };
    },
  };
  const pages = createServicePages({ store, host, profiles, changed: (record) => feed?.changed(record) });
  const quiet = { requestOf: () => null, watch: () => () => {} };
  feed = createPageFeed({ store, pages, basicAuth: quiet, clientCert: quiet });
  const human = createHumanPages({
    store,
    pages,
    basicAuth: { remember: () => {}, holdForPage: () => {}, dropPage: () => {} },
    emulation: { set: async () => {} },
  });
  const panels = createGuestPanels({ store, pages, human, feed, profiles, screenDpr: () => 1 });

  const list = (): string[] => (store.panels(WORK)[ownerKey(OWNER)]?.pages ?? []).map((page) => page.url);
  /** Владелец открывает адрес в новой вкладке, как канал `browser:page-open`, и смотрит на неё. */
  const ownerOpens = async (url: string): Promise<string> => {
    await profiles.opened(WORK, ref.sessionId, url);
    const id = `bp-${(Math.random() * 0xffffff | 0).toString(16).padStart(6, '0')}`;
    expect(human.open(WORK, OWNER, { id, url })).toEqual({ ok: true });
    await human.present(WORK, id, { width: 400, height: 400 });
    return id;
  };
  const load = (pageId: string): Promise<void> => {
    const record = pages.record(WORK, pageId);
    if (record === null) return Promise.reject(new Error('no page'));
    return pages.ensureLive(record, new AbortController().signal);
  };
  /** Допуск участника, как его делает `createPresenter` в `main/index.ts`. */
  const join = async (): Promise<{ panel: GuestPanel; release: () => Promise<void> }> => {
    const release = await profiles.grant(WORK, ref.sessionId, LINK_RULES, askHost);
    return { panel: await panels.open(ref), release };
  };
  return { store, profiles, pages, human, panels, cages, state, snapshot, askHost, list, ownerOpens, load, join };
}

type Desktop = Awaited<ReturnType<typeof desktop>>;

/** Панель участника, переставшая быть нынешней: ничего не отдаёт и ничего не делает. */
async function expectDead(t: Desktop, panel: GuestPanel, pageId: string): Promise<void> {
  const before = t.list();
  const loaded = loads.length;
  expect(panel.current()).toBe(false);
  expect(panel.pages()).toEqual([]);
  expect(panel.contents(pageId)).toBeNull();
  expect(panel.allows(MINE)).toBe(false);
  expect(panel.open('https://site.example/')).toEqual({ ok: false, limit: false });
  panel.close(pageId);
  panel.hold(pageId)();
  await panel.revive(pageId);
  for (const answer of [await panel.command(pageId, { kind: 'navigate', url: MINE }), await panel.command(pageId, { kind: 'reload' }), await panel.resize(pageId, { width: 10, height: 10, mobile: false })]) {
    expect(answer).toEqual({ ok: false, reason: 'unknown' });
  }
  expect(t.list()).toEqual(before);
  expect(loads.length).toBe(loaded);
}

const on = async (t: Desktop, world: { mark: string | null; host: string | null }, link: string): Promise<void> => {
  world.mark = world.host = link;
  await t.profiles.reconcile();
};
const off = async (t: Desktop, world: { mark: string | null; host: string | null }): Promise<void> => {
  world.mark = world.host = null;
  await t.profiles.reconcile();
};

describe('общий браузер по ссылке', () => {
  it('вкладки владельца участнику не видны и возвращаются; оставленное участником в основном профиле не открывается', async () => {
    const world = { mark: null as string | null, host: null as string | null };
    const t = await desktop(world);
    const mine = await t.ownerOpens(MINE);
    expect(inMain()).toEqual([MINE]);
    const ownerContents = t.pages.live(t.pages.record(WORK, mine)!)!;

    await on(t, world, 'link-1');
    expect(t.list()).toEqual([]);
    expect(ownerContents.isDestroyed()).toBe(true);
    const { panel } = await t.join();
    expect(panel.pages()).toEqual([]);
    expect(panel.contents(mine)).toBeNull();
    await panel.revive(mine);
    const opened = panel.open(THEIRS);
    const theirs = (opened as { pageId: string }).pageId;
    await panel.revive(theirs);
    expect(panel.pages().map((page) => page.url)).toEqual([THEIRS]);
    expect(panel.contents(theirs)).not.toBeNull();
    const mark = loads.length;
    expect(loads.at(-1)).toEqual({ url: THEIRS, profile: 'separate' });

    await off(t, world);
    expect(t.list()).toEqual([MINE]);
    expect(t.profiles.current(WORK, ref.sessionId)).toBeNull();
    await expectDead(t, panel, theirs);
    await expectDead(t, panel, mine);
    await expect(t.load(theirs)).rejects.toThrow();
    await t.load(mine);
    expect(inMain(mark)).toEqual([MINE]);
    // Сетевая клетка закрыта до очистки профиля.
    expect(t.cages[0]!.seal).toHaveBeenCalledOnce();
  });

  it.each(['сверка карт', 'новая страница'])('прежняя гостевая сессия стала обычной при работающем Desktop (%s): дальше — как любая обычная', async (by) => {
    const world = { mark: null as string | null, host: null as string | null, guest: true, former: false };
    const t = await desktop(world);
    const mine = await t.ownerOpens(MINE);
    const legacy = t.profiles.current(WORK, ref.sessionId);
    const contents = t.pages.live(t.pages.record(WORK, mine)!)!;
    const { panel: old, release } = await t.join();
    await release();
    expect(t.pages.guestDenial(WORK, OWNER)).not.toBeNull();

    // Перезапуск Host снял гостевую метку и пометил сессию бывшей гостевой.
    world.guest = false;
    world.former = true;
    if (by === 'сверка карт') await t.profiles.reconcile();
    else await expect(t.profiles.session(WORK, ref.sessionId)).resolves.toBeNull();
    expect(t.profiles.current(WORK, ref.sessionId)).toBeNull();
    expect(contents.isDestroyed()).toBe(true);
    expect(t.cages[0]!.seal).toHaveBeenCalledOnce();
    // Клетка не снималась раньше, чем ушли страницы.
    expect(t.cages[0]!.apply).toHaveBeenCalledOnce();
    expect(t.pages.guestDenial(WORK, OWNER)).toBeNull();
    await expectDead(t, old, mine);
    // Вкладки, оставленные гостем, ушли вместе с меткой: в основном профиле их не открыть.
    expect(t.list()).toEqual([]);
    await expect(t.load(mine)).rejects.toThrow();
    expect(inMain()).toEqual([]);
    // Открытое владельцем после этого остаётся: следующая сверка его не трогает.
    const kept = await t.ownerOpens(MINE);
    const keptContents = t.pages.live(t.pages.record(WORK, kept)!)!;
    await t.profiles.reconcile();
    expect(t.list()).toEqual([MINE]);
    expect(keptContents.isDestroyed()).toBe(false);

    await on(t, world, 'link-1');
    const { panel } = await t.join();
    expect(panel.pages()).toEqual([]);
    const first = t.profiles.current(WORK, ref.sessionId);
    expect(first).not.toBeNull();
    expect(first).not.toBe(legacy);
    const theirs = await t.ownerOpens(THEIRS);
    expect(panel.pages().map((page) => page.url)).toEqual([THEIRS]);

    await on(t, world, 'link-2');
    expect(t.profiles.current(WORK, ref.sessionId)).not.toBe(first);
    expect(t.list()).toEqual([]);
    await expectDead(t, panel, theirs);
    await off(t, world);
    expect(t.list()).toEqual([MINE]);
  });

  it.each(['сверка карт', 'новая страница'])('бывшая гостевая после перезапуска со старым файлом (%s): вкладки гостя уходят один раз', async (by) => {
    const world = { mark: null as string | null, host: null as string | null, guest: true, former: false };
    const first = await desktop(world);
    const theirs = await first.ownerOpens(THEIRS);
    await first.store.flushed();
    world.guest = false;
    world.former = true;
    const mark = loads.length;

    const second = await desktop(world);
    expect(second.list()).toEqual([THEIRS]);
    if (by === 'сверка карт') await second.profiles.reconcile();
    else {
      await second.human.present(WORK, theirs, { width: 400, height: 400 });
      await second.human.command(WORK, theirs, { kind: 'navigate', url: THEIRS });
    }
    expect(second.list()).toEqual([]);
    expect(inMain(mark)).toEqual([]);

    await second.ownerOpens(MINE);
    await second.store.flushed();
    const third = await desktop(world);
    await third.profiles.reconcile();
    expect(third.list()).toEqual([MINE]);
  });

  it('ссылка на только что ставшую обычной сессию: оставленное гостем не откладывается и не возвращается', async () => {
    const world = { mark: null as string | null, host: null as string | null, guest: true, former: false };
    const t = await desktop(world);
    await t.ownerOpens(THEIRS);
    world.guest = false;
    world.former = true;
    await on(t, world, 'link-1');
    expect(t.list()).toEqual([]);
    await off(t, world);
    expect(t.list()).toEqual([]);
  });

  it('после перезапуска при закончившейся ссылке вкладка участника в основном профиле не открывается — и до первой сверки', async () => {
    const world = { mark: null as string | null, host: null as string | null };
    const first = await desktop(world);
    await first.ownerOpens(MINE);
    await on(first, world, 'link-1');
    const theirs = await first.ownerOpens(THEIRS);
    await first.store.flushed();
    world.mark = world.host = null;
    const mark = loads.length;

    // Окно показывает прежнюю вкладку и грузит в ней адрес раньше, чем пришла хоть одна сверка.
    const second = await desktop(world);
    expect(second.list()).toEqual([THEIRS]);
    await second.human.present(WORK, theirs, { width: 400, height: 400 });
    await second.human.command(WORK, theirs, { kind: 'navigate', url: THEIRS });
    expect(inMain(mark)).toEqual([]);
    expect(second.list()).toEqual([MINE]);
  });

  it('после перезапуска при живой ссылке её вкладки грузятся в новый отдельный профиль, запас не трогается', async () => {
    const world = { mark: null as string | null, host: null as string | null };
    const first = await desktop(world);
    await first.ownerOpens(MINE);
    await on(first, world, 'link-1');
    const theirs = await first.ownerOpens(THEIRS);
    await first.store.flushed();

    const second = await desktop(world);
    const mark = loads.length;
    await second.load(theirs);
    expect(loads.slice(mark)).toEqual([{ url: THEIRS, profile: 'separate' }]);
    await off(second, world);
    expect(second.list()).toEqual([MINE]);
  });

  it('замена ссылки даёт новый профиль; вкладки прежней ссылки закрываются, прежняя панель мертва', async () => {
    const world = { mark: null as string | null, host: null as string | null };
    const t = await desktop(world);
    await t.ownerOpens(MINE);
    await on(t, world, 'link-1');
    const theirs = await t.ownerOpens(THEIRS);
    const { panel } = await t.join();
    const previous = t.profiles.current(WORK, ref.sessionId);

    await on(t, world, 'link-2');
    expect(t.list()).toEqual([]);
    expect(t.profiles.current(WORK, ref.sessionId)).not.toBe(previous);
    expect(t.cages[0]!.seal).toHaveBeenCalledOnce();
    await t.ownerOpens('http://127.0.0.1:6000/new');
    await expectDead(t, panel, theirs);
    await off(t, world);
    expect(t.list()).toEqual([MINE]);
  });

  it('ту же ссылку выключили и включили снова: прежняя панель уже не нынешняя, новая — нынешняя', async () => {
    const world = { mark: null as string | null, host: null as string | null };
    const t = await desktop(world);
    await on(t, world, 'link-1');
    const { panel } = await t.join();
    expect(panel.current()).toBe(true);
    await off(t, world);
    await on(t, world, 'link-1');
    expect(panel.current()).toBe(false);
    expect((await t.join()).panel.current()).toBe(true);
  });

  it('правила клетки — константа и адреса, открытые после включения; прежние участнику закрыты', async () => {
    const world = { mark: null as string | null, host: null as string | null };
    const t = await desktop(world);
    await t.ownerOpens(MINE);
    // Адрес обычной панели участнику ничего не открывает и не копится.
    expect(t.store.origins(WORK, OWNER)).toEqual([]);
    await on(t, world, 'link-1');
    const apply = t.cages[0]!.apply;
    expect(apply.mock.calls[0]![0]).toEqual({ allowedOrigins: [], allowPublicSites: true });
    const { panel } = await t.join();
    expect(panel.allows(MINE)).toBe(false);
    expect(t.profiles.allows(WORK, ref.sessionId, MINE)).toBe(false);
    await t.profiles.opened(WORK, ref.sessionId, 'http://localhost:5173/dev');
    expect(apply).toHaveBeenLastCalledWith({ allowedOrigins: ['http://localhost:5173'], allowPublicSites: true });
    expect(panel.allows('http://localhost:5173/next')).toBe(true);
    expect(t.profiles.allows(WORK, ref.sessionId, 'http://localhost:5173/next')).toBe(true);
  });

  it('допуск впереди снимка: профиль держится словом Host, пока снимок не догнал; потом слушает снимок', async () => {
    const world = { mark: null as string | null, host: null as string | null };
    const t = await desktop(world);
    await t.ownerOpens(MINE);
    world.host = 'link-1';
    const { panel, release } = await t.join();
    expect(t.list()).toEqual([]);
    const own = t.profiles.current(WORK, ref.sessionId);
    expect(own).not.toBeNull();

    await t.profiles.reconcile();
    await release();
    const theirs = (panel.open(THEIRS) as { pageId: string }).pageId;
    await t.load(theirs);
    expect(loads.at(-1)).toEqual({ url: THEIRS, profile: 'separate' });
    expect(t.profiles.current(WORK, ref.sessionId)).toBe(own);

    world.mark = 'link-1';
    await t.profiles.reconcile();
    t.askHost.mockClear();
    world.mark = world.host = null;
    await t.profiles.reconcile();
    expect(t.askHost).not.toHaveBeenCalled();
    expect(t.list()).toEqual([MINE]);
    await expectDead(t, panel, theirs);
  });

  it.each(['сверка карт', 'конец показа'])('ссылка кончилась раньше, чем снимок её увидел (%s): отказ Host возвращает вкладки', async (by) => {
    const world = { mark: null as string | null, host: null as string | null };
    const t = await desktop(world);
    await t.ownerOpens(MINE);
    world.host = 'link-1';
    const { panel, release } = await t.join();
    const theirs = (panel.open(THEIRS) as { pageId: string }).pageId;
    world.host = null;
    const mark = loads.length;
    if (by === 'конец показа') await release();
    else await t.profiles.reconcile();
    expect(t.list()).toEqual([MINE]);
    await expectDead(t, panel, theirs);
    expect(inMain(mark)).toEqual([]);
  });

  it('снимок, застрявший на прежней ссылке, нынешнюю не отменяет; без признака у Host допуска нет', async () => {
    const world = { mark: null as string | null, host: null as string | null };
    const t = await desktop(world);
    await on(t, world, 'link-1');
    world.host = 'link-2';
    const { panel } = await t.join();
    const own = t.profiles.current(WORK, ref.sessionId);
    await t.profiles.reconcile();
    expect(t.profiles.current(WORK, ref.sessionId)).toBe(own);
    expect(t.store.sharedLink(WORK, OWNER)).toBe('link-2');
    world.host = null;
    await expect(t.profiles.grant(WORK, ref.sessionId, LINK_RULES, t.askHost)).rejects.toThrow('no guest browser');
    await t.profiles.reconcile();
    expect(panel.pages()).toEqual([]);
  });

  it('Host не отвечает — страница не создаётся ни в каком профиле, панель остаётся как была', async () => {
    const world = { mark: null as string | null, host: null as string | null };
    const t = await desktop(world);
    const mine = await t.ownerOpens(MINE);
    t.pages.unload(WORK, mine);
    t.state.down = true;
    const mark = loads.length;
    await expect(t.load(mine)).rejects.toThrow('could not be loaded');
    expect(loads.length).toBe(mark);
    t.state.down = false;
    world.host = 'link-1';
    await t.join();
    t.state.hostDown = true;
    await t.profiles.reconcile();
    expect(t.store.sharedLink(WORK, OWNER)).toBe('link-1');
    // Host молчит, а снимок не догнал: панель остаётся отданной ссылке, новая страница не грузится нигде.
    await t.ownerOpens(THEIRS);
    expect(loads.length).toBe(mark);
    expect(t.list()).toEqual([THEIRS]);
  });

  it('клетка не встала — страница не создаётся, следующая сверка ставит её заново', async () => {
    const world = { mark: null as string | null, host: null as string | null };
    const t = await desktop(world);
    await on(t, world, 'link-1');
    const theirs = await t.ownerOpens(THEIRS);
    t.pages.unload(WORK, theirs);
    const apply = t.cages[0]!.apply;
    apply.mockRejectedValueOnce(new Error('synthetic proxy failure'));
    const mark = loads.length;
    await expect(t.load(theirs)).rejects.toThrow('synthetic proxy failure');
    expect(loads.length).toBe(mark);
    await t.load(theirs);
    expect(loads.slice(mark)).toEqual([{ url: THEIRS, profile: 'separate' }]);
    expect(t.cages).toHaveLength(1);
  });

  it.each(['включилась', 'выключилась'])('ссылка %s, пока страница создавалась: созданное уничтожается без загрузки', async (change) => {
    const world = { mark: null as string | null, host: null as string | null };
    const t = await desktop(world);
    if (change === 'выключилась') await on(t, world, 'link-1');
    const page = await t.ownerOpens(change === 'выключилась' ? THEIRS : MINE);
    t.pages.unload(WORK, page);
    const gate = deferred();
    t.state.createGate = gate.promise;
    const mark = loads.length;
    const loading = t.load(page);
    const refused = expect(loading).rejects.toThrow();
    await new Promise((resolve) => setImmediate(resolve));
    if (change === 'выключилась') await off(t, world);
    else await on(t, world, 'link-1');
    gate.resolve();
    await refused;
    expect(loads.length).toBe(mark);
  });

  it('сверки одной сессии идут по очереди: задержанный прежний ответ снимка не отменяет более новый', async () => {
    const world = { mark: null as string | null, host: null as string | null };
    const t = await desktop(world);
    await t.ownerOpens(MINE);
    await on(t, world, 'link-1');
    const theirs = await t.ownerOpens(THEIRS);
    const gate = deferred();
    t.state.snapshotGate = gate.promise;
    const mark = loads.length;
    const stale = t.profiles.session(WORK, ref.sessionId);
    await new Promise((resolve) => setImmediate(resolve));
    world.mark = world.host = null;
    t.state.snapshotGate = null;
    const fresh = t.profiles.reconcile();
    await new Promise((resolve) => setImmediate(resolve));
    gate.resolve();
    await Promise.all([stale, fresh]);
    expect(t.list()).toEqual([MINE]);
    await expect(t.load(theirs)).rejects.toThrow();
    expect(inMain(mark)).toEqual([]);
  });
});
