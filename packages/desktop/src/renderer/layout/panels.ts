/**
 * Панели браузера хозяев в раскладке работы (спека браузера 3.10, 4.11; этап B2, часть 1). Чистые функции над
 * `WorkLayout`, как `layout/tree.ts`: новая раскладка или та же ссылка, если менять нечего; отказ предела страниц —
 * `OpResult` с ошибкой, а не исключение.
 *
 * Панель — это `WorkLayout.panels[ownerKey(owner)]`. Её создаёт первая добавленная страница (панели без страниц нет),
 * уносит последняя закрытая; закрытая вкладка хозяина панель не трогает, исчезнувший хозяин — стирает (`prunePanels`).
 *
 * Здесь же панель плана сессии (`WorkLayout.planPanels`): она делит место с браузером, поэтому всякая операция, открывающая
 * одну из двух, закрывает другую.
 * Разбор с диска — в `tree.ts#parseWorkLayout` рядом с разбором вкладок.
 */

import type { ViewportSpec } from '../../shared/browser-devtools.js';
import type { ServicePanelInfo } from '../../shared/browser-types.js';
import type { BrowserOwner, BrowserPanelPage, BrowserPanelSpec, WorkLayout } from '../../shared/layout-types.js';
import { ownerKey, ownerOfKey } from './ids.js';
import { PANEL_LIMITS, type OpResult } from './tree.js';

/** Поля страницы без id: адрес и размер; размер `null` — снять поле (Fit), как у вкладки (`TabPatch`). */
export type PanelPagePatch = { url?: string; viewport?: ViewportSpec | null };

export function panelOf(layout: WorkLayout, owner: BrowserOwner): BrowserPanelSpec | undefined {
  return layout.panels?.[ownerKey(owner)];
}

function withPanel(layout: WorkLayout, owner: BrowserOwner, panel: BrowserPanelSpec): WorkLayout {
  return { ...layout, panels: { ...layout.panels, [ownerKey(owner)]: panel } };
}

/** Хозяин панели, в которой стоит страница `pageId` (id страниц уникальны на всё окно); такой страницы нет — `null`. */
export function ownerOfPage(layout: WorkLayout, pageId: string): BrowserOwner | null {
  for (const [key, panel] of Object.entries(layout.panels ?? {})) {
    if (panel.pages.some((page) => page.id === pageId)) return ownerOfKey(key);
  }
  return null;
}

/** Браузер хозяина открывается — план той же сессии прячется; у комнаты плана нет. */
function hidePlan(layout: WorkLayout, owner: BrowserOwner): WorkLayout {
  if (owner.kind !== 'session') return layout;
  const plan = layout.planPanels?.[owner.sessionId];
  if (plan?.open !== true) return layout;
  return { ...layout, planPanels: { ...layout.planPanels, [owner.sessionId]: { ...plan, open: false } } };
}

/** Раскладка с этими панелями; ни одной — без поля `panels`, раскладка снова как до панелей. */
function withPanels(layout: WorkLayout, entries: Array<[string, BrowserPanelSpec]>): WorkLayout {
  if (entries.length > 0) return { ...layout, panels: Object.fromEntries(entries) };
  const next = { ...layout };
  delete next.panels;
  return next;
}

/**
 * Страница в панель хозяина, активная; панель создаётся и открывается (так видит человек и страницу агента, и свою
 * новую). Пять страниц уже есть — `too-many-pages`, раскладка прежняя. Id страницы выбирает вызывающий (`panelPageId`).
 */
export function addPanelPage(layout: WorkLayout, owner: BrowserOwner, page: BrowserPanelPage): OpResult {
  const panel = panelOf(layout, owner);
  if ((panel?.pages.length ?? 0) >= PANEL_LIMITS.pages) return { layout, error: 'too-many-pages' };
  const next: BrowserPanelSpec = {
    open: true,
    width: panel?.width ?? PANEL_LIMITS.defaultWidth,
    pages: [...(panel?.pages ?? []), page],
    active: page.id,
  };
  return { layout: hidePlan(withPanel(layout, owner, next), owner), error: null };
}

/** Показать или спрятать панель; страницы остаются. Панели нет или страниц нет (открывать нечего) — та же раскладка. */
export function setPanelOpen(layout: WorkLayout, owner: BrowserOwner, open: boolean): WorkLayout {
  const panel = panelOf(layout, owner);
  if (panel === undefined || panel.open === open || (open && panel.pages.length === 0)) return layout;
  const next = withPanel(layout, owner, { ...panel, open });
  return open ? hidePlan(next, owner) : next;
}

