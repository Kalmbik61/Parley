/**
 * Действия окна над панелями браузера хозяев (этап B2, часть 1): кнопка «Browser», страницы панели, ширина, `openPageInPanel`
 * для человека и для агента, «Move to browser of…». Идут через настоящий стор раскладки, как в окне.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from 'sonner';
import type { BrowserOwner, WorkLayout } from '../../../shared/layout-types.js';
import { EMPTY_HISTORY } from '../../layout/history.js';
import { activatePanelPage, addPanelPage, panelOf, setPanelOpen } from '../../layout/panels.js';
import { useLayoutStore } from '../../layout/store.js';
import { emptyLayout, findTab, groups, openTab, PANEL_LIMITS } from '../../layout/tree.js';
import { createFakeBridge, type FakeBridge } from '../../test-utils/fake-bridge.js';
import type { HumanResult } from '../../../shared/browser-types.js';
import { wantsAddressFocus } from '../store.js';
import { panelRuntimeKey, usePanelRuntime } from './runtime.js';
import { setServicePath, wantedPages } from './service-path.js';
import {
  activatePage,
  agentOpenedPage,
  addBlankPage,
  closePage,
  closePanel,
  handleAgentOpenTab,
  moveTabToPanel,
  openAgentPage,
  openLinkInPanel,
  openPageInPanel,
  pausePanel,
  resizePanel,
  togglePanel,
} from './actions.js';

vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { error: vi.fn() }) }));

const KEY = '/tmp/p w';
const CHAT: BrowserOwner = { kind: 'session', sessionId: 's-01' };
const ROOM: BrowserOwner = { kind: 'room', roomId: 'r-01' };

function setLayout(layout: WorkLayout | null): void {
  useLayoutStore.setState({
    activeWorkKey: KEY,
    layouts: layout === null ? {} : { [KEY]: layout },
    hydrated: layout === null ? {} : { [KEY]: true },
    pending: {},
    history: EMPTY_HISTORY,
    mru: {},
    navigating: false,
  });
}

/** Раскладка: терминал s-01 (активный) и вкладка браузера `browser:aaaaaa` с адресом и размером. */
function baseLayout(): WorkLayout {
  let layout = openTab(emptyLayout(), { kind: 'terminal', id: 'terminal:s-01', sessionId: 's-01' }, 'active');
  layout = openTab(layout, { kind: 'browser', id: 'browser:aaaaaa', url: 'http://localhost:5173/app', viewport: { preset: 'mobile-m', rotated: false, dpr: 2 } }, 'active');
  return openTab(layout, { kind: 'terminal', id: 'terminal:s-01', sessionId: 's-01' }, 'active');
}

const layoutNow = (): WorkLayout => useLayoutStore.getState().layouts[KEY] as WorkLayout;
const panelNow = (owner: BrowserOwner = CHAT): ReturnType<typeof panelOf> => panelOf(layoutNow(), owner);

beforeEach(() => {
  vi.mocked(toast).mockClear();
  setLayout(baseLayout());
});

afterEach(() => setLayout(null));

describe('togglePanel — кнопка «Browser»', () => {
  it('первое нажатие создаёт открытую панель с одной пустой страницей; адресная строка просит фокус', () => {
    togglePanel(KEY, CHAT);
    const panel = panelNow();
    expect(panel).toMatchObject({ open: true, width: PANEL_LIMITS.defaultWidth, pages: [{ url: '' }] });
    const pageId = panel?.pages[0]?.id as string;
    expect(panel?.active).toBe(pageId);
    expect(wantsAddressFocus(pageId)).toBe(true);
  });

  it('следующие нажатия прячут и показывают ту же панель, страниц не прибавляется', () => {
    togglePanel(KEY, CHAT);
    const pageId = panelNow()?.pages[0]?.id;
    togglePanel(KEY, CHAT);
    expect(panelNow()).toMatchObject({ open: false, pages: [{ id: pageId }] });
    togglePanel(KEY, CHAT);
    expect(panelNow()).toMatchObject({ open: true, pages: [{ id: pageId }] });
  });

  it('панели сессии и комнаты независимы', () => {
    togglePanel(KEY, CHAT);
    togglePanel(KEY, ROOM);
    expect(Object.keys(layoutNow().panels ?? {})).toEqual(['session:s-01', 'room:r-01']);
  });

  it('вкладки, активная группа и историю переходов не трогает', () => {
    const before = layoutNow();
    togglePanel(KEY, CHAT);
    const after = layoutNow();
    expect(after.root).toBe(before.root);
    expect(after.activeGroupId).toBe(before.activeGroupId);
  });
});

