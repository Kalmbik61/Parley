/**
 * Правила панели браузера, общие для main и окна: пределы, ключи хозяев, id страниц, разбор панелей раскладки и
 * адреса. Лежат в `shared/`, потому что main не импортирует из `renderer/`.
 */

import { isViewportSpec, type ViewportSpec } from './browser-devtools.js';
import type { BrowserOwner, BrowserPanelPage, BrowserPanelSpec } from './layout-types.js';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Панели браузера хозяев (спека браузера 3.10, 4.11, 8): страниц не больше пяти; ширина от 320 px до 70 % вида хозяина,
 * по умолчанию 400 (на виде в 720 px чату остаётся 320); виду остаётся не меньше `minView` (240), поэтому вид уже
 * `narrowBelow` = `minWidth` + `minView` (560 px) — панель встаёт поверх него целиком.
 */
export const PANEL_LIMITS: { pages: 5; minWidth: 320; defaultWidth: 400; maxShare: 0.7; narrowBelow: 560; minView: 240 } = {
  pages: 5,
  minWidth: 320,
  defaultWidth: 400,
  maxShare: 0.7,
  narrowBelow: 560,
  minView: 240,
};

/** Страница, с которой агент работал или которую человек смотрел за это время, не выгружается (Р6); от неё же считается «агент работает» у хозяина. */
export const PAGE_LEASE_MS = 600_000;

export function randomHex(length: number, random: () => number): string {
  let out = '';
  for (let i = 0; i < length; i += 1) out += Math.floor(random() * 16).toString(16);
  return out;
}

/**
 * `bp-<6 hex>` — страница панели браузера (спека браузера 3.10). Ключ записей `browser/store.ts`, журнала и меток
 * общий с вкладками браузера на всё окно, поэтому id случайный, а не `<хозяин>:<номер>`: `s-01` есть в каждой работе.
 */
export function panelPageId(random: () => number = Math.random): string {
  return `bp-${randomHex(6, random)}`;
}

/** Ключ хозяина панели в `WorkLayout.panels`: `session:<id>` или `room:<id>` (та же строка, что `targetKey` цели «To»). */
export function ownerKey(owner: BrowserOwner): string {
  return owner.kind === 'session' ? `session:${owner.sessionId}` : `room:${owner.roomId}`;
}

/** Хозяин по ключу панели; не ключ (чужая запись на диске) — `null`. */
export function ownerOfKey(key: string): BrowserOwner | null {
  if (key.startsWith('session:') && key.length > 'session:'.length) return { kind: 'session', sessionId: key.slice('session:'.length) };
  if (key.startsWith('room:') && key.length > 'room:'.length) return { kind: 'room', roomId: key.slice('room:'.length) };
  return null;
}

/** Размер вкладки браузера: новый объект только из полей своего вида; мусор — null, то есть Fit. */
export function parseViewport(value: unknown): ViewportSpec | null {
  if (!isViewportSpec(value)) return null;
  return 'preset' in value
    ? { preset: value.preset, rotated: value.rotated, dpr: value.dpr }
    : { width: value.width, height: value.height, mobile: value.mobile, dpr: value.dpr };
}

/**
 * Страница панели: новый объект из полей своего вида. Мусор в размере — Fit; страница без id или адреса пропускается
 * (`parseBrowserPanel`): панель — удобство, раскладку из-за неё не бракуем (в отличие от вкладок).
 */
export function parseBrowserPanelPage(value: unknown): BrowserPanelPage | null {
  if (!isRecord(value) || typeof value.id !== 'string' || value.id === '' || typeof value.url !== 'string') return null;
  const viewport = parseViewport(value.viewport);
  return { id: value.id, url: value.url, ...(viewport === null ? {} : { viewport }), ...(value.openedBy === 'agent' ? { openedBy: 'agent' as const } : {}) };
}

/**
 * Панель хозяина: не больше `PANEL_LIMITS.pages` страниц, id страниц не повторяются на всю раскладку (`seen` общий: id —
 * ключ записей окна, дубль склеил бы две страницы); ширина — не меньше 320; активная страница есть среди страниц, иначе
 * первая. Без страниц панели нет, открытой без страниц она не бывает. Не панель — `null`.
 */
export function parseBrowserPanel(value: unknown, seen: Set<string>): BrowserPanelSpec | null {
  if (!isRecord(value) || !Array.isArray(value.pages)) return null;
  const pages: BrowserPanelPage[] = [];
  for (const item of value.pages) {
    const page = parseBrowserPanelPage(item);
    if (page === null || seen.has(page.id) || pages.length >= PANEL_LIMITS.pages) continue;
    seen.add(page.id);
    pages.push(page);
  }
  if (pages.length === 0) return null;
  const width =
    typeof value.width === 'number' && Number.isFinite(value.width)
      ? Math.max(value.width, PANEL_LIMITS.minWidth)
      : PANEL_LIMITS.defaultWidth;
  const active = pages.find((page) => page.id === value.active)?.id ?? pages[0]?.id ?? null;
  return { open: value.open === true, width, pages, active, ...(value.paused === true ? { paused: true } : {}) };
}

/** Панели хозяев: чужой ключ и мусорная запись пропускаются; ни одной панели — `null` (поля в раскладке не будет). */
export function parseBrowserPanels(value: unknown): Record<string, BrowserPanelSpec> | null {
  if (!isRecord(value)) return null;
  const seen = new Set<string>();
  const panels: Record<string, BrowserPanelSpec> = {};
  for (const [key, item] of Object.entries(value)) {
    if (ownerOfKey(key) === null) continue;
    const panel = parseBrowserPanel(item, seen);
    if (panel !== null) panels[key] = panel;
  }
  return Object.keys(panels).length === 0 ? null : panels;
}

/**
 * Адрес для раскладки (9.2a, спека 12.1): http(s) без user:pass@; иначе null — раскладка его не
 * сохраняет. Пароль из адреса в layouts.json не пишется. Без учётных данных адрес идёт как есть:
 * `href` дописал бы `/` к `http://localhost:5173`, и раскладка разошлась бы с введённым.
 */
export function layoutUrl(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username === '' && parsed.password === '') return url;
  parsed.username = '';
  parsed.password = '';
  return parsed.href;
}

/** Адрес без #фрагмента: по нему `browser_open` узнаёт уже открытую страницу (спека браузера 5.1). */
export function withoutFragment(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.hash = '';
    return parsed.href;
  } catch {
    return url;
  }
}
