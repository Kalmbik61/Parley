import { describe, expect, it } from 'vitest';
import { runUsage, streamAlarm, streamStart, turnLimitHit } from './stream-guard.js';
import type { StreamAlarm } from './stream-guard.js';

function alarms(lines: string[]): { line: number; alarm: StreamAlarm }[] {
  const found: { line: number; alarm: StreamAlarm }[] = [];
  lines.forEach((text, index) => {
    const alarm = streamAlarm('claude', text);
    if (alarm !== null) found.push({ line: index + 1, alarm });
  });
  return found;
}

/** Разобранная строка потока: только поля, на которые смотрят условия тестов. */
interface Event {
  type?: string;
  subtype?: string;
  parent_tool_use_id?: unknown;
  event?: { type?: string; content_block?: { type?: string; name?: string } };
  message: { content: { type?: string; name?: string }[] };
}

/** Первая строка потока, подходящая под условие над разобранной строкой. */
function lineWhere(lines: string[], test: (event: Event) => boolean): string {
  const found = lines.find((text) => test(JSON.parse(text)));
  if (found === undefined) throw new Error('в потоке нет нужной строки');
  return found;
}

const ADMITTED = ['main', 'nested', 'turn-limit'];
const OWN = 'mcp__parley-agent__';

const start = (extra: Record<string, unknown>) => JSON.stringify({ type: 'system', subtype: 'init', ...extra });
const blockStart = (block: Record<string, unknown>) =>
  JSON.stringify({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: block }, parent_tool_use_id: null });
const assistant = (content: unknown[], extra: Record<string, unknown> = {}) =>
  JSON.stringify({ type: 'assistant', message: { role: 'assistant', content }, parent_tool_use_id: null, ...extra });

/** Синтетические потоки: только поля, читаемые сторожем и проверками ниже. */
const init = () => start({ tools: [`${OWN}probe`, `${OWN}finish`], mcp_servers: [{ name: 'parley-agent' }] });
const result = (subtype = 'success') => JSON.stringify({
  type: 'result', subtype, usage: { input_tokens: 10, output_tokens: 5 }, total_cost_usd: 0.01,
});
const delta = JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Готово' } } });
const STREAMS: Record<string, string[]> = {
  main: [
    init(),
    blockStart({ type: 'tool_use', name: `${OWN}probe` }),
    assistant([{ type: 'tool_use', name: `${OWN}probe` }]),
    delta,
    result(),
  ],
  nested: [
    init(),
    blockStart({ type: 'tool_use', name: `${OWN}read_file` }),
    assistant([{ type: 'tool_use', name: `${OWN}read_file` }]),
    delta,
    result(),
  ],
  'turn-limit': [
    init(),
    blockStart({ type: 'tool_use', name: `${OWN}probe` }),
    assistant([{ type: 'tool_use', name: `${OWN}probe` }]),
    delta,
    result('error_max_turns'),
  ],
  control: [
    start({ tools: ['Read', 'Agent', `${OWN}finish`], mcp_servers: [{ name: 'parley-agent' }] }),
    blockStart({ type: 'tool_use', name: 'Read' }),
    assistant([{ type: 'tool_use', name: 'Read' }]),
    JSON.stringify({ type: 'system', subtype: 'task_started' }),
    JSON.stringify({ type: 'user', parent_tool_use_id: 'call-1' }),
    assistant([{ type: 'text', text: 'Ответ' }], { parent_tool_use_id: 'call-1' }),
    JSON.stringify({ type: 'system', subtype: 'status' }),
    delta,
    result(),
  ],
  'nested-control': [
    JSON.stringify({ type: 'system', subtype: 'hook_started', hook_name: 'startup-check' }),
    JSON.stringify({ type: 'system', subtype: 'hook_response', hook_name: 'startup-check' }),
    init(),
    delta,
    result(),
  ],
};

function stream(name: string): string[] {
  const lines = STREAMS[name];
  if (lines === undefined) throw new Error(`нет синтетического потока: ${name}`);
  return lines;
}

