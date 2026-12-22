/**
 * A link to an ordinary session: who has entered by it, what they may do, and their messages waiting for the agent.
 * Host only. The link secret is never here: the Bridge derives it from its own key and the link id.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { SQLInputValue } from 'node:sqlite';
import { workDb } from './db.js';
import { isGuestSession } from './guest-session.js';
import { announceWork, readTransaction, viewMap, workStamp } from './store.js';

export type LinkRights = 'write' | 'view';
export interface LinkTarget { projectPath: string; workId: string; sessionId: string }
export interface ShareLink extends LinkTarget {
  linkId: string; routeId: string; rights: LinkRights; maxPeople: number;
  /** Epoch ms; `LINK_NO_EXPIRY` for a link without a term. */
  expiresAt: number;
  /** ISO time the visible part of the conversation begins at; `null` — all of it. */
  visibleFrom: string | null;
  /** Site rules of the shared browser as JSON checked by Host; `null` — people of the link do not get the browser. */
  browser: string | null;
  webOrigin: string; accessEpoch: string;
}
export interface LinkPerson { personId: string; linkId: string; guestKey: string; name: string; rights: LinkRights; removed: boolean; joinedAt: number }
export type LinkMessageState = 'queued' | 'sending' | 'sent' | 'refused' | 'cancelled' | 'unknown';
export interface LinkMessage { id: string; linkId: string; personId: string; name: string; text: string; attachmentIds: string[]; state: LinkMessageState; at: number }
export type LinkErrorCode = 'closed' | 'full' | 'removed' | 'unknown-person' | 'view-only' | 'queue-full' | 'message-conflict' | 'invalid' | 'session-unavailable';
export class SessionLinkError extends Error {
  constructor(readonly code: LinkErrorCode) { super(`session-link-${code}`); }
}

export const LINK_NO_EXPIRY = Number.MAX_SAFE_INTEGER;
/** One Relay route carries at most this many connections. */
export const LINK_MAX_PEOPLE = 16;
export const LINK_NAME_MAX = 64;
const LINK_MAX_QUEUED = 100;
const TEXT_MAX_BYTES = 16 * 1024;

interface LinkRow { link_id: string; route_id: string; project_path: string; work_id: string; session_id: string; rights: LinkRights; max_people: number; expires_at: number; visible_from: string | null; browser: string | null; web_origin: string; access_epoch: string; address_hash: string | null; state: 'on' | 'off' }
interface PersonRow { person_id: string; link_id: string; guest_key: string; name: string; rights: LinkRights; state: 'in' | 'removed'; joined_at: number }
interface MessageRow { id: string; link_id: string; person_id: string; name: string; text: string; attachment_ids: string; state: LinkMessageState; at: number }

function fail(code: LinkErrorCode): never { throw new SessionLinkError(code); }
const toLink = (row: LinkRow): ShareLink => ({ linkId: row.link_id, routeId: row.route_id, projectPath: row.project_path, workId: row.work_id, sessionId: row.session_id,
  rights: row.rights, maxPeople: row.max_people, expiresAt: row.expires_at, visibleFrom: row.visible_from, browser: row.browser, webOrigin: row.web_origin, accessEpoch: row.access_epoch });
const toPerson = (row: PersonRow): LinkPerson => ({ personId: row.person_id, linkId: row.link_id, guestKey: row.guest_key, name: row.name, rights: row.rights, removed: row.state === 'removed', joinedAt: row.joined_at });
const toMessage = (row: MessageRow): LinkMessage => ({ id: row.id, linkId: row.link_id, personId: row.person_id, name: row.name, text: row.text,
  attachmentIds: JSON.parse(row.attachment_ids) as string[], state: row.state, at: row.at });
const MESSAGE = 'SELECT m.*, p.name FROM session_link_messages m JOIN session_link_people p USING(person_id)';

