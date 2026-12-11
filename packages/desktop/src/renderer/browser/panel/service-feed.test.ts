/**
 * Лента страниц сервиса в окне (задача 2.3b): подставной мост, настоящие `useLayoutStore` и `useBrowserStore`. Путь
 * выключен — лента молчит; включён — снимки main ложатся в раскладку, состояния страниц — в сторы окна.
 */
import { toast } from 'sonner';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PAGE_LEASE_MS } from '../../../shared/browser-panels.js';
import type { ServicePagesSnapshot, ServicePageState } from '../../../shared/browser-types.js';
import type { BrowserOwner, WorkLayout } from '../../../shared/layout-types.js';
import { EMPTY_HISTORY } from '../../layout/history.js';
import { ownerKey } from '../../layout/ids.js';
import { useLayoutStore } from '../../layout/store.js';
import { emptyLayout, PANEL_LIMITS } from '../../layout/tree.js';
import { createFakeBridge, type FakeBridge } from '../../test-utils/fake-bridge.js';
import { useBrowserStore } from '../store.js';
import { agentBrowsing, resetServiceFeed, startServiceFeed, tabStateOf, useServicePages, type OwnerBrowser } from './service-feed.js';
import { servicePath, wantedPages } from './service-path.js';

vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { error: vi.fn() }) }));

const WORK = '/tmp/proj w-01';
const WORK2 = '/tmp/proj w-02';
const OWNER: BrowserOwner = { kind: 'session', sessionId: 's-01' };
const KEY = ownerKey(OWNER);

let bridge: FakeBridge;
let stop: () => void = () => undefined;

const snapshot = (workKey: string, ids: string[], paused = false): ServicePagesSnapshot => ({
  workKey,
  panels: ids.length === 0 ? {} : { [KEY]: { paused, agentAt: null, pages: ids.map((id) => ({ id, agentId: 's-01', url: `http://localhost:3000/${id}` })) } },
});

const pageState = (workKey: string, pageId: string, patch: Partial<ServicePageState> = {}): ServicePageState => ({
  workKey,
  pageId,
  webContentsId: 11,
  url: `http://localhost:3000/${pageId}`,
  title: 'Title',
  loading: false,
  canGoBack: false,
  canGoForward: false,
  crashed: false,
  loadError: null,
  favicon: null,
  authRequest: null,
  certRequest: null,
  ...patch,
});

const calls = (method: string): unknown[][] => bridge.browserCalls.filter((call) => call.method === method).map((call) => call.args);

/** Подставной мост с включённым путём; `pagesOf` и `pageStateOf` ведёт тест. */
function enable(options: { pagesOf?: (workKey: string) => ServicePagesSnapshot; states?: Record<string, ServicePageState> } = {}): void {
  const pagesOf = options.pagesOf ?? ((workKey: string) => snapshot(workKey, []));
  bridge.browser.servicePages = async () => true;
  bridge.browser.pagesOf = async (workKey) => {
    bridge.browserCalls.push({ method: 'pagesOf', args: [workKey] });
    return pagesOf(workKey);
  };
  bridge.browser.pageStateOf = async (workKey, pageId) => {
    bridge.browserCalls.push({ method: 'pageStateOf', args: [workKey, pageId] });
    const state = options.states?.[pageId];
    if (state === undefined) throw new Error('unknown browser page');
    return state;
  };
}

function setLayouts(works: Record<string, WorkLayout>): void {
  useLayoutStore.setState({
    activeWorkKey: Object.keys(works)[0] ?? null,
    layouts: works,
    hydrated: Object.fromEntries(Object.keys(works).map((key) => [key, true as const])),
    pending: {},
    history: EMPTY_HISTORY,
    mru: {},
    navigating: false,
  });
}

/** Дать выполниться ответам моста (микрозадачи). */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
};

const panelNow = (workKey = WORK) => useLayoutStore.getState().layouts[workKey]?.panels?.[KEY];

