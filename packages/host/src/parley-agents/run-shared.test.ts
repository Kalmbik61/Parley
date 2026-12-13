/** То, что `run-shared.ts` решает сам, без CLI и песочницы: подготовка и уборщик подставные. */
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { OwnLoginError, PROVIDERS } from '@parley/core';
import { startSharedRun } from './run-shared.js';

let runDir = '';
beforeEach(async () => {
  runDir = await mkdtemp(path.join(tmpdir(), 'parley-shared-run-'));
  await mkdir(path.join(runDir, 'state'), { recursive: true });
});
afterEach(async () => { await rm(runDir, { recursive: true, force: true }); });

const start = (provider: 'qwen' | 'kimi') => startSharedRun({
  admit: async () => null,
  reap: async () => ({ ok: true, killed: 0, left: 0 }),
  prepare: async () => ({
    command: '/usr/bin/sandbox-exec', args: [], env: {}, cwd: runDir, runService: 'dev.parley.own.test', attempt: runDir,
    state: path.join(runDir, 'state'), proxy: { port: 1, refusals: () => [], close: async () => {} }, finish: async () => null,
  }),
}, {
  entry: PROVIDERS[provider], runDir, projectPath: '/work/app', url: 'http://127.0.0.1:1/agent-run', token: 'run_token',
  system: 'S', prompt: 'Task: x', model: null, binary: provider, version: null, env: {},
});

describe('читающий запуск: решения по потоку и выводу', () => {
  it('Qwen: лимит — с третьей попытки повтора, строка после неё её не прячет', async () => {
    const run = await start('qwen');
    const retry = (attempt: number) => run.spec.stderr!(`Retrying in 60s (attempt ${attempt}/10): [API Error: too many requests]\nRetrying provider attempt (0 buffered tool call(s) discarded).\n`);
    retry(2);
    expect(run.liveFault()).toBeNull();
    retry(3);
    expect(run.liveFault()).toMatchObject({ kind: 'limit' });
    run.spec.exit!(null);
    expect((await run.close(true)).failure).toMatchObject({ reason: 'limit', summary: expect.stringContaining('the agent hit its usage limit') });
  });

  it('вход из подготовки вырезан из строки ошибки CLI раньше, чем она обрезана', async () => {
    const access = `fresh-access-${'k'.repeat(60)}`;
    let later: ((lines: readonly string[]) => void) | undefined;
    const run = await startSharedRun({
      admit: async () => null,
      reap: async () => ({ ok: true, killed: 0, left: 0 }),
      prepare: async (input) => {
        later = input.onSecrets;
        return {
          command: '/usr/bin/sandbox-exec', args: [], env: {}, cwd: runDir, runService: 'dev.parley.own.test', attempt: runDir,
          state: path.join(runDir, 'state'), proxy: { port: 1, refusals: () => [], close: async () => {} }, finish: async () => null,
        };
      },
    }, {
      entry: PROVIDERS.qwen, runDir, projectPath: '/work/app', url: 'http://127.0.0.1:1/agent-run', token: 'run_token',
      system: 'S', prompt: 'Task: x', model: null, binary: 'qwen', version: null, env: {},
    });
    later!([access]);
    expect(run.secrets()).toContain(access);
    // Строка ошибки режется на 320 знаках — посередине токена.
    run.spec.stderr!(`Error: ${'y'.repeat(290)}${access}\n`);
    run.spec.exit!(1);
    const { failure } = await run.close(true);
    expect(failure?.summary).toContain('yyy');
    expect(failure?.summary).not.toContain('fresh-access');
  });

  it('CLI убит сигналом, не кончив ход, — причина называет сигнал', async () => {
    const run = await start('qwen');
    run.spec.exit!(null, 'SIGSEGV');
    expect((await run.close(true)).failure).toMatchObject({ reason: 'other', summary: expect.stringContaining('SIGSEGV') });
  });

  it('вход перестал годиться после допуска — тот же текст, что у own, на языке клиента', async () => {
    const refused = startSharedRun({
      admit: async () => null, locale: () => 'ru',
      prepare: async () => { throw new OwnLoginError('expired', 'stale'); },
    }, {
      entry: PROVIDERS.qwen, runDir, projectPath: '/work/app', url: 'http://127.0.0.1:1/agent-run', token: 'run_token',
      system: 'S', prompt: 'Task: x', model: null, binary: 'qwen', version: null, env: {},
    });
    await expect(refused).rejects.toThrow(/[А-Яа-я]/);
  });

  it('Kimi: приглашение продолжить не обрывает CLI — он выходит сам и дописывает журнал', async () => {
    const run = await start('kimi');
    expect(run.spec.parse(JSON.stringify({ role: 'meta', type: 'session.resume_hint', session_id: 's' }))).toEqual([{ type: 'session', id: 's' }]);
    run.spec.exit!(0);
    expect(await run.close(true)).toEqual({ usage: null, turnLimit: false, failure: null, survived: null });
  });
});
