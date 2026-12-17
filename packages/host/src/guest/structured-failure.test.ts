import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { guestCliFixture } from '../../test/guest-cli.js';
import { codexIssue, createGuestStructuredProcess } from './structured.js';

let root: string;
afterEach(async () => { if (root) await rm(root, { recursive: true, force: true }); });

const codexFailureCli = `
const fs = require('node:fs');
const path = require('node:path');
const rl = require('node:readline').createInterface({ input: process.stdin });
const emit = x => process.stdout.write(JSON.stringify(x) + '\\n');
const id = 'synthetic-provider-session';
let count = 0;
rl.on('line', line => {
  const r = JSON.parse(line), p = r.params || {};
  if (!r.method) return;
  const result = value => emit({ jsonrpc: '2.0', id: r.id, result: value });
  if (r.method === 'initialize') return result({ userAgent: 'synthetic' });
  if (r.method === 'initialized') return;
  if (r.method === 'thread/start') return result({ thread: { id } });
  if (r.method === 'turn/interrupt') return result({});
  if (r.method === 'turn/start') {
    const mode = fs.readFileSync(path.join(process.cwd(), 'scenario.txt'), 'utf8').trim();
    if (mode === 'exit-before-start') return process.exit(1);
    if (mode === 'hang-start') {
      setTimeout(() => process.exit(1), 30);
      return;
    }
    const turnId = 'turn-' + (++count);
    fs.appendFileSync(path.join(process.cwd(), 'turns.log'), turnId + '\\n');
    result({ turn: { id: turnId } });
    if (mode === 'exit-mid-turn') return process.exit(1);
    const text = p.input[0].text;
    const infos = {
      network: { responseStreamConnectionFailed: { httpStatusCode: 502 } },
      auth: 'unauthorized',
      rate: 'usageLimitExceeded',
      model: 'modelNotFound',
      provider: 'serverOverloaded',
    };
    if (infos[mode]) {
      emit({ method: 'item/completed', params: { threadId: id, turnId, item: { type: 'agentMessage', phase: 'final_answer', text: 'UNCONFIRMED_PARTIAL_SECRET' } } });
      process.stderr.write('SYNTHETIC_STDERR_SECRET /private/guest/copy\\n');
      setTimeout(() => emit({ method: 'turn/completed', params: { threadId: id, turn: { id: turnId, status: 'failed',
        error: { message: 'SYNTHETIC_RAW_ERROR /private/guest/copy thread-secret', codexErrorInfo: infos[mode] } } } }), 25);
      return;
    }
    if (mode === 'interrupted') {
      setTimeout(() => emit({ method: 'turn/completed', params: { threadId: id, turn: { id: turnId, status: 'interrupted' } } }), 25);
      return;
    }
    emit({ method: 'item/completed', params: { threadId: id, turnId, item: { type: 'agentMessage', phase: 'final_answer', text: 'recovered:' + text } } });
    emit({ method: 'turn/completed', params: { threadId: id, turn: { id: turnId, status: 'completed' } } });
  }
});
`;

async function launch(mode: string, extraEnv: Record<string, string> = {}) {
  root = await mkdtemp(path.join(tmpdir(), 'guest-structured-failure-'));
  const cli = path.join(root, 'cli.cjs');
  await writeFile(cli, codexFailureCli);
  await writeFile(path.join(root, 'scenario.txt'), mode);
  const events: Record<string, unknown>[] = [];
  const agent = createGuestStructuredProcess({ family: 'codex', command: process.execPath, args: [cli], cwd: root,
    env: extraEnv, role: { roleText: '', readOnly: true, model: null, effort: null }, task: '',
    event: async event => { events.push(event); return {}; } });
  await agent.ready;
  return { agent, events, root };
}

const setScenario = (dir: string, mode: string) => writeFile(path.join(dir, 'scenario.txt'), mode);
const send = (agent: ReturnType<typeof createGuestStructuredProcess>, id: string) =>
  agent.send({ id, author: { kind: 'owner', name: 'Owner' }, text: id, attachmentIds: [] });

