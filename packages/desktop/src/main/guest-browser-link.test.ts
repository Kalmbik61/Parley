import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createGuestBrowserWire, guestBrowserLocalPaths, type GuestBrowserGrant } from '@parley/protocol';
import { createGuestBrowserBus } from '../../../remote/src/guest-browser.js';
import { createGuestBrowserLink } from './guest-browser-link.js';

let dir: string;
let bus: ReturnType<typeof createGuestBrowserBus>;
const links: ReturnType<typeof createGuestBrowserLink>[] = [];
const grant = (): GuestBrowserGrant => ({ admissionId: 'admission-1', generation: 1, channelId: 'channel-1', grantId: 'grant-1', expiresAt: Date.now() + 60_000 });
const policy = { startUrl: 'https://site.example/', allowedOrigins: ['https://site.example'] };
const ref = { projectPath: '/synthetic/project', workId: 'work', sessionId: 'session' };
const sink = () => ({ event: vi.fn(), frame: vi.fn(), closed: vi.fn() });
const presenter = () => ({ command: vi.fn(), dispose: vi.fn(), current: vi.fn(() => true) });
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'gbl-'));
  bus = createGuestBrowserBus(dir);
  await bus.start();
});
afterEach(async () => {
  for (const link of links.splice(0)) link.dispose();
  await bus.stop();
  await rm(dir, { recursive: true, force: true });
});
async function connect(options: Partial<Parameters<typeof createGuestBrowserLink>[0]> = {}) {
  const link = createGuestBrowserLink({ dir, verify: async () => ({ ok: true, ref, browser: policy }), createPresenter: async () => presenter(), ...options });
  links.push(link);
  link.setEnabled(true);
  await vi.waitFor(() => expect(bus.available()).toBe(true));
  return link;
}

it('authenticates a single main endpoint with private filesystem permissions', async () => {
  const paths = guestBrowserLocalPaths(dir);
  expect((await stat(dir)).mode & 0o777).toBe(0o700);
  expect((await stat(paths.socketPath)).mode & 0o777).toBe(0o600);
  expect((await stat(paths.tokenPath)).mode & 0o777).toBe(0o600);
  const socket = net.createConnection(paths.socketPath);
  const closed = new Promise(resolve => socket.once('close', resolve));
  const wire = createGuestBrowserWire(socket, () => { throw new Error('unauthenticated delivery'); });
  socket.once('connect', () => wire.send({ type: 'hello', token: '0'.repeat(64) }));
  await closed;
  expect(bus.available()).toBe(false);
  await connect();
});

it('rejects expired and Host-stale grants before creating a profile', async () => {
  const factory = vi.fn(async () => presenter());
  await connect({ verify: async () => ({ ok: false, code: 'unavailable' }), createPresenter: factory });
  const expired = sink();
  bus.attach({ ...grant(), expiresAt: Date.now() - 1 }, expired);
  const stale = sink();
  bus.attach(grant(), stale);
  await vi.waitFor(() => expect(stale.closed).toHaveBeenCalledOnce());
  expect(expired.closed).toHaveBeenCalledOnce();
  expect(factory).not.toHaveBeenCalled();
});

