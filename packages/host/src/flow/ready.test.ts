/** Готовность агента к этапу (7.3б): причина до запуска, а не сбой после него. */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ProviderLimits } from '@parley/core';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { hostText } from '../host-text.js';
import { createFlowReady, type FlowAgentChoice, type FlowReadyDeps } from './ready.js';

let home = '';
beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), 'parley-flow-ready-'));
  vi.stubEnv('PARLEY_HOME', home);
  await writeFile(path.join(home, 'providers.json'), JSON.stringify({ own: { badge: 'Own CLI', command: 'own', args: ['{prompt}'], resumeArgs: ['{prompt}'] } }));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

const window = (usedPercent: number, resetsAt: string | null) => ({ usedPercent, resetsAt });
const limits = (fiveHour: unknown, week: unknown) => ({ at: '2026-12-25T10:00:00.000Z', fiveHour, week }) as ProviderLimits;
const ask = (choice: Partial<FlowAgentChoice> = {}, deps: Partial<FlowReadyDeps> = {}) =>
  createFlowReady({ ready: async () => null, limits: () => null, trust: async () => null, ...deps })('/project', { provider: 'claude', model: null, permissionMode: 'ask', ...choice });

it('готовый агент проходит, неготовый получает причину по порядку: запись, вход, доверие, лимит', async () => {
  expect(await ask({ model: 'opus' })).toBeNull();
  expect(await ask({ provider: 'nobody' })).toMatchObject({ reason: 'setup' });
  const signedOut = { ready: async () => 'Sign in first' };
  const own = await ask({ provider: 'own' }, signedOut);
  expect(own).toMatchObject({ reason: 'setup', text: { english: expect.stringContaining('{mcpConfig}') as unknown } });
  expect((own!.text as ReturnType<typeof hostText>).in('ru')).toContain('Own CLI не сможет сдать результат');
  const untrusted = { trust: async () => hostText('scheduledSessionTrust') };
  expect(await ask({}, { ...signedOut, ...untrusted })).toEqual({ reason: 'setup', text: 'Sign in first' });
  expect(await ask({}, untrusted)).toMatchObject({ reason: 'setup', text: { english: expect.stringContaining('Trust the project folder in Claude') as unknown } });
});

it('исчерпанный лимит называет, когда освободятся все занятые окна', async () => {
  const [early, late] = ['2026-12-25T12:00:00.000Z', '2026-12-28T12:00:00.000Z'];
  const at = (fiveHour: unknown, week: unknown) => ask({}, { limits: () => limits(fiveHour, week) });
  expect(await at(window(99, early), null)).toBeNull();
  expect(await at(window(100, early), window(40, late))).toMatchObject({ reason: 'limit', resetAt: early });
  expect(await at(window(100, early), window(100, late))).toMatchObject({ reason: 'limit', resetAt: late });
  expect(await at(window(100, null), window(100, late))).toMatchObject({ reason: 'limit', resetAt: null });
});
