import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import type { ResolvedRoleChoice } from '@parley/core';
import type { GuestAgentIssue, GuestAgentStatus } from '@parley/protocol';
import type { ExitInfo, PtyProcess } from '../pty/pty-process.js';
import { reapOwnSandbox } from '../pty/own-reaper.js';
import { guestFinalText, guestTurnText, type GuestTurnInput, type GuestSendOutcome } from './turns.js';

export type GuestStructuredFamily = 'codex' | 'kimi' | 'qwen' | 'opencode' | 'grok';
type Json = Record<string, unknown>;
const object = (value: unknown): Json => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Json : {};
export class GuestProviderError extends Error {}
class GuestRpcError extends GuestProviderError {}
class GuestTurnFailure extends GuestProviderError {
  constructor(readonly issue: GuestAgentIssue) { super(`turn failed: ${issue}`); }
}

/** Map Codex app-server CodexErrorInfo (camelCase, or legacy snake_case) to a bounded owner-only reason. */
export function codexIssue(turn: Json): GuestAgentIssue {
  if (turn.status === 'interrupted') return 'interrupted';
  const info = object(turn.error).codexErrorInfo ?? object(turn.error).codex_error_info;
  const keys = info !== null && typeof info === 'object' && !Array.isArray(info) ? Object.keys(info) : [];
  const rawName = typeof info === 'string' ? info : keys.length === 1 ? keys[0]! : '';
  const name = rawName.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
  const status = object(object(info)[rawName]).httpStatusCode;
  if (name === 'unauthorized' || status === 401 || status === 403) return 'authentication';
  if (status === 429 || /^(usage_limit_exceeded|session_budget_exceeded|.*_spend_limit_exceeded|rate_limit_exceeded|flex_unavailable)$/.test(name)) return 'rate_limit';
  if (['model_not_found', 'unsupported_model', 'context_window_exceeded'].includes(name)) return 'model';
  if (['http_connection_failed', 'response_stream_connection_failed', 'response_stream_disconnected', 'response_too_many_failed_attempts'].includes(name)) return 'network';
  return 'provider';
}

