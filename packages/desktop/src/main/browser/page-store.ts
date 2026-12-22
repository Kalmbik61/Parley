/**
 * Хранилище страниц панелей браузера в main: `<дом Parley>/desktop/browser-pages.json` (план 2026-12-11, задача 1.2,
 * решения Р4 и Р7). Здесь список страниц каждого хозяина (сессии или комнаты), пауза агентов панели и счётчик id
 * агента `tN` каждой работы.
 *
 * Писатель один — main, поэтому правда — копия в памяти: файл читается один раз при открытии, чтение синхронное и
 * отдаёт копии, изменение меняет память сразу и ставит запись всего файла в очередь (`atomic-file.ts`).
 *
 * Пока своего файла нет, страницы и паузы один раз переезжают из раскладок окна (`layouts.json`). Есть свой файл, даже
 * битый, — раскладки не читаются; битый читается как пустой и лежит нетронутым до первого изменения.
 */

import { readFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { parleyHome } from '@parley/core';
import type { ViewportSpec } from '../../shared/browser-devtools.js';
import { layoutUrl, ownerKey, ownerOfKey, PANEL_LIMITS, panelPageId, parseBrowserPanels, parseViewport, withoutFragment } from '../../shared/browser-panels.js';
import type { BrowserOwner } from '../../shared/layout-types.js';
import { createFileQueue, writeAtomic } from '../atomic-file.js';

export interface StoredPage {
  /** `bp-…`, один на весь файл. */
  id: string;
  /** `tN`, счёт на работу, не переиспользуется. */
  agentId: string;
  /** Без учётных данных; `''` — пустая страница. */
  url: string;
  viewport?: ViewportSpec;
  openedBy?: 'agent';
  /** Последний размер показанной области (Р7). */
  size?: { width: number; height: number };
}

export interface StoredPanel {
  paused: boolean;
  pages: StoredPage[];
}

export type AddPageResult = { ok: true; page: StoredPage } | { ok: false; reason: 'limit' | 'bad-id' | 'bad-url' };

export interface PageStore {
  /** Панели работы по ключу хозяина; работы нет — пустой объект. Отдаёт копии. */
  panels(workKey: string): Record<string, StoredPanel>;
  /** Страница по id и её хозяин; нет — `null`. */
  page(workKey: string, pageId: string): { owner: BrowserOwner; page: StoredPage } | null;
  /** Страница панели с тем же адресом без #фрагмента (пустые не считаются); нет — `null`. */
  sameUrl(workKey: string, owner: BrowserOwner, url: string): StoredPage | null;
  add(workKey: string, owner: BrowserOwner, page: { id?: string; url: string; viewport?: ViewportSpec; openedBy?: 'agent' }): AddPageResult;
  /** `false` — такой страницы нет. Последняя страница уносит панель вместе с паузой. */
  remove(workKey: string, pageId: string): boolean;
  /** `viewport: null` снимает размер. `false` — страницы нет или адрес не годится. */
  patch(workKey: string, pageId: string, patch: { url?: string; viewport?: ViewportSpec | null; size?: { width: number; height: number } }): boolean;
  /** Панели нет — ничего не делает, как `setPanelPaused` окна. */
  setPaused(workKey: string, owner: BrowserOwner, paused: boolean): void;
  /** Уходят и страницы панели, и источники, открытые в ней владельцем. Отложенный набор остаётся. */
  dropPanel(workKey: string, owner: BrowserOwner): void;
  /**
   * Общий браузер по ссылке `linkId`: страницы и источники панели одной записью уходят в запас, где их не видит никто.
   * Повтор с тем же id ничего не меняет; другой id убирает нынешние страницы и источники, запас остаётся прежним.
   */
  shelve(workKey: string, owner: BrowserOwner, linkId: string): void;
  /** Конец общего браузера: нынешние страницы и источники панели одной записью заменяются запасом. Без запаса — ничего. */
  unshelve(workKey: string, owner: BrowserOwner): void;
  /** Ссылка, под чей браузер панель отдана; обычная панель — `null`. */
  sharedLink(workKey: string, owner: BrowserOwner): string | null;
  /**
   * Панель сессии, бывшей гостевой: один раз на хозяина одной записью убирает страницы и источники, оставленные гостем.
   * `false` — уже сделано, ничего не меняется.
   */
  forgetGuest(workKey: string, owner: BrowserOwner): boolean;
  /** `forgetGuest` для этой панели уже был. */
  guestForgotten(workKey: string, owner: BrowserOwner): boolean;
  /** Источники, которые владелец сам открыл в панели (G51, S1): живут и без страниц, до `dropPanel`. */
  origins(workKey: string, owner: BrowserOwner): string[];
  /** `false` — такой уже есть или это не источник http(s). Помнятся последние 64. */
  addOrigin(workKey: string, owner: BrowserOwner, origin: string): boolean;
  removeWork(workKey: string): void;
  retainWorks(workKeys: string[]): void;
  /**
   * Слушатель зовётся с ключом работы синхронно после каждого изменения, которое хранилище сохраняет (`retainWorks` — по
   * разу на каждую убранную работу). Ничего не изменилось — вызова нет. Возвращает отписку.
   */
  onChange(listener: (workKey: string) => void): () => void;
  /** Все поставленные записи файла завершены. */
  flushed(): Promise<void>;
}

export interface OpenPageStoreOptions {
  file: string;
  layoutsFile: string;
  random?: () => number;
  /** Подставной `rename` для тестов записи, как у `layout-store.ts`. */
  rename?: typeof rename;
  onWriteError?(error: unknown): void;
}

/** Запись работы; панели без страниц не бывает, а счётчик живёт и без панелей. */
interface Work {
  counter: number;
  panels: Map<string, StoredPanel>;
  /** Источники владельца по ключу хозяина. */
  origins: Map<string, string[]>;
  /** Отложенные наборы по ключу хозяина: панель отдана под общий браузер ссылки `link`. */
  shelved: Map<string, Shelf>;
  /** Ключи хозяев, у панелей которых вкладки бывшего гостя уже убраны. */
  forgotten: Set<string>;
}

interface Shelf {
  link: string;
  panel?: StoredPanel | undefined;
  origins?: string[] | undefined;
}

const MAX_ORIGINS = 64;

const isOrigin = (value: unknown): value is string => {
  if (typeof value !== 'string' || !/^https?:/.test(value)) return false;
  try {
    return new URL(value).origin === value;
  } catch {
    return false;
  }
};

function parseOrigins(value: unknown): Map<string, string[]> {
  const origins = new Map<string, string[]>();
  for (const [key, list] of Object.entries(isRecord(value) ? value : {})) {
    if (ownerOfKey(key) === null || !Array.isArray(list)) continue;
    const kept = [...new Set(list.filter(isOrigin))].slice(-MAX_ORIGINS);
    if (kept.length > 0) origins.set(key, kept);
  }
  return origins;
}

/** `Map`, а не объект: ключ работы `"__proto__"` на объекте пропал бы (см. `layout-store.ts`). */
type Works = Map<string, Work>;

const PAGE_ID = /^bp-[0-9a-f]{6}$/;
const AGENT_ID = /^t([1-9]\d*)$/;

export function desktopPagesPath(home: string = parleyHome()): string {
  return path.join(home, 'desktop', 'browser-pages.json');
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Адрес для файла: пустой или http(s) без user:pass@; `null` — не годится. */
const storedUrl = (url: string): string | null => (url === '' ? '' : layoutUrl(url));

function parseSize(value: unknown): { width: number; height: number } | null {
  if (!isRecord(value)) return null;
  const { width, height } = value;
  const side = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0;
  return side(width) && side(height) ? { width, height } : null;
}

/** Номер из `agentId` записи; нет или чужого вида — 0. */
function agentNumber(page: unknown): number {
  if (!isRecord(page) || typeof page.agentId !== 'string') return 0;
  const number = Number(AGENT_ID.exec(page.agentId)?.[1] ?? 0);
  return Number.isSafeInteger(number) ? number : 0;
}

/**
 * Страница с диска без `agentId`: новый объект из своих полей. Негодный адрес становится пустым: страница, её id и
 * пауза панели из-за него не пропадают.
 */
function parsePage(value: unknown): Omit<StoredPage, 'agentId'> | null {
  if (!isRecord(value) || typeof value.id !== 'string' || value.id === '' || typeof value.url !== 'string') return null;
  const viewport = parseViewport(value.viewport);
  const size = parseSize(value.size);
  return {
    id: value.id,
    url: storedUrl(value.url) ?? '',
    ...(viewport === null ? {} : { viewport }),
    ...(value.openedBy === 'agent' ? { openedBy: 'agent' as const } : {}),
    ...(size === null ? {} : { size }),
  };
}

/**
 * Работа из панелей своего файла или раскладки окна (у тех нет `agentId` — номера выдаются по порядку). `seen` — id
 * страниц всего файла. Чужой ключ хозяина, страница без id, повтор id и лишние сверх предела пропускаются.
 */
function parseWork(rawCounter: unknown, rawPanels: unknown, seen: Set<string>): Work {
  const entries = Object.entries(isRecord(rawPanels) ? rawPanels : {}).map(([key, panel]) => ({
    key,
    paused: isRecord(panel) && panel.paused === true,
    pages: isRecord(panel) && Array.isArray(panel.pages) ? (panel.pages as unknown[]) : [],
  }));
  // Счётчик не меньше любого записанного номера, у пропущенных страниц тоже: номер не выдаётся второй раз.
  let counter = entries
    .flatMap((entry) => entry.pages)
    .reduce<number>((max, page) => Math.max(max, agentNumber(page)), typeof rawCounter === 'number' && Number.isSafeInteger(rawCounter) && rawCounter > 0 ? rawCounter : 0);
  const used = new Set<number>();
  const panels = new Map<string, StoredPanel>();
  for (const { key, paused, pages: rawPages } of entries) {
    if (ownerOfKey(key) === null) continue;
    const pages: StoredPage[] = [];
    for (const raw of rawPages) {
      const page = parsePage(raw);
      if (page === null || seen.has(page.id) || pages.length >= PANEL_LIMITS.pages) continue;
      seen.add(page.id);
      let number = agentNumber(raw);
      if (number === 0 || used.has(number)) number = ++counter;
      used.add(number);
      const { id, ...rest } = page;
      pages.push({ id, agentId: `t${number}`, ...rest });
    }
    if (pages.length > 0) panels.set(key, { paused, pages });
  }
  return { counter, panels, origins: new Map(), shelved: new Map(), forgotten: new Set() };
}

/** `works` файла нужной версии; другая версия и битый JSON — ни одной работы. */
function worksOf(text: string, version: number): Array<[string, unknown]> {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return [];
  }
  return isRecord(data) && data.version === version && isRecord(data.works) ? Object.entries(data.works) : [];
}

function parseStoreFile(text: string): Works {
  const seen = new Set<string>();
  const works: Works = new Map();
  for (const [key, work] of worksOf(text, 1)) {
    if (!isRecord(work)) continue;
    const parsed = parseWork(work.counter, work.panels, seen);
    const shelves = Object.entries(isRecord(work.shelved) ? work.shelved : {}).flatMap(([owner, shelf]) =>
      ownerOfKey(owner) !== null && isRecord(shelf) && typeof shelf.link === 'string' && shelf.link !== '' ? [{ owner, link: shelf.link, shelf }] : [],
    );
    // Запас читается тем же разбором: его id страниц и номера `tN` тоже заняты.
    const aside = parseWork(parsed.counter, Object.fromEntries(shelves.map(({ owner, shelf }) => [owner, shelf.panel])), seen);
    const origins = parseOrigins(Object.fromEntries(shelves.map(({ owner, shelf }) => [owner, shelf.origins])));
    works.set(key, {
      ...parsed,
      counter: aside.counter,
      origins: parseOrigins(work.origins),
      forgotten: new Set(Array.isArray(work.forgotten) ? work.forgotten.filter((owner): owner is string => typeof owner === 'string' && ownerOfKey(owner) !== null) : []),
      shelved: new Map(shelves.map(({ owner, link }) => [owner, { link, panel: aside.panels.get(owner), origins: origins.get(owner) }])),
    });
  }
  return works;
}

/** Страницы и паузы из раскладок окна (`layouts.json`, версия 2). */
function importLayouts(text: string): Works {
  const seen = new Set<string>();
  const works: Works = new Map();
  for (const [key, layout] of worksOf(text, 2)) {
    const panels = isRecord(layout) ? parseBrowserPanels(layout.panels) : null;
    if (panels !== null) works.set(key, parseWork(0, panels, seen));
  }
  return works;
}

const panelData = ({ paused, pages }: StoredPanel): object => ({ ...(paused ? { paused: true } : {}), pages });

function serialize(works: Works): string {
  const data = {
    version: 1,
    imported: true,
    works: Object.fromEntries(
      [...works].map(([workKey, work]) => [
        workKey,
        {
          counter: work.counter,
          panels: Object.fromEntries([...work.panels].map(([key, panel]) => [key, panelData(panel)])),
          ...(work.origins.size === 0 ? {} : { origins: Object.fromEntries(work.origins) }),
          ...(work.forgotten.size === 0 ? {} : { forgotten: [...work.forgotten] }),
          ...(work.shelved.size === 0
            ? {}
            : { shelved: Object.fromEntries([...work.shelved].map(([key, { link, panel, origins }]) => [key, { link, panel: panel && panelData(panel), origins }])) }),
        },
      ]),
    ),
  };
  return `${JSON.stringify(data, null, 2)}\n`;
}

/**
 * Нет файла — `null`. Прочая ошибка чтения идёт наверх: принять непрочитанный файл за пустой значило бы затереть
 * страницы и паузы первой же записью.
 */
async function readIfExists(file: string): Promise<string | null> {
  try {
    return await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export async function openPageStore(options: OpenPageStoreOptions): Promise<PageStore> {
  const own = await readIfExists(options.file);
  const works = own === null ? importLayouts((await readIfExists(options.layoutsFile)) ?? '') : parseStoreFile(own);

  const enqueue = createFileQueue();
  let written: Promise<void> = Promise.resolve();
  function save(): void {
    // Снимок берётся сейчас; очередь пишет снимки по порядку, поэтому последним ложится самый свежий.
    const text = serialize(works);
    written = enqueue(() => writeAtomic(options.file, text, options.rename)).catch((error: unknown) => options.onWriteError?.(error));
  }

  const listeners = new Set<(workKey: string) => void>();
  /** Изменение работ: запись в файл и весть о каждой из них. Сбой слушателя изменение не отменяет и другим не мешает. */
  function commit(...workKeys: string[]): void {
    save();
    for (const workKey of workKeys) {
      for (const listener of [...listeners]) {
        try {
          listener(workKey);
        } catch (error) {
          console.warn('[parley] page store listener failed', error);
        }
      }
    }
  }

  /** Страницы всего файла, отложенные тоже: id страницы один на все работы. */
  const taken = (pageId: string): boolean =>
    [...works.values()].some((work) =>
      [...work.panels.values(), ...[...work.shelved.values()].map((shelf) => shelf.panel)].some((panel) => panel?.pages.some((page) => page.id === pageId) === true),
    );

  function workOf(workKey: string): Work {
    const work = works.get(workKey) ?? { counter: 0, panels: new Map<string, StoredPanel>(), origins: new Map<string, string[]>(), shelved: new Map<string, Shelf>(), forgotten: new Set<string>() };
    works.set(workKey, work);
    return work;
  }

  const panelOf = (workKey: string, owner: BrowserOwner): StoredPanel | undefined => works.get(workKey)?.panels.get(ownerKey(owner));

  function find(workKey: string, pageId: string): { key: string; owner: BrowserOwner; panel: StoredPanel; index: number; page: StoredPage } | null {
    for (const [key, panel] of works.get(workKey)?.panels ?? []) {
      const index = panel.pages.findIndex((candidate) => candidate.id === pageId);
      const page = panel.pages[index];
      const owner = ownerOfKey(key);
      if (page !== undefined && owner !== null) return { key, owner, panel, index, page };
    }
    return null;
  }

  // Своего файла не было — он пишется до того, как хранилище кто-то получит: второй запуск уже не импортирует.
  if (own === null) {
    save();
    await written;
  }

  return {
    panels: (workKey) => Object.fromEntries([...(works.get(workKey)?.panels ?? [])].map(([key, panel]) => [key, structuredClone(panel)])),

    page(workKey, pageId) {
      const found = find(workKey, pageId);
      return found === null ? null : { owner: found.owner, page: structuredClone(found.page) };
    },

    sameUrl(workKey, owner, url) {
      const safe = layoutUrl(url);
      if (safe === null) return null;
      const same = panelOf(workKey, owner)?.pages.find((page) => page.url !== '' && withoutFragment(page.url) === withoutFragment(safe));
      return same === undefined ? null : structuredClone(same);
    },

    add(workKey, owner, input) {
      const url = storedUrl(input.url);
      if (url === null) return { ok: false, reason: 'bad-url' };
      if (input.id !== undefined && (!PAGE_ID.test(input.id) || taken(input.id))) return { ok: false, reason: 'bad-id' };
      const panel = panelOf(workKey, owner);
      if ((panel?.pages.length ?? 0) >= PANEL_LIMITS.pages) return { ok: false, reason: 'limit' };

      let id = input.id ?? panelPageId(options.random);
      while (input.id === undefined && taken(id)) id = panelPageId(options.random);
      const work = workOf(workKey);
      work.counter += 1;
      const viewport = parseViewport(input.viewport);
      const page: StoredPage = {
        id,
        agentId: `t${work.counter}`,
        url,
        ...(viewport === null ? {} : { viewport }),
        ...(input.openedBy === 'agent' ? { openedBy: 'agent' as const } : {}),
      };
      if (panel === undefined) work.panels.set(ownerKey(owner), { paused: false, pages: [page] });
      else panel.pages.push(page);
      commit(workKey);
      return { ok: true, page: structuredClone(page) };
    },

    remove(workKey, pageId) {
      const found = find(workKey, pageId);
      if (found === null) return false;
      found.panel.pages.splice(found.index, 1);
      if (found.panel.pages.length === 0) works.get(workKey)?.panels.delete(found.key);
      commit(workKey);
      return true;
    },

    patch(workKey, pageId, patch) {
      const found = find(workKey, pageId);
      if (found === null) return false;
      const url = patch.url === undefined ? found.page.url : storedUrl(patch.url);
      if (url === null) return false;
      const next: StoredPage = { ...found.page, url };
      if (patch.viewport !== undefined) {
        const viewport = parseViewport(patch.viewport);
        if (viewport === null) delete next.viewport;
        else next.viewport = viewport;
      }
      const size = parseSize(patch.size);
      if (size !== null) next.size = size;
      // Окно сообщает адрес и размер на каждый переход: то же самое файл не переписывает.
      if (!isDeepStrictEqual(next, found.page)) {
        found.panel.pages[found.index] = next;
        commit(workKey);
      }
      return true;
    },

    setPaused(workKey, owner, paused) {
      const panel = panelOf(workKey, owner);
      if (panel === undefined || panel.paused === paused) return;
      panel.paused = paused;
      commit(workKey);
    },

    dropPanel(workKey, owner) {
      const work = works.get(workKey);
      const key = ownerKey(owner);
      const panel = work?.panels.delete(key) === true;
      if (work?.origins.delete(key) === true || panel) commit(workKey);
    },

    shelve(workKey, owner, linkId) {
      const key = ownerKey(owner);
      const work = workOf(workKey);
      const shelf = work.shelved.get(key);
      if (shelf?.link === linkId) return;
      if (shelf === undefined) work.shelved.set(key, { link: linkId, panel: work.panels.get(key), origins: work.origins.get(key) });
      else shelf.link = linkId;
      work.panels.delete(key);
      work.origins.delete(key);
      commit(workKey);
    },

    unshelve(workKey, owner) {
      const key = ownerKey(owner);
      const work = works.get(workKey);
      const shelf = work?.shelved.get(key);
      if (work === undefined || shelf === undefined) return;
      work.shelved.delete(key);
      work.panels.delete(key);
      work.origins.delete(key);
      if (shelf.panel !== undefined) work.panels.set(key, shelf.panel);
      if (shelf.origins !== undefined) work.origins.set(key, shelf.origins);
      commit(workKey);
    },

    sharedLink: (workKey, owner) => works.get(workKey)?.shelved.get(ownerKey(owner))?.link ?? null,

    forgetGuest(workKey, owner) {
      const key = ownerKey(owner);
      const work = workOf(workKey);
      if (work.forgotten.has(key)) return false;
      work.forgotten.add(key);
      work.panels.delete(key);
      work.origins.delete(key);
      commit(workKey);
      return true;
    },

    guestForgotten: (workKey, owner) => works.get(workKey)?.forgotten.has(ownerKey(owner)) === true,

    origins: (workKey, owner) => [...(works.get(workKey)?.origins.get(ownerKey(owner)) ?? [])],

    addOrigin(workKey, owner, origin) {
      const key = ownerKey(owner);
      const known = works.get(workKey)?.origins.get(key) ?? [];
      if (!isOrigin(origin) || known.includes(origin)) return false;
      workOf(workKey).origins.set(key, [...known, origin].slice(-MAX_ORIGINS));
      commit(workKey);
      return true;
    },

    removeWork(workKey) {
      if (works.delete(workKey)) commit(workKey);
    },

    retainWorks(workKeys) {
      const keep = new Set(workKeys);
      const gone = [...works.keys()].filter((key) => !keep.has(key));
      for (const key of gone) works.delete(key);
      if (gone.length > 0) commit(...gone);
    },

    onChange(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },

    flushed: () => written,
  };
}
