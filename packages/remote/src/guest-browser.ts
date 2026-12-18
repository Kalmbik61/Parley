import { randomBytes, timingSafeEqual } from 'node:crypto';
import { chmod, lstat, rm } from 'node:fs/promises';
import net from 'node:net';
import { createGuestBrowserWire, guestBrowserLocalPaths, type GuestBrowserGrant } from '@parley/protocol';
import type { GuestBrowserCommand, GuestBrowserEvent, GuestBrowserFrame } from '@parley/protocol/remote';
import { ensureDir, writeFileAtomic } from './files.js';

type Sink = { event: (msg: GuestBrowserEvent) => void; frame: (frame: GuestBrowserFrame, payload: Uint8Array) => void; closed: () => void };
export interface GuestBrowserBus {
  available(): boolean;
  attach(grant: GuestBrowserGrant, sink: Sink): { command: (msg: GuestBrowserCommand) => void; close: () => void };
}

/** Bridge owns the listening endpoint; only the authenticated Desktop main can present pages. */
export function createGuestBrowserBus(dir: string) {
  const paths = guestBrowserLocalPaths(dir);
  const clients = new Set<net.Socket>();
  const channels = new Map<string, { grant: GuestBrowserGrant; sink: Sink; timer: NodeJS.Timeout }>();
  let server: net.Server | undefined;
  let peer: ReturnType<typeof createGuestBrowserWire> | undefined;
  let token = '';
  let stopping = false;
  let ownsSocket = false;
  let ownsToken = false;
  const finish = (id: string, notify = true) => {
    const entry = channels.get(id);
    if (!entry) return;
    channels.delete(id);
    clearTimeout(entry.timer);
    if (notify) peer?.send({ type: 'close', id });
    try { entry.sink.closed(); } catch { /* Cleanup must finish even if a consumer failed. */ }
  };
  const clear = () => { for (const id of [...channels.keys()]) finish(id); };
  const current = (id: string) => {
    const entry = channels.get(id);
    if (!entry) return undefined;
    if (entry.grant.expiresAt <= Date.now()) { finish(id); return undefined; }
    return entry;
  };
  const bus: GuestBrowserBus = {
    available: () => !stopping && peer !== undefined,
    attach(grant, sink) {
      const id = grant.grantId;
      if (!bus.available() || grant.expiresAt <= Date.now() || channels.has(id) || channels.size >= 16) {
        queueMicrotask(() => { try { sink.closed(); } catch { /* No channel was created. */ } });
        return { command() {}, close() {} };
      }
      const timer = setTimeout(() => finish(id), Math.min(grant.expiresAt - Date.now(), 2_147_483_647));
      timer.unref();
      const entry = { grant, sink, timer };
      channels.set(id, entry);
      peer!.send({ type: 'attach', grant });
      return {
        command(message) { if (current(id) === entry) peer?.send({ type: 'command', id, message }); },
        close() { if (channels.get(id) === entry) finish(id); },
      };
    },
  };
  return {
    ...bus,
    clear,
    async start(): Promise<void> {
      if (server) throw new Error('guest browser socket is already started');
      await ensureDir(dir);
      const existing = await lstat(paths.socketPath).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
        return null;
      });
      if (existing) {
        if (!existing.isSocket()) throw new Error('guest browser socket path is occupied');
        const live = await new Promise<boolean>(resolve => {
          const probe = net.createConnection(paths.socketPath);
          probe.once('connect', () => { probe.destroy(); resolve(true); });
          probe.once('error', (error: NodeJS.ErrnoException) => { probe.destroy(); resolve(error.code !== 'ECONNREFUSED' && error.code !== 'ENOENT'); });
          probe.setTimeout(500, () => { probe.destroy(); resolve(true); });
        });
        if (live) throw new Error('guest browser socket is already in use');
        await rm(paths.socketPath);
      }
      token = randomBytes(32).toString('hex');
      await writeFileAtomic(paths.tokenPath, token);
      ownsToken = true;
      stopping = false;
      const listening = net.createServer(socket => {
        if (stopping || clients.size >= 4) { socket.destroy(); return; }
        clients.add(socket);
        let authenticated = false;
        const timeout = setTimeout(() => socket.destroy(), 1500);
        timeout.unref();
        const wire = createGuestBrowserWire(socket, (packet, payload) => {
          if (!authenticated) {
            if (packet.type !== 'hello' || peer || !timingSafeEqual(Buffer.from(packet.token), Buffer.from(token))) return wire.close();
            authenticated = true;
            clearTimeout(timeout);
            peer = wire;
            wire.send({ type: 'ready' });
            return;
          }
          if (packet.type === 'event') current(packet.id)?.sink.event(packet.message as GuestBrowserEvent);
          else if (packet.type === 'frame') current(packet.id)?.sink.frame(packet.frame, payload);
          else if (packet.type === 'close') finish(packet.id, false);
          else wire.close();
        });
        socket.on('close', () => {
          clearTimeout(timeout);
          clients.delete(socket);
          if (peer === wire) { peer = undefined; clear(); }
        });
      });
      server = listening;
      try {
        await new Promise<void>((resolve, reject) => {
          listening.once('error', reject);
          listening.listen(paths.socketPath, () => { ownsSocket = true; listening.off('error', reject); resolve(); });
        });
        await chmod(paths.socketPath, 0o600);
      } catch (error) { await this.stop(); throw error; }
    },
    async stop(): Promise<void> {
      stopping = true;
      clear();
      peer = undefined;
      for (const socket of clients) socket.destroy();
      const closing = server;
      server = undefined;
      if (closing) await new Promise<void>(resolve => closing.close(() => resolve()));
      if (ownsSocket) { await rm(paths.socketPath, { force: true }); ownsSocket = false; }
      if (ownsToken) { await rm(paths.tokenPath, { force: true }); ownsToken = false; }
    },
  };
}