it('verifies input and output, delivers only this grant, and closes both sides on revoke', async () => {
  let allowed = true;
  const page = presenter();
  let callbacks!: Parameters<NonNullable<Parameters<typeof createGuestBrowserLink>[0]['createPresenter']>>[0];
  const verify = vi.fn(async () => allowed ? { ok: true as const, ref, browser: policy } : { ok: false as const, code: 'unavailable' as const });
  await connect({ verify, createPresenter: async options => { callbacks = options; return page; } });
  const receiver = sink();
  const channel = bus.attach(grant(), receiver);
  await vi.waitFor(() => expect(callbacks).toBeDefined());
  channel.command({ type: 'browser.visibility', visible: true });
  await vi.waitFor(() => expect(page.command).toHaveBeenCalledOnce());
  callbacks.frame({ type: 'browser.frame', pageId: 'page-1', geometryId: 'geo-1', seq: 1, width: 1, height: 1, mime: 'image/jpeg', byteLength: 2 }, new Uint8Array([1, 2]));
  await vi.waitFor(() => expect(receiver.frame).toHaveBeenCalledOnce());
  allowed = false;
  // Дискретная команда проверяется всегда, и при свежем разрешении после кадра.
  channel.command({ type: 'browser.input', pageId: 'page_one', geometryId: 'geometry_one', action: { kind: 'pointer', phase: 'down', x: 1, y: 1, button: 0 } });
  await vi.waitFor(() => expect(receiver.closed).toHaveBeenCalledOnce());
  expect(page.command).toHaveBeenCalledOnce();
  expect(page.dispose).toHaveBeenCalledOnce();
  callbacks.frame({ type: 'browser.frame', pageId: 'page-1', geometryId: 'geo-1', seq: 2, width: 1, height: 1, mime: 'image/jpeg', byteLength: 2 }, new Uint8Array([3, 4]));
  expect(receiver.frame).toHaveBeenCalledOnce();
});

it('disposes a profile that finishes creating after the channel closes', async () => {
  const page = presenter();
  let complete!: (value: typeof page) => void;
  const factory = vi.fn(() => new Promise<typeof page>(resolve => { complete = resolve; }));
  await connect({ createPresenter: factory });
  const receiver = sink();
  const channel = bus.attach(grant(), receiver);
  await vi.waitFor(() => expect(factory).toHaveBeenCalledOnce());
  channel.close();
  await vi.waitFor(() => expect(receiver.closed).toHaveBeenCalledOnce());
  complete(page);
  await vi.waitFor(() => expect(page.dispose).toHaveBeenCalledOnce());
});

it('clears profiles when main disables access and reconnects to a restarted Bridge', async () => {
  const page = presenter();
  const factory = vi.fn(async () => page);
  const link = await connect({ createPresenter: factory });
  const receiver = sink();
  bus.attach(grant(), receiver);
  await vi.waitFor(() => expect(factory).toHaveBeenCalledOnce());
  link.setEnabled(false);
  await vi.waitFor(() => expect(bus.available()).toBe(false));
  expect(receiver.closed).toHaveBeenCalledOnce();
  expect(page.dispose).toHaveBeenCalledOnce();
  link.setEnabled(true);
  await vi.waitFor(() => expect(bus.available()).toBe(true));
  const oldToken = await readFile(guestBrowserLocalPaths(dir).tokenPath, 'utf8');
  await bus.stop();
  bus = createGuestBrowserBus(dir);
  await bus.start();
  expect(await readFile(guestBrowserLocalPaths(dir).tokenPath, 'utf8')).not.toBe(oldToken);
  await vi.waitFor(() => expect(bus.available()).toBe(true), { timeout: 2000 });
});

it('closes a grant on expiry and rechecks Host while idle', async () => {
  const page = presenter();
  let allowed = true;
  const factory = vi.fn(async () => page);
  await connect({ verify: async () => allowed ? { ok: true, ref, browser: policy } : { ok: false, code: 'unavailable' }, createPresenter: factory });
  const receiver = sink();
  bus.attach({ ...grant(), expiresAt: Date.now() + 150 }, receiver);
  await vi.waitFor(() => expect(receiver.closed).toHaveBeenCalledOnce());
  expect(page.dispose).toHaveBeenCalledOnce();
  const idle = sink();
  bus.attach({ ...grant(), grantId: 'grant-2' }, idle);
  await vi.waitFor(() => expect(factory).toHaveBeenCalledTimes(2));
  allowed = false;
  await vi.waitFor(() => expect(idle.closed).toHaveBeenCalledOnce(), { timeout: 2000 });
});

