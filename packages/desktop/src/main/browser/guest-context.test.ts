// @vitest-environment jsdom
import type { WebContents } from 'electron';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { guestServerMessageSchema, type GuestBrowserEvent } from '@parley/protocol/remote';
import type { DevtoolsBatch, DevtoolsSnapshot, NetworkEntry } from '../../shared/browser-devtools.js';
import { createGuestContext } from './guest-context.js';
import type { GuestInspector, GuestPage } from './guest-presenter.js';

const geometry = { pageId: 'synthetic-page', geometryId: 'synthetic-geometry' };
const tick = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };
const pending = <T,>() => { let resolve!: (v: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; };
const live: Array<ReturnType<typeof createGuestContext>> = [];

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
    snapshot: vi.fn(() => snapshot), onBatch: vi.fn((fn: (batch: DevtoolsBatch) => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; }),
  };
  const execute = vi.fn(async (_world: number, scripts: Array<{ code: string }>): Promise<unknown> => (0, eval)(scripts[0]!.code));
  const page = { id: geometry.pageId, contents: { id: 42, isDestroyed: () => false, executeJavaScriptInIsolatedWorld: execute } as unknown as WebContents } as GuestPage;
  const events: GuestBrowserEvent[] = [];
  const context = createGuestContext({ page: (id: string) => id === page.id ? page : null, inspector: inspector as unknown as GuestInspector, emit: event => { expect(guestServerMessageSchema.safeParse(event).success).toBe(true); events.push(event); } });
  live.push(context);
  const target = { page, geometryId: geometry.geometryId, size: { width: 400, height: 300 }, verify: vi.fn(async () => true) };
  return { context, target, events, inspector, execute, listeners,
    capture: (enabled = true) => context.command({ type: 'browser.capture', ...geometry, enabled }, target),
    pick: (x = 40, y = 30) => context.command({ type: 'browser.pick', ...geometry, x, y }, target),
    move: (seq = 7, x = 40, y = 30) => context.command({ type: 'browser.move', ...geometry, seq, x, y, inspect: true }, target),
    batch: async (data: Partial<DevtoolsSnapshot>, webContentsId = 42) => {
      snapshot = { ...snapshot, ...data };
      for (const fn of listeners) fn({ ...snapshot, webContentsId, reset: false });
      await tick();
    },
  };
}

afterEach(async () => { await Promise.all(live.splice(0).map(c => c.dispose())); document.body.innerHTML = ''; vi.restoreAllMocks(); });

