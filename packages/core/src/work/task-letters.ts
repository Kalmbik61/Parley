/**
 * Доставка писем о задачах (спецификация 2026-12-25, §3–4; этап 5, задача 5.3г.4). Письмо записано в `task_outbox` вместе с
 * изменением карточки; здесь оно попадает исполнителю. Письма работы лежат в той же базе, поэтому письмо и отметка о доставке
 * фиксируются одной транзакцией: обрыв не теряет его и не удваивает.
 */
import type { DatabaseSync } from 'node:sqlite';
import { FLOW_TARGET } from './flow-effects.js';
import { writeLettersAsync } from './letter-store.js';
import { isRoomArchived, liveLead } from './rooms.js';
import { sql } from './sql-statements.js';
import { WorkNotFoundError, writeLocked } from './store.js';
import { HUMAN } from './types.js';

/** Доставляет ждущие письма. Исполнителя уже нет — `undeliverable`; прочий сбой оставляет письмо до следующего вызова. Шаги флоу в той же очереди ведёт движок. */
export async function deliverTaskLetters(db: DatabaseSync, log: (line: string) => void = () => undefined): Promise<void> {
  const settle = (row: Record<string, unknown>, state: string): boolean => sql(db, `UPDATE task_outbox SET state = ?, attempts = attempts + 1, acked_at = ?
    WHERE project_id = ? AND effect_key = ? AND state = 'pending'`)
    .run(state, state === 'delivered' ? new Date().toISOString() : null, String(row['project_id']), String(row['effect_key'])).changes === 1;
  for (const row of sql(db, "SELECT * FROM task_outbox WHERE state = 'pending' AND target NOT LIKE ? ORDER BY rowid").all(`${FLOW_TARGET}%`)) {
    const [workId, target] = String(row['target']).split('/') as [string, string];
    const { projectPath, text } = JSON.parse(String(row['payload_json'])) as { projectPath: string; text: string };
    let gone = false;
    try {
      await writeLettersAsync(projectPath, workId, (letters, map) => {
        const room = map.rooms.find((one) => one.id === target && !isRoomArchived(one));
        const to = room ? liveLead(map, room) : map.sessions.find((one) => one.id === target && one.lifecycle !== 'closed')?.id;
        gone = to == null;
        if (to != null && settle(row, 'delivered')) letters.add({ from: HUMAN, to: [to], roomId: room?.id ?? null, text, kind: 'note' });
      });
    } catch (error) {
      gone = error instanceof WorkNotFoundError;
      if (!gone) {
        log(`task letter ${String(row['effect_key'])} was not delivered: ${(error as Error).message}`);
        await writeLocked(db, () => settle(row, 'pending')).catch(() => undefined);
      }
    }
    if (gone) await writeLocked(db, () => settle(row, 'undeliverable'));
  }
}
