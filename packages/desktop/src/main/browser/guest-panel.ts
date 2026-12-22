/**
 * Панель браузера гостевой сессии или сессии с общим браузером по ссылке глазами участника (G47b): те же страницы, что видит владелец, и те же
 * действия, что у окна (`human-pages.ts`), поэтому панель и `page-store` меняются сразу. Кто смотрит и что ему можно,
 * решает `guest-presenter.ts`; здесь — только страницы одной сессии. Всё отдаётся и делается, только пока профиль, с
 * которым панель открыта, остаётся нынешним: после конца ссылки в панель возвращаются страницы владельца.
 */
import type { Session, WebContents } from 'electron';
import { DEVTOOLS_LIMITS, viewportSize, type ViewportDpr } from '../../shared/browser-devtools.js';
import { ownerKey, panelPageId } from '../../shared/browser-panels.js';
import type { HumanResult, PageCommand } from '../../shared/browser-types.js';
import { workKey as workKeyOf } from '../../shared/work-keys.js';
import type { PageRecord } from './agent-pages.js';
import type { GuestPanelProfiles } from './guest-panel-profiles.js';
import type { HumanPages } from './human-pages.js';
import type { PageFeed } from './page-feed.js';
import type { PageStore } from './page-store.js';
import { pageSize, type ServicePages } from './service-pages.js';

export interface GuestPanelPage {
  pageId: string;
  /** `''` — пустая вкладка. */
  url: string;
  title: string;
  error: string | null;
  size: { width: number; height: number };
  mobile: boolean;
  /** Эту страницу сейчас показывает окно владельца. */
  shown: boolean;
}

export interface GuestPanelListener {
  /** Список, адрес, размер, гость или состояние страниц панели могли измениться. */
  changed(): void;
  /** Страница, которую участник смотрит, просит новое окно. */
  popup(url: string): void;
}

export interface GuestPanel {
  /** Профиль, с которым панель открыта, всё ещё нынешний. Нет — она уже ничего не отдаст: участнику нужна новая. */
  current(): boolean;
  pages(): GuestPanelPage[];
  /** Живой гость страницы в профиле этой сессии; иначе `null` — чужой профиль участнику не показывается. */
  contents(pageId: string): WebContents | null;
  /** Поднимает гостя странице и ждёт загрузку её адреса. */
  revive(pageId: string): Promise<void>;
  open(url: string): { ok: true; pageId: string } | { ok: false; limit: boolean };
  close(pageId: string): void;
  command(pageId: string, command: PageCommand): Promise<HumanResult>;
  /** Размер страницы общий с владельцем: ставится вьюпортом, поэтому панель владельца показывает тот же. */
  resize(pageId: string, size: { width: number; height: number; mobile: boolean }): Promise<HumanResult>;
  /** Адрес из источников, которые владелец сам открыл в этой панели: участнику он тоже открыт. */
  allows(url: string): boolean;
  /** Участник смотрит страницу: она не выгружается, её popup достаётся ему. Возвращает отпускание. */
  hold(pageId: string): () => void;
  subscribe(listener: GuestPanelListener): () => void;
}

export interface GuestPanels {
  /** `ref` — из допуска; панель есть только у сессии с отдельным профилем, иначе отказ. */
  open(ref: { projectPath: string; workId: string; sessionId: string }): Promise<GuestPanel>;
  /** `true` — popup забрал участник, который смотрит эту страницу; адрес вне его правил он не получает. */
  popup(record: PageRecord, url: string): boolean;
}

