// @vitest-environment jsdom
import type { WebContents } from 'electron';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { guestServerMessageSchema, type GuestBrowserEvent } from '@parley/protocol/remote';
import type { DevtoolsBatch, DevtoolsSnapshot, NetworkEntry, ResponseBody } from '../../shared/browser-devtools.js';
import { requestContext } from '../../shared/context-markdown.js';
import { createGuestContext } from './guest-context.js';
import annotateScript from './guest-annotate.js?raw';
import domScript from './guest-dom.js?raw';
import type { GuestInspector, GuestPage } from './guest-presenter.js';

const geometry = { pageId: 'synthetic-page', geometryId: 'synthetic-geometry' };
const tick = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };
const pending = <T,>() => { let resolve!: (v: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; };
type Diagnostic = Extract<GuestBrowserEvent, { type: 'browser.diagnostics' }>;
const live: Array<ReturnType<typeof createGuestContext>> = [];
// jsdom держит один мир: глобальные имена скриптов меняются местами, а слушатели window общие, как у миров Chromium.
const NAMES = ['__parleyAnnotate', '__parleyGuest', '__parleyGuestPick', '__parleyDom', '__parleyPickCancel'];
const worlds = new Map<number, Record<string, unknown>>();
function inWorld(world: number, code: string): unknown {
  const names = globalThis as unknown as Record<string, unknown>;
  for (const name of NAMES) { delete names[name]; const value = worlds.get(world)?.[name]; if (value !== undefined) names[name] = value; }
  try { return (0, eval)(code); }
  finally { worlds.set(world, Object.fromEntries(NAMES.map(name => [name, names[name]]))); for (const name of NAMES) delete names[name]; }
}

function request(extra: Partial<NetworkEntry> = {}): NetworkEntry {
  return {
    id: 'request', epoch: 1, ts: 1, method: 'POST', url: 'https://site.example/api?token=query-secret#hash-secret', kind: 'fetch',
    status: 500, statusText: 'Failure', failure: null, mimeType: 'text/plain', encodedBytes: 20, durationMs: 5,
    fromCache: false, remoteAddress: '192.0.2.1', requestHeaders: [['Content-Type', 'application/json'], ['Cookie', 'cookie-secret']],
    responseHeaders: [['Set-Cookie', 'response-cookie-secret']], hasPostData: true,
    postData: '{"password":"body-secret","title":"synthetic failure"}', ...extra,
  };
}

function setup() {
  let snapshot: DevtoolsSnapshot = { epoch: 1, capture: 'late', console: [], network: [] };
  const listeners = new Set<(batch: DevtoolsBatch) => void>();
  const inspector = {
    startCapture: vi.fn(async () => {}), stopCapture: vi.fn(async () => {}),
    clear: vi.fn(() => { snapshot = { ...snapshot, console: [], network: [] }; }),
    snapshot: vi.fn(() => snapshot), send: vi.fn(async () => ({})), responseBody: vi.fn(async (): Promise<ResponseBody | null> => null), onBatch: vi.fn((fn: (batch: DevtoolsBatch) => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; }),
  };
  const execute = vi.fn(async (world: number, scripts: Array<{ code: string }>): Promise<unknown> => inWorld(world, scripts[0]!.code));
  const page = { id: geometry.pageId, contents: { id: 42, isDestroyed: () => false, executeJavaScriptInIsolatedWorld: execute } as unknown as WebContents } as GuestPage;
  const events: GuestBrowserEvent[] = [];
  const context = createGuestContext({ page: (id: string) => id === page.id ? page : null, inspector: inspector as unknown as GuestInspector, emit: event => { expect(guestServerMessageSchema.safeParse(event).success).toBe(true); events.push(event); } });
  live.push(context);
  const target = { page, geometryId: geometry.geometryId, size: { width: 400, height: 300 }, verify: vi.fn(async () => true), refresh: vi.fn(async () => 9) };
  return { context, target, events, inspector, execute, listeners,
    capture: (enabled = true) => context.command({ type: 'browser.capture', ...geometry, enabled }, target),
    mark: (mode: 'select' | 'annotate', x = 40, y = 30, toX = x, toY = y) => context.command({ type: 'browser.mark', ...geometry, seq: 3, mode, x, y, toX, toY }, target),
    move: (seq = 7, x = 40, y = 30, inspect: 'select' | 'annotate' = 'annotate') => context.command({ type: 'browser.move', ...geometry, seq, x, y, inspect }, target),
    pins: (pins: Array<{ n: number; key: string }>) => context.command({ type: 'browser.pins', ...geometry, seq: 4, pins }, target),
    marked: () => { const last = events.at(-1); return last?.type === 'browser.marked' ? last.target : undefined; },
    /** Всё, что участник сложил бы по id из присланных пачек. */
    logged: () => {
      const console = new Map<number, Diagnostic['console'][number]>(), network = new Map<string, Diagnostic['network'][number]>();
      for (const event of events) {
        if (event.type !== 'browser.diagnostics') continue;
        for (const entry of event.console) console.set(entry.id, entry);
        for (const entry of event.network) network.set(entry.id, entry);
      }
      return { console: [...console.values()], network: [...network.values()] };
    },
    body: (entryId: string) => context.command({ type: 'browser.body', ...geometry, seq: 8, entryId }, target),
    /** Номер, под которым участнику пришёл запрос с этим путём; настоящий `id` журнала ему не известен. */
    sentId: (path: string): string => {
      for (const event of events) {
        if (event.type !== 'browser.diagnostics') continue;
        const found = event.network.find(entry => entry.url.endsWith(path));
        if (found) return found.id;
      }
      throw new Error(`not sent: ${path}`);
    },
    batch: async (data: Partial<DevtoolsSnapshot>, webContentsId = 42) => {
      snapshot = { ...snapshot, ...data };
      for (const fn of listeners) fn({ ...snapshot, webContentsId, reset: false });
      await tick();
    },
  };
}

afterEach(async () => {
  await Promise.all(live.splice(0).map(c => c.dispose())); worlds.clear(); document.body.innerHTML = '';
  for (const node of [...document.documentElement.children]) if (node !== document.head && node !== document.body) node.remove();
  vi.restoreAllMocks();
});
/** Страница 800 × 600 с кнопкой: попадание по точке всегда в неё. */
function button(html = 'Send') {
  document.body.innerHTML = `<button id="send">${html}</button>`;
  const el = document.querySelector('button')!;
  const hit = vi.fn(() => el); Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: hit });
  Object.defineProperty(document, 'elementsFromPoint', { configurable: true, value: () => [el] });
  vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(800); vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(600);
  const rect = vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({ x: 20, y: 40, left: 20, top: 40, right: 120, bottom: 120, width: 100, height: 80 } as DOMRect);
  // jsdom не считает раскладку: без прямоугольников метка на элементе числилась бы пропавшей.
  vi.spyOn(el, 'getClientRects').mockReturnValue([{}] as unknown as DOMRectList);
  return { el, hit, rect };
}

