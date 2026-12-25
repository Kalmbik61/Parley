/** Расход по агентам (8.4б) по настоящим файлам логов: журнал задач и карта — во временном доме. */
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { addSession, appendTaskEvent, bindTaskNumber, closeWorkDb, createWork, ensureTaskProject, measureTaskUsage, updateMap, workDb } from '@parley/core';
import type { UsageResolver } from '@parley/core';
import { createLogIndex, type LogIndex } from './log-index.js';

let root = '';
let index: LogIndex | undefined;

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'parley-task-usage-')));
  vi.stubEnv('PARLEY_HOME', path.join(root, 'home'));
});
afterEach(async () => {
  index?.stop();
  closeWorkDb();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

const jsonl = async (file: string, rows: object[]): Promise<void> => {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, rows.map((row) => `${JSON.stringify(row)}\n`).join(''));
};

it('Claude с помощником и Codex с порождённым тредом: каждый день посчитан один раз; Qwen без дат — неизвестно', async () => {
  const folder = path.join(root, 'project');
  await mkdir(folder);
  const db = workDb();
  const projectId = ensureTaskProject(db, folder);
  db.prepare("UPDATE task_projects SET time_zone = 'UTC'").run();
  const workId = (await createWork(folder, { title: 'Work' })).work.id;
  const vendors = ['claude', 'codex', 'qwen'];
  await updateMap(folder, workId, (map) => {
    for (const provider of vendors) Object.assign(addSession(map, { provider, label: provider, task: '' }), { providerSessionId: `log-${provider}` });
  });
  db.exec('BEGIN');
  vendors.forEach((provider, order) => {
    const data = { session: `${workId}/s-0${order + 1}`, workPath: folder, agent: { provider, model: null, role: null } };
    const taskId = bindTaskNumber(db, projectId, `b-00${order + 1}`);
    for (const [kind, at] of [['attempt-started', '2026-12-06T10:00:00.000Z'], ['attempt-ended', '2026-12-07T12:00:00.000Z']] as const) {
      appendTaskEvent(db, { projectId, commandId: `${provider}-${kind}`, commandIndex: 0, actor: 'system', kind, at, taskId, attemptId: provider, data });
    }
  });
  db.exec('COMMIT');

  const answer = (id: string, timestamp: string, input: number): object =>
    ({ type: 'assistant', sessionId: 'log-claude', timestamp, message: { role: 'assistant', id, usage: { input_tokens: input, cache_read_input_tokens: 1000, cache_creation_input_tokens: 0, output_tokens: 1 } } });
  const claudeRoot = path.join(root, 'claude');
  await jsonl(path.join(claudeRoot, '-p', 'log-claude.jsonl'), [
    answer('m0', '2026-12-06T09:00:00.000Z', 500), answer('m1', '2026-12-06T11:00:00.000Z', 10), answer('m2', '2026-12-06T23:59:59.900Z', 20),
    answer('m2', '2026-12-07T00:00:00.100Z', 20), answer('m3', '2026-12-07T11:00:00.000Z', 40),
  ]);
  await jsonl(path.join(claudeRoot, '-p', 'log-claude', 'subagents', 'agent-a1.jsonl'), [answer('a1', '2026-12-07T10:00:00.000Z', 80)]);
  const codexRoot = path.join(root, 'codex');
  const rollout = (id: string, points: [string, number][], meta: object = {}): Promise<void> => jsonl(path.join(codexRoot, '2026', '12', '06', `rollout-2026-12-06T09-00-00-${id}.jsonl`), [
    { type: 'session_meta', timestamp: points[0]![0], payload: { id, cwd: '/codex', source: 'cli', ...meta } },
    ...points.map(([timestamp, input]) => ({ type: 'event_msg', timestamp, payload: { type: 'token_count', info: { total_token_usage: { input_tokens: input, cached_input_tokens: 0, output_tokens: 1 } } } })),
  ]);
  await rollout('log-codex', [['2026-12-06T09:00:00.000Z', 100], ['2026-12-06T11:00:00.000Z', 160], ['2026-12-07T11:00:00.000Z', 200]]);
  await rollout('child', [['2026-12-06T12:00:00.000Z', 7]], { parent_thread_id: 'log-codex' });

  const logs = index = createLogIndex({ claudeRoot, codexRoot });
  await logs.start();
  const resolver: UsageResolver = {
    whole: () => null, bounds: () => null,
    slice: async (session, windows, excluded) => (await logs.usageIn(session, windows, excluded)) ?? null,
    ids: async (session, windows) => (await logs.idsIn(session, windows)) ?? null,
  };
  const now = Date.parse('2026-12-08T10:00:00.000Z');
  const expected = [
    { agent: null, vendor: 'claude', input: 10 + 20 + 40 + 80 + 4 * 1000, output: 4, completeness: 'complete', stale: false },
    { agent: null, vendor: 'codex', input: 200 - 100 + 7, completeness: 'complete', stale: false },
    { agent: null, vendor: 'qwen', input: null, output: null, completeness: 'unknown', stale: false },
  ];
  expect(await measureTaskUsage(db, projectId, resolver, now)).toMatchObject(expected);
  expect(await measureTaskUsage(db, projectId, resolver, now)).toMatchObject(expected);
});