beforeEach(() => {
  bridge = createFakeBridge();
  resetServiceFeed();
  useBrowserStore.setState({ tabs: {} });
  useLayoutStore.setState({ activeWorkKey: null, layouts: {}, hydrated: {}, pending: {}, history: EMPTY_HISTORY, mru: {}, navigating: false });
});

afterEach(() => {
  stop();
  stop = () => undefined;
  useLayoutStore.setState({ layouts: {}, hydrated: {}, pending: {} });
});

describe('путь выключен', () => {
  it('servicePages ответил false: путь null, pagesOf не зван, снимок раскладку не меняет', async () => {
    setLayouts({ [WORK]: emptyLayout() });
    stop = startServiceFeed(bridge);
    await settle();
    bridge.emitPagesChanged(snapshot(WORK, ['bp-aaaaaa']));
    await settle();
    expect(servicePath()).toBeNull();
    expect(calls('pagesOf')).toEqual([]);
    expect(panelNow()).toBeUndefined();
  });

  it('servicePages отказал: ничего не происходит', async () => {
    bridge.browser.servicePages = async () => {
      throw new Error('denied');
    };
    setLayouts({ [WORK]: emptyLayout() });
    stop = startServiceFeed(bridge);
    await settle();
    expect(servicePath()).toBeNull();
    expect(calls('pagesOf')).toEqual([]);
  });

  it('остановка до ответа servicePages: путь не включается', async () => {
    enable();
    setLayouts({ [WORK]: emptyLayout() });
    stop = startServiceFeed(bridge);
    stop();
    await settle();
    expect(servicePath()).toBeNull();
    expect(calls('pagesOf')).toEqual([]);
  });
});

describe('путь включён: работы', () => {
  it('гидрированная работа получает pagesOf; его ответ лежит в раскладке, чужих страниц раскладки нет', async () => {
    enable({ pagesOf: (workKey) => snapshot(workKey, ['bp-aaaaaa']) });
    // В раскладке страница, которой у main нет: она уходит.
    let layout = emptyLayout();
    layout = { ...layout, panels: { [KEY]: { open: false, width: 400, active: 'bp-old', pages: [{ id: 'bp-old', url: '' }] } } };
    setLayouts({ [WORK]: layout });
    stop = startServiceFeed(bridge);
    await settle();
    expect(servicePath()).toBe(bridge);
    expect(calls('pagesOf')).toEqual([[WORK]]);
    expect(panelNow()?.pages.map((page) => page.id)).toEqual(['bp-aaaaaa']);
    expect(panelNow()).toMatchObject({ open: false, width: 400, active: 'bp-aaaaaa' });
  });

  it('работа, гидрированная позже, спрошена тогда же; вторая гидрированная — один раз', async () => {
    enable({ pagesOf: (workKey) => snapshot(workKey, ['bp-aaaaaa']) });
    setLayouts({ [WORK]: emptyLayout() });
    stop = startServiceFeed(bridge);
    await settle();
    useLayoutStore.getState().hydrate(WORK2, emptyLayout());
    await settle();
    useLayoutStore.getState().setActiveWork(WORK2);
    await settle();
    expect(calls('pagesOf')).toEqual([[WORK], [WORK2]]);
    expect(panelNow(WORK2)?.pages.map((page) => page.id)).toEqual(['bp-aaaaaa']);
  });

  it('работа пропала из hydrated: её страницы забыты, снимок после этого пропущен', async () => {
    enable({ pagesOf: (workKey) => snapshot(workKey, ['bp-aaaaaa']), states: { 'bp-aaaaaa': pageState(WORK, 'bp-aaaaaa') } });
    setLayouts({ [WORK]: emptyLayout() });
    stop = startServiceFeed(bridge);
    await settle();
    expect(useServicePages.getState().states['bp-aaaaaa']).toBeDefined();
    useLayoutStore.getState().drop(WORK);
    await settle();
    expect(useServicePages.getState().states).toEqual({});
    expect(useBrowserStore.getState().tabs['bp-aaaaaa']).toBeUndefined();
    bridge.emitPagesChanged(snapshot(WORK, ['bp-bbbbbb']));
    await settle();
    expect(useLayoutStore.getState().layouts[WORK]).toBeUndefined();
  });
});

