/** Чтение таблиц флоу (7.2б): строки кладутся прямо в базу в памяти, писателей пока нет. */

import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { runMigrations } from './db.js';
import {
  FlowDataError, readFlowAttempt, readFlowAttempts, readFlowChecks, readFlowCriteria, readFlowDecisions, readFlowProposal,
  readFlowQuestions, readFlowResult, readFlowRun,
} from './flow-store.js';

type Db = import('node:sqlite').DatabaseSync;
const AT = '2026-12-25T10:00:00.000Z';
const STAGES = [{ stage: 'develop', agent: 'developer', spares: ['other'], why: 'fits', namedByHuman: false }];
const CONTENT = { title: 'Keep the filters', route: 'change', criteria: [{ text: 'Filters stay', author: 'human' }], stages: STAGES };

const insert = (db: Db, table: string, row: Record<string, string | number | null>): void => {
  const names = Object.keys(row);
  db.prepare(`INSERT INTO ${table} (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`).run(...Object.values(row));
};

/** Карточка с флоу: разбор сдан, идёт ревью. */
const flow = (): Db => {
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  const db = new DatabaseSync(':memory:');
  runMigrations(db);
  const ids = { project_id: 'p', task_id: 't' };
  insert(db, 'task_projects', { id: 'p', path: '/p', created_at: AT, mode: 'db' });
  insert(db, 'task_numbers', { ...ids, number: 'b-001' });
  insert(db, 'task_runs', { ...ids, id: 'f', kind: 'flow', initiator: 'human', round: 1, generation: 1, state: 'waiting',
    wait_reason: 'limit', wait_json: '[{"reason":"limit","attemptId":"review","resetAt":null},{"reason":"question","questionId":"q"}]', queue_seq: 1, head_sha: 'abc', stages_json: JSON.stringify(STAGES), created_at: AT });
  insert(db, 'task_runs', { ...ids, id: 's', kind: 'session', initiator: 'human', round: 1, generation: 2, state: 'working', created_at: AT, released_at: AT });
  const attempt = { ...ids, round: 1, number: 1, brief: 'Do it', criteria_version: 1, agent: 'developer', provider: 'any',
    permission_mode: 'ask', created_at: AT, updated_at: AT };
  insert(db, 'task_attempts', { ...attempt, id: 'parse', stage: 'parse', start_key: 'k0', state: 'finished', ended_at: AT });
  insert(db, 'task_attempts', { ...attempt, id: 'review', run_id: 'f', stage: 'review', start_key: 'k1', state: 'submitted' });
  insert(db, 'flow_proposals', { ...ids, version: 2, attempt_id: 'parse', state: 'ready', content_json: JSON.stringify(CONTENT), created_at: AT, updated_at: AT });
  const result = { ...ids, source: 'task_submit', submitted_at: AT };
  insert(db, 'task_results', { ...result, attempt_id: 'parse', artifacts_json: '[]', output_json: JSON.stringify(CONTENT) });
  insert(db, 'task_results', { ...result, attempt_id: 'review', text: 'ok', artifacts_json: '[{"path":"a","sha256":"h","file":"f"}]',
    output_json: '{"verdict":"changes","notes":["rename"]}', code_sha: 'abc' });
  insert(db, 'task_criteria', { ...ids, id: 'c', position: 1, text: 'Filters stay', author: 'human', since_version: 1, created_at: AT, updated_at: AT });
  insert(db, 'task_checks', { ...ids, attempt_id: 'review', criterion_id: 'c', stage: 'review', code_sha: 'abc', criteria_version: 1, verdict: 'pass', at: AT });
  insert(db, 'task_questions', { ...ids, id: 'q', recipient: 'w-09/s-01', question_key: 'k', text: 'Which?', options_json: '["a","b"]', state: 'open', created_at: AT });
  insert(db, 'task_decisions', { ...ids, id: 'd', kind: 'return', note: 'dates too', actor: 'human', at: AT });
  return db;
};

