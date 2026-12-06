// Подмена Claude CLI. Не делает сетевых запросов и не пользуется учётной записью.
import { Buffer } from 'node:buffer';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { setInterval } from 'node:timers';

const args = process.argv.slice(2);
const systemPath = args[args.indexOf('--system-prompt-file') + 1];
const cwd = process.cwd();
const files = await readdir(cwd);
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const stdin = Buffer.concat(chunks).toString('utf8');
await writeFile(process.env.MCP_SAMPLING_CAPTURE, JSON.stringify({
  args, cwd, files, stdin, pid: process.pid,
  systemPrompt: await readFile(systemPath, 'utf8'),
  maxTokens: process.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS,
  sessionId: process.env.CLAUDE_CODE_SESSION_ID ?? null,
}));
if (process.env.MCP_SAMPLING_MODE === 'hang') {
  process.on('SIGTERM', () => {});
  setInterval(() => {}, 1000);
} else if (process.env.MCP_SAMPLING_MODE === 'oversize') {
  process.stdout.write('x'.repeat(1024 * 1024));
} else {
  process.stderr.write('fixture private diagnostic');
  process.stdout.write(JSON.stringify({
    type: 'result', subtype: 'success', is_error: false, result: 'fixture answer',
    modelUsage: { 'claude-haiku-fixture': {} },
  }));
}