describe('путь включён: снимки', () => {
  it('onPagesChanged заменяет страницы и паузу; open, width и active остаются; чужая работа пропущена', async () => {
    enable({ pagesOf: (workKey) => snapshot(workKey, ['bp-aaaaaa', 'bp-bbbbbb']) });
    setLayouts({ [WORK]: emptyLayout() });
    stop = startServiceFeed(bridge);
    await settle();
    useLayoutStore.getState().apply(WORK, (layout) => ({ ...layout, panels: { [KEY]: { ...(layout.panels?.[KEY] as NonNullable<WorkLayout['panels']>[string]), open: false, width: 500, active: 'bp-bbbbbb' } } }));
    bridge.emitPagesChanged(snapshot(WORK, ['bp-aaaaaa', 'bp-bbbbbb', 'bp-cccccc'], true));
    await settle();
    expect(panelNow()).toMatchObject({ open: false, width: 500, active: 'bp-bbbbbb', paused: true });
    expect(panelNow()?.pages.map((page) => page.id)).toEqual(['bp-aaaaaa', 'bp-bbbbbb', 'bp-cccccc']);
    bridge.emitPagesChanged(snapshot('/tmp/never-asked', ['bp-zzzzzz']));
    await settle();
    expect(useLayoutStore.getState().layouts['/tmp/never-asked']).toBeUndefined();
  });

  it('страница из wantedPages, появившись в снимке, активна; её id из wantedPages убран', async () => {
    enable({ pagesOf: (workKey) => snapshot(workKey, ['bp-aaaaaa']) });
    setLayouts({ [WORK]: emptyLayout() });
    stop = startServiceFeed(bridge);
    await settle();
    wantedPages.add('bp-bbbbbb');
    bridge.emitPagesChanged(snapshot(WORK, ['bp-aaaaaa', 'bp-bbbbbb']));
    await settle();
    expect(panelNow()?.active).toBe('bp-bbbbbb');
    expect(wantedPages.has('bp-bbbbbb')).toBe(false);
  });
});

describe('путь включён: состояние страниц', () => {
  it('новая страница получает pageStateOf; состояние пишут оба стора; findOpen и mode целы; повторный снимок не спрашивает', async () => {
    const state = pageState(WORK, 'bp-aaaaaa', { title: '', loadError: { code: -105, description: 'x', url: 'http://localhost:3000/' }, webContentsId: 42 });
    enable({ pagesOf: (workKey) => snapshot(workKey, ['bp-aaaaaa']), states: { 'bp-aaaaaa': state } });
    useBrowserStore.getState().update('bp-aaaaaa', { findOpen: true, mode: 'select' });
    setLayouts({ [WORK]: emptyLayout() });
    stop = startServiceFeed(bridge);
    await settle();
    expect(calls('pageStateOf')).toEqual([[WORK, 'bp-aaaaaa']]);
    expect(useServicePages.getState().states['bp-aaaaaa']).toEqual(state);
    expect(useBrowserStore.getState().tabs['bp-aaaaaa']).toMatchObject({ title: null, loadFailed: true, webContentsId: 42, findOpen: true, mode: 'select' });
    bridge.emitPagesChanged(snapshot(WORK, ['bp-aaaaaa'], true));
    await settle();
    expect(calls('pageStateOf')).toHaveLength(1);
  });

  it('onPageState обновляет состояние известной страницы; страница вне снимка пропущена', async () => {
    enable({ pagesOf: (workKey) => snapshot(workKey, ['bp-aaaaaa']), states: { 'bp-aaaaaa': pageState(WORK, 'bp-aaaaaa') } });
    setLayouts({ [WORK]: emptyLayout() });
    stop = startServiceFeed(bridge);
    await settle();
    bridge.emitPageState(pageState(WORK, 'bp-aaaaaa', { title: 'New', loading: true }));
    bridge.emitPageState(pageState(WORK, 'bp-unknown'));
    await settle();
    expect(useBrowserStore.getState().tabs['bp-aaaaaa']).toMatchObject({ title: 'New', loading: true });
    expect(useServicePages.getState().states['bp-unknown']).toBeUndefined();
  });

  it('страница исчезла из снимка: записи убраны; состояние после этого пропущено', async () => {
    enable({ pagesOf: (workKey) => snapshot(workKey, ['bp-aaaaaa', 'bp-bbbbbb']), states: { 'bp-aaaaaa': pageState(WORK, 'bp-aaaaaa'), 'bp-bbbbbb': pageState(WORK, 'bp-bbbbbb') } });
    setLayouts({ [WORK]: emptyLayout() });
    stop = startServiceFeed(bridge);
    await settle();
    bridge.emitPagesChanged(snapshot(WORK, ['bp-aaaaaa']));
    await settle();
    expect(Object.keys(useServicePages.getState().states)).toEqual(['bp-aaaaaa']);
    expect(useBrowserStore.getState().tabs['bp-bbbbbb']).toBeUndefined();
    bridge.emitPageState(pageState(WORK, 'bp-bbbbbb'));
    await settle();
    expect(useServicePages.getState().states['bp-bbbbbb']).toBeUndefined();
    expect(useBrowserStore.getState().tabs['bp-bbbbbb']).toBeUndefined();
  });
});

