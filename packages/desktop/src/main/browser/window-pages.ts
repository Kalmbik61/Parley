/**
 * Страницы окна для исполнителя операций агента (`PagesPort` из `agent-ops.ts`): всё, что исполнителю нужно именно от окна.
 *
 * Раскладка — дело окна: место вкладки, предел страниц панели, повтор уже открытой страницы и тост решает рендерер
 * (`renderer/browser/agent-open.ts`), main просит его событием `browser:agent-open-tab`, ждёт ответ не дольше
 * `AGENT_LIMITS.openMs` и переводит его в ответ агенту. Страницы панелей main знает по реестру (`registerTab`, наполняет
 * окно). `open` просит окно поставить вкладку, ждёт её регистрации и загрузки (задача 18). Окно же одалживает фокус
 * клавиатуры для ввода, ставит размер вкладки и готовит поверхность снимка.
 */
import { randomUUID } from 'node:crypto';
import type { WebContents } from 'electron';
import { AGENT_LIMITS } from '@parley/protocol';
import type { BrowserAgentArgs, BrowserAgentCloseResult, BrowserAgentOpEvent, BrowserAgentOpenResult, BrowserAgentResizeResult } from '@parley/protocol';
import { viewportSize } from '../../shared/browser-devtools.js';
import type { AgentOpenTab, AgentOpenTabResult, AgentResize } from '../../shared/browser-types.js';
import { workKey as workKeyOf } from '../../shared/work-keys.js';
import { settleLoad, sleep } from './agent-actions.js';
import { AgentOpError } from './agent-errors.js';
import type { InputGuard } from './agent-input.js';
import {
  agentViewport,
  createAgentOps,
  createFocusBorrower,
  NOT_MOUNTED_NOTE,
  NOT_STARTED_NOTE,
  openableTarget,
  ownerOf,
  PAUSED,
  sameViewport,
  titleForAgent,
  type AgentOps,
  type AgentOpsDeps,
  type PageRunner,
  type PagesPort,
} from './agent-ops.js';
import { createPageRegistry } from './agent-pages.js';
import type { PageRecord } from './agent-pages.js';
import { clipUrl, urlForAgent } from './agent-url.js';
import { BASIC_AUTH_HINT } from './basic-auth.js';
import { CLIENT_CERT_HINT, humanWait } from './client-cert.js';
import type { TypingClock } from './human-typing.js';

export interface WindowPagesDeps extends Pick<AgentOpsDeps, 'basicAuth' | 'clientCert' | 'agentWindow' | 'emulation' | 'activity'> {
  /** Просит окно открыть вкладку (`browser:agent-open-tab`); `false` — окно не готово слушать. */
  openTab(e: AgentOpenTab): boolean;
  /** Сколько ждать ответа окна; по умолчанию `AGENT_LIMITS.openMs`. Тестам — меньше. */
  openMs?: number;
  /** Гость-страница по id её WebContents; `null` — такого нет. */
  fromId(id: number): WebContents | null;
  /** Сколько ждать подтверждения окна, что `<webview>` стоит в размере снимка; по умолчанию `AGENT_LIMITS.captureReadyMs`. Тестам — меньше. */
  captureReadyMs?: number;
  /** Тишина клавиатуры человека (15b, рецензия M3). */
  typing: TypingClock;
  /** Просит окно поставить фокус на `<webview>` (событие `browser:agent-activity` с `focus`); `false` — окна нет. Только шлёт событие. */
  requestFocus?(contents: WebContents, id: string): boolean;
  /** Сколько ждать тишины клавиатуры и ответа окна о фокусе; по умолчанию `AGENT_LIMITS.focusMs`. Тестам — меньше. */
  focusMs?: number;
  /** Просит окно поставить размер вкладки (`browser:agent-resize`); `false` — окна нет. Ответа нет: размер видно по `emulation.current`. */
  resize(e: AgentResize): boolean;
  /** Шаг ожидания регистрации страницы `open` и размера `resize`; по умолчанию `AGENT_LIMITS.pollMs`. Тестам — меньше. */
  pollMs?: number;
  /** Сколько ждать, пока окно поставит размер; по умолчанию `AGENT_LIMITS.resizeMs`. Тестам — меньше. */
  resizeMs?: number;
}