describe('чтение флоу', () => {
  it('разбирает все таблицы; разбор без запуска, чужое назначение — не флоу', () => {
    const db = flow();
    expect(readFlowRun(db, 'f')).toMatchObject({ kind: 'flow', state: 'waiting', waitReason: 'limit', waits: [{ reason: 'limit', attemptId: 'review', resetAt: null }, { reason: 'question', questionId: 'q' }], queueSeq: 1, headSha: 'abc', stages: STAGES, owner: null });
    expect(readFlowRun(db, 's')).toBeNull();
    expect(readFlowRun(db, 'none')).toBeNull();
    expect(readFlowProposal(db, 't')).toMatchObject({ version: 2, state: 'ready', content: CONTENT });
    expect(readFlowAttempts(db, 't').map((a) => [a.id, a.stage, a.runId])).toEqual([['parse', 'parse', null], ['review', 'review', 'f']]);
    expect(readFlowAttempt(db, 'review')).toMatchObject({ state: 'submitted', permissionMode: 'ask', endedAt: null, input: null, part: '' });
    expect(readFlowResult(db, 'review')).toMatchObject({ artifacts: [{ path: 'a', sha256: 'h', file: 'f' }], output: { verdict: 'changes', notes: ['rename'] }, codeSha: 'abc' });
    expect(readFlowResult(db, 'parse')?.output).toEqual(CONTENT);
    expect(readFlowCriteria(db, 't')).toMatchObject([{ id: 'c', sinceVersion: 1, removedAt: null }]);
    expect(readFlowChecks(db, 't')).toMatchObject([{ criterionId: 'c', verdict: 'pass', stage: 'review' }]);
    expect(readFlowQuestions(db, 't')).toMatchObject([{ key: 'k', options: ['a', 'b'], state: 'open', answer: null }]);
    expect(readFlowDecisions(db, 't')).toMatchObject([{ kind: 'return', note: 'dates too', round: null }]);
    db.close();
  });

  it('формы по видам ожидания, вход попытки и доказательства читаются', () => {
    const db = flow();
    db.exec(`UPDATE task_runs SET wait_reason = 'capture', wait_json = '[{"reason":"capture","attemptId":"review","number":1,"items":[{"kind":"submodule","path":null}]}]' WHERE id = 'f'`);
    expect(readFlowRun(db, 'f')?.waits).toEqual([{ reason: 'capture', attemptId: 'review', number: 1, items: [{ kind: 'submodule', path: null }] }]);
    // Пауза открытых причин не закрывает.
    db.exec("UPDATE task_runs SET state = 'paused', wait_reason = 'unknown' WHERE id = 'f'");
    expect(readFlowRun(db, 'f')).toMatchObject({ waitReason: 'unknown', waits: [{ reason: 'capture' }] });
    db.exec("UPDATE task_runs SET wait_json = NULL WHERE id = 'f'");
    expect(readFlowRun(db, 'f')?.waits).toEqual([]);
    db.exec(`UPDATE task_attempts SET input_json = '{"remarks":["dates"]}' WHERE id = 'review'`);
    expect(readFlowAttempt(db, 'review')?.input).toEqual({ remarks: ['dates'] });
    db.exec(`UPDATE task_checks SET evidence_json = '[{"text":"seen"},{"artifact":"h"}]'`);
    expect(readFlowChecks(db, 't')[0]?.evidence).toEqual([{ text: 'seen' }, { artifact: 'h' }]);
    db.close();
  });

  it.each([
    ["UPDATE task_runs SET state = 'bogus' WHERE id = 'f'", (db: Db) => readFlowRun(db, 'f'), 'task_runs f, state'],
    ["UPDATE task_runs SET wait_reason = 'bogus' WHERE id = 'f'", (db: Db) => readFlowRun(db, 'f'), 'task_runs f, wait_reason'],
    ["UPDATE task_runs SET stages_json = '{' WHERE id = 'f'", (db: Db) => readFlowRun(db, 'f'), 'stages_json: value is not JSON'],
    ["UPDATE task_runs SET stages_json = '[{}]' WHERE id = 'f'", (db: Db) => readFlowRun(db, 'f'), 'value[0].stage'],
    ["UPDATE task_runs SET queue_seq = 'first' WHERE id = 'f'", (db: Db) => readFlowRun(db, 'f'), 'queue_seq: value is not an integer'],
    ["UPDATE task_runs SET wait_json = '{}' WHERE id = 'f'", (db: Db) => readFlowRun(db, 'f'), 'wait_json: value is not a list'],
    ["UPDATE flow_proposals SET content_json = NULL", (db: Db) => readFlowProposal(db, 't'), 'a ready proposal has no content'],
    ["UPDATE flow_proposals SET content_json = json_set(content_json, '$.extra', 1)", (db: Db) => readFlowProposal(db, 't'), 'unknown field extra'],
    ["UPDATE task_attempts SET stage = 'ship' WHERE id = 'review'", (db: Db) => readFlowAttempt(db, 'review'), 'task_attempts review, stage'],
    ["UPDATE task_attempts SET agent = '' WHERE id = 'review'", (db: Db) => readFlowAttempts(db, 't'), 'agent: value is not a non-empty string'],
    ["UPDATE task_results SET artifacts_json = '[{\"path\":\"a\"}]' WHERE attempt_id = 'review'", (db: Db) => readFlowResult(db, 'review'), 'value[0].sha256'],
    ["UPDATE task_results SET output_json = '{\"verdict\":\"maybe\",\"notes\":[]}' WHERE attempt_id = 'review'", (db: Db) => readFlowResult(db, 'review'), 'value.verdict'],
    ["UPDATE task_attempts SET stage = 'test' WHERE id = 'review'", (db: Db) => readFlowResult(db, 'review'), 'stage test has no output'],
    ["UPDATE task_criteria SET since_version = 1.5", (db: Db) => readFlowCriteria(db, 't'), 'since_version'],
    ["UPDATE task_questions SET options_json = '[1]'", (db: Db) => readFlowQuestions(db, 't'), 'value[0]'],
    ["UPDATE task_checks SET evidence_json = '[{\"text\":\"a\",\"artifact\":\"b\"}]'", (db: Db) => readFlowChecks(db, 't'), 'unknown field text'],
    ["UPDATE task_runs SET wait_reason = 'question' WHERE id = 'f'", (db: Db) => readFlowRun(db, 'f'), 'do not match state waiting and reason question'],
    ["UPDATE task_runs SET wait_reason = NULL WHERE id = 'f'", (db: Db) => readFlowRun(db, 'f'), 'task_runs f, wait_reason'],
    ["UPDATE task_runs SET wait_json = NULL WHERE id = 'f'", (db: Db) => readFlowRun(db, 'f'), 'do not match state waiting'],
    ["UPDATE task_runs SET state = 'paused' WHERE id = 'f'", (db: Db) => readFlowRun(db, 'f'), 'task_runs f, wait_reason'],
    ["UPDATE task_runs SET state = 'working' WHERE id = 'f'", (db: Db) => readFlowRun(db, 'f'), 'state working has no reason'],
    ["UPDATE task_runs SET state = 'working', wait_reason = NULL WHERE id = 'f'", (db: Db) => readFlowRun(db, 'f'), 'do not match state working'],
    ["UPDATE task_attempts SET permission_mode = 'yolo' WHERE id = 'review'", (db: Db) => readFlowAttempt(db, 'review'), 'permission_mode'],
    ["UPDATE task_decisions SET kind = 'bogus'", (db: Db) => readFlowDecisions(db, 't'), 'task_decisions d, kind'],
  ] as const)('битое поле называет себя: %s', (damage, read, message) => {
    const db = flow();
    db.exec(damage);
    expect(() => read(db)).toThrow(FlowDataError);
    expect(() => read(db)).toThrow(message);
    db.close();
  });
});
