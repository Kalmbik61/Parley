/** Задача команде (7.10б.1): что принимает инструмент и что уходит хосту. Решения хоста — `host/src/flow/team-task.test.ts`. */
import { expect, it, vi } from 'vitest';
import type { McpContext } from './context.js';
import { TEAM_TASK_TOOL, teamTaskTool, type TeamTaskResult } from './team-task-tool.js';

const teamTask = vi.fn(async (): Promise<TeamTaskResult> => ({ status: 'asked', id: 'b-001', next: '' }));
const context = { teamTask } as unknown as McpContext;

it('карточка по номеру или новая: хост получает запрос и ключ вызова', async () => {
  await teamTaskTool(context, { id: 'b-012' }, 'call-1');
  expect(teamTask).toHaveBeenLastCalledWith({ id: 'b-012' }, 'call-1');
  await teamTaskTool(context, { title: 'Blue button' }, 'call-2');
  expect(teamTask).toHaveBeenLastCalledWith({ title: 'Blue button', details: '' }, 'call-2');
});

it('Start, приёмку и Done попросить нельзя: таких полей нет', async () => {
  teamTask.mockClear();
  expect(Object.keys(TEAM_TASK_TOOL.inputSchema.properties!)).toEqual(['id', 'title', 'details']);
  for (const extra of [{ start: true }, { accept: true }, { column: 'done' }, { apply: 'execute' }]) {
    await expect(teamTaskTool(context, { id: 'b-012', ...extra }, 'call')).rejects.toThrow(/Unknown argument/);
  }
  for (const wrong of [{}, { id: '12' }, { id: 'b-012', title: 'Both' }, { id: 'b-012', details: '' }, { title: ' ' }, { title: 'x'.repeat(4097) }, { title: 'x', details: 1 }]) {
    await expect(teamTaskTool(context, wrong, 'call')).rejects.toThrow(/^invalid: /);
  }
  expect(teamTask).not.toHaveBeenCalled();
});

it('без хоста или ключа вызова ничего не пишет', async () => {
  await expect(teamTaskTool({} as McpContext, { id: 'b-012' }, 'call')).rejects.toThrow(/^unavailable: /);
  await expect(teamTaskTool(context, { id: 'b-012' }, undefined)).rejects.toThrow(/^unavailable: /);
  expect(teamTask).not.toHaveBeenCalled();
});
