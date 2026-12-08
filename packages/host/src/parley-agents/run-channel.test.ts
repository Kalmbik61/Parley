/**
 * Приёмка этапа 2 плана агентов: канал инструментов запуска целиком, без модели. Настоящие: сервер хуков хоста с
 * маршрутами запуска, токены, исполнитель файловых инструментов, временный репозиторий git и сервер MCP режима запуска
 * из core; клиент MCP подключён к нему через `InMemoryTransport`. Последний сценарий поднимает настоящий процесс
 * сервера MCP по тексту `agentRunMcpJson`, чтобы в приёмку входили выбор режима и сама конфигурация запуска.
 */

import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { devNull, tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AGENT_RUN_MCP_NAME,
  ENV_PREFIX,
  LEGACY_ENV_PREFIX,
  RUN_GONE,
  RUN_UNREACHABLE,
  agentRunMcpJson,
  createAgentRunServer,
  runToolNames,
} from '@parley/core';
import type { Log } from '../log.js';
import { createHookServer, type HookServer } from '../hooks/hook-server.js';
import { AGENT_RUN_PATH, createRunEndpoint } from './run-endpoint.js';
import { createRunTokens, type RunAdmission } from './run-tokens.js';
import { createRunTools } from './run-tools.js';

const silentLog = (): Log => ({ info: () => {}, warn: () => {}, error: () => {} });

const hookServers: HookServer[] = [];
const clients: Client[] = [];
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
  await Promise.all(hookServers.splice(0).map((server) => server.close()));
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** Свой git теста: глобальная настройка разработчика и его переменные `GIT_*` на репозиторий не влияют. */
function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' },
  });
}

/** Репозиторий с одним коммитом: свой файл проекта, закрытый запретами отслеживаемый файл и отметка проекта. */
async function makeProject(marker: string): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'run-channel-'));
  dirs.push(root);
  git(root, 'init', '-q');
  git(root, 'config', 'user.name', 'Test Author');
  git(root, 'config', 'user.email', 'author@example.test');
  git(root, 'config', 'commit.gpgsign', 'false');
  await mkdir(path.join(root, 'src'), { recursive: true });
  await writeFile(path.join(root, 'src/app.ts'), `const ${marker} = 1;\nconst other = 2;\n`);
  await writeFile(path.join(root, `only-${marker}.txt`), `${marker}\n`);
  await writeFile(path.join(root, '.env.example'), 'EXAMPLE_VALUE=1\n');
  git(root, 'add', '--', '.');
  git(root, 'commit', '-q', '-m', `${marker} commit`);
  return root;
}

/** Хост запуска: настоящий сервер хуков с маршрутами `/agent-run/*`. */
async function bootHost() {
  const tokens = createRunTokens();
  const endpoint = createRunEndpoint({ log: silentLog(), tokens, tool: createRunTools() });
  const server = createHookServer({ log: silentLog(), onHook: () => {}, routes: endpoint.routes() });
  hookServers.push(server);
  await server.listen();
  const origin = server.origin();
  if (origin === null) throw new Error('the hook server does not listen');
  /** Выдаёт токен запуска и подключает клиента MCP к серверу запуска из core, который ходит на хост по HTTP. */
  const openRun = async (admission: RunAdmission): Promise<{ client: Client; token: string }> => {
    const token = tokens.issue(admission);
    const mcp = createAgentRunServer({ url: `${origin}${AGENT_RUN_PATH}`, token });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await mcp.connect(serverSide);
    const client = new Client({ name: 'run-channel-test', version: '0' });
    await client.connect(clientSide);
    clients.push(client);
    return { client, token };
  };
  /**
   * Выдаёт токен и запускает сервер MCP как процесс ровно так, как велит конфиг `agentRunMcpJson`: команда, аргументы и
   * окружение берутся из его текста. Окружение родителя урезано до того, что нужно для старта, плюс переменные помощника
   * под обоими префиксами на мёртвый адрес: настоящий процесс не должен уйти в режим помощника. Окружение из конфига
   * кладётся поверх, как это делает провайдер при запуске сервера из `--mcp-config`.
   */
  const openProcessRun = async (admission: RunAdmission, decoys: Record<string, string>): Promise<Client> => {
    const token = tokens.issue(admission);
    const config = JSON.parse(agentRunMcpJson({ url: `${origin}${AGENT_RUN_PATH}`, token })) as {
      mcpServers: Record<string, { type: string; command: string; args: string[]; env: Record<string, string> }>;
    };
    expect(Object.keys(config.mcpServers)).toEqual([AGENT_RUN_MCP_NAME]);
    const entry = config.mcpServers[AGENT_RUN_MCP_NAME];
    if (entry === undefined) throw new Error('the config has no run server');
    expect(entry.type).toBe('stdio');
    const parent: Record<string, string> = { PATH: process.env.PATH ?? '/usr/bin:/bin' };
    if (process.env.SystemRoot !== undefined) parent.SystemRoot = process.env.SystemRoot;
    const transport = new StdioClientTransport({ command: entry.command, args: entry.args, env: { ...parent, ...decoys, ...entry.env }, stderr: 'pipe' });
    const client = new Client({ name: 'run-channel-process-test', version: '0' });
    // Закрытие клиента закрывает транспорт и завершает процесс; `afterEach` делает это для каждого клиента из списка.
    clients.push(client);
    await client.connect(transport);
    return client;
  };
  return { tokens, openRun, openProcessRun };
}

