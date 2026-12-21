/** Host-only guest persistence. Transport secrets and browser data never enter this store. */
import { randomBytes, randomUUID } from 'node:crypto';
import type { SQLInputValue } from 'node:sqlite';
import { workDb } from './db.js';
import { emitMapWritten, readTransaction } from './store.js';
import type { WorkSession } from './types.js';

export interface GuestSessionTarget { projectPath: string; workId: string; sessionId: string }
export interface GuestSessionRef extends GuestSessionTarget { instanceId: string }
export interface GuestAdmission {
  admissionId: string; generation: number; routeId: string; guestName: string;
  expiresAt: number; webOrigin: string; guestKey: string | null;
  state: 'issued' | 'replaced' | 'bound' | 'revoked'; accessEpoch: string;
}
export type GuestAdmissionProof = Pick<GuestAdmission, 'admissionId' | 'generation' | 'routeId' | 'expiresAt' | 'webOrigin'>;
export type GuestAuthor = { kind: 'owner' | 'guest' | 'agent' | 'system'; name: string };
export type GuestQueueState = 'none' | 'queued' | 'running' | 'done' | 'cancelled' | 'interrupted';
export interface GuestMessageInput { author: GuestAuthor; clientMsgId: string; text: string; attachmentIds: string[]; replyTo?: string; queued?: boolean; private?: boolean }
/** `own`: set only by guestHistory for the asking guest's own messages. */
export interface GuestMessage extends Omit<GuestMessageInput, 'queued' | 'clientMsgId' | 'private'> { seq: number; id: string; queueState: GuestQueueState; delivery?: 'queued' | 'cancelled' | TurnOutcome; own?: true }
type TurnOutcome = 'sending' | 'submitted' | 'refused' | 'unknown' | 'done' | 'interrupted';
interface TurnRow { id: string; message_seq: number; prompt_id: string | null; outcome: TurnOutcome }
export interface GuestAttachment { id: string; mime: string; size: number; storageKey: string }
/** `in-place`: a here session has no copy to capture; its edits are already in the project folder. */
export type GuestResult = {
  state: 'none' | 'capturing' | 'recoverable' | 'published' | 'empty' | 'in-place'; copyPath?: string; branch?: string; error?: string;
  captureAt?: string; commit?: string | null; cleanup?: 'pending' | 'done';
  preparedRecovery?: true;
};
interface SessionRow { state: 'prepared' | 'issued' | 'pending' | 'shared' | 'revoked' | 'closed'; next_seq: number; shared_seq: number | null; closed_seq: number | null; round_seq: number | null; previous_results_json: string; result_json: string; operation_json: string | null }
interface AdmissionRow { admission_id: string; generation: number; route_id: string; guest_name: string; expires_at: number; web_origin: string; access_epoch: string; guest_key: string | null; state: GuestAdmission['state'] }
interface MessageRow { seq: number; id: string; sender: string; author_json: string; text: string | Uint8Array; attachment_ids: string; reply_to: string | null; queue_state: GuestQueueState; is_public: number; turn_outcome?: TurnOutcome | null }
function fail(code: string): never { throw new Error(`guest-${code}`); }
const opaqueId = (value: string): boolean => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const nonempty = (value: string): boolean => typeof value === 'string' && value.length > 0;
/** Saved round results: the result is preserved and only its cleanup may remain. */
const preserved = (state: GuestResult['state']): boolean => state === 'published' || state === 'empty' || state === 'in-place';
/** Live links per session stay below the Relay and Bridge limits of 16 routes. */
const GUEST_LIVE_ADMISSIONS_MAX = 8;
const admission = (row: AdmissionRow): GuestAdmission => ({ admissionId: row.admission_id, generation: row.generation, routeId: row.route_id,
  guestName: row.guest_name, expiresAt: row.expires_at, webOrigin: row.web_origin, guestKey: row.guest_key, state: row.state, accessEpoch: row.access_epoch });
const delivery = (row: MessageRow): NonNullable<GuestMessage['delivery']> => {
  if (row.queue_state === 'queued') return 'queued';
  if (row.queue_state === 'done') return 'done';
  if (row.queue_state === 'cancelled') return row.turn_outcome === 'refused' ? 'refused' : 'cancelled';
  if (row.queue_state === 'interrupted' && row.turn_outcome !== 'unknown') return 'interrupted';
  return row.turn_outcome ?? 'sending';
};
const message = (row: MessageRow): GuestMessage => ({ seq: row.seq, id: row.id, author: JSON.parse(row.author_json) as GuestAuthor,
  text: typeof row.text === 'string' ? row.text : Buffer.from(row.text).toString('utf8'), attachmentIds: JSON.parse(row.attachment_ids) as string[], queueState: row.queue_state,
  ...(row.queue_state === 'none' ? {} : { delivery: delivery(row) }), ...(row.reply_to === null ? {} : { replyTo: row.reply_to }) });
const messageSelect = `SELECT m.*, CAST(m.text AS BLOB) AS text, t.outcome AS turn_outcome FROM guest_messages m
  LEFT JOIN guest_turns t ON t.instance_id = m.instance_id AND t.message_seq = m.seq`;

/** The pre-resume row segment; `restoreRound` puts it back after a failed resume attempt. */
export interface GuestRoundSnapshot {
  state: SessionRow['state'];
  sharedSeq: number | null;
  closedSeq: number | null;
  roundSeq: number | null;
  result: GuestResult;
  previousResults: GuestResult[];
}
interface GuestOperation {
  token: string; pid: number; kind: 'resume' | 'finish' | 'close';
  resume?: { copyId: string; session: Pick<WorkSession, 'guestLaunch' | 'workspace' | 'lifecycle'>; snapshot: GuestRoundSnapshot };
}

const workVersion = (projectPath: string, workId: string) => workDb()
  .prepare('SELECT version, incarnation FROM works WHERE project_path = ? AND id = ?').get(projectPath, workId) as { version: number; incarnation: number } | undefined;

/** Триггер гостевого состояния поднял версию работы внутри транзакции — после коммита о ней узнают подписчики. */
function announce(projectPath: string, workId: string, before: ReturnType<typeof workVersion>, after: ReturnType<typeof workVersion>): void {
  if (!before || !after || after.version === before.version) return;
  emitMapWritten({ projectPath, workId, version: after.version, incarnation: after.incarnation, prevVersion: before.version });
}

