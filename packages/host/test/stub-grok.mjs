#!/usr/bin/env node
// Deterministic ACP peer for Desktop E2E. Envelopes mirror tools/grok-mock-lab/fixtures.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { clearInterval, clearTimeout, setInterval, setTimeout } from 'node:timers';

const args = process.argv.slice(2);
const profile = process.env.GROK_HOME;
const stateFile = id => {
  if (!profile || !/^[a-f0-9-]{36}$/i.test(id)) throw new Error('Missing or invalid fixture conversation');
  return path.join(profile, `e2e-${id}.json`);
};

const flagValue = (flag) => {
  const index = args.indexOf(flag);
  return index === -1 ? undefined : args[index + 1];
};

if (args.includes('--version') || args[0] === 'version') {
  console.log('grok 1.0.97 (945b2101f8a1)');
  process.exit(0);
}
if (args.join(' ') === '--no-auto-update inspect --json') {
  // Same documented discovery seam as Grok's Claude-compatible MCP config.
  const configPath = path.join(process.env.HOME, '.claude.json');
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  const mcpServers = Object.entries(config.mcpServers).map(([name, server]) => ({
    name, target: server.command, transport: 'stdio', vendor: 'claude', compatibilityStatus: 'enabled',
    source: { type: 'claudeJson', path: configPath },
  }));
  console.log(JSON.stringify({ mcpServers }));
  process.exit(0);
}
const leaderSocket = flagValue('--leader-socket');
const sessionFlag = args.includes('--session-id') ? '--session-id' : args.includes('--resume') ? '--resume' : undefined;
if (leaderSocket && sessionFlag && !args.includes('agent')) {
  writeFileSync(leaderSocket, '');
  const id = flagValue(sessionFlag);
  const file = stateFile(id);
  const seen = new Set();
  const replyOf = (turn) => (turn.updates ?? []).map(item => {
    const content = item.update?.content;
    return content?.type === 'text' && typeof content.text === 'string' ? content.text : '';
  }).join('');
  const mirror = () => {
    if (!existsSync(file)) return;
    let thread;
    try { thread = JSON.parse(readFileSync(file, 'utf8')); } catch { return; }
    for (const turn of thread.history ?? []) {
      if (seen.has(turn.promptId)) continue;
      seen.add(turn.promptId);
      if (String(turn.promptId).startsWith('fixture-native-')) continue;
      console.log(String(turn.prompt ?? ''));
      const reply = replyOf(turn);
      if (reply) console.log(reply);
    }
  };
  const timer = setInterval(mirror, 40);
  timer.unref?.();
  console.log('Grok fixture Terminal ready');
  createInterface({ input: process.stdin }).on('line', prompt => {
    if (prompt.trim() === '/exit') {
      clearInterval(timer);
      process.exit(0);
    }
    if (!prompt.trim() || !existsSync(file)) return;
    const thread = JSON.parse(readFileSync(file, 'utf8'));
    const promptId = `fixture-native-${(thread.turn ?? 0) + 1}`;
    const text = `Terminal answered: ${prompt}`;
    thread.turn = (thread.turn ?? 0) + 1;
    thread.history = [...(thread.history ?? []), {
      prompt, promptId, stopReason: 'end_turn', updates: [{
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
        meta: { eventId: `native-${promptId}`, promptId },
      }],
    }];
    writeFileSync(file, JSON.stringify(thread));
    seen.add(promptId);
    console.log(text);
  });
  await new Promise(resolve => process.stdin.once('end', resolve));
  clearInterval(timer);
  process.exit(0);
}
const subscriber = args.includes('agent') && args.includes('--leader') && Boolean(leaderSocket);
const noLeader = args.join(' ') === '--no-auto-update agent --no-leader stdio';
if (!subscriber && !noLeader) {
  console.error('Grok test fixture accepts only its ACP and Terminal test commands');
  process.exit(2);
}

let sessionId;
let session;
let cwd;
let mcp;
let active;
let event = 0;
// Start at zero on each connection, as the recorded binary does.
let reverseId = 0;

