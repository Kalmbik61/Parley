/**
 * Страницы сервиса для исполнителя операций агента (`PagesPort` из `agent-ops.ts`; план 2026-12-11-browser-service-pages,
 * задача 1.5a): открытие, закрытие, размер и поверхность снимка без окна.
 *
 * Список страниц — в хранилище main (`page-store.ts`), гостей держит реестр (`service-pages.ts`). Гостя страницы без него
 * поднимает исполнитель внутри операции (`revival`), а не этот файл. Окно, клавиатура человека и фокус окна здесь не
 * участвуют: перед вводом странице только включается эмуляция фокуса, а новый документ сначала рисует кадр.
 */
import type { WebContents } from 'electron';
import { AGENT_LIMITS } from '@parley/protocol';
import type { BrowserAgentArgs, BrowserAgentCloseResult, BrowserAgentOpEvent, BrowserAgentOpenResult, BrowserAgentResizeResult } from '@parley/protocol';
import { viewportSize } from '../../shared/browser-devtools.js';
import { ownerKey } from '../../shared/browser-panels.js';
import type { BrowserOwner } from '../../shared/layout-types.js';
import { workKey as workKeyOf } from '../../shared/work-keys.js';
import { settleLoad, sleep } from './agent-actions.js';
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
import type { AgentWindow } from './agent-window.js';
import { pendingAuthHint } from './basic-auth.js';
import { CLIENT_CERT_HINT, humanWait } from './client-cert.js';
import type { Emulation } from './emulation.js';
import type { Inspector } from './inspector.js';
import type { PageStore, StoredPage } from './page-store.js';
import type { GuestPanelProfiles } from './guest-panel-profiles.js';
import { PAGES_BUSY, pageSize, type ServicePages } from './service-pages.js';

/** Заметка агенту: страницу открыли, а человеку она сейчас не показана. */
export const BACKGROUND_NOTE = 'Opened in the background: the human sees this page only after opening the browser panel.';

/** Заметка агенту: страница открыла новую (`window.open`, ссылка в новом окне). */
export const popupOpened = (id: string): string => `The page opened a new page: ${id}. It loads when you first use it.`;
/** Заметка агенту: странице некуда открыть новую. */
export const POPUP_NO_ROOM = `The page tried to open a new page, but this browser panel already has ${AGENT_LIMITS.panelPages} pages.`;

/** Шаг опроса размера страницы, мс. */
const SIZE_POLL_MS = 50;
/** Сколько ждать один ответ страницы о размере, мс: замолчавший вызов не должен занять весь срок ожидания. */
const SIZE_CALL_MS = 500;
/** Размер окна документа. Именно окна, а не вёрстки: та у́же на полосу прокрутки, которую страница вправе нарисовать любой. */
const SIZE_CODE = '[innerWidth, innerHeight]';
/** Сколько ждать кадр нового документа перед вводом, мс: и таймером внутри страницы, и сам вызов в main. */
const FRAME_MS = 500;
/** Два кадра страницы или `FRAME_MS`, если она их не рисует. */
const FRAME_CODE = `new Promise((done) => { setTimeout(done, ${FRAME_MS}); requestAnimationFrame(() => requestAnimationFrame(() => done())); })`;

export interface ServicePortDeps extends Pick<AgentOpsDeps, 'basicAuth' | 'clientCert' | 'agentWindow' | 'inGuest'> {
  store: PageStore;
  pages: ServicePages;
  inspector: Pick<Inspector, 'send'>;
  emulation: Pick<Emulation, 'set' | 'current'>;
  /** Профили панелей: адрес агента в панели с общим браузером открыт и участнику. */
  profiles?: Pick<GuestPanelProfiles, 'opened'>;
}