it('closes a presenter whose panel is no longer current and attaches a new one for the same grant', async () => {
  const first = presenter();
  const second = presenter();
  const factory = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second);
  await connect({ createPresenter: factory });
  const receiver = sink();
  const channel = bus.attach(grant(), receiver);
  channel.command({ type: 'browser.visibility', visible: true });
  await vi.waitFor(() => expect(first.command).toHaveBeenCalledOnce());
  // The owner switched the browser off and on between two Host checks: the grant stays, the panel does not.
  first.current.mockReturnValue(false);
  await vi.waitFor(() => expect(receiver.closed).toHaveBeenCalledOnce(), { timeout: 2000 });
  expect(first.dispose).toHaveBeenCalledOnce();

  const again = sink();
  bus.attach(grant(), again).command({ type: 'browser.visibility', visible: true });
  await vi.waitFor(() => expect(second.command).toHaveBeenCalledOnce());
  expect(factory).toHaveBeenCalledTimes(2);
  expect(again.closed).not.toHaveBeenCalled();
});

it('bounds queued commands while profile creation is pending', async () => {
  const page = presenter();
  let complete!: (value: typeof page) => void;
  const factory = vi.fn(() => new Promise<typeof page>(resolve => { complete = resolve; }));
  await connect({ createPresenter: factory });
  const receiver = sink();
  const channel = bus.attach(grant(), receiver);
  await vi.waitFor(() => expect(factory).toHaveBeenCalledOnce());
  for (let i = 0; i < 130; i++) channel.command({ type: 'browser.visibility', visible: true });
  await vi.waitFor(() => expect(receiver.closed).toHaveBeenCalledOnce());
  complete(page);
  await vi.waitFor(() => expect(page.dispose).toHaveBeenCalledOnce());
  expect(page.command).not.toHaveBeenCalled();
});

it('drops wheel and movement while the presenter is busy instead of closing access', async () => {
  const page = presenter();
  let release!: () => void;
  page.command.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
  await connect({ createPresenter: async () => page });
  const receiver = sink();
  const channel = bus.attach(grant(), receiver);
  const target = { pageId: 'page_one', geometryId: 'geometry_one' };
  channel.command({ type: 'browser.visibility', visible: true });
  await vi.waitFor(() => expect(page.command).toHaveBeenCalledOnce());
  for (let i = 0; i < 500; i++) {
    const kind = i % 3;
    channel.command(kind === 0 ? { type: 'browser.input', ...target, action: { kind: 'wheel', x: 1, y: 1, deltaX: 0, deltaY: 10 } }
      : kind === 1 ? { type: 'browser.input', ...target, action: { kind: 'pointer', phase: 'move', x: 1, y: 1, button: 0 } }
      : { type: 'browser.move', ...target, seq: i, x: 1, y: 1, inspect: false });
  }
  channel.command({ type: 'browser.input', ...target, action: { kind: 'text', text: 'kept' } });
  // A dropped browser.move is still answered, otherwise the guest never sends the next one.
  await vi.waitFor(() => expect(receiver.event).toHaveBeenCalledWith({ type: 'browser.moved', ...target, seq: 497, rect: null }));
  release();
  await vi.waitFor(() => expect(page.command).toHaveBeenCalledWith({ type: 'browser.input', ...target, action: { kind: 'text', text: 'kept' } }));
  expect(receiver.closed).not.toHaveBeenCalled();
  expect(page.dispose).not.toHaveBeenCalled();
  expect(page.command.mock.calls.length).toBeLessThanOrEqual(40);
});