describe('путь включён: агент открыл страницу', () => {
  const activity = (patch: Partial<Parameters<FakeBridge['emitAgentActivity']>[0]> = {}) => ({ webContentsId: 11, session: 'S01', op: 'open', phase: 'start' as const, ...patch });

  async function start(): Promise<void> {
    enable({ pagesOf: (workKey) => snapshot(workKey, ['bp-aaaaaa', 'bp-bbbbbb']), states: { 'bp-aaaaaa': pageState(WORK, 'bp-aaaaaa', { webContentsId: 10 }), 'bp-bbbbbb': pageState(WORK, 'bp-bbbbbb', { webContentsId: 11 }) } });
    let layout = emptyLayout();
    layout = { ...layout, panels: { [KEY]: { open: false, width: PANEL_LIMITS.defaultWidth, active: 'bp-aaaaaa', pages: [{ id: 'bp-aaaaaa', url: '' }] } } };
    setLayouts({ [WORK]: layout });
    stop = startServiceFeed(bridge);
    await settle();
    useLayoutStore.getState().apply(WORK, (current) => ({ ...current, panels: { [KEY]: { ...(current.panels?.[KEY] as NonNullable<WorkLayout['panels']>[string]), open: false, active: 'bp-aaaaaa' } } }));
  }

  it('open/start для гостя известной страницы делает её активной и открывает панель', async () => {
    await start();
    bridge.emitAgentActivity(activity());
    expect(panelNow()).toMatchObject({ open: true, active: 'bp-bbbbbb' });
  });

  it('phase end, другая операция и неизвестный гость ничего не меняют', async () => {
    await start();
    bridge.emitAgentActivity(activity({ phase: 'end' }));
    bridge.emitAgentActivity(activity({ op: 'click' }));
    bridge.emitAgentActivity(activity({ webContentsId: 999 }));
    expect(panelNow()).toMatchObject({ open: false, active: 'bp-aaaaaa' });
  });
});

describe('остановка', () => {
  it('после остановки снимок и состояние ничего не меняют, servicePath — null', async () => {
    enable({ pagesOf: (workKey) => snapshot(workKey, ['bp-aaaaaa']), states: { 'bp-aaaaaa': pageState(WORK, 'bp-aaaaaa') } });
    setLayouts({ [WORK]: emptyLayout() });
    stop = startServiceFeed(bridge);
    await settle();
    expect(servicePath()).toBe(bridge);
    stop();
    expect(servicePath()).toBeNull();
    expect(useServicePages.getState().states).toEqual({});
    bridge.emitPagesChanged(snapshot(WORK, ['bp-bbbbbb']));
    bridge.emitPageState(pageState(WORK, 'bp-aaaaaa', { title: 'After' }));
    await settle();
    expect(panelNow()?.pages.map((page) => page.id)).toEqual(['bp-aaaaaa']);
    expect(useServicePages.getState().states).toEqual({});
  });
});