const emit = frame => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
const result = (id, value = {}) => emit({ id, result: value });
const error = (id, code, message) => emit({ id, error: { code, message } });
const notice = (method, params) => emit({ method, params });
const config = () => [
  {
    id: 'model', type: 'select', name: 'Model', category: 'model', currentValue: session.model,
    options: [{ value: 'alpha', name: 'Alpha' }, { value: 'beta', name: 'Beta' }],
  },
  {
    id: 'reasoning_effort', type: 'select', name: 'Reasoning effort', category: 'thought_level', currentValue: session.effort,
    options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }],
  },
];
const save = () => writeFileSync(stateFile(sessionId), JSON.stringify(session));
function watchNativeTurns() {
  const announced = new Set((session.history ?? []).map(turn => turn.promptId));
  const timer = setInterval(() => {
    if (!sessionId || !existsSync(stateFile(sessionId))) return;
    let disk;
    try { disk = JSON.parse(readFileSync(stateFile(sessionId), 'utf8')); } catch { return; }
    let changed = false;
    for (const turn of disk.history ?? []) {
      if (!String(turn.promptId).startsWith('fixture-native-') || announced.has(turn.promptId)) continue;
      announced.add(turn.promptId);
      if (session.history.some(item => item.promptId === turn.promptId)) continue;
      session.history.push(turn);
      session.turn = Math.max(session.turn ?? 0, disk.turn ?? 0);
      changed = true;
      const promptId = turn.promptId;
      notice('session/update', {
        sessionId,
        update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: turn.prompt } },
        _meta: { eventId: `user-${promptId}`, promptId },
      });
      for (const item of turn.updates ?? []) notice('session/update', { sessionId, update: item.update, _meta: item.meta });
      notice('session/update', {
        sessionId,
        update: { sessionUpdate: 'turn_completed', prompt_id: promptId, stop_reason: turn.stopReason ?? 'end_turn', elapsed_ms: 0 },
        _meta: { eventId: `complete-${promptId}`, promptId },
      });
    }
    if (changed) save();
  }, 40);
  timer.unref?.();
}
const update = update => {
  const meta = { eventId: `${sessionId}:${session.generation}:${++event}`, ...(active ? { promptId: active.promptId } : {}) };
  if (active && ['agent_message_chunk', 'tool_call', 'tool_call_update'].includes(update.sessionUpdate)) {
    active.updates.push({ update, meta });
  }
  notice('session/update', { sessionId, update, _meta: meta });
};

function replayHistory() {
  // Real native-TUI load can replay only promptIndex and authoritative turnCount.
  const explicitCompletions = !session.history.some(turn => turn.promptId.startsWith('fixture-native-'));
  for (const [promptIndex, turn] of session.history.entries()) {
    const replay = (method, update, meta) => notice(method, { sessionId, update, _meta: { ...meta, isReplay: true } });
    replay('session/update', { sessionUpdate: 'user_message_chunk', _meta: { promptIndex },
      content: { type: 'text', text: turn.prompt } }, { eventId: `user-${turn.promptId}` });
    for (const { update, meta } of turn.updates) replay('session/update', update, meta);
    if (explicitCompletions) replay('_x.ai/session/update', {
      sessionUpdate: 'turn_completed', prompt_id: turn.promptId, stop_reason: turn.stopReason, elapsed_ms: 0,
    }, { eventId: `complete-${turn.promptId}` });
  }
}
const text = value => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: value } });
function setMode(mode) {
  session.mode = mode;
  save();
  update({ sessionUpdate: 'current_mode_update', currentModeId: mode });
}
function finish(turn, stopReason = 'end_turn', reply) {
  if (active !== turn) return;
  clearInterval(turn.gate);
  if (reply !== undefined) text(reply);
  session.history.push({ prompt: turn.input, promptId: turn.promptId, stopReason, updates: turn.updates });
  save();
  const meta = { sessionId, promptId: turn.promptId };
  notice('_x.ai/session/prompt_complete', { ...meta, stopReason, agentResult: null });
  result(turn.id, { stopReason, _meta: meta });
  active = undefined;
}
function tool(turn, title, input) {
  const toolCallId = `call_${turn.promptId}`;
  update({ sessionUpdate: 'tool_call', toolCallId, title, rawInput: input });
  return toolCallId;
}
function toolDone(toolCallId, status, text) {
  update({ sessionUpdate: 'tool_call_update', toolCallId, status,
    content: [{ type: 'content', content: { type: 'text', text } }] });
}
function reverse(turn, method, params, onResult) {
  const id = reverseId++;
  turn.reply = { id, onResult };
  emit({ id, method, params: { sessionId, ...params } });
}