export function createWindowPages(deps: WindowPagesDeps): PagesPort {
  const openMs = deps.openMs ?? AGENT_LIMITS.openMs;
  const pollMs = deps.pollMs ?? AGENT_LIMITS.pollMs;
  const resizeMs = deps.resizeMs ?? AGENT_LIMITS.resizeMs;
  const readyMs = deps.captureReadyMs ?? AGENT_LIMITS.captureReadyMs;
  /** Ждущие ответа окна: id просьбы → продолжение. */
  const pendingOpens = new Map<string, (result: AgentOpenTabResult | 'no_window' | 'timeout') => void>();
  /** Ждущие подтверждения окна: id поверхности → продолжение. */
  const pendingSurfaces = new Map<string, () => void>();
  const registry = createPageRegistry({ fromId: deps.fromId });
  const focus = createFocusBorrower({ typing: deps.typing, ...(deps.requestFocus === undefined ? {} : { requestFocus: deps.requestFocus }), ...(deps.focusMs === undefined ? {} : { focusMs: deps.focusMs }) });

  function askWindow(event: AgentOpenTab): Promise<AgentOpenTabResult | 'no_window' | 'timeout'> {
    return new Promise((resolve) => {
      const done = (result: AgentOpenTabResult | 'no_window' | 'timeout'): void => {
        clearTimeout(timer);
        pendingOpens.delete(event.requestId);
        resolve(result);
      };
      const timer = setTimeout(() => done('timeout'), openMs);
      pendingOpens.set(event.requestId, done);
      let sent = false;
      try {
        sent = deps.openTab(event);
      } catch {
        // Окно закрыто посреди вызова — как будто его нет.
      }
      if (!sent) done('no_window');
    });
  }

  async function openOf(request: BrowserAgentOpEvent, args: BrowserAgentArgs<'open'>, run: PageRunner['run']): Promise<BrowserAgentOpenResult> {
    const target = openableTarget(args.url);
    if (target === null) {
      throw new AgentOpError('bad_request', 'Only http(s) pages can be opened: pass an absolute URL such as https://example.com/ or http://localhost:5173/.');
    }
    const url = target.href;
    const owner = ownerOf(request, args);
    const workKey = workKeyOf(request.ref.projectPath, request.ref.workId);
    // Человек приостановил агентов в этой панели: страницу в ней не открываем, как не работаем с уже открытыми (спека 4.8, S5).
    if (registry.isPaused(workKey, owner)) throw new AgentOpError('access_denied', PAUSED);
    const answer = await askWindow({ requestId: randomUUID(), workKey, url, sessionId: request.ref.sessionId, session: request.label, owner });
    if (answer === 'no_window') throw new AgentOpError('window_not_connected', "Parley's window is not ready: ask the human to open it.");
    if (answer === 'timeout') throw new AgentOpError('timeout', `The window did not place the tab within ${Math.round(openMs / 1000)} s.`);
    if ('error' in answer) {
      throw answer.error === 'limit'
        ? new AgentOpError('bad_request', `This browser panel already has ${AGENT_LIMITS.panelPages} pages, the most Parley allows. Close one of your pages with browser_close, or ask the human to close one.`)
        : new AgentOpError('window_not_connected', "Parley's window does not know this workspace yet: try again in a moment.");
    }
    if ('closed' in answer) throw new AgentOpError('unsupported', 'The window answered the open request as a close.');
    const agentId = registry.agentIdFor(workKey, answer.tabId);
    const base = { tab: agentId, owner, url: clipUrl(url), reused: answer.reused };
    // Пара из адреса — только в память main и только после проверок доступа и ответа окна: за логической страницей (`answer.tabId`),
    // окно отдаёт её гостю при монтировании, до первой загрузки (`claimCredentials`). Уже смонтированной странице, которую
    // переиспользует `open`, пара привязывается ниже, к её гостю (и отвечает ждущему вызову человека).
    const origin = new URL(url).origin;
    if (target.credentials !== null && !(answer.reused && answer.mounted)) deps.basicAuth?.holdForPage(answer.tabId, origin, target.credentials);
    if (!answer.mounted) return { ...base, loaded: false, title: '', notes: [NOT_MOUNTED_NOTE] };
    // Страницу регистрирует окно, когда `<webview>` готов: ждём запись не дольше `openMs`, дальше — загрузку через runner.
    const until = Date.now() + openMs;
    while (!registered(request, agentId)) {
      const left = until - Date.now();
      if (left <= 0) return { ...base, loaded: false, title: '', notes: [NOT_STARTED_NOTE] };
      await new Promise((resolve) => setTimeout(resolve, Math.min(pollMs, left)));
    }
    return run(request, agentId, async (contents, record, guard) => {
      if (target.credentials !== null && answer.reused) deps.basicAuth?.remember(contents.id, origin, target.credentials);
      const loaded = await settleLoad(contents, AGENT_LIMITS.loadMs, guard.signal, humanWait(deps.basicAuth, deps.clientCert));
      const notes = deps.agentWindow.take(`${record.workKey}\n${record.pageId}`);
      const hints = [
        ...(deps.basicAuth?.isPending(contents.id) === true ? [BASIC_AUTH_HINT] : []),
        ...(deps.clientCert?.isPending(contents.id) === true ? [CLIENT_CERT_HINT] : []),
      ];
      return { ...base, loaded, title: titleForAgent(contents.getTitle()), notes: [...hints, ...notes] };
    }, { window: true });
  }

  /**
   * `close`: окно закрывает страницу как крестик человека (тот же канал, что `open`, `closePage`); решает окно — у него раскладка
   * и признак «открыта агентом». Доступ, паузу и `human_busy` проверил `runner.run` до этого.
   */
  async function closeOf(request: BrowserAgentOpEvent, contents: WebContents, record: PageRecord, args: BrowserAgentArgs<'close'>): Promise<BrowserAgentCloseResult> {
    const url = urlForAgent(contents.getURL());
    const answer = await askWindow({ requestId: randomUUID(), workKey: record.workKey, url: '', sessionId: request.ref.sessionId, session: request.label, owner: record.owner, closePage: record.pageId });
    if (answer === 'no_window') throw new AgentOpError('window_not_connected', "Parley's window is not ready: ask the human to open it.");
    if (answer === 'timeout') throw new AgentOpError('timeout', `The window did not close the page within ${Math.round(openMs / 1000)} s.`);
    if ('error' in answer) {
      if (answer.error === 'not_agent') throw new AgentOpError('access_denied', `Page ${args.tab} was opened by the human, not by an agent: only the human can close it. Close pages that you opened with browser_open.`);
      if (answer.error === 'no_page') throw new AgentOpError('no_tab', `Page ${args.tab} is already closed: call browser_tabs.`);
      throw new AgentOpError('window_not_connected', "Parley's window does not know this workspace yet: try again in a moment.");
    }
    return { tab: args.tab, url, done: `Closed ${args.tab}.` };
  }

  /** Страница агента уже в реестре и у неё есть живой гость. Пауза и чужой хозяин — отказ, как у прочих операций. */
  function registered(request: BrowserAgentOpEvent, agentId: string): boolean {
    try {
      return registry.live(registry.pageOf(request, agentId)) !== null;
    } catch (error) {
      if (error instanceof AgentOpError && error.code === 'no_tab') return false;
      throw error;
    }
  }

  /** `resize`: просит окно, ждёт, пока размер встанет (`emulation.current`), не дольше `resizeMs`. */
  async function resizeOf(contents: WebContents, args: BrowserAgentArgs<'resize'>, guard: InputGuard): Promise<BrowserAgentResizeResult> {
    const id = contents.id;
    const spec = agentViewport(args, deps.emulation.current(id));
    guard.check();
    if (!deps.resize({ webContentsId: id, viewport: spec })) throw new AgentOpError('window_not_connected', "Parley's window is not ready: ask the human to open it.");
    const until = Date.now() + resizeMs;
    while (!sameViewport(deps.emulation.current(id), spec)) {
      const left = until - Date.now();
      if (left <= 0) throw new AgentOpError('timeout', `Parley's window did not apply the size within ${Math.round(resizeMs / 1000)} s.`);
      await sleep(Math.min(pollMs, left), guard.signal);
    }
    const size = spec === null ? null : viewportSize(spec);
    return { tab: args.tab, url: urlForAgent(contents.getURL()), viewport: size === null ? null : { width: size.width, height: size.height, emulated: true } };
  }

  /** Просит окно поставить `<webview>` в размер снимка и ждёт подтверждения не дольше `readyMs`. */
  function prepareSurface(contents: WebContents, request: BrowserAgentOpEvent, view: { width: number; height: number }): Promise<void> {
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingSurfaces.delete(id);
        reject(new AgentOpError('timeout', `Parley's window did not prepare the page for the screenshot within ${Math.round(readyMs / 1000)} s.`));
      }, readyMs);
      pendingSurfaces.set(id, () => {
        clearTimeout(timer);
        pendingSurfaces.delete(id);
        resolve();
      });
      deps.activity({ webContentsId: contents.id, session: request.label, op: request.op, phase: 'start', capture: { ...view, id } });
    });
  }

  return {
    registry,
    revival: null,
    typing: deps.typing,
    focusReturned: focus.focusReturned,
    focus: focus.borrow,
    open: openOf,
    close: closeOf,
    resize: (contents, _record, args, guard) => resizeOf(contents, args, guard),
    surface: prepareSurface,
    window: {
      openTabResult(requestId, result) {
        pendingOpens.get(requestId)?.(result);
      },
      registerTab(e) {
        registry.register(e);
        // Страница закрыта: пара, ждавшая её монтирования, не нужна (basic-auth).
        if (e.kind === 'gone') deps.basicAuth?.dropPage(e.pageId);
      },
      captureReady(id) {
        pendingSurfaces.get(id)?.();
      },
      focusReady(id, ok) {
        focus.focusReady(id, ok);
      },
    },
  };
}

/** Исполнитель со страницами окна — сборка одним вызовом. */
export function createWindowAgentOps(deps: Omit<AgentOpsDeps, 'pages'> & WindowPagesDeps): AgentOps {
  return createAgentOps({ ...deps, pages: createWindowPages(deps) });
}
