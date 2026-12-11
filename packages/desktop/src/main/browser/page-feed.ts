/**
 * Лента страниц сервиса (план 2026-12-11-browser-service-pages, задача 2.1a): один источник того, какие страницы есть у
 * main и что с каждой происходит, — снимок панелей работы, состояние страницы и события об их изменении. Только чтение;
 * каналы окна — задача 2.1b.
 */
import { ownerOfKey } from '../../shared/browser-panels.js';
import type { ServicePageInfo, ServicePageState, ServicePagesSnapshot, ServicePanelInfo } from '../../shared/browser-types.js';
import type { PageRecord } from './agent-pages.js';
import type { BasicAuth } from './basic-auth.js';
import type { ClientCert } from './client-cert.js';
import type { PageStore, StoredPage } from './page-store.js';
import type { ServicePages } from './service-pages.js';

export interface PageFeedListener {
  pages(snapshot: ServicePagesSnapshot): void;
  state(state: ServicePageState): void;
}

export interface PageFeed {
  pagesOf(workKey: string): ServicePagesSnapshot;
  /** Страницы нет в хранилище — `null`. */
  stateOf(workKey: string, pageId: string): ServicePageState | null;
  /** Реестр сообщает об изменении страницы: это значение `ServicePagesDeps.changed`. */
  changed(record: PageRecord): void;
  /** Агент работал в панели работы: подписчикам уходит снимок страниц с новым `agentAt`. */
  agentSeen(workKey: string): void;
  subscribe(listener: PageFeedListener): () => void;
}

/** Только поля `ServicePageInfo`: размер показанной области окну не нужен. */
function pageInfo({ id, agentId, url, viewport, openedBy }: StoredPage): ServicePageInfo {
  return { id, agentId, url, ...(viewport === undefined ? {} : { viewport }), ...(openedBy === undefined ? {} : { openedBy }) };
}

export function createPageFeed(deps: {
  store: Pick<PageStore, 'panels' | 'page' | 'onChange'>;
  pages: Pick<ServicePages, 'agentAt' | 'stateOf' | 'recordOf'>;
  basicAuth: Pick<BasicAuth, 'requestOf' | 'watch'>;
  clientCert: Pick<ClientCert, 'requestOf' | 'watch'>;
}): PageFeed {
  const listeners = new Set<PageFeedListener>();

  /** Сбой одного подписчика другим не мешает. */
  function each(send: (listener: PageFeedListener) => void): void {
    for (const listener of [...listeners]) {
      try {
        send(listener);
      } catch (error) {
        console.warn('[parley] page feed listener failed', error);
      }
    }
  }

  function pagesOf(workKey: string): ServicePagesSnapshot {
    const panels: Record<string, ServicePanelInfo> = {};
    for (const [key, panel] of Object.entries(deps.store.panels(workKey))) {
      const owner = ownerOfKey(key);
      if (owner === null) continue;
      panels[key] = { paused: panel.paused, agentAt: deps.pages.agentAt(workKey, owner), pages: panel.pages.map(pageInfo) };
    }
    return { workKey, panels };
  }

  function stateOf(workKey: string, pageId: string): ServicePageState | null {
    const state = deps.pages.stateOf(workKey, pageId);
    if (state === null) return null;
    const id = state.webContentsId;
    return {
      workKey,
      pageId,
      ...state,
      authRequest: id === null ? null : deps.basicAuth.requestOf(id),
      certRequest: id === null ? null : deps.clientCert.requestOf(id),
    };
  }

  function changed(record: PageRecord): void {
    if (listeners.size === 0 || deps.store.page(record.workKey, record.pageId) === null) return;
    const state = stateOf(record.workKey, record.pageId);
    if (state !== null) each((listener) => listener.state(state));
  }

  /** Ждущий запрос пароля или сертификата сменился: он часть состояния страницы своего гостя. */
  function requestChanged(contentsId: number): void {
    if (listeners.size === 0) return;
    const record = deps.pages.recordOf(contentsId);
    if (record !== null) changed(record);
  }

  function sendPages(workKey: string): void {
    if (listeners.size === 0) return;
    const snapshot = pagesOf(workKey);
    each((listener) => listener.pages(snapshot));
  }

  deps.store.onChange(sendPages);
  deps.basicAuth.watch(requestChanged);
  deps.clientCert.watch(requestChanged);

  return {
    pagesOf,
    stateOf,
    changed,
    agentSeen: sendPages,
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}
