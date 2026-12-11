/**
 * Действия человека на страницах сервиса (план 2026-12-11-browser-service-pages, задача 2.1c): на подставных реестре,
 * хранилище, пароле и эмуляции.
 */
import type { WebContents } from 'electron';
import { describe, expect, it, vi } from 'vitest';
import type { PageCommand } from '../../shared/browser-types.js';
import type { BrowserOwner } from '../../shared/layout-types.js';
import { workKey } from '../../shared/work-keys.js';
import { AgentOpError } from './agent-errors.js';
import type { PageRecord } from './agent-pages.js';
import type { BasicAuth } from './basic-auth.js';
import type { Emulation } from './emulation.js';
import { createHumanPages } from './human-pages.js';
import type { PageStore, StoredPage } from './page-store.js';
import type { ServicePages } from './service-pages.js';

const SESSION: BrowserOwner = { kind: 'session', sessionId: 's-01' };
const WORK = workKey('/p', 'w-01');
const ID = 'bp-0000a1';
const SITE = 'http://127.0.0.1:5173';
const WITH_PAIR = 'http://user:p%40ss@127.0.0.1:5173/b';
const PAIR = { username: 'user', password: 'p@ss' };
const MOBILE = { preset: 'mobile-m', rotated: false, dpr: 2 } as const;
const SIZE = { width: 640, height: 480 };

function fakeGuest() {
  return {
    id: 100,
    loadURL: vi.fn<(url: string) => Promise<void>>(() => Promise.resolve()),
    reload: vi.fn(),
    stop: vi.fn(),
    isCrashed: vi.fn(() => false),
    navigationHistory: { canGoBack: vi.fn(() => false), canGoForward: vi.fn(() => false), goBack: vi.fn(), goForward: vi.fn() },
  };
}

/** Одна страница в «хранилище»; `guest` — её гость, пока его нет, `ensureLive` создаёт. */
function setup(page: Partial<StoredPage> = {}) {
  const state = {
    stored: { id: ID, agentId: 't1', url: `${SITE}/a`, ...page } as StoredPage | null,
    guest: null as ReturnType<typeof fakeGuest> | null,
  };
  const record: PageRecord = {
    agentId: 't1',
    webContentsId: null,
    workKey: WORK,
    owner: SESSION,
    pageId: ID,
    visible: false,
    lastUrl: `${SITE}/a`,
    lastTitle: '',
    humanBusy: false,
    seen: true,
  };
  const store = {
    panels: vi.fn<PageStore['panels']>(() => (state.stored === null ? {} : { 'session:s-01': { paused: false, pages: [{ ...state.stored }] } })),
    page: vi.fn<PageStore['page']>(() => (state.stored === null ? null : { owner: SESSION, page: { ...state.stored } })),
    add: vi.fn<PageStore['add']>((_work, _owner, input) => ({ ok: true, page: { id: input.id ?? ID, agentId: 't2', url: input.url } })),
    remove: vi.fn<PageStore['remove']>(() => state.stored !== null),
    patch: vi.fn<PageStore['patch']>((_work, _pageId, patch) => {
      if (state.stored === null) return false;
      if (patch.size !== undefined) state.stored.size = patch.size;
      if (patch.viewport === null) delete state.stored.viewport;
      else if (patch.viewport !== undefined) state.stored.viewport = patch.viewport;
      return true;
    }),
    setPaused: vi.fn<PageStore['setPaused']>(),
    dropPanel: vi.fn<PageStore['dropPanel']>(),
  };
  const pages = {
    record: vi.fn<ServicePages['record']>(() => (state.stored === null ? null : record)),
    ensureLive: vi.fn<ServicePages['ensureLive']>(async () => {
      state.guest ??= fakeGuest();
    }),
    live: vi.fn<ServicePages['live']>(() => state.guest as unknown as WebContents | null),
    documentless: vi.fn<NonNullable<ServicePages['documentless']>>(() => false),
    setShown: vi.fn<ServicePages['setShown']>(),
    setHumanBusy: vi.fn<ServicePages['setHumanBusy']>(),
    resize: vi.fn<ServicePages['resize']>(() => true),
    prune: vi.fn<ServicePages['prune']>(),
  };
  const basicAuth = {
    remember: vi.fn<BasicAuth['remember']>(),
    holdForPage: vi.fn<BasicAuth['holdForPage']>(),
    dropPage: vi.fn<BasicAuth['dropPage']>(),
  };
  const emulation = { set: vi.fn<Emulation['set']>(async () => ({ scale: 1 })) };
  const human = createHumanPages({ store, pages, basicAuth, emulation });
  /** Гость уже есть — как у загруженной страницы. */
  const loaded = (): ReturnType<typeof fakeGuest> => (state.guest = fakeGuest());
  return { state, record, store, pages, basicAuth, emulation, human, loaded };
}