describe('страницы и ширина панели', () => {
  it('«+» — пустая страница, активная, адресная строка просит фокус; шестой нет — тост предела', () => {
    togglePanel(KEY, CHAT);
    for (let i = 1; i < PANEL_LIMITS.pages; i += 1) addBlankPage(KEY, CHAT);
    expect(panelNow()?.pages).toHaveLength(PANEL_LIMITS.pages);
    const last = panelNow()?.pages.at(-1)?.id as string;
    expect(panelNow()?.active).toBe(last);
    expect(wantsAddressFocus(last)).toBe(true);
    expect(toast).not.toHaveBeenCalled();
    addBlankPage(KEY, CHAT);
    expect(panelNow()?.pages).toHaveLength(PANEL_LIMITS.pages);
    expect(toast).toHaveBeenCalledWith('No more than 5 pages in a browser panel');
  });

  it('activatePage, closePage и closePanel', () => {
    togglePanel(KEY, CHAT);
    addBlankPage(KEY, CHAT);
    const [first, second] = panelNow()?.pages.map((page) => page.id) as [string, string];
    activatePage(KEY, CHAT, first);
    expect(panelNow()?.active).toBe(first);
    closePage(KEY, CHAT, first);
    expect(panelNow()).toMatchObject({ pages: [{ id: second }], active: second });
    closePanel(KEY, CHAT);
    expect(panelNow()?.open).toBe(false);
    closePage(KEY, CHAT, second);
    expect(panelNow()).toBeUndefined();
  });

  it('resizePanel — ширина в раскладку, не меньше 320', () => {
    togglePanel(KEY, CHAT);
    resizePanel(KEY, CHAT, 555);
    expect(panelNow()?.width).toBe(555);
    resizePanel(KEY, CHAT, 10);
    expect(panelNow()?.width).toBe(PANEL_LIMITS.minWidth);
  });

  it('работа ещё не гидрирована — операция ждёт очереди и применяется на гидрации', () => {
    useLayoutStore.setState({ layouts: {}, hydrated: {}, pending: {} });
    togglePanel(KEY, CHAT);
    expect(useLayoutStore.getState().pending[KEY]).toHaveLength(1);
    useLayoutStore.getState().hydrate(KEY, baseLayout());
    expect(panelNow()?.open).toBe(true);
  });
});

describe('openPageInPanel — страница человека и агента', () => {
  it('закрытая панель открывается, страница активна; focus: false адресную строку не просит и вкладки не трогает', () => {
    togglePanel(KEY, CHAT);
    closePanel(KEY, CHAT);
    const before = layoutNow();
    const result = openPageInPanel(KEY, CHAT, 'http://localhost:5173/docs', { focus: false });
    expect(result).toMatchObject({ ok: true, opened: true });
    const panel = panelNow();
    expect(panel?.open).toBe(true);
    expect(panel?.pages.at(-1)).toEqual({ id: (result as { pageId: string }).pageId, url: 'http://localhost:5173/docs' });
    expect(panel?.active).toBe((result as { pageId: string }).pageId);
    expect(wantsAddressFocus((result as { pageId: string }).pageId)).toBe(false);
    expect(layoutNow().root).toBe(before.root);
    expect(layoutNow().activeGroupId).toBe(before.activeGroupId);
  });

  it('панели не было — создаётся; уже открытая — opened: false', () => {
    expect(openPageInPanel(KEY, ROOM, 'http://localhost:3000/', { focus: false })).toMatchObject({ ok: true, opened: true });
    expect(panelNow(ROOM)).toMatchObject({ open: true, pages: [{ url: 'http://localhost:3000/' }] });
    expect(openPageInPanel(KEY, ROOM, 'http://localhost:3001/', { focus: false })).toMatchObject({ ok: true, opened: false });
    expect(panelNow(ROOM)?.pages).toHaveLength(2);
  });

  it('focus: true и пустой адрес — адресная строка новой страницы просит фокус', () => {
    const result = openPageInPanel(KEY, CHAT, '', { focus: true });
    expect(result.ok).toBe(true);
    expect(wantsAddressFocus((result as { pageId: string }).pageId)).toBe(true);
    const other = openPageInPanel(KEY, CHAT, 'http://localhost:3000/', { focus: true });
    expect(wantsAddressFocus((other as { pageId: string }).pageId)).toBe(false);
  });

  it('адрес идёт в раскладку как у вкладки: пароль из ссылки убирается, не http(s) — bad-url', () => {
    const ok = openPageInPanel(KEY, CHAT, 'http://user:secret@localhost:5173/app', { focus: false });
    expect(panelNow()?.pages.find((page) => page.id === (ok as { pageId: string }).pageId)?.url).toBe('http://localhost:5173/app');
    for (const bad of ['javascript:alert(1)', 'file:///etc/hosts', 'localhost:5173', 'not a url']) {
      expect(openPageInPanel(KEY, CHAT, bad, { focus: false }), bad).toEqual({ ok: false, reason: 'bad-url' });
    }
    expect(panelNow()?.pages).toHaveLength(1);
  });

  it('в панели пять страниц — limit, раскладка и тост предела; раскладки работы нет — no-work', () => {
    for (let i = 0; i < PANEL_LIMITS.pages; i += 1) openPageInPanel(KEY, CHAT, `http://localhost:${3000 + i}/`, { focus: false });
    const before = layoutNow();
    expect(openPageInPanel(KEY, CHAT, 'http://localhost:4000/', { focus: false })).toEqual({ ok: false, reason: 'limit' });
    expect(layoutNow()).toBe(before);
    expect(toast).toHaveBeenCalledWith('No more than 5 pages in a browser panel');
    expect(openPageInPanel('/tmp/other w', CHAT, 'http://localhost:3000/', { focus: false })).toEqual({ ok: false, reason: 'no-work' });
  });
});