it('maps Codex camelCase, snake_case and HTTP error variants without carrying text', () => {
  const cases: Array<[Record<string, unknown>, string]> = [
    [{ status: 'interrupted' }, 'interrupted'],
    [{ status: 'failed', error: { message: 'secret', codexErrorInfo: 'usageLimitExceeded' } }, 'rate_limit'],
    [{ status: 'failed', error: { codex_error_info: { usage_limit_exceeded: {} } } }, 'rate_limit'],
    [{ status: 'failed', error: { codexErrorInfo: 'apiKeySpendLimitExceeded' } }, 'rate_limit'],
    [{ status: 'failed', error: { codexErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: 429 } } } }, 'rate_limit'],
    [{ status: 'failed', error: { codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 429 } } } }, 'rate_limit'],
    [{ status: 'failed', error: { codexErrorInfo: 'unauthorized' } }, 'authentication'],
    [{ status: 'failed', error: { codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 401 } } } }, 'authentication'],
    [{ status: 'failed', error: { codexErrorInfo: 'modelNotFound' } }, 'model'],
    [{ status: 'failed', error: { codexErrorInfo: { contextWindowExceeded: null } } }, 'model'],
    [{ status: 'failed', error: { codexErrorInfo: 'context_window_exceeded' } }, 'model'],
    [{ status: 'failed', error: { codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 503 } } } }, 'network'],
    [{ status: 'failed', error: { codexErrorInfo: 'internalServerError' } }, 'provider'],
    [{ status: 'failed', error: { codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } } } }, 'network'],
    [{ status: 'failed', error: { codexErrorInfo: 'http_connection_failed' } }, 'network'],
    [{ status: 'failed', error: { message: 'other' } }, 'provider'],
  ];
  for (const [turn, expected] of cases) expect(codexIssue(turn)).toBe(expected);
});

it('recovers on the same Codex connection after network, limit and interruption failures without retrying or leaking text', async () => {
  const { agent, events, root: dir } = await launch('network');
  try {
    expect(agent.status()).toEqual({ state: 'ready' });
    expect(await send(agent, 'network')).toBe('submitted');
    expect(agent.status()).toEqual({ state: 'working' });
    await expect.poll(() => events.filter(e => e.hook_event_name === 'StopFailure').length).toBe(1);
    expect(agent.status()).toEqual({ state: 'ready', issue: 'network' });
    expect(agent.canSend()).toBe(true);

    await setScenario(dir, 'rate');
    expect(await send(agent, 'rate')).toBe('submitted');
    expect(agent.status()).toEqual({ state: 'working' });
    await expect.poll(() => events.filter(e => e.hook_event_name === 'StopFailure').length).toBe(2);
    expect(agent.status()).toEqual({ state: 'ready', issue: 'rate_limit' });

    await setScenario(dir, 'interrupted');
    expect(await send(agent, 'interrupted')).toBe('submitted');
    await expect.poll(() => events.filter(e => e.hook_event_name === 'StopFailure').length).toBe(3);
    expect(agent.status()).toEqual({ state: 'ready', issue: 'interrupted' });

    await setScenario(dir, 'ok');
    expect(await send(agent, 'ok')).toBe('submitted');
    await expect.poll(() => events.filter(e => e.hook_event_name === 'Stop').length).toBe(1);
    expect(agent.status()).toEqual({ state: 'ready' });
    expect(agent.canSend()).toBe(true);
    expect(events.findLast(e => e.hook_event_name === 'Stop')?.last_assistant_message).toContain('recovered:');

    const started = (await readFile(path.join(dir, 'turns.log'), 'utf8')).trim().split('\n');
    expect(started).toEqual(['turn-1', 'turn-2', 'turn-3', 'turn-4']);
    const serialized = JSON.stringify({ status: agent.status(), events });
    expect(serialized).not.toMatch(/SYNTHETIC_RAW_ERROR|SYNTHETIC_STDERR_SECRET|UNCONFIRMED_PARTIAL_SECRET|\/private\/guest\/copy|thread-secret/);
    expect(events.find(e => e.hook_event_name === 'StopFailure')).not.toHaveProperty('last_assistant_message');
  } finally { await agent.close(); }
  expect(agent.status()).toEqual({ state: 'stopped' });
});