function permission(turn, file) {
  const content = 'approved once\n';
  const input = { variant: 'Write', file_path: file, content };
  const toolCallId = tool(turn, 'write', input);
  reverse(turn, 'session/request_permission', {
    toolCall: {
      toolCallId, kind: 'edit', title: `Write \`${file}\``, rawInput: input,
      content: [{ type: 'diff', path: file, oldText: null, newText: content }],
      _meta: { 'x.ai/tool': { version: 1, name: 'write', kind: 'write', label: 'Write', read_only: false } },
    },
    options: [
      { optionId: 'allow-edits-session', name: 'Yes, allow edits for this session', kind: 'allow_always' },
      { optionId: 'allow-once', name: 'Yes', kind: 'allow_once' },
      { optionId: 'reject-once', name: 'No', kind: 'reject_once' },
    ],
  }, response => {
    const optionId = response?.outcome?.optionId;
    if (response?.outcome?.outcome === 'selected' && optionId === 'allow-once') {
      // Appending makes any duplicate effect observable.
      appendFileSync(path.join(cwd, file), content);
      toolDone(toolCallId, 'completed', 'Scratch write completed');
      finish(turn, 'end_turn', 'Scratch write allowed');
    } else {
      toolDone(toolCallId, 'failed', 'Write not executed');
      finish(turn, 'cancelled', 'Scratch write denied');
    }
  });
}