describe('guest context', () => {
  it.each([
    { width: 800, height: 600 }, { width: 200, height: 150 }, { width: 980, height: 2120 },
  ])('наведение измеряет и ограничивает только rect в координатах кадра при $width × $height', async ({ width, height }) => {
    const t = setup(); document.body.innerHTML = '<button>synthetic label<input value="synthetic-secret"></button>';
    const el = document.querySelector('button')!;
    const hit = vi.fn(() => el); Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: hit });
    vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(width); vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(height);
    vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({ x: -width / 10, y: height / 10, width, height } as DOMRect);
    const pageEvent = vi.fn(); for (const name of ['click', 'mousemove', 'pointermove']) el.addEventListener(name, pageEvent);
    await t.move();
    expect(hit).toHaveBeenCalledWith(width / 10, height / 10);
    expect(t.execute.mock.calls[0]![0]).toBe(1001);
    expect(t.execute.mock.calls[0]![1][0]!.code).not.toMatch(/selector|textOf|createTreeWalker|dispatchEvent/);
    expect(t.events).toEqual([{ type: 'browser.moved', ...geometry, seq: 7, rect: { x: 0, y: 30, width: 360, height: 270 } }]);
    expect(pageEvent).not.toHaveBeenCalled(); expect(t.inspector.startCapture).not.toHaveBeenCalled(); expect(t.inspector.snapshot).not.toHaveBeenCalled();
  });

  it.each(['miss', 'throw', 'invalid'] as const)('подтверждает null при неудаче измерения: %s', async mode => {
    const t = setup();
    if (mode === 'throw') t.execute.mockRejectedValueOnce(new Error('synthetic failure'));
    else t.execute.mockResolvedValueOnce(mode === 'miss' ? null : { x: 0, y: 0, width: -1, height: 10 });
    await t.move();
    expect(t.events).toEqual([{ type: 'browser.moved', ...geometry, seq: 7, rect: null }]);
    expect(t.target.verify).toHaveBeenCalledTimes(2);
  });

  it('сохраняет рамку у края при дробном пересчёте мобильного viewport', async () => {
    const t = setup(); t.target.size = { width: 390, height: 844 }; document.body.innerHTML = '<button>Demo</button>';
    const el = document.querySelector('button')!;
    Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => el });
    vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(980); vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(2120);
    vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({ x: 6, y: 0, width: 974, height: 2120 } as DOMRect);
    await t.move();
    expect(t.events).toEqual([{ type: 'browser.moved', ...geometry, seq: 7, rect: { x: 6 / 980 * 390, y: 0, width: 974 / 980 * 390, height: 844 } }]);
  });

  it('не измеряет при закрытом допуске или чужой странице', async () => {
    const t = setup();
    await t.context.command({ type: 'browser.move', ...geometry, pageId: 'foreign-page', seq: 1, x: 1, y: 1, inspect: true }, t.target);
    expect(t.target.verify).not.toHaveBeenCalled();
    t.target.verify.mockResolvedValueOnce(false); await t.move();
    expect(t.execute).not.toHaveBeenCalled(); expect(t.events).toEqual([]);
  });

  it.each(['invalidate', 'dispose', 'revoke'] as const)('не подтверждает измерение после await при %s', async mode => {
    const t = setup(); const gate = pending<unknown>(); t.execute.mockReturnValueOnce(gate.promise);
    const move = t.move(); await tick(); expect(t.execute).toHaveBeenCalledOnce();
    if (mode === 'invalidate') t.context.invalidate(geometry.pageId);
    if (mode === 'dispose') await t.context.dispose();
    if (mode === 'revoke') t.target.verify.mockResolvedValueOnce(false);
    gate.resolve({ x: 0, y: 0, width: 20, height: 20 }); await move;
    expect(t.events).toEqual([]);
  });

  it('наведение и промах сохраняют отложенный настоящий выбор', async () => {
    const t = setup(); const gate = pending<unknown>(); t.execute.mockReturnValueOnce(gate.promise);
    const pick = t.pick(); await tick(); t.execute.mockResolvedValueOnce(null); await t.move();
    expect(t.events).toEqual([{ type: 'browser.moved', ...geometry, seq: 7, rect: null }]);
    gate.resolve({ selector: 'button', text: 'synthetic selection', rect: { x: 0, y: 0, width: 20, height: 20 } }); await pick;
    expect(t.events.at(-1)).toEqual({ type: 'browser.element', ...geometry, x: 40, y: 30, selector: 'button', text: 'synthetic selection', rect: { x: 0, y: 0, width: 20, height: 20 } });
  });

  it('участнику идут только записи после включения: журнал владельца не очищается и не выключается', async () => {
    const t = setup();
    const line = (id: number, text: string, count = 1) => ({ id, epoch: 1, ts: 1, level: 'error' as const, origin: 'console' as const, text, location: null, stack: [], count });
    await t.batch({ console: [line(1, 'owner history'), line(2, 'repeated')], network: [request({ id: 'owner-request' })] });
    await t.capture();
    expect(t.events.at(-1)).toMatchObject({ enabled: true, entries: [] });
    await t.batch({ console: [line(1, 'owner history'), line(2, 'repeated', 2), line(3, 'fresh')], network: [request({ id: 'owner-request' }), request({ id: 'new-request' })] });
    expect(t.events.at(-1)).toMatchObject({ entries: [{ text: 'repeated' }, { text: 'fresh' }, { kind: 'network' }] });
    await t.capture(false);
    expect(t.inspector.clear).not.toHaveBeenCalled(); expect(t.inspector.stopCapture).not.toHaveBeenCalled();
  });

  it('сбор только по явному включению и только своей вкладки; выключение отписывает', async () => {
    const t = setup();
    expect(t.inspector.startCapture).not.toHaveBeenCalled(); expect(t.listeners.size).toBe(0);
    await t.capture();
    expect(t.inspector.startCapture).toHaveBeenCalledWith(42);
    await t.batch({ network: [request()] }, 999);
    expect(t.events.flatMap(e => e.type === 'browser.diagnostics' ? e.entries : [])).toEqual([]);
    await t.batch({ network: [request()] });
    expect(t.events.at(-1)).toMatchObject({ type: 'browser.diagnostics', ...geometry, enabled: true, entries: [{ kind: 'network', status: 500 }] });
    await t.capture(false);
    expect(t.listeners.size).toBe(0); expect(t.inspector.stopCapture).not.toHaveBeenCalled();
    expect(t.events.at(-1)).toMatchObject({ type: 'browser.diagnostics', enabled: false, entries: [] });
  });

  it('выдаёт завершённые записи с маской, без заголовков, адресных секретов и неизвестного тела', async () => {
    const t = setup(); await t.capture();
    await t.batch({ console: [{ id: 1, epoch: 1, ts: 1, level: 'error', origin: 'console', text: 'Bearer console-secret https://site.example/?token=url-secret#fragment-secret', location: null, stack: [], count: 1 }], network: [
      request(), request({ id: 'in-flight', status: null, durationMs: null }),
      request({ id: 'unknown', requestHeaders: [['Content-Type', 'application/octet-stream']], postData: 'unknown-secret' }),
      request({ id: 'broken', postData: '{"password":"broken-secret' }),
    ] });
    const event = t.events.at(-1)!;
    expect(event).toMatchObject({ entries: [
      { kind: 'console', text: 'Bearer <redacted> https://site.example/' },
      { kind: 'network', url: 'https://site.example/api', body: expect.stringContaining('<redacted>') },
      { kind: 'network', body: expect.stringContaining('omitted') },
      { kind: 'network', body: expect.stringContaining('omitted') },
    ] });
    expect(JSON.stringify(event)).not.toMatch(/(?:query|hash|cookie|body|console|url|fragment|unknown|broken)-secret|Headers|in-flight/);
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
    expect(t.events.flatMap(e => e.type === 'browser.diagnostics' ? e.entries : [])).toEqual([]);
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

  it('срезает уже очищенные записи до 60000 байт и отмечает срез', async () => {
    const t = setup(); await t.capture();
    await t.batch({ network: Array.from({ length: 150 }, (_, i) => request({ id: `r-${i}`, postData: JSON.stringify({ title: '😀'.repeat(3000), token: 'long-secret' }) })) });
    const event = t.events.at(-1)!;
    expect(Buffer.byteLength(JSON.stringify(event))).toBeLessThanOrEqual(60_000);
    expect(JSON.stringify(event)).toContain('truncated'); expect(JSON.stringify(event)).not.toContain('long-secret');
    expect(event.type === 'browser.diagnostics' && event.entries.length).toBeLessThanOrEqual(100);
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
    expect(t.events.at(-1)).toMatchObject({ geometryId: next.geometryId, entries: [{ kind: 'network' }] });
  });

  it('полное JSON и форма маскируются; обрезанное/неизвестное тело не передаётся', async () => {
    const t = setup(); await t.capture();
    await t.batch({ network: [
      request({ id: 'form', requestHeaders: [['Content-Type', 'application/x-www-form-urlencoded']], postData: 'title=demo&%70assword=form-secret' }),
      request({ id: 'encoded', requestHeaders: [], postData: 'token=encoded-secret&title=demo' }),
      request({ id: 'large', postData: JSON.stringify({ password: 'boundary-secret', title: 'x'.repeat(65_536) }) }),
    ] });
    const result = t.events.at(-1)!;
    expect(result).toMatchObject({ entries: [{ body: expect.stringContaining('title=demo') }, { body: expect.stringContaining('<redacted>') }, { body: expect.stringContaining('omitted') }] });
    expect(JSON.stringify(result)).not.toMatch(/form-secret|encoded-secret|boundary-secret/);
  });

  it.each([
    { width: 400, height: 300, frame: { width: 400, height: 300 } },
    { width: 200, height: 150, frame: { width: 400, height: 300 } },
    { width: 980, height: 2120, frame: { width: 390, height: 844 } },
  ])('выбор при viewport $width × $height возвращает координаты кадра', async ({ width, height, frame }) => {
    const t = setup(); t.target.size = frame; document.body.innerHTML = '<button>Demo</button>';
    const el = document.querySelector('button')!;
    const hit = vi.fn(() => el); Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: hit });
    vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(width); vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(height);
    vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({ x: width / 10, y: height / 10, width: width / 2, height: height / 2 } as DOMRect);
    await t.pick(frame.width / 4, frame.height / 4);
    expect(hit).toHaveBeenCalledWith(width / 4, height / 4);
    expect(t.events.at(-1)).toMatchObject({ rect: { x: frame.width / 10, y: frame.height / 10, width: frame.width / 2, height: frame.height / 2 } });
  });

  it('выбор по CSS координатам использует isolated world и не нажимает кнопку; поля не читаются', async () => {
    const t = setup(); document.body.innerHTML = '<button id="secret-id">Send<input value="field-secret"><textarea>textarea-secret</textarea><span contenteditable="true">editable-secret</span><span>token=label-secret</span></button>';
    const el = document.querySelector('button')!; const click = vi.fn(); el.addEventListener('click', click);
    const hit = vi.fn(() => el); Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: hit });
    vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(800); vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(600);
    vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({ x: 20, y: 40, width: 100, height: 80 } as DOMRect);
    await t.pick();
    expect(t.execute.mock.calls[0]![0]).toBe(1001); expect(hit).toHaveBeenCalledWith(80, 60); expect(click).not.toHaveBeenCalled();
    expect(t.events.at(-1)).toMatchObject({ type: 'browser.element', ...geometry, x: 40, y: 30, text: 'Send token=<redacted>', rect: { x: 10, y: 20, width: 50, height: 40 } });
    expect(JSON.stringify(t.events)).not.toMatch(/field-secret|textarea-secret|editable-secret|secret-id|label-secret/);
  });

  it('не выдаёт исчезнувший элемент, чужую страницу и старый ответ выбора', async () => {
    const t = setup(); Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => null });
    await t.pick(); expect(t.events).toEqual([]);
    await t.context.command({ type: 'browser.pick', ...geometry, pageId: 'foreign-page', x: 1, y: 1 }, t.target);
    expect(t.execute).toHaveBeenCalledTimes(1);
    const gate = pending<unknown>(); t.execute.mockReturnValueOnce(gate.promise);
    const pick = t.pick(); await tick(); t.context.invalidate(geometry.pageId);
    gate.resolve({ selector: 'button', text: 'old', rect: { x: 0, y: 0, width: 20, height: 20 } }); await pick;
    expect(t.events).toEqual([]);
  });
});