const run = (query: string, ...args: SQLInputValue[]) => workDb().prepare(query).run(...args);
const linkRow = (linkId: string) => workDb().prepare('SELECT * FROM session_links WHERE link_id = ?').get(linkId) as unknown as LinkRow | undefined;
const personRow = (linkId: string, guestKey: string) => workDb().prepare('SELECT * FROM session_link_people WHERE link_id = ? AND guest_key = ?').get(linkId, guestKey) as unknown as PersonRow | undefined;
const cancelQueued = (column: 'link_id' | 'person_id', id: string) => run(`UPDATE session_link_messages SET state = 'cancelled' WHERE ${column} = ? AND state = 'queued'`, id);
const turnOff = (linkId: string) => {
  run("UPDATE session_links SET state = 'off' WHERE link_id = ? AND state = 'on'", linkId);
  cancelQueued('link_id', linkId);
};

/** A closed session or an archived workspace admits nobody, whatever its link says; an earlier guest session has its own way out. */
const readSessionOpen = (target: LinkTarget): boolean => viewMap(target.projectPath, target.workId, map => map.work.status !== 'archived'
  && map.sessions.some(session => session.id === target.sessionId && session.lifecycle !== 'closed' && !isGuestSession(session)));
function sessionOpen(target: LinkTarget): boolean {
  try { return readSessionOpen(target); } catch { return false; }
}
/** An unreadable workspace refuses people for now, but does not end its links: a deleted one takes them along. */
function sessionEnded(target: LinkTarget): boolean {
  try { return !readSessionOpen(target); } catch { return false; }
}

