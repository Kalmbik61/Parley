/**
 * Контекст вкладки, которую смотрит участник: проверка допуска после await, маска до приватной выдачи гостю. Инспектор
 * общий с окном владельца, поэтому журнал здесь не очищается и запись не выключается — участнику идут только записи,
 * появившиеся после его включения.
 */
import type { WebContents } from 'electron';
import { guestClientMessageSchema, guestServerMessageSchema, type GuestBrowserCommand, type GuestBrowserEvent } from '@parley/protocol/remote';
import annotateScript from './guest-annotate.js?raw';
import domScript from './guest-dom.js?raw';
import pickScript from './guest-pick.js?raw';
import { readPositions, validateAnnotationPick } from './annotate.js';
import { GUEST_WORLD_ID, PICK_LIMITS, validatePick } from './design-mode.js';
import { elementInfo, withTimeout, type ElementInfo } from './element-info.js';
import { cutCodePoints, documentPoint, finite, type Point } from './guest-data.js';
import type { GuestContextHandler, GuestContextTarget, GuestInspector, GuestPage } from './guest-presenter.js';
import { DEVTOOLS_LIMITS, type ConsoleEntry, type NetworkEntry, type ResponseBody } from '../../shared/browser-devtools.js';
import { isSecretName, redactBody, redactSecretsInText, unmaskableJson } from '../../shared/redact.js';

/** Номера и рамки участника — своим цветом: у владельца они #f59e0b, у Select #3b82f6. */
const GUEST_MARK_COLOR = '#7c3aed';
// Один мир и один префикс на оба скрипта: по `__parleyGuest` они не ставят перехватчиков ввода.
const GUEST_SCRIPT = `globalThis.__parleyGuest = ${JSON.stringify({ color: GUEST_MARK_COLOR })};\n${domScript}\n`;
const ANNOTATE_SCRIPT = `${GUEST_SCRIPT}${annotateScript}\n;`;
const PICK_SCRIPT = `${GUEST_SCRIPT}${pickScript}\n;`;
const UNHOVER = 'globalThis.__parleyAnnotate?.unhover(), globalThis.__parleyGuestPick?.unhover()';

type Mark = Extract<GuestBrowserEvent, { type: 'browser.marked' }>['target'];
type MarkCommand = Extract<GuestBrowserCommand, { type: 'browser.move' | 'browser.unhover' | 'browser.mark' | 'browser.pins' }>;
type Diagnostic = Extract<GuestBrowserEvent, { type: 'browser.diagnostics' }>;
type SentConsole = Diagnostic['console'][number];
type SentNetwork = Diagnostic['network'][number];
const OMITTED = '[body omitted: unsupported, unavailable or incomplete]';
const TRUNCATED = '[truncated]';
/** Тело в одном сообщении: предел строки протокола — 16 КиБ, с запасом на пометку обрезки. */
const BODY_BYTES = 15_000;

function clipped(text: string, limit: number): string {
  const result = cutCodePoints(text.replace(/[\uD800-\uDFFF]/gu, '\uFFFD'), limit);
  return result.cut ? result.text + TRUNCATED : result.text;
}

// У гостя нет нужды передавать query/fragment или credentials даже под несекретным именем.
function safeUrl(value: string): string | undefined {
  try {
    const url = new URL(value);
    if (!['https:', 'http:'].includes(url.protocol)) return undefined;
    url.username = ''; url.password = ''; url.search = ''; url.hash = '';
    return url.href;
  } catch { return undefined; }
}

