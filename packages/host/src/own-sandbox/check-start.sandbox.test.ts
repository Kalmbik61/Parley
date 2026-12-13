/**
 * Пробы на старте хоста (12.2, правка по критике 12.4): временная связка ключей не создаётся — `security create-keychain`
 * добавила бы её в список поиска человека, и при сбое хоста она там осталась бы. Проба связки — в `probes.sandbox.test.ts`.
 * Прогон — с параметрами старта, но на фикстурном доме; `spawnSync` записывается.
 */
import * as childProcess from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { SANDBOX_EXEC } from '@parley/core';

const calls: Array<{ command: string; args: readonly string[] }> = [];
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof childProcess>();
  return {
    ...actual,
    spawnSync: ((command: string, args: readonly string[], ...rest: unknown[]) => {
      calls.push({ command, args: args ?? [] });
      return (actual.spawnSync as (...all: unknown[]) => unknown)(command, args, ...rest);
    }) as typeof actual.spawnSync,
  };
});

const { ownSandboxStartProbeOptions } = await import('./check.js');
const { runOwnProbes } = await import('./probes.js');

function sandboxUnavailable(): string | undefined {
  if (process.platform !== 'darwin') return 'not macOS';
  const probe = childProcess.spawnSync(SANDBOX_EXEC, ['-p', '(version 1)(allow default)(deny file-write* (literal "/parley-nonexistent-probe"))', '/usr/bin/true'], { encoding: 'utf8' });
  return probe.status === 0 ? undefined : `sandbox-exec unavailable: ${(probe.stderr || String(probe.error)).trim()}`;
}
const unavailable = sandboxUnavailable();
if (unavailable !== undefined) console.warn(`own sandbox start check: sandbox tests skipped — ${unavailable}`);

const BASE = fileURLToPath(new URL('../../../../.parley/', import.meta.url));

describe('пробы старта хоста без временной связки ключей', () => {
  it('параметры старта: настоящий дом, keychain: false', () => {
    expect(ownSandboxStartProbeOptions()).toMatchObject({ targets: 'human', keychain: false });
  });

  it.skipIf(unavailable !== undefined)('прогон с параметрами старта (дом — фикстурный): security create-keychain не вызывается, пробы связки нет', async () => {
    calls.length = 0;
    const report = await runOwnProbes({ ...ownSandboxStartProbeOptions(), base: BASE, targets: 'fixture' });
    expect(report.rows.length).toBeGreaterThan(0);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.filter((call) => call.command === '/usr/bin/security')).toEqual([]);
    expect(report.rows.map((row) => row.probe)).not.toContain('keychain-read');
  }, 120_000);
});
