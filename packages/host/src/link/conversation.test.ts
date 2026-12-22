/** The parts of session links together in a real Host: a fake agent in a real PTY, the Bridge and the owner on the socket. */
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  addLinkMessage, addSession, claimLinkMessage, closeWorkDb, createSessionLink, createWork, enterSessionLink, LINK_NO_EXPIRY, linkMessages, updateMap,
} from '@parley/core';
import type { ShareLink } from '@parley/core';
import { GUEST_FEATURE, PROTOCOL_VERSION } from '@parley/protocol';
import type { SessionRef } from '@parley/protocol';
import type { GuestClientMessage, GuestServerMessage, LinkFeedItem } from '@parley/protocol/remote';
import { connectRaw, hello, removeHome, tempHome, waitConnected, type RawMessage } from '../../test/helpers.js';
import { startHost, type RunningHost } from '../host.js';
import { fakePty } from '../../test/fake-pty.js';
import { createLinkConversation } from './conversation.js';

const ORIGIN = 'https://guest.example.test';
const key = (byte: number) => Buffer.alloc(32, byte).toString('base64url');

/**
 * A stand-in for `claude`: it takes a bracketed paste and Enter in raw mode, writes the hook journal and posts the feed
 * hooks of the settings file it was given, and answers every prompt. `received.txt` beside it keeps what was typed.
 */
const AGENT = `#!/usr/bin/env node
const { appendFileSync, mkdirSync, readFileSync } = require('node:fs');
const path = require('node:path');
const args = process.argv;
const settings = JSON.parse(readFileSync(args[args.indexOf('--settings') + 1], 'utf8'));
const flag = name => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
const session = flag('--session-id') ?? flag('--resume');
const env = process.env;
const mcp = args[args.indexOf('--mcp-config') + 1];
const mcpToken = JSON.parse(mcp.startsWith('{') ? mcp : readFileSync(mcp, 'utf8')).mcpServers.parley.env.PARLEY_AGENT_TOKEN;
const events = path.join(env.PARLEY_WORK_DIR, 'events');
const journal = name => { mkdirSync(events, { recursive: true }); appendFileSync(path.join(events, env.PARLEY_SESSION_ID + '.jsonl'), JSON.stringify({ hook_event_name: name }) + '\\n'); };
const post = async (name, body) => {
  const hook = (settings.hooks[name] ?? []).flatMap(group => group.hooks).find(item => item.type === 'http');
  if (!hook) return;
  await fetch(hook.url, { method: 'POST', body: JSON.stringify({ hook_event_name: name, session_id: session, ...body }),
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + env.PARLEY_HOOK_TOKEN, 'X-Parley-Session': env.PARLEY_SESSION_ID } });
};
let turns = 0;
let queue = Promise.resolve();
const turn = async line => {
  appendFileSync(path.join(__dirname, 'received.txt'), line + '\\n');
  journal('UserPromptSubmit');
  await post('UserPromptSubmit', { prompt: line });
  let said = line;
  try { said = JSON.parse(line).text; } catch {}
  if (said === 'your own tokens') said = [env.PARLEY_HOOK_TOKEN, mcpToken].map(token => '<' + token + '>').join(' ');
  await post('MessageDisplay', { message_id: 'answer-' + process.pid + '-' + ++turns, index: 0, delta: 'answer to ' + said, final: true });
  journal('Stop');
  await post('Stop', {});
};
process.stdin.setRawMode(true);
process.stdin.setEncoding('utf8');
let buffer = '';
process.stdin.on('data', chunk => {
  buffer += chunk;
  for (let at = buffer.indexOf('\\r'); at !== -1; at = buffer.indexOf('\\r')) {
    const line = buffer.slice(0, at).replace(/\\x1b\\[20[01]~/g, '');
    buffer = buffer.slice(at + 1);
    if (line) queue = queue.then(() => turn(line));
  }
});
process.stdout.write('\\x1b[?2004h');
journal('SessionStart');
`;

let home: string;
let projectPath: string;
let agent: string;
let hosts: RunningHost[];
let closers: (() => void)[];