/** Поставить агентов панели на паузу или снять её; поле снимается целиком. Панели нет или состояние то же — та же раскладка. */
export function setPanelPaused(layout: WorkLayout, owner: BrowserOwner, paused: boolean): WorkLayout {
  const panel = panelOf(layout, owner);
  if (panel === undefined || (panel.paused === true) === paused) return layout;
  if (paused) return withPanel(layout, owner, { ...panel, paused: true });
  const rest = { ...panel };
  delete rest.paused;
  return withPanel(layout, owner, rest);
}

/**
 * Закрыть страницу. Активной становится сосед — справа, иначе слева, как у вкладок. Последняя страница уносит панель:
 * закрывать в ней нечего, а ширина без страниц ничего не стоит.
 */
export function closePanelPage(layout: WorkLayout, owner: BrowserOwner, pageId: string): WorkLayout {
  const panel = panelOf(layout, owner);
  const index = panel?.pages.findIndex((page) => page.id === pageId) ?? -1;
  if (panel === undefined || index === -1) return layout;
  const pages = panel.pages.filter((page) => page.id !== pageId);
  if (pages.length === 0) return withPanels(layout, Object.entries(layout.panels ?? {}).filter(([key]) => key !== ownerKey(owner)));
  const neighbor = pages[index] ?? pages[index - 1];
  const active = panel.active === pageId ? (neighbor?.id ?? null) : panel.active;
  return withPanel(layout, owner, { ...panel, pages, active });
}

export function activatePanelPage(layout: WorkLayout, owner: BrowserOwner, pageId: string): WorkLayout {
  const panel = panelOf(layout, owner);
  if (panel === undefined || panel.active === pageId || !panel.pages.some((page) => page.id === pageId)) return layout;
  return withPanel(layout, owner, { ...panel, active: pageId });
}

/** Адрес и размер страницы; адрес не изменился — та же раскладка (поверхность пишет адрес на каждый переход). */
export function updatePanelPage(layout: WorkLayout, owner: BrowserOwner, pageId: string, patch: PanelPagePatch): WorkLayout {
  const panel = panelOf(layout, owner);
  const index = panel?.pages.findIndex((page) => page.id === pageId) ?? -1;
  const current = panel?.pages[index];
  if (panel === undefined || current === undefined) return layout;
  if (patch.viewport === undefined && (patch.url === undefined || patch.url === current.url)) return layout;
  const next: BrowserPanelPage = { ...current, url: patch.url ?? current.url };
  if (patch.viewport === null) delete next.viewport;
  else if (patch.viewport !== undefined) next.viewport = patch.viewport;
  return withPanel(layout, owner, { ...panel, pages: panel.pages.map((page) => (page.id === pageId ? next : page)) });
}

/** Ширина панели, не меньше 320; верхний предел (70 % вида) — дело вида: ему известна его ширина. */
export function setPanelWidth(layout: WorkLayout, owner: BrowserOwner, width: number): WorkLayout {
  const panel = panelOf(layout, owner);
  if (panel === undefined || !Number.isFinite(width)) return layout;
  const next = Math.max(Math.round(width), PANEL_LIMITS.minWidth);
  return next === panel.width ? layout : withPanel(layout, owner, { ...panel, width: next });
}

/** Показать или спрятать план сессии; показ прячет её браузер, страницы остаются. */
export function setPlanOpen(layout: WorkLayout, sessionId: string, open: boolean): WorkLayout {
  const plan = layout.planPanels?.[sessionId];
  if ((plan?.open === true) === open) return layout;
  const base = open ? setPanelOpen(layout, { kind: 'session', sessionId }, false) : layout;
  return { ...base, planPanels: { ...base.planPanels, [sessionId]: { width: plan?.width ?? PANEL_LIMITS.defaultWidth, open } } };
}

/** Ширина панели плана — по тем же правилам, что у браузерной (`setPanelWidth`). */
export function setPlanWidth(layout: WorkLayout, sessionId: string, width: number): WorkLayout {
  const plan = layout.planPanels?.[sessionId];
  if (plan === undefined || !Number.isFinite(width)) return layout;
  const next = Math.max(Math.round(width), PANEL_LIMITS.minWidth);
  return next === plan.width ? layout : { ...layout, planPanels: { ...layout.planPanels, [sessionId]: { ...plan, width: next } } };
}

function prunePlans(layout: WorkLayout, alive: (owner: BrowserOwner) => boolean): WorkLayout {
  const plans = layout.planPanels;
  if (plans === undefined) return layout;
  const kept = Object.entries(plans).filter(([sessionId]) => alive({ kind: 'session', sessionId }));
  if (kept.length === Object.keys(plans).length) return layout;
  if (kept.length > 0) return { ...layout, planPanels: Object.fromEntries(kept) };
  const next = { ...layout };
  delete next.planPanels;
  return next;
}

