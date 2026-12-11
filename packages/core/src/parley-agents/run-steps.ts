import type { DatabaseSync } from 'node:sqlite';
import { SCHEMA_AGENT_RUN_STEPS } from '../work/db.js';

const INPUT_BYTES = 1024;
const OUTPUT_BYTES = 2048;
const NOTE_BYTES = 1024;
const MAX_NOTES = 50;

export interface AgentRunStep {
  seq: number;
  kind: 'tool' | 'note';
  tool: string | null;
  ok: boolean | null;
  /** Префикс JSON аргументов: после обрезки может быть неполным. */
  input: string | null;
  /** Начало ответа инструмента или текст заметки. */
  output: string | null;
  /** Unix-время в миллисекундах. */
  startedAt: number;
  durationMs: number | null;
}

type StepRow = Omit<AgentRunStep, 'ok'> & { ok: number | null };

function utf8Prefix(text: string, maxBytes: number): string {
  let bytes = 0;
  let end = 0;
  for (const char of text) {
    bytes += Buffer.byteLength(char, 'utf8');
    if (bytes > maxBytes) break;
    end += char.length;
  }
  return text.slice(0, end);
}

export function createRunStepsStore(db: DatabaseSync, now: () => number = Date.now) {
  // база с уже поднятым `user_version`, но без таблицы (шаг пропущен другой веткой): `IF NOT EXISTS` страхует
  db.exec(SCHEMA_AGENT_RUN_STEPS);
  // Номер, лимит заметок и вставка — один write statement под замком SQLite, общий для всех соединений.
  const insert = db.prepare(`
    INSERT INTO agent_run_steps (run_id, seq, kind, tool, input, output, started_at)
    SELECT ?, COALESCE(MAX(seq), 0) + 1, ?, ?, ?, ?, ?
    FROM agent_run_steps WHERE run_id = ?
    HAVING ? = 'tool' OR COUNT(CASE WHEN kind = 'note' THEN 1 END) < ?
    RETURNING seq
  `);
  const finish = db.prepare(`
    UPDATE agent_run_steps SET ok = ?, output = ?, duration_ms = MAX(0, ? - started_at)
    WHERE run_id = ? AND seq = ? AND kind = 'tool' AND ok IS NULL
  `);
  const list = db.prepare(`
    SELECT seq, kind, tool, ok, input, output, started_at AS startedAt, duration_ms AS durationMs
    FROM agent_run_steps WHERE run_id = ? AND seq > ? ORDER BY seq
  `);

  return {
    beginTool(runId: string, tool: string, args?: unknown): number {
      const input = JSON.stringify(args);
      const row = insert.get(
        runId, 'tool', tool, input === undefined ? null : utf8Prefix(input, INPUT_BYTES), null, now(),
        runId, 'tool', MAX_NOTES,
      ) as { seq: number };
      return row.seq;
    },

    endTool(runId: string, seq: number, ok: boolean, output: string): void {
      finish.run(Number(ok), utf8Prefix(output, OUTPUT_BYTES), now(), runId, seq);
    },

    addNote(runId: string, text: string): number | null {
      const row = insert.get(
        runId, 'note', null, null, utf8Prefix(text, NOTE_BYTES), now(), runId, 'note', MAX_NOTES,
      ) as { seq: number } | undefined;
      return row?.seq ?? null;
    },

    listSteps(runId: string, afterSeq = 0): AgentRunStep[] {
      return (list.all(runId, afterSeq) as unknown as StepRow[]).map((row) => ({
        ...row,
        ok: row.ok === null ? null : row.ok === 1,
      }));
    },
  };
}