describe('путь включён: скачивание человека сохранено', () => {
  const saved = { name: 'report.pdf', path: '/tmp/Downloads/report.pdf' };

  it('событие даёт тост с именем файла', async () => {
    vi.mocked(toast).mockClear();
    enable();
    setLayouts({ [WORK]: emptyLayout() });
    stop = startServiceFeed(bridge);
    await settle();
    bridge.emitDownloadSaved(saved);
    expect(vi.mocked(toast).mock.calls).toEqual([['Saved report.pdf to Downloads']]);
  });

  it('путь выключен: подписки нет, тоста нет', async () => {
    vi.mocked(toast).mockClear();
    stop = startServiceFeed(bridge);
    await settle();
    bridge.emitDownloadSaved(saved);
    expect(toast).not.toHaveBeenCalled();
  });

  it('после остановки тоста нет', async () => {
    vi.mocked(toast).mockClear();
    enable();
    setLayouts({ [WORK]: emptyLayout() });
    stop = startServiceFeed(bridge);
    await settle();
    stop();
    bridge.emitDownloadSaved(saved);
    expect(toast).not.toHaveBeenCalled();
  });
});

describe('tabStateOf', () => {
  it('пустой заголовок — null, ошибка загрузки — loadFailed, остальные поля как есть', () => {
    expect(tabStateOf(pageState(WORK, 'bp-aaaaaa', { title: '', webContentsId: 42, favicon: 'data:image/png;base64,AA', loading: true, canGoBack: true, canGoForward: true, crashed: true }))).toEqual({
      title: null,
      favicon: 'data:image/png;base64,AA',
      loading: true,
      canGoBack: true,
      canGoForward: true,
      crashed: true,
      webContentsId: 42,
      loadFailed: false,
    });
    expect(tabStateOf(pageState(WORK, 'bp-aaaaaa', { loadError: { code: -105, description: 'x', url: 'http://localhost:3000/' } }))).toMatchObject({ title: 'Title', loadFailed: true });
  });
});

