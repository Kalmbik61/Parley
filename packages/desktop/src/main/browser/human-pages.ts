/**
 * Действия человека на страницах сервиса (план 2026-12-11-browser-service-pages, задача 2.1c): открыть и закрыть
 * страницу, переходы и размер, показ в панели, пауза и закрытие панели. Каналы окна — задача 2.1d.
 *
 * Мимо исполнителя операций агента: время и отметку агента (`touch`, `finished`) эти действия не трогают и заметок агенту не
 * пишут. Пара `user:pass@` из адреса остаётся в памяти `basic-auth.ts`: в хранилище и в `loadURL` идёт адрес без неё.
 */
import type { WebContents } from 'electron';
import { splitUrlCredentials, type BasicCredentials } from '../../shared/basic-auth.js';
import type { ViewportSpec } from '../../shared/browser-devtools.js';
import { ownerKey } from '../../shared/browser-panels.js';
import type { HumanResult, PageCommand } from '../../shared/browser-types.js';
import type { BrowserOwner } from '../../shared/layout-types.js';
import { AgentOpError } from './agent-errors.js';
import type { PageRestart } from './agent-ops.js';
import type { PageRecord } from './agent-pages.js';
import { originOf, type BasicAuth } from './basic-auth.js';
import type { Emulation } from './emulation.js';
import type { PageStore } from './page-store.js';
import { pageSize, type ServicePages } from './service-pages.js';

export interface HumanPages {
  /** Новая страница в панели хозяина; id выбирает окно. `url: ''` — пустая страница. Гостя не создаёт. */
  open(workKey: string, owner: BrowserOwner, page: { id: string; url: string; viewport?: ViewportSpec }): HumanResult;
  /** Закрывает любую страницу, и открытую агентом. */
  close(workKey: string, pageId: string): HumanResult;
  command(workKey: string, pageId: string, command: PageCommand): Promise<HumanResult>;
  /** Окно показывает страницу в области этого размера: гость поднимается, если его нет. */
  present(workKey: string, pageId: string, size: { width: number; height: number }): Promise<HumanResult>;
  unpresent(workKey: string, pageId: string): void;
  busy(workKey: string, pageId: string, busy: boolean): void;
  panelPaused(workKey: string, owner: BrowserOwner, paused: boolean): void;
  panelDrop(workKey: string, owner: BrowserOwner): void;
}

const OK: HumanResult = { ok: true };
const UNKNOWN: HumanResult = { ok: false, reason: 'unknown' };
const BAD_URL: HumanResult = { ok: false, reason: 'bad-url' };

const notLoaded = (error: unknown): HumanResult => ({ ok: false, reason: 'not-loaded', message: error instanceof Error ? error.message : String(error) });

/** Адрес без пары, его origin и пара из него; не http(s) — `null`. */
function targetOf(raw: string): { url: string; origin: string; credentials: BasicCredentials | null } | null {
  const { url, credentials } = splitUrlCredentials(raw);
  const origin = originOf(url);
  return origin === null ? null : { url, origin, credentials };
}