const crashed = (): AgentOpError => new AgentOpError('tab_not_loaded', 'Page t1 crashed');
const NOT_LOADED = { ok: false, reason: 'not-loaded', message: 'Page t1 crashed' };

describe('действия человека: открытие', () => {
  it('open: запись без openedBy, гость не создаётся', () => {
    const { human, store, pages, basicAuth } = setup();

    expect(human.open(WORK, SESSION, { id: ID, url: `${SITE}/a` })).toStrictEqual({ ok: true });
    expect(store.add.mock.calls).toStrictEqual([[WORK, SESSION, { id: ID, url: `${SITE}/a` }]]);
    expect(basicAuth.holdForPage).not.toHaveBeenCalled();
    expect(pages.ensureLive).not.toHaveBeenCalled();
  });

  it('open: viewport доходит до хранилища', () => {
    const { human, store } = setup();

    human.open(WORK, SESSION, { id: ID, url: `${SITE}/a`, viewport: MOBILE });
    expect(store.add.mock.calls[0]![2]).toStrictEqual({ id: ID, url: `${SITE}/a`, viewport: MOBILE });
  });

  it('open: пара из адреса — в holdForPage, в хранилище адрес без неё', () => {
    const { human, store, basicAuth } = setup();

    expect(human.open(WORK, SESSION, { id: ID, url: WITH_PAIR })).toStrictEqual({ ok: true });
    expect(store.add.mock.calls[0]![2]).toStrictEqual({ id: ID, url: `${SITE}/b` });
    expect(basicAuth.holdForPage.mock.calls).toEqual([[ID, SITE, PAIR]]);
  });

  it('open: пустой адрес принят', () => {
    const { human, store, basicAuth } = setup();

    expect(human.open(WORK, SESSION, { id: ID, url: '' })).toStrictEqual({ ok: true });
    expect(store.add.mock.calls[0]![2]).toStrictEqual({ id: ID, url: '' });
    expect(basicAuth.holdForPage).not.toHaveBeenCalled();
  });

  it.each(['ftp://user:pass@127.0.0.1/a', 'file:///etc/hosts', 'javascript:alert(1)', 'about:blank', 'не адрес'])('open: %s — bad-url, в хранилище ничего', (url) => {
    const { human, store, basicAuth } = setup();

    expect(human.open(WORK, SESSION, { id: ID, url })).toStrictEqual({ ok: false, reason: 'bad-url' });
    expect(store.add).not.toHaveBeenCalled();
    expect(basicAuth.holdForPage).not.toHaveBeenCalled();
  });

  it.each(['limit', 'bad-id', 'bad-url'] as const)('open: отказ хранилища %s — та же причина, пара не откладывается', (reason) => {
    const { human, store, basicAuth } = setup();
    store.add.mockReturnValueOnce({ ok: false, reason });

    expect(human.open(WORK, SESSION, { id: ID, url: WITH_PAIR })).toStrictEqual({ ok: false, reason });
    expect(basicAuth.holdForPage).not.toHaveBeenCalled();
  });
});

