/**
 * Контекст вкладки, которую смотрит участник: проверка допуска после await, маска до приватной выдачи гостю. Инспектор
 * общий с окном владельца, поэтому журнал здесь не очищается и запись не выключается — участнику идут только записи,
 * появившиеся после его включения.
 */
import { randomUUID } from 'node:crypto';
import { guestClientMessageSchema, guestServerMessageSchema, type GuestBrowserEvent } from '@parley/protocol/remote';
import domScript from './guest-dom.js?raw';
import { PICK_LIMITS, PICK_WORLD_ID } from './design-mode.js';
import { withTimeout } from './element-info.js';
import { finite, isRecord, readRect, cutCodePoints } from './guest-data.js';
import type { GuestContextHandler, GuestContextTarget, GuestInspector, GuestPage } from './guest-presenter.js';
import { DEVTOOLS_LIMITS, type NetworkEntry } from '../../shared/browser-devtools.js';
import { redactBody, redactSecretsInText, unmaskableJson } from '../../shared/redact.js';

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
  pick: number;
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
  let closed = false;
  const owned = (s: State) => !closed && states.get(s.target.page.id) === s &&
    options.page(s.target.page.id) === s.target.page && !s.target.page.contents.isDestroyed();
  const invalidate = (pageId: string) => {
    const s = states.get(pageId);
    if (!s) return;
    states.delete(pageId); s.enabled = false; s.remove?.(); s.ids.clear(); s.before.clear();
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

  return {
    invalidate,
    dispose() { for (const id of states.keys()) invalidate(id); closed = true; },
    async command(msg, target) {
      if (closed || !guestClientMessageSchema.safeParse(msg).success || msg.pageId !== target.page.id || msg.geometryId !== target.geometryId ||
        options.page(msg.pageId) !== target.page || !finite(target.size.width) || !finite(target.size.height) || target.size.width <= 0 || target.size.height <= 0) return;
      let s = states.get(msg.pageId);
      if (s && s.target.geometryId !== msg.geometryId) { invalidate(msg.pageId); s = undefined; }
      if (!s) {
        s = { target, enabled: false, remove: undefined, busy: false, dirty: false, pick: 0, ids: new Map(), before: new Map() };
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
      const inspecting = msg.type === 'browser.move';
      if (inspecting && !msg.inspect) return;
      const pick = inspecting ? undefined : ++s.pick;
      if (msg.x >= target.size.width || msg.y >= target.size.height || !await verify(s)) return;
      // Только фиксированный код и числовые координаты; нет DOM событий, HTML, значений полей или id/class в метках.
      const code = `${inspecting ? '' : domScript}\n(() => {
        const width = window.innerWidth, height = window.innerHeight;
        const x = ${msg.x} / ${target.size.width} * width, y = ${msg.y} / ${target.size.height} * height;
        const el = document.elementFromPoint(x, y);
        if (!el || !el.isConnected) return null;
        const bounds = el.getBoundingClientRect();
        const rect = {
          x: Math.max(0, bounds.x) / width * ${target.size.width}, y: Math.max(0, bounds.y) / height * ${target.size.height},
          width: Math.max(0, Math.min(width, bounds.x + bounds.width) - Math.max(0, bounds.x)) / width * ${target.size.width},
          height: Math.max(0, Math.min(height, bounds.y + bounds.height) - Math.max(0, bounds.y)) / height * ${target.size.height}
        };
        ${inspecting ? 'return rect;' : `
        const path = [];
        for (let node = el; node && path.length < 12; node = node.parentElement) {
          const tag = node.tagName.toLowerCase();
          if (!/^[a-z][a-z0-9-]*$/.test(tag)) return null;
          let n = 1; for (let prev = node.previousElementSibling; prev; prev = prev.previousElementSibling) if (prev.tagName === node.tagName) n++;
          path.unshift(tag + ':nth-of-type(' + n + ')');
        }
        const fields = 'input,textarea,select,option,[contenteditable],script,style,noscript,template';
        let text = '';
        if (!el.closest(fields)) {
          const copy = document.createElement('div');
          const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
          let length = 0;
          for (let node = walker.nextNode(), seen = 0; node && seen < 80 && length < 500; node = walker.nextNode(), seen++) {
            if (node.parentElement?.closest(fields)) continue;
            const value = (node.nodeValue || '').slice(0, 500 - length);
            copy.appendChild(document.createTextNode(value)); length += value.length;
          }
          text = globalThis.__parleyDom.textOf(copy);
        }
        return { selector: path.join(' > '), text, rect };`}
      })()`;
      let result: unknown = null;
      try { result = await withTimeout(target.page.contents.executeJavaScriptInIsolatedWorld(PICK_WORLD_ID, [{ code }]), PICK_LIMITS.scriptMs, null); }
      catch { /* Ошибка измерения подтверждается пустыми границами только при действующем допуске. */ }
      if (msg.type === 'browser.move') {
        if (!await verify(s)) return;
        const measured = readRect(result);
        const rect = measured && measured.width > 0 && measured.height > 0 && measured.x >= 0 && measured.y >= 0 &&
          measured.x <= target.size.width && measured.y <= target.size.height &&
          measured.width <= target.size.width && measured.height <= target.size.height ? measured : null;
        emit({ type: 'browser.moved', pageId: msg.pageId, geometryId: msg.geometryId, seq: msg.seq, rect });
        return;
      }
      if (!owned(s) || s.pick !== pick || !isRecord(result) || typeof result.selector !== 'string' || typeof result.text !== 'string') return;
      const rect = readRect(result.rect);
      if (!rect || rect.width <= 0 || rect.height <= 0 || !await verify(s) || s.pick !== pick) return;
      emit({ type: 'browser.element', pageId: msg.pageId, geometryId: msg.geometryId, x: msg.x, y: msg.y,
        selector: safeText(result.selector, 1024), text: safeText(result.text, 500), rect });
    },
  };
}