beforeEach(async () => {
  home = await tempHome();
  hosts = [];
  closers = [];
  projectPath = path.join(home, 'project');
  await mkdir(projectPath);
  await mkdir(path.join(home, 'desktop'));
  await writeFile(path.join(home, 'desktop', 'ui.json'), JSON.stringify({ remoteAccess: true, remoteAccessEpoch: 'one' }));
  agent = path.join(home, 'agent.cjs');
  await writeFile(agent, AGENT);
  await chmod(agent, 0o755);
  vi.stubEnv('PARLEY_HOME', home);
  vi.stubEnv('PARLEY_CLAUDE_BIN', agent);
});
afterEach(async () => {
  for (const close of closers) close();
  await Promise.all(hosts.map(host => host.context.shutdown('test-cleanup')));
  closeWorkDb();
  vi.unstubAllEnvs();
  await removeHome(home);
});

async function start() {
  // The version turns the HTTP hooks of the feed on; no other CLI is found, and none is asked.
  const host = await startHost({ home, probeVersion: async command => command === 'claude' || command === agent ? '2.1.355' : null });
  hosts.push(host);
  return { host, token: (await readFile(host.paths.token, 'utf8')).trim() };
}

/** A connection that answers calls by id and hands events to `onEvent`. */
async function connect(socketPath: string, onEvent: (message: RawMessage) => void = () => {}) {
  const client = connectRaw(socketPath);
  await waitConnected(client.socket);
  closers.push(() => client.close());
  const pending = new Map<number, (message: RawMessage) => void>();
  let ids = 100;
  const pump = () => void client.next().then(message => {
    if (typeof message.id === 'number') pending.get(message.id)?.(message);
    else onEvent(message);
    pump();
  });
  const raw = (method: string, params: unknown) => new Promise<RawMessage>(resolve => {
    const id = ++ids;
    pending.set(id, resolve);
    client.send({ id, method, params });
  });
  const call = async <T>(method: string, params: unknown): Promise<T> => {
    const reply = await raw(method, params);
    if (reply.error) throw new Error(`${method}: ${reply.error.code} ${reply.error.message}`);
    return reply.result as T;
  };
  return { client, start: pump, raw, call };
}

async function ownerWindow(socketPath: string, token: string) {
  const owner = await connect(socketPath);
  await hello(owner.client, token, { client: 'desktop' });
  owner.start();
  return owner;
}

/** The Bridge: it makes the address of every route Host asks for. */
async function bridge(socketPath: string, token: string) {
  const address = (linkId: string) => `${ORIGIN}/#synthetic-${linkId}`;
  const peer = await connect(socketPath, message => {
    if (message.event !== 'link.route.open') return;
    const { requestId, linkId } = message.data as { requestId: string; linkId: string };
    void peer.call('link.route.opened', { requestId, linkId, url: address(linkId) });
  });
  peer.client.send({ id: 1, method: 'hello', params: { client: 'guest', token, protocol: PROTOCOL_VERSION, features: [GUEST_FEATURE] } });
  await peer.client.next();
  peer.start();
  const { routes } = await peer.call<{ routes: { requestId: string; linkId: string }[] }>('link.bridge.status', { available: true });
  for (const { requestId, linkId } of routes) await peer.call('link.route.opened', { requestId, linkId, url: address(linkId) });
  return peer;
}

type Peer = Awaited<ReturnType<typeof bridge>>;
const ask = (peer: Peer, linkId: string, byte: number, message: GuestClientMessage) =>
  peer.call<GuestServerMessage>('link.request', { linkId, guestKey: key(byte), message });
const say = (peer: Peer, linkId: string, byte: number, text: string, attachmentIds: string[] = []) =>
  ask(peer, linkId, byte, { type: 'chat.send', clientMsgId: `m-${byte}-${text.length}`, text, attachmentIds });

/** The conversation as a page would hold it. */
async function read(peer: Peer, linkId: string, byte: number) {
  const items = new Map<number, LinkFeedItem>();
  let epoch: string | undefined;
  let after = 0;
  for (;;) {
    const reply = await ask(peer, linkId, byte, { type: 'link.feed', after, ...(epoch ? { epoch } : {}) });
    if (reply.type !== 'link.feed') throw new Error(JSON.stringify(reply));
    for (const item of reply.items) if (item.kind === 'gone') items.delete(item.n); else items.set(item.n, item);
    ({ epoch, rev: after } = reply);
    if (!reply.more) {
      const said = [...items.values()].sort((a, b) => a.n - b.n)
        .flatMap(item => item.kind === 'message' ? [`${item.author.kind} ${item.author.name}${item.author.self ? ' (self)' : ''}: ${item.text}`] : []);
      return { said, waiting: reply.waiting };
    }
  }
}
const eventually = <T>(body: () => T | Promise<T>) => vi.waitFor(body, { timeout: 20_000, interval: 200 });