it.each(['exit-before-start', 'exit-mid-turn'])('marks %s as stopped/disconnected with no continuation', async mode => {
  const { agent, events } = await launch(mode);
  try {
    expect(await send(agent, mode)).toBe('submitted');
    await expect.poll(() => agent.status()).toEqual({ state: 'stopped', issue: 'disconnected' });
    expect(agent.canSend()).toBe(false);
    expect(await send(agent, 'after-death')).toBe('refused');
    await expect.poll(() => events.filter(e => e.hook_event_name === 'StopFailure').length).toBe(1);
    expect(events.filter(e => e.hook_event_name === 'Stop')).toHaveLength(0);
  } finally { await agent.close(); }
});

it('keeps the send gate closed while turn/start hangs and refuses the next turn after disconnect', async () => {
  const { agent, events } = await launch('hang-start');
  try {
    expect(await send(agent, 'hung')).toBe('submitted');
    expect(agent.status()).toEqual({ state: 'working' });
    expect(agent.canSend()).toBe(false);
    expect(await send(agent, 'while-hung')).toBe('refused');
    await expect.poll(() => agent.status()).toEqual({ state: 'stopped', issue: 'disconnected' });
    expect(agent.canSend()).toBe(false);
    expect(await send(agent, 'after-drop')).toBe('refused');
    await expect.poll(() => events.filter(e => e.hook_event_name === 'StopFailure').length).toBe(1);
  } finally { await agent.close(); }
});

it('closes the send gate before StopFailure on a fatal protocol error', async () => {
  root = await mkdtemp(path.join(tmpdir(), 'guest-fatal-gate-'));
  const cli = path.join(root, 'cli.cjs');
  await writeFile(cli, `
const rl = require('node:readline').createInterface({ input: process.stdin });
const emit = x => process.stdout.write(JSON.stringify(x) + '\\n');
rl.on('line', line => {
  const r = JSON.parse(line);
  if (!r.method) return;
  if (r.method === 'initialize') return emit({ id: r.id, result: {} });
  if (r.method === 'initialized') return;
  if (r.method === 'thread/start') return emit({ id: r.id, result: { thread: { id: 'synthetic-provider-session' } } });
  if (r.method === 'turn/start') process.stdout.write('{broken\\n');
});
`);
  let duringFailure: Promise<string> | undefined;
  const agent = createGuestStructuredProcess({ family: 'codex', command: process.execPath, args: [cli], cwd: root, env: {},
    role: { roleText: '', readOnly: true, model: null, effort: null }, task: '',
    event: async event => {
      if (event.hook_event_name === 'StopFailure') {
        expect(agent.canSend()).toBe(false);
        duringFailure = send(agent, 'during-stop-failure');
      }
      return {};
    } });
  try {
    await agent.ready;
    expect(await send(agent, 'fatal')).toBe('submitted');
    await expect.poll(() => duringFailure !== undefined).toBe(true);
    expect(await duringFailure).toBe('refused');
    expect(agent.status()).toEqual({ state: 'stopped', issue: 'disconnected' });
  } finally { await agent.close(); }
});

it('keeps an ACP cancelled turn ready for the next send', async () => {
  root = await mkdtemp(path.join(tmpdir(), 'guest-acp-cancel-'));
  const cli = path.join(root, 'cli.cjs');
  await writeFile(cli, guestCliFixture);
  const events: Record<string, unknown>[] = [];
  const agent = createGuestStructuredProcess({ family: 'kimi', command: process.execPath, args: [cli, 'kimi'], cwd: root, env: {},
    role: { roleText: '', readOnly: true, model: null, effort: null }, task: '',
    event: async event => { events.push(event); return {}; } });
  try {
    await agent.ready;
    expect(agent.status()).toEqual({ state: 'ready' });
    expect(await send(agent, 'one')).toBe('submitted');
    await expect.poll(() => events.filter(e => e.hook_event_name === 'Stop').length).toBe(1);
    expect(agent.status()).toEqual({ state: 'ready' });
  } finally { await agent.close(); }
});