it('refuses to deliver pixels after Host revokes a previously verified grant', async () => {
  let allowed = true;
  let emitFrame!: Parameters<NonNullable<Parameters<typeof createGuestBrowserLink>[0]['createPresenter']>>[0]['frame'];
  await connect({
    verify: async () => allowed ? { ok: true, ref, browser: policy } : { ok: false, code: 'unavailable' },
    createPresenter: async options => { emitFrame = options.frame; return presenter(); },
  });
  const receiver = sink();
  bus.attach(grant(), receiver);
  await vi.waitFor(() => expect(emitFrame).toBeDefined());
  allowed = false;
  emitFrame({ type: 'browser.frame', pageId: 'page-1', geometryId: 'geo-1', seq: 1, width: 1, height: 1, mime: 'image/jpeg', byteLength: 2 }, new Uint8Array([1, 2]));
  await vi.waitFor(() => expect(receiver.closed).toHaveBeenCalledOnce());
  expect(receiver.frame).not.toHaveBeenCalled();
});

it('delivers frames and takes ACKs while a participant command is still running', async () => {
  const page = presenter();
  let release!: () => void;
  page.command.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
  let emitFrame!: Parameters<NonNullable<Parameters<typeof createGuestBrowserLink>[0]['createPresenter']>>[0]['frame'];
  await connect({ createPresenter: async options => { emitFrame = options.frame; return page; } });
  const receiver = sink();
  const channel = bus.attach(grant(), receiver);
  await vi.waitFor(() => expect(emitFrame).toBeDefined());
  channel.command({ type: 'browser.visibility', visible: true });
  await vi.waitFor(() => expect(page.command).toHaveBeenCalledOnce());
  emitFrame({ type: 'browser.frame', pageId: 'page-1', geometryId: 'geo-1', seq: 1, width: 1, height: 1, mime: 'image/jpeg', byteLength: 2 }, new Uint8Array([1, 2]));
  await vi.waitFor(() => expect(receiver.frame).toHaveBeenCalledOnce());
  const ack = { type: 'browser.ack' as const, pageId: 'page_one', geometryId: 'geometry_one', seq: 1 };
  channel.command(ack);
  await vi.waitFor(() => expect(page.command).toHaveBeenLastCalledWith(ack));
  release();
});

it('lets frames and continuous input use a verdict no older than 250 ms, and drops it on a works change', async () => {
  let clock = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => clock);
  let allowed = true;
  const page = presenter();
  let callbacks!: Parameters<NonNullable<Parameters<typeof createGuestBrowserLink>[0]['createPresenter']>>[0];
  const verify = vi.fn(async () => allowed ? { ok: true as const, ref, browser: policy } : { ok: false as const, code: 'unavailable' as const });
  const link = await connect({ verify, createPresenter: async options => { callbacks = options; return page; } });
  const frame = (seq: number) => callbacks.frame({ type: 'browser.frame', pageId: 'page-1', geometryId: 'geo-1', seq, width: 1, height: 1, mime: 'image/jpeg', byteLength: 2 }, new Uint8Array([1, 2]));
  const wheel = { type: 'browser.input' as const, pageId: 'page_one', geometryId: 'geometry_one', action: { kind: 'wheel' as const, x: 1, y: 1, deltaX: 0, deltaY: 10 } };
  const open = async () => {
    const receiver = sink();
    const channel = bus.attach(grant(), receiver);
    await vi.waitFor(() => expect(callbacks).toBeDefined());
    clock += 1000;
    channel.command({ type: 'browser.visibility', visible: true });
    await vi.waitFor(() => expect(page.command).toHaveBeenCalled());
    return { receiver, channel };
  };

  const first = await open();
  allowed = false;
  verify.mockClear(); page.command.mockClear();
  clock += 249;
  frame(1); first.channel.command(wheel);
  await vi.waitFor(() => expect(first.receiver.frame).toHaveBeenCalledOnce());
  await vi.waitFor(() => expect(page.command).toHaveBeenCalledWith(wheel));
  expect(verify).not.toHaveBeenCalled();
  clock += 1;
  frame(2);
  await vi.waitFor(() => expect(first.receiver.closed).toHaveBeenCalledOnce());
  expect(first.receiver.frame).toHaveBeenCalledOnce();

  allowed = true; callbacks = undefined as never; page.command.mockClear();
  const second = await open();
  const map = (shared: boolean, title = 'Work') => ({ entries: [{ projectPath: ref.projectPath, map: {
    work: { id: ref.workId, status: 'active', title }, sessions: [{ id: ref.sessionId, lifecycle: 'open', ...(shared ? { shared: true } : {}) }],
  } }] }) as never;
  link.works(map(true));
  frame(3);
  await vi.waitFor(() => expect(second.receiver.frame).toHaveBeenCalledOnce());
  // Снимок без перемен в доступе (агент работает, название сменилось) разрешение не сбрасывает.
  allowed = false;
  verify.mockClear();
  link.works(map(true, 'Renamed'));
  frame(4);
  await vi.waitFor(() => expect(second.receiver.frame).toHaveBeenCalledTimes(2));
  expect(verify).not.toHaveBeenCalled();
  link.works(map(false));
  frame(5);
  await vi.waitFor(() => expect(second.receiver.closed).toHaveBeenCalledOnce());
  expect(second.receiver.frame).toHaveBeenCalledTimes(2);
});