describe('moveTabToPanel — «Move to browser of…»', () => {
  it('адрес и размер переезжают в новую активную страницу панели, вкладка закрыта и в стек ⌘⇧T не попала', () => {
    expect(moveTabToPanel(KEY, 'browser:aaaaaa', CHAT)).toBeNull();
    const panel = panelNow();
    expect(panel?.open).toBe(true);
    expect(panel?.pages).toEqual([
      { id: panel?.active, url: 'http://localhost:5173/app', viewport: { preset: 'mobile-m', rotated: false, dpr: 2 } },
    ]);
    expect(findTab(layoutNow(), 'browser:aaaaaa')).toBeNull();
    expect(layoutNow().closedTabs.map((tab) => tab.id)).not.toContain('browser:aaaaaa');
    expect(groups(layoutNow())[0]?.tabs.map((tab) => tab.id)).toEqual(['terminal:s-01']);
  });

  it('в панели пять страниц — вкладка остаётся на месте, тост предела', () => {
    for (let i = 0; i < PANEL_LIMITS.pages; i += 1) openPageInPanel(KEY, ROOM, `http://localhost:${3000 + i}/`, { focus: false });
    const before = layoutNow();
    expect(moveTabToPanel(KEY, 'browser:aaaaaa', ROOM)).toBe('too-many-pages');
    expect(layoutNow()).toBe(before);
    expect(toast).toHaveBeenCalledWith('No more than 5 pages in a browser panel');
  });

  it('вкладка не браузера или её нет — ничего не меняется', () => {
    const before = layoutNow();
    expect(moveTabToPanel(KEY, 'terminal:s-01', CHAT)).toBe('not-found');
    expect(moveTabToPanel(KEY, 'browser:nope', CHAT)).toBe('not-found');
    expect(layoutNow()).toBe(before);
  });
});

describe('openAgentPage — browser_open агента, повтор страницы (спека браузера 5.1, 5.2)', () => {
  it('адрес без #фрагмента уже открыт — новая не открывается, найденная активна, закрытая панель открыта', () => {
    const first = openAgentPage(KEY, CHAT, 'http://localhost:5173/app');
    expect(first).toMatchObject({ ok: true, opened: true, reused: false });
    openPageInPanel(KEY, CHAT, 'http://localhost:3000/', { focus: false });
    closePanel(KEY, CHAT);
    const before = layoutNow();
    const again = openAgentPage(KEY, CHAT, 'http://localhost:5173/app#section');
    expect(again).toEqual({ ok: true, pageId: (first as { pageId: string }).pageId, opened: true, reused: true });
    expect(panelNow()).toMatchObject({ open: true, active: (first as { pageId: string }).pageId });
    expect(panelNow()?.pages).toHaveLength(2);
    expect(layoutNow().root).toBe(before.root);
    expect(layoutNow().activeGroupId).toBe(before.activeGroupId);
  });

  it('другой путь или запрос — новая страница; повтор ищется только в панели этого хозяина', () => {
    openAgentPage(KEY, CHAT, 'http://localhost:5173/app');
    expect(openAgentPage(KEY, CHAT, 'http://localhost:5173/app?x=1')).toMatchObject({ ok: true, reused: false });
    expect(openAgentPage(KEY, ROOM, 'http://localhost:5173/app')).toMatchObject({ ok: true, reused: false });
    expect(panelNow()?.pages).toHaveLength(2);
  });

  it('повтор работает и на полной панели, а шестая новая страница — limit', () => {
    for (let i = 0; i < PANEL_LIMITS.pages; i += 1) openAgentPage(KEY, CHAT, `http://localhost:${3000 + i}/`);
    expect(openAgentPage(KEY, CHAT, 'http://localhost:3002/')).toMatchObject({ ok: true, reused: true });
    expect(openAgentPage(KEY, CHAT, 'http://localhost:4000/')).toEqual({ ok: false, reason: 'limit' });
  });

  it('работа не прочитана — no-work; не http(s) — bad-url', () => {
    expect(openAgentPage('/tmp/other', CHAT, 'http://localhost:5173/')).toEqual({ ok: false, reason: 'no-work' });
    expect(openAgentPage(KEY, CHAT, 'file:///etc/hosts')).toEqual({ ok: false, reason: 'bad-url' });
  });
});

