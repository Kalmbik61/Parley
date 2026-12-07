/**
 * Инструменты автономного запуска агента (план агентов, задача 2.1): у модели в таком запуске нет встроенных
 * инструментов, эти шесть — всё, что она может. Определения лежат отдельным списком и не входят в общие
 * инструменты сессий (`mcp/tools.ts`): их размер закреплён отдельным тестом. Исполняет их хост, а не этот пакет.
 */

import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import type { AgentToolGroup } from './file.js';

/** Имя сервера MCP запуска: по нему CLI называет инструменты `mcp__parley-agent__<имя>`. */
export const AGENT_RUN_MCP_NAME = 'parley-agent';

const PATH = { type: 'string', description: 'Path relative to the project root.' };

export const AGENT_RUN_TOOLS: Tool[] = [
  {
    name: 'read_file',
    description: 'Read a tracked text file of the project. Lines come numbered; offset and limit select a window.',
    inputSchema: {
      type: 'object',
      properties: {
        path: PATH,
        offset: { type: 'integer', minimum: 1, description: 'First line to read, from 1.' },
        limit: { type: 'integer', minimum: 1, maximum: 2000, description: 'How many lines to read.' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'list_files',
    description: 'List tracked files of the project, optionally under one folder.',
    inputSchema: {
      type: 'object',
      properties: {
        dir: { type: 'string', description: 'Folder relative to the project root; the whole project by default.' },
        limit: { type: 'integer', minimum: 1, maximum: 500, description: 'How many paths to list.' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'search_files',
    description: 'Search tracked text files with an extended regular expression. Each hit is path:line:text.',
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', maxLength: 500, description: 'Extended regular expression.' },
        path: { type: 'string', description: 'File or folder relative to the project root; the whole project by default.' },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: 'How many hits to return.' },
      },
      required: ['pattern'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'git_log',
    description: 'Recent commits of the project: hash, date, author and subject.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 50, description: 'How many commits to list.' },
        path: { type: 'string', description: 'Only commits that touch this path.' },
        since: { type: 'string', description: 'Only commits after this ISO date, such as 2026-12-01.' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'git_show',
    description: 'One commit with its file summary and patch.',
    inputSchema: {
      type: 'object',
      properties: {
        commit: { type: 'string', description: 'Commit hash, 7 to 40 hex digits.' },
        path: { type: 'string', description: 'Only changes to this path.' },
      },
      required: ['commit'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'finish',
    description: 'End the run with your result. Call it exactly once, last. The summary is all the person will see.',
    inputSchema: {
      type: 'object',
      properties: {
        outcome: { type: 'string', enum: ['done', 'nothing', 'needs_human'], description: 'done: there is something to report. nothing: there was nothing to do. needs_human: you cannot go on without a person.' },
        summary: { type: 'string', maxLength: 2000, description: 'The result, in plain words.' },
      },
      required: ['outcome', 'summary'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
];

export const AGENT_RUN_TOOL_NAMES: readonly string[] = AGENT_RUN_TOOLS.map((tool) => tool.name);

/** Какие инструменты открывает каждая группа файла агента; `finish` в группах нет — он всегда. */
const GROUP_TOOLS: Readonly<Record<AgentToolGroup, readonly string[]>> = {
  files: ['read_file', 'list_files', 'search_files'],
  git: ['git_log', 'git_show'],
};

/** Имена инструментов групп в порядке `AGENT_RUN_TOOLS`; `finish` — всегда, последним. */
export function runToolNames(groups: readonly AgentToolGroup[]): string[] {
  const open = new Set(groups.flatMap((group) => GROUP_TOOLS[group] ?? []));
  return AGENT_RUN_TOOL_NAMES.filter((name) => name === 'finish' || open.has(name));
}
