import { Socket } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import { createClient } from '../client.js';

describe('guest output boundary', () => {
  it('drops ordinary events, prepared lines and unknown addressed messages', () => {
    const socket = new Socket();
    const write = vi.spyOn(socket, 'write').mockReturnValue(true);
    const client = createClient(socket, 'guest', [], 'guest' as never);
    client.send({ event: 'works.changed', data: {} } as never);
    client.sendLine!('{"event":"pty.data","data":{"text":"private"}}\n');
    client.sendLine!('{"event":"link.route.open","data":{}}\n');
    expect(write).not.toHaveBeenCalled();
    expect(client.role).toBe('guest');
    client.send({ id: 1, result: { ok: true } });
    expect(write).toHaveBeenCalledTimes(1);
  });
});

import path from 'node:path';
import type { Server } from 'node:net';
import { afterEach } from 'vitest';
import { PROTOCOL_VERSION, GUEST_FEATURE, linkOwnerMethodSchemas } from '@parley/protocol';
import { connectRaw, tempHome, removeHome, waitConnected, waitClosed } from '../../test/helpers.js';
import type { TestClient } from '../../test/helpers.js';
import { createHostServer } from '../server.js';
import type { HostContext } from '../context.js';
import type { Client } from '../client.js';
import { createGuestAccess } from './access.js';
import { createLinkAccess } from '../link/access.js';

const opened: Array<{ server: Server; connections: TestClient[]; home: string; access: ReturnType<typeof createGuestAccess>; links: ReturnType<typeof createLinkAccess> }> = [];
afterEach(async () => {
  for (const item of opened.splice(0)) {
    item.access.stop();
    item.links.stop();
    for (const c of item.connections) c.socket.destroy();
    await new Promise<void>(resolve => item.server.close(() => resolve()));
    await removeHome(item.home);
  }
});
async function boot(supported = true) {
  const home = await tempHome();
  const access = createGuestAccess({ home });
  const links = createLinkAccess({ home });
  const registered: Client[] = [];
  const handler = vi.fn(async () => ({ private: true }));
  const server = createHostServer({
    context: { version: 'test', liveSessions: () => 0, log: { warn: vi.fn(), info: vi.fn() } } as unknown as HostContext,
    token: 'synthetic', helloTimeoutMs: 1000,
    ...(supported ? { guestAccess: access, linkAccess: links } : {}),
    methodHandlers: { 'works.list': handler }, notificationHandlers: {},
    registerClient: c => { registered.push(c); }, unregisterClient: () => {},
  });
  const socketPath = path.join(home, 'host.sock');
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(socketPath, resolve); });
  const connections: TestClient[] = [];
  opened.push({ server, connections, home, access, links });
  const connect = async (role: string, features: string[] = []) => {
    const client = connectRaw(socketPath);
    connections.push(client);
    await waitConnected(client.socket);
    client.send({ id: 1, method: 'hello', params: { token: 'synthetic', protocol: PROTOCOL_VERSION, client: role, features } });
    const hello = await client.next();
    return { client, hello };
  };
  return { connect, registered, handler };
}
it('negotiates support on remote without exposing private methods and keeps guest out of general clients', async () => {
  const { connect, registered, handler } = await boot();
  const remote = await connect('remote');
  expect(remote.hello.result).toMatchObject({ features: expect.arrayContaining([GUEST_FEATURE]) });
  expect((remote.hello.result as { methods: string[] }).methods.filter(m => /^(guest|link)\./.test(m))).toEqual([]);
  const { client, hello } = await connect('guest', [GUEST_FEATURE]);
  expect(hello.error).toBeUndefined();
  expect(registered).toHaveLength(1);
  for (const method of ['works.list', 'works.sync', 'feed.subscribe', 'pty.attach', 'permissions.resolve', 'link.create', 'link.status', 'link.browser.verify', 'guest.admission.bind', 'guest.invite.create', 'guest.sessions.availability', 'guest.sessions.create', 'guest.sessions.status', 'guest.sessions.finish', 'guest.sessions.resume', 'guest.preview.status', 'guest.preview.start', 'guest.preview.stop', 'hello', 'unknown']) {
    client.send({ id: 2, method, params: { malformed: true } });
    expect(await client.next()).toMatchObject({ id: 2, error: { code: 'unknown_method' } });
  }
  client.send({ method: 'pty.input', params: { malformed: true } });
  client.send({ id: 3, method: 'works.list', params: {} });
  expect(await client.next()).toMatchObject({ id: 3, error: { code: 'unknown_method' } });
  expect(handler).not.toHaveBeenCalled();
});
it('does not expose Bridge operations to owner or phone', async () => {
  const { connect } = await boot();
  for (const role of ['desktop', 'remote']) {
    const { client, hello } = await connect(role);
    expect((hello.result as { methods: string[] }).methods).not.toContain('link.enter');
    client.send({ id: 2, method: 'link.enter', params: {} });
    expect(await client.next()).toMatchObject({ id: 2, error: { code: 'unknown_method' } });
  }
});
it('rejects unsupported or malformed guest hello rather than granting owner access', async () => {
  const unsupported = await boot(false);
  const old = await unsupported.connect('guest', [GUEST_FEATURE]);
  expect(old.hello.error?.code).toBe('unauthorized');
  await waitClosed(old.client.socket);
  const supported = await boot();
  const malformed = await supported.connect('guest', [GUEST_FEATURE, 'browser-agent']);
  expect(malformed.hello.error?.code).toBe('unauthorized');
  await waitClosed(malformed.client.socket);
});

it('never exposes owner creation and availability to the phone role', async () => {
  const { connect } = await boot();
  const { client } = await connect('remote');
  for (const [index, method] of [...Object.keys(linkOwnerMethodSchemas), 'guest.sessions.availability', 'guest.sessions.create', 'guest.sessions.status', 'guest.sessions.finish', 'guest.sessions.resume', 'guest.preview.status', 'guest.preview.start', 'guest.preview.stop', 'guest.chat.request'].entries()) {
    client.send({ id: index + 2, method, params: { projectPath: '/synthetic', workId: 'w-01', provider: 'claude' } });
    expect(await client.next()).toMatchObject({ id: index + 2, error: { code: 'unknown_method' } });
  }
});
