import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { addSession, closeWorkDb, createWork, LINK_NO_EXPIRY, updateMap } from '@parley/core';
import { LINK_BROWSER_POLICY, type SessionLinkStatus, type SessionRef } from '@parley/protocol';
import type { GuestClientMessage, GuestServerMessage } from '@parley/protocol/remote';
import type { Client } from '../client.js';
import { createLinkAccess, type LinkAccess, type LinkAccessOptions } from './access.js';

type On = Extract<SessionLinkStatus, { state: 'on' }>;
type Sent = { event: string; data: { requestId: string; linkId: string; guestKey?: string } };
let root: string;
let projectPath: string;
let ref: SessionRef;
let access: LinkAccess;
let bridge: Client;
let events: Sent[];
/** Does what the Bridge does with a route: reports the address it made. */
let relayWorks: boolean;

const SECRET = 'synthetic-secret';
let secret: string;
const key = (byte: number) => Buffer.alloc(32, byte).toString('base64url');
const settings = (value: object) => writeFile(path.join(root, 'home', 'desktop', 'ui.json'), JSON.stringify(value));
const newBridge = (): Client => {
  const client: Client = { id: 'bridge', name: 'guest', role: 'guest', features: new Set(), close: vi.fn(), writableLength: () => 0, send: message => {
    const sent = message as unknown as Sent;
    events.push(sent);
    if (sent.event === 'link.route.open' && relayWorks) void opened(sent.data, client);
    return true;
  } };
  return client;
};
const opened = (data: Sent['data'], sender = bridge) => access.bridge('link.route.opened', { requestId: data.requestId, linkId: data.linkId, url: `https://guest.example.test/#${secret}` }, sender);
/** A Host and a Bridge started again over the same database. */
async function start(options: LinkAccessOptions = {}) {
  access?.stop();
  access = createLinkAccess({ timeoutMs: 30, ...options });
  bridge = newBridge();
  access.attach(bridge);
  const { routes } = await access.bridge('link.bridge.status', { available: true }, bridge);
  for (const route of routes) await opened(route);
  return routes;
}
async function newSession(): Promise<SessionRef> {
  const map = await createWork(projectPath, { title: 'Synthetic' });
  let sessionId = '';
  await updateMap(projectPath, map.work.id, current => { sessionId = addSession(current, { provider: 'claude', label: 'Synthetic', task: '' }).id; });
  return { projectPath, workId: map.work.id, sessionId };
}
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'link-host-'));
  vi.stubEnv('PARLEY_HOME', path.join(root, 'home'));
  projectPath = path.join(root, 'project');
  await mkdir(projectPath);
  await mkdir(path.join(root, 'home', 'desktop'), { recursive: true });
  await settings({ remoteAccess: true, remoteAccessEpoch: 'one' });
  ref = await newSession();
  events = [];
  secret = SECRET;
  relayWorks = true;
  await start();
});
afterEach(async () => { access.stop(); closeWorkDb(); vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); });

const create = async (change: object = {}) => await access.owner('link.create', { ref, rights: 'write', maxPeople: 1, expiresAt: LINK_NO_EXPIRY, showHistory: false, webOrigin: 'https://guest.example.test', ...change }) as On;
const status = async () => await access.owner('link.status', { ref }) as On;
const enter = (linkId: string, byte = 1, name = 'Alex') => access.bridge('link.enter', { linkId, guestKey: key(byte), name }, bridge);
const check = (linkId: string, byte = 1) => access.bridge('link.check', { linkId, guestKey: key(byte) }, bridge);
const ask = (linkId: string, message: GuestClientMessage, byte = 1) => access.bridge('link.request', { linkId, guestKey: key(byte), message }, bridge);
const say: GuestClientMessage = { type: 'chat.send', clientMsgId: 'm1', text: 'Synthetic', attachmentIds: [] };
const history: GuestClientMessage = { type: 'chat.history', afterSeq: 0, limit: 100 };
const page: GuestServerMessage = { type: 'chat.history', messages: [], nextSeq: 0, hasMore: false };

it('lets people in without the owner, as many as the link says, and shows who came', async () => {
  const link = await create();
  expect(link).toMatchObject({ state: 'on', maxPeople: 1, rights: 'write', url: `https://guest.example.test/#${SECRET}`, people: [] });
  expect(await Promise.all([enter(link.linkId, 1), enter(link.linkId, 2, 'Sam')])).toEqual([{ ok: true, name: 'Alex', rights: 'write' }, { ok: false, code: 'full' }]);
  expect(await enter(link.linkId, 1, 'Other')).toEqual({ ok: true, name: 'Alex', rights: 'write' });
  expect(await check(link.linkId, 2)).toEqual({ ok: false, code: 'unavailable' });
  await access.owner('link.update', { ref, maxPeople: 2 });
  expect(await enter(link.linkId, 2, 'Sam')).toMatchObject({ ok: true });
  expect((await status()).people.map(({ name, connected }) => [name, connected])).toEqual([['Alex', false], ['Sam', false]]);
});

