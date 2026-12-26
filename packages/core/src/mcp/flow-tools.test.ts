/** Инструменты этапа флоу (7.3д): кому видны, что уходит хосту и чем остаётся `report` такой сессии. */
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { addSession, transitionSession } from '../work/map.js';
import { createWork, readMap, updateMap, workPaths } from '../work/store.js';
import type { McpContext } from './context.js';
import { FLOW_TOOLS } from './flow-tools.js';
import { STALE_AGENT, createToolRunner } from './tools.js';

let root = '';
let project = '';
let workId = '';
const [FLOW, USUAL] = ['s-01', 's-02'];
const ids = { taskId: 't-1', attemptId: 'a-1', commandId: 'k-1' };
const submit = { ...ids, criteriaVersion: 2, summary: 'Done', artifacts: ['out/report.md'] };

const flow = vi.fn(async (): Promise<unknown> => ({ resultId: 'a-1' }));
const runner = (sessionId: string, extra: Partial<McpContext> = { flow }) =>
  createToolRunner({ projectPath: project, workId, workDir: workPaths(project, workId).dir, sessionId, channel: false, ...extra });
async function call(name: string, args: Record<string, unknown>, sessionId = FLOW!, extra?: Partial<McpContext>): Promise<{ text: string; failed: boolean }> {
  const result = await runner(sessionId, extra).call(name, args, undefined);
  return { text: (result.content[0] as { text: string }).text, failed: result.isError === true };
}

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'parley-flow-tools-'));
  vi.stubEnv('PARLEY_HOME', path.join(root, 'home'));
  project = path.join(root, 'project');
  await mkdir(project);
  flow.mockClear();
  workId = (await createWork(project, { title: 'Flow' })).work.id;
  await updateMap(project, workId, (map) => {
    transitionSession(map, addSession(map, { provider: 'claude', label: 'stage', task: '', origin: 'flow', flowAttempt: 'a-1' }).id, 'active');
    transitionSession(map, addSession(map, { provider: 'claude', label: 'usual', task: '' }).id, 'active');
  });
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

describe('инструменты этапа', () => {
  it('видит и зовёт их только сессия этапа', async () => {
    const names = async (sessionId: string) => (await runner(sessionId).list()).map(({ name }) => name).filter((name) => name.startsWith('task_'));
    expect(await names(FLOW!)).toEqual(['task_submit', 'task_ask']);
    expect(await names(USUAL!)).toEqual([]);
    for (const [name, args] of [['task_submit', submit], ['task_ask', { ...ids, text: 'Which?' }]] as const) {
      expect(await call(name, args, USUAL)).toEqual({ failed: true, text: expect.stringMatching(/^forbidden/) });
    }
    expect(flow).not.toHaveBeenCalled();
    expect(FLOW_TOOLS.map(({ annotations }) => annotations)).toEqual(Array(2).fill({ readOnlyHint: false, destructiveHint: false, openWorldHint: false }));
  });

  it('задачу команде ставит обычная сессия: до хоста доходят запрос и ключ вызова', async () => {
    const teamTask = vi.fn(async () => ({ status: 'asked' as const, id: 'b-001', next: '' }));
    const result = await runner(USUAL!, { teamTask }).call('give_to_team', { title: 'Blue button' }, undefined, undefined, 'call-1');
    expect(result.isError).not.toBe(true);
    expect(teamTask).toHaveBeenCalledWith({ title: 'Blue button', details: '' }, 'call-1');
  });

  it('хост получает аргументы как есть, а его отказ агент читает словами', async () => {
    const output = { verdict: 'approved', notes: [] };
    expect(JSON.parse((await call('task_submit', { ...submit, output })).text)).toEqual({ resultId: 'a-1' });
    expect(flow).toHaveBeenLastCalledWith({ tool: 'task_submit', ...submit, output });
    await call('task_ask', { ...ids, text: 'Which?', options: ['a', 'b'] });
    expect(flow).toHaveBeenLastCalledWith({ tool: 'task_ask', ...ids, text: 'Which?', options: ['a', 'b'] });
    flow.mockRejectedValueOnce(new Error('stale_attempt: over'));
    expect(await call('task_submit', submit)).toEqual({ failed: true, text: 'stale_attempt: over' });
  });

  it('неверная форма — все ошибки разом, до хоста она не доходит', async () => {
    const wrong = await call('task_submit', { taskId: '', attemptId: 'a-1', commandId: 'k'.repeat(129), criteriaVersion: '2', summary: ' ', artifacts: ['a', 1], actor: 's-02' });
    expect(wrong.failed).toBe(true);
    for (const field of ['invalid: taskId', 'commandId', 'criteriaVersion', 'summary', 'artifacts', 'Unknown argument "actor"']) expect(wrong.text).toContain(field);
    expect((await call('task_ask', { ...ids, text: 'a\0b', options: Array(11).fill('x') })).text).toMatch(/text must.*options must/);
    expect(flow).not.toHaveBeenCalled();
  });

  it('без хоста и из процесса прежнего агента не работает', async () => {
    expect((await call('task_submit', submit, FLOW, {})).text).toMatch(/^unavailable/);
    await updateMap(project, workId, (map) => { map.sessions[0]!.agentRevision = 'next'; });
    expect((await call('task_submit', submit)).text).toBe(STALE_AGENT);
    expect(flow).not.toHaveBeenCalled();
  });

  it('report этапа — только заметка, у обычной сессии он сдаёт итог', async () => {
    const report = { status: 'done', summary: 'All good', artifacts: [], backlog: ['b-001'] };
    const answer = JSON.parse((await call('report', report)).text) as { next: string; backlog?: unknown };
    expect(answer.next).toContain('task_submit');
    expect(answer.backlog).toBeUndefined();
    await call('report', { status: 'done', summary: 'All good' }, USUAL);
    const sessions = (await readMap(project, workId)).sessions;
    expect(sessions.map(({ result, summary }) => ({ result, summary }))).toEqual([{ result: null, summary: 'All good' }, { result: 'done', summary: 'All good' }]);
  });
});
