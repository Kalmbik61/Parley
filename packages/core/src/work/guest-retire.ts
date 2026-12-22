/** Guest sessions gave way to session links: what the saved ones become when the Host starts. */
import { workDb } from './db.js';
import { isTrustedGuest } from './guest-session.js';
import { createGuestStore } from './guest-store.js';
import { announceWork, workStamp } from './store.js';
import type { WorkSession } from './types.js';

/**
 * Once at Host start, before the guest services; safe to repeat.
 *
 * A trusted guest that worked in the project folder becomes an ordinary session: its markers go, its guest chat records
 * stay, retired. Every other one, and any whose kind is unclear, stays a guest for its owner to finish: the round is
 * revoked, so no invitation lives and nothing more is written to it. No file is touched.
 */
export function retireGuestSessions(): void {
  const db = workDb();
  const rows = db.prepare(`SELECT g.instance_id, g.project_path, g.work_id, g.session_id, g.operation_json, e.json
    FROM guest_sessions g JOIN entries e ON e.project_path = g.project_path AND e.work_id = g.work_id
      AND e.kind = g.kind AND e.key = g.session_id
    WHERE g.retired = 0`).all();
  let failure: unknown;
  for (const row of rows) {
    const projectPath = String(row['project_path']), workId = String(row['work_id']), sessionId = String(row['session_id']);
    const instanceId = String(row['instance_id']);
    try {
      const session = JSON.parse(String(row['json'])) as WorkSession;
      // A `pending` one never started: as an ordinary session the Host would start it on its own.
      const ordinary = session.guest !== undefined && isTrustedGuest(session) && session.guestLaunch?.mode === 'here'
        && session.worktree == null && session.lifecycle !== 'pending' && row['operation_json'] === null;
      if (!ordinary) {
        createGuestStore({ projectPath, workId, sessionId, instanceId }).revoke();
        continue;
      }
      db.exec('BEGIN IMMEDIATE');
      let before: ReturnType<typeof workStamp>, after: ReturnType<typeof workStamp>;
      try {
        before = workStamp(projectPath, workId);
        db.prepare('UPDATE guest_sessions SET retired = 1 WHERE instance_id = ?').run(instanceId);
        db.prepare("UPDATE guest_admissions SET state = 'revoked' WHERE instance_id = ? AND state IN ('issued','bound')").run(instanceId);
        // A launch left in the machine queue would start the session without anyone asking.
        db.prepare(`UPDATE entries SET json = json_set(json_remove(json, '$.guest', '$.guestLaunch', '$.workspace', '$.queued'),
          '$.formerGuest', json('true')) WHERE project_path = ? AND work_id = ? AND kind = 'session' AND key = ?`).run(projectPath, workId, sessionId);
        db.prepare('UPDATE works SET version = version + 1 WHERE project_path = ? AND id = ?').run(projectPath, workId);
        after = workStamp(projectPath, workId);
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
      announceWork(projectPath, workId, before, after);
    } catch (error) { failure = error; }
  }
  if (failure !== undefined) throw failure;
}