/** Панели хозяев, которых больше нет (сессию удалили, комнату удалили или убрали в архив), уходят вместе со страницами; с ними — планы. */
export function prunePanels(source: WorkLayout, alive: (owner: BrowserOwner) => boolean): WorkLayout {
  const layout = prunePlans(source, alive);
  const panels = layout.panels;
  if (panels === undefined) return layout;
  const kept = Object.entries(panels).filter(([key]) => {
    const owner = ownerOfKey(key);
    return owner !== null && alive(owner);
  });
  return kept.length === Object.keys(panels).length ? layout : withPanels(layout, kept);
}

/** Страница панели из снимка main: `{ id, url }`, `viewport` и `openedBy` — только когда они есть; `agentId` в раскладку не идёт. */
function pageOfSnapshot(info: ServicePanelInfo['pages'][number]): BrowserPanelPage {
  const page: BrowserPanelPage = { id: info.id, url: info.url };
  if (info.viewport !== undefined) page.viewport = info.viewport;
  if (info.openedBy !== undefined) page.openedBy = info.openedBy;
  return page;
}

/**
 * Активная страница панели, которая уже была в раскладке: новая страница из `wanted` (последняя в порядке снимка) —
 * она; иначе прежняя активная, если осталась; иначе сосед исчезнувшей по прежнему порядку (следующая из оставшихся,
 * нет такой — ближайшая из стоявших до неё); прежних не осталось — первая страница снимка.
 */
function activeOfKnownPanel(previous: BrowserPanelSpec, pages: BrowserPanelPage[], newWanted: BrowserPanelPage | undefined): string | null {
  if (newWanted !== undefined) return newWanted.id;
  const kept = new Set(pages.map((page) => page.id));
  if (previous.active !== null && kept.has(previous.active)) return previous.active;
  const index = previous.pages.findIndex((page) => page.id === previous.active);
  if (index !== -1) {
    for (let i = index + 1; i < previous.pages.length; i += 1) {
      const id = previous.pages[i]?.id;
      if (id !== undefined && kept.has(id)) return id;
    }
    for (let i = index - 1; i >= 0; i -= 1) {
      const id = previous.pages[i]?.id;
      if (id !== undefined && kept.has(id)) return id;
    }
  }
  return pages[0]?.id ?? null;
}

function samePanel(a: BrowserPanelSpec, b: BrowserPanelSpec): boolean {
  if (a.open !== b.open || a.width !== b.width || a.active !== b.active || (a.paused === true) !== (b.paused === true)) return false;
  if (a.pages.length !== b.pages.length) return false;
  return a.pages.every((page, i) => {
    const other = b.pages[i];
    return (
      other !== undefined &&
      page.id === other.id &&
      page.url === other.url &&
      page.openedBy === other.openedBy &&
      JSON.stringify(page.viewport) === JSON.stringify(other.viewport)
    );
  });
}

/**
 * Панели работы по снимку main (страницы сервиса): список страниц, их адреса, размеры и пауза — как в снимке;
 * `open`, `width` и `active` остаются окну. `wanted` — id страниц, которые открывает само окно.
 * Ничего не изменилось — та же ссылка (стор раскладки пишет на диск на каждую новую).
 */
export function withServicePanels(layout: WorkLayout, panels: Record<string, ServicePanelInfo>, wanted: ReadonlySet<string> = new Set()): WorkLayout {
  const previous = layout.panels ?? {};
  const entries: Array<[string, BrowserPanelSpec]> = [];
  // Только панели, которые этот снимок открыл: прочая рассылка (адреса, пауза) план не трогает.
  const opened: BrowserOwner[] = [];
  for (const [key, info] of Object.entries(panels)) {
    const owner = ownerOfKey(key);
    if (owner === null || info.pages.length === 0) continue;
    const pages = info.pages.map(pageOfSnapshot);
    const before = previous[key];
    const knownIds = new Set(before?.pages.map((page) => page.id));
    const wantedPages = pages.filter((page) => wanted.has(page.id) && (before === undefined || !knownIds.has(page.id)));
    const newWanted = wantedPages[wantedPages.length - 1];
    const next: BrowserPanelSpec =
      before === undefined
        ? { open: true, width: PANEL_LIMITS.defaultWidth, pages, active: newWanted?.id ?? pages[0]?.id ?? null }
        : { open: newWanted !== undefined ? true : before.open, width: before.width, pages, active: activeOfKnownPanel(before, pages, newWanted) };
    if (info.paused) next.paused = true;
    if (before === undefined || newWanted !== undefined) opened.push(owner);
    entries.push([key, next]);
  }
  const unchanged = entries.length === Object.keys(previous).length && entries.every(([key, panel]) => previous[key] !== undefined && samePanel(previous[key], panel));
  if (unchanged) return layout;
  return opened.reduce(hidePlan, withPanels(layout, entries));
}
