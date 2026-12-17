import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import path from 'node:path';
import { createInterface } from 'node:readline';
import type { ResolvedRoleChoice } from '@parley/core';
import type { GuestAgentIssue, GuestAgentStatus } from '@parley/protocol';
import { reapOwnSandbox } from '../pty/own-reaper.js';
import type { ExitInfo, PtyProcess } from '../pty/pty-process.js';
import { guestFinalText, guestTurnText, type GuestSendOutcome, type GuestTurnInput } from './turns.js';
import { createOpenCodeClient } from './opencode-client.js';

type Json = Record<string, unknown>;
const object = (value: unknown): Json => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Json : {};
const opaque = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const failure = (reason: string) => new Error(`OpenCode guest: ${reason}`);

function openCodeIssue(value: Json): GuestAgentIssue {
  const error = object(object(value.data).error);
  const type = typeof error.type === 'string' ? error.type.toLowerCase() : '';
  const status = typeof error.status === 'number' ? error.status : undefined;
  if (status === 401 || status === 403 || /auth|unauthorized|forbidden/.test(type)) return 'authentication';
  if (status === 429 || /rate_limit|ratelimit|quota/.test(type)) return 'rate_limit';
  if (type.includes('model')) return 'model';
  if (typeof status === 'number' && status >= 500 || /provider\.internal|overloaded/.test(type)) return 'provider';
  if (/network|connection|timeout|stream/.test(type)) return 'network';
  return 'provider';
}

/** Validate the already isolated sign-in before any CLI (or private listener) starts. */
function openCodeLogin(state: string, providerID: string): Json {
  let records: Json;
  try {
    const file = path.join(state, 'data', 'opencode', 'auth.json');
    const info = lstatSync(file);
    if (!info.isFile() || info.size > 1024 * 1024) throw failure('invalid sign-in file');
    records = object(JSON.parse(readFileSync(file, 'utf8')));
  } catch { throw failure('the isolated selected sign-in is unavailable or invalid'); }
  if (Object.keys(records).length !== 1 || !Object.hasOwn(records, providerID)) throw failure('only the selected integration may be signed in');
  const login = object(records[providerID]);
  if ((login.type === 'api' || login.type === 'key') && typeof login.key === 'string' && login.key !== '') return login;
  if (login.type === 'oauth' && typeof login.access === 'string' && login.access !== '' && Number.isSafeInteger(login.expires)) {
    if ((login.expires as number) <= Date.now()) throw failure('the selected access token expired; sign in again outside the guest session');
    return login;
  }
  throw failure('the selected sign-in format cannot be isolated');
}

/** Only OpenCode calls this; a conflicting bind fails instead of silently selecting a different port. */
export async function createOpenCodeEndpoint(): Promise<{ port: number; password: string }> {
  const reservation = createServer();
  await new Promise<void>((resolve, reject) => { reservation.once('error', reject); reservation.listen(0, '127.0.0.1', resolve); });
  const address = reservation.address();
  await new Promise<void>((resolve, reject) => reservation.close(error => error ? reject(error) : resolve()));
  if (!address || typeof address === 'string' || address.port < 1024) throw failure('no private port was selected');
  return { port: address.port, password: randomBytes(32).toString('base64url') };
}

export function openCodeModel(value: string | null, effort: string | null): Json {
  const separator = value?.indexOf('/') ?? -1;
  if (value === null || separator < 1 || !/^[A-Za-z0-9_-]+$/.test(value.slice(0, separator))) throw failure('select one provider/model');
  const [id, variant] = value.slice(separator + 1).split('#');
  if (!id || id.length > 256 || /\s/.test(id) || value.split('#').length > 2 || (value.includes('#') && !variant)
    || (variant !== undefined && !opaque(variant)) || (effort !== null && !opaque(effort)) || (variant && effort && variant !== effort)) throw failure('the selected model or effort is invalid');
  return { providerID: value.slice(0, separator), id, ...((effort ?? variant) ? { variant: effort ?? variant } : {}) };
}