describe('действия человека: закрытие и панель', () => {
  it('close: страница убрана из хранилища, пара снята, гость убран; openedBy не мешает', () => {
    const { human, store, pages, basicAuth } = setup({ openedBy: 'agent' });

    expect(human.close(WORK, ID)).toStrictEqual({ ok: true });
    expect(store.remove.mock.calls).toEqual([[WORK, ID]]);
    expect(basicAuth.dropPage.mock.calls).toEqual([[ID]]);
    expect(pages.prune.mock.calls).toEqual([[]]);
  });

  it('close: страницы нет — unknown', () => {
    const { human, state, pages, basicAuth } = setup();
    state.stored = null;

    expect(human.close(WORK, ID)).toStrictEqual({ ok: false, reason: 'unknown' });
    expect(basicAuth.dropPage).not.toHaveBeenCalled();
    expect(pages.prune).not.toHaveBeenCalled();
  });

  it('panelPaused пишет паузу в хранилище', () => {
    const { human, store } = setup();

    human.panelPaused(WORK, SESSION, true);
    human.panelPaused(WORK, SESSION, false);
    expect(store.setPaused.mock.calls).toEqual([
      [WORK, SESSION, true],
      [WORK, SESSION, false],
    ]);
  });

  it('panelDrop убирает панель и гостей её страниц', () => {
    const { human, store, pages } = setup();

    human.panelDrop(WORK, SESSION);
    expect(store.dropPanel.mock.calls).toEqual([[WORK, SESSION]]);
    expect(pages.prune.mock.calls).toEqual([[]]);
    expect(store.dropPanel.mock.invocationCallOrder[0]!).toBeLessThan(pages.prune.mock.invocationCallOrder[0]!);
  });

  it('panelDrop забывает отложенные пары всех страниц панели — до того, как убрать её; чужие панели не трогает', () => {
    const { human, store, basicAuth } = setup();
    const page = (id: string): StoredPage => ({ id, agentId: 't1', url: `${SITE}/a` });
    store.panels.mockReturnValue({
      'session:s-01': { paused: false, pages: [page(ID), page('bp-0000a2')] },
      'session:s-02': { paused: false, pages: [page('bp-0000b1')] },
    });

    human.panelDrop(WORK, SESSION);
    expect(store.panels.mock.calls).toEqual([[WORK]]);
    expect(basicAuth.dropPage.mock.calls).toEqual([[ID], ['bp-0000a2']]);
    expect(basicAuth.dropPage.mock.invocationCallOrder[1]!).toBeLessThan(store.dropPanel.mock.invocationCallOrder[0]!);
  });

  it('panelDrop панели, которой нет, пар не трогает', () => {
    const { human, store, basicAuth } = setup();

    human.panelDrop(WORK, { kind: 'room', roomId: 'r-01' });
    expect(basicAuth.dropPage).not.toHaveBeenCalled();
    expect(store.dropPanel).toHaveBeenCalledTimes(1);
  });

  it('unpresent и busy передаются реестру', () => {
    const { human, pages } = setup();

    human.unpresent(WORK, ID);
    human.busy(WORK, ID, true);
    human.busy(WORK, ID, false);
    expect(pages.setShown.mock.calls).toEqual([[WORK, ID, false]]);
    expect(pages.setHumanBusy.mock.calls).toEqual([
      [WORK, ID, true],
      [WORK, ID, false],
    ]);
  });
});

describe('действия человека: показ', () => {
  it('present: размер записан, показ поставлен, гость запрошен, границы — pageSize', async () => {
    const { human, store, pages, record } = setup();

    await expect(human.present(WORK, ID, SIZE)).resolves.toStrictEqual({ ok: true });
    expect(store.patch.mock.calls).toEqual([[WORK, ID, { size: SIZE }]]);
    expect(pages.setShown.mock.calls).toEqual([[WORK, ID, true]]);
    expect(pages.ensureLive).toHaveBeenCalledTimes(1);
    const [asked, signal, restart] = pages.ensureLive.mock.calls[0]!;
    expect(asked).toBe(record);
    expect(signal.aborted).toBe(false);
    expect(restart).toBeUndefined();
    expect(pages.setShown.mock.invocationCallOrder[0]!).toBeLessThan(pages.ensureLive.mock.invocationCallOrder[0]!);
    expect(pages.resize.mock.calls).toEqual([[record, SIZE]]);
  });

  it('present: у страницы со своим viewport границы — его размер', async () => {
    const { human, pages, record } = setup({ viewport: MOBILE });

    await human.present(WORK, ID, SIZE);
    expect(pages.resize.mock.calls).toEqual([[record, { width: 375, height: 812 }]]);
  });

  it('present: отказ оживления — not-loaded с его текстом; показ и размер остаются', async () => {
    const { human, store, pages, state } = setup();
    pages.ensureLive.mockRejectedValueOnce(crashed());

    await expect(human.present(WORK, ID, SIZE)).resolves.toStrictEqual(NOT_LOADED);
    expect(state.stored?.size).toEqual(SIZE);
    expect(store.patch).toHaveBeenCalledTimes(1);
    expect(pages.setShown.mock.calls).toEqual([[WORK, ID, true]]);
    expect(pages.resize).not.toHaveBeenCalled();
  });

  it('present: страницу закрыли, пока она грузилась, — unknown', async () => {
    const { human, pages, state } = setup();
    pages.ensureLive.mockImplementationOnce(async () => {
      state.stored = null;
    });

    await expect(human.present(WORK, ID, SIZE)).resolves.toStrictEqual({ ok: false, reason: 'unknown' });
    expect(pages.resize).not.toHaveBeenCalled();
  });

  it('present пустой страницы без гостя: размер и показ записаны, гость не запрашивается', async () => {
    const { human, pages, state } = setup({ url: '' });

    await expect(human.present(WORK, ID, SIZE)).resolves.toStrictEqual({ ok: true });
    expect(state.stored?.size).toEqual(SIZE);
    expect(pages.setShown.mock.calls).toEqual([[WORK, ID, true]]);
    expect(pages.ensureLive).not.toHaveBeenCalled();
    expect(pages.resize).not.toHaveBeenCalled();
  });

  it('present страницы без адреса, у которой гость уже есть, — как обычной: гость и границы', async () => {
    const { human, pages, record, loaded } = setup({ url: '' });
    loaded();

    await expect(human.present(WORK, ID, SIZE)).resolves.toStrictEqual({ ok: true });
    expect(pages.ensureLive).toHaveBeenCalledTimes(1);
    expect(pages.resize.mock.calls).toEqual([[record, SIZE]]);
  });

  it('present: страницы нет — unknown, ничего не записано', async () => {
    const { human, store, pages, state } = setup();
    state.stored = null;

    await expect(human.present(WORK, ID, SIZE)).resolves.toStrictEqual({ ok: false, reason: 'unknown' });
    expect(store.patch).not.toHaveBeenCalled();
    expect(pages.setShown).not.toHaveBeenCalled();
    expect(pages.ensureLive).not.toHaveBeenCalled();
  });
});

