/**
 * Реестр страниц панелей для агента (спека 2026-10-07-browser-devtools-agent-design.md, 3.7, 5.2): id агента (`t1`, `t2`…
 * со своим счётом у каждой работы), записи страниц от окна, паузы панелей, доступ к странице (`pageOf`) и список `tabs`.
 */
import type { WebContents } from 'electron';
import { AGENT_LIMITS } from '@parley/protocol';
import type { BrowserAgentOpEvent, BrowserAgentOwner, BrowserAgentTabInfo } from '@parley/protocol';
import { viewportSize } from '../../shared/browser-devtools.js';
import type { AgentPageRegistration } from '../../shared/browser-types.js';
import type { BrowserOwner } from '../../shared/layout-types.js';
import { isLoopbackUrl } from '../../shared/loopback.js';
import { redactSecretsInText, redactUrlsInText } from '../../shared/redact.js';
import { workKey as workKeyOf } from '../../shared/work-keys.js';
import { AgentOpError } from './agent-errors.js';
import { urlForAgent } from './agent-url.js';
import type { Emulation } from './emulation.js';
import type { Inspector } from './inspector.js';

/** Ответ `Page.getLayoutMetrics`: нужные поля. */
export interface LayoutMetrics {
  /** Вьюпорт в пикселях устройства: отношение его ширины к CSS-ширине — DPR. */
  layoutViewport: { clientWidth: number; clientHeight: number };
  cssLayoutViewport: { clientWidth: number; clientHeight: number; pageX: number; pageY: number };
  cssContentSize: { x: number; y: number; width: number; height: number };
}

export interface PageRecord {
  agentId: string;
  webContentsId: number | null;
  workKey: string;
  owner: BrowserOwner;
  pageId: string;
  visible: boolean;
  lastUrl: string;
  lastTitle: string;
  /** Человек занят Select или Annotate на странице (D): операции с изменениями получают `human_busy`. */
  humanBusy: boolean;
  /** Человек хоть раз видел страницу (`visible` хоть раз, спайк 0.2): только такая принимает ввод агента. */
  seen: boolean;
}

export interface PageRegistry {
  agentIdFor(workKey: string, tabId: string): string;
  /**
   * Запись окна: `hello` начинает поколение документа и забывает страницы и паузы (id агента сохраняются); остальные записи
   * принимаются только текущего поколения. Страница с известным `pageId` и другим хозяином, гость, уже привязанный к другой
   * странице, пропускаются.
   */
  register(e: AgentPageRegistration): void;
  /** Страница своей работы по id агента и проверки доступа (спека 5.2). */
  pageOf(request: BrowserAgentOpEvent, agentId: string): PageRecord;
  /** Живой гость записи; `null` — гостя нет или он уничтожен. */
  live(record: PageRecord): WebContents | null;
  /** Гость есть, но документа у него ещё нет. Нет метода — такого у владельца не бывает (окно). */
  documentless?(record: PageRecord): boolean;
  /** Запись по ключу на сейчас: за время операции окно могло её обновить или убрать. */
  fresh(record: PageRecord): PageRecord | undefined;
  isPaused(workKey: string, owner: BrowserOwner): boolean;
  /** Stop на значке: ставит паузу панели страницы с этим гостем и отдаёт запись; гостя в реестре нет — `null`. */
  pauseFor(webContentsId: number): PageRecord | null;
  /** Страницы запроса для `tabs`: своей работы, доступные хозяину, не на паузе, по порядку id; `known` — работа реестру известна. */
  /** `note` — почему часть страниц в список не вошла. */
  listed(request: BrowserAgentOpEvent): { records: PageRecord[]; known: boolean; note?: string };
}

/** Длина заголовка страницы в `tabs`. */
const TITLE_LIMIT = 200;

/** Пояснение агенту, когда окно о работе ничего не сообщало: пустой список здесь не значит «страниц нет». */
const UNKNOWN_WORK_NOTE =
  "Parley's window has not reported any browser pages for this workspace. If the human has not opened this workspace in Parley's window yet, its pages are not known; a page you open with browser_open will appear here.";