describe('guest context', () => {
  it('подсветка в режиме идёт в мир участника по долям кадра и не ставит перехватчиков ввода', async () => {
    const t = setup(); const { el, hit } = button(); const added = vi.spyOn(window, 'addEventListener');
    const pageEvent = vi.fn(); for (const name of ['click', 'mousemove', 'pointermove']) el.addEventListener(name, pageEvent);
    await t.move(7, 100, 75, 'annotate'); await t.move(8, 100, 75, 'select');
    expect(hit).toHaveBeenCalledWith(200, 150);
    expect(t.execute.mock.calls.map(call => call[0])).toEqual([1002, 1002]);
    expect(added.mock.calls.map(call => call[0]).filter(type => /pointer|mouse|click|key|contextmenu/.test(type))).toEqual([]);
    expect(t.events).toEqual([7, 8].map(seq => ({ type: 'browser.moved', ...geometry, seq, rect: null })));
    expect(pageEvent).not.toHaveBeenCalled(); expect(t.inspector.startCapture).not.toHaveBeenCalled();
  });

  it('не трогает страницу при закрытом допуске, чужой странице и точке вне кадра', async () => {
    const t = setup(); button();
    await t.context.command({ type: 'browser.mark', ...geometry, pageId: 'foreign-page', seq: 1, mode: 'annotate', x: 1, y: 1, toX: 1, toY: 1 }, t.target);
    expect(t.target.verify).not.toHaveBeenCalled();
    await t.mark('annotate', 40, 30, 400, 30); await t.move(1, 40, 300);
    t.target.verify.mockResolvedValue(false);
    await t.mark('annotate'); await t.move(); await t.pins([]);
    expect(t.execute).not.toHaveBeenCalled(); expect(t.events).toEqual([]);
  });

  it.each(['invalidate', 'dispose', 'revoke'] as const)('не отдаёт метку после await при %s', async mode => {
    const t = setup(); button(); const gate = pending<unknown>(); t.execute.mockReturnValueOnce(gate.promise);
    const mark = t.mark('annotate'); await tick(); expect(t.execute).toHaveBeenCalledOnce();
    if (mode === 'invalidate') t.context.invalidate(geometry.pageId);
    if (mode === 'dispose') await t.context.dispose();
    if (mode === 'revoke') t.target.verify.mockResolvedValueOnce(false);
    gate.resolve({ kind: 'edit', n: 1 }); await mark;
    expect(t.events).toEqual([]);
  });

  it('метка на элементе: данные с маской, значения полей и пути исходников не уходят, страница клика не видит', async () => {
    const t = setup(); const { el } = button('Send<input value="field-secret"><textarea>textarea-secret</textarea><span>token=label-secret</span>');
    const click = vi.fn(); el.addEventListener('click', click);
    await t.mark('annotate');
    expect(t.marked()).toMatchObject({ kind: 'element', key: expect.stringMatching(/^a\d{1,6}$/), text: 'Send token=<redacted>', viewport: { width: 800, height: 600 } });
    expect(JSON.stringify(t.events)).not.toMatch(/field-secret|textarea-secret|label-secret/);
    expect(click).not.toHaveBeenCalled();
    expect(t.execute.mock.calls[0]![0]).toBe(1002);
  });

  it('рамка области, повторный клик по номеру и перерисовка с положениями', async () => {
    const t = setup(); const { rect } = button();
    await t.mark('annotate', 40, 30, 200, 100);
    const region = t.marked(); expect(region).toMatchObject({ kind: 'region', rect: { x: 80, y: 60, width: 320, height: 140 } });
    await t.mark('annotate', 30, 50);
    const element = t.marked(); expect(element).toMatchObject({ kind: 'element' });
    const keys = [region, element].map(mark => (mark as { key: string }).key);
    await t.pins(keys.map((key, i) => ({ n: i + 1, key })));
    expect(t.events.at(-1)).toMatchObject({ type: 'browser.pinned', seq: 4, frameSeq: 9, positions: [{ n: 1, rect: expect.anything() }, { n: 2, rect: { x: 20 / 800, y: 40 / 600, width: 100 / 800, height: 80 / 600 } }] });
    // Страницу прокрутили: метка остаётся у своего элемента; номер участника — у правого верхнего угла.
    rect.mockReturnValue({ x: 20, y: -60, left: 20, top: -60, right: 120, bottom: 20, width: 100, height: 80 } as DOMRect);
    await t.pins(keys.map((key, i) => ({ n: i + 1, key })));
    expect(t.events.at(-1)).toMatchObject({ positions: [{ n: 1 }, { n: 2, rect: { y: -60 / 600 } }] });
    rect.mockReturnValue({ x: 20, y: 40, left: 20, top: 40, right: 120, bottom: 120, width: 100, height: 80 } as DOMRect);
    await t.mark('annotate', 60, 20);
    expect(t.marked()).toEqual({ kind: 'edit', n: 2 });
  });

  it.each([{ width: 400, height: 300 }, { width: 200, height: 150 }, { width: 980, height: 2120 }])('Select: выбор по точке кадра при viewport $width × $height — рамка в долях', async ({ width, height }) => {
    const t = setup(); const { el, hit, rect } = button();
    vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(width); vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(height);
    rect.mockReturnValue({ x: width / 10, y: height / 10, width: width / 2, height: height / 2 } as DOMRect);
    const click = vi.fn(); el.addEventListener('click', click);
    await t.mark('select', 100, 75);
    expect(hit).toHaveBeenCalledWith(width / 4, height / 4);
    expect(t.marked()).toMatchObject({ kind: 'select', text: 'Send', rect: { x: .1, y: .1, width: .5, height: .5 } });
    expect(click).not.toHaveBeenCalled();
  });

  it('пустое место в Select отвечает null', async () => {
    const t = setup(); button(); Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => null });
    await t.mark('select');
    expect(t.events).toEqual([{ type: 'browser.marked', ...geometry, seq: 3, target: null }]);
  });

  it('метка участника и метка владельца на одной странице не стирают друг друга', async () => {
    const t = setup(); button();
    const owner = `${domScript}\n${annotateScript}`;
    void inWorld(1001, owner);
    const own = inWorld(1001, 'globalThis.__parleyAnnotate.at(0.05, 0.1, 0.05, 0.1)') as { key: string };
    await t.mark('annotate', 40, 30);
    const guest = t.marked() as { key: string };
    await t.pins([{ n: 1, key: guest.key }]);
    expect(inWorld(1001, 'globalThis.__parleyAnnotate.count()')).toBe(0);
    inWorld(1001, `globalThis.__parleyAnnotate.sync([{ n: 1, key: '${own.key}' }])`);
    await t.pins([{ n: 1, key: guest.key }]);
    expect(t.events.at(-1)).toMatchObject({ positions: [{ n: 1, rect: expect.anything() }] });
    expect(inWorld(1001, 'globalThis.__parleyAnnotate.count()')).toBe(1);
    // Конец показа снимает только метки участника.
    await t.context.dispose(); await tick();
    expect(inWorld(1002, 'globalThis.__parleyAnnotate.count()')).toBe(0);
    expect(inWorld(1001, 'globalThis.__parleyAnnotate.count()')).toBe(1);
  });

  it('клик владельца во время Annotate участника доходит до страницы и не становится меткой участника', async () => {
    const t = setup(); const { el } = button(); const click = vi.fn(); el.addEventListener('click', click);
    await t.move(); await t.mark('annotate');
    const first = t.marked() as { key: string };
    const event = new MouseEvent('click', { bubbles: true, cancelable: true, clientX: 30, clientY: 60 });
    for (const type of ['pointerdown', 'pointerup']) el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true }));
    el.dispatchEvent(event);
    expect(click).toHaveBeenCalledOnce(); expect(event.defaultPrevented).toBe(false);
    await t.mark('annotate', 40, 30, 200, 100);
    expect((t.marked() as { key: string }).key).toBe(`a${Number(first.key.slice(1)) + 1}`);
  });

  const line = (id: number, text: string, count = 1) => ({ id, epoch: 1, ts: 1, level: 'error' as const, origin: 'console' as const, text, location: null, stack: [], count });

  it('участнику идут только записи после включения: журнал владельца не очищается и не выключается', async () => {
    const t = setup();
    await t.batch({ console: [line(1, 'owner history'), line(2, 'repeated', 3)], network: [request({ id: 'owner-request' })] });
    await t.capture();
    expect(t.events.at(-1)).toMatchObject({ enabled: true, console: [], network: [] });
    expect(t.logged()).toEqual({ console: [], network: [] });
    await t.batch({ console: [line(1, 'owner history'), line(2, 'repeated', 5), line(3, 'fresh')], network: [request({ id: 'owner-request' }), request({ id: 'new-request', url: 'https://site.example/new' })] });
    expect(t.logged()).toMatchObject({ console: [{ text: 'repeated', count: 2 }, { text: 'fresh', count: 1 }], network: [{ url: 'https://site.example/new' }] });
    expect(t.logged().network).toHaveLength(1);
    await t.capture(false);
    expect(t.inspector.clear).not.toHaveBeenCalled(); expect(t.inspector.stopCapture).not.toHaveBeenCalled();
  });

  it('участнику идут непрозрачные номера вместо id и epoch журнала; тело читается по ним (G52, N1)', async () => {
    const t = setup(); await t.capture();
    const entry = request({ id: '4711.9', epoch: 1, mimeType: 'application/json', status: null });
    await t.batch({ console: [{ ...line(9001, 'first'), epoch: 1 }], network: [entry] });
    const first = t.logged();
    expect(first.console[0]!.id).not.toBe(9001);
    expect(first.network[0]!.id).not.toBe('4711.9');
    // Изменившаяся запись приходит под тем же номером, а не новой строкой.
    await t.batch({ network: [{ ...entry, status: 200 }] });
    expect(t.logged().network).toMatchObject([{ id: first.network[0]!.id, status: 200 }]);
    await t.body('4711.9');
    await t.body('undefined');
    expect(t.inspector.responseBody).not.toHaveBeenCalled();
    t.inspector.responseBody.mockResolvedValueOnce({ text: '{"marker":"ok"}', base64: false, truncated: false });
    await t.body(first.network[0]!.id);
    expect(t.inspector.responseBody).toHaveBeenLastCalledWith(42, '4711.9', expect.any(Number));
    expect(t.events.at(-1)).toMatchObject({ type: 'browser.bodied', body: { text: expect.stringContaining('ok') } });
    // Новая эпоха журнала — новый номер, и он тоже не настоящий.
    await t.batch({ epoch: 77, console: [{ ...line(9002, 'next'), epoch: 77 }], network: [] });
    const epochs = t.events.flatMap(event => event.type === 'browser.diagnostics' ? [event.epoch, ...event.console.map(item => item.epoch), ...event.network.map(item => item.epoch)] : []);
    expect(new Set(epochs).size).toBe(2);
    expect(epochs).not.toContain(77);
  });

  it('сбор только по явному включению и только своей вкладки; выключение отписывает', async () => {
    const t = setup();
    expect(t.inspector.startCapture).not.toHaveBeenCalled(); expect(t.listeners.size).toBe(0);
    await t.capture();
    expect(t.inspector.startCapture).toHaveBeenCalledWith(42);
    await t.batch({ network: [request()] }, 999);
    expect(t.logged().network).toEqual([]);
    await t.batch({ network: [request()] });
    expect(t.events.at(-1)).toMatchObject({ type: 'browser.diagnostics', ...geometry, enabled: true, network: [{ status: 500 }] });
    // Без изменений участнику ничего не идёт.
    const sent = t.events.length;
    await t.batch({ network: [request()] });
    expect(t.events).toHaveLength(sent);
    await t.capture(false);
    expect(t.listeners.size).toBe(0); expect(t.inspector.stopCapture).not.toHaveBeenCalled();
    expect(t.events.at(-1)).toMatchObject({ type: 'browser.diagnostics', enabled: false, console: [], network: [] });
  });

  it('маскирует записи той же формы, что у владельца: без секретных заголовков, query, адреса сервера и неизвестного тела', async () => {
    const t = setup(); await t.capture();
    await t.batch({
      console: [{
        id: 1, epoch: 1, ts: 1, level: 'error', origin: 'console', count: 1,
        text: 'Bearer console-secret https://site.example/?token=url-secret#fragment-secret',
        location: { url: 'https://site.example/app.js?v=query-secret', line: 3, column: 4 },
        stack: [{ fn: 'save', url: 'https://site.example/app.js?v=stack-secret', line: 3, column: 4 }, { fn: 'ext', url: 'file:///synthetic/secret.js', line: 1, column: 1 }],
      }],
      network: [
        request({
          requestHeaders: [['Content-Type', 'application/json'], ['Cookie', 'cookie-secret'], ['Authorization', 'auth-secret'], ['X-Api-Key', 'key-secret'], ['Referer', 'https://site.example/from?code=referer-secret']],
          responseHeaders: [['Set-Cookie', 'response-cookie-secret'], ['Location', 'next?state=location-secret'], ['Server', 'synthetic']],
        }),
        request({ id: 'in-flight', status: null, durationMs: null }),
        request({ id: 'unknown', url: 'https://site.example/unknown', requestHeaders: [['Content-Type', 'application/octet-stream']], postData: 'unknown-secret' }),
        request({ id: 'broken', url: 'https://site.example/broken', postData: '{"password":"broken-secret' }),
      ],
    });
    const { console, network } = t.logged();
    expect(console).toMatchObject([{
      text: 'Bearer <redacted> https://site.example/', location: { url: 'https://site.example/app.js', line: 3 },
      stack: [{ fn: 'save', url: 'https://site.example/app.js' }],
    }]);
    expect(network.map(value => value.url)).toEqual(['https://site.example/api', 'https://site.example/unknown', 'https://site.example/broken']);
    expect(network[0]).toMatchObject({
      url: 'https://site.example/api', remoteAddress: null, masked: true, postData: expect.stringContaining('<redacted>'),
      requestHeaders: [['Content-Type', 'application/json'], ['Referer', 'https://site.example/from']],
      responseHeaders: [['Location', 'next'], ['Server', 'synthetic']],
    });
    expect(network[1]!.postData).toContain('omitted'); expect(network[2]!.postData).toContain('omitted');
    expect(JSON.stringify([console, network])).not.toMatch(/(?:query|hash|cookie|body|console|url|fragment|unknown|broken|auth|key|referer|location|stack)-secret|synthetic\/secret|192\.0\.2\.1/);
  });

  it('тело ответа — только записанного запроса и только JSON или форма с маской; чужой id не читается', async () => {
    const t = setup();
    await t.batch({ network: [request({ id: 'owner-request' })] });
    await t.capture();
    await t.batch({ network: [request({ id: 'owner-request' }), request({ id: 'mine', url: 'https://site.example/mine', mimeType: 'application/json' }), request({ id: 'html', url: 'https://site.example/html', mimeType: 'text/html' })] });
    const last = () => { const event = t.events.at(-1); return event?.type === 'browser.bodied' ? event.body : undefined; };
    await t.body('owner-request');
    expect(last()).toBeNull(); expect(t.inspector.responseBody).not.toHaveBeenCalled();
    t.inspector.responseBody.mockResolvedValueOnce({ text: '{"error":"DEMO","token":"response-secret"}', base64: false, truncated: false });
    await t.body(t.sentId('/mine'));
    expect(t.inspector.responseBody).toHaveBeenLastCalledWith(42, 'mine', expect.any(Number));
    expect(last()).toMatchObject({ text: expect.stringContaining('DEMO'), masked: true, truncated: false });
    expect(JSON.stringify(last())).not.toContain('response-secret');
    t.inspector.responseBody.mockResolvedValueOnce({ text: '<input value="field-secret">', base64: false, truncated: false });
    await t.body(t.sentId('/html'));
    expect(last()!.text).toContain('omitted'); expect(last()!.text).not.toContain('field-secret');
    t.inspector.responseBody.mockResolvedValueOnce({ text: 'YmluYXJ5', base64: true, truncated: false });
    await t.body(t.sentId('/mine'));
    expect(last()).toMatchObject({ text: '', base64: true });
    await t.capture(false);
    await t.body(t.sentId('/mine'));
    expect(last()).toBeNull();
  });

  it('отзыв допуска, пока читалось тело, не отдаёт участнику ничего', async () => {
    const t = setup(); await t.capture();
    await t.batch({ network: [request({ mimeType: 'application/json' })] });
    const gate = pending<ResponseBody | null>(); t.inspector.responseBody.mockReturnValueOnce(gate.promise);
    const asked = t.body(t.sentId('/api')); await tick();
    t.target.verify.mockResolvedValue(false);
    t.events.length = 0;
    gate.resolve({ text: '{"marker":"late"}', base64: false, truncated: false }); await asked;
    expect(t.events).toEqual([]);
  });

  it('длинное JSON-тело обрезается до протокола и в файле чата остаётся замаскированным, а не пропадает', async () => {
    const t = setup(); await t.capture();
    await t.batch({ network: [request({ mimeType: 'application/json', postData: JSON.stringify({ password: 'long-secret', note: '😀'.repeat(10_000) }) })] });
    t.inspector.responseBody.mockResolvedValueOnce({ text: JSON.stringify({ token: 'long-secret', rows: Array(3000).fill('row-value') }), base64: false, truncated: false });
    await t.body(t.sentId('/api'));
    const event = t.events.at(-1)!;
    expect(event).toMatchObject({ body: { truncated: true } });
    const entry = t.logged().network[0]!;
    expect(Buffer.byteLength(entry.postData!)).toBeLessThanOrEqual(16 * 1024);
    const built = requestContext({ pageUrl: 'https://site.example/', entry, responseBody: event.type === 'browser.bodied' ? event.body : null });
    expect(built.markdown).toContain('row-value'); expect(built.markdown).toContain('😀');
    expect(built.markdown).not.toContain('long-secret');
  });

  it.each(['disable', 'invalidate', 'dispose', 'revoke'] as const)('не выдаёт старую диагностику после await: %s', async mode => {
    const t = setup(); await t.capture(); t.events.length = 0;
    const gate = pending<boolean>(); t.target.verify.mockReturnValueOnce(gate.promise);
    const update = t.batch({ network: [request()] });
    await tick();
    if (mode === 'disable') await t.capture(false);
    if (mode === 'invalidate') t.context.invalidate(geometry.pageId);
    if (mode === 'dispose') await t.context.dispose();
    gate.resolve(mode !== 'revoke'); await update; await tick();
    expect(t.logged().network).toEqual([]);
    if (mode !== 'disable') expect(t.listeners.size).toBe(0);
  });

  it('отмена во время включения не возобновляет старый сбор; новая геометрия включается', async () => {
    const t = setup(); const gate = pending<void>(); t.inspector.startCapture.mockReturnValueOnce(gate.promise);
    const start = t.capture(); await tick(); t.context.invalidate(geometry.pageId); gate.resolve(); await start;
    expect(t.events).toEqual([]); expect(t.listeners.size).toBe(0);
    const next = { ...t.target, geometryId: 'next-geometry' };
    await t.context.command({ type: 'browser.capture', pageId: geometry.pageId, geometryId: next.geometryId, enabled: true }, next);
    expect(t.events.at(-1)).toMatchObject({ geometryId: next.geometryId, enabled: true });
  });

  it('раскладывает много записей по сообщениям до 60000 байт, ничего не теряя', async () => {
    const t = setup(); await t.capture();
    await t.batch({ network: Array.from({ length: 250 }, (_, i) => request({ id: `r-${i}`, url: `https://site.example/r-${i}`, postData: JSON.stringify({ title: '😀'.repeat(300), token: 'long-secret' }) })) });
    for (const event of t.events) expect(Buffer.byteLength(JSON.stringify(event))).toBeLessThanOrEqual(60_000);
    expect(t.logged().network.map(value => value.url)).toEqual(Array.from({ length: 250 }, (_, i) => `https://site.example/r-${i}`));
    expect(JSON.stringify(t.events)).not.toContain('long-secret');
  });

  it('запись с непомерными заголовками идёт без них, а не пропадает', async () => {
    const t = setup(); await t.capture();
    await t.batch({ network: [request({ requestHeaders: Array.from({ length: 32 }, (_, i): [string, string] => [`X-Big-${i}`, '😀'.repeat(400)]), responseHeaders: Array.from({ length: 32 }, (_, i): [string, string] => [`X-More-${i}`, '😀'.repeat(400)]) })] });
    expect(t.logged().network).toMatchObject([{ url: 'https://site.example/api', requestHeaders: [], responseHeaders: [] }]);
  });

  it('неудача старого включения не выключает новую геометрию', async () => {
    const t = setup(); let reject!: (error: Error) => void;
    t.inspector.startCapture.mockReturnValueOnce(new Promise((_resolve, fail) => { reject = fail; }));
    const old = t.capture(); await tick(); t.context.invalidate(geometry.pageId);
    const next = { ...t.target, geometryId: 'replacement-geometry' };
    await t.context.command({ type: 'browser.capture', pageId: geometry.pageId, geometryId: next.geometryId, enabled: true }, next);
    reject(new Error('old synthetic failure')); await old;
    expect(t.listeners.size).toBe(1);
    await t.batch({ network: [request()] });
    expect(t.events.at(-1)).toMatchObject({ geometryId: next.geometryId, network: [{ url: 'https://site.example/api' }] });
  });

  it('тело формы маскируется; обрезанное источником не передаётся', async () => {
    const t = setup(); await t.capture();
    await t.batch({ network: [
      request({ id: 'form', requestHeaders: [['Content-Type', 'application/x-www-form-urlencoded']], postData: 'title=demo&%70assword=form-secret' }),
      request({ id: 'encoded', requestHeaders: [], postData: 'token=encoded-secret&title=demo' }),
      request({ id: 'large', postData: JSON.stringify({ password: 'boundary-secret', title: 'x'.repeat(65_536) }) }),
    ] });
    expect(t.logged().network).toMatchObject([{ postData: expect.stringContaining('title=demo') }, { postData: expect.stringContaining('<redacted>') }, { postData: expect.stringContaining('omitted') }]);
    expect(JSON.stringify(t.events)).not.toMatch(/form-secret|encoded-secret|boundary-secret/);
  });
});
