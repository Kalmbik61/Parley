/**
 * Поток «читающего» запуска Codex, Kimi и Qwen (этап 13): строка stdout → события хода, вид отказа и расход. Чужой
 * встроенный инструмент здесь не тревога — границу держит песочница. У Kimi расхода и причины отказа в потоке нет:
 * их хост берёт из журнала `wire.jsonl`.
 */

import { classifyAssistantError, parseCodexLine, type AssistantStreamEvent } from '../assistant/stream.js';
import { AGENT_RUN_MCP_NAME } from './run-tools.js';
import type { RunUsage } from './stream-guard.js';

export type AgentReadProvider = 'codex' | 'kimi' | 'qwen';

export interface AgentReadFailure {
  kind: 'limit' | 'sign-in' | 'other';
  message: string;
}

export interface AgentReadLine {
  /** Для `runTurn`: отказ входа там — `other`, его вид — в `failure`. */
  events: AssistantStreamEvent[];
  failure: AgentReadFailure | null;
  usage: RunUsage | null;
}

type Json = Record<string, unknown>;
const record = (value: unknown): Json | null => (typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Json : null);
const str = (value: unknown): string => (typeof value === 'string' ? value : '');
const count = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

function parse(line: string): Json | null {
  try { return record(JSON.parse(line)); } catch { return null; }
}

const OWN_PREFIX = `mcp__${AGENT_RUN_MCP_NAME}__`;
const tool = (name: unknown, input: unknown): AssistantStreamEvent =>
  ({ type: 'tool', name: str(name).replace(OWN_PREFIX, ''), input: record(typeof input === 'string' ? parse(input) : input) ?? {} });
const text = (value: unknown): AssistantStreamEvent[] => (str(value) === '' ? [] : [{ type: 'text', delta: str(value) }]);

function failed(message: string): { events: AssistantStreamEvent[]; failure: AgentReadFailure } {
  // Qwen говорит о пределе подписки своими словами.
  const limit = classifyAssistantError(message) === 'limit' || /used up your (weekly )?credits|quota exhausted/i.test(message);
  const kind = limit ? 'limit' : /\b401\b|unauthorized/i.test(message) ? 'sign-in' : 'other';
  return { events: [{ type: 'error', kind: limit ? 'limit' : 'other', message }], failure: { kind, message } };
}

function usage(value: unknown): RunUsage | null {
  const used = record(value);
  const result = { inputTokens: count(used?.['input_tokens']), outputTokens: count(used?.['output_tokens']), costUsd: null };
  return result.inputTokens === null && result.outputTokens === null ? null : result;
}

const NOTHING: AgentReadLine = { events: [], failure: null, usage: null };

const PARSERS: Readonly<Record<AgentReadProvider, (line: string, event: Json) => AgentReadLine>> = {
  codex(line, event) {
    const events = parseCodexLine(line);
    const error = events.find(item => item.type === 'error');
    if (error !== undefined) return { ...NOTHING, ...failed(error.message) };
    return { ...NOTHING, events, usage: event['type'] === 'turn.completed' ? usage(event['usage']) : null };
  },
  qwen(_line, event) {
    if (event['type'] === 'system' && event['subtype'] === 'init') {
      const id = str(event['session_id']);
      return { ...NOTHING, events: id === '' ? [] : [{ type: 'session', id }] };
    }
    if (event['type'] === 'assistant') {
      const content = list(record(event['message'])?.['content']).map(record);
      return { ...NOTHING, events: content.flatMap(block => (block?.['type'] === 'text' ? text(block['text']) : block?.['type'] === 'tool_use' ? [tool(block['name'], block['input'])] : [])) };
    }
    if (event['type'] !== 'result') return NOTHING;
    if (event['is_error'] !== true) return { ...NOTHING, events: [{ type: 'done' }], usage: usage(event['usage']) };
    const raw = str(record(event['error'])?.['message']) || 'the CLI reported an error';
    return { ...NOTHING, ...failed(/^\[API Error: (.*)\]$/s.exec(raw)?.[1] ?? raw), usage: usage(event['usage']) };
  },
  kimi(_line, event) {
    if (event['role'] === 'assistant') {
      const calls = list(event['tool_calls']).map(call => record(record(call)?.['function']));
      return { ...NOTHING, events: [...text(event['content']), ...calls.flatMap(call => (call === null ? [] : [tool(call['name'], call['arguments'])]))] };
    }
    // Конец хода виден только по приглашению продолжить разговор.
    if (event['role'] !== 'meta' || event['type'] !== 'session.resume_hint') return NOTHING;
    const id = str(event['session_id']);
    return { ...NOTHING, events: [...(id === '' ? [] : [{ type: 'session' as const, id }]), { type: 'done' }] };
  },
};

export function parseAgentReadLine(provider: AgentReadProvider, line: string): AgentReadLine {
  const event = parse(line);
  return event === null ? NOTHING : PARSERS[provider](line, event);
}
