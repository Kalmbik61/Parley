/**
 * Инструменты этапа флоу: сдача и вопрос человеку (спецификация движка 2026-12-25, §5.5; модели задач, §8). Видит их
 * только сессия этапа, а исполняет хост: он знает, чья это попытка. Здесь — описания и форма аргументов.
 */
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import type { WorkSession } from '../work/types.js';
import type { McpContext } from './context.js';

const id = { type: 'string', minLength: 1, maxLength: 128 };
const text = { type: 'string', minLength: 1 };
const strings = { type: 'array', items: text, maxItems: 100 };
const annotations = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };

export const FLOW_TOOLS: Tool[] = [
  {
    name: 'task_submit',
    description: 'Hand in your stage. Your task says what goes in output and checks. An error lists what to fix. Once accepted, end your turn; if the answer is lost, repeat the call with the same commandId.',
    annotations,
    inputSchema: {
      type: 'object',
      properties: {
        taskId: id, attemptId: id,
        commandId: { ...id, description: 'The one your task gives for the hand-in.' },
        criteriaVersion: { type: 'integer', minimum: 1 },
        summary: text,
        artifacts: { ...strings, description: 'Paths of files inside your folder.' },
        checks: {
          type: 'array',
          items: {
            type: 'object',
            properties: { criterionId: text, verdict: { type: 'string', enum: ['pass', 'fail', 'not-checked'] }, expected: text, actual: text, reason: text, evidence: text },
            required: ['criterionId', 'verdict'],
          },
        },
        output: { type: 'object' },
      },
      required: ['taskId', 'attemptId', 'commandId', 'criteriaVersion', 'summary', 'artifacts'],
      additionalProperties: false,
    },
  },
  {
    name: 'task_ask',
    description: 'Ask the person when you cannot go on without them, then end your turn: the answer comes back to you.',
    annotations,
    inputSchema: {
      type: 'object',
      properties: { taskId: id, attemptId: id, commandId: { ...id, description: 'From the task' }, text, options: { ...strings, maxItems: 10 }, approval: { type: 'boolean' } },
      required: ['taskId', 'attemptId', 'commandId', 'text'],
      additionalProperties: false,
    },
  },
];
const FLOW_TOOL_NAMES = new Set(FLOW_TOOLS.map(({ name }) => name));
export const isFlowTool = (name: string): boolean => FLOW_TOOL_NAMES.has(name);
export const mayUseFlowTools = (session: Pick<WorkSession, 'flowAttempt'> | undefined): boolean => session?.flowAttempt !== undefined;

interface Subject { taskId: string; attemptId: string; commandId: string }
export type FlowToolRequest =
  | Subject & { tool: 'task_submit'; criteriaVersion: number; summary: string; artifacts: string[]; checks?: unknown; output?: unknown }
  | Subject & { tool: 'task_ask'; text: string; options?: string[]; approval?: boolean };

/** Аргументы этапа. Все ошибки разом: их исправляет та же сессия. Содержание `output` и `checks` проверит сдача. */
export function flowToolRequest(tool: string, args: Record<string, unknown>): FlowToolRequest {
  const errors: string[] = [];
  const good = (value: unknown, max: number): boolean => typeof value === 'string' && value.trim() !== '' && value.length <= max && !value.includes('\0');
  const lists = (key: string, max: number): void => {
    const value = args[key];
    if (!Array.isArray(value) || value.length > max || !value.every((one) => good(one, 65536))) errors.push(`${key} must be a list of at most ${max} non-empty strings.`);
  };
  for (const key of ['taskId', 'attemptId', 'commandId']) if (!good(args[key], 128)) errors.push(`${key} must be a string of 1 to 128 characters.`);
  const body = tool === 'task_submit' ? 'summary' : 'text';
  if (!good(args[body], 65536)) errors.push(`${body} must be a non-empty string of at most 65536 characters.`);
  if (tool === 'task_submit') {
    if (!Number.isSafeInteger(args['criteriaVersion'])) errors.push('criteriaVersion must be the number from your task.');
    lists('artifacts', 100);
  } else {
    if (args['options'] !== undefined) lists('options', 10);
    if (args['approval'] !== undefined && typeof args['approval'] !== 'boolean') errors.push('approval must be true or false.');
  }
  const known = Object.keys(FLOW_TOOLS.find(({ name }) => name === tool)!.inputSchema.properties!);
  for (const key of Object.keys(args)) if (!known.includes(key)) errors.push(`Unknown argument "${key}".`);
  if (errors.length > 0) throw new Error(`invalid: ${errors.join(' ')}`);
  return { ...args, tool } as unknown as FlowToolRequest;
}

export async function flowTool(context: McpContext, session: Pick<WorkSession, 'flowAttempt'> | undefined, name: string, args: Record<string, unknown>): Promise<unknown> {
  if (!mayUseFlowTools(session)) throw new Error('forbidden: only the session of a flow stage may use this tool.');
  // Местный исполнитель (нет канала, хост прежней сборки) попытку не проверит и файлы не сохранит.
  if (context.flow === undefined) throw new Error('unavailable: this works only through the Parley host. Ask the person to restart Parley.');
  return context.flow(flowToolRequest(name, args));
}