export function createServicePort(deps: ServicePortDeps): PagesPort {
  const { store, pages } = deps;

  function removePage(workKey: string, pageId: string): void {
    store.remove(workKey, pageId);
    deps.basicAuth?.dropPage(pageId);
    pages.prune();
  }

  /** Окно документа уже в этом размере (с точностью до пикселя). Отказ страницы и её молчание — «ещё нет». */
  async function showsSize(contents: WebContents, size: { width: number; height: number }): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const silence = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), SIZE_CALL_MS);
      });
      const inner = await Promise.race([deps.inGuest(contents, SIZE_CODE), silence]);
      if (!Array.isArray(inner)) return false;
      const [width, height] = inner as number[];
      // `innerWidth` — в CSS-пикселях страницы, границы — в пикселях окна: между ними масштаб страницы.
      const zoom = contents.getZoomFactor();
      return Math.abs(Number(width) * zoom - size.width) <= 1 && Math.abs(Number(height) * zoom - size.height) <= 1;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Ждёт, пока страница примет новые границы: до документа они доходят не сразу. Не дольше `resizeMs`, и не дождаться — не
   * отказ: границы уже стоят, ожидание лишь делает следующий ответ согласованным. Отказывает только обрыв `signal`.
   */
  async function awaitSize(contents: WebContents, size: { width: number; height: number }, signal: AbortSignal): Promise<void> {
    const settled = new AbortController();
    const stop = AbortSignal.any([signal, settled.signal]);
    const poll = async (): Promise<void> => {
      while (!(await showsSize(contents, size))) await sleep(SIZE_POLL_MS, stop);
    };
    try {
      await Promise.race([sleep(AGENT_LIMITS.resizeMs, stop), poll()]);
    } finally {
      settled.abort();
    }
  }

  /** По гостю: номер его нынешнего документа и номер того, что уже отрисовал кадр. */
  const frames = new WeakMap<WebContents, { document: number; drawn: number }>();

  function framesOf(contents: WebContents): { document: number; drawn: number } {
    const known = frames.get(contents);
    if (known !== undefined) return known;
    const state = { document: 0, drawn: -1 };
    frames.set(contents, state);
    // `did-navigate` бывает только у главного кадра: новый документ ещё ничего не рисовал.
    contents.on('did-navigate', () => {
      state.document += 1;
    });
    return state;
  }

  /**
   * Перед вводом в новый документ ждёт, пока он отрисует кадр: клавиша на неотрисованной странице теряется молча
   * (Поправка 1). Отказ и молчание страницы — не отказ операции: ввод идёт дальше. Ожидание одно на документ, чем бы оно
   * ни кончилось: молчащая страница не должна задерживать каждую команду.
   */
  async function awaitFrame(contents: WebContents): Promise<void> {
    const state = framesOf(contents);
    const { document } = state;
    if (state.drawn === document) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const silence = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, FRAME_MS);
        timer.unref();
      });
      await Promise.race([deps.inGuest(contents, FRAME_CODE), silence]);
    } catch {
      // Страница отказала — см. выше.
    } finally {
      clearTimeout(timer);
    }
    // Документ мог смениться за время ожидания — тогда отметка достаётся прежнему и ничего не значит.
    state.drawn = document;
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
    const workKey = workKeyOf(request.ref.projectPath, request.ref.workId);
    const owner = ownerOf(request, args, store.sharedLink(workKey, { kind: 'session', sessionId: request.ref.sessionId }) !== null);
    // Человек приостановил агентов в этой панели: страницу в ней не открываем.
    if (pages.isPaused(workKey, owner)) throw new AgentOpError('access_denied', PAUSED);
    const denial = pages.guestDenial(workKey, owner);
    if (denial !== null) throw new AgentOpError('access_denied', denial);
    // До записи страницы и загрузки: панель приходит в нужное состояние, клетка общего браузера пропускает адрес.
    if (owner.kind === 'session') await deps.profiles?.opened(workKey, owner.sessionId, target.href);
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
          const auth = pendingAuthHint(deps.basicAuth, contents.id);
          return {
            tab: page.agentId,
            owner,
            url: clipUrl(target.href),
            reused,
            loaded,
            title: titleForAgent(contents.getTitle()),
            notes: [
              ...(record.visible ? [] : [BACKGROUND_NOTE]),
              ...(auth === null ? [] : [auth]),
              ...(deps.clientCert?.isPending(contents.id) === true ? [CLIENT_CERT_HINT] : []),
              ...notes,
            ],
          };
        },
        { window: true, created: !reused, whileWaiting: true },
      );
    } catch (error) {
      // Страницу, которую создал этот же вызов, агент не получил: в панели ей оставаться незачем. Кроме панели на паузе:
      // последняя страница унесла бы паузу с собой, и следующий `open` прошёл бы.
      if (!reused && !pages.isPaused(workKey, owner)) removePage(workKey, page.id);
      // Для `open` занятый предел — отказ в самой просьбе, а не «страница не загружена»: страницы агенту не досталось.
      if (error instanceof AgentOpError && error.code === 'tab_not_loaded' && error.message === PAGES_BUSY) throw new AgentOpError('bad_request', PAGES_BUSY);
      throw error;
    }
  }

  /** Само закрытие, одно для обоих путей — через гостя и мимо него. `url` — адрес для ответа, взятый до уничтожения гостя. */
  function closePage(record: PageRecord, tab: string, url: string): BrowserAgentCloseResult {
    const stored = store.page(record.workKey, record.pageId);
    if (stored === null) throw new AgentOpError('no_tab', alreadyClosed(tab));
    if (stored.page.openedBy !== 'agent') throw new AgentOpError('access_denied', openedByHuman(tab));
    removePage(record.workKey, record.pageId);
    return { tab, url: urlForAgent(url), done: `Closed ${tab}.` };
  }

  /**
   * `resize`: эмуляция, затем границы гостя и хранилище. Отказ эмуляции оставляет границы и хранилище прежними. Заданный
   * размер держит эмуляция, а без неё (`fit`) страница берёт новые границы позже — ответ даёт им время дойти.
   */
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
    if (spec === null) await awaitSize(contents, size, guard.signal);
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
    ready: awaitFrame,
    waits(contents) {
      const auth = pendingAuthHint(deps.basicAuth, contents.id);
      if (auth !== null) return auth;
      return deps.clientCert?.isPending(contents.id) === true ? CLIENT_CERT_HINT : null;
    },
    open: openOf,
    async close(request, args, runner) {
      const record = await runner.access(request, args.tab);
      // Гостя нет или он упал — закрываем прямо из хранилища: поднимать страницу ради закрытия незачем, а в упавшую
      // исполнитель не пустит.
      const guest = pages.live(record);
      if (guest === null || guest.isCrashed()) return closePage(record, args.tab, record.lastUrl);
      return runner.run(request, args.tab, async (contents, found) => closePage(found, args.tab, contents.getURL()), { changes: true, whileWaiting: true });
    },
    resize: resizeOf,
    async surface(contents, _request, view) {
      const record = pages.recordOf(contents.id);
      if (record === null) return undefined;
      pages.resize(record, view);
      return async () => {
        try {
          // Размер — тот, что положен странице сейчас: за время снимка его могли сменить, а страницу — убрать.
          const stored = store.page(record.workKey, record.pageId);
          if (stored === null) return;
          const size = pageSize(stored.page);
          // Ждать нужно только странице без своего размера: заданный держит эмуляция, и она уже ответила. Сигнал свой, не
          // операции: размер возвращается и после обрыва.
          if (pages.resize(record, size) && stored.page.viewport === undefined) await awaitSize(contents, size, new AbortController().signal);
        } catch {
          // Гость умер: снимок уже кончился, и его ответ от этого не меняется.
        }
      };
    },
    window: null,
  };
}