describe('сторож потока: допущенные запуски', () => {
  it.each(ADMITTED)('%s: ни одной тревоги', (name) => {
    const lines = stream(name);
    expect(lines.length).toBeGreaterThan(0);
    expect(alarms(lines)).toEqual([]);
  });

  it.each(ADMITTED)('%s: витрина стартового события — только свои инструменты', (name) => {
    const init = JSON.parse(stream(name)[0]!);
    expect(init.tools.length).toBeGreaterThan(0);
    expect(init.tools.every((tool: string) => tool.startsWith(OWN))).toBe(true);
  });

  it.each([...ADMITTED, 'control'])('%s: streamStart истинно ровно на стартовой строке', (name) => {
    const lines = stream(name);
    const starts = lines.flatMap((text, index) => (streamStart('claude', text) ? [index + 1] : []));
    expect(starts).toEqual([1]);
  });
});

describe('сторож потока: контроль со встроенными инструментами', () => {
  const lines = stream('control');

  it('первая тревога — на стартовом событии, с первым чужим именем витрины', () => {
    const init = JSON.parse(lines[0]!);
    const firstForeign = init.tools.find((tool: string) => !tool.startsWith(OWN));
    expect(firstForeign).toBeDefined();
    expect(alarms(lines)[0]).toEqual({ line: 1, alarm: { kind: 'foreign-tool', name: firstForeign } });
  });

  it('все тревоги — foreign-tool, unknown-event сторож для Claude не выдаёт', () => {
    const found = alarms(lines);
    expect(found.length).toBeGreaterThan(1);
    expect(found.every(({ alarm }) => alarm.kind === 'foreign-tool')).toBe(true);
  });

  it('content_block_start с вызовом чужого инструмента', () => {
    const text = lineWhere(lines, (e) => e.type === 'stream_event' && e.event?.type === 'content_block_start' && e.event.content_block?.type === 'tool_use');
    const name = JSON.parse(text).event.content_block.name;
    expect(name.startsWith(OWN)).toBe(false);
    expect(streamAlarm('claude', text)).toEqual({ kind: 'foreign-tool', name });
  });

  it('сообщение assistant с вызовом чужого инструмента', () => {
    const text = lineWhere(
      lines,
      (e) => e.type === 'assistant' && !e.parent_tool_use_id && e.message.content.some((b) => b.type === 'tool_use'),
    );
    const name = (JSON.parse(text) as Event).message.content.find((b) => b.type === 'tool_use')?.name;
    expect(streamAlarm('claude', text)).toEqual({ kind: 'foreign-tool', name });
  });

  it('события субагента: system task_* и строки с parent_tool_use_id', () => {
    const subagent: StreamAlarm = { kind: 'foreign-tool', name: 'subagent' };
    const task = lineWhere(lines, (e) => e.type === 'system' && e.subtype === 'task_started');
    const user = lineWhere(lines, (e) => e.type === 'user' && !!e.parent_tool_use_id);
    const reply = lineWhere(lines, (e) => e.type === 'assistant' && !!e.parent_tool_use_id);
    for (const text of [task, user, reply]) expect(streamAlarm('claude', text)).toEqual(subagent);
  });

  it('служебные строки без вызовов и без субагента тревоги не дают', () => {
    const plain = lineWhere(lines, (e) => e.type === 'system' && e.subtype === 'status');
    const delta = lineWhere(lines, (e) => e.type === 'stream_event' && e.event?.type === 'content_block_delta');
    const result = lineWhere(lines, (e) => e.type === 'result');
    for (const text of [plain, delta, result]) expect(streamAlarm('claude', text)).toBeNull();
  });
});