describe('openLinkInPanel — клик человека по ссылке в ленте хозяина', () => {
  it('закрытая или новая панель открывается со страницей; тот же адрес — переиспользуется; вкладки не трогаются', () => {
    const before = layoutNow();
    openLinkInPanel(KEY, CHAT, 'https://example.com/pr');
    expect(panelNow()).toMatchObject({ open: true, pages: [{ url: 'https://example.com/pr' }] });
    closePanel(KEY, CHAT);
    openLinkInPanel(KEY, CHAT, 'https://example.com/pr#files');
    expect(panelNow()).toMatchObject({ open: true });
    expect(panelNow()?.pages).toHaveLength(1);
    expect(layoutNow().root).toBe(before.root);
    expect(layoutNow().activeGroupId).toBe(before.activeGroupId);
  });

  it('шестая новая страница — тост предела, раскладка прежняя; повтор адреса на полной панели работает', () => {
    for (let i = 0; i < PANEL_LIMITS.pages; i += 1) openLinkInPanel(KEY, CHAT, `https://example.com/${i}`);
    vi.mocked(toast).mockClear();
    openLinkInPanel(KEY, CHAT, 'https://example.com/2');
    expect(toast).not.toHaveBeenCalled();
    openLinkInPanel(KEY, CHAT, 'https://example.com/new');
    expect(toast).toHaveBeenCalledTimes(1);
    expect(panelNow()?.pages).toHaveLength(PANEL_LIMITS.pages);
  });
});

describe('handleAgentOpenTab — ответ окна на browser:agent-open-tab', () => {
  const event = (url: string, owner: BrowserOwner = CHAT, workKey = KEY) => ({ requestId: 'r1', workKey, url, sessionId: 's-01', session: 'S01', owner });

  it('страница встала: id, reused и mounted (панель на экране — есть запись в runtime)', () => {
    const first = handleAgentOpenTab(event('http://localhost:5173/'));
    expect(first).toMatchObject({ reused: false, mounted: false });
    usePanelRuntime.getState().mountHost(panelRuntimeKey(KEY, CHAT), false);
    const again = handleAgentOpenTab(event('http://localhost:5173/#x'));
    expect(again).toEqual({ tabId: (first as { tabId: string }).tabId, reused: true, mounted: true });
    usePanelRuntime.getState().unmountHost(panelRuntimeKey(KEY, CHAT));
  });

  it('предел страниц — limit, работа неизвестна — no_work', () => {
    for (let i = 0; i < PANEL_LIMITS.pages; i += 1) handleAgentOpenTab(event(`http://localhost:${3000 + i}/`));
    expect(handleAgentOpenTab(event('http://localhost:4000/'))).toEqual({ error: 'limit' });
    expect(handleAgentOpenTab(event('http://localhost:4000/', CHAT, '/tmp/other'))).toEqual({ error: 'no_work' });
  });
});

describe('browser_close — закрытие страницы агента через browser:agent-open-tab (closePage)', () => {
  const event = (url: string) => ({ requestId: 'r1', workKey: KEY, url, sessionId: 's-01', session: 'S01', owner: CHAT });
  const close = (pageId: string, owner: BrowserOwner = CHAT, workKey = KEY) => handleAgentOpenTab({ ...event(''), workKey, owner, closePage: pageId });

  it('страница агента помечена openedBy; страница человека («+», ссылка ленты) — нет', () => {
    const agent = handleAgentOpenTab(event('http://localhost:5173/')) as { tabId: string };
    addBlankPage(KEY, CHAT);
    openLinkInPanel(KEY, CHAT, 'http://localhost:5199/');
    const pages = panelNow()?.pages ?? [];
    expect(pages.find((page) => page.id === agent.tabId)?.openedBy).toBe('agent');
    expect(pages.filter((page) => page.id !== agent.tabId).every((page) => page.openedBy === undefined)).toBe(true);
  });

  it('закрывает свою страницу: активная переходит к соседу, фокус и активная вкладка не меняются', () => {
    const first = handleAgentOpenTab(event('http://localhost:5173/')) as { tabId: string };
    const second = handleAgentOpenTab(event('http://localhost:5174/')) as { tabId: string };
    expect(panelNow()?.active).toBe(second.tabId);
    const before = layoutNow();
    expect(close(second.tabId)).toEqual({ closed: true });
    expect(panelNow()?.pages.map((page) => page.id)).toEqual([first.tabId]);
    expect(panelNow()?.active).toBe(first.tabId);
    expect(layoutNow().activeGroupId).toBe(before.activeGroupId);
    expect(layoutNow().root).toEqual(before.root);
  });

  it('последняя страница уносит панель вместе с шириной', () => {
    const only = handleAgentOpenTab(event('http://localhost:5173/')) as { tabId: string };
    expect(close(only.tabId)).toEqual({ closed: true });
    expect(panelNow()).toBeUndefined();
  });

  it('страница человека — not_agent и остаётся; старая раскладка без поля читается как страница человека', () => {
    addBlankPage(KEY, CHAT);
    const human = panelNow()?.pages[0]?.id ?? '';
    expect(close(human)).toEqual({ error: 'not_agent' });
    expect(panelNow()?.pages.map((page) => page.id)).toEqual([human]);
  });

  it('нет такой страницы — no_page, неизвестная работа — no_work', () => {
    handleAgentOpenTab(event('http://localhost:5173/'));
    expect(close('bp-nope')).toEqual({ error: 'no_page' });
    expect(close('bp-nope', CHAT, '/tmp/other')).toEqual({ error: 'no_work' });
  });

  it('освободившееся место позволяет открыть шестую страницу', () => {
    const ids = Array.from({ length: PANEL_LIMITS.pages }, (_, i) => (handleAgentOpenTab(event(`http://localhost:${3000 + i}/`)) as { tabId: string }).tabId);
    expect(handleAgentOpenTab(event('http://localhost:4000/'))).toEqual({ error: 'limit' });
    close(ids[0] ?? '');
    expect(handleAgentOpenTab(event('http://localhost:4000/'))).toMatchObject({ reused: false });
  });
});