it('keeps a removed person out and closes their connection only', async () => {
  const link = await create({ maxPeople: 2 });
  await enter(link.linkId, 1);
  await enter(link.linkId, 2, 'Sam');
  const { people } = await status();
  await access.owner('link.person.remove', { ref, personId: people.find(person => person.name === 'Alex')!.personId });
  expect(events.at(-1)).toEqual({ event: 'link.person.drop', data: { linkId: link.linkId, guestKey: key(1) } });
  expect([await check(link.linkId, 1), await enter(link.linkId, 1)]).toEqual([{ ok: false, code: 'revoked' }, { ok: false, code: 'revoked' }]);
  expect(await enter(link.linkId, 3, 'Alex')).toEqual({ ok: false, code: 'full' });
  expect(await check(link.linkId, 2)).toMatchObject({ ok: true });
});

it.each(['close', 'replace', 'term', 'session', 'remote access'] as const)('ends the open connections of a link on %s, for good', async mode => {
  const link = await create(mode === 'term' ? { expiresAt: Date.now() + 100 } : {});
  await enter(link.linkId);
  if (mode === 'close') await access.owner('link.close', { ref });
  else if (mode === 'replace') await create();
  else if (mode === 'session') await updateMap(projectPath, ref.workId, map => { map.sessions[0]!.lifecycle = 'closed'; });
  else if (mode === 'remote access') await settings({ remoteAccess: false, remoteAccessEpoch: 'two' });
  if (mode !== 'term') expect(await check(link.linkId)).toEqual({ ok: false, code: 'expired' });
  await vi.waitFor(() => expect(events).toContainEqual({ event: 'link.route.close', data: { linkId: link.linkId } }));
  if (mode === 'session') await updateMap(projectPath, ref.workId, map => { map.sessions[0]!.lifecycle = 'active'; });
  if (mode === 'remote access') await settings({ remoteAccess: true, remoteAccessEpoch: 'two' });
  expect(await enter(link.linkId)).toEqual({ ok: false, code: 'expired' });
  expect((await start()).map(route => route.linkId)).not.toContain(link.linkId);
});

it('refuses for now, but does not end a link, while the settings cannot be read', async () => {
  const link = await create();
  await enter(link.linkId);
  await writeFile(path.join(root, 'home', 'desktop', 'ui.json'), '{"remoteAcc');
  expect(await check(link.linkId)).toEqual({ ok: false, code: 'expired' });
  await new Promise(resolve => setTimeout(resolve, 300));
  await settings({ remoteAccess: true, remoteAccessEpoch: 'one' });
  expect(await check(link.linkId)).toMatchObject({ ok: true });
});

it('ends a link whose address changed: people hold a dead one', async () => {
  const link = await create();
  await enter(link.linkId);
  const again = await access.bridge('link.bridge.status', { available: true }, bridge) as { routes: Sent['data'][] };
  await opened(again.routes[0]!);
  expect(await status()).toMatchObject({ state: 'on', url: link.url });
  const { routes } = await access.bridge('link.bridge.status', { available: true }, bridge) as { routes: Sent['data'][] };
  await access.bridge('link.route.opened', { requestId: routes[0]!.requestId, linkId: link.linkId, url: 'https://guest.example.test/#another' }, bridge);
  expect(await status()).toEqual({ state: 'none' });
  expect(events.at(-1)).toEqual({ event: 'link.route.close', data: { linkId: link.linkId } });
});

it('ends such a link also when the address changed while Host was not running', async () => {
  const link = await create();
  await enter(link.linkId);
  access.detach(bridge);
  closeWorkDb();
  secret = 'another-secret';
  await start();
  expect(await status()).toEqual({ state: 'none' });
  expect(await check(link.linkId)).toMatchObject({ ok: false });
});

it('works after a restart with the same people, and never stores the address', async () => {
  const link = await create();
  await enter(link.linkId);
  access.detach(bridge);
  expect(await status()).toMatchObject({ state: 'on', url: null });
  closeWorkDb();
  expect(await start()).toMatchObject([{ linkId: link.linkId }]);
  expect(await status()).toMatchObject({ url: link.url, people: [{ name: 'Alex' }] });
  expect(await check(link.linkId)).toMatchObject({ ok: true, name: 'Alex' });
  closeWorkDb();
  for (const file of await readdir(path.join(root, 'home'), { recursive: true, withFileTypes: true })) {
    if (file.isFile()) expect((await readFile(path.join(file.parentPath, file.name))).includes(SECRET)).toBe(false);
  }
});

