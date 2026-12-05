import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { connectRaw, hello, removeHome, tempHome, waitConnected, type RawMessage, type TestClient } from '../../test/helpers.js';
import { startHost, type RunningHost } from '../host.js';
import { hostPaths } from '../paths.js';

let host: RunningHost | undefined;
let client: TestClient | undefined;
const dirs: string[] = [];
afterEach(async () => {
  client?.close();
  await host?.context.shutdown('test-cleanup').catch(() => {});
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

// A native TUI that writes its journal the way Grok does, and stays alive.
const stub = `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('grok 1.0.97 (945b2101f8a1)'); process.exit(0); }
if (args.join(' ') === '--no-auto-update inspect --json') {
  const configPath = path.join(process.env.HOME, '.claude.json');
  const mcpServers = Object.entries(JSON.parse(fs.readFileSync(configPath, 'utf8')).mcpServers).map(([name, server]) => ({
    name, target: server.command, transport: 'stdio', vendor: 'claude', compatibilityStatus: 'enabled',
    source: { type: 'claudeJson', path: configPath } }));
  console.log(JSON.stringify({ mcpServers }));
  process.exit(0);
}
if (args.includes('agent')) {
  require('node:readline').createInterface({ input: process.stdin }).on('line', (input) => console.log(JSON.stringify(
    { jsonrpc: '2.0', id: JSON.parse(input).id, result: { protocolVersion: 1, authMethods: [{ id: 'cached_token' }] } })));
  return;
}
const at = args.indexOf('--session-id');
if (at === -1) process.exit(2);
const id = args[at + 1];
const dir = path.join(process.env.GROK_HOME, 'sessions', encodeURIComponent(process.cwd()), id);
fs.mkdirSync(dir, { recursive: true });
const line = (update) => JSON.stringify({ timestamp_us: Date.now() * 1000, method: 'session/update', params: { sessionId: id, update } }) + '\\n';
fs.writeFileSync(path.join(dir, 'events.jsonl'),
  JSON.stringify({ ts: new Date().toISOString(), type: 'turn_started', turn_number: 0 }) + '\\n');
fs.writeFileSync(path.join(dir, 'updates.jsonl'),
  line({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'typed in the TUI' }, _meta: { promptIndex: 0 } }) +
  line({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'journal answer' } }));
process.stdin.resume();
setInterval(() => {}, 1000);
`;

it.skipIf(process.platform === 'win32')('feeds the Chat and the activity of a native Grok session from its journal through the host', async () => {
  const home = await tempHome();
  const project = await mkdtemp(path.join(tmpdir(), 'parley-grok-host-'));
  dirs.push(project);
  const profile = path.join(project, 'profile');
  await mkdir(profile);
  const binary = path.join(project, 'grok-stub');
  await writeFile(binary, stub, { mode: 0o700 });
  vi.stubEnv('PARLEY_GROK_BIN', binary);
  vi.stubEnv('GROK_HOME', profile);
  host = await startHost({ home });
  client = connectRaw(hostPaths(home).socket);
  await waitConnected(client.socket);
  await hello(client, await readFile(hostPaths(home).token, 'utf8'));
  let next = 0;
  const activity: string[] = [];
  const call = async (method: string, params: unknown) => {
    const id = ++next;
    client!.send({ id, method, params });
    for (;;) {
      const message: RawMessage = await client!.next();
      if (message.event === 'activity.changed') activity.push((message.data as { activity: { activity: string } }).activity.activity);
      if (message.id !== id) continue;
      if (message.error !== undefined) throw new Error(JSON.stringify(message.error));
      return message.result as Record<string, unknown>;
    }
  };
  try {
    const created = await call('sessions.create', { projectPath: project, workId: null, provider: 'grok', label: 'Grok', task: '', parent: null });
    const ref = created.ref;
    await vi.waitFor(async () => {
      const items = (await call('feed.snapshot', { ref })).items as Array<{ kind: string; text?: string }>;
      expect(items.map(item => item.text)).toEqual(['typed in the TUI', 'journal answer']);
      expect(activity.at(-1)).toBe('working');
    }, { timeout: 8000 });
    await call('sessions.stop', { ref });
    await vi.waitFor(async () => {
      const items = (await call('feed.snapshot', { ref })).items as Array<{ kind: string; interrupted?: boolean }>;
      expect(items.at(-1)).toMatchObject({ kind: 'turn', interrupted: true });
    });
  } finally {
    await host.context.shutdown('test-end');
    host = undefined;
    await removeHome(home);
  }
}, 20_000);
