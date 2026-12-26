#!/usr/bin/env node
// Заглушка Claude Code для e2e режима `own` (план agents v2, задача 11.6). Настоящий CLI в автотестах не запускается никогда.
//
// Запуск `own` узнаётся по `--setting-sources` (его ставит только запуск сессии в копии). Тогда заглушка:
//   1. сверяет то, что даёт запуск `own`: `--setting-sources ''`, `--strict-mcp-config`, точный `--tools`, git без
//      чужой настройки, папку — копию под `agent-copies/`, запрет записи рядом с копией (общая песочница Parley) и токен
//      агентов из дескриптора, а не из окружения; не похоже — отказ с ненулевым кодом;
//   2. ждёт файла-ворот `.parley-tmp/stub-gate` в копии (переменные STUB_* до процесса `own` не доходят, папка работы под
//      песочницей закрыта), пишет файл `agent-note.md` в копию и сдаёт `report(done)` через настоящий сервер MCP Parley
//      из `--mcp-config`;
//   3. остаётся жить и не выходит по SIGHUP: хост останавливает сессию перед захватом и добивает её SIGKILL через
//      3 с — за это время окно показывает «Collecting the changes…».
// Любой другой запуск делегируется stub-echo-agent.mjs, как у stub-claude-337.mjs.

import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const VERSION = '2.1.345';
const OWN_TOOLS = 'Read,Write,Edit,NotebookEdit,Bash,ToolSearch';
/** Сколько ждать ворот: тест открывает их, когда снял карточку в In progress. */
const GATE_MS = 120_000;

const args = process.argv.slice(2);

if (args[0] === '--version') {
  process.stdout.write(`${VERSION} (Claude Code)\n`);
  process.exit(0);
}

const valueAfter = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const sleep = (ms) => new Promise((resolve) => globalThis.setTimeout(resolve, ms));

function refuse(message, code) {
  process.stderr.write(`stub-claude-345: ${message}\n`);
  process.stdout.write(`stub-claude-345 refused: ${message}\r\n`);
  process.exit(code);
}

/** Сервер MCP Parley — ровно как его поднимает Claude Code по `--mcp-config`; ответ — вызов инструмента. */
async function startMcp() {
  const file = valueAfter('--mcp-config');
  if (file === undefined) refuse('no --mcp-config', 2);
  const server = JSON.parse(readFileSync(file, 'utf8')).mcpServers?.parley;
  if (server === undefined) refuse('the MCP config has no parley server', 2);
  const child = spawn(server.command, server.args ?? [], { env: { ...process.env, ...server.env }, stdio: ['pipe', 'pipe', 'inherit'] });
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
  await request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'stub-claude-345', version: VERSION } });
  send({ method: 'notifications/initialized' });
  return { request, stop: () => { child.stdin.end(); child.kill(); } };
}

async function runOwn() {
  // 1. Запуск `own`, а не что-то похожее.
  if (valueAfter('--setting-sources') !== '') refuse('--setting-sources is not empty', 2);
  if (!args.includes('--strict-mcp-config')) refuse('no --strict-mcp-config', 2);
  if (valueAfter('--tools') !== OWN_TOOLS) refuse(`--tools is ${valueAfter('--tools')}`, 2);
  if (process.env.GIT_CONFIG_GLOBAL !== '/dev/null' || process.env.GIT_CONFIG_NOSYSTEM !== '1') refuse('git keeps its global or system settings', 3);
  const copy = process.cwd();
  if (!copy.split(path.sep).includes('agent-copies')) refuse(`the folder ${copy} is not a copy`, 3);
  let escaped = true;
  try {
    writeFileSync(path.join(copy, '..', 'outside.txt'), 'x');
  } catch {
    escaped = false;
  }
  if (escaped) refuse('a write outside the copy was allowed: no sandbox', 7);
  if (JSON.stringify(process.env).includes('sk-ant-oat')) refuse('the token is in the environment', 7);
  const token = readFileSync(Number(process.env.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR), 'utf8');
  if (!token.startsWith('sk-ant-oat01-')) refuse('no agent token', 7);

  // Хост останавливает сессию SIGHUP перед захватом: заглушка его переживает, добивает SIGKILL.
  process.on('SIGHUP', () => {});
  process.on('SIGTERM', () => {});

  process.stdout.write('stub-claude-345: working in the copy\r\n');

  // 2. Ворота, файл в копии, `report(done)`.
  const gate = path.join(copy, '.parley-tmp', 'stub-gate');
  const deadline = Date.now() + GATE_MS;
  while (!existsSync(gate)) {
    if (Date.now() >= deadline) refuse('timed out waiting for the gate', 6);
    await sleep(100);
  }
  writeFileSync(path.join(copy, 'agent-note.md'), 'Written by the own stub in its copy.\n');
  const mcp = await startMcp();
  const result = await mcp.request('tools/call', { name: 'report', arguments: { status: 'done', summary: 'Wrote agent-note.md in the copy.' } });
  const text = (result.content ?? []).map((part) => part.text ?? '').join('');
  mcp.stop();
  if (result.isError === true) refuse(`report failed: ${text}`, 5);
  process.stdout.write('stub-claude-345: reported done\r\n');

  // 3. Ждать остановки хостом.
  globalThis.setInterval(() => {}, 60_000);
}

if (args.includes('--setting-sources')) await runOwn();
else await import('./stub-echo-agent.mjs');
