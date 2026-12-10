#!/usr/bin/env node
// Заглушка вместо настоящего `claude` для E2E «Run now» агентов Parley (план агентов, задача 3.6). Настоящий агент в
// автотестах не запускается никогда. Заглушка проходит ровно тот путь, который проходит настоящий запуск:
//
//   `--version`            → версия не ниже AGENT_RUN_MIN_VERSIONS (проба хоста и проверка исполнителя);
//   запуск без человека    → стартовое событие потока с витриной ТОЛЬКО из своих инструментов, вызов `read_file` на
//                            маршруте хоста, пауза, `finish` (или без него — вторая форма), событие `result`.
//
// Вторая форма включается переменной окружения `STUB_AGENT_RUN_FORM=no-finish` (имя без префиксов PARLEY_, HARNAS_ и
// CLAUDE_CODE_: исполнитель срезает такие переменные у процесса CLI; эта доходит через окружение самого хоста).
//
// Заглушка — тестовый файл и делает только то, что написано здесь: без оболочки, без дочерних процессов, читает один
// файл (путь после `--mcp-config`) и стучится только на адрес хоста 127.0.0.1 из этого файла. Если запуск не похож на
// запуск агента (чужие аргументы, остались переменные сессии), она отказывается и выходит с ненулевым кодом.

import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

const VERSION = '2.1.337';
const OWN = 'mcp__parley-agent__';
/** Пауза между вызовом `read_file` и `finish`: за неё окно успевает показать «running», а очередь — второй запуск. */
const GOING_MS = 5000;
/** То же правило, что `AGENT_RUN_ENV_DROP` в core: эти переменные в процесс агента попасть не должны. */
const SESSION_ENV = /^(CLAUDECODE$|CLAUDE_CODE_|CLAUDE_EFFORT$|CLAUDE_PID$|PARLEY_|HARNAS_)/;

const args = process.argv.slice(2);

if (args[0] === '--version') {
  process.stdout.write(`${VERSION} (Claude Code)\n`);
  process.exit(0);
}

const refuse = (message, code) => {
  process.stderr.write(`stub-agent-run: ${message}\n`);
  process.exit(code);
};

// Запуск агента без человека: аргументы строго из шаблона хоста.
const valueAfter = (flag) => args[args.indexOf(flag) + 1];
if (!args.includes('-p') || !args.includes('--strict-mcp-config') || valueAfter('--mcp-config') === undefined) {
  refuse('this is not an agent run (-p, --strict-mcp-config and --mcp-config are required)', 2);
}
const leaked = Object.keys(process.env).filter((name) => SESSION_ENV.test(name));
if (leaked.length > 0) refuse(`session variables reached the agent: ${leaked.join(', ')}`, 3);

// Адрес и токен — из файла `--mcp-config`; адрес только loopback и маршрут `/agent-run`.
const config = JSON.parse(readFileSync(valueAfter('--mcp-config'), 'utf8'));
const server = config.mcpServers?.['parley-agent'];
const url = server?.env?.PARLEY_AGENT_RUN_URL;
const token = server?.env?.PARLEY_AGENT_RUN_TOKEN;
if (typeof url !== 'string' || typeof token !== 'string' || !/^http:\/\/127\.0\.0\.1:\d+\/agent-run$/.test(url)) {
  refuse('the config has no loopback agent-run address or token', 4);
}

const noFinish = process.env.STUB_AGENT_RUN_FORM === 'no-finish';
// Живая проверка управляет моментом второго вызова и не даёт стабу закончить до Stop.
const stepsGate = process.env.STUB_AGENT_RUN_STEPS_GATE;
async function waitForGate(file) {
  const deadline = Date.now() + 90_000;
  while (!existsSync(file)) {
    if (Date.now() >= deadline) refuse(`timed out waiting for ${path.basename(file)}`, 6);
    await sleep(50);
  }
}
// Необязательный журнал запусков: тест расписаний считает по нему, сколько раз агент был запущен (`--version` сюда не пишется).
// Имя без префиксов PARLEY_ и HARNAS_, как у `STUB_AGENT_RUN_FORM`; без переменной заглушка ведёт себя как прежде.
if (process.env.STUB_AGENT_RUN_LOG) appendFileSync(process.env.STUB_AGENT_RUN_LOG, `${process.pid}\n`);
const out = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);
const sleep = (ms) => new Promise((resolve) => globalThis.setTimeout(resolve, ms));

/** Вызов инструмента на маршруте хоста: `POST <адрес>/<имя>` с токеном в заголовке. */
async function call(tool, body) {
  const response = await globalThis.fetch(`${url}/${tool}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  if (response.status !== 200) refuse(`${tool} answered ${response.status}: ${text.slice(0, 200)}`, 5);
  return JSON.parse(text);
}

const SESSION = '00000000-0000-4000-8000-0000000000a1';
const text = (delta) => out({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: delta } }, session_id: SESSION, parent_tool_use_id: null });
const toolUse = (id, name, input) => out({ type: 'assistant', message: { type: 'message', role: 'assistant', content: [{ type: 'tool_use', id, name: `${OWN}${name}`, input }] }, session_id: SESSION, parent_tool_use_id: null });
const toolResult = (id, content) => out({ type: 'user', message: { role: 'user', content: [{ tool_use_id: id, type: 'tool_result', content: [{ type: 'text', text: content }] }] }, session_id: SESSION, parent_tool_use_id: null });

// 1. Стартовое событие — раньше любого события модели; витрина только из своих инструментов, сервер один.
out({
  type: 'system', subtype: 'init', session_id: SESSION, cwd: process.cwd(),
  tools: ['read_file', 'list_files', 'search_files', 'finish'].map((name) => `${OWN}${name}`),
  mcp_servers: [{ name: 'parley-agent', status: 'connected' }],
  model: 'claude-stub', claude_code_version: VERSION,
});

// 2. Модель читает файл проекта: событие потока, затем настоящий вызов на хосте.
text('Reading the project README. ');
toolUse('toolu_stub_1', 'read_file', { path: 'README.md' });
const read = await call('read_file', { path: 'README.md' });
toolResult('toolu_stub_1', String(read.text ?? ''));

// 3. Пауза: запуск виден в состоянии «идёт». В сценарии 9.6 второй вызов приходит уже при открытом журнале.
if (stepsGate) {
  await waitForGate(path.join(stepsGate, 'list-files'));
  toolUse('toolu_stub_list', 'list_files', { dir: '.' });
  const listed = await call('list_files', { dir: '.' });
  toolResult('toolu_stub_list', String(listed.text ?? ''));
  // Сценарий останавливает запуск из окна, не давая стабу вызвать finish.
  await sleep(90_000);
  refuse('the gated run was not stopped', 6);
} else {
  await sleep(GOING_MS);
}

if (noFinish) {
  // Вторая форма: модель кончила ход словами и не вызвала `finish`.
  text('I looked around and have nothing to add.');
} else {
  toolUse('toolu_stub_2', 'finish', { outcome: 'done', summary: 'Read README.md: the project looks fine.' });
  await call('finish', { outcome: 'done', summary: 'Read README.md: the project looks fine.' });
  toolResult('toolu_stub_2', 'Recorded. End your turn now.');
  text('Done.');
}

// 4. Завершающая строка потока.
out({
  type: 'result', subtype: 'success', is_error: false, session_id: SESSION, duration_ms: GOING_MS, num_turns: 2,
  result: noFinish ? 'I looked around and have nothing to add.' : 'Done.',
  total_cost_usd: 0.0012, usage: { input_tokens: 120, output_tokens: 34 },
});
process.exit(0);
