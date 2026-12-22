import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { closeWorkDb, createWork, readMap } from '@parley/core';
import type { SessionRef } from '@parley/protocol';
import { connectRaw, hello, waitConnected, type TestClient } from '../../test/helpers.js';
import { startHost, type RunningHost } from '../host.js';

// A trusted guest through the whole Host: the real works list, which learns about a new session only a moment after it is written.
let root: string;
let project: string;
let host: RunningHost | undefined;
let client: TestClient | undefined;
let call: (method: string, params: object) => Promise<unknown>;

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'guest-trusted-host-')));
  project = path.join(root, 'folder'); await mkdir(project);
  // A stand-in for Claude Code: it runs the SessionStart command hooks of its settings file, as the real CLI does, and stays open.
  const claude = path.join(root, 'claude');
  await writeFile(claude, `#!${process.execPath}
const { spawnSync } = require('node:child_process'), fs = require('node:fs');
const at = process.argv.indexOf('--settings');
const settings = at < 0 ? {} : JSON.parse(fs.readFileSync(process.argv[at + 1], 'utf8'));
const input = JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup', session_id: process.argv[process.argv.indexOf('--session-id') + 1], cwd: process.cwd() }) + '\\n';
for (const group of settings.hooks?.SessionStart ?? []) for (const hook of group.hooks) if (hook.type === 'command') spawnSync('/bin/sh', ['-c', hook.command], { input });
setInterval(() => {}, 1000);
`);
  await chmod(claude, 0o700);
  vi.stubEnv('PARLEY_CLAUDE_BIN', claude);
  host = await startHost({ home: path.join(root, 'home'), probeVersion: async () => '2.1.347' });
  client = connectRaw(host.paths.socket); await waitConnected(client.socket);
  await hello(client, (await readFile(host.paths.token, 'utf8')).trim());
  let nextId = 1;
  call = async (method, params) => {
    const id = ++nextId; client!.send({ id, method, params });
    for (;;) { const response = await client!.next(); if (response.id !== id) continue; if (response.error) throw new Error(JSON.stringify(response.error)); return response.result; }
  };
});
afterEach(async () => { client?.socket.destroy(); await host?.context.shutdown('test'); closeWorkDb(); vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); });

it('creates a trusted guest on the first try, before the works list has seen the session', async () => {
  const work = await createWork(project, { title: 'Synthetic' });
  await call('trust.grant', { folder: project, by: 'window' });
  const created = await call('guest.sessions.create', { projectPath: project, workId: work.work.id, provider: 'claude', label: 'Synthetic', prompt: '', role: null, mode: 'here', trusted: true }) as { ref: SessionRef };
  expect((await readMap(project, work.work.id)).sessions.find(item => item.id === created.ref.sessionId)).toMatchObject({ lifecycle: 'active', guest: { state: 'prepared' } });
  // The Host gives the guest chat its reader of the agent's work.
  const history = await call('guest.chat.request', { ref: created.ref, message: { type: 'chat.history', afterSeq: 0, limit: 100, includeActivity: true } });
  expect(history).toMatchObject({ type: 'chat.history', activity: [] });
}, 30000);