/** G08 calls this only after preparing its isolated session. A map flag alone never grants admission. */
export function registerPreparedGuestSession(target: GuestSessionTarget, recovery?: { instanceId: string; session: WorkSession }): GuestSessionRef {
  const db = workDb();
  db.exec('BEGIN IMMEDIATE');
  let before: ReturnType<typeof workVersion>, after: ReturnType<typeof workVersion>;
  let instanceId: string;
  try {
    before = workVersion(target.projectPath, target.workId);
    const exists = db.prepare("SELECT json FROM entries WHERE project_path = ? AND work_id = ? AND kind = 'session' AND key = ?")
      .get(target.projectPath, target.workId, target.sessionId);
    if (!exists) fail('session-missing');
    if (recovery) {
      const current = JSON.parse(String(exists['json'])) as WorkSession;
      if (!current.guest || !current.guestLaunch || ['provider', 'role', 'agent', 'model', 'effort', 'task', 'guestLaunch', 'workspace', 'worktree', 'guest', 'lifecycle'].some(
        key => JSON.stringify(current[key as keyof WorkSession]) !== JSON.stringify(recovery.session[key as keyof WorkSession]),
      )) fail('preparation-changed');
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(recovery.instanceId)) fail('invalid-instance');
      const duplicate = db.prepare(`SELECT 1 FROM entries WHERE kind = 'session' AND json_extract(json, '$.guestLaunch.copyId') = ?
        AND NOT (project_path = ? AND work_id = ? AND key = ?) LIMIT 1`)
        .get(current.guestLaunch.copyId, target.projectPath, target.workId, target.sessionId);
      if (duplicate) fail('copy-conflict');
    }
    instanceId = recovery?.instanceId ?? randomUUID();
    const result: GuestResult = recovery ? { state: 'none', preparedRecovery: true } : { state: 'none' };
    db.prepare('INSERT INTO guest_sessions(instance_id, project_path, work_id, session_id, state, result_json) VALUES (?, ?, ?, ?, ?, ?)')
      .run(instanceId, target.projectPath, target.workId, target.sessionId, recovery ? 'closed' : 'prepared', JSON.stringify(result));
    after = workVersion(target.projectPath, target.workId);
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
  announce(target.projectPath, target.workId, before, after);
  return { ...target, instanceId };
}

/** Full owner ref resolves only an explicitly prepared current instance. */
export function findGuestSession(target: GuestSessionTarget): GuestSessionRef | null {
  const row = workDb().prepare('SELECT instance_id FROM guest_sessions WHERE project_path = ? AND work_id = ? AND session_id = ?')
    .get(target.projectPath, target.workId, target.sessionId);
  return row ? { ...target, instanceId: String(row['instance_id']) } : null;
}

export function findGuestAdmission(admissionId: string, generation: number): { ref: GuestSessionRef; admission: GuestAdmission } | null {
  const row = workDb().prepare(`SELECT a.*, s.project_path, s.work_id, s.session_id FROM guest_admissions a
    JOIN guest_sessions s USING(instance_id) WHERE a.admission_id = ? AND a.generation = ?`).get(admissionId, generation);
  if (!row) return null;
  return { ref: { projectPath: String(row['project_path']), workId: String(row['work_id']), sessionId: String(row['session_id']), instanceId: String(row['instance_id']) },
    admission: admission(row as unknown as AdmissionRow) };
}

/** Candidates only: Bridge must revalidate each admission and authenticated key before restoring its route. */
export function listBoundGuestRoutes(now = Date.now()): Array<{ ref: GuestSessionRef; admission: GuestAdmission }> {
  const db = workDb();
  return readTransaction(db, () => db.prepare(`SELECT a.admission_id, a.generation FROM guest_admissions a JOIN guest_sessions s USING(instance_id)
    WHERE a.state = 'bound' AND a.expires_at > ? AND s.state IN ('pending','shared') ORDER BY a.admission_id`).all(now)
    .map(row => findGuestAdmission(String(row['admission_id']), Number(row['generation']))!));
}

