import { describe, expect, it } from 'vitest';
import { parseAgentReadLine, type AgentReadProvider } from './reads-stream.js';

const read = (provider: AgentReadProvider, value: unknown) => parseAgentReadLine(provider, typeof value === 'string' ? value : JSON.stringify(value));
const empty = { events: [], failure: null, usage: null };

describe('поток запуска чтения', () => {
  it.each(['codex', 'kimi', 'qwen'] as const)('%s: не JSON и незнакомое — пусто', (provider) => {
    for (const line of ['', 'Retrying in 60s', '[1]', '{"type":"other"}', '{broken']) expect(read(provider, line)).toEqual(empty);
  });

  it('codex: вызов, текст, конец хода с расходом; error в item — предупреждение, не отказ', () => {
    expect(read('codex', { type: 'item.started', item: { type: 'mcp_tool_call', server: 'parley-agent', tool: 'finish', arguments: { outcome: 'done' } } }).events)
      .toEqual([{ type: 'tool', name: 'finish', input: { outcome: 'done' } }]);
    expect(read('codex', { type: 'item.completed', item: { type: 'agent_message', text: 'Done.' } }).events).toEqual([{ type: 'text', delta: 'Done.' }]);
    expect(read('codex', { type: 'item.completed', item: { type: 'error', message: 'deprecated key' } })).toEqual(empty);
    expect(read('codex', { type: 'turn.completed', usage: { input_tokens: 200, cached_input_tokens: 0, output_tokens: 20 } }))
      .toEqual({ events: [{ type: 'done' }], failure: null, usage: { inputTokens: 200, outputTokens: 20, costUsd: null } });
  });

  it.each([
    ['You’ve hit your usage limit. Try again at 10:00 PM.', 'limit', 'limit'],
    ['workspace routing discovery unauthorized (401)', 'sign-in', 'other'],
    ['stream disconnected before completion', 'other', 'other'],
  ] as const)('codex: turn.failed «%s» — %s', (message, kind, eventKind) => {
    const line = read('codex', { type: 'turn.failed', error: { message } });
    expect(line.failure).toEqual({ kind, message });
    expect(line.events).toEqual([{ type: 'error', kind: eventKind, message }]);
  });

  it('qwen: разговор, текст, вызов без префикса сервера, конец хода с расходом', () => {
    expect(read('qwen', { type: 'system', subtype: 'init', session_id: 'abc', tools: [] }).events).toEqual([{ type: 'session', id: 'abc' }]);
    expect(read('qwen', { type: 'assistant', message: { content: [
      { type: 'text', text: 'Looking.' }, { type: 'tool_use', name: 'mcp__parley-agent__finish', input: { outcome: 'done' } },
    ] } }).events).toEqual([{ type: 'text', delta: 'Looking.' }, { type: 'tool', name: 'finish', input: { outcome: 'done' } }]);
    expect(read('qwen', { type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 200, output_tokens: 20 } }))
      .toEqual({ events: [{ type: 'done' }], failure: null, usage: { inputTokens: 200, outputTokens: 20, costUsd: null } });
    expect(read('qwen', { type: 'system', subtype: 'retry', data: { attempt: 1 } })).toEqual(empty);
  });

  it.each([
    ["[API Error: You've used up your weekly credits. Your credits are expected to reset in 2 hours.]", 'limit'],
    ['[API Error: Quota exhausted: monthly]', 'limit'],
    ['[API Error: 401 invalid access token]', 'sign-in'],
    ['[API Error: fake no access]', 'other'],
  ] as const)('qwen: result с ошибкой «%s» — %s, без обёртки', (raw, kind) => {
    const message = raw.slice('[API Error: '.length, -1);
    expect(read('qwen', { type: 'result', subtype: 'error_during_execution', is_error: true, error: { message: raw } }).failure).toEqual({ kind, message });
  });

  it('kimi: текст, вызов с аргументами-строкой, конец по resume_hint; расхода и отказов в потоке нет', () => {
    expect(read('kimi', { role: 'assistant', content: 'Done.' }).events).toEqual([{ type: 'text', delta: 'Done.' }]);
    expect(read('kimi', { role: 'assistant', tool_calls: [{ type: 'function', id: 'c1', function: { name: 'mcp__parley-agent__finish', arguments: '{"outcome":"done"}' } }] }).events)
      .toEqual([{ type: 'tool', name: 'finish', input: { outcome: 'done' } }]);
    expect(read('kimi', { role: 'meta', type: 'session.resume_hint', session_id: 'session_1' }))
      .toEqual({ ...empty, events: [{ type: 'session', id: 'session_1' }, { type: 'done' }] });
    for (const line of [{ role: 'tool', tool_call_id: 'c1', content: 'x' }, { role: 'meta', type: 'system.version', version: '2.8.1' }]) {
      expect(read('kimi', line)).toEqual(empty);
    }
  });
});