it('carries two people and the owner through one agent, until the link is closed', async () => {
  const { host, token } = await start();
  const owner = await ownerWindow(host.paths.socket, token);
  const peer = await bridge(host.paths.socket, token);
  const map = await createWork(projectPath, { title: 'Synthetic' });
  const { ref } = await owner.call<{ ref: SessionRef }>('sessions.create', { projectPath, workId: map.work.id, provider: 'claude', label: 'Builder', task: '', parent: null });
  const link = await owner.call<{ linkId: string }>('link.create', { ref, rights: 'write', maxPeople: 2, expiresAt: LINK_NO_EXPIRY, showHistory: false, webOrigin: ORIGIN });
  for (const [byte, name] of [[1, 'Alex'], [2, 'Sam']] as const) await peer.call('link.enter', { linkId: link.linkId, guestKey: key(byte), name });

  expect(await say(peer, link.linkId, 1, 'from Alex')).toMatchObject({ type: 'chat.ack' });
  expect(await say(peer, link.linkId, 2, 'from Sam, later')).toMatchObject({ type: 'chat.ack' });
  await eventually(async () => expect((await read(peer, link.linkId, 1)).said).toHaveLength(4));
  await owner.call('pty.send', { ref, text: 'from the owner', submit: true });
  await eventually(async () => expect((await read(peer, link.linkId, 2)).said).toHaveLength(6));
  expect((await read(peer, link.linkId, 1)).said).toEqual([
    'guest Alex (self): from Alex', 'agent Builder: answer to from Alex',
    'guest Sam: from Sam, later', 'agent Builder: answer to from Sam, later',
    'owner Owner: from the owner', 'agent Builder: answer to from the owner',
  ]);
  expect((await read(peer, link.linkId, 2)).said[2]).toBe('guest Sam (self): from Sam, later');

  // A file of a person reaches the agent as a path on this computer.
  const file = Buffer.from('synthetic file');
  await ask(peer, link.linkId, 1, { type: 'attachment.start', attachmentId: 'a1', mime: 'text/plain', size: file.length });
  await ask(peer, link.linkId, 1, { type: 'attachment.chunk', attachmentId: 'a1', index: 0, data: file.toString('base64') });
  expect(await say(peer, link.linkId, 1, 'with a file', ['a1'])).toEqual({ type: 'guest.error', code: 'bad_request' });
  await ask(peer, link.linkId, 1, { type: 'attachment.complete', attachmentId: 'a1' });
  expect(await say(peer, link.linkId, 2, 'not my file', ['a1'])).toEqual({ type: 'guest.error', code: 'bad_request' });
  expect(await say(peer, link.linkId, 1, 'with a file', ['a1'])).toMatchObject({ type: 'chat.ack' });
  await eventually(async () => expect((await read(peer, link.linkId, 1)).said).toContain('agent Builder: answer to with a file'));
  const typed = JSON.parse((await readFile(path.join(home, 'received.txt'), 'utf8')).trim().split('\n').at(-1)!) as { materials: { path: string }[] };
  expect(await readFile(typed.materials[0]!.path, 'utf8')).toBe('synthetic file');

  // The tokens made for this very launch are in no settings, yet the agent can say them.
  await say(peer, link.linkId, 1, 'your own tokens');
  await eventually(async () => expect((await read(peer, link.linkId, 1)).said.at(-1)).toMatch(/^agent Builder: answer to </));
  expect((await read(peer, link.linkId, 1)).said.at(-1)).not.toMatch(/[0-9a-f]{32}|undefined/);

  // Anything else is not a part of a link.
  expect(await ask(peer, link.linkId, 1, { type: 'guest.enter' })).toEqual({ type: 'guest.error', code: 'bad_request' });

  await owner.call('link.close', { ref });
  const after = await peer.raw('link.request', { linkId: link.linkId, guestKey: key(1), message: { type: 'link.feed', after: 0 } });
  expect(after.result).toBeUndefined();
  expect(after.error).toBeDefined();
}, 60_000);