describe('тост агента «Show» (спека браузера 5.1, 5.2)', () => {
  const event = (url: string, owner: BrowserOwner = CHAT) => ({ requestId: 'r1', workKey: KEY, url, sessionId: 's-01', session: 'S02', owner });
  const lastToast = (): [string, { action: { label: string; onClick: () => void } }] =>
    vi.mocked(toast).mock.calls.at(-1) as unknown as [string, { action: { label: string; onClick: () => void } }];

  it('вид хозяина на экране — тоста нет', () => {
    usePanelRuntime.getState().mountHost(panelRuntimeKey(KEY, CHAT), false);
    handleAgentOpenTab(event('http://localhost:5173/app'));
    expect(toast).not.toHaveBeenCalled();
    usePanelRuntime.getState().unmountHost(panelRuntimeKey(KEY, CHAT));
  });

  it('вида нет — тост «S02 opened localhost:5173» с кнопкой «Show»; открытие ничего не переключает', () => {
    const before = layoutNow();
    handleAgentOpenTab(event('http://localhost:5173/app?x=1'));
    const [message, options] = lastToast();
    expect(message).toBe('S02 opened localhost:5173');
    expect(options.action.label).toBe('Show');
    expect(layoutNow().activeGroupId).toBe(before.activeGroupId);
    expect(findTab(layoutNow(), 'browser:aaaaaa')).not.toBeNull();
  });

  it('«Show» делает работу активной, вкладку хозяина — активной в группе, панель открытой, страницу — активной', () => {
    const first = handleAgentOpenTab(event('http://localhost:5173/')) as { tabId: string };
    const firstToast = lastToast();
    handleAgentOpenTab(event('http://localhost:5174/'));
    closePanel(KEY, CHAT);
    useLayoutStore.setState({ activeWorkKey: '/tmp/other' });
    firstToast[1].action.onClick();
    expect(useLayoutStore.getState().activeWorkKey).toBe(KEY);
    expect(panelNow()?.open).toBe(true);
    expect(panelNow()?.active).toBe(first.tabId);
    expect(findTab(layoutNow(), 'terminal:s-01')?.group.activeTabId).toBe('terminal:s-01');
  });

  it('агент освежает панель: usedAt растёт на просьбе агента', () => {
    usePanelRuntime.setState({ usedAt: {} });
    handleAgentOpenTab(event('http://localhost:5173/'));
    expect(usePanelRuntime.getState().usedAt[panelRuntimeKey(KEY, CHAT)]).toBeGreaterThan(0);
  });
});

describe('agentOpenedPage — агент открыл страницу на пути страниц сервиса', () => {
  /** Панель CHAT с двумя страницами: активна первая, панель закрыта; адрес второй — с путём и параметрами. */
  function withPanel(): void {
    let layout = baseLayout();
    layout = addPanelPage(layout, CHAT, { id: 'bp-aaaaaa', url: 'http://localhost:3000/' }).layout;
    layout = addPanelPage(layout, CHAT, { id: 'bp-bbbbbb', url: 'http://localhost:5173/app?x=1' }).layout;
    setLayout(setPanelOpen(activatePanelPage(layout, CHAT, 'bp-aaaaaa'), CHAT, false));
  }

  afterEach(() => usePanelRuntime.getState().unmountHost(panelRuntimeKey(KEY, CHAT)));

  it('страница активна, панель открыта; вид хозяина не на экране — тост с действием «Show»', () => {
    withPanel();
    const before = layoutNow();
    agentOpenedPage(KEY, 'bp-bbbbbb', 'S01');
    expect(panelNow()).toMatchObject({ open: true, active: 'bp-bbbbbb' });
    expect(layoutNow().activeGroupId).toBe(before.activeGroupId);
    expect(layoutNow().root).toEqual(before.root);
    expect(toast).toHaveBeenCalledTimes(1);
    const [text, options] = vi.mocked(toast).mock.calls[0] as unknown as [string, { action: { label: string; onClick: () => void } }];
    expect(text).toBe('S01 opened localhost:5173');
    expect(options.action.label).toBe('Show');
  });

  it('вид хозяина на экране — тоста нет', () => {
    withPanel();
    usePanelRuntime.getState().mountHost(panelRuntimeKey(KEY, CHAT), false);
    agentOpenedPage(KEY, 'bp-bbbbbb', 'S01');
    expect(panelNow()).toMatchObject({ open: true, active: 'bp-bbbbbb' });
    expect(toast).not.toHaveBeenCalled();
  });

  it('неизвестная страница и неизвестная работа — ничего', () => {
    withPanel();
    const before = layoutNow();
    agentOpenedPage(KEY, 'bp-nope00', 'S01');
    agentOpenedPage('/tmp/other', 'bp-bbbbbb', 'S01');
    expect(layoutNow()).toBe(before);
    expect(toast).not.toHaveBeenCalled();
  });
});

