import { createRequire } from 'node:module';
import { writeFileSync, appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
const root = fileURLToPath(new URL('../../../', import.meta.url));
const out = fileURLToPath(new URL('./active/', import.meta.url));
const require = createRequire(root + 'packages/host/package.json');
const { spawn } = require('node-pty');
const { Terminal } = require('@xterm/headless');
const cols = Number(process.argv[2] || 120), rows = Number(process.argv[3] || 40);
const term = new Terminal({ cols, rows, allowProposedApi: true });
const args = ['-C', root, '-m', 'gpt-6.1-sol', '-c', 'model_reasoning_effort="low"', '-c', 'project_doc_max_bytes=0', '-c', 'developer_instructions="For this UI probe, call the requested question tool once, then run sleep 45 in the shell and wait for completion. Do nothing else."', '--disable', 'hooks'];
const binary = process.argv[4] || 'codex';
process.stdin.setRawMode?.(true);
const child = spawn(binary, args, { cwd: root, cols, rows, name: 'xterm-256color', env: { ...process.env, TERM: 'xterm-256color' } });
term.onData(data => child.write(data));
let sequence = 0;
child.onData(data => term.write(data, () => { const b = term.buffer.active; const text = Array.from({length: term.rows}, (_, i) => b.getLine(b.baseY + i)?.translateToString(true).trimEnd() || '').join('\n') + '\n'; if (/Queued follow-up inputs|Question \d|Which colou?r|Which color/.test(text)) { writeFileSync(out + `auto-${cols}x${rows}-${String(sequence++).padStart(3, '0')}.txt`, text); } }));
child.onExit(e => setTimeout(() => { const b = term.buffer.active; const text = Array.from({length: term.rows}, (_, i) => b.getLine(b.baseY + i)?.translateToString(true) || '').join('\n'); writeFileSync(out + `exit-${cols}x${rows}.txt`, text); console.log(text, JSON.stringify({exit: e})); process.exit(); }, 100));
writeFileSync(out + `pids-${cols}x${rows}.json`, JSON.stringify({ harness: process.pid, codex: child.pid }));
writeFileSync(out + `probe-${cols}x${rows}.json`, JSON.stringify({ cols, rows, binary, args, capturedAt: new Date().toISOString() }, null, 2) + '\n');
const view = () => { const b = term.buffer.active; return Array.from({length: term.rows}, (_, i) => b.getLine(b.baseY + i)?.translateToString(true).trimEnd() || '').join('\n') + '\n'; };
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
createInterface({ input: process.stdin }).on('line', async line => {
  const c = JSON.parse(line);
  if (c.key) { child.write(c.key); appendFileSync(out + `actions-${cols}x${rows}.jsonl`, JSON.stringify(c) + '\n'); }
  if (c.snap) {
    const b = term.buffer.active;
    const text = Array.from({ length: term.rows }, (_, i) => b.getLine(b.baseY + i)?.translateToString(true).trimEnd() || '').join('\n') + '\n';
    writeFileSync(out + c.snap + '.txt', text);
    console.log(text);
  }
  if (c.steps) {
    for (const step of c.steps) {
      if (step.wait) {
        let n = 0;
        while (!view().includes(step.wait) && n++ < 200) await delay(50);
        if (!view().includes(step.wait)) { console.log('Timed out waiting for ' + step.wait); break; }
      }
      if (step.resize) { child.resize(...step.resize); term.resize(...step.resize); }
      if (step.paste) step.key = '\x1b[200~' + step.paste.repeat(step.repeat || 1) + '\x1b[201~';
      if (step.key) { child.write(step.key); appendFileSync(out + `actions-${cols}x${rows}.jsonl`, JSON.stringify(step) + '\n'); }
      await delay(step.delay ?? 200);
      if (step.snap) { writeFileSync(out + step.snap + '.txt', view()); console.log(step.snap + '\n' + view()); }
    }
  }
  if (c.quit) child.kill();
}).on('close', () => child.kill());
console.log('PTY ready; send JSON key/snap/quit commands.');