it('drops the cached verdict when the shared browser of the session changes', async () => {
  let allowed = true;
  let callbacks!: Parameters<NonNullable<Parameters<typeof createGuestBrowserLink>[0]['createPresenter']>>[0];
  const link = await connect({
    verify: async () => allowed ? { ok: true as const, ref, browser: policy } : { ok: false as const, code: 'unavailable' as const },
    createPresenter: async options => { callbacks = options; return presenter(); },
  });
  const receiver = sink();
  bus.attach(grant(), receiver);
  await vi.waitFor(() => expect(callbacks).toBeDefined());
  const map = (sharedBrowser?: string) => ({ entries: [{ projectPath: ref.projectPath, map: {
    work: { id: ref.workId, status: 'active' }, sessions: [{ id: ref.sessionId, lifecycle: 'open', shared: true, ...(sharedBrowser ? { sharedBrowser } : {}) }],
  } }] }) as never;
  link.works(map('link-1'));
  expect(await callbacks.verify(undefined, true)).toBe(true);
  allowed = false;
  link.works(map());
  expect(await callbacks.verify(undefined, true)).toBe(false);
});

it('takes 1000 ACKs on a stale verdict with one Host call and hands on only the last one', async () => {
  let clock = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => clock);
  const page = presenter();
  let answer: (() => void) | undefined;
  let hold = false;
  const verify = vi.fn(async () => {
    if (hold) await new Promise<void>(resolve => { answer = resolve; });
    return { ok: true as const, ref, browser: policy };
  });
  await connect({ verify, createPresenter: async () => page });
  const receiver = sink();
  const channel = bus.attach(grant(), receiver);
  await vi.waitFor(() => expect(verify).toHaveBeenCalled());
  const target = { pageId: 'page_one', geometryId: 'geometry_one' };
  channel.command({ type: 'browser.visibility', visible: true });
  await vi.waitFor(() => expect(page.command).toHaveBeenCalledOnce());
  clock += 1000;
  hold = true;
  verify.mockClear(); page.command.mockClear();
  // Порциями: локальный сокет не держит больше 128 неотправленных команд.
  for (let seq = 1; seq <= 1000; seq++) {
    channel.command({ type: 'browser.ack', ...target, seq });
    if (seq % 50 === 0) await new Promise(resolve => setTimeout(resolve, 5));
  }
  await vi.waitFor(() => expect(verify).toHaveBeenCalled());
  await new Promise(resolve => setTimeout(resolve, 100));
  hold = false; answer!();
  await vi.waitFor(() => expect(page.command).toHaveBeenLastCalledWith({ type: 'browser.ack', ...target, seq: 1000 }));
  expect(verify).toHaveBeenCalledOnce();
  expect(page.command.mock.calls.length).toBeLessThanOrEqual(2);
  expect(receiver.closed).not.toHaveBeenCalled();
});

