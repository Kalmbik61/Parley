import { describe, expect, it } from 'vitest';
import { classifyAssistantError, parseClaudeLine, parseCodexLine, type AssistantStreamEvent } from './stream.js';

const events = (lines: unknown[], parse: (line: string) => AssistantStreamEvent[]): AssistantStreamEvent[] =>
  lines.flatMap((line) => parse(JSON.stringify(line)));
const text = (list: AssistantStreamEvent[]): string =>
  list.flatMap((event) => (event.type === 'text' ? [event.delta] : [])).join('');

const claudeInit = { type: 'system', subtype: 'init', session_id: 'sess-1' };
const claudeDelta = (text: string) => ({
  type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text } },
});
const claudeTool = (name: string, input: unknown = {}) => ({
  type: 'assistant', message: { content: [{ type: 'tool_use', name: `mcp__parley-assistant__${name}`, input }] },
});
const claudeDone = { type: 'result', subtype: 'success', is_error: false };
const claudeTurn = [
  claudeInit,
  claudeTool('parley_overview'),
  claudeDelta('[[calm]] '),
  claudeDelta('Готово'),
  claudeDone,
];
const codexInit = { type: 'thread.started', thread_id: 'sess-1' };
const codexTool = { type: 'item.started', item: { type: 'mcp_tool_call', tool: 'parley_overview', arguments: '{}' } };
const codexDone = { type: 'turn.completed' };
const codexTurn = [
  codexInit,
  { type: 'turn.started' },
  codexTool,
  { type: 'item.completed', item: { type: 'agent_message', text: '[[calm]] Готово' } },
  codexDone,
];

describe('parseClaudeLine', () => {
  it('ход с инструментом: id сессии, инструмент без префикса, текст, конец', () => {
    const list = events(claudeTurn, parseClaudeLine);
    expect(list[0]).toEqual({ type: 'session', id: 'sess-1' });
    expect(list.some((event) => event.type === 'tool' && event.name === 'parley_overview')).toBe(true);
    expect(text(list)).toBe('[[calm]] Готово');
    expect(list.at(-1)).toEqual({ type: 'done' });
  });
  it('resume: тот же формат', () => {
    const list = events([
      claudeInit,
      claudeTool('parley_overview'),
      claudeDelta('[[calm]] '),
      claudeDelta('Продолжение'),
      claudeDone,
    ], parseClaudeLine);
    expect(list[0]).toEqual(events(claudeTurn, parseClaudeLine)[0]);
    expect(text(list)).toBe('[[calm]] Продолжение');
    expect(list.at(-1)).toEqual({ type: 'done' });
  });
  it('propose_message: аргументы инструмента доходят', () => {
    const tool = events([
      claudeInit,
      claudeTool('propose_message', { text: 'Проверить пример' }),
      claudeDelta('[[calm]] '),
      claudeDelta('Предложено'),
      claudeDone,
    ], parseClaudeLine).find(
      (event): event is Extract<AssistantStreamEvent, { type: 'tool' }> => event.type === 'tool' && event.name === 'propose_message',
    );
    expect(tool?.input).toEqual({ text: 'Проверить пример' });
  });
  it('неверный --resume — ошибка resume', () => {
    expect(events([
      { type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['No conversation found with session ID: sess-1'] },
    ], parseClaudeLine)).toEqual([{ type: 'error', kind: 'resume', message: 'No conversation found with session ID: sess-1' }]);
  });
  it('неверная модель — ошибка, хотя subtype success', () => {
    expect(events([
      claudeInit,
      { type: 'result', subtype: 'success', is_error: true, result: 'Unknown model: example-model' },
    ], parseClaudeLine).at(-1)).toEqual({ type: 'error', kind: 'other', message: 'Unknown model: example-model' });
  });
  it('GLM: метка до инструмента отдельным блоком', () => {
    const list = events([
      claudeInit,
      claudeDelta('[[calm]] '),
      claudeTool('parley_overview'),
      claudeDelta('Готово'),
      claudeDone,
    ], parseClaudeLine);
    const tool = list.findIndex((event) => event.type === 'tool');
    expect(tool).toBeGreaterThan(0);
    expect(text(list.slice(0, tool))).toBe('[[calm]] ');
    expect(list.at(-1)).toEqual({ type: 'done' });
  });
  it('не JSON и чужие события — пусто', () => {
    expect(parseClaudeLine('Reading additional input from stdin...')).toEqual([]);
    expect(parseClaudeLine('{"type":"rate_limit_event"}')).toEqual([]);
  });
  it('429 — лимит', () => {
    expect(parseClaudeLine('{"type":"result","is_error":true,"api_error_status":429,"result":"x"}')).toEqual([
      { type: 'error', kind: 'limit', message: 'x' },
    ]);
  });
});

describe('parseCodexLine', () => {
  it('ход с инструментом: thread_id, инструмент, сообщение целиком, конец', () => {
    const list = events(codexTurn, parseCodexLine);
    expect(list[0]).toEqual({ type: 'session', id: 'sess-1' });
    expect(list.some((event) => event.type === 'tool' && event.name === 'parley_overview')).toBe(true);
    expect(text(list)).toBe('[[calm]] Готово');
    expect(list.at(-1)).toEqual({ type: 'done' });
  });
  it('resume — тот же thread', () => {
    const first = events(codexTurn, parseCodexLine)[0];
    expect(first).toEqual({ type: 'session', id: 'sess-1' });
    const list = events([
      codexInit,
      { type: 'turn.started' },
      codexTool,
      { type: 'item.completed', item: { type: 'agent_message', text: '[[calm]] Продолжение' } },
      codexDone,
    ], parseCodexLine);
    expect(list[0]).toEqual(first);
    expect(list.at(-1)).toEqual({ type: 'done' });
  });
  it('неверная модель — turn.failed', () => {
    expect(events([
      codexInit,
      { type: 'turn.started' },
      { type: 'turn.failed', error: { message: 'Unknown model: example-model' } },
    ], parseCodexLine).at(-1)).toEqual({ type: 'error', kind: 'other', message: 'Unknown model: example-model' });
  });
});

describe('classifyAssistantError', () => {
  it('различает resume, лимит и прочее', () => {
    expect(classifyAssistantError('Error: thread/resume: no rollout found for thread id x')).toBe('resume');
    expect(classifyAssistantError('No conversation found with session ID: x')).toBe('resume');
    expect(classifyAssistantError("You've hit your usage limit")).toBe('limit');
    expect(classifyAssistantError('Something else')).toBe('other');
  });
});
