import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { HUMAN, updateMap } from '@parley/core';
import { afterEach, expect, it, vi } from 'vitest';
import { connectRaw, hello, removeHome, tempHome, waitConnected, type RawMessage, type TestClient } from '../../test/helpers.js';
import { startHost, type RunningHost } from '../host.js';
import { hostPaths } from '../paths.js';

let host: RunningHost | undefined;
let client: TestClient | undefined;
const dirs: string[] = [];
afterEach(async () => {
  client?.close();
  await host?.context.shutdown('test-cleanup').catch(() => {});
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

// A native TUI that writes its journal the way Grok does, and stays alive. With a `stub-idle` file in its folder it
// starts idle and takes input as the TUI does: a bracketed paste fills the composer, Enter starts a turn with that text
// (a text starting with `long` stays running until Ctrl+C). A text starting with `ask` opens a question menu that the
// digit of an option answers; with `ask and leave` the menu leaves the screen later while the question still waits. A text starting with `ask` opens a question menu that the
// digit of an option answers; with `ask and leave` the menu leaves the screen later while the question still waits.
const stub = `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('grok 1.0.97 (945b2101f8a1)'); process.exit(0); }
if (args.join(' ') === '--no-auto-update inspect --json') {
  const configPath = path.join(process.env.HOME, '.claude.json');
  const mcpServers = Object.entries(JSON.parse(fs.readFileSync(configPath, 'utf8')).mcpServers).map(([name, server]) => ({
    name, target: server.command, transport: 'stdio', vendor: 'claude', compatibilityStatus: 'enabled',
    source: { type: 'claudeJson', path: configPath } }));
  console.log(JSON.stringify({ mcpServers }));
  process.exit(0);
}
if (args.includes('agent')) {
  require('node:readline').createInterface({ input: process.stdin }).on('line', (input) => console.log(JSON.stringify(
    { jsonrpc: '2.0', id: JSON.parse(input).id, result: { protocolVersion: 1, authMethods: [{ id: 'cached_token' }] } })));
  return;
}
const at = args.indexOf('--session-id');
if (at === -1) process.exit(2);
const id = args[at + 1];
const dir = path.join(process.env.GROK_HOME, 'sessions', encodeURIComponent(process.cwd()), id);
fs.mkdirSync(dir, { recursive: true });
const append = (file, text) => fs.appendFileSync(path.join(dir, file), text);
const record = (type, extra) => append('events.jsonl', JSON.stringify({ ts: new Date().toISOString(), type, ...extra }) + '\\n');
const line = (update) => JSON.stringify({ timestamp_us: Date.now() * 1000, method: 'session/update', params: { sessionId: id, update } }) + '\\n';
if (fs.existsSync(path.join(process.cwd(), 'stub-idle'))) {
  // As Grok: while a turn runs, a status row ends with [stop] and the footer has Ctrl+c:cancel.
  let running = false;
  const draw = (text) => process.stdout.write(['\\x1b[2J\\x1b[H', ...(running ? ['  ⠦ Waiting for response… 1.6s      1.6s ⇣1k [stop]'] : []),
    '  ╭' + '─'.repeat(60) + '╮', '  │ ❯ ' + text.replace(/\\r|\\n/g, ' ').padEnd(56) + ' │', '  ╰' + '─'.repeat(60) + '╯',
    running ? '  Shift+Tab:mode  │  Ctrl+c:cancel' : '  Shift+Tab:mode'].join('\\r\\n'));
  // As Grok 1.0.97: the events file is there at once, the updates file comes with the first turn.
  record('mcp_server_connected', { server_name: 'parley' });
  process.stdin.setRawMode(true);
  process.stdout.write('\\x1b[?2004h');
  draw('');
  let input = '';
  let composer = '';
  let turn = 0;
  // A prompt starting with early is interrupted before the first token: Ctrl+C puts it back into the composer and no end
  // of the turn is written (live re-check, D3).
  let restore;
  let asked;
  const question = { question: 'Which color do you prefer?', options: [{ label: 'Red', description: 'Prefer red.' },
    { label: 'Blue', description: 'Prefer blue.' }] };
  const menu = () => process.stdout.write(['\\x1b[2J\\x1b[H  ┃', '  ┃  ' + question.question, '  ┃',
    '  ┃  1 (○) Red   Prefer red.', '  ┃  2 (○) Blue  Prefer blue.', '  ┃  z (○) Type your answer here', '  ┃',
    '  ┃  ↑/↓ navigate · y copy    Enter:submit', '  ┃', '  Tab:next answer  │  Esc:scrollback'].join('\\r\\n'));
  // As Grok: the event of the end is written some milliseconds before the update.
  const end = (stop, outcome) => {
    running = false;
    record('turn_ended', { outcome });
    append('updates.jsonl', line({ sessionUpdate: 'turn_completed', stop_reason: stop }));
  };
  process.stdin.on('data', (data) => {
    input += data.toString('utf8');
    for (;;) {
      const paste = /^\\x1b\\[200~([\\s\\S]*?)\\x1b\\[201~/.exec(input);
      if (paste) { input = input.slice(paste[0].length); composer = paste[1].replace(/\\r/g, '\\n'); draw(composer); continue; }
      if (input.startsWith('\\x1b[200~')) return;
      if (input === '') return;
      const key = input[0];
      input = input.slice(1);
      if (asked !== undefined) {
        append('stub-input.log', 'key ' + JSON.stringify(key) + '\\n');
        const picked = question.options[Number(key) - 1];
        if (picked === undefined) continue;
        append('updates.jsonl', line({ sessionUpdate: 'tool_call_update', toolCallId: asked, status: 'completed',
          rawOutput: { type: 'AskUserQuestion', UserAnswered: { answers: [{ question: question.question,
            options: question.options.map((option) => option.label), picked: [picked.label] }] } } }));
        asked = undefined;
        end('end_turn', 'completed');
        draw('');
        continue;
      }
      if (key === '\\r' && composer !== '') {
        const text = composer;
        composer = '';
        record('turn_started', { turn_number: turn });
        append('updates.jsonl', line({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text }, _meta: { promptIndex: turn++ } }));
        running = true;
        if (text.startsWith('early')) { restore = text; draw(''); continue; }
        if (text.startsWith('ask')) {
          const id = 'call-ask-' + turn;
          // As Grok: a call comes once the model answered, never in the millisecond its turn started.
          setTimeout(() => {
            asked = id;
            append('updates.jsonl', line({ sessionUpdate: 'tool_call', toolCallId: id, title: 'ask_user_question',
              rawInput: { questions: [question] }, _meta: { 'x.ai/tool': { name: 'ask_user_question', kind: 'ask_user' } } }));
            menu();
            if (text === 'ask and leave') setTimeout(() => draw(''), 1500);
          }, 50);
          continue;
        }
        if (!text.startsWith('long')) {
          append('updates.jsonl', line({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done: ' + text } }));
          end('end_turn', 'completed');
        }
        draw('');
      } else if (key === '\\x03') {
        append('stub-input.log', 'ctrl-c\\n');
        if (restore !== undefined) { composer = restore; restore = undefined; running = false; draw(composer); }
        else if (running) { end('cancelled', 'cancelled'); draw(''); }
        else if (composer !== '') { composer = ''; draw(''); }
      }
    }
  });
  setInterval(() => {}, 1000);
  return;
}
fs.writeFileSync(path.join(dir, 'events.jsonl'),
  JSON.stringify({ ts: new Date().toISOString(), type: 'turn_started', turn_number: 0 }) + '\\n');
fs.writeFileSync(path.join(dir, 'updates.jsonl'),
  line({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'typed in the TUI' }, _meta: { promptIndex: 0 } }) +
  line({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'journal answer' } }));
process.stdin.resume();
setInterval(() => {}, 1000);
`;

/** A host with the stub CLI, a client of it and a fresh project. */
async function boot(idle = false) {
  const home = await tempHome();
  const project = await mkdtemp(path.join(tmpdir(), 'parley-grok-host-'));
  dirs.push(project);
  if (idle) await writeFile(path.join(project, 'stub-idle'), '');
  const profile = path.join(project, 'profile');
  await mkdir(profile);
  const binary = path.join(project, 'grok-stub');
  await writeFile(binary, stub, { mode: 0o700 });
  vi.stubEnv('PARLEY_GROK_BIN', binary);
  vi.stubEnv('GROK_HOME', profile);
  host = await startHost({ home });
  client = connectRaw(hostPaths(home).socket);
  await waitConnected(client.socket);
  await hello(client, await readFile(hostPaths(home).token, 'utf8'));
  let next = 0;
  const activity: string[] = [];
  const call = async (method: string, params: unknown) => {
    const id = ++next;
    client!.send({ id, method, params });
    for (;;) {
      const message: RawMessage = await client!.next();
      if (message.event === 'activity.changed') activity.push((message.data as { activity: { activity: string } }).activity.activity);
      if (message.id !== id) continue;
      if (message.error !== undefined) throw new Error(JSON.stringify(message.error));
      return message.result as Record<string, unknown>;
    }
  };
  return { home, project, profile, activity, call };
}

it.skipIf(process.platform === 'win32')('feeds the Chat and the activity of a native Grok session from its journal through the host', async () => {
  const { home, project, activity, call } = await boot();
  try {
    const created = await call('sessions.create', { projectPath: project, workId: null, provider: 'grok', label: 'Grok', task: '', parent: null });
    const ref = created.ref;
    await vi.waitFor(async () => {
      const items = (await call('feed.snapshot', { ref })).items as Array<{ kind: string; text?: string }>;
      expect(items.map(item => item.text)).toEqual(['typed in the TUI', 'journal answer']);
      expect(activity.at(-1)).toBe('working');
    }, { timeout: 8000 });
    await call('sessions.stop', { ref });
    await vi.waitFor(async () => {
      const items = (await call('feed.snapshot', { ref })).items as Array<{ kind: string; interrupted?: boolean }>;
      expect(items.at(-1)).toMatchObject({ kind: 'turn', interrupted: true });
    });
  } finally {
    await host.context.shutdown('test-end');
    host = undefined;
    await removeHome(home);
  }
}, 20_000);

it.skipIf(process.platform === 'win32')('types Chat text into the native TUI, shows its turn once and stops a running one', async () => {
  const { home, project, profile, activity, call } = await boot(true);
  try {
    const { ref } = await call('sessions.create', { projectPath: project, workId: null, provider: 'grok', label: 'Grok', task: '', parent: null });
    const items = async () => (await call('feed.snapshot', { ref })).items as Array<{ kind: string; text?: string; interrupted?: boolean }>;
    // Until the journal and the composer are there nothing is typed: the send is `busy`.
    const send = (text: string) => vi.waitFor(async () =>
      expect(await call('pty.send', { ref, text, submit: true })).toMatchObject({ submitted: true }), { timeout: 8000, interval: 200 });
    await send('first line\nsecond line');
    await vi.waitFor(async () => expect((await items()).map(item => item.kind)).toEqual(['prompt', 'text', 'turn']), { timeout: 8000 });
    expect((await items()).filter(item => item.kind === 'prompt').map(item => item.text)).toEqual(['first line\nsecond line']);
    // Outside a turn Stop writes nothing.
    await vi.waitFor(async () => { await items(); expect(activity.at(-1)).not.toBe('working'); }, { timeout: 8000 });
    await call('feed.interrupt', { ref });
    await send('long work');
    await vi.waitFor(async () => expect((await items()).filter(item => item.kind === 'prompt')).toHaveLength(2), { timeout: 8000 });
    expect(await call('pty.send', { ref, text: 'during the turn', submit: true })).toMatchObject({ inserted: false, reason: 'busy' });
    await call('feed.interrupt', { ref });
    await vi.waitFor(async () => expect((await items()).at(-1)).toMatchObject({ kind: 'turn', interrupted: true }), { timeout: 8000 });
    expect((await items()).filter(item => item.kind === 'prompt').map(item => item.text)).toEqual(['first line\nsecond line', 'long work']);
    const sessions = path.join(profile, 'sessions', encodeURIComponent(await realpath(project)));
    const [id] = await readdir(sessions);
    expect(await readFile(path.join(sessions, id!, 'stub-input.log'), 'utf8')).toBe('ctrl-c\n');
    // Mail to the free live session: the wake service types one pointer through the same TUI.
    const target = ref as { projectPath: string; workId: string; sessionId: string };
    await updateMap(target.projectPath, target.workId, (_map, letters) => {
      letters.add({ roomId: null, kind: 'note', from: HUMAN, to: [target.sessionId], text: 'A synthetic letter' });
    });
    const pointers = async () => (await items()).filter(item => item.kind === 'prompt' && item.text!.endsWith('Call check_inbox.'));
    await vi.waitFor(async () => expect(await pointers()).toHaveLength(1), { timeout: 15_000, interval: 200 });
    await new Promise(resolve => setTimeout(resolve, 1000));
    expect(await pointers()).toHaveLength(1);
  } finally {
    await host!.context.shutdown('test-end');
    host = undefined;
    await removeHome(home);
  }
}, 45_000);

it.skipIf(process.platform === 'win32')('closes a turn interrupted before its first token, clears the restored prompt and takes the next message', async () => {
  const { home, project, profile, activity, call } = await boot(true);
  try {
    const { ref } = await call('sessions.create', { projectPath: project, workId: null, provider: 'grok', label: 'Grok', task: '', parent: null });
    const items = async () => (await call('feed.snapshot', { ref })).items as Array<{ kind: string; text?: string; interrupted?: boolean }>;
    const send = (text: string) => vi.waitFor(async () =>
      expect(await call('pty.send', { ref, text, submit: true })).toMatchObject({ submitted: true }), { timeout: 8000, interval: 200 });
    await send('early work');
    await vi.waitFor(async () => expect((await items()).map(item => item.kind)).toEqual(['prompt']), { timeout: 8000 });
    await call('feed.interrupt', { ref });
    // The TUI wrote no end: the feed closes the turn once the screen has shown a free TUI for a while.
    await vi.waitFor(async () => expect((await items()).at(-1)).toMatchObject({ kind: 'turn', interrupted: true }), { timeout: 8000 });
    expect(activity.at(-1)).not.toBe('working');
    const sessions = path.join(profile, 'sessions', encodeURIComponent(await realpath(project)));
    const log = path.join(sessions, (await readdir(sessions))[0]!, 'stub-input.log');
    // The first Ctrl+C is the Stop, the second one clears the prompt the TUI put back; nothing else.
    await vi.waitFor(async () => expect(await readFile(log, 'utf8')).toBe('ctrl-c\nctrl-c\n'), { timeout: 8000 });
    await send('after the stop');
    await vi.waitFor(async () => expect((await items()).filter(item => item.kind === 'prompt').map(item => item.text))
      .toEqual(['early work', 'after the stop']), { timeout: 8000 });
    await new Promise(resolve => setTimeout(resolve, 500));
    expect(await readFile(log, 'utf8')).toBe('ctrl-c\nctrl-c\n');
  } finally {
    await host!.context.shutdown('test-end');
    host = undefined;
    await removeHome(home);
  }
}, 45_000);

it.skipIf(process.platform === 'win32')('answers a question of the native TUI from Chat with one key, and with none once its menu is gone', async () => {
  const { home, project, profile, call } = await boot(true);
  try {
    const { ref } = await call('sessions.create', { projectPath: project, workId: null, provider: 'grok', label: 'Grok', task: '', parent: null });
    type Card = { kind: string; cardId: string; state: string; answers?: Record<string, string> };
    const snapshot = async () => await call('feed.snapshot', { ref }) as { items: Card[]; decisions: string | null };
    const send = (text: string) => vi.waitFor(async () =>
      expect(await call('pty.send', { ref, text, submit: true })).toMatchObject({ submitted: true }), { timeout: 8000, interval: 200 });
    const waiting = (decisions: string) => vi.waitFor(async () => {
      const feed = await snapshot();
      const cards = feed.items.filter(item => item.kind === 'question' && item.state === 'pending');
      expect([cards.length, feed.decisions]).toEqual([1, decisions]);
      return cards[0]!;
    }, { timeout: 8000, interval: 100 });
    const keys = async () => {
      const sessions = path.join(profile, 'sessions', encodeURIComponent(await realpath(project)));
      return readFile(path.join(sessions, (await readdir(sessions))[0]!, 'stub-input.log'), 'utf8');
    };
    const decision = { kind: 'question', answers: { 'Which color do you prefer?': 'Blue' } };

    await send('ask me');
    const first = await waiting('window');
    expect(await call('feed.decide', { ref, cardId: first.cardId, decision }))
      .toEqual({ applied: false, state: 'pending', awaitingConfirmation: true });
    await vi.waitFor(async () => expect((await snapshot()).items.find(item => item.cardId === first.cardId))
      .toMatchObject({ state: 'answered', answers: decision.answers }), { timeout: 8000, interval: 100 });
    expect(await keys()).toBe('key "2"\n');

    await send('ask and leave');
    const second = await waiting('window');
    await waiting('terminal');
    expect(await call('feed.decide', { ref, cardId: second.cardId, decision })).toEqual({ applied: false, state: 'pending' });
    await new Promise(resolve => setTimeout(resolve, 500));
    expect(await keys()).toBe('key "2"\n');
  } finally {
    await host!.context.shutdown('test-end');
    host = undefined;
    await removeHome(home);
  }
}, 45_000);