it('delivers on start what an earlier Host left waiting, and leaves unknown what it was typing', async () => {
  const first = await start();
  const owner = await ownerWindow(first.host.paths.socket, first.token);
  const map = await createWork(projectPath, { title: 'Synthetic' });
  const { ref } = await owner.call<{ ref: SessionRef }>('sessions.create', { projectPath, workId: map.work.id, provider: 'claude', label: 'Builder', task: '', parent: null });
  // The process must have reported itself, so that there is a conversation to resume.
  await eventually(async () => expect(await readFile(path.join(projectPath, '.parley', 'works', ref.workId, 'events', `${ref.sessionId}.jsonl`), 'utf8')).toContain('SessionStart'));
  await first.host.context.shutdown('restart');
  hosts = [];

  const link: ShareLink = createSessionLink(ref, { rights: 'write', maxPeople: 1, expiresAt: LINK_NO_EXPIRY, showHistory: true, browser: null, webOrigin: ORIGIN, accessEpoch: 'one' });
  enterSessionLink(link.linkId, key(1), 'Alex');
  const half = addLinkMessage(link.linkId, key(1), { clientMsgId: 'm1', text: 'half way', attachmentIds: [] });
  addLinkMessage(link.linkId, key(1), { clientMsgId: 'm2', text: 'still waiting', attachmentIds: [] });
  claimLinkMessage(half.id);
  closeWorkDb();

  await start();
  await eventually(() => expect(linkMessages(link.linkId).map(message => `${message.text}=${message.state}`)).toEqual(['half way=unknown', 'still waiting=sent']));
  const received = (await readFile(path.join(home, 'received.txt'), 'utf8')).trim().split('\n');
  expect(received.map(line => (JSON.parse(line) as { text: string }).text)).toEqual(['still waiting']);
}, 60_000);

it('reads the keys once per process, holds a launch for the owner, and ignores sessions without a link', async () => {
  const map = await createWork(projectPath, { title: 'Synthetic' });
  const ids: string[] = [];
  await updateMap(projectPath, map.work.id, current => {
    for (const label of ['Shared', 'Private']) ids.push(addSession(current, { provider: 'claude', label, task: '' }).id);
  });
  const [ref, other] = ids.map(sessionId => ({ projectPath, workId: map.work.id, sessionId })) as [SessionRef, SessionRef];
  const link = createSessionLink(ref, { rights: 'write', maxPeople: 1, expiresAt: LINK_NO_EXPIRY, showHistory: true, browser: null, webOrigin: ORIGIN, accessEpoch: 'one' });
  const { person } = enterSessionLink(link.linkId, key(1), 'Alex');
  const pty = fakePty();
  pty.live = false;
  let changed: (ref: SessionRef) => void = () => {};
  const secrets = vi.fn(async () => [`synthetic-key-${pty.pid}`]);
  const launch = vi.fn(async () => 'held' as const);
  const conversation = createLinkConversation({
    feed: { subscribe: () => {}, unsubscribe: () => {}, snapshot: async () => ({ items: [] }) as never, history: async () => ({ segments: [] }), historyPage: async () => ({ items: [], before: null }) },
    pty: pty.manager,
    activity: { get: () => undefined, onChange: listener => { changed = ref => listener(ref, undefined as never); return () => {}; } },
    send: async () => { throw new Error('nothing to type into'); },
    compacting: () => false,
    launch,
    starting: () => false,
    secrets,
    accessEpoch: () => 'one',
    session: () => ({ provider: 'claude', label: 'Shared' }),
    log: { info: () => {}, warn: () => {}, error: () => {} },
  });
  closers.push(() => conversation.stop());
  const feed = () => conversation.request(link, person, { type: 'link.feed', after: 0 });

  await feed();
  await feed();
  expect(secrets).toHaveBeenCalledTimes(1);
  pty.live = true;
  await feed();
  expect(secrets).toHaveBeenCalledTimes(2);
  secrets.mockRejectedValueOnce(new Error('synthetic'));
  pty.pid += 1;
  expect(await feed()).toEqual({ type: 'guest.error', code: 'unavailable' });
  expect(await feed()).toMatchObject({ type: 'link.feed' });

  pty.live = false;
  await conversation.request(link, person, { type: 'chat.send', clientMsgId: 'm1', text: 'wake up', attachmentIds: [] });
  await vi.waitFor(() => expect(launch).toHaveBeenCalledTimes(1));
  changed(other);
  pty.emitExit(other);
  expect(launch).toHaveBeenCalledTimes(1);
  expect(linkMessages(link.linkId)[0]!.state).toBe('queued');
});