export function createGuestStore(ref: GuestSessionRef, options: { now?: () => number; maxQueued?: number } = {}) {
  const db = workDb();
  const now = options.now ?? Date.now;
  const maxQueued = options.maxQueued ?? 100;
  if (!Number.isInteger(maxQueued) || maxQueued < 1) fail('invalid-queue-limit');
  const run = (query: string, ...args: SQLInputValue[]) => db.prepare(query).run(...args);
  const session = (): SessionRow => {
    const row = db.prepare('SELECT * FROM guest_sessions WHERE instance_id = ? AND project_path = ? AND work_id = ? AND session_id = ?')
      .get(ref.instanceId, ref.projectPath, ref.workId, ref.sessionId) as unknown as SessionRow | undefined;
    return row ?? fail('session-missing');
  };
  const atomic = <T>(body: () => T, beforeCommit?: () => void): T => {
    // Refuse nesting: success must mean that the admission passed at the actual commit boundary.
    db.exec('BEGIN IMMEDIATE');
    let value: T, before: ReturnType<typeof workVersion>, after: ReturnType<typeof workVersion>;
    try {
      session(); before = workVersion(ref.projectPath, ref.workId); value = body(); beforeCommit?.();
      after = workVersion(ref.projectPath, ref.workId); db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    announce(ref.projectPath, ref.workId, before, after);
    return value;
  };
  const currentAdmission = (): GuestAdmission | null => {
    session();
    const row = db.prepare('SELECT * FROM guest_admissions WHERE instance_id = ? ORDER BY generation DESC LIMIT 1').get(ref.instanceId) as unknown as AdmissionRow | undefined;
    return row ? admission(row) : null;
  };
  const admissionById = (admissionId: string): GuestAdmission | null => {
    const row = db.prepare('SELECT * FROM guest_admissions WHERE instance_id = ? AND admission_id = ?').get(ref.instanceId, admissionId) as unknown as AdmissionRow | undefined;
    return row ? admission(row) : null;
  };
  /** The newest bound link of a guest key in this session, live or not; `access` decides whether it still admits. */
  const senderAdmission = (guestKey: string): GuestAdmission | null => {
    const row = db.prepare("SELECT * FROM guest_admissions WHERE instance_id = ? AND guest_key = ? ORDER BY (state = 'bound') DESC, generation DESC LIMIT 1")
      .get(ref.instanceId, guestKey) as unknown as AdmissionRow | undefined;
    return row ? admission(row) : null;
  };
  const access = (proof: GuestAdmissionProof, guestKey: string, allowUnbound = false): GuestAdmission => {
    const s = session();
    if (s.state === 'revoked' || s.state === 'closed') fail('revoked');
    if (!/^[A-Za-z0-9_-]{43}$/.test(guestKey) || Buffer.from(guestKey, 'base64url').toString('base64url') !== guestKey) fail('invalid-key');
    const row = db.prepare('SELECT * FROM guest_admissions WHERE instance_id = ? AND admission_id = ? AND generation = ?')
      .get(ref.instanceId, proof.admissionId, proof.generation) as unknown as AdmissionRow | undefined;
    const a = row ? admission(row) : null;
    if (!a || a.admissionId !== proof.admissionId || a.generation !== proof.generation || a.routeId !== proof.routeId ||
        a.expiresAt !== proof.expiresAt || a.webOrigin !== proof.webOrigin || a.expiresAt <= now() ||
        (a.state !== 'issued' && a.state !== 'bound')) fail('admission-denied');
    if (a.guestKey !== guestKey && !(allowUnbound && a.state === 'issued' && a.guestKey === null)) fail('key-denied');
    return a;
  };
  const setState = (state: SessionRow['state']) => run('UPDATE guest_sessions SET state = ? WHERE instance_id = ?', state, ref.instanceId);
  const cancelQueue = (all: boolean) => run("UPDATE guest_messages SET queue_state = CASE WHEN queue_state = 'running' THEN 'interrupted' ELSE 'cancelled' END WHERE instance_id = ? AND queue_state IN ('queued','running') AND (? = 1 OR json_extract(author_json, '$.kind') = 'guest')", ref.instanceId, all ? 1 : 0);
  const liveAdmissions = (): GuestAdmission[] => (db.prepare("SELECT * FROM guest_admissions WHERE instance_id = ? AND state IN ('issued','bound') AND expires_at > ? ORDER BY generation")
    .all(ref.instanceId, now()) as unknown as AdmissionRow[]).map(admission);
  const insertMessage = (input: GuestMessageInput, sender: string, author = input.author): GuestMessage => {
    const seq = session().next_seq;
    if (!Number.isSafeInteger(seq) || seq >= Number.MAX_SAFE_INTEGER) fail('sequence-exhausted');
    const id = randomUUID();
    const queueState = input.queued ? 'queued' : 'none';
    run('INSERT INTO guest_messages(instance_id, seq, id, sender, client_msg_id, author_json, text, attachment_ids, reply_to, queue_state, is_public) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ref.instanceId, seq, id, sender, input.clientMsgId, JSON.stringify(author), input.text, JSON.stringify(input.attachmentIds), input.replyTo ?? null, queueState, !input.private && session().state === 'shared' ? 1 : 0);
    run('UPDATE guest_sessions SET next_seq = next_seq + 1 WHERE instance_id = ?', ref.instanceId);
    return { seq, id, author, text: input.text, attachmentIds: [...input.attachmentIds], queueState, ...(input.queued ? { delivery: 'queued' as const } : {}), ...(input.replyTo === undefined ? {} : { replyTo: input.replyTo }) };
  };
  const systemMessage = (clientMsgId: string, text: string) => {
    if (db.prepare("SELECT 1 FROM guest_messages WHERE instance_id = ? AND sender = 'boundary' AND client_msg_id = ?").get(ref.instanceId, clientMsgId)) return;
    insertMessage({ author: { kind: 'system', name: 'Parley' }, clientMsgId, text, attachmentIds: [] }, 'boundary');
  };
  /** Ends one link only; the round stays open. A bound guest of a shared round leaves a public note. */
  /** Whether this call ended a live link: an ended one is left as it was. */
  const endAdmission = (row: GuestAdmission): boolean => {
    if (run("UPDATE guest_admissions SET state = 'revoked' WHERE admission_id = ? AND state IN ('issued','bound')", row.admissionId).changes !== 1) return false;
    if (row.state === 'bound' && session().state === 'shared') systemMessage(`guest-left-${row.admissionId}`, `${row.guestName} disconnected`);
    return true;
  };
  const close = (state: 'closed' | 'revoked') => {
    run("UPDATE guest_admissions SET state = 'revoked' WHERE instance_id = ? AND state IN ('issued','bound')", ref.instanceId);
    let s = session();
    if (s.closed_seq === null && s.shared_seq !== null) {
      insertMessage({ author: { kind: 'system', name: 'Parley' }, clientMsgId: `guest-close-${s.next_seq}`, text: 'Guest access ended', attachmentIds: [] }, 'boundary');
      s = session();
    }
    run('UPDATE guest_sessions SET closed_seq = COALESCE(closed_seq, ?), state = ? WHERE instance_id = ?', s.next_seq, state, ref.instanceId);
    cancelQueue(true);
  };
  const operation = (): GuestOperation | null => JSON.parse(session().operation_json ?? 'null') as GuestOperation | null;
  const ownedOperation = (token: string): GuestOperation => {
    const current = operation();
    if (!current || current.token !== token) fail('operation-conflict');
    return current;
  };
  const snapshot = (): GuestRoundSnapshot => {
    const s = session();
    return { state: s.state, sharedSeq: s.shared_seq, closedSeq: s.closed_seq, roundSeq: s.round_seq,
      result: JSON.parse(s.result_json) as GuestResult, previousResults: JSON.parse(s.previous_results_json) as GuestResult[] };
  };
  const expiredRows = () => (db.prepare("SELECT * FROM guest_admissions WHERE instance_id = ? AND state IN ('issued','bound') AND expires_at <= ? ORDER BY generation")
    .all(ref.instanceId, now()) as unknown as AdmissionRow[]).map(admission);
  /** An expired link ends alone; the round, its agent and the owner's input stay. */
  const expire = () => {
    session();
    if (expiredRows().length > 0) atomic(() => { for (const row of expiredRows()) endAdmission(row); });
  };
  const assertInput = () => {
    const s = session();
    if (s.state === 'closed' || s.state === 'revoked') fail(s.state);
    if (operation()) fail('operation-conflict');
  };
  const mapSession = (): WorkSession => {
    const row = db.prepare("SELECT json FROM entries WHERE project_path = ? AND work_id = ? AND kind = 'session' AND key = ?")
      .get(ref.projectPath, ref.workId, ref.sessionId);
    if (!row) fail('session-missing');
    return JSON.parse(String(row['json'])) as WorkSession;
  };
  const setCopy = (value: Pick<WorkSession, 'guestLaunch' | 'workspace'>) => {
    run("UPDATE entries SET json = json_set(json, '$.guestLaunch', json(?), '$.workspace', json(?)) WHERE project_path = ? AND work_id = ? AND kind = 'session' AND key = ?",
      JSON.stringify(value.guestLaunch), JSON.stringify(value.workspace ?? null), ref.projectPath, ref.workId, ref.sessionId);
  };
  const restoreRound = (saved: GuestRoundSnapshot) => {
    if (saved.state !== 'closed' && saved.state !== 'revoked') fail('invalid-round');
    close('closed');
    run('UPDATE guest_sessions SET state = ?, shared_seq = ?, closed_seq = ?, round_seq = ?, result_json = ?, previous_results_json = ? WHERE instance_id = ?',
      saved.state, saved.sharedSeq, saved.closedSeq, saved.roundSeq, JSON.stringify(saved.result), JSON.stringify(saved.previousResults), ref.instanceId);
  };
  const append = (input: GuestMessageInput, proof?: GuestAdmissionProof, guestKey?: string): GuestMessage => {
    expire();
    return atomic(() => {
      const s = session();
      if (s.state === 'closed') fail('closed');
      if (input.author.kind === 'owner' || input.author.kind === 'guest') assertInput();
      if ((proof !== undefined || guestKey !== undefined) && input.author.kind !== 'guest') fail('author-denied');
      if (!['owner', 'guest', 'agent', 'system'].includes(input.author.kind) || !nonempty(input.author.name) || input.author.name.length > 128 || !opaqueId(input.clientMsgId) ||
          typeof input.text !== 'string' || Buffer.byteLength(input.text, 'utf8') > 16 * 1024 || Buffer.from(input.text).toString('utf8') !== input.text ||
          !Array.isArray(input.attachmentIds) || input.attachmentIds.length > 16 || new Set(input.attachmentIds).size !== input.attachmentIds.length ||
          !input.attachmentIds.every(opaqueId) || (input.text.length === 0 && input.attachmentIds.length === 0)) fail('invalid-message');
      let author: GuestAuthor = { kind: input.author.kind, name: input.author.name };
      let sender: string = author.kind;
      if (author.kind === 'guest') {
        if (!proof || !guestKey) fail('admission-required');
        const a = access(proof!, guestKey!);
        if (s.state !== 'shared') fail('not-shared');
        author = { kind: 'guest', name: a.guestName }; sender = guestKey!;
      }
      const prior = db.prepare(`${messageSelect} WHERE m.instance_id = ? AND m.sender = ? AND m.client_msg_id = ?`)
        .get(ref.instanceId, sender, input.clientMsgId) as unknown as MessageRow | undefined;
      if (prior) {
        if (message(prior).text !== input.text || prior.attachment_ids !== JSON.stringify(input.attachmentIds) || prior.author_json !== JSON.stringify(author) || prior.reply_to !== (input.replyTo ?? null)) fail('idempotency-conflict');
        return message(prior);
      }
      if (input.replyTo !== undefined) {
        const reply = db.prepare('SELECT seq, is_public FROM guest_messages WHERE instance_id = ? AND id = ?').get(ref.instanceId, input.replyTo);
        if (!reply || (s.state === 'shared' && (Number(reply['seq']) < s.shared_seq! || reply['is_public'] !== 1))) fail('reply-missing');
      }
      for (const id of input.attachmentIds) {
        if (!db.prepare('SELECT 1 FROM guest_attachments WHERE instance_id = ? AND id = ? AND sender = ?').get(ref.instanceId, id, sender)) fail('attachment-missing');
      }
      if (input.queued) {
        const row = db.prepare("SELECT count(*) AS n FROM guest_messages WHERE instance_id = ? AND queue_state IN ('queued','running')").get(ref.instanceId)!;
        if (Number(row['n']) >= maxQueued) fail('queue-full');
      }
      return insertMessage(input, sender, author);
    }, proof && guestKey ? () => { access(proof, guestKey); } : undefined);
  };

  // Local owner read/preview only. Guest delivery must use guestHistory with admission proof.
  const history = (afterSeq = 0, limit = 100, audience: 'owner' | 'guest' = 'owner', self?: string): GuestMessage[] => readTransaction(db, () => {
    const s = session();
    if (!Number.isSafeInteger(afterSeq) || afterSeq < 0 || !Number.isInteger(limit) || limit < 1 || limit > 100 || !['owner', 'guest'].includes(audience)) fail('invalid-page');
    if (audience === 'guest' && s.shared_seq === null) return [];
    // node:sqlite's TEXT reader truncates at NUL; reading the same UTF-8 bytes as BLOB preserves message data.
    return (db.prepare(`${messageSelect} WHERE m.instance_id = ? AND m.seq > ? AND m.seq >= ? AND m.seq < ? AND (? = 0 OR m.is_public = 1) ORDER BY m.seq LIMIT ?`)
      .all(ref.instanceId, afterSeq, audience === 'guest' ? s.shared_seq! : 0, audience === 'guest' ? s.closed_seq ?? Number.MAX_SAFE_INTEGER : Number.MAX_SAFE_INTEGER, audience === 'guest' ? 1 : 0, limit) as unknown as MessageRow[])
      .map(row => self !== undefined && row.sender === self ? { ...message(row), own: true as const } : message(row));
  });
  // Local owner read/preview only. Guest delivery must use guestAttachment with admission proof.
  const attachment = (id: string, audience: 'owner' | 'guest' = 'owner'): GuestAttachment | null => readTransaction(db, () => {
    const s = session();
    if (!['owner', 'guest'].includes(audience)) fail('invalid-audience');
    if (audience === 'guest' && (s.shared_seq === null || !db.prepare(`SELECT 1 FROM guest_messages m, json_each(m.attachment_ids) a WHERE m.instance_id = ? AND m.is_public = 1 AND m.seq >= ? AND m.seq < ? AND a.value = ? LIMIT 1`)
      .get(ref.instanceId, s.shared_seq!, s.closed_seq ?? Number.MAX_SAFE_INTEGER, id))) return null;
    const row = db.prepare('SELECT * FROM guest_attachments WHERE instance_id = ? AND id = ?').get(ref.instanceId, id);
    return row ? { id: String(row['id']), mime: String(row['mime']), size: Number(row['size']), storageKey: String(row['storage_key']) } : null;
  });

  const unboundPreparation = () => {
    session();
    // The round boundary keeps a stale preparation of a finished round from gating the new one.
    return db.prepare(`SELECT *, CAST(text AS BLOB) AS text FROM guest_messages m WHERE m.instance_id = ? AND m.seq >= COALESCE((SELECT round_seq FROM guest_sessions WHERE instance_id = ?), 0)
      AND m.sender = 'owner' AND m.client_msg_id = 'owner-preparation' AND NOT EXISTS (SELECT 1 FROM guest_turns t WHERE t.instance_id = m.instance_id AND t.message_seq = m.seq)`).get(ref.instanceId, ref.instanceId) as unknown as MessageRow | undefined;
  };
  return {
    currentAdmission,
    admission: admissionById,
    senderAdmission,
    preparationPending: () => unboundPreparation() !== undefined,
    operation,
    claimOperation(kind: GuestOperation['kind'], resume?: { session: WorkSession; copyId: string }): string {
      return atomic(() => {
        if (operation()) fail('operation-conflict');
        const saved = snapshot();
        const current = mapSession();
        if (kind !== 'finish' && (saved.state !== 'closed' || !preserved(saved.result.state) || saved.result.cleanup !== 'done')) fail('result-incomplete');
        if (kind === 'resume' && (!resume || current.lifecycle === 'closed'
          || ['guestLaunch', 'workspace', 'lifecycle'].some(key => JSON.stringify(current[key as keyof WorkSession]) !== JSON.stringify(resume.session[key as keyof WorkSession])))) fail('operation-conflict');
        const value: GuestOperation = { token: randomUUID(), pid: process.pid, kind,
          ...(resume ? { resume: { copyId: resume.copyId, session: { lifecycle: current.lifecycle,
            ...(current.guestLaunch === undefined ? {} : { guestLaunch: current.guestLaunch }),
            ...(current.workspace === undefined ? {} : { workspace: current.workspace }) }, snapshot: saved } } : {}) };
        run('UPDATE guest_sessions SET operation_json = ? WHERE instance_id = ?', JSON.stringify(value), ref.instanceId);
        return value.token;
      });
    },
    releaseOperation(token: string) {
      return atomic(() => { ownedOperation(token); run('UPDATE guest_sessions SET operation_json = NULL WHERE instance_id = ?', ref.instanceId); });
    },
    claimRecovery(token: string): string {
      return atomic(() => {
        const value = ownedOperation(token);
        if (value.pid > 0) {
          let alive = true;
          try { process.kill(value.pid, 0); }
          catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') alive = false; }
          if (alive) fail('operation-conflict');
        }
        value.token = randomUUID(); value.pid = process.pid;
        run('UPDATE guest_sessions SET operation_json = ? WHERE instance_id = ?', JSON.stringify(value), ref.instanceId);
        return value.token;
      });
    },
    abandonOperation(token: string) {
      return atomic(() => {
        const value = ownedOperation(token); value.pid = 0;
        run('UPDATE guest_sessions SET operation_json = ? WHERE instance_id = ?', JSON.stringify(value), ref.instanceId);
      });
    },
    ownsResume(token: string): boolean {
      const value = operation();
      return value?.token === token && value.kind === 'resume' && mapSession().guestLaunch?.copyId === value.resume?.copyId;
    },
    rollbackResume(token: string) {
      return atomic(() => {
        const value = ownedOperation(token);
        if (!value.resume) fail('operation-conflict');
        const copyId = mapSession().guestLaunch?.copyId;
        if (copyId !== value.resume.copyId && copyId !== value.resume.session.guestLaunch?.copyId) fail('operation-conflict');
        setCopy(value.resume.session);
        restoreRound(value.resume.snapshot);
      });
    },
    state: () => { expire(); return snapshot(); },
    issue(input: Pick<GuestAdmission, 'guestName' | 'expiresAt' | 'webOrigin'> & { accessEpoch?: string }, mode: 'create' | 'replace' = 'create', replace?: string): GuestAdmission {
      expire();
      return atomic(() => {
        assertInput();
        const s = session();
        if (!['prepared', 'issued', 'pending', 'shared'].includes(s.state) || (JSON.parse(s.result_json) as GuestResult).state !== 'none') fail('cannot-issue');
        if (!['create', 'replace'].includes(mode)) fail('invitation-conflict');
        // Replace swaps one unused link; without an id it names the newest link, as before several guests.
        // Without an id, replace takes the newest live link: the one guest.invite.status shows.
        const target = mode === 'replace' ? (replace === undefined ? liveAdmissions().at(-1) ?? null : admissionById(replace)) : null;
        if (mode === 'replace' && target === null) fail('invitation-conflict');
        if (target?.guestKey && target.state !== 'revoked') fail('already-bound');
        let origin: URL;
        try { origin = new URL(input.webOrigin); } catch { return fail('invalid-origin'); }
        if (input.webOrigin.length > 2048 || origin.protocol !== 'https:' || origin.hostname.includes('*') || origin.origin !== input.webOrigin) fail('invalid-origin');
        if (!nonempty(input.guestName) || input.guestName.length > 128 || !Number.isSafeInteger(input.expiresAt) || input.expiresAt <= now()) fail('invalid-invitation');
        if (typeof (input.accessEpoch ?? '') !== 'string' || (input.accessEpoch?.length ?? 0) > 128) fail('invalid-access-epoch');
        const others = liveAdmissions().filter(a => a.admissionId !== target?.admissionId);
        if (others.some(a => a.guestName.toLowerCase() === input.guestName.toLowerCase())) fail('name-taken');
        if (others.length >= GUEST_LIVE_ADMISSIONS_MAX) fail('admission-limit');
        if (target) run("UPDATE guest_admissions SET state = 'replaced' WHERE admission_id = ? AND state IN ('issued','revoked')", target.admissionId);
        const generation = Number(db.prepare('SELECT COALESCE(MAX(generation), 0) + 1 AS g FROM guest_admissions WHERE instance_id = ?').get(ref.instanceId)!['g']);
        if (!Number.isSafeInteger(generation)) fail('generation-exhausted');
        const a: GuestAdmission = { guestName: input.guestName, expiresAt: input.expiresAt, webOrigin: input.webOrigin, admissionId: randomUUID(), routeId: randomBytes(16).toString('base64url'), generation, guestKey: null, state: 'issued', accessEpoch: input.accessEpoch ?? '' };
        run("INSERT INTO guest_admissions(admission_id,instance_id,generation,route_id,guest_name,expires_at,web_origin,access_epoch,state) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'issued')",
          a.admissionId, ref.instanceId, a.generation, a.routeId, a.guestName, a.expiresAt, a.webOrigin, a.accessEpoch);
        // A link never moves an open round back: a shared round stays shared for the guests already in it.
        if (s.state === 'prepared') setState('issued');
        return a;
      }, () => { if (input.expiresAt <= now()) fail('admission-denied'); });
    },
    gate(proof: GuestAdmissionProof, guestKey: string) { return atomic(() => access(proof, guestKey, true), () => { access(proof, guestKey, true); }); },
    bind(proof: GuestAdmissionProof, guestKey: string): GuestAdmission & { firstBinding: boolean } {
      expire();
      return atomic(() => {
        const a = access(proof, guestKey, true);
        if (a.guestKey === null) {
          // One key, one speaking link: no other bound link and no unsent message of an ended one, so a
          // message's sender names exactly one admission. A finished round has neither.
          if (db.prepare(`SELECT 1 FROM guest_admissions WHERE instance_id = ? AND guest_key = ? AND admission_id <> ? AND state = 'bound'
            UNION ALL SELECT 1 FROM guest_messages WHERE instance_id = ? AND sender = ? AND queue_state IN ('queued','running') LIMIT 1`)
            .get(ref.instanceId, guestKey, a.admissionId, ref.instanceId, guestKey)) fail('key-denied');
          run("UPDATE guest_admissions SET guest_key = ?, state = 'bound' WHERE admission_id = ?", guestKey, a.admissionId);
          if (session().state === 'issued') setState('pending');
        }
        return { ...admissionById(a.admissionId)!, firstBinding: a.guestKey === null };
      }, () => { access(proof, guestKey); });
    },
    resume(proof: GuestAdmissionProof, guestKey: string) { return atomic(() => access(proof, guestKey), () => { access(proof, guestKey); }); },
    /** Host calls after its private agent turn has fully ended; persisted private queue must also be drained. */
    openShared(proof: GuestAdmissionProof, guestKey: string): number {
      return atomic(() => {
        const a = access(proof, guestKey);
        const s = session();
        if (s.shared_seq === null) {
          if (db.prepare("SELECT 1 FROM guest_messages WHERE instance_id = ? AND queue_state IN ('queued','running') LIMIT 1").get(ref.instanceId)) fail('private-queue-pending');
          run("UPDATE guest_sessions SET shared_seq = next_seq, state = 'shared' WHERE instance_id = ?", ref.instanceId);
          // Every guest bound during the private preparation joins together with the opener.
          for (const other of liveAdmissions()) if (other.state === 'bound') systemMessage(`guest-join-${other.admissionId}`, `${other.guestName} joined`);
        }
        systemMessage(`guest-join-${a.admissionId}`, `${a.guestName} joined`);
        return session().shared_seq!;
      }, () => { access(proof, guestKey); });
    },
    /** Close access for everyone: the round leaves input until the owner reopens or finishes it. */
    revoke() { return atomic(() => { if (session().state !== 'closed') close('revoked'); }); },
    /** Live links: issued or bound and not expired, oldest first. */
    admissions: (): GuestAdmission[] => { session(); return liveAdmissions(); },
    expire,
    /** One guest leaves: its link ends and its unsent messages are cancelled; the round and other guests stay. */
    /** `ended`: this call ended a live link. Only then its sender's unsent messages go: a later link may hold the same key. */
    revokeAdmission(admissionId: string): GuestAdmission & { ended: boolean } {
      return atomic(() => {
        const a = admissionById(admissionId) ?? fail('admission-missing');
        const ended = endAdmission(a);
        if (ended && a.guestKey !== null) run("UPDATE guest_messages SET queue_state = CASE WHEN queue_state = 'running' THEN 'interrupted' ELSE 'cancelled' END WHERE instance_id = ? AND sender = ? AND queue_state IN ('queued','running')", ref.instanceId, a.guestKey);
        return { ...admissionById(admissionId)!, ended };
      });
    },
    /** Every live link ends (Host restart, Bridge off); the round stays open. */
    revokeAdmissions(): void {
      return atomic(() => { for (const a of liveAdmissions().concat(expiredRows())) endAdmission(a); });
    },
    /** A round closed by «close access for everyone» or by the old link rules opens again without a new agent. */
    reopen(): void {
      return atomic(() => {
        const s = session();
        if (s.state !== 'revoked' || (JSON.parse(s.result_json) as GuestResult).state !== 'none' || operation()) fail('cannot-reopen');
        if (db.prepare('SELECT status FROM works WHERE project_path = ? AND id = ?').get(ref.projectPath, ref.workId)?.['status'] === 'archived') fail('cannot-reopen');
        // Never `prepared`: with a round marker it would permit a sandboxed relaunch inside the round.
        run('UPDATE guest_sessions SET state = ?, closed_seq = NULL WHERE instance_id = ?', s.shared_seq === null ? 'issued' : 'shared', ref.instanceId);
      });
    },
    /** The owner settles a delivery that a restart left uncertain, so the queue can move on. */
    dismissTurn(id: string): void {
      return atomic(() => {
        const turn = db.prepare('SELECT * FROM guest_turns WHERE instance_id = ? AND id = ?').get(ref.instanceId, id) as unknown as TurnRow | undefined;
        const s = session();
        // Only the open round's own uncertain turn, and never under a lifecycle operation.
        if (turn?.outcome !== 'unknown' || turn.message_seq < (s.round_seq ?? 0) || s.state === 'closed' || operation()) fail('turn-not-uncertain');
        run("UPDATE guest_turns SET outcome = 'interrupted' WHERE instance_id = ? AND id = ?", ref.instanceId, id);
        run("UPDATE guest_messages SET queue_state = 'interrupted' WHERE instance_id = ? AND seq = ? AND queue_state = 'running'", ref.instanceId, turn!.message_seq);
      });
    },
    /** Owner-initiated new round after Finish (G26): same card and instance, fresh guest boundary. */
    resumeRound(token?: string, next?: Pick<WorkSession, 'guestLaunch' | 'workspace'>): void {
      return atomic(() => {
        const s = session();
        if (s.state !== 'closed') fail('not-closed');
        const previous = JSON.parse(s.result_json) as GuestResult;
        if (!preserved(previous.state) || previous.cleanup !== 'done') fail('result-incomplete');
        if (operation()) {
          const value = token ? ownedOperation(token) : fail('operation-conflict');
          const current = mapSession();
          if (db.prepare('SELECT status FROM works WHERE project_path = ? AND id = ?').get(ref.projectPath, ref.workId)?.['status'] === 'archived') fail('operation-conflict');
          if (!value.resume || !next || next.guestLaunch?.copyId !== value.resume.copyId
            || JSON.stringify(snapshot()) !== JSON.stringify(value.resume.snapshot)
            || ['guestLaunch', 'workspace', 'lifecycle'].some(key => JSON.stringify(current[key as keyof WorkSession]) !== JSON.stringify(value.resume!.session[key as keyof typeof value.resume.session]))) fail('operation-conflict');
          setCopy(next);
        }
        const results = JSON.parse(s.previous_results_json) as GuestResult[];
        results.push(previous);
        run("UPDATE guest_sessions SET state = 'prepared', shared_seq = NULL, closed_seq = NULL, round_seq = next_seq, result_json = '{\"state\":\"none\"}', previous_results_json = ? WHERE instance_id = ?",
          JSON.stringify(results), ref.instanceId);
      });
    },
    /** Only a failed resume restores a snapshot; finished-round data never moves back on its own. */
    restoreRound(snapshot: GuestRoundSnapshot): void {
      return atomic(() => {
        if (operation()) fail('operation-conflict');
        restoreRound(snapshot);
      });
    },
    append,
    history,
    guestHistory(proof: GuestAdmissionProof, guestKey: string, afterSeq = 0, limit = 100) {
      return atomic(() => { access(proof, guestKey); return history(afterSeq, limit, 'guest', guestKey); }, () => { access(proof, guestKey); });
    },
    queue(): GuestMessage[] { expire(); return (db.prepare(`${messageSelect} WHERE m.instance_id = ? AND m.queue_state IN ('queued','running') ORDER BY m.seq`).all(ref.instanceId) as unknown as MessageRow[]).map(message); },
    turns() {
      session();
      // The round boundary hides finished-round turns from the new round's queue and status.
      return (db.prepare(`SELECT t.*, m.author_json, m.sender FROM guest_turns t JOIN guest_messages m ON m.instance_id = t.instance_id AND m.seq = t.message_seq
        WHERE t.instance_id = ? AND t.message_seq >= COALESCE((SELECT round_seq FROM guest_sessions WHERE instance_id = ?), 0) ORDER BY message_seq`).all(ref.instanceId, ref.instanceId) as unknown as (TurnRow & { author_json: string; sender: string })[])
        .map(t => ({ id: t.id, seq: t.message_seq, author: JSON.parse(t.author_json) as GuestAuthor, sender: t.sender, promptId: t.prompt_id, outcome: t.outcome }));
    },
    beginTurn(seq: number) {
      expire();
      let guest: GuestAdmission | null = null;
      return atomic(() => {
        assertInput();
        const boundary = session().round_seq ?? 0;
        const row = db.prepare("SELECT *, CAST(text AS BLOB) AS text FROM guest_messages WHERE instance_id = ? AND seq = ? AND queue_state = 'queued'").get(ref.instanceId, seq) as unknown as MessageRow | undefined;
        if (!row || db.prepare("SELECT 1 FROM guest_turns WHERE instance_id = ? AND message_seq >= ? AND outcome IN ('sending','submitted','unknown') LIMIT 1").get(ref.instanceId, boundary)) fail('queue-conflict');
        if ((JSON.parse(row.author_json) as GuestAuthor).kind === 'guest') {
          // The author's own link, never another guest's: a guest whose link ended loses its unsent turns.
          guest = senderAdmission(row.sender);
          if (!guest?.guestKey) fail('admission-denied');
          access(guest, guest.guestKey);
        }
        run("INSERT INTO guest_turns(instance_id,message_seq,id,outcome) VALUES(?,?,?,'sending')", ref.instanceId, seq, row.id);
        run("UPDATE guest_messages SET queue_state = 'running' WHERE instance_id = ? AND seq = ?", ref.instanceId, seq);
        return message({ ...row, queue_state: 'running', turn_outcome: 'sending' });
      }, () => { if (guest?.guestKey) access(guest, guest.guestKey); });
    },
    recordPrivatePrompt(promptId: string, text: string) {
      return atomic(() => {
        if (!nonempty(promptId) || promptId.length > 256 || Buffer.byteLength(text) > 16 * 1024) fail('invalid-prompt');
        if (db.prepare('SELECT 1 FROM guest_turns WHERE instance_id = ? AND prompt_id = ?').get(ref.instanceId, promptId)) return;
        const preparation = unboundPreparation();
        const source = preparation ? message(preparation) : insertMessage({ author: { kind: 'owner', name: 'Owner' }, clientMsgId: randomUUID(), text: text || 'Private preparation', attachmentIds: [], private: true }, 'preparation');
        run("INSERT INTO guest_turns(instance_id,message_seq,id,prompt_id,outcome) VALUES(?,?,?,?,'submitted')", ref.instanceId, source.seq, source.id, promptId);
      });
    },
    bindTurn(id: string, promptId: string) {
      return atomic(() => {
        if (!nonempty(promptId) || promptId.length > 256) fail('invalid-prompt');
        const turn = db.prepare('SELECT * FROM guest_turns WHERE instance_id = ? AND id = ?').get(ref.instanceId, id) as unknown as TurnRow | undefined;
        const collision = db.prepare('SELECT id FROM guest_turns WHERE instance_id = ? AND prompt_id = ?').get(ref.instanceId, promptId);
        if (!turn || (collision && collision['id'] !== id) || (turn.prompt_id !== null && turn.prompt_id !== promptId)) fail('prompt-conflict');
        if (!['sending','submitted','unknown'].includes(turn.outcome)) return;
        run("UPDATE guest_turns SET prompt_id = ?, outcome = 'submitted' WHERE instance_id = ? AND id = ?", promptId, ref.instanceId, id);
      });
    },
    /** Not a byte reached the agent: the turn goes back to the head of the queue for a later attempt. */
    deferTurn(id: string) {
      return atomic(() => {
        const turn = db.prepare('SELECT * FROM guest_turns WHERE instance_id = ? AND id = ?').get(ref.instanceId, id) as unknown as TurnRow | undefined;
        if (turn?.outcome !== 'sending' || turn.prompt_id !== null) fail('queue-conflict');
        run('DELETE FROM guest_turns WHERE instance_id = ? AND id = ?', ref.instanceId, id);
        run("UPDATE guest_messages SET queue_state = 'queued' WHERE instance_id = ? AND seq = ? AND queue_state = 'running'", ref.instanceId, turn!.message_seq);
      });
    },
    setTurnOutcome(id: string, outcome: 'submitted' | 'refused' | 'unknown' | 'interrupted', lostProcess = false) {
      return atomic(() => {
        const turn = db.prepare('SELECT * FROM guest_turns WHERE instance_id = ? AND id = ?').get(ref.instanceId, id) as unknown as TurnRow | undefined;
        if (!turn || !['sending','submitted','unknown'].includes(turn.outcome)) return;
        // A proved submit wins over a late ambiguous sender result.
        if (!lostProcess && (outcome === 'refused' || outcome === 'unknown') && turn.prompt_id !== null) outcome = 'submitted';
        run('UPDATE guest_turns SET outcome = ? WHERE instance_id = ? AND id = ?', outcome, ref.instanceId, id);
        if (outcome === 'refused' || outcome === 'interrupted') run("UPDATE guest_messages SET queue_state = ? WHERE instance_id = ? AND seq = ? AND queue_state = 'running'", outcome === 'refused' ? 'cancelled' : 'interrupted', ref.instanceId, turn.message_seq);
      });
    },
    finishTurn(promptId: string, text: string, name: string): GuestMessage | null {
      return atomic(() => {
        const turn = db.prepare('SELECT * FROM guest_turns WHERE instance_id = ? AND prompt_id = ?').get(ref.instanceId, promptId) as unknown as TurnRow | undefined;
        if (!turn || turn.outcome === 'interrupted' || turn.outcome === 'refused') return null;
        const prior = db.prepare("SELECT *, CAST(text AS BLOB) AS text FROM guest_messages WHERE instance_id = ? AND sender = 'turn-final' AND client_msg_id = ?").get(ref.instanceId, turn.id) as unknown as MessageRow | undefined;
        if (prior) return message(prior);
        if (Buffer.byteLength(text) > 16 * 1024 || !nonempty(name) || name.length > 128) fail('invalid-message');
        const source = db.prepare('SELECT * FROM guest_messages WHERE instance_id = ? AND seq = ?').get(ref.instanceId, turn.message_seq) as unknown as MessageRow;
        const final = text ? insertMessage({ author: { kind: 'agent', name }, clientMsgId: turn.id, text, attachmentIds: [], private: source.is_public !== 1, replyTo: source.id }, 'turn-final') : null;
        // A public question keeps a public answer even when it arrives while access is closed for everyone.
        if (final && source.is_public === 1) run('UPDATE guest_messages SET is_public = 1 WHERE instance_id = ? AND seq = ?', ref.instanceId, final.seq);
        run("UPDATE guest_turns SET outcome = 'done' WHERE instance_id = ? AND id = ?", ref.instanceId, turn.id);
        run("UPDATE guest_messages SET queue_state = 'done' WHERE instance_id = ? AND seq = ? AND queue_state IN ('running','interrupted')", ref.instanceId, turn.message_seq);
        return final;
      });
    },
    setQueue(seq: number, expected: GuestQueueState, state: GuestQueueState) {
      return atomic(() => {
        if (!((expected === 'queued' && ['running', 'cancelled'].includes(state)) || (expected === 'running' && ['done', 'interrupted'].includes(state)))) fail('invalid-queue-transition');
        if (run('UPDATE guest_messages SET queue_state = ? WHERE instance_id = ? AND seq = ? AND queue_state = ?', state, ref.instanceId, seq, expected).changes !== 1) fail('queue-conflict');
      });
    },
    putAttachment(value: GuestAttachment, sender: 'owner' | 'agent' | 'guest', proof?: GuestAdmissionProof, guestKey?: string) {
      expire();
      return atomic(() => {
        if ((proof !== undefined || guestKey !== undefined) && sender !== 'guest') fail('author-denied');
        if (session().state === 'closed') fail('closed');
        if (sender === 'owner' || sender === 'guest') assertInput();
        if (!opaqueId(value.id) || !['image/png', 'image/jpeg', 'text/plain', 'application/json'].includes(value.mime) || !Number.isSafeInteger(value.size) || value.size < 1 || value.size > 8 * 1024 * 1024 || !/^[A-Za-z0-9_-]+$/.test(value.storageKey)) fail('invalid-attachment');
        let identity: string = sender;
        if (!['owner', 'agent', 'guest'].includes(sender)) fail('invalid-author');
        if (sender === 'guest') { if (!proof || !guestKey) fail('admission-required'); access(proof!, guestKey!); if (session().state !== 'shared') fail('not-shared'); identity = guestKey!; }
        const prior = db.prepare('SELECT * FROM guest_attachments WHERE instance_id = ? AND id = ?').get(ref.instanceId, value.id);
        if (prior) {
          if (prior['sender'] !== identity || prior['mime'] !== value.mime || prior['size'] !== value.size || prior['storage_key'] !== value.storageKey) fail('attachment-conflict');
          return;
        }
        run('INSERT INTO guest_attachments VALUES (?, ?, ?, ?, ?, ?)', ref.instanceId, value.id, identity, value.mime, value.size, value.storageKey);
      }, proof && guestKey ? () => { access(proof, guestKey); } : undefined);
    },
    attachment,
    guestAttachment(proof: GuestAdmissionProof, guestKey: string, id: string) {
      return atomic(() => { access(proof, guestKey); return attachment(id, 'guest'); }, () => { access(proof, guestKey); });
    },
    beginResultCapture(copyPath: string): GuestResult {
      return atomic(() => {
        const old = JSON.parse(session().result_json) as GuestResult;
        if (old.state !== 'none') {
          if (['capturing', 'recoverable'].includes(old.state) && old.captureAt === undefined) {
            old.captureAt = new Date(now()).toISOString();
            run('UPDATE guest_sessions SET result_json = ? WHERE instance_id = ?', JSON.stringify(old), ref.instanceId);
          }
          return old;
        }
        if (!nonempty(copyPath)) fail('invalid-copy');
        close('closed');
        const result: GuestResult = { ...old, state: 'capturing', copyPath, captureAt: new Date(now()).toISOString() };
        run('UPDATE guest_sessions SET result_json = ? WHERE instance_id = ?', JSON.stringify(result), ref.instanceId);
        return result;
      });
    },
    saveResultCapture(commit: string | null): GuestResult {
      return atomic(() => {
        const old = JSON.parse(session().result_json) as GuestResult;
        if (!['capturing', 'recoverable'].includes(old.state) || commit !== null && !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit)) fail('invalid-result');
        if (old.commit !== undefined && old.commit !== commit) fail('capture-conflict');
        const saved = { ...old, commit };
        run('UPDATE guest_sessions SET result_json = ? WHERE instance_id = ?', JSON.stringify(saved), ref.instanceId);
        return saved;
      });
    },
    saveResult(result: GuestResult): GuestResult {
      return atomic(() => {
        const old = JSON.parse(session().result_json) as GuestResult;
        if (preserved(old.state)) return old;
        if (!['capturing', 'recoverable'].includes(old.state) || !['recoverable', 'published', 'empty', 'in-place'].includes(result.state) ||
            (result.state === 'published' && !nonempty(result.branch ?? '')) || result.copyPath !== old.copyPath) fail('invalid-result');
        const saved: GuestResult = { ...old, state: result.state, ...(result.branch === undefined ? {} : { branch: result.branch }) };
        delete saved.error;
        if (result.error !== undefined) saved.error = result.error;
        if (preserved(result.state)) saved.cleanup = 'pending';
        run('UPDATE guest_sessions SET result_json = ? WHERE instance_id = ?', JSON.stringify(saved), ref.instanceId);
        return saved;
      });
    },
    saveResultCleanup(cleanup: 'pending' | 'done'): GuestResult {
      return atomic(() => {
        const old = JSON.parse(session().result_json) as GuestResult;
        if (!preserved(old.state) || !['pending', 'done'].includes(cleanup)) fail('invalid-result');
        if (old.cleanup === 'done') return old;
        const saved = { ...old, cleanup };
        delete saved.error;
        if (cleanup === 'pending') saved.error = 'cleanup-incomplete';
        run('UPDATE guest_sessions SET result_json = ? WHERE instance_id = ?', JSON.stringify(saved), ref.instanceId);
        return saved;
      });
    },
    recover(): GuestResult {
      return atomic(() => {
        run("UPDATE guest_messages SET queue_state = 'interrupted' WHERE instance_id = ? AND queue_state IN ('queued','running')", ref.instanceId);
        const result = JSON.parse(session().result_json) as GuestResult;
        if (result.state === 'capturing') { result.state = 'recoverable'; run('UPDATE guest_sessions SET result_json = ? WHERE instance_id = ?', JSON.stringify(result), ref.instanceId); }
        return result;
      });
    },
    delete() { return atomic(() => { run('DELETE FROM guest_sessions WHERE instance_id = ?', ref.instanceId); run("UPDATE entries SET json = json_remove(json, '$.guest') WHERE project_path = ? AND work_id = ? AND kind = 'session' AND key = ?", ref.projectPath, ref.workId, ref.sessionId); run('UPDATE works SET version = version + 1 WHERE project_path = ? AND id = ?', ref.projectPath, ref.workId); }); },
  };
}
