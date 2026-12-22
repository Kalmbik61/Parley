import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { closeWorkDb, workDb } from './db.js';
import { addSession } from './map.js';
import { createWork, onMapWritten, readMap, updateMap } from './store.js';
import {
  addLinkMessage, claimLinkMessage, closeSessionLink, createSessionLink, endStaleSessionLinks, enterSessionLink, findSessionLink, linkMessage, linkMessageAllowed,
  linkMessages, linkPeople, linkPerson, listSessionLinks, LINK_NO_EXPIRY, recoverLinkMessages, removeLinkPerson, setLinkPersonRights, settleLinkMessage, updateSessionLink,
} from './session-link-store.js';

let root: string;
let target: { projectPath: string; workId: string; sessionId: string };
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'parley-session-link-'));
  vi.stubEnv('PARLEY_HOME', path.join(root, 'home'));
  const projectPath = path.join(root, 'project');
  await mkdir(projectPath);
  const map = await createWork(projectPath, { title: 'Synthetic' });
  let sessionId = '';
  await updateMap(projectPath, map.work.id, current => { sessionId = addSession(current, { provider: 'claude', label: 'Synthetic', task: '' }).id; });
  target = { projectPath, workId: map.work.id, sessionId };
});
afterEach(async () => {
  closeWorkDb();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

const key = (byte: number) => Buffer.alloc(32, byte).toString('base64url');
const options = { rights: 'write' as const, maxPeople: 1, expiresAt: LINK_NO_EXPIRY, webOrigin: 'https://guest.example.test', accessEpoch: '', browser: null, showHistory: false };
const say = (clientMsgId: string, text = clientMsgId) => ({ clientMsgId, text, attachmentIds: [] });
const session = async () => (await readMap(target.projectPath, target.workId)).sessions[0]!;

it('lets in as many people as the link says, and the same ones again', () => {
  const link = createSessionLink(target, options);
  expect(enterSessionLink(link.linkId, key(1), ' Alex\n ').person).toMatchObject({ name: 'Alex', rights: 'write' });
  expect(() => enterSessionLink(link.linkId, key(2), 'Sam')).toThrow('session-link-full');
  expect(enterSessionLink(link.linkId, key(1), 'Other name')).toMatchObject({ first: false, person: { name: 'Alex' } });
  updateSessionLink(link.linkId, { maxPeople: 2 });
  expect(enterSessionLink(link.linkId, key(2), 'alex').person.name).toBe('alex 2');
  updateSessionLink(link.linkId, { maxPeople: 1 });
  expect(linkPerson(link.linkId, key(2)).person.name).toBe('alex 2');
});

it('never gives the place of a removed person to a new key, and never lets that person back', () => {
  const link = createSessionLink(target, options);
  const { person } = enterSessionLink(link.linkId, key(1), 'Alex');
  addLinkMessage(link.linkId, key(1), say('m1'));
  removeLinkPerson(link.linkId, person.personId);
  expect(() => linkPerson(link.linkId, key(1))).toThrow('session-link-removed');
  expect(() => enterSessionLink(link.linkId, key(1), 'Alex')).toThrow('session-link-removed');
  expect(() => enterSessionLink(link.linkId, key(2), 'Alex')).toThrow('session-link-full');
  expect(linkMessages(link.linkId).map(item => item.state)).toEqual(['cancelled']);
});

it('closes the free places with a removal: the removed person still has the address', () => {
  const link = createSessionLink(target, { ...options, maxPeople: 5 });
  const { person } = enterSessionLink(link.linkId, key(1), 'Alex');
  enterSessionLink(link.linkId, key(2), 'Sam');
  removeLinkPerson(link.linkId, person.personId);
  expect(() => enterSessionLink(link.linkId, key(3), 'Alex')).toThrow('session-link-full');
  expect(linkPerson(link.linkId, key(2))).toMatchObject({ link: { maxPeople: 2 }, person: { name: 'Sam' } });
  // The owner may still decide otherwise.
  updateSessionLink(link.linkId, { maxPeople: 3 });
  expect(enterSessionLink(link.linkId, key(3), 'Robin').first).toBe(true);
});

it('ends with its term, its replacement, the session and the workspace', async () => {
  const now = Date.now();
  const first = createSessionLink(target, { ...options, expiresAt: now + 1000 });
  enterSessionLink(first.linkId, key(1), 'Alex');
  expect(() => linkPerson(first.linkId, key(1), now + 1000)).toThrow('session-link-closed');
  expect(findSessionLink(target, now + 1000)).toBeNull();
  updateSessionLink(first.linkId, { expiresAt: now + 5000 });
  expect(linkPerson(first.linkId, key(1), now + 1000).person.name).toBe('Alex');

  const second = createSessionLink(target, options);
  expect(() => linkPerson(first.linkId, key(1))).toThrow('session-link-closed');
  expect(() => enterSessionLink(second.linkId, key(1), 'Alex')).not.toThrow();
  expect(listSessionLinks().map(link => link.linkId)).toEqual([second.linkId]);

  await updateMap(target.projectPath, target.workId, map => { map.sessions[0]!.lifecycle = 'closed'; });
  expect(() => linkPerson(second.linkId, key(1))).toThrow('session-link-closed');
  expect(() => createSessionLink(target, options)).toThrow('session-link-session-unavailable');
  expect(endStaleSessionLinks(() => undefined).map(link => link.linkId)).toEqual([second.linkId]);
  await updateMap(target.projectPath, target.workId, map => { map.sessions[0]!.lifecycle = 'active'; });
  expect(() => linkPerson(second.linkId, key(1))).toThrow('session-link-closed');
});

it('ends with remote access, and does not come back with it', () => {
  const link = createSessionLink(target, { ...options, accessEpoch: 'before' });
  expect(endStaleSessionLinks(() => 'before')).toEqual([]);
  expect(endStaleSessionLinks(() => undefined)).toEqual([]);
  expect(endStaleSessionLinks(() => 'after').map(item => item.linkId)).toEqual([link.linkId]);
  createSessionLink(target, { ...options, accessEpoch: 'after' });
  expect(endStaleSessionLinks(() => null)).toHaveLength(1);
  expect(listSessionLinks()).toEqual([]);
});

it('is not for an earlier guest session', async () => {
  await updateMap(target.projectPath, target.workId, map => { map.sessions[0]!.guest = { state: 'prepared' }; });
  expect(() => createSessionLink(target, options)).toThrow('session-link-session-unavailable');
});

it('marks the session as shared for as long as its link is on, and tells the listeners', async () => {
  const versions: number[] = [];
  const stop = onMapWritten(event => versions.push(event.version));
  const link = createSessionLink(target, options);
  expect((await session()).shared).toBe(true);
  createSessionLink(target, options);
  expect((await session()).shared).toBe(true);
  await updateMap(target.projectPath, target.workId, map => { map.sessions[0]!.label = 'Renamed'; });
  expect((await session()).shared).toBe(true);
  closeSessionLink(findSessionLink(target)!.linkId);
  expect(await session()).not.toHaveProperty('shared');
  expect(findSessionLink(target)).toBeNull();
  closeSessionLink(link.linkId);
  stop();
  expect(versions.length).toBe(4);
  await updateMap(target.projectPath, target.workId, map => { map.sessions = []; });
  expect(workDb().prepare('SELECT * FROM session_links').all()).toEqual([]);
});

it('marks the session with the id of the link whose browser is shared, only while it is', async () => {
  const now = Date.now();
  const browser = '{"allowedOrigins":[],"allowPublicSites":true}';
  const marked = async () => (await session()).sharedBrowser;
  const versions: number[] = [];
  const stop = onMapWritten(event => versions.push(event.version));
  const link = createSessionLink(target, options);
  expect(await session()).not.toHaveProperty('sharedBrowser');
  updateSessionLink(link.linkId, { browser });
  expect(await marked()).toBe(link.linkId);
  updateSessionLink(link.linkId, { maxPeople: 2 });
  expect(findSessionLink(target)!.browser).toBe(browser);
  expect(await marked()).toBe(link.linkId);
  updateSessionLink(link.linkId, { browser: null });
  expect(await session()).not.toHaveProperty('sharedBrowser');
  expect(await session()).toHaveProperty('shared', true);
  expect(versions.length).toBe(3);
  stop();

  const first = createSessionLink(target, { ...options, browser });
  expect(await marked()).toBe(first.linkId);
  const second = createSessionLink(target, { ...options, browser });
  expect(second.linkId).not.toBe(first.linkId);
  expect(await marked()).toBe(second.linkId);
  closeSessionLink(second.linkId);
  expect(await session()).not.toHaveProperty('sharedBrowser');

  createSessionLink(target, { ...options, browser, expiresAt: now + 1000 });
  expect(endStaleSessionLinks(() => undefined, now + 1000)).toHaveLength(1);
  expect(await session()).not.toHaveProperty('sharedBrowser');

  createSessionLink(target, { ...options, browser });
  createSessionLink(target, options);
  expect(await session()).not.toHaveProperty('sharedBrowser');
});

it('takes messages only from those who may write, and each one once', () => {
  const link = createSessionLink(target, { ...options, maxPeople: 2 });
  const alex = enterSessionLink(link.linkId, key(1), 'Alex').person;
  expect(() => addLinkMessage(link.linkId, key(2), say('m1'))).toThrow('session-link-unknown-person');
  const accepted = addLinkMessage(link.linkId, key(1), say('m1', 'Привет'));
  expect(accepted).toMatchObject({ name: 'Alex', text: 'Привет', state: 'queued' });
  expect(addLinkMessage(link.linkId, key(1), say('m1', 'Привет')).id).toBe(accepted.id);
  expect(() => addLinkMessage(link.linkId, key(1), say('m1', 'Other'))).toThrow('session-link-message-conflict');
  setLinkPersonRights(link.linkId, alex.personId, 'view');
  expect(linkMessage(accepted.id)!.state).toBe('cancelled');
  expect(() => addLinkMessage(link.linkId, key(1), say('m2'))).toThrow('session-link-view-only');
  updateSessionLink(link.linkId, { rights: 'view' });
  expect(enterSessionLink(link.linkId, key(2), 'Sam').person.rights).toBe('view');
  expect(linkPeople(link.linkId).map(person => person.name)).toEqual(['Alex', 'Sam']);
});

it('asks for the right to write again when a message is taken and right before Enter', () => {
  const link = createSessionLink(target, options);
  const { person } = enterSessionLink(link.linkId, key(1), 'Alex');
  const [first, second, third] = ['m1', 'm2', 'm3'].map(id => addLinkMessage(link.linkId, key(1), say(id)));
  expect(claimLinkMessage(first!.id)).toMatchObject({ state: 'sending' });
  expect(claimLinkMessage(first!.id)).toBeNull();
  expect(linkMessageAllowed(first!.id)).toBe(true);
  settleLinkMessage(first!.id, 'queued');
  expect(claimLinkMessage(first!.id)).not.toBeNull();
  removeLinkPerson(link.linkId, person.personId);
  expect(linkMessageAllowed(first!.id)).toBe(false);
  settleLinkMessage(first!.id, 'refused');
  expect(claimLinkMessage(second!.id)).toBeNull();
  expect([first, second, third].map(item => linkMessage(item!.id)!.state)).toEqual(['refused', 'cancelled', 'cancelled']);
});

it('does not type a message found half-way by a new Host again', () => {
  const link = createSessionLink(target, options);
  enterSessionLink(link.linkId, key(1), 'Alex');
  const [first, second] = ['m1', 'm2'].map(id => addLinkMessage(link.linkId, key(1), say(id)));
  claimLinkMessage(first!.id);
  recoverLinkMessages();
  expect(linkMessage(first!.id)!.state).toBe('unknown');
  expect(claimLinkMessage(first!.id)).toBeNull();
  expect(linkMessages(link.linkId, 'queued').map(item => item.id)).toEqual([second!.id]);
});

it('refuses malformed links, names, keys and messages', () => {
  for (const bad of [{ maxPeople: 0 }, { maxPeople: 17 }, { expiresAt: 1 }, { webOrigin: 'http://guest.example.test' }, { rights: 'admin' as never }]) {
    expect(() => createSessionLink(target, { ...options, ...bad })).toThrow('session-link-invalid');
  }
  const link = createSessionLink(target, options);
  for (const [badKey, name] of [['short', 'Alex'], [key(1), ' \n'], [key(1), 'x'.repeat(65)]] as const) expect(() => enterSessionLink(link.linkId, badKey, name)).toThrow('session-link-invalid');
  enterSessionLink(link.linkId, key(1), 'Alex');
  for (const bad of [say('bad id'), say('m1', ' '), say('m1', 'я'.repeat(9000)), say('m1', '\ud800')]) expect(() => addLinkMessage(link.linkId, key(1), bad)).toThrow('session-link-invalid');
});