/** Only the isolated child executes tools. Client filesystem/terminal RPCs are deliberately not implemented. */
export function createGuestStructuredProcess(input: {
  family: GuestStructuredFamily; command: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv; runService?: string;
  role: Pick<ResolvedRoleChoice, 'roleText' | 'readOnly' | 'model' | 'effort'>; task: string;
  event(body: Json): Promise<Json>;
  redact?(text: string): string;
}) {
  const child = spawn(input.command, input.args, { cwd: input.cwd, env: input.env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const codex = input.family === 'codex';
  const waiting = new Map<number, { resolve(value: Json): void; reject(error: Error): void; timer: NodeJS.Timeout }>();
  const listeners = new Set<(exit: ExitInfo) => void>();
  let next = 0;
  let sessionId: string | undefined;
  let connected = false;
  let dead = false;
  let stopping = false;
  let issue: GuestAgentIssue | undefined;
  let exit: ExitInfo | undefined;
  let active: { promptId: string; text: string; turnId?: string; buffered: Json[]; approvals: Json[];
    delivered?(outcome: GuestSendOutcome): void; resolve?(): void; reject?(error: Error): void } | undefined;
  let first = true;
  let stderrBytes = 0;
  let stderrTail = '';
  const failure = (reason: string) => new GuestProviderError(`${input.family} guest: ${reason}${input.redact && stderrTail !== '' ? `\n${input.redact(stderrTail)}` : ''}`);
  const write = (value: Json) => {
    if (dead || !child.stdin.writable) throw failure('the isolated connection closed');
    child.stdin.write(JSON.stringify(value) + '\n');
  };
  const request = (method: string, params: Json, timeout = 30_000, delivered?: () => void): Promise<Json> => new Promise((resolve, reject) => {
    const id = ++next;
    const timer = setTimeout(() => { waiting.delete(id); reject(failure(`${method} timed out`)); }, timeout);
    waiting.set(id, { resolve, reject, timer });
    try { write({ jsonrpc: '2.0', id, method, params }); delivered?.(); }
    catch (error) { clearTimeout(timer); waiting.delete(id); reject(error as Error); }
  });
  const kill = (signal: NodeJS.Signals = 'SIGTERM') => {
    if (dead) return;
    try { if (child.pid !== undefined) process.kill(-child.pid, signal); else child.kill(signal); } catch { /* Already exited. */ }
  };
  const ended = new Promise<void>(resolve => {
    child.once('error', () => kill('SIGKILL'));
    child.once('close', async (code, signal) => {
      dead = true; connected = false;
      if (!stopping) issue = 'disconnected';
      const error = failure(`the isolated CLI exited (${code ?? signal ?? 'spawn error'})`);
      for (const waiter of waiting.values()) { clearTimeout(waiter.timer); waiter.reject(error); }
      waiting.clear();
      active?.reject?.(error);
      if (child.pid !== undefined) { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* Empty group. */ } }
      const reap = input.runService === undefined ? undefined : await reapOwnSandbox(input.runService);
      exit = { exitCode: code ?? 1, signal: null, ...(reap === undefined ? {} : { reap }) };
      for (const listener of listeners) listener(exit);
      resolve();
    });
  });
  const close = async () => {
    stopping = true;
    kill();
    const timer = setTimeout(() => kill('SIGKILL'), 1000);
    try { await ended; } finally { clearTimeout(timer); }
  };
  const notify = (body: Json) => {
    if (!active || !sessionId || body.threadId !== sessionId) return;
    if (active.turnId === undefined) {
      if (active.buffered.length >= 1000) throw failure('too many events before turn binding');
      active.buffered.push(body); return;
    }
    const turn = object(body.turn);
    if ((body.turnId ?? turn.id) !== active.turnId) return;
    const item = object(body.item);
    if (item.type === 'agentMessage' && item.phase !== 'commentary' && typeof item.text === 'string') active.text = guestFinalText(item.text);
    if (turn.id === active.turnId && typeof turn.status === 'string') {
      if (turn.status === 'completed') active.resolve?.();
      else if (turn.status === 'failed' || turn.status === 'interrupted') active.reject?.(new GuestTurnFailure(codexIssue(turn)));
    }
  };
  const receive = async (raw: unknown): Promise<void> => {
    const message = object(raw);
    if (typeof message.method !== 'string') {
      if (typeof message.id !== 'number') return;
      const waiter = waiting.get(message.id);
      if (!waiter) return;
      clearTimeout(waiter.timer); waiting.delete(message.id);
      if (message.error !== undefined) waiter.reject(new GuestRpcError(`provider RPC error ${String(object(message.error).code ?? 'unknown')}`));
      else waiter.resolve(object(message.result));
      return;
    }
    const params = object(message.params);
    if (message.id !== undefined) {
      const approval = codex ? message.method === 'item/commandExecution/requestApproval' || message.method === 'item/fileChange/requestApproval'
        : message.method === 'session/request_permission';
      if (approval && active && (codex ? params.threadId === sessionId : params.sessionId === sessionId)) {
        if (codex && active.turnId === undefined) {
          if (active.approvals.length >= 100) throw failure('too many approval requests before turn binding');
          active.approvals.push(message); return;
        }
        if (codex && params.turnId !== active.turnId) {
          write({ id: message.id, result: { decision: 'decline' } }); return;
        }
        const requestedTurn = active;
        const tool = object(params.toolCall);
        const reply = await input.event({ hook_event_name: 'PermissionRequest', prompt_id: active.promptId,
          tool_name: codex ? (message.method.includes('commandExecution') ? 'Bash' : 'Edit') : String(tool.title ?? tool.kind ?? 'Provider tool'),
          tool_input: codex ? params : object(tool.rawInput), permission_mode: 'default' });
        const allow = active === requestedTurn && !dead && object(object(reply.hookSpecificOutput).decision).behavior === 'allow';
        if (codex) write({ id: message.id, result: { decision: allow ? 'accept' : 'decline' } });
        else {
          const choice = Array.isArray(params.options) ? params.options.map(object).find(option => option.kind === 'allow_once') : undefined;
          write({ jsonrpc: '2.0', id: message.id, result: { outcome: allow && typeof choice?.optionId === 'string'
            ? { outcome: 'selected', optionId: choice.optionId } : { outcome: 'cancelled' } } });
        }
      } else write({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'This guest client does not provide that operation' } });
      return;
    }
    if (codex && (message.method === 'item/completed' || message.method === 'turn/completed')) notify(params);
    if (!codex && message.method === 'session/update' && active && params.sessionId === sessionId) {
      const update = object(params.update), content = object(update.content);
      if (update.sessionUpdate === 'agent_message_chunk' && content.type === 'text' && typeof content.text === 'string') {
        active.text = guestFinalText(active.text + content.text);
      }
    }
  };
  let lineBytes = 0;
  child.stdout.on('data', (chunk: Buffer) => {
    lineBytes += chunk.length;
    if (lineBytes > 4 * 1024 * 1024) kill('SIGKILL');
    if (chunk.includes(10)) lineBytes = chunk.length - chunk.lastIndexOf(10) - 1;
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  lines.on('line', line => {
    if (Buffer.byteLength(line) > 4 * 1024 * 1024) { kill('SIGKILL'); return; }
    try { void receive(JSON.parse(line)).catch(() => kill('SIGKILL')); }
    catch { if (sessionId !== undefined) kill('SIGKILL'); } // A private sign-in prelude may print before the protocol starts.
  });
  child.stderr.on('data', (chunk: Buffer) => {
    stderrBytes += chunk.length; stderrTail = (stderrTail + chunk.toString('utf8')).slice(-2000);
    if (stderrBytes > 4 * 1024 * 1024) kill('SIGKILL');
  });
  child.stdin.on('error', () => kill('SIGKILL'));

  async function configure(opened: Json, category: string, value: string | null) {
    if (value === null) return;
    const categories = category === 'thought_level' ? ['thought_level', 'reasoning_effort', 'reasoning', 'effort'] : [category];
    const config = Array.isArray(opened.configOptions) ? opened.configOptions.map(object).find(option => categories.includes(String(option.category)) || categories.includes(String(option.id))) : undefined;
    if (typeof config?.id === 'string') {
      const options = Array.isArray(config.options) ? config.options.flatMap(option => {
        const group = object(option); return Array.isArray(group.options) ? group.options.map(object) : [group];
      }) : [];
      if (!options.some(option => option.value === value)) throw failure(`the isolated CLI does not offer ${category} ${value}`);
      await request('session/set_config_option', { sessionId, configId: config.id, value });
    } else if (category === 'model' && Array.isArray(object(opened.models).availableModels)
      && (object(opened.models).availableModels as unknown[]).map(object).some(model => model.modelId === value)) {
      await request('session/set_model', { sessionId, modelId: value });
    } else throw failure(`the isolated CLI does not expose the selected ${category}`);
  }
  async function turn(text: string): Promise<void> {
    const state = active!;
    let sent = false;
    try {
      await input.event({ hook_event_name: 'UserPromptSubmit', prompt_id: state.promptId, prompt: text });
      if (codex) {
        const completed = new Promise<void>((resolve, reject) => { state.resolve = resolve; state.reject = reject; });
        // The child may close while turn/start is still awaiting its response.
        void completed.catch(() => {});
        sent = true;
        const opened = await request('turn/start', { threadId: sessionId, input: [{ type: 'text', text, text_elements: [] }],
          ...(input.role.effort === null ? {} : { effort: input.role.effort }) }, 30_000, () => state.delivered?.('submitted'));
        const id = object(opened.turn).id;
        if (typeof id !== 'string') throw failure('turn/start returned no turn ID');
        state.turnId = id;
        for (const approval of state.approvals.splice(0)) void receive(approval).catch(() => kill('SIGKILL'));
        for (const event of state.buffered.splice(0)) notify(event);
        await completed;
      } else {
        const prompt = [{ type: 'text', text }];
        if (first && input.role.roleText !== '') prompt.unshift({ type: 'text', text: input.role.roleText });
        sent = true;
        const result = await request('session/prompt', { sessionId, prompt }, 30 * 60_000, () => state.delivered?.('submitted'));
        if (result.stopReason !== 'end_turn') {
          if (result.stopReason === 'cancelled') throw new GuestTurnFailure('interrupted');
          throw failure(`turn ended with ${String(result.stopReason)}`);
        }
      }
      issue = undefined;
      first = false;
      active = undefined;
      await input.event({ hook_event_name: 'Stop', prompt_id: state.promptId, last_assistant_message: state.text });
    } catch (error) {
      const keepAlive = !dead && (error instanceof GuestTurnFailure || error instanceof GuestRpcError);
      if (!keepAlive) {
        connected = false;
        kill('SIGKILL');
      }
      issue = error instanceof GuestTurnFailure ? error.issue : keepAlive ? 'provider' : sent || dead ? 'disconnected' : undefined;
      state.delivered?.(!sent || error instanceof GuestRpcError ? 'refused' : error instanceof GuestTurnFailure ? 'submitted' : 'unknown');
      active = undefined;
      await input.event({ hook_event_name: 'StopFailure', prompt_id: state.promptId }).catch(() => {});
    }
  }
  const ready = (async () => {
    try {
      const initialized = await request('initialize', codex ? { clientInfo: { name: 'parley_guest', version: '1' } }
        : { protocolVersion: 1, clientCapabilities: {} });
      if (!codex && initialized.protocolVersion !== 1) throw failure('ACP v1 was not negotiated');
      if (input.family === 'grok') {
        const methods = Array.isArray(initialized.authMethods) ? initialized.authMethods.map(object).map(method => method.id) : [];
        if (object(initialized._meta).defaultAuthMethodId === 'xai.api_key' || !methods.includes('cached_token')) {
          throw failure('the selected Grok subscription is not signed in with a cached token; sign in locally');
        }
      }
      if (codex) write({ method: 'initialized', params: {} });
      const opened = await request(codex ? 'thread/start' : 'session/new', codex ? {
        cwd: input.cwd, developerInstructions: input.role.roleText,
        // This child already inherits the verified guest OS profile; Codex cannot install a nested Seatbelt.
        approvalPolicy: 'on-request', sandbox: 'danger-full-access',
        ...(input.role.model === null ? {} : { model: input.role.model }),
      } : { cwd: input.cwd, mcpServers: [] });
      const id = codex ? object(opened.thread).id : opened.sessionId;
      if (typeof id !== 'string' || id === '') throw failure('the isolated CLI returned no conversation ID');
      sessionId = id;
      if (!codex) {
        await configure(opened, 'model', input.role.model);
        await configure(opened, 'thought_level', input.role.effort);
      }
      connected = true;
      if (input.task !== '') active = { promptId: randomUUID(), text: '', buffered: [], approvals: [] };
      await input.event({ hook_event_name: 'SessionStart' });
      if (active) void turn(`Owner preparation:\n${input.task}`);
    } catch (error) { await close(); throw error; }
  })();
  const processBoundary: PtyProcess = {
    pid: child.pid ?? 0,
    // Экрана нет: ввод идёт по протоколу, а не через PTY, — регистрация без срока экрана старта терминала.
    headless: true,
    write(data) {
      if (data !== '\x03') throw failure('only journaled text and local cancellation are accepted');
      if (!active || !sessionId) return;
      if (codex && active.turnId) void request('turn/interrupt', { threadId: sessionId, turnId: active.turnId }).catch(() => kill('SIGKILL'));
      else if (!codex) write({ method: 'session/cancel', params: { sessionId } });
    },
    resize() {}, kill,
    onData: () => () => {},
    onExit(listener) { listeners.add(listener); if (exit) queueMicrotask(() => listener(exit!)); return () => listeners.delete(listener); },
  };
  return {
    process: processBoundary, ready, close,
    canSend: () => connected && !dead && active === undefined,
    status: (): GuestAgentStatus => ({
      state: dead || !connected ? 'stopped' : active === undefined ? 'ready' : 'working',
      ...(issue === undefined ? {} : { issue }),
    }),
    async send(message: GuestTurnInput): Promise<GuestSendOutcome> {
      if (!connected || dead || active !== undefined) return 'refused';
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(message.id) || !['owner', 'guest'].includes(message.author.kind)) return 'refused';
      const text = guestTurnText(message);
      if (Buffer.byteLength(text) > 256 * 1024) return 'refused';
      let delivered: (outcome: GuestSendOutcome) => void = () => {};
      const accepted = new Promise<GuestSendOutcome>(resolve => { delivered = resolve; });
      issue = undefined;
      active = { promptId: randomUUID(), text: '', buffered: [], approvals: [], delivered };
      void turn(text);
      return accepted;
    },
  };
}