describe('сторож потока: события хуков', () => {
  const lines = stream('nested-control');

  it('первая тревога — на первой строке, имя из hook_name этой строки', () => {
    const first = JSON.parse(lines[0]!);
    expect(first.subtype.startsWith('hook_')).toBe(true);
    expect(alarms(lines)[0]).toEqual({ line: 1, alarm: { kind: 'foreign-tool', name: `hook:${first.hook_name}` } });
  });

  it('вторая строка (hook_response) тоже даёт тревогу', () => {
    const second = JSON.parse(lines[1]!);
    expect(second.subtype).toBe('hook_response');
    expect(alarms(lines)[1]).toEqual({ line: 2, alarm: { kind: 'foreign-tool', name: `hook:${second.hook_name}` } });
  });

  it('streamStart истинно ровно на стартовой строке потока, строки хуков — не старт', () => {
    const initLine = lines.findIndex((text) => JSON.parse(text).subtype === 'init') + 1;
    expect(initLine).toBeGreaterThan(2);
    const starts = lines.flatMap((text, index) => (streamStart('claude', text) ? [index + 1] : []));
    expect(starts).toEqual([initLine]);
  });

  it('событие хука без hook_name — имя hook', () => {
    expect(streamAlarm('claude', JSON.stringify({ type: 'system', subtype: 'hook_started' }))).toEqual({ kind: 'foreign-tool', name: 'hook' });
    expect(streamAlarm('claude', JSON.stringify({ type: 'system', subtype: 'hook_response', hook_name: '' }))).toEqual({ kind: 'foreign-tool', name: 'hook' });
  });

  it('другой неизвестный подтип system — по-прежнему null', () => {
    expect(streamAlarm('claude', JSON.stringify({ type: 'system', subtype: 'status', hook_name: 'x' }))).toBeNull();
  });
});

describe('сторож потока: чужие вызовы и формы вызовов', () => {
  it('мусор, пустая строка и не объект — null, исключений нет', () => {
    for (const text of ['', 'not json', '{"type":', '[]', 'null', '42', '"text"']) {
      expect(streamAlarm('claude', text)).toBeNull();
      expect(streamStart('claude', text)).toBe(false);
      expect(runUsage('claude', text)).toBeNull();
      expect(turnLimitHit('claude', text)).toBe(false);
    }
  });

  it('незнакомый тип события — null', () => {
    expect(streamAlarm('claude', JSON.stringify({ type: 'future_event', subtype: 'x' }))).toBeNull();
    expect(streamAlarm('claude', JSON.stringify({ type: 'system', subtype: 'future' }))).toBeNull();
  });

  it('вызов инструмента другого сервера MCP — foreign-tool, свой сервер — null', () => {
    const foreignName = 'mcp__other-server__read';
    expect(streamAlarm('claude', blockStart({ type: 'tool_use', name: foreignName }))).toEqual({ kind: 'foreign-tool', name: foreignName });
    expect(streamAlarm('claude', assistant([{ type: 'tool_use', name: foreignName }]))).toEqual({ kind: 'foreign-tool', name: foreignName });
    expect(streamAlarm('claude', blockStart({ type: 'tool_use', name: `${OWN}finish` }))).toBeNull();
    expect(streamAlarm('claude', assistant([{ type: 'text', text: 'hi' }, { type: 'tool_use', name: `${OWN}read_file` }]))).toBeNull();
  });

  it('чужое имя находится среди нескольких блоков сообщения', () => {
    const line = assistant([{ type: 'tool_use', name: `${OWN}finish` }, { type: 'tool_use', name: 'Bash' }]);
    expect(streamAlarm('claude', line)).toEqual({ kind: 'foreign-tool', name: 'Bash' });
  });

  it('любой тип блока, оканчивающийся на tool_use, считается вызовом', () => {
    expect(streamAlarm('claude', blockStart({ type: 'server_tool_use', name: 'web_search' }))).toEqual({ kind: 'foreign-tool', name: 'web_search' });
  });

  it('блоки text и thinking, служебные дельты — null', () => {
    expect(streamAlarm('claude', blockStart({ type: 'text', text: '' }))).toBeNull();
    expect(streamAlarm('claude', blockStart({ type: 'thinking', thinking: '' }))).toBeNull();
    expect(streamAlarm('claude', assistant([{ type: 'text', text: 'Read' }]))).toBeNull();
  });

  it('вызов без читаемого имени (нет поля, пусто, не строка) — тревога, а не тишина', () => {
    const unnamed: StreamAlarm = { kind: 'foreign-tool', name: '(unnamed)' };
    for (const block of [{ type: 'tool_use' }, { type: 'tool_use', name: '' }, { type: 'tool_use', name: 7 }, { type: 'tool_use', name: null }]) {
      expect(streamAlarm('claude', blockStart(block))).toEqual(unnamed);
      expect(streamAlarm('claude', assistant([block]))).toEqual(unnamed);
    }
  });

  it('строка с parent_tool_use_id — субагент; null и пустая строка — нет', () => {
    const subagent: StreamAlarm = { kind: 'foreign-tool', name: 'subagent' };
    expect(streamAlarm('claude', assistant([{ type: 'text', text: 'x' }], { parent_tool_use_id: 'call-1' }))).toEqual(subagent);
    expect(streamAlarm('claude', JSON.stringify({ type: 'user', message: { content: [] }, parent_tool_use_id: 'call-1' }))).toEqual(subagent);
    expect(streamAlarm('claude', JSON.stringify({ type: 'user', message: { content: [] }, parent_tool_use_id: 5 }))).toEqual(subagent);
    expect(streamAlarm('claude', JSON.stringify({ type: 'user', message: { content: [] }, parent_tool_use_id: null }))).toBeNull();
    expect(streamAlarm('claude', JSON.stringify({ type: 'user', message: { content: [] }, parent_tool_use_id: '' }))).toBeNull();
    expect(streamAlarm('claude', JSON.stringify({ type: 'user', message: { content: [] } }))).toBeNull();
  });

  it('system с подтипом task_* — субагент', () => {
    for (const subtype of ['task_started', 'task_progress', 'task_updated', 'task_notification']) {
      expect(streamAlarm('claude', JSON.stringify({ type: 'system', subtype }))).toEqual({ kind: 'foreign-tool', name: 'subagent' });
    }
  });
});