/** OpenCode v2 HTTP/SSE. Stdout is readiness only; tools, reasoning and native history never become guest text. */
export function createGuestOpenCodeProcess(input: {
  command: string; args: string[]; cwd: string; state: string; env: NodeJS.ProcessEnv; runService?: string;
  port: number; password: string; task: string;
  role: Pick<ResolvedRoleChoice, 'roleText' | 'readOnly' | 'model' | 'effort'>;
  redact(text: string): string;
  event(body: Json): Promise<Json>;
}) {
  if (!/^[A-Za-z0-9_-]{32,128}$/.test(input.password) || input.env.OPENCODE_PASSWORD !== input.password) throw failure('the private password was not isolated');
  if (!Number.isInteger(input.port) || input.port < 1024 || input.port > 65535) throw failure('the assigned private port is invalid');
  const model = openCodeModel(input.role.model, input.role.effort);
  const login = openCodeLogin(input.state, model.providerID as string);
  const child = spawn(input.command, input.args, { cwd: input.cwd, env: input.env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const listeners = new Set<(exit: ExitInfo) => void>();
  let exit: ExitInfo | undefined;
  let dead = false, stopping = false, connected = false, first = true;
  let issue: GuestAgentIssue | undefined;
  let sessionId: string | undefined;
  let client: ReturnType<typeof createOpenCodeClient> | undefined;
  let active: { promptId: string; messageId: string; delivered: boolean; assistantId?: string; text: Map<number, string>;
    settle?: (outcome: GuestSendOutcome) => void } | undefined;
  const seen = new Set<string>();
  let lastSequence = -1;
  const kill = (signal: NodeJS.Signals = 'SIGTERM') => {
    stopping = true; connected = false; client?.close();
    if (dead) return;
    try { if (child.pid !== undefined) process.kill(-child.pid, signal); else child.kill(signal); } catch { /* Already exited. */ }
  };
  const failTurn = async (reason?: GuestAgentIssue) => {
    connected = false;
    issue = reason ?? (stopping ? issue : 'disconnected');
    const turn = active; active = undefined;
    turn?.settle?.('unknown');
    if (turn) await input.event({ hook_event_name: 'StopFailure', prompt_id: turn.promptId }).catch(() => {});
    kill('SIGKILL');
  };
  const ended = new Promise<void>(resolve => {
    child.once('error', () => kill('SIGKILL'));
    child.once('close', async code => {
      dead = true; connected = false; client?.close();
      if (active) await failTurn();
      if (child.pid !== undefined) { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* Empty group. */ } }
      const reap = input.runService === undefined ? undefined : await reapOwnSandbox(input.runService);
      exit = { exitCode: code ?? 1, signal: null, ...(reap === undefined ? {} : { reap }) };
      for (const listener of listeners) listener(exit);
      resolve();
    });
  });
  const close = async () => {
    kill(); child.stdin.end();
    const timer = setTimeout(() => kill('SIGKILL'), 1000);
    try { await ended; } finally { clearTimeout(timer); }
  };
  const api = async (method: 'GET' | 'POST', route: string, body?: Json): Promise<unknown> => {
    if (!client) throw failure('the private API is unavailable');
    const result = await client.request(method, route, body);
    if (result.status < 200 || result.status >= 300) throw failure(`the private API refused the operation (${result.status})`);
    return result.data;
  };
  const event = async (value: Json) => {
    const data = object(value.data);
    if (!sessionId || data.sessionID !== sessionId || !opaque(value.id) || seen.has(value.id)) return;
    seen.add(value.id);
    if (seen.size > 10000) seen.delete(seen.values().next().value!);
    const sequence = object(value.durable).seq;
    if (sequence !== undefined) {
      if (!Number.isSafeInteger(sequence) || (sequence as number) <= lastSequence) return;
      lastSequence = sequence as number;
    }
    const turn = active;
    if (!turn) return;
    if (value.type === 'session.inbox.delivered') {
      if (data.inboxID === turn.messageId) turn.delivered = true;
      return;
    }
    if (value.type === 'permission.asked') {
      if (!opaque(data.id)) throw failure('invalid private permission request');
      let allow = false;
      if (turn.delivered && ['read', 'glob', 'grep', 'shell', 'edit'].includes(String(data.action)) && Array.isArray(data.resources) && data.resources.every(value => typeof value === 'string')
        && !(input.role.readOnly && data.action === 'edit')) {
        const reply = await input.event({ hook_event_name: 'PermissionRequest', prompt_id: turn.promptId,
          tool_name: data.action === 'shell' ? 'Bash' : data.action === 'edit' ? 'Edit' : data.action,
          tool_input: { ...object(data.metadata), resources: data.resources, ...(data.action === 'shell' ? { command: data.resources.join('\n') } : {}) }, permission_mode: 'default' });
        allow = active === turn && !stopping && !dead && object(object(reply.hookSpecificOutput).decision).behavior === 'allow';
      }
      await api('POST', `/api/session/${sessionId}/permission/${data.id}/reply`, { decision: allow ? 'once' : 'reject' });
      return;
    }
    if (!turn.delivered) return;
    if (value.type === 'session.step.started' && opaque(data.assistantMessageID)) {
      const stepModel = object(data.model);
      if (stepModel.providerID !== model.providerID || stepModel.id !== model.id || (model.variant !== undefined && stepModel.variant !== model.variant)) throw failure('the active step changed the selected model');
      turn.assistantId = data.assistantMessageID; turn.text.clear();
    } else if (value.type === 'session.text.ended' && data.assistantMessageID === turn.assistantId) {
      if (!Number.isInteger(data.ordinal) || (data.ordinal as number) < 0 || (data.ordinal as number) > 10000 || typeof data.text !== 'string' || data.text.length > 1024 * 1024) throw failure('invalid private final text');
      turn.text.set(data.ordinal as number, data.text);
      if (turn.text.size > 128 || [...turn.text.values()].reduce((bytes, text) => bytes + Buffer.byteLength(text), 0) > 1024 * 1024) throw failure('the private final text exceeded its limit');
    } else if (value.type === 'session.execution.succeeded') {
      const text = [...turn.text].sort(([a], [b]) => a - b).map(([, part]) => part).join('\n');
      active = undefined; first = false; issue = undefined;
      await input.event({ hook_event_name: 'Stop', prompt_id: turn.promptId, last_assistant_message: guestFinalText(input.redact(text)) });
    } else if (value.type === 'session.execution.failed') await failTurn(openCodeIssue(value));
    else if (value.type === 'session.execution.interrupted') await failTurn('interrupted');
  };
  const turn = async (text: string): Promise<GuestSendOutcome> => {
    const current = active!;
    try {
      await input.event({ hook_event_name: 'UserPromptSubmit', prompt_id: current.promptId, prompt: text });
      const response = object(await api('POST', `/api/session/${sessionId}/prompt`, {
        id: current.messageId, text: first && input.role.roleText !== '' ? `${input.role.roleText}\n\n${text}` : text, delivery: 'queue',
      }));
      if (object(response.data).id !== current.messageId) throw failure('the native message was not acknowledged');
      return 'submitted';
    } catch { await failTurn(); return 'unknown'; }
  };
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  let stdoutBytes = 0, stderrBytes = 0;
  child.stdout.on('data', (data: Buffer) => { stdoutBytes += data.length; if (stdoutBytes > 65536) kill('SIGKILL'); });
  child.stderr.on('data', (data: Buffer) => { stderrBytes += data.length; if (stderrBytes > 4 * 1024 * 1024) kill('SIGKILL'); });
  child.stdin.on('error', () => kill('SIGKILL'));
  const ready = (async () => {
    try {
      const endpoint = await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => reject(failure('the private server did not become ready')), 30000);
        const line = (source: string) => {
          try {
            const value = object(JSON.parse(source));
            if (typeof value.url !== 'string') return;
            clearTimeout(timer); lines.off('line', line); resolve(value.url);
          } catch { /* Startup diagnostics are never published. */ }
        };
        lines.on('line', line);
        void ended.then(() => { clearTimeout(timer); lines.off('line', line); reject(failure('the private server exited before readiness')); });
      });
      if (endpoint !== `http://127.0.0.1:${input.port}` && endpoint !== `http://127.0.0.1:${input.port}/`) throw failure('the private server changed its endpoint');
      client = createOpenCodeClient({ port: input.port, pid: child.pid!, password: input.password, isAlive: () => !dead && !stopping });
      if ((await client.request('GET', '/api/session', undefined, false)).status !== 401) throw failure('the private server did not require authentication');
      await client.events(event, () => { void failTurn(); });
      const providerID = model.providerID as string;
      const deadline = Date.now() + 15000;
      let integration: Json | undefined;
      while (!integration && !stopping && Date.now() < deadline) {
        const rows = object(await api('GET', '/api/integration')).data;
        integration = Array.isArray(rows) ? rows.map(object).find(row => row.id === providerID) : undefined;
        if (!integration) await new Promise(resolve => setTimeout(resolve, 50));
      }
      if (!integration) throw failure('the selected integration is unavailable');
      let credential: Json;
      if ((login.type === 'api' || login.type === 'key') && typeof login.key === 'string' && login.key !== '') credential = { type: 'key', key: login.key };
      else if (login.type === 'oauth' && typeof login.access === 'string' && login.access !== '' && Number.isSafeInteger(login.expires)) {
        const methods = Array.isArray(integration.methods) ? integration.methods.map(object).filter(method => method.type === 'oauth') : [];
        const methodID = typeof login.methodID === 'string' ? login.methodID : methods.length === 1 ? methods[0]!.id : undefined;
        if (!opaque(methodID)) throw failure('the selected OAuth method cannot be isolated');
        credential = { type: 'oauth', methodID, access: login.access, refresh: '', expires: login.expires, ...(typeof login.accountId === 'string' ? { metadata: { accountId: login.accountId } } : {}) };
      } else throw failure('the selected sign-in format cannot be isolated');
      await api('POST', '/api/credential', { integrationID: providerID, value: credential, activate: true, label: 'Parley guest' });
      let selected: Json | undefined;
      const modelsDeadline = Date.now() + 15000;
      while (!selected && !stopping && Date.now() < modelsDeadline) {
        const rows = object(await api('GET', '/api/model')).data;
        selected = Array.isArray(rows) ? rows.map(object).find(row => row.providerID === providerID && row.id === model.id && row.enabled === true) : undefined;
        if (!selected) await new Promise(resolve => setTimeout(resolve, 50));
      }
      if (!selected) throw failure('the selected model is unavailable; choose an installed model explicitly');
      if (model.variant !== undefined && (!Array.isArray(selected.variants) || !selected.variants.some(value => object(value).id === model.variant))) throw failure('the selected effort is unavailable for this model');
      const created = object(object(await api('POST', '/api/session', { title: 'Parley guest', model, permissions: [
        { action: '*', resource: '*', effect: 'deny' },
        ...['read', 'glob', 'grep', 'shell', 'edit'].map(action => ({ action, resource: '*', effect: 'ask' })),
        ...(input.role.readOnly ? [{ action: 'edit', resource: '*', effect: 'deny' }] : []),
        ...['subagent', 'webfetch', 'websearch'].map(action => ({ action, resource: '*', effect: 'deny' })),
      ] })).data);
      if (!opaque(created.id) || !created.id.startsWith('ses') || object(created.location).directory !== input.cwd
        || object(created.model).providerID !== providerID || object(created.model).id !== model.id
        || (model.variant !== undefined && object(created.model).variant !== model.variant)) throw failure('the native session changed its identity, location or model');
      sessionId = created.id; connected = true;
      await input.event({ hook_event_name: 'SessionStart' });
      if (input.task !== '') {
        active = { promptId: randomUUID(), messageId: `msg_${randomBytes(16).toString('hex')}`, delivered: false, text: new Map() };
        void turn(`Owner preparation:\n${input.task}`);
      }
    } catch (error) { await close(); throw error; }
  })();
  const processBoundary: PtyProcess = {
    pid: child.pid ?? 0,
    // Экрана нет: частный HTTP-канал вместо PTY, — регистрация без срока экрана старта терминала.
    headless: true,
    write(text) {
      if (text !== '\x03') throw failure('only journaled text and local cancellation are accepted');
      if (sessionId && active) void api('POST', `/api/session/${sessionId}/interrupt`).catch(() => kill('SIGKILL'));
    },
    resize() {}, kill, onData: () => () => {},
    onExit(listener) { listeners.add(listener); if (exit) queueMicrotask(() => listener(exit!)); return () => listeners.delete(listener); },
  };
  return {
    process: processBoundary, ready, close,
    canSend: () => connected && !dead && !stopping && active === undefined,
    status: (): GuestAgentStatus => ({
      state: dead || !connected || stopping ? 'stopped' : active === undefined ? 'ready' : 'working',
      ...(issue === undefined ? {} : { issue }),
    }),
    async send(message: GuestTurnInput): Promise<GuestSendOutcome> {
      if (!connected || dead || stopping || active || !opaque(message.id) || !['owner', 'guest'].includes(message.author.kind)) return 'refused';
      const text = guestTurnText(message);
      if (Buffer.byteLength(text) > 256 * 1024) return 'refused';
      issue = undefined;
      active = { promptId: randomUUID(), messageId: `msg_${randomBytes(16).toString('hex')}`, delivered: false, text: new Map() };
      const pending = active;
      const accepted = new Promise<GuestSendOutcome>(resolve => { pending.settle = resolve; });
      void turn(text).then(outcome => pending.settle?.(outcome));
      return accepted;
    },
  };
}
