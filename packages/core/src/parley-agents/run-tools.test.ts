import { describe, expect, it } from 'vitest';
import { AGENT_TOOL_GROUPS } from './file.js';
import { AGENT_RUN_MCP_NAME, AGENT_RUN_TOOLS, AGENT_RUN_TOOL_NAMES, runToolNames } from './run-tools.js';

/** Слова сторожа 2 (Global Constraints): тексты могут попасть в аргументы запуска Codex. */
const FORBIDDEN_WORDS = ['never', 'dangerous', 'yolo', 'full-auto', 'danger-full', 'hooks'];

describe('инструменты запуска', () => {
  it('шесть имён в порядке определений, сервер называется parley-agent', () => {
    expect(AGENT_RUN_TOOL_NAMES).toEqual(AGENT_RUN_TOOLS.map((tool) => tool.name));
    expect(AGENT_RUN_TOOL_NAMES).toEqual(['read_file', 'list_files', 'search_files', 'git_log', 'git_show', 'finish']);
    expect(AGENT_RUN_MCP_NAME).toBe('parley-agent');
  });
  it('без групп открыт только finish', () => {
    expect(runToolNames([])).toEqual(['finish']);
  });
  it('каждая группа даёт свои имена, finish остаётся последним', () => {
    expect(runToolNames(['files'])).toEqual(['read_file', 'list_files', 'search_files', 'finish']);
    expect(runToolNames(['git'])).toEqual(['git_log', 'git_show', 'finish']);
    expect(runToolNames(['git', 'files'])).toEqual(AGENT_RUN_TOOL_NAMES);
  });
  it('все группы файла агента покрыты, и каждое имя группы — определённый инструмент', () => {
    const covered = new Set(runToolNames([...AGENT_TOOL_GROUPS]));
    expect([...covered].sort()).toEqual([...AGENT_RUN_TOOL_NAMES].sort());
  });
  it('схемы: границы чисел и обязательные поля', () => {
    const schema = (name: string) => AGENT_RUN_TOOLS.find((tool) => tool.name === name)!.inputSchema as unknown as { properties: Record<string, Record<string, unknown>>; required?: string[]; additionalProperties: boolean };
    expect(schema('read_file').required).toEqual(['path']);
    expect(schema('read_file').properties.offset).toMatchObject({ type: 'integer', minimum: 1 });
    expect(schema('read_file').properties.limit).toMatchObject({ type: 'integer', minimum: 1, maximum: 2000 });
    expect(schema('list_files').required).toBeUndefined();
    expect(schema('list_files').properties.limit).toMatchObject({ minimum: 1, maximum: 500 });
    expect(schema('search_files').required).toEqual(['pattern']);
    expect(schema('search_files').properties.pattern).toMatchObject({ maxLength: 500 });
    expect(schema('search_files').properties.limit).toMatchObject({ minimum: 1, maximum: 200 });
    expect(schema('git_log').properties.limit).toMatchObject({ minimum: 1, maximum: 50 });
    expect(schema('git_log').required).toBeUndefined();
    expect(schema('git_show').required).toEqual(['commit']);
    expect(schema('finish').required).toEqual(['outcome', 'summary']);
    expect(schema('finish').properties.outcome).toMatchObject({ enum: ['done', 'nothing', 'needs_human'] });
    expect(schema('finish').properties.summary).toMatchObject({ maxLength: 2000 });
    expect(AGENT_RUN_TOOLS.every((tool) => (tool.inputSchema as unknown as { additionalProperties: boolean }).additionalProperties === false)).toBe(true);
  });
  it('чтения помечены только для чтения, finish — нет', () => {
    for (const tool of AGENT_RUN_TOOLS) {
      expect(tool.annotations?.readOnlyHint).toBe(tool.name !== 'finish');
    }
  });
  it('описания и схемы по-английски и без слов сторожа Codex', () => {
    const text = JSON.stringify(AGENT_RUN_TOOLS);
    expect(text).not.toMatch(/[Ѐ-ӿ]/);
    for (const word of FORBIDDEN_WORDS) expect(text).not.toContain(word);
  });
});