describe('путь страниц сервиса — команды панели уходят в main', () => {
  let bridge: FakeBridge;
  let pageOpen: ReturnType<typeof vi.fn<(workKey: string, ownerKey: string, page: { id: string; url: string; viewport?: unknown }) => Promise<HumanResult>>>;
  let pageClose: ReturnType<typeof vi.fn<(workKey: string, pageId: string) => Promise<HumanResult>>>;
  let panelPaused: ReturnType<typeof vi.fn<(workKey: string, ownerKey: string, paused: boolean) => Promise<void>>>;

  /** Ждём, пока отработают цепочки промисов команд (макрозадача идёт после всех микрозадач). */
  const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
  const lastPage = (): { id: string; url: string; viewport?: unknown } => pageOpen.mock.calls.at(-1)?.[2] as { id: string; url: string; viewport?: unknown };
  /** Панель CHAT с `count` страницами, открытая. */
  function withPages(count: number): string[] {
    let layout = baseLayout();
    const ids: string[] = [];
    for (let i = 0; i < count; i += 1) {
      const id = `bp-pg${i}00`;
      ids.push(id);
      layout = addPanelPage(layout, CHAT, { id, url: `http://localhost:${3000 + i}/` }).layout;
    }
    setLayout(layout);
    return ids;
  }

  beforeEach(() => {
    bridge = createFakeBridge();
    pageOpen = vi.fn(async () => ({ ok: true }) as HumanResult);
    pageClose = vi.fn(async () => ({ ok: true }) as HumanResult);
    panelPaused = vi.fn(async () => {});
    bridge.browser.pageOpen = pageOpen;
    bridge.browser.pageClose = pageClose;
    bridge.browser.panelPaused = panelPaused;
    setServicePath(bridge);
  });

  afterEach(() => {
    setServicePath(null);
    wantedPages.clear();
    vi.restoreAllMocks();
  });

  it('togglePanel без панели: pageOpen с пустым адресом и id окна, раскладка прежняя, id в wantedPages, адресная строка просит фокус', async () => {
    const before = layoutNow();
    togglePanel(KEY, CHAT);
    expect(pageOpen).toHaveBeenCalledTimes(1);
    expect(pageOpen).toHaveBeenCalledWith(KEY, 'session:s-01', { id: expect.stringMatching(/^bp-/) as string, url: '' });
    const id = lastPage().id;
    expect(layoutNow()).toBe(before);
    expect(wantedPages.has(id)).toBe(true);
    expect(wantsAddressFocus(id)).toBe(true);
    await flush();
    expect(wantedPages.has(id)).toBe(true);
  });

  it('togglePanel с панелью: pageOpen не зван, open переключён; раскладки работы нет — ничего', () => {
    withPages(1);
    togglePanel(KEY, CHAT);
    expect(pageOpen).not.toHaveBeenCalled();
    expect(panelNow()?.open).toBe(false);
    togglePanel(KEY, CHAT);
    expect(panelNow()?.open).toBe(true);
    togglePanel('/tmp/other', CHAT);
    expect(pageOpen).not.toHaveBeenCalled();
    expect(useLayoutStore.getState().pending['/tmp/other']).toBeUndefined();
  });

  it('addBlankPage: pageOpen зван с пустым адресом; при пяти страницах — тост, pageOpen не зван; раскладки нет — ничего', () => {
    withPages(1);
    const before = layoutNow();
    addBlankPage(KEY, CHAT);
    expect(pageOpen).toHaveBeenCalledWith(KEY, 'session:s-01', { id: expect.stringMatching(/^bp-/) as string, url: '' });
    expect(wantsAddressFocus(lastPage().id)).toBe(true);
    expect(layoutNow()).toBe(before);
    addBlankPage('/tmp/other', CHAT);
    expect(pageOpen).toHaveBeenCalledTimes(1);
    withPages(PANEL_LIMITS.pages);
    addBlankPage(KEY, CHAT);
    expect(pageOpen).toHaveBeenCalledTimes(1);
    expect(toast).toHaveBeenCalledWith('No more than 5 pages in a browser panel');
  });

  it('openPageInPanel: годный адрес идёт после layoutUrl, ответ ok с pageId и opened, раскладка прежняя', () => {
    const before = layoutNow();
    const result = openPageInPanel(KEY, CHAT, 'http://user:secret@localhost:5173/app', { focus: false });
    expect(result).toEqual({ ok: true, pageId: lastPage().id, opened: true });
    expect(pageOpen).toHaveBeenCalledWith(KEY, 'session:s-01', { id: lastPage().id, url: 'http://localhost:5173/app' });
    expect(layoutNow()).toBe(before);
    expect(wantedPages.has(lastPage().id)).toBe(true);
    expect(wantsAddressFocus(lastPage().id)).toBe(false);
  });

  it('openPageInPanel: открытая панель — opened: false; focus и пустой адрес — адресная строка просит фокус', () => {
    withPages(1);
    expect(openPageInPanel(KEY, CHAT, 'http://localhost:3999/', { focus: false })).toMatchObject({ ok: true, opened: false });
    const blank = openPageInPanel(KEY, CHAT, '', { focus: true }) as { pageId: string };
    expect(wantsAddressFocus(blank.pageId)).toBe(true);
    expect(pageOpen).toHaveBeenLastCalledWith(KEY, 'session:s-01', { id: blank.pageId, url: '' });
  });

  it('openPageInPanel: негодный адрес — bad-url без вызова; раскладки нет — no-work; пять страниц — limit и тост без вызова', () => {
    expect(openPageInPanel(KEY, CHAT, 'javascript:alert(1)', { focus: false })).toEqual({ ok: false, reason: 'bad-url' });
    expect(openPageInPanel('/tmp/other', CHAT, 'http://localhost:3000/', { focus: false })).toEqual({ ok: false, reason: 'no-work' });
    expect(pageOpen).not.toHaveBeenCalled();
    withPages(PANEL_LIMITS.pages);
    expect(openPageInPanel(KEY, CHAT, 'http://localhost:4000/', { focus: false })).toEqual({ ok: false, reason: 'limit' });
    expect(pageOpen).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledWith('No more than 5 pages in a browser panel');
  });

  it('отказ main (limit): тост, id убран из wantedPages и просьба фокуса снята', async () => {
    pageOpen.mockResolvedValueOnce({ ok: false, reason: 'limit' });
    togglePanel(KEY, CHAT);
    const id = lastPage().id;
    await flush();
    expect(toast).toHaveBeenCalledWith('No more than 5 pages in a browser panel');
    expect(wantedPages.has(id)).toBe(false);
    expect(wantsAddressFocus(id)).toBe(false);
  });

  it('иной отказ main и отказ вызова: id убран, тоста предела нет, console.warn', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    pageOpen.mockResolvedValueOnce({ ok: false, reason: 'bad-url' });
    togglePanel(KEY, CHAT);
    const first = lastPage().id;
    await flush();
    expect(wantedPages.has(first)).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    pageOpen.mockRejectedValueOnce(new Error('ipc down'));
    addBlankPage(KEY, CHAT);
    const second = lastPage().id;
    await flush();
    expect(wantedPages.has(second)).toBe(false);
    expect(wantsAddressFocus(second)).toBe(false);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(toast).not.toHaveBeenCalled();
  });

  it('openLinkInPanel с адресом уже открытой страницы: pageOpen не зван, страница активна, панель открыта', () => {
    const ids = withPages(2);
    setLayout(setPanelOpen(activatePanelPage(layoutNow(), CHAT, ids[0] as string), CHAT, false));
    openLinkInPanel(KEY, CHAT, 'http://localhost:3001/#part');
    expect(pageOpen).not.toHaveBeenCalled();
    expect(panelNow()).toMatchObject({ open: true, active: ids[1] });
  });

  it('openLinkInPanel с новым адресом открывает страницу через main', () => {
    openLinkInPanel(KEY, CHAT, 'https://example.com/pr');
    expect(pageOpen).toHaveBeenCalledWith(KEY, 'session:s-01', { id: lastPage().id, url: 'https://example.com/pr' });
  });

  it('closePage: pageClose зван, раскладка прежняя; ответ ok — страница уходит только со снимком', async () => {
    const ids = withPages(2);
    const before = layoutNow();
    closePage(KEY, CHAT, ids[0] as string);
    expect(pageClose).toHaveBeenCalledWith(KEY, ids[0]);
    await flush();
    expect(layoutNow()).toBe(before);
  });

  it('closePage: ответ unknown — страница убрана из раскладки прежней операцией', async () => {
    const ids = withPages(2);
    pageClose.mockResolvedValueOnce({ ok: false, reason: 'unknown' });
    closePage(KEY, CHAT, ids[0] as string);
    expect(panelNow()?.pages).toHaveLength(2);
    await flush();
    expect(panelNow()?.pages.map((page) => page.id)).toEqual([ids[1]]);
  });

  it('closePage: иной отказ main страницу не трогает, отказ вызова — console.warn', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const ids = withPages(2);
    pageClose.mockResolvedValueOnce({ ok: false, reason: 'limit' });
    closePage(KEY, CHAT, ids[0] as string);
    await flush();
    expect(panelNow()?.pages).toHaveLength(2);
    pageClose.mockRejectedValueOnce(new Error('ipc down'));
    closePage(KEY, CHAT, ids[0] as string);
    await flush();
    expect(panelNow()?.pages).toHaveLength(2);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('pausePanel: panelPaused зван с ключом хозяина, раскладка прежняя; отказ вызова — console.warn', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    withPages(1);
    const before = layoutNow();
    pausePanel(KEY, CHAT, true);
    expect(panelPaused).toHaveBeenCalledWith(KEY, 'session:s-01', true);
    expect(layoutNow()).toBe(before);
    panelPaused.mockRejectedValueOnce(new Error('ipc down'));
    pausePanel(KEY, CHAT, false);
    await flush();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('moveTabToPanel: pageOpen с адресом и viewport вкладки; ответ ok — вкладки нет и в стеке закрытых её нет', async () => {
    expect(moveTabToPanel(KEY, 'browser:aaaaaa', CHAT)).toBeNull();
    expect(pageOpen).toHaveBeenCalledWith(KEY, 'session:s-01', {
      id: expect.stringMatching(/^bp-/) as string,
      url: 'http://localhost:5173/app',
      viewport: { preset: 'mobile-m', rotated: false, dpr: 2 },
    });
    expect(findTab(layoutNow(), 'browser:aaaaaa')).not.toBeNull();
    await flush();
    expect(findTab(layoutNow(), 'browser:aaaaaa')).toBeNull();
    expect(layoutNow().closedTabs.map((tab) => tab.id)).not.toContain('browser:aaaaaa');
    expect(panelNow()).toBeUndefined();
  });

  it('moveTabToPanel: вкладка без viewport уходит без этого поля', () => {
    setLayout(openTab(emptyLayout(), { kind: 'browser', id: 'browser:bbbbbb', url: 'http://localhost:1/' }, 'active'));
    moveTabToPanel(KEY, 'browser:bbbbbb', CHAT);
    expect(lastPage()).toEqual({ id: lastPage().id, url: 'http://localhost:1/' });
  });

  it('moveTabToPanel: ответ ok: false — вкладка на месте', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    pageOpen.mockResolvedValueOnce({ ok: false, reason: 'limit' });
    expect(moveTabToPanel(KEY, 'browser:aaaaaa', CHAT)).toBeNull();
    await flush();
    expect(findTab(layoutNow(), 'browser:aaaaaa')).not.toBeNull();
  });

  it('moveTabToPanel: пять страниц — too-many-pages без вызова; вкладки нет или она не браузерная — not-found', () => {
    expect(moveTabToPanel(KEY, 'terminal:s-01', CHAT)).toBe('not-found');
    expect(moveTabToPanel(KEY, 'browser:nope', CHAT)).toBe('not-found');
    expect(moveTabToPanel('/tmp/other', 'browser:aaaaaa', CHAT)).toBe('not-found');
    withPages(PANEL_LIMITS.pages);
    expect(moveTabToPanel(KEY, 'browser:aaaaaa', CHAT)).toBe('too-many-pages');
    expect(pageOpen).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledWith('No more than 5 pages in a browser panel');
    expect(findTab(layoutNow(), 'browser:aaaaaa')).not.toBeNull();
  });
});

