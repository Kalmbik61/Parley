/**
 * Страницы сервиса для исполнителя операций агента (`PagesPort` из `agent-ops.ts`; план 2026-12-11-browser-service-pages,
 * задача 1.5a): открытие, закрытие, размер и поверхность снимка без окна.
 *
 * Список страниц — в хранилище main (`page-store.ts`), гостей держит реестр (`service-pages.ts`). Гостя страницы без него
 * поднимает исполнитель внутри операции (`revival`), а не этот файл. Окно, клавиатура человека и фокус окна здесь не
 * участвуют: перед вводом странице только включается эмуляция фокуса.
 */
import type { WebContents } from 'electron';
import { AGENT_LIMITS } from '@parley/protocol';
import type { BrowserAgentArgs, BrowserAgentCloseResult, BrowserAgentOpEvent, BrowserAgentOpenResult, BrowserAgentResizeResult } from '@parley/protocol';
import { viewportSize } from '../../shared/browser-devtools.js';
import type { BrowserOwner } from '../../shared/layout-types.js';
import { workKey as workKeyOf } from '../../shared/work-keys.js';
import { settleLoad } from './agent-actions.js';
import { AgentOpError } from './agent-errors.js';
import type { InputGuard } from './agent-input.js';
import {
  agentViewport,
  alreadyClosed,
  createAgentOps,
  NOT_HTTP,
  openableTarget,
  openedByHuman,
  ownerOf,
  PANEL_FULL,
  PAUSED,
  titleForAgent,
  type AgentOps,
  type AgentOpsDeps,
  type PageRunner,
  type PagesPort,
} from './agent-ops.js';
import { noPage, type PageRecord } from './agent-pages.js';
import { clipUrl, urlForAgent } from './agent-url.js';
import { BASIC_AUTH_HINT } from './basic-auth.js';
import { CLIENT_CERT_HINT, humanWait } from './client-cert.js';
import type { Emulation } from './emulation.js';
import type { Inspector } from './inspector.js';
import type { PageStore, StoredPage } from './page-store.js';
import { PAGES_BUSY, pageSize, type ServicePages } from './service-pages.js';

/** Заметка агенту: страницу открыли, а человеку она сейчас не показана. */
export const BACKGROUND_NOTE = 'Opened in the background: the human sees this page only after opening the browser panel.';

export interface ServicePortDeps extends Pick<AgentOpsDeps, 'basicAuth' | 'clientCert' | 'agentWindow'> {
  store: PageStore;
  pages: ServicePages;
  inspector: Pick<Inspector, 'send'>;
  emulation: Pick<Emulation, 'set' | 'current'>;
}