const ownerId = (owner: BrowserAgentOwner | BrowserOwner): string => (owner.kind === 'session' ? `session:${owner.sessionId}` : `room:${owner.roomId}`);
export const pageKey = (workKey: string, pageId: string): string => `${workKey}\n${pageId}`;
export const panelKey = (workKey: string, owner: BrowserOwner): string => `${workKey}\n${ownerId(owner)}`;
export const entitled = (request: BrowserAgentOpEvent, record: PageRecord): boolean => request.owners.some((owner) => ownerId(owner) === ownerId(record.owner));
/** Порядок `tabs`: по номеру id агента, `t2` раньше `t10`. */
export const byAgentId = (a: PageRecord, b: PageRecord): number => Number(a.agentId.slice(1)) - Number(b.agentId.slice(1));
export const noPage = (agentId: string): AgentOpError => new AgentOpError('no_tab', `There is no page ${agentId} in your browsers: call browser_tabs.`);
/** Отказ операции на странице без гостя или без документа, у которой нет и адреса. */
export const pageEmpty = (id: string): string => `Page ${id} has no address yet: give it one with browser_navigate (url).`;

/** Доступ `pageOf` (спека 5.2), общий для реестра окна и реестра сервиса: найденная страница своего хозяина не на паузе. */
export function accessiblePage(request: BrowserAgentOpEvent, agentId: string, record: PageRecord | undefined, isPaused: PageRegistry['isPaused']): PageRecord {
  // Чужая страница неотличима от несуществующей: агент не узнаёт, что у другого чата есть страница с таким id (S11).
  if (record === undefined || !entitled(request, record)) throw noPage(agentId);
  if (isPaused(record.workKey, record.owner)) throw new AgentOpError('access_denied', 'The human paused agents in this browser panel (paused by the human).');
  return record;
}

export function createPageRegistry(deps: { fromId(id: number): WebContents | null }): PageRegistry {
  /** id агента по работе и вкладке; счёт — свой у каждой работы. */
  const ids = new Map<string, string>();
  const counters = new Map<string, number>();
  /** Страницы панелей: ключ — работа и страница (`bp-…` уникален на окно, но счёт `agentIdFor` — на работу). */
  const pages = new Map<string, PageRecord>();
  /** Приостановленные панели: работа и хозяин. */
  const paused = new Set<string>();
  /** Поколение документа окна из последнего `hello`; до него записи не принимаются. */
  let generation: string | null = null;

  function agentIdFor(workKey: string, tabId: string): string {
    const key = `${workKey}\n${tabId}`;
    const known = ids.get(key);
    if (known !== undefined) return known;
    const next = (counters.get(workKey) ?? 0) + 1;
    counters.set(workKey, next);
    const id = `t${next}`;
    ids.set(key, id);
    return id;
  }

  const isPaused = (workKey: string, owner: BrowserOwner): boolean => paused.has(panelKey(workKey, owner));

  return {
    agentIdFor,
    register(e) {
      if (e.kind === 'hello') {
        generation = e.generation;
        pages.clear();
        paused.clear();
        return;
      }
      if (e.generation !== generation) return;
      if (e.kind === 'gone') {
        pages.delete(pageKey(e.workKey, e.pageId));
        return;
      }
      if (e.kind === 'paused') {
        if (e.paused) paused.add(panelKey(e.workKey, e.owner));
        else paused.delete(panelKey(e.workKey, e.owner));
        return;
      }
      const key = pageKey(e.workKey, e.pageId);
      const previous = pages.get(key);
      // Хозяина и гостя страницы окно не меняет: это либо запоздавшая чужая запись, либо подмена.
      if (previous !== undefined && ownerId(previous.owner) !== ownerId(e.owner)) return;
      if (e.webContentsId !== null && [...pages].some(([otherKey, other]) => otherKey !== key && other.webContentsId === e.webContentsId)) return;
      const contents = e.webContentsId === null ? null : deps.fromId(e.webContentsId);
      pages.set(key, {
        agentId: agentIdFor(e.workKey, e.pageId),
        webContentsId: e.webContentsId,
        workKey: e.workKey,
        owner: e.owner,
        pageId: e.pageId,
        visible: e.visible,
        lastUrl: contents?.getURL() ?? previous?.lastUrl ?? '',
        lastTitle: contents?.getTitle() ?? previous?.lastTitle ?? '',
        humanBusy: e.humanBusy === true,
        seen: e.visible || previous?.seen === true,
      });
    },
    pageOf(request, agentId) {
      const workKey = workKeyOf(request.ref.projectPath, request.ref.workId);
      const record = [...pages.values()].find((candidate) => candidate.workKey === workKey && candidate.agentId === agentId);
      return accessiblePage(request, agentId, record, isPaused);
    },
    live(record) {
      if (record.webContentsId === null) return null;
      const contents = deps.fromId(record.webContentsId);
      return contents === null || contents.isDestroyed() ? null : contents;
    },
    fresh(record) {
      return pages.get(pageKey(record.workKey, record.pageId));
    },
    isPaused,
    pauseFor(webContentsId) {
      const record = [...pages.values()].find((candidate) => candidate.webContentsId === webContentsId);
      if (record === undefined) return null;
      paused.add(panelKey(record.workKey, record.owner));
      return record;
    },
    listed(request) {
      const workKey = workKeyOf(request.ref.projectPath, request.ref.workId);
      const records = [...pages.values()]
        .filter((record) => record.workKey === workKey && entitled(request, record) && !isPaused(record.workKey, record.owner))
        .sort(byAgentId);
      // Работа известна реестру, если о ней приходила хоть одна запись (страница или пауза); иначе пустой список — не «страниц нет».
      const known = [...pages.values()].some((record) => record.workKey === workKey) || [...paused].some((key) => key.startsWith(`${workKey}\n`));
      return { records, known };
    },
  };
}