function safeText(value: string, limit = 2000): string {
  return clipped(redactSecretsInText(value)
    .replace(/\bfile:\/\/[^\s'"`<>]+/gi, '[local URL omitted]')
    .replace(/\b(?:https?|wss?):\/\/(?:<redacted>|[^\s'"`<>])+/gi, url => safeUrl(url) ?? '[URL omitted]')
    .replace(/(^|[\s'"`(])(\/[^\s'"`<>?#]*)(?:[?#](?:<redacted>|[^\s'"`<>])*)/g, '$1$2'), limit);
}

/** `clipped` по байтам: строка протокола считает UTF-8, а не символы. */
function fit(value: string, bytes = BODY_BYTES): string {
  let limit = bytes;
  let result = clipped(value, limit);
  while (Buffer.byteLength(result) > bytes + TRUNCATED.length) { limit = Math.floor(limit / 2); result = clipped(value, limit); }
  return result;
}

/** Тело запроса или ответа участнику: только JSON и формы — их значения секретных полей маска видит; прочее не идёт. */
function maskedBody(body: string, mime: string | null): string {
  if (unmaskableJson(body, mime)) return OMITTED;
  const json = /^\s*[[{]/.test(body) || (mime !== null && /json/i.test(mime));
  const form = (mime !== null && /^application\/x-www-form-urlencoded(?:\s*;|$)/i.test(mime)) ||
    ((mime === null || /^text\/plain(?:\s*;|$)/i.test(mime)) && /^[^=&\s]+=[^&\s]*(&[^=&\s]+=[^&\s]*)*$/.test(body));
  if (!json && !form) return OMITTED;
  return fit(safeText(redactBody(body, mime), BODY_BYTES));
}

const contentType = (headers: NetworkEntry['requestHeaders']) => headers.find(([name]) => name.toLowerCase() === 'content-type')?.[1] ?? null;

/** Без cookies, авторизации и прочих секретных заголовков; у остальных значений — без query и локальных адресов. */
function safeHeaders(headers: NetworkEntry['requestHeaders']): SentNetwork['requestHeaders'] {
  return headers.filter(([name]) => !isSecretName(name)).slice(0, 32).map(([name, value]) => {
    const plain = /^(?:referer|location|content-location)$/i.test(name) ? value.split(/[?#]/)[0]! : value;
    return [clipped(name, 100), fit(safeText(plain, 500), 1000)];
  });
}

function safePlace(place: { url: string; line: number; column: number }): { url: string; line: number; column: number } | null {
  const url = safeUrl(place.url);
  return url && url.length <= 4096 ? { url, line: Math.max(0, place.line), column: Math.max(0, place.column) } : null;
}

function safeConsole(entry: ConsoleEntry, count: number): SentConsole {
  return {
    id: entry.id, epoch: entry.epoch, ts: entry.ts, level: entry.level, origin: entry.origin,
    text: fit(safeText(entry.text, 4000), 8000), location: entry.location && safePlace(entry.location), count,
    stack: entry.stack.slice(0, DEVTOOLS_LIMITS.stackFrames).flatMap(frame => {
      const place = safePlace(frame);
      return place ? [{ fn: clipped(safeText(frame.fn, 200), 200), ...place }] : [];
    }),
  };
}

function safeNetwork(entry: NetworkEntry): SentNetwork | null {
  const url = safeUrl(entry.url);
  if (!url || url.length > 4096) return null;
  const body = entry.postData;
  return {
    id: entry.id, epoch: entry.epoch, ts: entry.ts, method: clipped(entry.method, 20), url, kind: entry.kind,
    status: entry.status, statusText: clipped(safeText(entry.statusText, 200), 200),
    failure: entry.failure && { reason: entry.failure.reason, text: fit(safeText(entry.failure.text, 500), 1000) },
    mimeType: entry.mimeType === null ? null : clipped(entry.mimeType, 100),
    encodedBytes: entry.encodedBytes, durationMs: entry.durationMs, fromCache: entry.fromCache,
    // Адрес сервера — сеть компьютера владельца.
    remoteAddress: null,
    requestHeaders: safeHeaders(entry.requestHeaders), responseHeaders: safeHeaders(entry.responseHeaders),
    hasPostData: entry.hasPostData,
    postData: !entry.hasPostData ? null : body === null || body.length >= DEVTOOLS_LIMITS.postData ? OMITTED : maskedBody(body, contentType(entry.requestHeaders)),
    masked: true,
  };
}

/** Номера записей и эпох для участника вместо `id` и `epoch` журнала (G52, N1); не повторяются, пока жив main. */
let sequence = 0;

interface State {
  target: GuestContextTarget;
  enabled: boolean;
  remove: (() => void) | undefined;
  busy: boolean;
  dirty: boolean;
  /** Отданные участнику записи: ключ — запись журнала; её вид на момент отправки и номер для участника. Тело — только у них. */
  sent: Map<string, { mark: string; no: number }>;
  /** Записи, бывшие в журнале до включения: ключ — запись, значение — сколько раз она повторилась. */
  before: Map<string, number>;
}

export function createGuestContext(options: {
  page(id: string): GuestPage | null;
  inspector: GuestInspector;
  emit(msg: GuestBrowserEvent): void;
}): GuestContextHandler {
  const { inspector } = options;
  const states = new Map<string, State>();
  /** Страницы, где работали скрипты участника: конец показа снимает с них его метки. */
  const touched = new Set<WebContents>();
  let closed = false;
  const run = async (contents: WebContents, code: string): Promise<unknown> => {
    if (contents.isDestroyed()) return null;
    touched.add(contents);
    try { return await withTimeout<unknown>(contents.executeJavaScriptInIsolatedWorld(GUEST_WORLD_ID, [{ code }]), PICK_LIMITS.scriptMs, null); }
    catch { return null; }
  };
  const owned = (s: State) => !closed && states.get(s.target.page.id) === s &&
    options.page(s.target.page.id) === s.target.page && !s.target.page.contents.isDestroyed();
  const epochs = new Map<string, number>();
  const epochNo = (pageId: string, epoch: number): number => {
    const key = `${pageId}:${epoch}`;
    let no = epochs.get(key);
    if (no === undefined) epochs.set(key, no = ++sequence);
    return no;
  };
  const invalidate = (pageId: string) => {
    const s = states.get(pageId);
    if (!s) return;
    states.delete(pageId); s.enabled = false; s.remove?.(); s.sent.clear(); s.before.clear();
    // Подсветка под курсором участника не остаётся на странице, которую он уже не ведёт.
    if (touched.has(s.target.page.contents)) void run(s.target.page.contents, UNHOVER);
  };
  const verify = async (s: State) => {
    if (!owned(s)) return false;
    let allowed = false;
    try { allowed = await withTimeout(s.target.verify(), PICK_LIMITS.scriptMs, false); } catch { /* Закрытый допуск. */ }
    if (!owned(s)) return false;
    if (!allowed) { invalidate(s.target.page.id); return false; }
    return true;
  };
  const emit = (value: GuestBrowserEvent) => {
    const parsed = guestServerMessageSchema.safeParse(value);
    if (parsed.success) options.emit(parsed.data as GuestBrowserEvent);
  };
  /** Новые и изменившиеся записи после включения — сообщениями не длиннее предела протокола. */
  const diagnostics = (s: State): Diagnostic[] => {
    const snapshot = inspector.snapshot(s.target.page.contents.id);
    const epoch = epochNo(s.target.page.id, snapshot?.epoch ?? 0);
    const empty = (): Diagnostic => ({ type: 'browser.diagnostics', pageId: s.target.page.id, geometryId: s.target.geometryId, enabled: true, epoch, console: [], network: [] });
    const messages = [empty()];
    const add = <K extends 'console' | 'network'>(kind: K, entry: Diagnostic[K][number]) => {
      let message = messages.at(-1)!;
      (message[kind] as unknown[]).push(entry);
      if (guestServerMessageSchema.safeParse(message).success) return;
      message[kind].pop();
      message = empty();
      (message[kind] as unknown[]).push(entry);
      // Запись, которая не влезает и одна, не идёт вовсе: пустую пачку она не займёт.
      if (guestServerMessageSchema.safeParse(message).success) messages.push(message);
    };
    /** Номер участника для новой или изменившейся записи; `null` — без изменений. */
    const changed = (key: string, mark: string): number | null => {
      const before = s.sent.get(key);
      if (before?.mark === mark) return null;
      const no = before?.no ?? ++sequence;
      s.sent.set(key, { mark, no });
      return no;
    };
    const live = new Set<string>();
    for (const entry of snapshot?.console ?? []) {
      const key = `c:${entry.epoch}:${entry.id}`;
      const count = entry.count - (s.before.get(key) ?? 0);
      live.add(key);
      if (entry.epoch !== snapshot?.epoch || count <= 0) continue;
      const no = changed(key, String(count));
      if (no !== null) add('console', { ...safeConsole(entry, count), id: no, epoch });
    }
    for (const entry of snapshot?.network ?? []) {
      const key = `n:${entry.epoch}:${entry.id}`;
      live.add(key);
      if (entry.epoch !== snapshot?.epoch || s.before.has(key) || (entry.durationMs === null && entry.failure === null)) continue;
      const no = changed(key, `${entry.status}:${entry.durationMs}:${entry.encodedBytes}:${entry.postData?.length}`);
      if (no === null) continue;
      const found = safeNetwork(entry);
      const safe = found && { ...found, id: String(no), epoch };
      // Слишком длинные заголовки и тело не должны уронить саму запись.
      if (safe) add('network', guestServerMessageSchema.safeParse({ ...empty(), network: [safe] }).success ? safe : { ...safe, requestHeaders: [], responseHeaders: [], postData: safe.hasPostData ? OMITTED : null });
    }
    for (const key of s.sent.keys()) if (!live.has(key)) s.sent.delete(key);
    return messages.filter(message => message.console.length > 0 || message.network.length > 0);
  };
  const flush = async (s: State) => {
    if (s.busy) return;
    s.busy = true;
    try {
      while (s.dirty && s.enabled && owned(s)) {
        s.dirty = false;
        if (!await verify(s) || !s.enabled) return;
        const messages = diagnostics(s);
        for (const message of messages) {
          if (!await verify(s) || !s.enabled) return;
          emit(message);
        }
      }
    } finally { s.busy = false; }
  };
  /** Тело ответа записанного запроса: читается в момент клика участника, маска — та же, что у тела запроса. */
  const body = async (s: State, msg: Extract<GuestBrowserCommand, { type: 'browser.body' }>) => {
    if (!await verify(s)) return;
    const { id } = s.target.page.contents;
    const reply = (result: Extract<GuestBrowserEvent, { type: 'browser.bodied' }>['body']) =>
      emit({ type: 'browser.bodied', pageId: msg.pageId, geometryId: msg.geometryId, seq: msg.seq, body: result });
    const entry = s.enabled ? inspector.snapshot(id)?.network.find(value => {
      const sent = s.sent.get(`n:${value.epoch}:${value.id}`);
      return sent !== undefined && String(sent.no) === msg.entryId && safeUrl(value.url) !== undefined;
    }) : undefined;
    if (!entry) return reply(null);
    const raw: ResponseBody | null = await inspector.responseBody(id, entry.id, DEVTOOLS_LIMITS.panelBody);
    // Допуск отозвали или запись выключили, пока тело читалось, — участнику ничего не идёт.
    if (!await verify(s) || !s.enabled) return;
    if (!raw) return reply(null);
    if (raw.base64) return reply({ text: '', base64: true, truncated: true, masked: true });
    const text = raw.text === '' ? '' : maskedBody(raw.text, entry.mimeType);
    reply({ text, base64: false, truncated: raw.truncated || text.endsWith(TRUNCATED), masked: true });
  };

  // Всё со страницы уходит другому человеку: значения полей и секреты закрыты, путей исходников нет.
  const maskedHtml = (value: string) => safeText(value
    .replace(/\svalue="[^"]*("|$)/gi, ' value=""')
    .replace(/(<textarea\b[^>]*>)[\s\S]*?(<\/textarea>|$)/gi, '$1$2'), 8000);
  const elementData = (
    data: { selector: string; text: string; html: string; styles: Record<string, string> },
    info: ElementInfo,
  ) => ({
    selector: safeText(data.selector, 1024), text: safeText(data.text, 500), html: maskedHtml(data.html),
    styles: Object.fromEntries(Object.entries(data.styles).map(([name, value]) => [name, safeText(value, 500)])),
    ...(info.role === undefined ? {} : { role: safeText(info.role, 100) }),
    ...(info.name === undefined ? {} : { name: safeText(info.name, 500) }),
    ...(info.react === undefined ? {} : { react: info.react.map(item => ({ name: safeText(item.name, 100), source: null, approx: false as const })) }),
  });
  const info = (contents: WebContents, point: Point | null, scroll: Point, selector: string) =>
    withTimeout<ElementInfo>(elementInfo(inspector, contents.id, documentPoint(point, scroll), selector), PICK_LIMITS.infoMs, {});

  const mark = async (contents: WebContents, mode: 'select' | 'annotate', at: number[]): Promise<Mark> => {
    if (mode === 'select') {
      const pick = validatePick(await run(contents, `${PICK_SCRIPT}globalThis.__parleyGuestPick.at(${at[2]}, ${at[3]})`));
      if (!pick) return null;
      const { width, height } = pick.viewport;
      return {
        kind: 'select', ...elementData(pick, await info(contents, pick.point, pick.scroll, pick.selector)),
        rect: { x: pick.rect.x / width, y: pick.rect.y / height, width: pick.rect.width / width, height: pick.rect.height / height },
        viewport: pick.viewport,
      };
    }
    const pick = validateAnnotationPick(await run(contents, `${ANNOTATE_SCRIPT}globalThis.__parleyAnnotate.at(${at.join(', ')})`));
    if (!pick || pick.kind === 'edit') return pick;
    if (pick.kind === 'region') {
      return { ...pick, elements: pick.elements.map(item => ({ selector: safeText(item.selector, 1024), text: safeText(item.text, 500) })) };
    }
    const { point, scroll, key, anchor, viewport } = pick;
    return { kind: 'element', key, anchor, viewport, ...elementData(pick, await info(contents, point, scroll, pick.selector)) };
  };

  /** Команды режимов участника: на страницу они не идут — main зовёт скрипты мира участника по долям кадра. */
  const markCommand = async (s: State, msg: MarkCommand) => {
    const { contents } = s.target.page;
    const { width, height } = s.target.size;
    const reply = { pageId: msg.pageId, geometryId: msg.geometryId };
    if ((msg.type === 'browser.move' && !msg.inspect) || !await verify(s)) return;
    if (msg.type === 'browser.unhover') { await run(contents, UNHOVER); return; }
    if (msg.type === 'browser.move') {
      if (msg.x >= width || msg.y >= height) return;
      const [script, api] = msg.inspect === 'select' ? [PICK_SCRIPT, '__parleyGuestPick'] : [ANNOTATE_SCRIPT, '__parleyAnnotate'];
      await run(contents, `${script}globalThis.${api}.hover(${msg.x / width}, ${msg.y / height})`);
      if (await verify(s)) emit({ type: 'browser.moved', ...reply, seq: msg.seq, rect: null });
      return;
    }
    if (msg.type === 'browser.mark') {
      if (msg.x >= width || msg.y >= height || msg.toX >= width || msg.toY >= height) return;
      const target = await mark(contents, msg.mode, [msg.x / width, msg.y / height, msg.toX / width, msg.toY / height]);
      if (await verify(s)) emit({ type: 'browser.marked', ...reply, seq: msg.seq, target });
      return;
    }
    // Номера и ключи прошли схему протокола — JSON в коде скрипта безопасен. Новый документ без скрипта отвечает null.
    const positions = readPositions(await run(contents, `${UNHOVER}, globalThis.__parleyAnnotate?.sync(${JSON.stringify(msg.pins)}) ?? null`), msg.pins);
    if (!await verify(s)) return;
    const frameSeq = await s.target.refresh();
    if (await verify(s)) emit({ type: 'browser.pinned', ...reply, seq: msg.seq, frameSeq, positions });
  };

  return {
    invalidate,
    dispose() {
      for (const id of states.keys()) invalidate(id);
      closed = true;
      for (const contents of touched) void run(contents, `globalThis.__parleyAnnotate?.sync([]), ${UNHOVER}`);
      touched.clear();
    },
    async command(msg, target) {
      if (closed || !guestClientMessageSchema.safeParse(msg).success || msg.pageId !== target.page.id || msg.geometryId !== target.geometryId ||
        options.page(msg.pageId) !== target.page || !finite(target.size.width) || !finite(target.size.height) || target.size.width <= 0 || target.size.height <= 0) return;
      let s = states.get(msg.pageId);
      if (s && s.target.geometryId !== msg.geometryId) { invalidate(msg.pageId); s = undefined; }
      if (!s) {
        s = { target, enabled: false, remove: undefined, busy: false, dirty: false, sent: new Map(), before: new Map() };
        states.set(msg.pageId, s);
      }
      if (msg.type === 'browser.capture') {
        if (!msg.enabled) {
          invalidate(msg.pageId);
          const disabled = s;
          // Проверка разрешения перед пустым подтверждением; старые записи уже уничтожены.
          if (!closed && await target.verify() && !closed && !states.has(msg.pageId) && options.page(msg.pageId) === target.page) {
            emit({ type: 'browser.diagnostics', pageId: msg.pageId, geometryId: disabled.target.geometryId, enabled: false, epoch: 0, console: [], network: [] });
          }
          return;
        }
        if (s.enabled || !await verify(s)) return;
        s.enabled = true;
        try {
          await inspector.startCapture(target.page.contents.id);
          const snapshot = inspector.snapshot(target.page.contents.id);
          for (const entry of snapshot?.console ?? []) s.before.set(`c:${entry.epoch}:${entry.id}`, entry.count);
          for (const entry of snapshot?.network ?? []) s.before.set(`n:${entry.epoch}:${entry.id}`, 1);
        }
        catch { if (owned(s)) invalidate(msg.pageId); return; }
        if (!await verify(s) || !s.enabled) return;
        s.remove = inspector.onBatch(batch => {
          if (batch.webContentsId !== target.page.contents.id || !s.enabled || !owned(s)) return;
          s.dirty = true; void flush(s).catch(() => { if (owned(s)) invalidate(msg.pageId); });
        });
        // Подтверждение включения — пустая пачка: записи до него участнику не идут.
        emit({ type: 'browser.diagnostics', pageId: msg.pageId, geometryId: msg.geometryId, enabled: true, epoch: epochNo(msg.pageId, inspector.snapshot(target.page.contents.id)?.epoch ?? 0), console: [], network: [] });
        s.dirty = true; await flush(s);
        return;
      }
      if (msg.type === 'browser.body') { await body(s, msg); return; }
      await markCommand(s, msg);
    },
  };
}