/** One write transaction; the workspace version a trigger raised is announced after the commit. */
function atomic<T>(target: Pick<LinkTarget, 'projectPath' | 'workId'>, body: () => T): T {
  const db = workDb();
  db.exec('BEGIN IMMEDIATE');
  let value: T, before: ReturnType<typeof workStamp>, after: ReturnType<typeof workStamp>;
  try {
    before = workStamp(target.projectPath, target.workId);
    value = body();
    after = workStamp(target.projectPath, target.workId);
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
  announceWork(target.projectPath, target.workId, before, after);
  return value;
}

function live(linkId: string, now: number): ShareLink {
  const row = linkRow(linkId);
  if (!row || row.state !== 'on' || row.expires_at <= now || !sessionOpen(toLink(row))) fail('closed');
  return toLink(row);
}
/** The person behind an authenticated key, checked against the link as it is now. */
function present(linkId: string, guestKey: string, now: number): { link: ShareLink; person: LinkPerson } {
  const link = live(linkId, now);
  const row = personRow(linkId, guestKey);
  if (!row) fail('unknown-person');
  if (row.state === 'removed') fail('removed');
  return { link, person: toPerson(row) };
}

const validRights = (value: unknown): value is LinkRights => value === 'write' || value === 'view';
const validPeople = (value: number) => Number.isInteger(value) && value >= 1 && value <= LINK_MAX_PEOPLE;
const validExpiry = (value: number, now: number) => Number.isSafeInteger(value) && value > now;
function validOrigin(value: string): boolean {
  try { const url = new URL(value); return value.length <= 2048 && url.protocol === 'https:' && !url.hostname.includes('*') && url.origin === value; }
  catch { return false; }
}

/** The only link of a session: a new one ends the one before it, together with everyone who entered by it. */
export function createSessionLink(target: LinkTarget, input: Pick<ShareLink, 'rights' | 'maxPeople' | 'expiresAt' | 'browser' | 'webOrigin' | 'accessEpoch'> & { showHistory: boolean }, now = Date.now()): ShareLink {
  if (!validRights(input.rights) || !validPeople(input.maxPeople) || !validExpiry(input.expiresAt, now) || !validOrigin(input.webOrigin) || input.accessEpoch.length > 128) fail('invalid');
  return atomic(target, () => {
    if (!sessionOpen(target)) fail('session-unavailable');
    const previous = workDb().prepare("SELECT link_id FROM session_links WHERE project_path = ? AND work_id = ? AND session_id = ? AND state = 'on'").get(target.projectPath, target.workId, target.sessionId);
    if (previous) turnOff(String(previous['link_id']));
    const linkId = randomUUID();
    run(`INSERT INTO session_links(link_id, route_id, project_path, work_id, session_id, rights, max_people, expires_at, visible_from, browser, web_origin, access_epoch, state)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'on')`, linkId, randomBytes(16).toString('base64url'), target.projectPath, target.workId, target.sessionId,
      input.rights, input.maxPeople, input.expiresAt, input.showHistory ? null : new Date(now).toISOString(), input.browser, input.webOrigin, input.accessEpoch);
    return toLink(linkRow(linkId)!);
  });
}

export function findSessionLink(target: LinkTarget, now = Date.now()): ShareLink | null {
  const row = workDb().prepare("SELECT * FROM session_links WHERE project_path = ? AND work_id = ? AND session_id = ? AND state = 'on' AND expires_at > ?")
    .get(target.projectPath, target.workId, target.sessionId, now) as unknown as LinkRow | undefined;
  return row && sessionOpen(target) ? toLink(row) : null;
}
export function liveSessionLink(linkId: string, now = Date.now()): ShareLink | null {
  try { return live(linkId, now); } catch { return null; }
}
export function listSessionLinks(now = Date.now()): ShareLink[] {
  return (workDb().prepare("SELECT * FROM session_links WHERE state = 'on' AND expires_at > ? ORDER BY link_id").all(now) as unknown as LinkRow[]).map(toLink).filter(sessionOpen);
}
/** Lowering the limit below those already inside keeps them and lets nobody new in. */
export function updateSessionLink(linkId: string, change: { [K in 'rights' | 'maxPeople' | 'expiresAt' | 'browser']?: ShareLink[K] | undefined }, now = Date.now()): ShareLink {
  if (change.rights !== undefined && !validRights(change.rights) || change.maxPeople !== undefined && !validPeople(change.maxPeople)
    || change.expiresAt !== undefined && !validExpiry(change.expiresAt, now)) fail('invalid');
  return atomic(linkRow(linkId) ? toLink(linkRow(linkId)!) : fail('closed'), () => {
    const before = live(linkId, now);
    const link = { ...before, rights: change.rights ?? before.rights, maxPeople: change.maxPeople ?? before.maxPeople, expiresAt: change.expiresAt ?? before.expiresAt,
      // `null` switches the browser off, so only an absent value keeps it.
      browser: change.browser === undefined ? before.browser : change.browser };
    run('UPDATE session_links SET rights = ?, max_people = ?, expires_at = ?, browser = ? WHERE link_id = ?', link.rights, link.maxPeople, link.expiresAt, link.browser, linkId);
    return link;
  });
}
/** The first address of a link is its only one, kept as a hash. `false` — this one is another: people hold a dead address. */
export function keepLinkAddress(linkId: string, url: string): boolean {
  const hash = createHash('sha256').update(url).digest('base64url');
  run('UPDATE session_links SET address_hash = ? WHERE link_id = ? AND address_hash IS NULL', hash, linkId);
  return linkRow(linkId)?.address_hash === hash;
}
export function closeSessionLink(linkId: string): void {
  const row = linkRow(linkId);
  if (row) atomic(toLink(row), () => turnOff(linkId));
}
/**
 * Ends the links whose term, session or workspace is over, and those issued before remote access was last turned off:
 * `null` — it is off now, `undefined` — not known at the moment; asked only when there is a link. Every check above refuses a dead link without waiting for this.
 */
export function endStaleSessionLinks(readEpoch: () => string | null | undefined, now = Date.now()): ShareLink[] {
  const links = (workDb().prepare("SELECT * FROM session_links WHERE state = 'on'").all() as unknown as LinkRow[]).map(toLink);
  if (links.length === 0) return links;
  const accessEpoch = readEpoch();
  const stale = links.filter(link => link.expiresAt <= now || accessEpoch !== undefined && accessEpoch !== link.accessEpoch || sessionEnded(link));
  for (const link of stale) closeSessionLink(link.linkId);
  return stale;
}

/** First entry takes a place for good: a removed person's place stays taken, or a new key would bring them back. */
export function enterSessionLink(linkId: string, guestKey: string, rawName: string, now = Date.now()): { link: ShareLink; person: LinkPerson; first: boolean } {
  if (!/^[A-Za-z0-9_-]{43}$/.test(guestKey) || Buffer.from(guestKey, 'base64url').toString('base64url') !== guestKey) fail('invalid');
  const wanted = rawName.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '').replace(/\s+/gu, ' ').trim();
  if (wanted.length === 0 || wanted.length > LINK_NAME_MAX) fail('invalid');
  const row = linkRow(linkId);
  if (!row) fail('closed');
  return atomic(toLink(row), () => {
    const link = live(linkId, now);
    const known = personRow(linkId, guestKey);
    if (known?.state === 'removed') fail('removed');
    if (known) return { link, person: toPerson(known), first: false };
    const names = new Set(workDb().prepare('SELECT name FROM session_link_people WHERE link_id = ?').all(linkId).map(item => String(item['name']).toLowerCase()));
    if (names.size >= link.maxPeople) fail('full');
    // Two people of one name must differ for the agent and in the chat. The names of a link are unique, so their count is its people.
    let name = wanted;
    for (let copy = 2; names.has(name.toLowerCase()); copy += 1) name = `${wanted.slice(0, LINK_NAME_MAX - 3)} ${copy}`;
    run("INSERT INTO session_link_people(person_id, link_id, guest_key, name, rights, state, joined_at) VALUES (?, ?, ?, ?, ?, 'in', ?)", randomUUID(), linkId, guestKey, name, link.rights, now);
    return { link, person: toPerson(personRow(linkId, guestKey)!), first: true };
  });
}
/** Asked for every request and before every delivery to the person. */
export function linkPerson(linkId: string, guestKey: string, now = Date.now()): { link: ShareLink; person: LinkPerson } {
  return readTransaction(workDb(), () => present(linkId, guestKey, now));
}
export function linkPeople(linkId: string): LinkPerson[] {
  return (workDb().prepare('SELECT * FROM session_link_people WHERE link_id = ? ORDER BY joined_at, person_id').all(linkId) as unknown as PersonRow[]).map(toPerson);
}
/** Both take effect at once for the messages still waiting; a turn already running is the owner's to stop. */
export function setLinkPersonRights(linkId: string, personId: string, rights: LinkRights): void {
  if (!validRights(rights)) fail('invalid');
  changePerson(linkId, personId, () => {
    run('UPDATE session_link_people SET rights = ? WHERE person_id = ?', rights, personId);
    if (rights === 'view') cancelQueued('person_id', personId);
  });
}
/** The removed person still has the address: the free places go with them, or a new key would let them in again. */
export function removeLinkPerson(linkId: string, personId: string): void {
  changePerson(linkId, personId, () => {
    run("UPDATE session_link_people SET state = 'removed' WHERE person_id = ?", personId);
    run('UPDATE session_links SET max_people = MIN(max_people, (SELECT count(*) FROM session_link_people p WHERE p.link_id = session_links.link_id)) WHERE link_id = ?', linkId);
    cancelQueued('person_id', personId);
  });
}
function changePerson(linkId: string, personId: string, change: () => void): void {
  const row = linkRow(linkId);
  if (!row) fail('closed');
  atomic(toLink(row), () => {
    if (!workDb().prepare('SELECT 1 FROM session_link_people WHERE link_id = ? AND person_id = ?').get(linkId, personId)) fail('unknown-person');
    change();
  });
}