const admissionOf = (runId: string, projectPath: string, groups: Parameters<typeof runToolNames>[0]): RunAdmission => ({
  runId,
  agent: 'reviewer',
  projectPath,
  tools: runToolNames(groups),
});

const textOf = (result: Awaited<ReturnType<Client['callTool']>>): string => (result.content as Array<{ text: string }>)[0]?.text ?? '';
const namesOf = async (client: Client): Promise<string[]> => (await client.listTools()).tools.map((tool) => tool.name);

describe('канал запуска агента от модели до файла (приёмка этапа 2)', () => {
  it('допущенные инструменты видны, файл читается, закрытый файл отказан, итог записан, после него — отказ', async () => {
    const project = await makeProject('alpha');
    const { tokens, openRun } = await bootHost();
    const { client } = await openRun(admissionOf('run-1', project, ['files']));

    expect(await namesOf(client)).toEqual(runToolNames(['files']));

    const read = await client.callTool({ name: 'read_file', arguments: { path: 'src/app.ts' } });
    expect(read.isError).toBeUndefined();
    expect(textOf(read)).toBe('Lines 1-2 of 2\n1\tconst alpha = 1;\n2\tconst other = 2;');

    const denied = await client.callTool({ name: 'read_file', arguments: { path: '.env.example' } });
    expect(denied.isError).toBe(true);
    expect(textOf(denied)).toBe('No such tracked file.');
    expect(textOf(denied)).not.toContain('EXAMPLE_VALUE');

    const finished = await client.callTool({ name: 'finish', arguments: { outcome: 'done', summary: 'Read the file.' } });
    expect(finished.isError).toBeUndefined();
    expect(textOf(finished)).toBe('Recorded. End your turn now.');

    const record = tokens.peek('run-1');
    expect(record.calls).toBe(2);
    expect(record.toolRefs.map(({ tool, ok }) => ({ tool, ok }))).toEqual([
      { tool: 'read_file', ok: true },
      { tool: 'read_file', ok: false },
    ]);
    expect(record.finish).toEqual({ outcome: 'done', summary: 'Read the file.' });

    const late = await client.callTool({ name: 'read_file', arguments: { path: 'src/app.ts' } });
    expect(late.isError).toBe(true);
    expect(textOf(late)).toBe('The run has already finished.');
    expect(tokens.peek('run-1').calls).toBe(2);
  });

  it('инструмент вне допуска: хост отвечает 403, модель получает ошибку, записей нет', async () => {
    const project = await makeProject('alpha');
    const { tokens, openRun } = await bootHost();
    const { client } = await openRun(admissionOf('run-2', project, ['files']));

    const result = await client.callTool({ name: 'git_log', arguments: {} });
    expect(result.isError).toBe(true);
    // 403 приходит без тела: сервер запуска называет статус сам.
    expect(textOf(result)).toBe('Parley answered 403');
    expect(tokens.peek('run-2')).toEqual({ calls: 0, toolRefs: [], finish: null });

    // Отказ — ответ живого хоста: он не считается «хост недоступен».
    const next = await client.callTool({ name: 'git_log', arguments: {} });
    expect(textOf(next)).toBe('Parley answered 403');
  });

  it('снятый токен: первый вызов — «недоступен», второй — «Parley ушёл», список пуст', async () => {
    const project = await makeProject('alpha');
    const { tokens, openRun } = await bootHost();
    const { client } = await openRun(admissionOf('run-3', project, ['files']));
    expect(await namesOf(client)).toEqual(runToolNames(['files']));

    tokens.revoke('run-3');

    const first = await client.callTool({ name: 'read_file', arguments: { path: 'src/app.ts' } });
    expect(first.isError).toBe(true);
    expect(textOf(first)).toBe(RUN_UNREACHABLE);
    const second = await client.callTool({ name: 'read_file', arguments: { path: 'src/app.ts' } });
    expect(second.isError).toBe(true);
    expect(textOf(second)).toBe(RUN_GONE);
    expect(await namesOf(client)).toEqual([]);
    expect(tokens.peek('run-3').calls).toBe(0);
  });

  it('два запуска: у каждого свой токен, свои инструменты и свой проект', async () => {
    const projectA = await makeProject('alpha');
    const projectB = await makeProject('beta');
    const { tokens, openRun } = await bootHost();
    const a = await openRun(admissionOf('run-a', projectA, ['files']));
    const b = await openRun(admissionOf('run-b', projectB, ['files', 'git']));
    expect(a.token).not.toBe(b.token);

    expect(await namesOf(a.client)).toEqual(runToolNames(['files']));
    expect(await namesOf(b.client)).toEqual(runToolNames(['files', 'git']));

    const listedA = textOf(await a.client.callTool({ name: 'list_files', arguments: {} })).split('\n');
    const listedB = textOf(await b.client.callTool({ name: 'list_files', arguments: {} })).split('\n');
    expect(listedA).toContain('only-alpha.txt');
    expect(listedA).not.toContain('only-beta.txt');
    expect(listedB).toContain('only-beta.txt');
    expect(listedB).not.toContain('only-alpha.txt');

    expect(textOf(await a.client.callTool({ name: 'read_file', arguments: { path: 'only-beta.txt' } }))).toBe('No such tracked file.');
    expect(textOf(await b.client.callTool({ name: 'read_file', arguments: { path: 'only-beta.txt' } }))).toBe('Lines 1-1 of 1\n1\tbeta');

    const history = textOf(await b.client.callTool({ name: 'git_log', arguments: {} }));
    expect(history).toContain('\tbeta commit');
    expect(history).not.toContain('alpha commit');
    const forbidden = await a.client.callTool({ name: 'git_log', arguments: {} });
    expect(forbidden.isError).toBe(true);
    expect(textOf(forbidden)).toBe('Parley answered 403');

    // Записи ведутся отдельно: у A два исполненных вызова (отказ 403 не исполнялся), у B три; снятие токена A второго не касается.
    expect(tokens.peek('run-a').calls).toBe(2);
    expect(tokens.peek('run-b').calls).toBe(3);
    tokens.revoke('run-a');
    expect(textOf(await b.client.callTool({ name: 'read_file', arguments: { path: 'src/app.ts', limit: 1 } }))).toBe('Lines 1-1 of 2\n1\tconst beta = 1;\n(More lines follow; continue from offset 2.)');
  });

  it('настоящий процесс сервера MCP по конфигу agentRunMcpJson: режим запуска побеждает переменные помощника, инструменты и итог дошли до хоста', async () => {
    const project = await makeProject('alpha');
    const { tokens, openProcessRun } = await bootHost();
    // Мёртвый локальный адрес: попади процесс в режим помощника, список инструментов был бы другим, а вызовы не дошли бы до хоста.
    const dead = 'http://127.0.0.1:1';
    const decoys = Object.fromEntries(
      [ENV_PREFIX, LEGACY_ENV_PREFIX].flatMap((prefix) => [
        [`${prefix}ASSISTANT_URL`, dead],
        [`${prefix}ASSISTANT_TOKEN`, 'decoy-token'],
      ]),
    );
    const client = await openProcessRun(admissionOf('run-p', project, ['files']), decoys);

    expect(await namesOf(client)).toEqual(runToolNames(['files']));
    const read = await client.callTool({ name: 'read_file', arguments: { path: 'src/app.ts', limit: 1 } });
    expect(read.isError).toBeUndefined();
    expect(textOf(read)).toBe('Lines 1-1 of 2\n1\tconst alpha = 1;\n(More lines follow; continue from offset 2.)');
    const finished = await client.callTool({ name: 'finish', arguments: { outcome: 'done', summary: 'Read through the real process.' } });
    expect(finished.isError).toBeUndefined();

    const record = tokens.peek('run-p');
    expect(record.calls).toBe(1);
    expect(record.finish).toEqual({ outcome: 'done', summary: 'Read through the real process.' });
  }, 30_000);
});
