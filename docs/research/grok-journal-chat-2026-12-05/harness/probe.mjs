// Live probe: does a TUI-only Grok (no leader socket, no ACP subscriber) write updates.jsonl in real time,
// does text typed into the PTY become a logged turn, and what does a permission dialog look like?
// Usage: node probe.mjs <hostPackageDir> <outDir> [approveKey]
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const [hostDir, outDir, approveKeyArg] = process.argv.slice(2);
const require = createRequire(join(hostDir, 'package.json'));
const pty = require('node-pty');
const { Terminal } = require('@xterm/headless');

const project = join(outDir, 'project');
mkdirSync(project, { recursive: true });
const cwd = realpathSync(project);
const id = randomUUID();
const socket = join(outDir, 'leader.sock');
const sessionDir = join(homedir(), '.grok', 'sessions', encodeURIComponent(cwd), id);
const updates = join(sessionDir, 'updates.jsonl');
const events = join(sessionDir, 'events.jsonl');
const approveKey = approveKeyArg === undefined ? '\r' : JSON.parse(`"${approveKeyArg}"`);

const t0 = Date.now();
const at = () => ((Date.now() - t0) / 1000).toFixed(2);
const timeline = [];
const note = (what, extra = {}) => { timeline.push({ t: at(), what, ...extra }); console.log(`[${at()}s] ${what}`, Object.keys(extra).length ? JSON.stringify(extra) : ''); };

const cols = 120, rows = 40;
const term = new Terminal({ cols, rows, allowProposedApi: true, scrollback: 2000 });
const args = ['--no-auto-update', '--no-memory', '--session-id', id, '--permission-mode', 'default', '--leader-socket', socket,
  'Reply with exactly the text PROBE-ONE and nothing else.'];
note('spawn', { cwd, id, args });
const child = pty.spawn('grok', args, { name: 'xterm-256color', cols, rows, cwd, env: process.env });
let bytes = 0;
let pending = Promise.resolve();
child.onData((data) => { bytes += data.length; pending = pending.then(() => new Promise((done) => term.write(data, done))); });
let exited = null;
child.onExit((e) => { exited = e; note('exit', e); });

async function screen() {
  await pending;
  const buffer = term.buffer.active;
  const lines = [];
  for (let y = buffer.viewportY; y < buffer.viewportY + rows; y += 1) lines.push(buffer.getLine(y)?.translateToString(true) ?? '');
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines.join('\n');
}
let shots = 0;
async function shot(label) {
  shots += 1;
  const file = join(outDir, `screen-${String(shots).padStart(2, '0')}-${label}.txt`);
  writeFileSync(file, await screen());
  note('screen', { label, file });
}
const lines = (file) => { try { return readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean); } catch { return []; } };
const size = (file) => { try { return statSync(file).size; } catch { return -1; } };
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

let trusted = false;
let seenUpdates = 0, seenEvents = 0, socketSeen = false, typedSecond = false, answered = false, turns = 0, lastBytes = 0;
const kindsAt = [];
const deadline = Date.now() + 170_000;
let nextShot = 4_000;
while (Date.now() < deadline && exited === null) {
  await sleep(150);
  if (!socketSeen && (existsSync(socket) || existsSync(`${socket}.daemon`))) { socketSeen = true; note('LEADER SOCKET APPEARED'); }
  const all = lines(updates);
  for (const entry of all.slice(seenUpdates)) {
    const kind = entry.params?.update?.sessionUpdate;
    const text = entry.params?.update?.content?.text;
    kindsAt.push({ t: at(), kind, writeUs: entry.timestamp_us, ptyBytes: bytes });
    if (kind !== 'hook_execution') note('update', { kind, ...(typeof text === 'string' ? { text: text.slice(0, 80) } : {}), ...(kind === 'tool_call' || kind === 'tool_call_update' ? { title: entry.params.update.title, status: entry.params.update.status } : {}), ptyBytes: bytes });
    if (kind === 'turn_completed') turns += 1;
  }
  seenUpdates = all.length;
  const evs = lines(events);
  for (const entry of evs.slice(seenEvents)) {
    if (['turn_started', 'turn_ended', 'permission_requested', 'permission_resolved', 'tool_started', 'tool_completed', 'first_token'].includes(entry.type)) note('event', entry);
    if (entry.type === 'permission_requested' && !answered) {
      answered = true;
      await sleep(1200);
      await shot('permission-dialog');
      note('updates at dialog', { kinds: lines(updates).map((line) => line.params?.update?.sessionUpdate).filter((kind) => kind !== 'hook_execution') });
      child.write(approveKey);
      note('pressed approve key', { key: JSON.stringify(approveKey) });
      await sleep(1500);
      await shot('after-approve');
    }
  }
  seenEvents = evs.length;
  if (!trusted && (await screen()).includes('Do you trust the contents of this directory?')) {
    trusted = true;
    await shot('trust-dialog');
    child.write('y');
    note('answered folder trust with y');
  }
  if (Date.now() - t0 >= nextShot && shots < 6 && turns === 0) { await shot(`startup-${Math.round((Date.now() - t0) / 1000)}s`); nextShot += 6_000; }
  if (turns === 1 && !typedSecond) {
    typedSecond = true;
    await sleep(1500);
    await shot('idle-after-turn-1');
    lastBytes = bytes;
    child.write('Run the shell command `echo probe-two` and report its output.');
    await sleep(600);
    await shot('typed-not-submitted');
    child.write('\r');
    note('typed second prompt + Enter');
  }
  if (turns >= 2) { await sleep(1500); await shot('idle-after-turn-2'); break; }
}
if (!socketSeen) note('leader socket never appeared', { socket });
note('files', { updates: size(updates), events: size(events), dir: sessionDir, entries: existsSync(sessionDir) });
if (exited === null) {
  child.write('\x11'); // ctrl+q
  await sleep(1500);
  if (exited === null) { await shot('after-ctrl-q'); child.kill(); await sleep(500); }
}
writeFileSync(join(outDir, 'timeline.json'), JSON.stringify({ id, cwd, sessionDir, timeline, kindsAt }, null, 1));
console.log('DONE turns=%d socketSeen=%s', turns, socketSeen);
process.exit(0);