describe('без пути страниц сервиса команды панели main не зовут', () => {
  it('ни одна функция не зовёт pageOpen, pageClose и panelPaused', () => {
    const bridge = createFakeBridge();
    const pageOpen = vi.fn(async () => ({ ok: true }) as HumanResult);
    const pageClose = vi.fn(async () => ({ ok: true }) as HumanResult);
    const panelPaused = vi.fn(async () => {});
    bridge.browser.pageOpen = pageOpen;
    bridge.browser.pageClose = pageClose;
    bridge.browser.panelPaused = panelPaused;
    togglePanel(KEY, CHAT);
    addBlankPage(KEY, CHAT);
    const pageId = panelNow()?.pages[0]?.id as string;
    openPageInPanel(KEY, CHAT, 'http://localhost:3000/', { focus: false });
    openLinkInPanel(KEY, CHAT, 'http://localhost:3001/');
    moveTabToPanel(KEY, 'browser:aaaaaa', CHAT);
    closePage(KEY, CHAT, pageId);
    pausePanel(KEY, CHAT, true);
    expect(pageOpen).not.toHaveBeenCalled();
    expect(pageClose).not.toHaveBeenCalled();
    expect(panelPaused).not.toHaveBeenCalled();
    expect(panelNow()?.paused).toBe(true);
  });
});
