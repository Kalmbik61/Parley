// Remote-controlled Grok TUI for a spike: runs the TUI in a PTY, logs new updates.jsonl / events.jsonl records,
// and obeys control files dropped into <outDir>/ctl: `send` (JSON string to write to the PTY), `shot` (label), `quit`.
// Usage: node drive.mjs <hostPackageDir> <outDir> <lifetimeSec> -- <grok args...>
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const argv = process.argv.slice(2);
const split = argv.indexOf('--');
const [hostDir, outDir, lifetime] = argv.slice(0, split);
const extra = argv.slice(split + 1);
const require = createRequire(join(hostDir, 'package.json'));
const pty = require('node-pty');
const { Terminal } = require('@xterm/headless');

const project = join(outDir, '..', 'run1', 'project'); // the folder already trusted by the first probe
const ctl = join(outDir, 'ctl');
mkdirSync(ctl, { recursive: true });
const cwd = realpathSync(project);
const id = randomUUID();
const sessionDir = join(homedir(), '.grok', 'sessions', encodeURIComponent(cwd), id);
const log = join(outDir, 'log.txt');
const t0 = Date.now();
const at = () => ((Date.now() - t0) / 1000).toFixed(2);
const note = (what, data) => appendFileSync(log, `[${at()}s] ${what}${data === undefined ? '' : ' ' + JSON.stringify(data)}\n`);

const cols = 120, rows = 40;
const term = new Terminal({ cols, rows, allowProposedApi: true, scrollback: 2000 });
const args = ['--no-auto-update', '--no-memory', '--session-id', id, ...extra];
note('spawn', { cwd, id, args, sessionDir });
const child = pty.spawn('grok', args, { name: 'xterm-256color', cols, rows, cwd, env: process.env });
let pending = Promise.resolve();
let paste = false;
child.onData((data) => { if (!paste && data.includes('\x1b[?2004h')) { paste = true; note('BRACKETED PASTE ENABLED (CSI ?2004h seen)'); } pending = pending.then(() => new Promise((done) => term.write(data, done))); });
let exited = false;
child.onExit((e) => { exited = true; note('exit', e); });

async function screen() {
  await pending;
  const buffer = term.buffer.active;
  const out = [];
  for (let y = buffer.viewportY; y < buffer.viewportY + rows; y += 1) out.push(buffer.getLine(y)?.translateToString(true) ?? '');
  return out.filter((line) => line.trim() !== '').join('\n');
}
const records = (file) => { try { return readFileSync(file, 'utf8').split('\n').filter(Boolean); } catch { return []; } };
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const take = (name) => { const file = join(ctl, name); if (!existsSync(file)) return null; const text = readFileSync(file, 'utf8'); rmSync(file); return text; };

let seenUpdates = 0, seenEvents = 0, shots = 0;
const deadline = t0 + Number(lifetime) * 1000;
while (Date.now() < deadline && !exited) {
  await sleep(120);
  const ups = records(join(sessionDir, 'updates.jsonl'));
  for (const line of ups.slice(seenUpdates)) {
    let entry; try { entry = JSON.parse(line); } catch { continue; }
    const update = entry.params?.update ?? {};
    if (update.sessionUpdate === 'hook_execution') continue;
    const brief = JSON.stringify(update);
    note(`UPDATE ${entry.method} ${update.sessionUpdate}`, brief.length > 900 ? brief.slice(0, 900) + '…' : update);
  }
  seenUpdates = ups.length;
  const evs = records(join(sessionDir, 'events.jsonl'));
  for (const line of evs.slice(seenEvents)) {
    let entry; try { entry = JSON.parse(line); } catch { continue; }
    if (/^mcp_|^loop_started$/.test(entry.type)) continue;
    note(`EVENT ${entry.type}`, entry);
  }
  seenEvents = evs.length;
  const send = take('send');
  if (send !== null) { const text = JSON.parse(send); child.write(text); note('SENT', text); }
  const label = take('shot');
  if (label !== null) {
    shots += 1;
    const file = join(outDir, `screen-${String(shots).padStart(2, '0')}-${label.trim()}.txt`);
    writeFileSync(file, await screen());
    note('SHOT', file);
  }
  if (take('quit') !== null) break;
}
if (!exited) { child.write('\x11'); await sleep(1200); if (!exited) child.kill(); }
note('done');
process.exit(0);
