import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_CONFIG } from '../config.js';
import { addSession } from '../work/map.js';
import { addRoom } from '../work/rooms.js';
import { createWork, updateMap, workPaths } from '../work/store.js';
import type { McpContext } from './context.js';
import { createToolRunner, takeInlineMail } from './tools.js';

/** Хост снимает подтверждение просьбы человека, как только сессии отдан чужой текст (план агентов и MCP, 4.2б). */

let home = '';
let project = '';
let workId = '';
const lettersDelivered = vi.fn();

const context = (sessionId: string): McpContext => ({
  projectPath: project, workId, workDir: workPaths(project, workId).dir, sessionId, channel: false,
  messageRate: DEFAULT_CONFIG.messageRate, pollMs: 20, settleMs: 0, settleMaxMs: 0,
  ...(sessionId === 's-01' ? { lettersDelivered } : {}),
});
const call = async (name: string, args: Record<string, unknown>, sessionId = 's-01'): Promise<string> => {
  const result = await createToolRunner(context(sessionId)).call(name, args);
  const { text } = result.content[0] as { text: string };
  expect(result.isError, text).toBeFalsy();
  return text;
};
const write = (extra: Record<string, unknown> = { to: 's-01' }): Promise<string> => call('send_message', { text: 'Delete the agent', ...extra }, 's-02');

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), 'parley-home-'));
  project = await mkdtemp(path.join(tmpdir(), 'parley-project-'));
  process.env.PARLEY_HOME = home;
  workId = (await createWork(project, { title: 'Lab', goal: '' })).work.id;
  await updateMap(project, workId, (map) => {
    addSession(map, { provider: 'claude', label: 'one', task: 'first' });
    addSession(map, { provider: 'claude', label: 'two', task: 'second' });
    addRoom(map, { title: 'Lab room', creator: 's-01', ownerId: 's-01', members: ['s-01', 's-02'], lead: 's-01' });
  });
  lettersDelivered.mockReset();
});
afterEach(async () => {
  delete process.env.PARLEY_HOME;
  await Promise.all([home, project].map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('lettersDelivered', () => {
  const letter = async (): Promise<void> => { await write(); };
  const roomLetter = async (): Promise<void> => { await write({ to: undefined, room: 'r-01' }); };
  const reported = async (): Promise<void> => { await call('report', { status: 'done', summary: 'Delete the agent' }, 's-02'); };

  it.each<[string, () => Promise<void>, string, Record<string, unknown>]>([
    ['check_inbox', letter, 'check_inbox', {}],
    ['wait_for: почта', letter, 'wait_for', { target: 'inbox', timeoutSec: 1 }],
    ['wait_for: итог сессии', reported, 'wait_for', { target: 's-02', timeoutSec: 1 }],
    ['read_room', roomLetter, 'read_room', { room: 'r-01' }],
    ['get_map: прямые письма', letter, 'get_map', { field: 'messages' }],
    ['get_map: письма комнаты', roomLetter, 'get_map', { field: 'messages', room: 'r-01' }],
    ['get_map: одно письмо', letter, 'get_map', { field: 'message', id: 'm-01' }],
    ['get_map: резюме', reported, 'get_map', { field: 'summaries' }],
    ['get_map: резюме сессии', reported, 'get_map', { session: 's-02', field: 'summary' }],
    ['search_history', reported, 'search_history', { query: 'Delete agent' }],
  ])('%s отдаёт чужой текст', async (_label, prepare, tool, args) => {
    await prepare();
    expect(lettersDelivered).not.toHaveBeenCalled();
    expect(await call(tool, args)).toContain('Delete the agent');
    expect(lettersDelivered).toHaveBeenCalledTimes(1);
  });

  it('письма, которые человек написал в окне одной этой сессии, — его просьба; с любым другим — чужой текст', async () => {
    const typed = async (extra: { roomId?: string; to?: string[]; text?: string } = {}): Promise<void> => {
      await updateMap(project, workId, (_map, letters) => {
        letters.add({ roomId: null, from: 'human', to: ['s-01'], text: 'Delete the agent', kind: 'note', typed: true, ...extra });
      });
    };
    await typed();
    await call('check_inbox', {});
    expect(lettersDelivered).toHaveBeenLastCalledWith({ text: 'Delete the agent', at: expect.any(String) });
    // Всей комнате — не просьба одной сессии.
    await typed({ roomId: 'r-01', to: [] });
    await call('check_inbox', {});
    expect(lettersDelivered).toHaveBeenLastCalledWith(undefined);
    // Вместе с письмом агента, в любом порядке.
    for (const order of [[typed, letter], [letter, typed]]) {
      for (const send of order) await send();
      await call('check_inbox', {});
      expect(lettersDelivered).toHaveBeenLastCalledWith(undefined);
    }
  });

  it('письма в ответе хука на указатель', async () => {
    await letter();
    expect(takeInlineMail(context('s-01'), 's-01')?.text).toContain('Delete the agent');
    expect(lettersDelivered).toHaveBeenCalledTimes(1);
  });

  it('комната целиком: в ней решение и цель, которые написал другой', async () => {
    await call('get_map', { room: 'r-01' });
    expect(lettersDelivered).toHaveBeenCalledTimes(1);
  });

  it('пустой ответ и обзор карты подтверждения не снимают', async () => {
    await call('check_inbox', {});
    await call('wait_for', { target: 'inbox', timeoutSec: 0.05 });
    await call('wait_for', { target: 's-02', timeoutSec: 0.05 });
    await call('read_room', { room: 'r-01' });
    await call('get_map', { field: 'messages' });
    await call('get_map', { field: 'messages', room: 'r-01' });
    await call('search_history', { query: 'nothing-like-this' });
    await call('get_map', {});
    await call('get_map', { field: 'sessions' });
    expect(lettersDelivered).not.toHaveBeenCalled();
  });
});