async function parleyTool(name, args) {
  if (!mcp) throw new Error('No session-scoped Parley MCP server');
  const child = spawn(mcp.command, mcp.args, {
    cwd, env: { ...process.env, ...Object.fromEntries(mcp.env.map(({ name, value }) => [name, value])) },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const pending = new Map();
  let sequence = 0;
  const lines = createInterface({ input: child.stdout });
  const stop = () => child.kill();
  process.once('exit', stop);
  const abort = reason => {
    for (const callback of pending.values()) callback.reject(reason);
    pending.clear();
  };
  child.on('exit', () => abort(new Error('Parley MCP closed')));
  child.on('error', abort);
  child.stdin.on('error', abort);
  lines.on('line', line => {
    const { id, result, error } = JSON.parse(line);
    const callback = pending.get(id);
    if (!callback) return;
    pending.delete(id);
    if (error) callback.reject(new Error(error.message));
    else callback.resolve(result);
  });
  const send = frame => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
  const call = (method, params) => new Promise((resolve, reject) => {
    const id = ++sequence;
    pending.set(id, { resolve, reject });
    send({ id, method, params });
  });
  const timeout = setTimeout(() => abort(new Error('Parley MCP timed out')), 8_000);
  try {
    await call('initialize', { protocolVersion: '2025-03-26', clientInfo: { name: 'stub-grok', version: '1' }, capabilities: {} });
    send({ method: 'notifications/initialized' });
    const outcome = await call('tools/call', { name, arguments: args });
    if (outcome.isError) throw new Error(outcome.content?.map(item => item.text).join('\n') || 'MCP call failed');
    return outcome;
  } finally {
    clearTimeout(timeout);
    process.removeListener('exit', stop);
    lines.close();
    child.kill();
  }
}

async function prompt(id, params) {
  const input = params.prompt.map(part => part.text ?? '').join('\n');
  const turn = active = { id, input, updates: [], promptId: `fixture-${session.generation}-${++session.turn}` };
  save();
  if (input.includes('E2E stream')) {
    text('Stream ');
    turn.gate = setInterval(() => {
      if (existsSync(path.join(cwd, '.grok-stream-continue'))) finish(turn, 'end_turn', 'complete');
    }, 25);
  } else if (input.includes('E2E wait for cancellation')) {
    text('Waiting for cancellation');
  } else if (input.includes('E2E write')) {
    permission(turn, 'grok-notes.txt');
  } else if (input.includes('E2E question')) {
    const questions = [{
      question: 'Which color?', options: [{ label: 'Blue', description: 'Blue color' }, { label: 'Red', description: 'Red color' }],
      multiSelect: false,
    }];
    const toolCallId = tool(turn, 'ask_user_question', { questions });
    reverse(turn, '_x.ai/ask_user_question', { toolCallId, questions, mode: session.mode }, response => {
      const answer = response?.outcome === 'accepted' && response.answers?.['Which color?'];
      toolDone(toolCallId, answer ? 'completed' : 'failed', String(answer));
      finish(turn, 'end_turn', `Question answer: ${answer}`);
    });
  } else if (input.includes('E2E plan')) {
    const revised = input.includes('E2E plan revised');
    const planContent = revised ? '# Revised plan\n\n- Add a verification step.' : '# Initial plan\n\n- Write the note.';
    const toolCallId = tool(turn, 'exit_plan_mode', {});
    reverse(turn, '_x.ai/exit_plan_mode', { toolCallId, planContent }, response => {
      if (response?.outcome === 'approved') {
        setMode('default');
        toolDone(toolCallId, 'completed', 'Plan approved');
        finish(turn, 'end_turn', 'Plan approved and work continued');
      } else {
        toolDone(toolCallId, 'completed', `Plan feedback: ${response?.feedback}`);
        finish(turn, 'end_turn', `Plan feedback: ${response?.feedback}`);
      }
    });
  } else if (input.includes('E2E room')) {
    const [, room] = /E2E room (r-\d+)/.exec(input) ?? [];
    await parleyTool('propose_decision', { room, text: 'Grok proposes shipping with a verification step.' });
    if (active === turn) permission(turn, 'grok-room.txt');
  } else if (input.includes('E2E reopen')) {
    finish(turn, 'end_turn', 'Reopened the saved Grok conversation');
  } else {
    // Parley may submit its first-session brief as a real turn.
    finish(turn, 'end_turn', 'Grok fixture ready');
  }
}

function receive(message) {
  const { id, method, params } = message;
  if (!method) {
    if (active?.reply && id === active.reply.id) {
      const turn = active;
      const { onResult } = turn.reply;
      delete turn.reply;
      onResult(message.result);
    }
    return;
  }
  switch (method) {
    case 'initialize':
      result(id, {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {} } },
        authMethods: [{ id: 'cached_token', name: 'Cached login' }, { id: 'grok.com', name: 'Grok' }],
        _meta: { defaultAuthMethodId: 'cached_token' },
      });
      break;
    case 'session/new':
    case 'session/resume':
    case 'session/load': {
      if (!profile) return error(id, -32603, 'Fixture requires GROK_HOME');
      cwd = params.cwd;
      mcp = params.mcpServers.find(server => server.name === 'parley');
      sessionId = method === 'session/new' ? randomUUID() : params.sessionId;
      if (!/^[a-f0-9-]{36}$/i.test(sessionId)) return error(id, -32602, 'Bad fixture session ID');
      mkdirSync(profile, { recursive: true });
      if (method === 'session/new' || !existsSync(stateFile(sessionId))) {
        session = { model: 'alpha', effort: 'low', mode: 'default', turn: 0, generation: 1, history: [] };
      } else {
        session = JSON.parse(readFileSync(stateFile(sessionId), 'utf8'));
        session.generation++;
      }
      save();
      if (method === 'session/load') replayHistory();
      if (subscriber) watchNativeTurns();
      result(id, {
        ...(method === 'session/new' ? { sessionId } : {}),
        configOptions: config(), _meta: {
          sessionId, ...(method === 'session/load' ? { 'x.ai/session/turnCount': session.history.length } : {}),
        },
        // The pinned real CLI can omit availableModes. Use the same host fallback.
      });
      update({ sessionUpdate: 'current_mode_update', currentModeId: session.mode });
      break;
    }
    case 'session/set_mode':
      setMode(params.modeId);
      result(id);
      break;
    case 'session/set_config_option':
      if (params.configId === 'model') session.model = params.value;
      else if (params.configId === 'reasoning_effort') session.effort = params.value;
      else return error(id, -32602, 'Unknown fixture option');
      save();
      result(id, { configOptions: config() });
      break;
    case 'session/prompt':
      void prompt(id, params).catch(cause => {
        console.error(String(cause));
        if (active?.id === id) finish(active, 'end_turn', `Fixture error: ${cause.message}`);
      });
      break;
    case 'session/cancel':
      if (active) finish(active, 'cancelled');
      break;
    case 'session/close':
      if (active) finish(active, 'cancelled');
      result(id, { _meta: { 'x.ai/closeOutcome': 'closed' } });
      break;
    default:
      if (id !== undefined) error(id, -32601, 'Unsupported fixture method');
  }
}

const input = createInterface({ input: process.stdin });
input.on('line', line => receive(JSON.parse(line)));
input.on('close', () => {
  if (active) clearInterval(active.gate);
});