/** Accepts a message once: the same `clientMsgId` returns the first one, with other content it is refused. */
export function addLinkMessage(linkId: string, guestKey: string, input: { clientMsgId: string; text: string; attachmentIds: string[] }, now = Date.now()): LinkMessage {
  const id = /^[A-Za-z0-9_-]{1,128}$/;
  if (!id.test(input.clientMsgId) || Buffer.byteLength(input.text) > TEXT_MAX_BYTES || Buffer.from(input.text).toString('utf8') !== input.text || input.text.includes('\0')
    || input.attachmentIds.length > 16 || !input.attachmentIds.every(item => id.test(item)) || input.text.trim().length === 0 && input.attachmentIds.length === 0) fail('invalid');
  const row = linkRow(linkId);
  if (!row) fail('closed');
  return atomic(toLink(row), () => {
    const { person } = present(linkId, guestKey, now);
    if (person.rights !== 'write') fail('view-only');
    const attachments = JSON.stringify(input.attachmentIds);
    const prior = workDb().prepare(`${MESSAGE} WHERE m.person_id = ? AND m.client_msg_id = ?`).get(person.personId, input.clientMsgId) as unknown as MessageRow | undefined;
    if (prior) return prior.text === input.text && prior.attachment_ids === attachments ? toMessage(prior) : fail('message-conflict');
    if (Number(workDb().prepare("SELECT count(*) AS n FROM session_link_messages WHERE link_id = ? AND state = 'queued'").get(linkId)!['n']) >= LINK_MAX_QUEUED) fail('queue-full');
    const messageId = randomUUID();
    run("INSERT INTO session_link_messages(id, link_id, person_id, client_msg_id, text, attachment_ids, state, at) VALUES (?, ?, ?, ?, ?, ?, 'queued', ?)",
      messageId, linkId, person.personId, input.clientMsgId, input.text, attachments, now);
    return linkMessage(messageId)!;
  });
}
export function linkMessage(id: string): LinkMessage | null {
  const row = workDb().prepare(`${MESSAGE} WHERE m.id = ?`).get(id) as unknown as MessageRow | undefined;
  return row ? toMessage(row) : null;
}
/** In the order they were accepted. */
export function linkMessages(linkId: string, state?: LinkMessageState): LinkMessage[] {
  return (workDb().prepare(`${MESSAGE} WHERE m.link_id = ? AND (? IS NULL OR m.state = ?) ORDER BY m.rowid`).all(linkId, state ?? null, state ?? null) as unknown as MessageRow[]).map(toMessage);
}
const allowed = (id: string, state: LinkMessageState, now: number): boolean => {
  const row = workDb().prepare(`SELECT m.link_id, m.state, p.guest_key FROM session_link_messages m JOIN session_link_people p USING(person_id) WHERE m.id = ?`).get(id);
  if (!row || row['state'] !== state) return false;
  try { return present(String(row['link_id']), String(row['guest_key']), now).person.rights === 'write'; } catch { return false; }
};
/** Takes a waiting message for typing; `null` — its author may no longer write, and it is cancelled. */
export function claimLinkMessage(id: string, now = Date.now()): LinkMessage | null {
  const message = linkMessage(id);
  const row = message && linkRow(message.linkId);
  if (!row) return null;
  return atomic(toLink(row), () => {
    const next = allowed(id, 'queued', now) ? 'sending' : 'cancelled';
    return run('UPDATE session_link_messages SET state = ? WHERE id = ? AND state = ?', next, id, 'queued').changes === 1 && next === 'sending' ? linkMessage(id) : null;
  });
}
/** The last look before Enter: the text is typed, the turn has not started. */
export function linkMessageAllowed(id: string, now = Date.now()): boolean {
  return readTransaction(workDb(), () => allowed(id, 'sending', now));
}
/** `queued` puts back a message of which nothing was typed. */
export function settleLinkMessage(id: string, state: Exclude<LinkMessageState, 'sending'>): void {
  run("UPDATE session_link_messages SET state = ? WHERE id = ? AND state = 'sending'", state, id);
}
/** A new Host cannot know whether a message it finds half-way reached the agent. */
export function recoverLinkMessages(): void {
  run("UPDATE session_link_messages SET state = 'unknown' WHERE state = 'sending'");
}
