/**
 * Контекст вкладки, которую смотрит участник: проверка допуска после await, маска до приватной выдачи гостю. Инспектор
 * общий с окном владельца, поэтому журнал здесь не очищается и запись не выключается — участнику идут только записи,
 * появившиеся после его включения.
 */
import { randomUUID } from 'node:crypto';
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
import { DEVTOOLS_LIMITS, type NetworkEntry } from '../../shared/browser-devtools.js';
import { redactBody, redactSecretsInText, unmaskableJson } from '../../shared/redact.js';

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
type Entry = Diagnostic['entries'][number];
const OMITTED = '[body omitted: unsupported, unavailable or incomplete]';
const TRUNCATED = '[truncated]';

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

function requestBody(entry: NetworkEntry): string | undefined {
  if (!entry.hasPostData) return undefined;
  const body = entry.postData;
  const mime = entry.requestHeaders.find(([name]) => name.toLowerCase() === 'content-type')?.[1] ?? null;
  if (body === null || body.length >= DEVTOOLS_LIMITS.postData || unmaskableJson(body, mime)) return OMITTED;
  const json = /^\s*[[{]/.test(body) || (mime !== null && /json/i.test(mime));
  const form = (mime !== null && /^application\/x-www-form-urlencoded(?:\s*;|$)/i.test(mime)) ||
    ((mime === null || /^text\/plain(?:\s*;|$)/i.test(mime)) && /^[^=&\s]+=[^&\s]*(&[^=&\s]+=[^&\s]*)*$/.test(body));
  if (!json && !form) return OMITTED;
  return safeText(redactBody(body, mime), 8000);
}

interface State {
  target: GuestContextTarget;
  enabled: boolean;
  remove: (() => void) | undefined;
  busy: boolean;
  dirty: boolean;
  ids: Map<string, string>;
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
  const invalidate = (pageId: string) => {
    const s = states.get(pageId);
    if (!s) return;
    states.delete(pageId); s.enabled = false; s.remove?.(); s.ids.clear(); s.before.clear();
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
  const diagnostics = (s: State): Diagnostic => {
    const entries: Entry[] = [];
    let truncated = false;
    const message: Diagnostic = { type: 'browser.diagnostics', pageId: s.target.page.id, geometryId: s.target.geometryId, enabled: true, entries };
    const snapshot = inspector.snapshot(s.target.page.contents.id);
    const seen = new Set<string>();
    const id = (key: string) => {
      seen.add(key);
      let value = s.ids.get(key);
      if (!value) { value = randomUUID(); s.ids.set(key, value); }
      return value;
    };
    const add = (entry: Entry) => {
      if (entries.length >= 99) { truncated = true; return; }
      entries.push(entry);
      if (!guestServerMessageSchema.safeParse(message).success) { entries.pop(); truncated = true; }
    };
    for (const entry of snapshot?.console ?? []) {
      if (entry.epoch !== snapshot?.epoch || entry.count <= (s.before.get(`c:${entry.epoch}:${entry.id}`) ?? 0)) continue;
      add({ id: id(`c:${entry.epoch}:${entry.id}`), kind: 'console', text: safeText(entry.text) });
    }
    for (const entry of snapshot?.network ?? []) {
      if (entry.epoch !== snapshot?.epoch || s.before.has(`n:${entry.epoch}:${entry.id}`) || (entry.durationMs === null && entry.failure === null)) continue;
      const url = safeUrl(entry.url);
      if (!url) continue;
      add({ id: id(`n:${entry.epoch}:${entry.id}`), kind: 'network', method: entry.method, url,
        ...(entry.status === null ? {} : { status: entry.status }),
        ...(entry.durationMs === null ? {} : { durationMs: entry.durationMs }),
        text: safeText(entry.failure?.text ?? entry.statusText),
        ...(entry.hasPostData ? { body: requestBody(entry) } : {}),
      });
    }
    for (const key of s.ids.keys()) if (!seen.has(key)) s.ids.delete(key);
    if (truncated) {
      const marker: Entry = { id: 'truncated', kind: 'console', text: '[truncated: entries omitted]' };
      entries.push(marker);
      while (!guestServerMessageSchema.safeParse(message).success && entries.length > 1) entries.splice(entries.length - 2, 1);
    }
    return message;
  };
  const flush = async (s: State) => {
    if (s.busy) return;
    s.busy = true;
    try {
      while (s.dirty && s.enabled && owned(s)) {
        s.dirty = false;
        if (!await verify(s) || !s.enabled) return;
        const message = diagnostics(s);
        if (!await verify(s) || !s.enabled) return;
        emit(message);
      }
    } finally { s.busy = false; }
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
        s = { target, enabled: false, remove: undefined, busy: false, dirty: false, ids: new Map(), before: new Map() };
        states.set(msg.pageId, s);
      }
      if (msg.type === 'browser.capture') {
        if (!msg.enabled) {
          invalidate(msg.pageId);
          const disabled = s;
          // Проверка разрешения перед пустым подтверждением; старые записи уже уничтожены.
          if (!closed && await target.verify() && !closed && !states.has(msg.pageId) && options.page(msg.pageId) === target.page) {
            emit({ type: 'browser.diagnostics', pageId: msg.pageId, geometryId: disabled.target.geometryId, enabled: false, entries: [] });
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
        s.dirty = true; await flush(s);
        return;
      }
      await markCommand(s, msg);
    },
  };
}