describe('сторож потока: витрина стартового события', () => {
  it('своя витрина — null; одно чужое имя среди своих — тревога с этим именем', () => {
    expect(streamAlarm('claude', start({ tools: [`${OWN}finish`, `${OWN}probe`] }))).toBeNull();
    expect(streamAlarm('claude', start({ tools: [`${OWN}finish`, 'Read', 'Bash'] }))).toEqual({ kind: 'foreign-tool', name: 'Read' });
  });

  it('пустой список инструментов — тревоги нет, но это стартовое событие', () => {
    const line = start({ tools: [] });
    expect(streamAlarm('claude', line)).toBeNull();
    expect(streamStart('claude', line)).toBe(true);
  });

  it('запись списка без имени (не строка, пустая строка, объект) — тревога', () => {
    const unnamed: StreamAlarm = { kind: 'foreign-tool', name: '(unnamed)' };
    for (const entry of [7, '', null, { name: 'Read' }]) {
      expect(streamAlarm('claude', start({ tools: [`${OWN}finish`, entry] }))).toEqual(unnamed);
    }
  });

  it('`tools` есть, но не список — тревога', () => {
    expect(streamAlarm('claude', start({ tools: 'Read' }))).toEqual({ kind: 'foreign-tool', name: '(unnamed)' });
    expect(streamStart('claude', start({ tools: 'Read' }))).toBe(false);
  });

  it('стартовое событие без `tools` — не тревога и не старт: исполнитель, ждущий витрину, не дождётся', () => {
    expect(streamAlarm('claude', start({}))).toBeNull();
    expect(streamStart('claude', start({}))).toBe(false);
  });

  it('streamStart ложно на других строках', () => {
    expect(streamStart('claude', JSON.stringify({ type: 'system', subtype: 'status', tools: [] }))).toBe(false);
    expect(streamStart('claude', JSON.stringify({ type: 'assistant', tools: [] }))).toBe(false);
  });
});