describe('панели хозяев в окне', () => {
  const withAgent = (workKey: string, ids: string[], agentAt: number | null, paused = false): ServicePagesSnapshot => {
    const base = snapshot(workKey, ids, paused);
    const panel = base.panels[KEY];
    return panel === undefined ? base : { workKey, panels: { [KEY]: { ...panel, agentAt } } };
  };

  it('снимок заполняет panels: пауза, agentAt, число страниц', async () => {
    enable({ pagesOf: (workKey) => withAgent(workKey, ['bp-aaaaaa', 'bp-bbbbbb'], 5000, true) });
    setLayouts({ [WORK]: emptyLayout() });
    stop = startServiceFeed(bridge);
    await settle();
    expect(useServicePages.getState().panels).toEqual({ [WORK]: { [KEY]: { paused: true, agentAt: 5000, pages: 2 } } });
  });

  it('событие pages-changed обновляет agentAt; панель без перемен остаётся тем же объектом', async () => {
    enable({ pagesOf: (workKey) => withAgent(workKey, ['bp-aaaaaa'], null) });
    setLayouts({ [WORK]: emptyLayout() });
    stop = startServiceFeed(bridge);
    await settle();
    const first = useServicePages.getState().panels[WORK]?.[KEY];
    expect(first).toEqual({ paused: false, agentAt: null, pages: 1 });

    // Тот же снимок: ни панель, ни запись работы, ни сам стор не меняются.
    const panelsBefore = useServicePages.getState().panels;
    bridge.emitPagesChanged(withAgent(WORK, ['bp-aaaaaa'], null));
    await settle();
    expect(useServicePages.getState().panels).toBe(panelsBefore);
    expect(useServicePages.getState().panels[WORK]?.[KEY]).toBe(first);

    bridge.emitPagesChanged(withAgent(WORK, ['bp-aaaaaa'], 9000));
    await settle();
    expect(useServicePages.getState().panels[WORK]?.[KEY]).toEqual({ paused: false, agentAt: 9000, pages: 1 });
    expect(useServicePages.getState().panels[WORK]?.[KEY]).not.toBe(first);
  });

  it('панель хозяина, не менявшаяся в новом снимке, сохраняет объект, пока соседняя меняется', async () => {
    const other: BrowserOwner = { kind: 'room', roomId: 'r-01' };
    const otherKey = ownerKey(other);
    const both = (agentAt: number | null): ServicePagesSnapshot => ({
      workKey: WORK,
      panels: {
        [KEY]: { paused: false, agentAt, pages: [{ id: 'bp-aaaaaa', agentId: 's-01', url: 'http://localhost:3000/a' }] },
        [otherKey]: { paused: false, agentAt: null, pages: [{ id: 'bp-bbbbbb', agentId: 'r-01', url: 'http://localhost:3000/b' }] },
      },
    });
    enable({ pagesOf: () => both(null) });
    setLayouts({ [WORK]: emptyLayout() });
    stop = startServiceFeed(bridge);
    await settle();
    const untouched = useServicePages.getState().panels[WORK]?.[otherKey];
    expect(untouched).toBeDefined();

    bridge.emitPagesChanged(both(7000));
    await settle();
    expect(useServicePages.getState().panels[WORK]?.[KEY]?.agentAt).toBe(7000);
    expect(useServicePages.getState().panels[WORK]?.[otherKey]).toBe(untouched);
  });

  it('работа уходит из раскладок — её panels убираются; панели другой работы остаются', async () => {
    enable({ pagesOf: (workKey) => withAgent(workKey, ['bp-aaaaaa'], 1) });
    setLayouts({ [WORK]: emptyLayout(), [WORK2]: emptyLayout() });
    stop = startServiceFeed(bridge);
    await settle();
    expect(Object.keys(useServicePages.getState().panels).sort()).toEqual([WORK, WORK2].sort());

    useLayoutStore.setState({ hydrated: { [WORK2]: true } });
    await settle();
    expect(Object.keys(useServicePages.getState().panels)).toEqual([WORK2]);
  });

  it('снимок без панелей убирает запись работы', async () => {
    enable({ pagesOf: (workKey) => withAgent(workKey, ['bp-aaaaaa'], 1) });
    setLayouts({ [WORK]: emptyLayout() });
    stop = startServiceFeed(bridge);
    await settle();
    expect(useServicePages.getState().panels[WORK]).toBeDefined();

    bridge.emitPagesChanged(snapshot(WORK, []));
    await settle();
    expect(useServicePages.getState().panels).toEqual({});
  });

  it('без пути страниц сервиса panels пуст, resetServiceFeed его очищает', async () => {
    setLayouts({ [WORK]: emptyLayout() });
    stop = startServiceFeed(bridge);
    await settle();
    bridge.emitPagesChanged(withAgent(WORK, ['bp-aaaaaa'], 1));
    await settle();
    expect(useServicePages.getState().panels).toEqual({});

    useServicePages.setState({ panels: { [WORK]: { [KEY]: { paused: false, agentAt: 1, pages: 1 } } } });
    resetServiceFeed();
    expect(useServicePages.getState().panels).toEqual({});
  });

  it('agentBrowsing: истина в пределах срока, ложь после него, на паузе и при agentAt: null', () => {
    const info = (patch: Partial<OwnerBrowser>): OwnerBrowser => ({ paused: false, agentAt: 1000, pages: 1, ...patch });
    expect(agentBrowsing(info({}), 1000)).toBe(true);
    expect(agentBrowsing(info({}), 1000 + PAGE_LEASE_MS - 1)).toBe(true);
    expect(agentBrowsing(info({}), 1000 + PAGE_LEASE_MS)).toBe(false);
    expect(agentBrowsing(info({ paused: true }), 1000)).toBe(false);
    expect(agentBrowsing(info({ agentAt: null }), 1000)).toBe(false);
    expect(agentBrowsing(undefined, 1000)).toBe(false);
  });
});