describe('действия человека: команды странице', () => {
  it.each<PageCommand>([
    { kind: 'navigate', url: `${SITE}/b` },
    { kind: 'back' },
    { kind: 'forward' },
    { kind: 'reload' },
    { kind: 'stop' },
    { kind: 'viewport', viewport: null },
  ])('$kind на странице, которой нет, — unknown', async (command) => {
    const { human, store, pages, state } = setup();
    state.stored = null;

    await expect(human.command(WORK, ID, command)).resolves.toStrictEqual({ ok: false, reason: 'unknown' });
    expect(pages.ensureLive).not.toHaveBeenCalled();
    expect(store.patch).not.toHaveBeenCalled();
  });

  it('navigate: гость без адреса, затем loadURL', async () => {
    const { human, pages, basicAuth, state } = setup();

    await expect(human.command(WORK, ID, { kind: 'navigate', url: `${SITE}/b` })).resolves.toStrictEqual({ ok: true });
    expect(pages.ensureLive.mock.calls[0]![2]).toBe('blank');
    expect(state.guest!.loadURL.mock.calls).toEqual([[`${SITE}/b`]]);
    expect(basicAuth.remember).not.toHaveBeenCalled();
  });

  it('navigate: пара из адреса — в remember гостя до загрузки, loadURL получает адрес без неё', async () => {
    const { human, basicAuth, loaded } = setup();
    const guest = loaded();

    await human.command(WORK, ID, { kind: 'navigate', url: WITH_PAIR });
    expect(basicAuth.remember.mock.calls).toEqual([[100, SITE, PAIR]]);
    expect(guest.loadURL.mock.calls).toEqual([[`${SITE}/b`]]);
    expect(basicAuth.remember.mock.invocationCallOrder[0]!).toBeLessThan(guest.loadURL.mock.invocationCallOrder[0]!);
  });

  it('navigate: загрузку не ждёт', async () => {
    const { human, loaded } = setup();
    loaded().loadURL.mockReturnValueOnce(new Promise<void>(() => {}));

    await expect(human.command(WORK, ID, { kind: 'navigate', url: `${SITE}/b` })).resolves.toStrictEqual({ ok: true });
  });

  it('navigate: отказ loadURL наружу не выходит', async () => {
    const { human, loaded } = setup();
    loaded().loadURL.mockRejectedValueOnce(new Error('ERR_CONNECTION_REFUSED'));

    await expect(human.command(WORK, ID, { kind: 'navigate', url: `${SITE}/b` })).resolves.toStrictEqual({ ok: true });
  });

  it.each(['', 'ftp://127.0.0.1/a', 'javascript:alert(1)', 'не адрес'])('navigate: «%s» — bad-url, гость не запрошен', async (url) => {
    const { human, pages } = setup();

    await expect(human.command(WORK, ID, { kind: 'navigate', url })).resolves.toStrictEqual({ ok: false, reason: 'bad-url' });
    expect(pages.ensureLive).not.toHaveBeenCalled();
  });

  it('navigate: отказ оживления — not-loaded, пара не запоминается', async () => {
    const { human, pages, basicAuth } = setup();
    pages.ensureLive.mockRejectedValueOnce(crashed());

    await expect(human.command(WORK, ID, { kind: 'navigate', url: WITH_PAIR })).resolves.toStrictEqual(NOT_LOADED);
    expect(basicAuth.remember).not.toHaveBeenCalled();
  });

  it('navigate: гостя после оживления уже нет — not-loaded', async () => {
    const { human, pages } = setup();
    pages.ensureLive.mockResolvedValueOnce(undefined);

    await expect(human.command(WORK, ID, { kind: 'navigate', url: `${SITE}/b` })).resolves.toStrictEqual({ ok: false, reason: 'not-loaded' });
  });

  it('back и forward: есть куда — переход по истории', async () => {
    const { human, loaded } = setup();
    const guest = loaded();
    guest.navigationHistory.canGoBack.mockReturnValue(true);
    guest.navigationHistory.canGoForward.mockReturnValue(true);

    await expect(human.command(WORK, ID, { kind: 'back' })).resolves.toStrictEqual({ ok: true });
    expect(guest.navigationHistory.goBack).toHaveBeenCalledTimes(1);
    expect(guest.navigationHistory.goForward).not.toHaveBeenCalled();
    await expect(human.command(WORK, ID, { kind: 'forward' })).resolves.toStrictEqual({ ok: true });
    expect(guest.navigationHistory.goForward).toHaveBeenCalledTimes(1);
  });

  it('back и forward: без истории и без гостя — ничего, ответ ok', async () => {
    const { human, pages, loaded } = setup();
    await expect(human.command(WORK, ID, { kind: 'back' })).resolves.toStrictEqual({ ok: true });
    await expect(human.command(WORK, ID, { kind: 'forward' })).resolves.toStrictEqual({ ok: true });

    const guest = loaded();
    await expect(human.command(WORK, ID, { kind: 'back' })).resolves.toStrictEqual({ ok: true });
    await expect(human.command(WORK, ID, { kind: 'forward' })).resolves.toStrictEqual({ ok: true });
    expect(guest.navigationHistory.goBack).not.toHaveBeenCalled();
    expect(guest.navigationHistory.goForward).not.toHaveBeenCalled();
    expect(pages.ensureLive).not.toHaveBeenCalled();
  });

  it('reload: живой гость с документом — reload() без оживления', async () => {
    const { human, pages, loaded } = setup();
    const guest = loaded();

    await expect(human.command(WORK, ID, { kind: 'reload' })).resolves.toStrictEqual({ ok: true });
    expect(guest.reload).toHaveBeenCalledTimes(1);
    expect(pages.ensureLive).not.toHaveBeenCalled();
  });

  it.each<[string, (ctx: ReturnType<typeof setup>) => void]>([
    ['без гостя', () => {}],
    ['упавшей', (ctx) => ctx.loaded().isCrashed.mockReturnValue(true)],
    [
      'упавшей без документа',
      (ctx) => {
        ctx.loaded().isCrashed.mockReturnValue(true);
        ctx.pages.documentless.mockReturnValue(true);
      },
    ],
  ])('reload страницы %s — ensureLive с address', async (_name, arrange) => {
    const ctx = setup();
    arrange(ctx);
    const before = ctx.state.guest;

    await expect(ctx.human.command(WORK, ID, { kind: 'reload' })).resolves.toStrictEqual({ ok: true });
    expect(ctx.pages.ensureLive.mock.calls[0]![2]).toBe('address');
    if (before !== null) expect(before.reload).not.toHaveBeenCalled();
  });

  it('reload пустой страницы без гостя — ok, гость не запрашивается', async () => {
    const { human, pages } = setup({ url: '' });

    await expect(human.command(WORK, ID, { kind: 'reload' })).resolves.toStrictEqual({ ok: true });
    expect(pages.ensureLive).not.toHaveBeenCalled();
  });

  it('reload гостя без документа — loadURL с адресом записи, без reload и без оживления; загрузку не ждёт, отказ глотается', async () => {
    const { human, pages, record, loaded } = setup();
    const guest = loaded();
    pages.documentless.mockReturnValue(true);
    record.lastUrl = `${SITE}/file`;
    guest.loadURL.mockReturnValueOnce(new Promise<void>(() => {})).mockRejectedValueOnce(new Error('ERR_ABORTED'));

    await expect(human.command(WORK, ID, { kind: 'reload' })).resolves.toStrictEqual({ ok: true });
    await expect(human.command(WORK, ID, { kind: 'reload' })).resolves.toStrictEqual({ ok: true });
    expect(guest.loadURL.mock.calls).toEqual([[`${SITE}/file`], [`${SITE}/file`]]);
    expect(guest.reload).not.toHaveBeenCalled();
    expect(pages.ensureLive).not.toHaveBeenCalled();
  });

  it('reload гостя без документа и без адреса — ничего, ответ ok', async () => {
    const { human, pages, record, loaded } = setup({ url: '' });
    const guest = loaded();
    pages.documentless.mockReturnValue(true);
    record.lastUrl = '';

    await expect(human.command(WORK, ID, { kind: 'reload' })).resolves.toStrictEqual({ ok: true });
    expect(guest.loadURL).not.toHaveBeenCalled();
    expect(guest.reload).not.toHaveBeenCalled();
    expect(pages.ensureLive).not.toHaveBeenCalled();
  });

  it('reload: отказ оживления — not-loaded', async () => {
    const { human, pages } = setup();
    pages.ensureLive.mockRejectedValueOnce(crashed());

    await expect(human.command(WORK, ID, { kind: 'reload' })).resolves.toStrictEqual(NOT_LOADED);
  });

  it('stop: у живого гостя — stop(), без гостя — ничего', async () => {
    const { human, pages, loaded } = setup();
    await expect(human.command(WORK, ID, { kind: 'stop' })).resolves.toStrictEqual({ ok: true });

    const guest = loaded();
    await expect(human.command(WORK, ID, { kind: 'stop' })).resolves.toStrictEqual({ ok: true });
    expect(guest.stop).toHaveBeenCalledTimes(1);
    expect(pages.ensureLive).not.toHaveBeenCalled();
  });

  it('viewport: пишет хранилище, ставит эмуляцию и границы', async () => {
    const { human, store, pages, emulation, record, loaded } = setup({ size: SIZE });
    loaded();

    await expect(human.command(WORK, ID, { kind: 'viewport', viewport: MOBILE })).resolves.toStrictEqual({ ok: true });
    expect(store.patch.mock.calls).toEqual([[WORK, ID, { viewport: MOBILE }]]);
    expect(emulation.set.mock.calls).toEqual([[100, MOBILE, { width: 375, height: 812 }]]);
    expect(pages.resize.mock.calls).toEqual([[record, { width: 375, height: 812 }]]);
  });

  it('viewport: null снимает размер — страница берёт размер показанной области', async () => {
    const { human, store, pages, emulation, record, state, loaded } = setup({ size: SIZE, viewport: MOBILE });
    loaded();

    await human.command(WORK, ID, { kind: 'viewport', viewport: null });
    expect(store.patch.mock.calls).toEqual([[WORK, ID, { viewport: null }]]);
    expect(state.stored?.viewport).toBeUndefined();
    expect(emulation.set.mock.calls).toEqual([[100, null, SIZE]]);
    expect(pages.resize.mock.calls).toEqual([[record, SIZE]]);
  });

  it('viewport: без гостя — только хранилище', async () => {
    const { human, store, pages, emulation } = setup();

    await expect(human.command(WORK, ID, { kind: 'viewport', viewport: MOBILE })).resolves.toStrictEqual({ ok: true });
    expect(store.patch).toHaveBeenCalledTimes(1);
    expect(emulation.set).not.toHaveBeenCalled();
    expect(pages.resize).not.toHaveBeenCalled();
    expect(pages.ensureLive).not.toHaveBeenCalled();
  });

  it('viewport: отказ эмуляции — not-loaded с её текстом; хранилище уже новое, границы прежние', async () => {
    const { human, pages, emulation, state, loaded } = setup();
    loaded();
    emulation.set.mockRejectedValueOnce(new Error('CDP refused'));

    await expect(human.command(WORK, ID, { kind: 'viewport', viewport: MOBILE })).resolves.toStrictEqual({ ok: false, reason: 'not-loaded', message: 'CDP refused' });
    expect(state.stored?.viewport).toEqual(MOBILE);
    expect(pages.resize).not.toHaveBeenCalled();
  });
});
