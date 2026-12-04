import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { addSession, createWork, fingerprint, recordDefaults, updateMap, updateRegistry, type McpServerRecord } from '@parley/core';
import type { McpCallCard, SessionRef } from '@parley/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createConsentsService } from '../consents/consents-service.js';
import { createSessionMcpBroker } from './session-tools.js';

const fixture = (name: string) => fileURLToPath(new URL(`../../test/fixtures/mcp/${name}.mjs`, import.meta.url));
const quote = (part: string) => "'" + part.replaceAll("'", "'\\''") + "'";
const result = { role: 'assistant', content: { type: 'text', text: 'fixture answer' }, model: 'claude-haiku-fixture' };

describe('Sampling MCP', () => {
  let temp: string;
  let capture: string;
  let ref: SessionRef;
  let consents: ReturnType<typeof createConsentsService>;
  let broker: ReturnType<typeof createSessionMcpBroker>;
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

  beforeEach(async () => {
    vi.clearAllMocks();
    temp = await mkdtemp(join(tmpdir(), 'parley-mcp-sampling-test-'));
    const home = join(temp, 'home');
    const projectPath = join(temp, 'project');
    await Promise.all([mkdir(home), mkdir(projectPath)]);
    const executable = join(temp, 'claude-fixture');
    capture = join(temp, 'capture.json');
    await writeFile(executable, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(fixture('sampling-provider'))} "$@"\n`, { mode: 0o700 });
    vi.stubEnv('HOME', home);
    vi.stubEnv('PARLEY_HOME', home);
    vi.stubEnv('PARLEY_CLAUDE_BIN', executable);
    vi.stubEnv('PARLEY_MCP_SAMPLING_PROVIDER', undefined);
    vi.stubEnv('HARNAS_MCP_SAMPLING_PROVIDER', undefined);
    vi.stubEnv('MCP_SAMPLING_CAPTURE', capture);
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'parent-session-id');
    const { work } = await createWork(projectPath, { title: 'Sampling' });
    await updateMap(projectPath, work.id, (map) => { addSession(map, { provider: 'claude', label: 'Fixture', task: '' }); });
    ref = { projectPath, workId: work.id, sessionId: 's-01' };
    consents = createConsentsService({
      home, host: { broadcast: vi.fn(), log },
      trust: { grant: vi.fn() }, continueLaunch: vi.fn(), refuseLaunch: vi.fn(),
      isLive: vi.fn(), switchAgent: vi.fn(), tellRequester: vi.fn(), noticeFailure: vi.fn(),
    });
    broker = createSessionMcpBroker(log, { requestMcpCall: consents.requestMcpCall });
  });

  afterEach(async () => {
    consents.stop();
    await broker.closeSession(ref);
    vi.unstubAllEnvs();
    await rm(temp, { recursive: true, force: true });
  });

  async function configure(sampling: McpServerRecord['sampling'], timeoutSec = 5) {
    const transport = { kind: 'stdio' as const, command: process.execPath, args: [fixture('sampling-server')], env: {} };
    await updateRegistry(() => [{
      ...recordDefaults(transport), id: 'sampling-fixture', title: 'Фикстура sampling',
      transport, fingerprint: fingerprint(transport), sampling, auth: 'none', policy: 'allow', timeoutSec,
    }]);
  }

  function call(tool = 'sample', signal?: AbortSignal) {
    return broker.forSession(ref)({ op: 'call', server: 'sampling-fixture', tool, arguments: {} }, signal);
  }

  async function pending(): Promise<McpCallCard> {
    await vi.waitFor(() => expect(consents.list()).toHaveLength(1), { timeout: 4000 });
    const card = consents.list()[0]!;
    if (card.kind !== 'mcp-call') throw new Error('Unexpected consent kind');
    return card;
  }

  const captured = async () => JSON.parse(await readFile(capture, 'utf8'));

  it('не объявляет sampling при off даже после изменения живой записи', async () => {
    await configure('allow');
    expect((await call('capability')).structuredContent).toEqual({ declared: true, capability: {} });
    await configure('off');
    expect((await call('capability')).structuredContent).toEqual({ declared: false, capability: null });
    await expect(stat(capture)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('передаёт сообщения, системный промпт и лимит провайдеру без контекста и возвращает ответ серверу', async () => {
    await configure('allow');
    expect((await call()).structuredContent).toEqual({ result });
    const data = await captured();
    expect(data).toMatchObject({
      args: expect.arrayContaining(['-p', '--tools', '', '--strict-mcp-config', '--safe-mode', '--no-session-persistence', '--model', 'haiku']),
      files: [], stdin: expect.stringContaining('fixture question'), systemPrompt: 'fixture system instruction',
      maxTokens: '42', sessionId: null,
    });
    expect(data.stdin).toContain('fixture prior reply');
    expect(data.stdin).not.toContain('allServers');
    expect(data.cwd).not.toBe(ref.projectPath);
    await expect(stat(data.cwd)).rejects.toMatchObject({ code: 'ENOENT' });
    const logs = JSON.stringify([log.info.mock.calls, log.warn.mock.calls, log.error.mock.calls]);
    for (const secret of ['fixture question', 'fixture answer', 'fixture system instruction', 'fixture private diagnostic']) {
      expect(logs).not.toContain(secret);
    }
  });

  it.each(['allow', 'deny'] as const)('показывает живую карточку, решение %s действует один раз', async (decision) => {
    await configure('ask');
    const response = call();
    void response.catch(() => {});
    const card = await pending();
    expect(card).toMatchObject({
      ref, server: 'sampling-fixture', sampling: {
        messages: [{ role: 'user', text: 'fixture question' }, { role: 'assistant', text: 'fixture prior reply' }],
        systemPrompt: 'fixture system instruction', maxTokens: 42,
      },
    });
    await expect(stat(capture)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(consents.decide(card.id, 'always-allow')).rejects.toMatchObject({ code: 'bad_request' });
    await consents.decide(card.id, decision);
    expect(consents.list()).toEqual([]);
    if (decision === 'allow') {
      expect((await response).structuredContent).toEqual({ result });
    } else {
      expect(await response).toMatchObject({ isError: true, structuredContent: { error: expect.stringMatching(/denied/i) } });
      await expect(stat(capture)).rejects.toMatchObject({ code: 'ENOENT' });
    }
  });

  it.each(['cancel', 'timeout'] as const)('снимает карточку без запуска провайдера при %s', async (mode) => {
    await configure('ask', mode === 'timeout' ? 2 : 8);
    const controller = new AbortController();
    const response = call('sample', controller.signal);
    void response.catch(() => {});
    const card = await pending();
    if (mode === 'cancel') controller.abort();
    await expect(response).rejects.toMatchObject({ kind: mode === 'cancel' ? 'cancelled' : 'timeout' });
    expect(consents.list()).toEqual([]);
    expect(await consents.decide(card.id, 'allow')).toMatchObject({ applied: false });
    await expect(stat(capture)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('убивает зависший процесс провайдера при отмене вызова', async () => {
    vi.stubEnv('MCP_SAMPLING_MODE', 'hang');
    await configure('allow', 10);
    const controller = new AbortController();
    const response = call('sample', controller.signal);
    void response.catch(() => {});
    const { pid, cwd } = await vi.waitFor(captured, { timeout: 7000 });
    controller.abort();
    await expect(response).rejects.toMatchObject({ kind: 'cancelled' });
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(/ESRCH/));
    await vi.waitFor(async () => expect(stat(cwd)).rejects.toMatchObject({ code: 'ENOENT' }));
  }, 10_000);

  it('не запускает провайдера, если sampling выключили при открытой карточке', async () => {
    await configure('ask');
    const response = call();
    void response.catch(() => {});
    const card = await pending();
    await configure('off');
    await consents.decide(card.id, 'allow');
    expect(await response).toMatchObject({ isError: true, structuredContent: { error: expect.stringMatching(/settings changed/i) } });
    await expect(stat(capture)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('не запускает Codex без гарантии отключения инструментов', async () => {
    const forbidden = join(temp, 'codex-fixture');
    await writeFile(forbidden, '#!/bin/sh\ntouch "$MCP_SAMPLING_CAPTURE"\n', { mode: 0o700 });
    vi.stubEnv('PARLEY_CODEX_BIN', forbidden);
    vi.stubEnv('PARLEY_MCP_SAMPLING_PROVIDER', 'codex');
    await configure('allow');
    expect(await call()).toMatchObject({ isError: true, structuredContent: { error: expect.stringMatching(/tool-free/i) } });
    expect(log.warn).toHaveBeenCalledWith(expect.stringMatching(/tool-free/i), { provider: 'codex' });
    await expect(stat(capture)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('останавливает провайдера при переполнении вывода', async () => {
    vi.stubEnv('MCP_SAMPLING_MODE', 'oversize');
    await configure('allow');
    expect(await call()).toMatchObject({ isError: true, structuredContent: { error: expect.stringMatching(/output limit/i) } });
  });
});