describe('сторож потока: серверы MCP стартового события', () => {
  const ours = { name: 'parley-agent', status: 'connected', source: 'dynamic' };

  it('все четыре примера перечисляют только наш сервер — тревоги от этого правила нет', () => {
    for (const name of [...ADMITTED, 'control']) {
      const init = JSON.parse(stream(name)[0]!);
      expect(init.mcp_servers.map((server: { name: string }) => server.name)).toEqual(['parley-agent']);
    }
  });

  it('чужой сервер рядом с нашим — тревога с его именем', () => {
    const line = start({ tools: [`${OWN}finish`], mcp_servers: [ours, { name: 'github', status: 'connected' }] });
    expect(streamAlarm('claude', line)).toEqual({ kind: 'foreign-tool', name: 'mcp-server:github' });
  });

  it('запись без имени или с именем не строкой — тревога', () => {
    for (const entry of [{ status: 'connected' }, { name: 5 }, { name: null }, 'parley-agent', null]) {
      expect(streamAlarm('claude', start({ tools: [], mcp_servers: [ours, entry] }))).toEqual({ kind: 'foreign-tool', name: 'mcp-server' });
    }
  });

  it('статус нашего сервера не тревога', () => {
    for (const status of ['pending', 'failed', 'needs-auth']) {
      expect(streamAlarm('claude', start({ tools: [], mcp_servers: [{ ...ours, status }] }))).toBeNull();
    }
  });

  it('`mcp_servers` нет или не список — правило молчит, правило витрины действует', () => {
    expect(streamAlarm('claude', start({ tools: [`${OWN}finish`] }))).toBeNull();
    expect(streamAlarm('claude', start({ tools: [`${OWN}finish`], mcp_servers: 'github' }))).toBeNull();
    expect(streamAlarm('claude', start({ tools: ['Read'] }))).toEqual({ kind: 'foreign-tool', name: 'Read' });
  });

  it('правило серверов проверяется после правила витрины', () => {
    const line = start({ tools: ['Read'], mcp_servers: [{ name: 'github' }] });
    expect(streamAlarm('claude', line)).toEqual({ kind: 'foreign-tool', name: 'Read' });
  });

  it('чужой сервер без `tools` в событии всё равно тревога', () => {
    expect(streamAlarm('claude', start({ mcp_servers: [{ name: 'github' }] }))).toEqual({ kind: 'foreign-tool', name: 'mcp-server:github' });
  });
});

describe('расход и предел ходов', () => {
  it.each([...ADMITTED, 'control'])('%s: расход читается из события result', (name) => {
    const lines = stream(name);
    const results = lines.filter((text) => JSON.parse(text).type === 'result');
    expect(results).toHaveLength(1);
    const raw = JSON.parse(results[0]!);
    expect(runUsage('claude', results[0]!)).toEqual({
      inputTokens: raw.usage.input_tokens,
      outputTokens: raw.usage.output_tokens,
      costUsd: raw.total_cost_usd,
    });
    // число не ноль: тест видит разницу между «прочитано» и «пустой объект»
    expect(raw.usage.output_tokens).toBeGreaterThan(0);
    // остальные строки расхода не дают
    expect(lines.filter((text) => runUsage('claude', text) !== null)).toEqual(results);
  });

  it('result без части полей — недостающие null; без всех — null', () => {
    expect(runUsage('claude', JSON.stringify({ type: 'result', total_cost_usd: 0.5 }))).toEqual({ inputTokens: null, outputTokens: null, costUsd: 0.5 });
    expect(runUsage('claude', JSON.stringify({ type: 'result', usage: { output_tokens: 9 } }))).toEqual({ inputTokens: null, outputTokens: 9, costUsd: null });
    expect(runUsage('claude', JSON.stringify({ type: 'result', usage: { input_tokens: 'many' }, total_cost_usd: null }))).toBeNull();
    expect(runUsage('claude', JSON.stringify({ type: 'result' }))).toBeNull();
    expect(runUsage('claude', JSON.stringify({ type: 'assistant', usage: { input_tokens: 1 } }))).toBeNull();
  });

  it('turnLimitHit истинно на завершающей строке потока с пределом ходов и ложно на обычном завершении', () => {
    const limit = stream('turn-limit');
    const hits = limit.flatMap((text, index) => (turnLimitHit('claude', text) ? [index + 1] : []));
    expect(hits).toEqual([limit.length]);
    expect(JSON.parse(limit[limit.length - 1]!).subtype).toBe('error_max_turns');
    for (const name of ['main', 'nested', 'control']) {
      const lines = stream(name);
      expect(lines.some((text) => turnLimitHit('claude', text))).toBe(false);
      expect(JSON.parse(lines[lines.length - 1]!).subtype).toBe('success');
    }
  });

  it('turnLimitHit требует событие result', () => {
    expect(turnLimitHit('claude', JSON.stringify({ type: 'system', subtype: 'error_max_turns' }))).toBe(false);
    expect(turnLimitHit('claude', JSON.stringify({ type: 'result', subtype: 'error_during_execution' }))).toBe(false);
  });
});