export function createHumanPages(deps: {
  store: Pick<PageStore, 'panels' | 'page' | 'add' | 'remove' | 'patch' | 'setPaused' | 'dropPanel'>;
  pages: Pick<ServicePages, 'record' | 'ensureLive' | 'live' | 'documentless' | 'setShown' | 'setHumanBusy' | 'resize' | 'prune'>;
  basicAuth: Pick<BasicAuth, 'remember' | 'holdForPage' | 'dropPage'>;
  emulation: Pick<Emulation, 'set'>;
}): HumanPages {
  const { store, pages, basicAuth, emulation } = deps;

  /** Гость странице. Отказ реестра (упала, без адреса, нет места) — ответ человеку, а не исключение. */
  async function revive(record: PageRecord, restart?: PageRestart): Promise<HumanResult> {
    try {
      // Свой сигнал, его никто не обрывает: срок загрузки держит реестр.
      await pages.ensureLive(record, new AbortController().signal, restart);
      return OK;
    } catch (error) {
      if (!(error instanceof AgentOpError)) throw error;
      return notLoaded(error);
    }
  }

  /** Новая вкладка: ни адреса, ни гостя. Поднимать нечего — гостя ей даст первый переход. */
  const emptyTab = (record: PageRecord): boolean => pages.live(record) === null && store.page(record.workKey, record.pageId)?.page.url === '';

  /** Загрузку не ждём: её исход человек видит в состоянии страницы (лента). */
  const load = (guest: WebContents, url: string): void => void guest.loadURL(url).catch(() => undefined);

  async function navigate(record: PageRecord, raw: string): Promise<HumanResult> {
    const target = targetOf(raw);
    if (target === null) return BAD_URL;
    const ready = await revive(record, 'blank');
    if (!ready.ok) return ready;
    const guest = pages.live(record);
    // Пока ждали гостя, страницу закрыли или выгрузили.
    if (guest === null) return { ok: false, reason: 'not-loaded' };
    if (target.credentials !== null) basicAuth.remember(guest.id, target.origin, target.credentials);
    load(guest, target.url);
    return OK;
  }

  async function reload(record: PageRecord): Promise<HumanResult> {
    if (emptyTab(record)) return OK;
    const guest = pages.live(record);
    if (guest === null || guest.isCrashed()) return revive(record, 'address');
    if (pages.documentless?.(record) !== true) guest.reload();
    // Гость без документа (переход не начался или стал скачиванием): `reload` перезагрузил бы пустую страницу, а
    // оживление может счесть такого гостя годным. Поэтому адрес страницы грузится заново; нет адреса — грузить нечего.
    else if (record.lastUrl !== '') load(guest, record.lastUrl);
    return OK;
  }

  async function setViewport(record: PageRecord, viewport: ViewportSpec | null): Promise<HumanResult> {
    store.patch(record.workKey, record.pageId, { viewport });
    const guest = pages.live(record);
    const stored = store.page(record.workKey, record.pageId);
    // Странице без гостя размер достанется из хранилища при оживлении.
    if (guest === null || stored === null) return OK;
    const size = pageSize(stored.page);
    try {
      await emulation.set(guest.id, viewport, size);
    } catch (error) {
      return notLoaded(error);
    }
    pages.resize(record, size);
    return OK;
  }

  return {
    open(workKey, owner, page) {
      const target = page.url === '' ? null : targetOf(page.url);
      if (page.url !== '' && target === null) return BAD_URL;
      const added = store.add(workKey, owner, {
        id: page.id,
        url: target?.url ?? '',
        ...(page.viewport === undefined ? {} : { viewport: page.viewport }),
      });
      if (!added.ok) return { ok: false, reason: added.reason };
      // Гостя ещё нет: пара ждёт страницу, реестр отдаст её новому гостю до загрузки адреса.
      if (target !== null && target.credentials !== null) basicAuth.holdForPage(page.id, target.origin, target.credentials);
      return OK;
    },
    close(workKey, pageId) {
      if (!store.remove(workKey, pageId)) return UNKNOWN;
      basicAuth.dropPage(pageId);
      pages.prune();
      return OK;
    },
    async command(workKey, pageId, command) {
      const record = pages.record(workKey, pageId);
      if (record === null) return UNKNOWN;
      switch (command.kind) {
        case 'navigate':
          return navigate(record, command.url);
        case 'back': {
          const history = pages.live(record)?.navigationHistory;
          if (history?.canGoBack() === true) history.goBack();
          return OK;
        }
        case 'forward': {
          const history = pages.live(record)?.navigationHistory;
          if (history?.canGoForward() === true) history.goForward();
          return OK;
        }
        case 'reload':
          return reload(record);
        case 'stop':
          pages.live(record)?.stop();
          return OK;
        case 'viewport':
          return setViewport(record, command.viewport);
      }
    },
    async present(workKey, pageId, size) {
      const record = pages.record(workKey, pageId);
      if (record === null) return UNKNOWN;
      // Размер и показ — до гостя: новый создаётся сразу в этом размере, а показанную страницу реестр не выгружает.
      store.patch(workKey, pageId, { size });
      pages.setShown(workKey, pageId, true);
      if (emptyTab(record)) return OK;
      const ready = await revive(record);
      if (!ready.ok) return ready;
      // Хранилище читается после загрузки: за это время страницу могли закрыть или сменить ей размер.
      const stored = store.page(workKey, pageId);
      if (stored === null) return UNKNOWN;
      pages.resize(record, pageSize(stored.page));
      return OK;
    },
    unpresent: (workKey, pageId) => pages.setShown(workKey, pageId, false),
    busy: (workKey, pageId, busy) => pages.setHumanBusy(workKey, pageId, busy),
    panelPaused: (workKey, owner, paused) => store.setPaused(workKey, owner, paused),
    panelDrop(workKey, owner) {
      // Пары, ждавшие страницы панели, снимаются, пока хранилище эти страницы ещё знает.
      for (const page of store.panels(workKey)[ownerKey(owner)]?.pages ?? []) basicAuth.dropPage(page.id);
      store.dropPanel(workKey, owner);
      pages.prune();
    },
  };
}