it('waits safely for an absent Bridge without creating a profile', async () => {
  await bus.stop();
  const factory = vi.fn(async () => presenter());
  const link = createGuestBrowserLink({ dir, verify: async () => ({ ok: true, ref, browser: policy }), createPresenter: factory });
  links.push(link);
  link.setEnabled(true);
  expect(factory).not.toHaveBeenCalled();
  bus = createGuestBrowserBus(dir);
  await bus.start();
  await vi.waitFor(() => expect(bus.available()).toBe(true), { timeout: 2000 });
  expect(factory).not.toHaveBeenCalled();
});

it('does not remove the socket or token owned by another live bus', async () => {
  const paths = guestBrowserLocalPaths(dir);
  const token = await readFile(paths.tokenPath, 'utf8');
  const competing = createGuestBrowserBus(dir);
  await expect(competing.start()).rejects.toThrow(/already in use/);
  await competing.stop();
  expect(await readFile(paths.tokenPath, 'utf8')).toBe(token);
  await connect();
});

it('checks only the grant before the presenter validates an incoming page id', async () => {
  const page = presenter();
  const verify = vi.fn(async () => ({ ok: true as const, ref, browser: policy }));
  const factory = vi.fn(async () => page);
  await connect({ verify, createPresenter: factory });
  const channel = bus.attach(grant(), sink());
  await vi.waitFor(() => expect(factory).toHaveBeenCalledOnce());
  const command = { type: 'browser.reload' as const, pageId: 'foreign-page', geometryId: 'foreign-geometry' };
  channel.command(command);
  await vi.waitFor(() => expect(page.command).toHaveBeenCalledWith(command));
  expect(verify).not.toHaveBeenCalledWith(expect.anything(), 'foreign-page');
  expect(verify).toHaveBeenLastCalledWith(expect.objectContaining({ grantId: 'grant-1' }), undefined);
});

it.each(['channel', 'wire', 'disable'] as const)('aborts a pending factory on %s before it resolves', async closeBy => {
  const page = presenter();
  let signal: AbortSignal | undefined;
  let complete!: (value: typeof page) => void;
  const factory = vi.fn((options: Parameters<NonNullable<Parameters<typeof createGuestBrowserLink>[0]['createPresenter']>>[0]) => {
    signal = options.signal;
    return new Promise<typeof page>(resolve => { complete = resolve; });
  });
  const link = await connect({ createPresenter: factory });
  const channel = bus.attach(grant(), sink());
  await vi.waitFor(() => expect(factory).toHaveBeenCalledOnce());
  try {
    if (closeBy === 'channel') channel.close();
    else if (closeBy === 'wire') await bus.stop();
    else {
      link.setEnabled(false);
      expect(signal?.aborted).toBe(true);
    }
    await vi.waitFor(() => expect(signal?.aborted).toBe(true));
    expect(page.dispose).not.toHaveBeenCalled();
  } finally { complete(page); }
  await vi.waitFor(() => expect(page.dispose).toHaveBeenCalledOnce());
});

it.each([['a missing', undefined], ['another', { ...ref, sessionId: 'other' }]])('closes access when a later verification returns %s session', async (_name, next) => {
  let current: typeof ref | undefined = ref;
  const page = presenter();
  const factory = vi.fn(async () => page);
  await connect({ verify: async () => ({ ok: true, ref: current!, browser: policy }), createPresenter: factory });
  const receiver = sink();
  const channel = bus.attach(grant(), receiver);
  await vi.waitFor(() => expect(factory).toHaveBeenCalledWith(expect.objectContaining({ ref })));
  current = next;
  channel.command({ type: 'browser.visibility', visible: true });
  await vi.waitFor(() => expect(receiver.closed).toHaveBeenCalledOnce());
  expect(page.command).not.toHaveBeenCalled();
});