it('does not pass a word of a person who may only look to the conversation', async () => {
  const request = vi.fn(async () => page);
  await start({ conversation: { request } });
  const link = await create({ rights: 'view' });
  await enter(link.linkId);
  const file = { attachmentId: 'a1' };
  for (const message of [say, { type: 'attachment.start', ...file, mime: 'text/plain', size: 1 }, { type: 'attachment.chunk', ...file, index: 0, data: 'YQ==' }, { type: 'attachment.complete', ...file }, { type: 'attachment.cancel', ...file }] as GuestClientMessage[]) {
    expect(await ask(link.linkId, message)).toEqual({ type: 'guest.error', code: 'view_only' });
  }
  expect(request).not.toHaveBeenCalled();
  expect(await ask(link.linkId, history)).toEqual(page);
  expect(await ask(link.linkId, { type: 'guest.hello', protocol: 1 })).toMatchObject({ features: ['chat'] });
  const { personId } = (await status()).people[0]!;
  await access.owner('link.person.rights', { ref, personId, rights: 'write' });
  await ask(link.linkId, say);
  expect(request).toHaveBeenLastCalledWith(expect.objectContaining({ linkId: link.linkId }), expect.objectContaining({ personId, rights: 'write' }), say);
});

it('withholds an answer when its person was removed meanwhile, or when it is malformed', async () => {
  let answer!: (message: GuestServerMessage) => void;
  await start({ conversation: { request: () => new Promise(resolve => { answer = resolve; }) } });
  const link = await create();
  await enter(link.linkId);
  const malformed = ask(link.linkId, history);
  answer({ type: 'chat.history', path: '/private' } as never);
  expect(await malformed).toEqual({ type: 'guest.error', code: 'unavailable' });
  const late = ask(link.linkId, history);
  await access.owner('link.person.remove', { ref, personId: (await status()).people[0]!.personId });
  answer(page);
  await expect(late).rejects.toThrow();
});

it('says why a link could not be made, and leaves none behind', async () => {
  relayWorks = false;
  await expect(create()).rejects.toMatchObject({ data: { reason: 'unavailable' } });
  expect(await status()).toEqual({ state: 'none' });
  const pending = create();
  const request = events.findLast(item => item.event === 'link.route.open')!.data;
  await access.bridge('link.route.failed', { requestId: request.requestId, linkId: request.linkId }, bridge);
  await expect(pending).rejects.toMatchObject({ data: { reason: 'unavailable' } });
  await expect(opened(request)).rejects.toThrow();
  await access.bridge('link.bridge.status', { available: false }, bridge);
  await expect(create()).rejects.toMatchObject({ data: { reason: 'unsupported_version' } });
  access.detach(bridge);
  await expect(create()).rejects.toMatchObject({ data: { reason: 'unavailable' } });
  await settings({});
  await start();
  await expect(create()).rejects.toMatchObject({ data: { reason: 'unavailable' } });
});

it('does not open more links than the Relay carries for one Mac', async () => {
  let last!: SessionRef;
  for (let i = 0; i < 16; i += 1) await create({ ref: last = await newSession() });
  await expect(create()).rejects.toMatchObject({ data: { reason: 'link_limit' } });
  // Replacing one of them takes no new place.
  const before = events.length;
  await expect(create({ ref: last })).resolves.toMatchObject({ state: 'on' });
  expect(events.slice(before).map(item => item.event)).toEqual(['link.route.close', 'link.route.open']);
});

it('knows who is connected by the newest connection of a person', async () => {
  const link = await create();
  await enter(link.linkId);
  const presence = (channelId: string, connected: boolean) => access.bridge('link.presence', { linkId: link.linkId, guestKey: key(1), channelId, connected }, bridge);
  await presence('old', true);
  await presence('new', true);
  await presence('old', false);
  expect((await status()).people).toMatchObject([{ connected: true }]);
  await presence('new', false);
  expect((await status()).people).toMatchObject([{ connected: false }]);
  await expect(access.bridge('link.presence', { linkId: link.linkId, guestKey: key(2), channelId: 'other', connected: true }, bridge)).rejects.toThrow();
});