export function createServicePort(deps: ServicePortDeps): PagesPort {
  const { store, pages } = deps;

  function removePage(workKey: string, pageId: string): void {
    store.remove(workKey, pageId);
    deps.basicAuth?.dropPage(pageId);
    pages.prune();
  }

  /** Новая страница агента в панели хозяина. */
  function addPage(workKey: string, owner: BrowserOwner, url: string): StoredPage {
    const added = store.add(workKey, owner, { url, openedBy: 'agent' });
    if (added.ok) return added.page;
    throw new AgentOpError('bad_request', added.reason === 'limit' ? PANEL_FULL : NOT_HTTP);
  }

  async function openOf(request: BrowserAgentOpEvent, args: BrowserAgentArgs<'open'>, run: PageRunner['run']): Promise<BrowserAgentOpenResult> {
    // Срок загрузки считается отсюда: оживление в исполнителе уже ждёт загрузку, а два полных срока подряд не уложились бы
    // в срок операции.
    const loadBy = Date.now() + AGENT_LIMITS.loadMs;
    const target = openableTarget(args.url);
    if (target === null) throw new AgentOpError('bad_request', NOT_HTTP);
    const owner = ownerOf(request, args);
    const workKey = workKeyOf(request.ref.projectPath, request.ref.workId);
    // Человек приостановил агентов в этой панели: страницу в ней не открываем.
    if (pages.isPaused(workKey, owner)) throw new AgentOpError('access_denied', PAUSED);
    const same = store.sameUrl(workKey, owner, target.href);
    const reused = same !== null;
    const page = same ?? addPage(workKey, owner, target.href);
    try {
      const { credentials } = target;
      const origin = new URL(target.href).origin;
      // Гостя нет: пара ждёт страницу, реестр отдаст её новому гостю до загрузки адреса.
      if (credentials !== null && pages.live(pages.pageOf(request, page.agentId)) === null) deps.basicAuth?.holdForPage(page.id, origin, credentials);
      return await run(
        request,
        page.agentId,
        async (contents, record, guard) => {
          if (credentials !== null && reused) deps.basicAuth?.remember(contents.id, origin, credentials);
          const loaded = await settleLoad(contents, Math.max(0, loadBy - Date.now()), guard.signal, humanWait(deps.basicAuth, deps.clientCert));
          const notes = deps.agentWindow.take(`${record.workKey}\n${record.pageId}`);
          return {
            tab: page.agentId,
            owner,
            url: clipUrl(target.href),
            reused,
            loaded,
            title: titleForAgent(contents.getTitle()),
            notes: [
              ...(record.visible ? [] : [BACKGROUND_NOTE]),
              ...(deps.basicAuth?.isPending(contents.id) === true ? [BASIC_AUTH_HINT] : []),
              ...(deps.clientCert?.isPending(contents.id) === true ? [CLIENT_CERT_HINT] : []),
              ...notes,
            ],
          };
        },
        { window: true, created: !reused },
      );
    } catch (error) {
      // Страницу, которую создал этот же вызов, агент не получил: в панели ей оставаться незачем.
      if (!reused) removePage(workKey, page.id);
      // Для `open` занятый предел — отказ в самой просьбе, а не «страница не загружена»: страницы агенту не досталось.
      if (error instanceof AgentOpError && error.code === 'tab_not_loaded' && error.message === PAGES_BUSY) throw new AgentOpError('bad_request', PAGES_BUSY);
      throw error;
    }
  }

  /** Само закрытие, одно для страницы с гостем и без него. `url` — адрес для ответа, взятый до уничтожения гостя. */
  function closePage(record: PageRecord, tab: string, url: string): BrowserAgentCloseResult {
    const stored = store.page(record.workKey, record.pageId);
    if (stored === null) throw new AgentOpError('no_tab', alreadyClosed(tab));
    if (stored.page.openedBy !== 'agent') throw new AgentOpError('access_denied', openedByHuman(tab));
    removePage(record.workKey, record.pageId);
    return { tab, url: urlForAgent(url), done: `Closed ${tab}.` };
  }

  /** `resize`: эмуляция, затем границы гостя и хранилище. Отказ эмуляции оставляет границы и хранилище прежними. */
  async function resizeOf(contents: WebContents, record: PageRecord, args: BrowserAgentArgs<'resize'>, guard: InputGuard): Promise<BrowserAgentResizeResult> {
    const id = contents.id;
    const spec = agentViewport(args, deps.emulation.current(id));
    guard.check();
    const stored = store.page(record.workKey, record.pageId);
    if (stored === null) throw noPage(record.agentId);
    const shown = stored.page.size;
    const size = pageSize({ ...(shown === undefined ? {} : { size: shown }), ...(spec === null ? {} : { viewport: spec }) });
    await deps.emulation.set(id, spec, size);
    pages.resize(record, size);
    store.patch(record.workKey, record.pageId, { viewport: spec });
    const viewport = spec === null ? null : viewportSize(spec);
    return { tab: args.tab, url: urlForAgent(contents.getURL()), viewport: viewport === null ? null : { width: viewport.width, height: viewport.height, emulated: true } };
  }

  return {
    registry: pages,
    revival: pages,
    typing: null,
    focusReturned: null,
    focus: () => async (contents) => {
      await deps.inspector.send(contents.id, 'Emulation.setFocusEmulationEnabled', { enabled: true });
    },
    open: openOf,
    async close(request, args, runner) {
      const record = await runner.access(request, args.tab);
      // Гостя нет — закрываем прямо из хранилища: поднимать страницу ради закрытия незачем.
      if (pages.live(record) === null) return closePage(record, args.tab, record.lastUrl);
      return runner.run(request, args.tab, async (contents, found) => closePage(found, args.tab, contents.getURL()), { changes: true });
    },
    resize: resizeOf,
    async surface(contents, _request, view) {
      const record = pages.recordOf(contents.id);
      if (record === null) return undefined;
      pages.resize(record, view);
      return () => {
        // Размер — тот, что положен странице сейчас: за время снимка его могли сменить, а страницу — убрать.
        const stored = store.page(record.workKey, record.pageId);
        if (stored !== null) pages.resize(record, pageSize(stored.page));
      };
    },
    window: null,
  };
}

/** Исполнитель со страницами сервиса — сборка одним вызовом, как `createWindowAgentOps`. */
export function createServiceAgentOps(deps: Omit<AgentOpsDeps, 'pages'> & ServicePortDeps): AgentOps {
  return createAgentOps({ ...deps, pages: createServicePort(deps) });
}
