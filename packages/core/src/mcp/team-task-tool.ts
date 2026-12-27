/**
 * Задача команде по просьбе человека (спецификация движка 2026-12-25, §10, 7.10б.1). Исполняет хост: он же решает, просил ли
 * человек. Start, приёмку и Done инструмент не умеет: это делает только человек.
 */
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import type { McpContext } from './context.js';

export const TEAM_TASK_TOOL: Tool = {
  name: 'give_to_team',
  description: 'When the human asks, give a task to a Flow team: a backlog item by id, or a new one by title and details. The human starts and accepts it. The id of a task a team already has returns its progress.',
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', pattern: '^b-\\d{3,}$' },
      title: { type: 'string', minLength: 1, maxLength: 4096 }, details: { type: 'string', maxLength: 65536 },
    },
    additionalProperties: false,
  },
};

export type TeamTaskRequest = { id: string } | { title: string; details: string };
/**
 * `asked` — команда читает задачу; `already` — задача уже у команды; `exists` — открытая задача с таким названием есть, но не у
 * команды; `suggested` — просьба человека не подтверждена, осталось предложение.
 */
export interface TeamTaskResult { status: 'asked' | 'already' | 'exists' | 'suggested'; id: string; next: string; team?: TeamProgress }
/** Ход команды, как его показывает панель задачи: состояние разбора или запуска, причины остановки, идущий этап и его агент. */
export interface TeamProgress { state: string; reasons: string[]; stage?: string; agent?: string }

export function teamTaskRequest(args: Record<string, unknown>): TeamTaskRequest {
  const { id, title, details = '', ...unknown } = args;
  const [strange] = Object.keys(unknown);
  if (strange !== undefined) throw new Error(`invalid: Unknown argument "${strange}".`);
  if (id !== undefined) {
    if (title !== undefined || args['details'] !== undefined) throw new Error('invalid: give either id or title with details.');
    if (typeof id !== 'string' || !/^b-\d{3,}$/.test(id)) throw new Error('invalid: id must look like b-012.');
    return { id };
  }
  if (typeof title !== 'string' || title.trim() === '' || title.length > 4096) throw new Error('invalid: title must be a non-empty string of at most 4096 characters.');
  if (typeof details !== 'string' || details.length > 65536) throw new Error('invalid: details must be a string of at most 65536 characters.');
  return { title, details };
}

export async function teamTaskTool(context: McpContext, args: Record<string, unknown>, callId: string | undefined): Promise<TeamTaskResult> {
  const request = teamTaskRequest(args);
  // Без хоста нет ни команды, ни ключа вызова, по которому повтор узнаёт свою задачу.
  if (context.teamTask === undefined || callId === undefined) throw new Error('unavailable: this works only through the Parley host. Ask the human to restart this session from Parley.');
  return context.teamTask(request, callId);
}
