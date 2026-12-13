#!/usr/bin/env node
// Заглушка Codex для e2e режима `own` под общей песочницей (план agents v2, задача 12.10): версия 0.177.1 — минимальная для
// `own` (`OWN_COPY_MIN_VERSIONS`). Настоящий CLI в автотестах не запускается никогда.
//
// Запуск `own` идёт под настоящим `sandbox-exec`. Заглушка сверяет это сама (запись рядом с копией закрыта), ждёт
// файла-ворот `.parley-tmp/stub-gate` в копии (окружение собрано из списка разрешённых, а папка работы Parley под профилем
// закрыта, поэтому ворота — в копии; в ветку эта папка не попадает) и делает то, что в нём написано:
//   done — пишет `agent-note.md` в копию и сдаёт `report(done)` через настоящий сервер MCP Parley из `-c mcp_servers.parley=…`;
//   fail — печатает строку ошибки и выходит с кодом 3, как CLI, который не смог продолжать.
//
// `exec` — читающий запуск (этап 13.3, без песочницы): сервер MCP берётся из `$CODEX_HOME/config.toml`, заглушка читает
// README через `read_file`, сдаёт `finish` и пишет поток `codex exec --json`.

import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const VERSION = '0.177.1';
const GATE_MS = 120_000;
const args = process.argv.slice(2);

if (args[0] === '--version') {
  process.stdout.write(`codex-cli ${VERSION}\n`);
  process.exit(0);
}
// Проба ключа прямых инструментов (`codex-tools.ts`): код 0 — ключ знаком.
if (args[0] === 'features') process.exit(0);

function refuse(message, code) {
  process.stdout.write(`Error: stub-codex-own: ${message}\r\n`);
  process.exit(code);
}

const STRING = '"(?:[^"\\\\]|\\\\.)*"';

/** Сервер MCP — как его поднимает Codex по TOML из аргумента или `config.toml`; строки здесь читаются как JSON. */
async function startMcp(table, separator) {
  const command = JSON.parse(new RegExp(`command${separator}(${STRING})`).exec(table)[1]);
  const list = JSON.parse(new RegExp(`args${separator}(\\[(?:${STRING},? ?)*\\])`).exec(table)[1]);
  const env = Object.fromEntries([...new RegExp(`env${separator}\\{((?:[^"}]|${STRING})*)\\}`).exec(table)[1].matchAll(new RegExp(`"?([A-Za-z0-9_]+)"?${separator}(${STRING})`, 'g'))]
    .map((match) => [match[1], JSON.parse(match[2])]));
  const child = spawn(command, list, { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'inherit'] });
  child.on('error', (error) => refuse(`the Parley MCP server did not start: ${error.message}`, 4));
  const pending = new Map();
  let nextId = 1;
  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    const wait = pending.get(message.id);
    if (wait === undefined) return;
    pending.delete(message.id);
    if (message.error !== undefined) wait.reject(new Error(message.error.message));
    else wait.resolve(message.result);
  });
  const send = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  const request = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    send({ id, method, params });
  });
  await request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'stub-codex-own', version: VERSION } });
  send({ method: 'notifications/initialized' });
  return { request };
}

if (args[0] === 'exec') {
  const table = readFileSync(path.join(process.env.CODEX_HOME, 'config.toml'), 'utf8').split('[mcp_servers."parley-agent"]')[1];
  if (table === undefined) refuse('no parley-agent MCP server in config.toml', 2);
  const mcp = await startMcp(table, ' = ');
  const call = async (name, input) => {
    const result = await mcp.request('tools/call', { name, arguments: input });
    const said = (result.content ?? []).map((part) => part.text ?? '').join('');
    if (result.isError === true) refuse(`${name} failed: ${said}`, 5);
    return said;
  };
  const emit = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);
  emit({ type: 'thread.started', thread_id: 'stub-thread' });
  const readme = await call('read_file', { path: 'README.md' });
  const summary = `Read README.md: ${readme.includes('# E2E project') ? 'it names the E2E project' : 'unexpected content'}.`;
  await call('finish', { outcome: 'done', summary });
  emit({ type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: 'Done.' } });
  emit({ type: 'turn.completed', usage: { input_tokens: 120, output_tokens: 30 } });
  process.exit(0);
}

const copy = process.cwd();
if (!copy.split(path.sep).includes('agent-copies')) refuse(`the folder ${copy} is not a copy`, 3);
let escaped = true;
try {
  writeFileSync(path.join(copy, '..', 'outside.txt'), 'x');
} catch {
  escaped = false;
}
if (escaped) refuse('a write outside the copy was allowed: no sandbox', 6);

process.stdout.write('\x1b]0;⠋ Working | stub\x07stub-codex-own: working in the copy\r\n');
const gate = path.join(copy, '.parley-tmp', 'stub-gate');
const deadline = Date.now() + GATE_MS;
while (!existsSync(gate)) {
  if (Date.now() >= deadline) refuse('timed out waiting for the gate', 7);
  await new Promise((resolve) => globalThis.setTimeout(resolve, 100));
}
if (readFileSync(gate, 'utf8').trim() === 'fail') {
  process.stdout.write('Error: the stub service refused the run <b>request 42</b>\r\n');
  process.exit(3);
}

writeFileSync(path.join(copy, 'agent-note.md'), 'Written by the Codex stub in its copy.\n');
const table = args.find((arg) => arg.startsWith('mcp_servers.parley='));
if (table === undefined) refuse('no Parley MCP server in the arguments', 2);
const mcp = await startMcp(table, '=');
const result = await mcp.request('tools/call', { name: 'report', arguments: { status: 'done', summary: 'Wrote agent-note.md in the copy.' } });
if (result.isError === true) refuse(`report failed: ${(result.content ?? []).map((part) => part.text ?? '').join('')}`, 5);
process.stdout.write('stub-codex-own: reported done\r\n');
// Сессию останавливает хост.
globalThis.setInterval(() => {}, 60_000);