export function createGuestPanels(deps: {
  store: Pick<PageStore, 'panels'>;
  pages: Pick<ServicePages, 'record' | 'ensureLive' | 'live' | 'stateOf' | 'hold'>;
  human: Pick<HumanPages, 'open' | 'close' | 'command'>;
  feed: Pick<PageFeed, 'subscribe'>;
  profiles: Pick<GuestPanelProfiles, 'session' | 'current' | 'ownerAllows' | 'allows'>;
  /**
   * DPR экрана окна. Эмуляция размера с другим DPR на Retina срабатывает не всегда (ср. `Emulation.withTemporary`):
   * клик участника попадал в точку вдвое дальше, а страница слала лишние кадры.
   */
  screenDpr(): number;
}): GuestPanels {
  const { store, pages, human, feed } = deps;
  /** Кто смотрит страницу; ключ — работа и страница. Первый получает popup. */
  const watchers = new Map<string, GuestPanelListener[]>();
  const keyOf = (workKey: string, pageId: string): string => JSON.stringify([workKey, pageId]);

  return {
    popup(record, url) {
      // Адрес, который клетка гостю не пропустит, остаётся владельцу обычным путём.
      if (record.owner.kind !== 'session' || !deps.profiles.allows(record.workKey, record.owner.sessionId, url)) return false;
      const listener = watchers.get(keyOf(record.workKey, record.pageId))?.[0];
      listener?.popup(url);
      return listener !== undefined;
    },

    async open(ref) {
      const workKey = workKeyOf(ref.projectPath, ref.workId);
      const owner = { kind: 'session' as const, sessionId: ref.sessionId };
      const profile = async (): Promise<Session> => {
        const session = await deps.profiles.session(workKey, ref.sessionId);
        if (session === null) throw new Error('This session has no guest browser.');
        return session;
      };
      // Профиль сменился или снят — эта панель больше ничего не отдаёт: новую участник получит новым допуском.
      const own = await profile();
      const listeners = new Set<GuestPanelListener>();
      const current = (): boolean => deps.profiles.current(workKey, ref.sessionId) === own;
      const stored = () => (current() ? (store.panels(workKey)[ownerKey(owner)]?.pages ?? []) : []);
      const record = (pageId: string): PageRecord | null => (stored().some((page) => page.id === pageId) ? pages.record(workKey, pageId) : null);
      const missing: HumanResult = { ok: false, reason: 'unknown' };

      return {
        current,
        pages: () =>
          stored().map((page) => {
            const state = pages.stateOf(workKey, page.id);
            const size = pageSize(page);
            return {
              pageId: page.id,
              url: state?.url ?? page.url,
              title: state?.title ?? '',
              error: state?.crashed === true ? 'The page crashed.' : state?.loadError ? 'The page could not be loaded.' : null,
              size,
              mobile: page.viewport !== undefined && viewportSize(page.viewport).mobile,
              shown: record(page.id)?.visible === true,
            };
          }),
        contents(pageId) {
          const found = record(pageId);
          const contents = found === null ? null : pages.live(found);
          return contents !== null && contents.session === own ? contents : null;
        },
        async revive(pageId) {
          const found = record(pageId);
          if (found !== null) await pages.ensureLive(found, new AbortController().signal);
        },
        open(url) {
          if (!current()) return { ok: false, limit: false };
          let id = panelPageId();
          let result = human.open(workKey, owner, { id, url });
          // Id выбирает вызывающий: совпал с чужим — берётся другой.
          while (!result.ok && result.reason === 'bad-id') {
            id = panelPageId();
            result = human.open(workKey, owner, { id, url });
          }
          return result.ok ? { ok: true, pageId: id } : { ok: false, limit: result.reason === 'limit' };
        },
        close(pageId) {
          if (record(pageId) !== null) human.close(workKey, pageId);
        },
        command: async (pageId, command) => (record(pageId) === null ? missing : human.command(workKey, pageId, command)),
        async resize(pageId, { width, height, mobile }) {
          if (record(pageId) === null) return missing;
          return human.command(workKey, pageId, {
            kind: 'viewport',
            viewport: {
              width: Math.min(width, DEVTOOLS_LIMITS.customMaxWidth),
              height: Math.min(height, DEVTOOLS_LIMITS.customMaxHeight),
              mobile,
              dpr: Math.min(3, Math.max(1, Math.round(deps.screenDpr()))) as ViewportDpr,
            },
          });
        },
        allows: (url) => current() && deps.profiles.ownerAllows(workKey, ref.sessionId, url),
        hold(pageId) {
          if (!current()) return () => {};
          const release = pages.hold(workKey, pageId);
          const key = keyOf(workKey, pageId);
          const mine = [...listeners];
          watchers.set(key, [...(watchers.get(key) ?? []), ...mine]);
          return () => {
            release();
            const left = [...(watchers.get(key) ?? [])];
            for (const listener of mine) {
              const at = left.indexOf(listener);
              if (at >= 0) left.splice(at, 1);
            }
            if (left.length > 0) watchers.set(key, left);
            else watchers.delete(key);
          };
        },
        subscribe(listener) {
          listeners.add(listener);
          const unsubscribe = feed.subscribe({
            pages: (snapshot) => {
              if (snapshot.workKey === workKey) listener.changed();
            },
            state: (state) => {
              if (state.workKey === workKey) listener.changed();
            },
          });
          return () => {
            listeners.delete(listener);
            unsubscribe();
          };
        },
      };
    },
  };
}