/**
 * Просьба страницы об окне (`ServicePagesDeps.popup`; решение Р15). Пока идёт операция агента на странице (и хвост после
 * неё), в ту же панель добавляется страница агента — без гостя: его поднимет первая операция на ней. Вне операции просьба
 * отбрасывается: фоновые страницы новых страниц не плодят. Панель, показанная человеку, — задача 2.3.
 */
export function servicePopup(deps: { store: Pick<PageStore, 'add'>; agentWindow: Pick<AgentWindow, 'activeFor' | 'note'> }): (record: PageRecord, url: string) => void {
  return (record, url) => {
    const id = record.webContentsId;
    if (id === null || deps.agentWindow.activeFor(id) === null) return;
    const added = deps.store.add(record.workKey, record.owner, { url, openedBy: 'agent' });
    if (added.ok) deps.agentWindow.note(id, popupOpened(added.page.agentId));
    else if (added.reason === 'limit') deps.agentWindow.note(id, POPUP_NO_ROOM);
  };
}

/** Исполнитель со страницами сервиса — сборка одним вызовом, как `createWindowAgentOps`. */
export function createServiceAgentOps(deps: Omit<AgentOpsDeps, 'pages'> & ServicePortDeps & { profiles?: Pick<GuestPanelProfiles, 'isGuest' | 'opened'> }): AgentOps {
  // Перехват выбора файла страницы сервиса стоит с её создания (`page-host.ts`); окно операции его не снимает.
  const ops = createAgentOps({ ...deps, keepFileChooser: true, pages: createServicePort(deps) });
  const { profiles, store, pages } = deps;
  if (profiles === undefined) return ops;

  /** `navigate` грузит адрес сам, мимо порта: адрес своей страницы открывается участнику здесь, до загрузки. */
  async function navigating(request: BrowserAgentOpEvent, workKey: string): Promise<void> {
    const { tab, url } = (request.args ?? {}) as { tab?: unknown; url?: unknown };
    // Только полный адрес: путь от `/` остаётся на сайте самой страницы и нового не открывает.
    const target = typeof url === 'string' ? openableTarget(url) : null;
    if (target === null || !(await deps.agentsAllowed())) return;
    for (const owner of request.owners) {
      if (owner.kind !== 'session' || pages.guestDenial(workKey, owner) !== null) continue;
      const panel = store.panels(workKey)[ownerKey(owner)];
      if (panel?.paused !== false || !panel.pages.some((page) => page.agentId === tab)) continue;
      await profiles!.opened(workKey, owner.sessionId, target.href);
    }
  }

  return {
    ...ops,
    async run(request) {
      const workKey = workKeyOf(request.ref.projectPath, request.ref.workId);
      // Реестр отвечает о гостевой панели без ожидания — спрашиваем хост заранее. Не ответил — панель для агента закрыта.
      for (const owner of request.owners) {
        if (owner.kind === 'session') await profiles.isGuest(workKey, owner.sessionId).catch(() => undefined);
      }
      if (request.op === 'navigate') await navigating(request, workKey);
      return ops.run(request);
    },
  };
}
