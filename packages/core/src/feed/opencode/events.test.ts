import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { activityOf } from '../../work/activity.js';
import { eventRecordOf } from '../../work/events.js';
import { emptyOpencodeBridgeState, mapOpencodeEvent, type OpencodeBridgeState, type OpencodeJournalRecord, type OpencodeUsageFact } from './events.js';

const dir = join(dirname(fileURLToPath(import.meta.url)), '__fixtures__');
const lines = (name: string): unknown[] => readFileSync(join(dir, name), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as unknown);
const SID = 'ses_demo00000001';

function run(events: unknown[]): { records: OpencodeJournalRecord[]; usage: OpencodeUsageFact[]; state: OpencodeBridgeState } {
  let state = emptyOpencodeBridgeState();
  const records: OpencodeJournalRecord[] = [];
  const usage: OpencodeUsageFact[] = [];
  for (const event of events) {
    const mapped = mapOpencodeEvent(event, SID, state);
    state = mapped.state;
    records.push(...mapped.records);
    if (mapped.usage !== null) usage.push(mapped.usage);
  }
  return { records, usage, state };
}

describe('opencode events: turn fixture', () => {
  const { records, usage, state } = run(lines('events-turn.jsonl'));

  it('maps the lifecycle to hook records', () => {
    expect(records.map((r) => r.hook_event_name)).toEqual(['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop']);
    expect(records[0]).toMatchObject({ session_id: SID, source: 'startup', timestamp: '2026-11-12T10:08:39.052Z' });
    expect(records[1]).toMatchObject({ prompt: 'MCPCALL please' });
  });

  it('names the tool from input.started and gives a short detail', () => {
    expect(records[2]).toMatchObject({ tool_name: 'execute', tool_use_id: 'call_1', detail: 'parley.ping' });
    expect(records[3]).toMatchObject({ tool_name: 'execute', tool_use_id: 'call_1' });
    expect(state.toolNames).toEqual({});
  });

  it('gives usage as a fact, not a record', () => {
    expect(usage).toEqual([
      { sessionId: SID, at: '2026-11-12T10:09:24.100Z', inputTokens: 11, outputTokens: 7, reasoningTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4, cost: 0.5 },
    ]);
  });
});

describe('opencode events: more fixture', () => {
  const { records } = run(lines('events-more.jsonl'));

  it('maps permission, failure (also a throwing execute that reports success) and stops; ignores other sessions and non-user inbox items', () => {
    expect(records.map((r) => r.hook_event_name)).toEqual(['Notification', 'PostToolUseFailure', 'PostToolUseFailure', 'Stop', 'StopFailure']);
    expect(records[0]).toMatchObject({ notification_type: 'permission_prompt', message: 'shell' });
    expect(records[1]).toMatchObject({ tool_name: 'write', error: 'Invalid arguments for tool write' });
    expect(records[2]).toMatchObject({ tool_name: 'execute', tool_use_id: 'call_5', error: 'Error: boom from execute' });
    expect(records[3]).toMatchObject({ interrupted: true, reason: 'shutdown' });
    expect(records[4]).toMatchObject({ error: 'provider.invalid-request', error_details: 'mock model failure' });
  });
});

describe('opencode events: robustness', () => {
  it.each([null, 'x', {}, { type: 'session.created' }, { type: 'session.created', created: 'x', data: { sessionID: SID } }])('ignores %j', (raw) => {
    expect(mapOpencodeEvent(raw, SID, emptyOpencodeBridgeState()).records).toEqual([]);
  });
  it('is pure: the same event twice gives equal results and the input state is untouched', () => {
    const state = emptyOpencodeBridgeState();
    const ev = lines('events-turn.jsonl')[5];
    expect(mapOpencodeEvent(ev, SID, state)).toEqual(mapOpencodeEvent(ev, SID, state));
    expect(state.toolNames).toEqual({});
  });
});

describe('opencode events: synthetic lifecycle', () => {
  const event = (type: string, data: Record<string, unknown> = {}) =>
    ({ type, created: Date.parse('2030-01-01T00:00:00.000Z'), data: { sessionID: SID, ...data } });

  it('maps the full turn: start, prompt, tools with names, permission, stop; usage as facts', () => {
    const { records, usage, state } = run([
      event('session.created'),
      event('session.inbox.enqueued', { item: { type: 'user', payload: { text: 'Check tools' } } }),
      ...['shell', 'execute'].flatMap((name, i) => [
        event('session.tool.input.started', { id: `call-${i}`, name }),
        event('session.tool.called', { id: `call-${i}`, input: { code: 'test' } }),
        event('permission.asked', { action: name }),
        event('session.tool.success', { id: `call-${i}` }),
      ]),
      event('session.usage.updated', { tokens: { input: 10, output: 5 }, cost: 0.1 }),
      event('session.execution.succeeded'),
    ]);
    expect(records.map((r) => r.hook_event_name)).toEqual([
      'SessionStart', 'UserPromptSubmit', 'PreToolUse', 'Notification', 'PostToolUse',
      'PreToolUse', 'Notification', 'PostToolUse', 'Stop',
    ]);
    expect(records.filter((r) => r.hook_event_name === 'PreToolUse').map((r) => r.tool_name)).toEqual(['shell', 'execute']);
    expect(records.filter((r) => r.hook_event_name === 'PostToolUse').map((r) => r.tool_name)).toEqual(['shell', 'execute']);
    expect(usage).toEqual([{ sessionId: SID, at: '2030-01-01T00:00:00.000Z', inputTokens: 10, outputTokens: 5, reasoningTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cost: 0.1 }]);
    expect(state.toolNames).toEqual({});
  });

  it('maps the failed path to StopFailure, ignoring other sessions and intermediate step failures', () => {
    const { records } = run([
      event('session.execution.failed', { sessionID: 'sess-other', error: { type: 'foreign' } }),
      event('session.step.failed', { error: { type: 'provider.invalid-request' } }),
      event('session.execution.failed', { error: { type: 'provider.invalid-request', message: 'Test model failure' } }),
    ]);
    expect(records).toEqual([expect.objectContaining({ hook_event_name: 'StopFailure', error: 'provider.invalid-request', error_details: 'Test model failure' })]);
  });
});

describe('opencode: лимит вендора', () => {
  // Ошибка бесплатного тарифа, как её отдал OpenCode 2.4.6 (без тела ответа).
  const error = { type: 'provider.free-limit', message: 'Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going, or switch models.', status: 429, retryAfterMs: 3622000 };
  const failed = (value: unknown) => run([{ type: 'session.execution.failed', created: 1798294516614, data: { sessionID: SID, error: value } }]).records[0]!;

  it('429 — это ожидание лимита с текстом вендора и неизвестным сроком, а не сбой хода', () => {
    const record = failed(error);
    expect(record).toMatchObject({ hook_event_name: 'StopFailure', error: 'rate_limit', error_details: error.message });
    const activity = activityOf({ events: [eventRecordOf(record, record.timestamp)!], now: Date.parse(record.timestamp) });
    expect(activity.need).toMatchObject({ kind: 'limit', detail: error.message, resetsAt: null });
    expect(activity.failure).toBeUndefined();
  });

  it('прочая ошибка остаётся собой', () => {
    expect(failed({ type: 'provider.api', message: 'Bad gateway', status: 502 })).toMatchObject({ error: 'provider.api' });
  });
});