export interface ListTabsDeps {
  inspector: Pick<Inspector, 'send'>;
  emulation: Pick<Emulation, 'current'>;
}

/** Размер вьюпорта; зависший гость отдаёт `null` через `metricsMs`, а не держит весь `tabs`. */
async function viewportOf(deps: ListTabsDeps, id: number): Promise<BrowserAgentTabInfo['viewport']> {
  const spec = deps.emulation.current(id);
  if (spec !== null) {
    const { width, height } = viewportSize(spec);
    return { width, height, emulated: true };
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const metrics = await Promise.race([
      deps.inspector.send<LayoutMetrics>(id, 'Page.getLayoutMetrics'),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), AGENT_LIMITS.metricsMs);
      }),
    ]);
    if (metrics === null) return null;
    return { width: Math.round(metrics.cssLayoutViewport.clientWidth), height: Math.round(metrics.cssLayoutViewport.clientHeight), emulated: false };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function listTabs(registry: PageRegistry, deps: ListTabsDeps, request: BrowserAgentOpEvent): Promise<{ tabs: BrowserAgentTabInfo[]; notes: string[] }> {
  const { records, known, note } = registry.listed(request);
  const tabs = await Promise.all(
    records.map(async (record): Promise<BrowserAgentTabInfo> => {
      // Гость без документа (первая загрузка ждёт человека) — страница не загружена: показывать у него нечего, а отладчик
      // до ответа сервера молчит.
      const contents = registry.documentless?.(record) === true ? null : registry.live(record);
      const loaded = contents !== null && !contents.isCrashed();
      if (contents !== null) {
        record.lastUrl = contents.getURL();
        record.lastTitle = contents.getTitle();
      }
      return {
        id: record.agentId,
        owner: record.owner,
        // Любые сайты (решение владельца 2026-10-20): адрес и заголовок — с маской секретов.
        url: urlForAgent(record.lastUrl),
        title: redactSecretsInText(redactUrlsInText(record.lastTitle)).slice(0, TITLE_LIMIT),
        viewport: loaded && record.webContentsId !== null ? await viewportOf(deps, record.webContentsId) : null,
        loaded,
        // Невыгруженную, но невидимую страницу человек не видит; незагруженную — тем более.
        visible: loaded && record.visible,
        loopback: isLoopbackUrl(record.lastUrl),
      };
    }),
  );
  return { tabs, notes: [...(tabs.length === 0 && !known ? [UNKNOWN_WORK_NOTE] : []), ...(note === undefined ? [] : [note])] };
}
