import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Result } from '@parley/protocol';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { RequestInfo } from '../context.js';
import { createProvidersList } from './providers.js';

type Activity = NonNullable<Result<'providers.list'>['providers'][number]['installActivity']>;
let home = '';
beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), 'parley-install-list-'));
  process.env['PARLEY_HOME'] = home;
});
afterEach(async () => {
  delete process.env['PARLEY_HOME'];
  await rm(home, { recursive: true, force: true });
});
const versions = { ready: Promise.resolve(), get: () => null, fresh: async () => null };
const request = {} as RequestInfo;

it('restores host activity when list handlers are recreated and omits it for old hosts and shared CLI rows', async () => {
  const activities = new Map<string, Activity>([
    ['claude', { phase: 'installing' }],
    ['codex', { phase: 'downloading' }],
  ]);
  const installer = { current: (command: string) => activities.get(command) };
  const list = () =>
    createProvidersList(
      versions,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      installer,
    )({}, request);
  const first = (await list()).providers;
  expect(first.find((row) => row.id === 'claude')?.installActivity).toEqual({
    phase: 'installing',
  });
  expect(first.find((row) => row.id === 'codex')?.installActivity).toEqual({
    phase: 'downloading',
  });
  expect(first.find((row) => row.id === 'glm')).not.toHaveProperty('installActivity');
  activities.set('claude', { phase: 'failed' });
  activities.set('codex', { phase: 'succeeded' });
  const reopened = (await list()).providers;
  expect(reopened.find((row) => row.id === 'claude')?.installActivity).toEqual({ phase: 'failed' });
  expect(reopened.find((row) => row.id === 'codex')?.installActivity).toEqual({
    phase: 'succeeded',
  });
  expect(
    (await createProvidersList(versions)({}, request)).providers.every(
      (row) => !('installActivity' in row),
    ),
  ).toBe(true);
});

it('reads activity after all asynchronous list fields settle', async () => {
  let phase: Activity['phase'] = 'downloading';
  const updates = {
    current: async (command: string) => {
      if (command === 'codex') {
        await new Promise<void>((resolve) => setTimeout(resolve, 10));
        phase = 'succeeded';
      }
      return null;
    },
  };
  const list = createProvidersList(
    versions,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    updates,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    { current: () => ({ phase }) },
  );
  const result = await list({}, request);
  expect(result.providers.find((row) => row.id === 'claude')?.installActivity).toEqual({
    phase: 'succeeded',
  });
});