it('gives the browser only by the link, to a connected person who may write', async () => {
  const browser = { allowedOrigins: ['https://site.example.test'] };
  const grantFor = (linkId: string) => access.bridge('link.browser.grant', { linkId, guestKey: key(1), channelId: 'channel' }, bridge);
  const come = async (linkId: string) => { await enter(linkId); await access.bridge('link.presence', { linkId, guestKey: key(1), channelId: 'channel', connected: true }, bridge); };
  const plain = await create();
  await come(plain.linkId);
  expect(await grantFor(plain.linkId)).toMatchObject({ ok: false });
  const link = await create({ browser });
  expect(link.browser).toBe(true);
  await enter(link.linkId);
  expect(await grantFor(link.linkId)).toMatchObject({ ok: false });
  await come(link.linkId);
  const given = await grantFor(link.linkId);
  if (!given.ok) throw new Error('no grant');
  expect(await grantFor(link.linkId)).toEqual(given);
  expect(await access.owner('link.browser.verify', { grant: given.grant })).toEqual({ ok: true, ref, browser });
  expect(await access.owner('link.browser.verify', { grant: { ...given.grant, grantId: 'forged' } })).toMatchObject({ ok: false });
  await access.owner('link.person.rights', { ref, personId: given.grant.admissionId, rights: 'view' });
  expect(await access.owner('link.browser.verify', { grant: given.grant })).toMatchObject({ ok: false });
  expect(await grantFor(link.linkId)).toMatchObject({ ok: false });
});

it('switches the browser of a live link on and off, and never to a person who may only look', async () => {
  const grantFor = (linkId: string) => access.bridge('link.browser.grant', { linkId, guestKey: key(1), channelId: 'channel' }, bridge);
  const come = async (linkId: string) => { await enter(linkId); await access.bridge('link.presence', { linkId, guestKey: key(1), channelId: 'channel', connected: true }, bridge); };
  const link = await create();
  await come(link.linkId);
  expect(await access.owner('link.update', { ref, browser: LINK_BROWSER_POLICY })).toMatchObject({ browser: true });
  const given = await grantFor(link.linkId);
  if (!given.ok) throw new Error('no grant');
  expect(await access.owner('link.browser.verify', { grant: given.grant })).toEqual({ ok: true, ref, browser: LINK_BROWSER_POLICY });
  expect(await access.owner('link.update', { ref, maxPeople: 2 })).toMatchObject({ browser: true });
  expect(await access.owner('link.update', { ref, browser: null })).toMatchObject({ browser: false });
  expect(await grantFor(link.linkId)).toMatchObject({ ok: false });
  expect(await access.owner('link.browser.verify', { grant: given.grant })).toMatchObject({ ok: false });

  const viewed = await create({ rights: 'view' });
  await come(viewed.linkId);
  await access.owner('link.update', { ref, browser: LINK_BROWSER_POLICY });
  expect(await grantFor(viewed.linkId)).toMatchObject({ ok: false });
});

it('listens to its newest Bridge only', async () => {
  const link = await create();
  const old = bridge;
  bridge = newBridge();
  access.attach(bridge);
  expect(old.close).toHaveBeenCalledOnce();
  await expect(access.bridge('link.check', { linkId: link.linkId, guestKey: key(1) }, old)).rejects.toThrow();
  await expect(check(link.linkId)).rejects.toThrow();
  await access.bridge('link.bridge.status', { available: true }, bridge);
  access.detach(old);
  expect(await enter(link.linkId)).toMatchObject({ ok: true });
});

it('tells the conversation when a link appears, changes and ends, however it ends', async () => {
  const seen: string[] = [];
  const names = new Map<string, string>();
  const name = (linkId: string) => names.get(linkId) ?? names.set(linkId, `link${names.size + 1}`).get(linkId)!;
  await start({ conversation: {
    request: async () => page,
    changed: link => { seen.push(`changed ${name(link.linkId)}`); },
    ended: link => { seen.push(`ended ${name(link.linkId)}`); },
  } });
  const first = await create();
  await enter(first.linkId);
  const { personId } = (await status()).people[0]!;
  await access.owner('link.person.rights', { ref, personId, rights: 'view' });
  await access.owner('link.update', { ref, maxPeople: 2 });
  await access.owner('link.person.remove', { ref, personId });
  await create();
  await access.owner('link.close', { ref });
  await create({ expiresAt: Date.now() + 300 });
  await vi.waitFor(() => expect(seen.at(-1)).toBe('ended link3'));
  expect(seen).toEqual([
    'changed link1', 'changed link1', 'changed link1', 'changed link1',
    'changed link2', 'ended link1', 'ended link2',
    'changed link3', 'ended link3',
  ]);
});
