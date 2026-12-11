#!/usr/bin/env node
// Deterministic Grok CLI for Desktop E2E: the native TUI with its journal, and the ACP peer of the Windows runtime,
// whose envelopes mirror the wire shapes in tools/grok-mock-lab/README.md.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
if (leaderSocket && sessionFlag && !args.includes('agent')) await terminal();

// The native TUI: it writes the journal of its conversation as Grok does, keeps a composer on screen and takes input.
// A prompt starting with `E2E wait` stays running until Ctrl+C, `E2E early` is taken back into the composer by it with no end
// of the turn, `E2E question`, `E2E write` and `E2E mcp` stop at a dialog
// that one key answers. A folder holding `.grok-stub-trust` asks for trust first, and writes no journal before `y`.
async function terminal() {
  const id = flagValue(sessionFlag);
  if (!profile || !/^[a-f0-9-]{36}$/i.test(id)) throw new Error('Missing or invalid fixture conversation');
  const cwd = process.cwd();
  const dir = path.join(profile, 'sessions', encodeURIComponent(cwd), id);
  const valued = new Set(['--leader-socket', '--session-id', '--resume', '--rules']);
  const positional = args.filter((arg, at) => !arg.startsWith('--') && !valued.has(args[at - 1])).at(-1);
  const trustFile = path.join(cwd, '.grok-stub-trust');
  const append = (file, text) => appendFileSync(path.join(dir, file), text);
  const record = (type, extra = {}) => append('events.jsonl', JSON.stringify({ ts: new Date().toISOString(), type, ...extra }) + '\n');
  let event = 0;
  const journal = (update, method = 'session/update') => append('updates.jsonl', JSON.stringify({
    timestamp: Math.floor(Date.now() / 1000), timestamp_us: Date.now() * 1000, method,
    params: { sessionId: id, update, _meta: { eventId: `${id}-${process.pid}-${++event}`, agentTimestampMs: Date.now() } },
  }) + '\n');
  const say = text => {
    journal({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
    shown.push(text);
  };

  const shown = [];
  let composer = '';
  let turns = 0;
  let running = false;
  let dialog;
  let quitting = false;
  // A prompt starting with `E2E early` is interrupted before its first token: Ctrl+C puts it back into the composer and no
  // end of the turn is written, as Grok 1.0.97 does.
  let restore;
  let trusting = existsSync(trustFile);
  const width = 70;
  const bar = rows => rows.map(row => `  ┃  ${row}`.trimEnd());
  const draw = () => {
    // As Grok: while a turn runs, the status row above the composer or the dialog ends with [stop], and the footer
    // offers Ctrl+c:cancel.
    const status = running ? ['  ⠦ Waiting for response… 1.6s      1.6s ⇣1k [stop]'] : [];
    const bottom = dialog
      ? [...status, ...bar(['', ...dialog.rows, '']), `  ${dialog.footer}`]
      : [...status, `  ╭${'─'.repeat(width)}╮`, `  │ ❯ ${composer.replace(/\n/g, ' ').slice(-(width - 4)).padEnd(width - 3)}│`,
        `  ╰${'─'.repeat(width - 18)} Grok 4.7 (high) ─╯`,
        running ? '  Shift+Tab:mode  │  Ctrl+c:cancel  │  Ctrl+x:shortcuts' : '  Shift+Tab:mode  │  Ctrl+x:shortcuts'];
    const screen = trusting
      ? ['  Do you trust the contents of this directory?', '', '      Yes, proceed                 y', '      No, quit                     n']
      : ['  Grok fixture Terminal', ...shown.slice(-6).map(text => `     ${text}`), '', ...bottom];
    process.stdout.write(`\x1b[2J\x1b[H${screen.join('\r\n')}`);
  };

  const end = (stop, outcome) => {
    running = false;
    dialog = undefined;
    // As Grok: the event of the end is written some milliseconds before the update.
    record('turn_ended', { outcome });
    setTimeout(() => {
      journal({ sessionUpdate: 'turn_completed', stop_reason: stop }, '_x.ai/session/update');
      draw();
    }, 20);
  };
  const done = (toolCallId, rawOutput) => journal({ sessionUpdate: 'tool_call_update', toolCallId, status: 'completed', rawOutput });

  const question = () => {
    const toolCallId = `call-question-${turns}`;
    const asked = 'Which color do you prefer?';
    const options = [{ label: 'Red', description: 'Prefer red.' }, { label: 'Blue', description: 'Prefer blue.' }];
    journal({ sessionUpdate: 'tool_call', toolCallId, title: 'ask_user_question', rawInput: { questions: [{ question: asked, options }] },
      _meta: { 'x.ai/tool': { name: 'ask_user_question', kind: 'ask_user' } } });
    dialog = {
      rows: [asked, '', '1 (○) Red   Prefer red.', '2 (○) Blue  Prefer blue.', 'z (○) Type your answer here', '',
        '↑/↓ navigate · y copy    Enter:submit'],
      footer: 'Tab:next answer  │  Esc:scrollback',
      key(key) {
        const picked = options[Number(key) - 1];
        if (!picked) return;
        done(toolCallId, { type: 'AskUserQuestion', UserAnswered: { answers: [
          { question: asked, options: options.map(option => option.label), picked: [picked.label] }] } });
        dialog = undefined;
        say(`Question answer: ${picked.label}`);
        end('end_turn', 'completed');
      },
    };
    draw();
  };

  const permission = () => {
    const toolCallId = `call-write-${turns}`;
    const command = 'echo approved >> grok-notes.txt';
    journal({ sessionUpdate: 'tool_call', toolCallId, title: 'run_terminal_command', rawInput: { command },
      _meta: { 'x.ai/tool': { name: 'run_terminal_command', kind: 'execute' } } });
    journal({ sessionUpdate: 'tool_call_update', toolCallId, title: `Execute \`${command}\``, rawInput: { command },
      content: [{ type: 'content', content: { type: 'text', text: 'Write the note' } }] });
    record('permission_requested', { tool_name: 'run_terminal_command' });
    dialog = {
      rows: ['›  Write the note', `│ ${command}`, '←/→ widen/narrow scope · e edit pattern', '', '3 (●) Yes, proceed',
        '4 (○) No, reject (type to add feedback)'],
      footer: '3/4:select  │  Tab:next option  │  Ctrl+c:cancel  │  Esc:scrollback',
      key(key) {
        if (key !== '3' && key !== '4') return;
        record('permission_resolved', { tool_name: 'run_terminal_command', decision: key === '3' ? 'allow' : 'reject', wait_ms: 100 });
        if (key === '3') appendFileSync(path.join(cwd, 'grok-notes.txt'), 'approved\n');
        done(toolCallId, { type: 'Bash', exit_code: key === '3' ? 0 : 1 });
        dialog = undefined;
        say(key === '3' ? 'Command allowed' : 'Command rejected');
        end('end_turn', 'completed');
      },
    };
    draw();
  };

  // An MCP tool asks as Grok 1.0.97 does: the permission is for `use_tool`, the dialog names the tool and has no command.
  const mcpPermission = () => {
    const toolCallId = `call-mcp-${turns}`;
    journal({ sessionUpdate: 'tool_call', toolCallId, title: 'use_tool', rawInput: { tool_name: 'parley__get_map', tool_input: {} },
      _meta: { 'x.ai/tool': { name: 'use_tool', kind: 'use_tool' } } });
    record('permission_requested', { tool_name: 'use_tool' });
    dialog = {
      rows: ['›  Allow (Parley) Get Map?', '│ (Parley) Get Map', '← widen scope', '', '2 (○) Always allow: (Parley) Get Map', '3 (●) Yes',
        '4 (○) No, reject (type to add feedback)', '5 (○) Never allow: (Parley) Get Map',
        "  (○) Yes, and don't ask again for anything (always-approve mode)"],
      footer: '2/5:select  │  Tab:next option  │  ←:scope  │  Ctrl+c:cancel  │  Esc:scrollback',
      key(key) {
        if (!['2', '3', '4', '5'].includes(key)) return;
        const allow = key === '2' || key === '3';
        record('permission_resolved', { tool_name: 'use_tool', decision: allow ? 'allow' : 'reject', wait_ms: 100 });
        if (allow) appendFileSync(path.join(cwd, 'grok-mcp.txt'), 'called\n');
        done(toolCallId, { type: 'MCP', tool_name: 'get_map', server_name: 'parley', output: { OkayOutput: 'map' } });
        dialog = undefined;
        say(allow ? 'Tool allowed' : 'Tool rejected');
        end('end_turn', 'completed');
      },
    };
    draw();
  };

  const submit = prompt => {
    running = true;
    const turn = turns++;
    shown.push(`❯ ${prompt}`);
    record('turn_started', { turn_number: turn });
    draw();
    // As Grok: the records of a turn follow its start, and a call comes once the model answered.
    setTimeout(() => {
      journal({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: prompt }, _meta: { promptIndex: turn } });
      if (prompt.startsWith('E2E early')) { restore = prompt; return draw(); }
      if (prompt.startsWith('E2E wait')) say('Waiting for cancellation');
      else if (prompt.startsWith('E2E question')) return question();
      else if (prompt.startsWith('E2E write')) return permission();
      else if (prompt.startsWith('E2E mcp')) return mcpPermission();
      else {
        say(`Grok answered: ${prompt}`);
        end('end_turn', 'completed');
      }
      draw();
    }, 60);
  };

  const open = () => {
    trusting = false;
    mkdirSync(dir, { recursive: true });
    // As Grok 1.0.97: `updates.jsonl` is created by the first turn, not before.
    turns = existsSync(path.join(dir, 'updates.jsonl'))
      ? readFileSync(path.join(dir, 'updates.jsonl'), 'utf8').split('\n').filter(line => line.includes('"user_message_chunk"')).length : 0;
    record('mcp_server_connected', { server_name: 'parley' });
    draw();
    if (positional) submit(positional);
  };

  const take = key => {
    if (key !== '\x03') quitting = false;
    if (trusting) {
      if (key === 'n') process.exit(0);
      if (key !== 'y') return;
      rmSync(trustFile, { force: true });
      return open();
    }
    if (dialog) {
      appendFileSync(path.join(cwd, '.grok-stub-keys'), JSON.stringify(key) + '\n');
      return dialog.key(key);
    }
    if (key === '\x03') {
      if (restore !== undefined) { composer = restore; restore = undefined; running = false; }
      else if (running) end('cancelled', 'cancelled');
      else if (composer !== '') composer = '';
      // A second Ctrl+C on a free TUI quits it, as the real one does (`Ctrl+c:press again to quit`).
      else if (quitting) process.exit(0);
      else quitting = true;
    } else if (key === '\r') {
      const prompt = composer.trim();
      if (!prompt || running) return;
      composer = '';
      if (prompt === '/exit') process.exit(0);
      return submit(prompt);
    } else if (key >= ' ') composer += key;
    draw();
  };

  writeFileSync(leaderSocket, '');
  process.stdin.setRawMode(true);
  process.stdin.setEncoding('utf8');
  process.stdout.write('\x1b[?2004h');
  if (trusting) draw();
  else open();
  let input = '';
  process.stdin.on('data', data => {
    input += data;
    while (input !== '') {
      if (input.startsWith('\x1b[200~')) {
        const close = input.indexOf('\x1b[201~');
        if (close === -1) return;
        composer += input.slice(6, close).replace(/\r\n?/g, '\n');
        input = input.slice(close + 6);
        draw();
        continue;
      }
      // Replies of the terminal emulator and arrow keys are not text.
      if (input[0] === '\x1b') {
        const sequence = input[1] === '[' ? /^[0-9;?>]*[ -/]*[@-~]/.exec(input.slice(2)) : null;
        input = input.slice(sequence ? 2 + sequence[0].length : 1);
        continue;
      }
      const key = input[0];
      input = input.slice(1);
      take(key);
    }
  });
  await new Promise(resolve => process.stdin.once('end', resolve));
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
