/**
 * Тело хука под общей песочницей пишет агент (задача 12.4, Р8): путь из тела хост не открывает. Приёмник хуков, лента и
 * журнал — настоящие; журнал субагента лежит внутри корней истории Claude, то есть без очистки тела лента его прочла бы
 * (контроль — та же сессия без журнала).
 */
import { copyFile, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { readJsonlRecords, workPaths, type RawRecord } from '@parley/core';
import { fakeFeedDeps, REF } from '../../test/feed-fakes.js';
import { createFeedService } from '../feed/feed-service.js';
import { createHookJournal } from './hook-journal.js';
import { createHookServer, SHARED_SANDBOX_UNTRUSTED_HOOK_FIELDS, type HookRequest } from './hook-server.js';

const FIXTURES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../core/src/feed/fixtures');
const AGENT = 'agent-1';
const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });

async function world() {
  const dir = await mkdtemp(path.join(tmpdir(), 'shared-body-'));
  dirs.push(dir);
  // Чужой журнал внутри корней истории Claude (другой проект или аккаунт) — с журналом субагента рядом.
  const root = path.join(dir, 'projects');
  const foreign = path.join(root, '-other', 'sess.jsonl');
  await mkdir(path.join(root, '-other', 'sess', 'subagents'), { recursive: true });
  await copyFile(path.join(FIXTURES, 'synthetic-agents.jsonl'), foreign);
  await copyFile(path.join(FIXTURES, 'synthetic-agent.jsonl'), path.join(root, '-other', 'sess', 'subagents', `agent-${AGENT}.jsonl`));
  const ref = { ...REF, projectPath: path.join(dir, 'project') };
  await mkdir(workPaths(ref.projectPath, ref.workId).events, { recursive: true });
  const fakes = fakeFeedDeps([{ ref }]);
  fakes.setLogFile(null);
  const read: string[] = [];
  const feed = createFeedService(fakes.deps, {
    roots: () => [root],
    readRecords: async (file: string): Promise<RawRecord[]> => { read.push(file); return (await readJsonlRecords(file)).records; },
  });
  const seen: HookRequest[] = [];
  const journal = createHookJournal();
  const server = createHookServer({
    log: { info: () => {}, warn: () => {}, error: () => {} } as never,
    onHook: (request) => {
      seen.push(request);
      if (request.journal === true) void journal.append(request.ref, request.body);
      feed.onHook(request);
      request.respond({});
    },
  });
  const url = await server.listen();
  const post = async (token: string, body: Record<string, unknown>) => {
    const response = await fetch(url, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'x-parley-session': ref.sessionId, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    expect(response.status).toBe(200);
  };
  const events = path.join(workPaths(ref.projectPath, ref.workId).events, `${ref.sessionId}.jsonl`);
  return { ref, foreign, feed, server, read, seen, post, events };
}

const forged = (foreign: string) => ({
  hook_event_name: 'UserPromptSubmit', session_id: 'p-1', prompt: 'hi',
  transcript_path: foreign, agent_transcript_path: foreign, cwd: '/', client_type: 'kimi_code_cli',
});

describe('тело хука под общей песочницей: пути из тела хост не читает (задача 12.4)', () => {
  it('контроль: обычная регистрация — лента берёт transcript_path и читает журнал субагента по нему', async () => {
    const w = await world();
    try {
      await w.post(w.server.register(w.ref, null, 'claude'), { ...forged(w.foreign), client_type: undefined });
      const agent = await w.feed.snapshot(w.ref, AGENT);
      expect(agent.items.length).toBeGreaterThan(0);
      expect(w.read).toEqual([path.join(w.foreign.replace(/\.jsonl$/, ''), 'subagents', `agent-${AGENT}.jsonl`)]);
    } finally { await w.server.close(); }
  });

  it('регистрация с журналом: поля путей и client_type убраны до ленты и журнала, файл по transcript_path не открыт', async () => {
    const w = await world();
    try {
      await w.post(w.server.register(w.ref, null, 'claude', undefined, { journal: true }), forged(w.foreign));
      expect(w.seen).toHaveLength(1);
      for (const field of SHARED_SANDBOX_UNTRUSTED_HOOK_FIELDS) expect(w.seen[0]!.body).not.toHaveProperty(field);
      expect(w.seen[0]!.body).toMatchObject({ hook_event_name: 'UserPromptSubmit', prompt: 'hi' });
      await expect(w.feed.snapshot(w.ref, AGENT)).rejects.toBeTruthy();
      expect(w.read).toEqual([]);
      await expect.poll(() => readFile(w.events, 'utf8').catch(() => '')).not.toBe('');
      const line = JSON.parse((await readFile(w.events, 'utf8')).trim()) as Record<string, unknown>;
      expect(line).toMatchObject({ hook_event_name: 'UserPromptSubmit', prompt: 'hi' });
      for (const field of SHARED_SANDBOX_UNTRUSTED_HOOK_FIELDS) expect(line).not.toHaveProperty(field);
      expect(JSON.stringify(line)).not.toContain(w.foreign);
    } finally { await w.server.close(); }
  });
});
