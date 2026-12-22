import { spawn, type ChildProcessWithoutNullStreams, type SpawnOptionsWithStdioTuple } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { GROK_ACP_ARGS, grokSubscriptionEnv } from '@parley/core';

type JsonObject = Readonly<Record<string, unknown>>;
type RpcId = number | string;
type OpenMethod = 'session/new' | 'session/resume' | 'session/load';
type AccountErrorCode = 'sign-in' | 'billing' | 'quota' | 'rate-limit';
type ErrorCode = AccountErrorCode | 'missing-cli' | 'not-ready' | 'disconnected' | 'protocol' | 'busy' | 'invalid' | 'restore' | 'timeout' | 'rpc';

const RPC_TIMEOUT_MS = 15_000;
const CANCEL_TIMEOUT_MS = 3_000;
const CLOSE_TIMEOUT_MS = 1_000;
const MAX_LINE = 4 * 1024 * 1024;
const SIGN_IN = 'Sign in using the Grok CLI terminal. No cached subscription authentication is available.';
const API_KEY_PROFILE = 'Grok is configured to use an API key. Choose a subscription-backed Grok profile or model in the CLI, then reconnect.';
const ACCOUNT_ERRORS = {
  'sign-in': SIGN_IN,
  billing: 'Grok reports a billing or subscription issue. Check your account in the Grok CLI.',
  quota: 'Grok reports that the account has run out of quota for this request.',
  'rate-limit': 'Grok is rate limiting requests. Wait a moment and try again.',
} satisfies Record<AccountErrorCode, string>;
const PERMISSION_CANCELLED = { result: { outcome: { outcome: 'cancelled' } } };
const EXTENSION_CANCELLED = { error: { code: -32800, message: 'Grok ACP client request cancelled' } };

export class GrokAcpError extends Error {
  constructor(
    message: string, readonly code: ErrorCode, readonly method?: string, readonly rpcCode?: number,
    readonly reason?: 'auth-required' | 'api-key-profile',
  ) {
    super(message);
    this.name = 'GrokAcpError';
  }
}

export function grokAccountFailureMessage({ code, reason }: GrokAcpError): string | undefined {
  if (code === 'sign-in' && reason === 'api-key-profile') return API_KEY_PROFILE;
  switch (code) {
    case 'sign-in':
    case 'billing':
    case 'quota':
    case 'rate-limit':
      return ACCOUNT_ERRORS[code];
    default:
      return undefined;
  }
}

export interface GrokMcpServer {
  readonly name: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly env: ReadonlyArray<{ readonly name: string; readonly value: string }>;
}

export interface GrokConnection {
  readonly sessionId: string;
  readonly method: OpenMethod;
  /** The CLI's pre-existing cached subscription, not an authenticate RPC. */
  readonly authMethod: 'cached_token';
  readonly agentCapabilities: JsonObject;
  /** Complete turn count supplied by the provider for a successful history load. */
  readonly turnCount?: number;
}

export interface GrokSessionUpdate {
  readonly sessionId: string;
  /** Only frames preceding the load response are history. */
  readonly phase: 'history' | 'live';
  readonly update: JsonObject & { readonly sessionUpdate: string };
  /** Provider event metadata, including event/prompt IDs when supplied. */
  readonly meta?: JsonObject;
}

export interface GrokConfigEvent {
  readonly sessionId: string;
  readonly source: OpenMethod | 'session/update' | 'session/set_config_option';
  readonly configOptions?: readonly JsonObject[];
  readonly modes?: JsonObject;
  readonly models?: JsonObject;
  readonly currentModeId?: string;
}

export interface GrokPermissionOption {
  readonly optionId: string;
  readonly name: string;
  readonly kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always';
}

interface GrokRequestIdentity {
  readonly sessionId: string;
  /** Scoped to this request even if the wire ID is reused in another run or turn. */
  readonly requestId: string;
  readonly rpcId: RpcId;
}

export interface GrokPermissionRequest extends GrokRequestIdentity {
  readonly method: 'session/request_permission';
  readonly permission: {
    readonly toolCall: JsonObject & { readonly toolCallId: string };
    readonly options: readonly GrokPermissionOption[];
  };
  /** Sends the exact advertised option, once. Returns false for a stale or invalid choice. */
  respond(optionId: string): boolean;
}

export interface GrokQuestionOption {
  readonly label: string;
  readonly description?: string;
}

export interface GrokQuestion {
  readonly question: string;
  readonly multiSelect: boolean;
  readonly options: readonly GrokQuestionOption[];
}

export interface GrokQuestionRequest extends GrokRequestIdentity {
  readonly method: '_x.ai/ask_user_question';
  readonly toolCallId: string;
  readonly questions: readonly GrokQuestion[];
  readonly mode: string;
  /** Every question needs a non-empty answer. Grok accepts both option labels and free text. */
  respond(answers: Readonly<Record<string, string>>): boolean;
}

export type GrokPlanDecision = { readonly outcome: 'approved' } | { readonly outcome: 'cancelled'; readonly feedback: string };

export interface GrokPlanRequest extends GrokRequestIdentity {
  readonly method: '_x.ai/exit_plan_mode';
  readonly toolCallId: string;
  /** Grok may request approval without a written plan. */
  readonly planContent: string | null;
  respond(decision: GrokPlanDecision): boolean;
}

export type GrokRequest = GrokPermissionRequest | GrokQuestionRequest | GrokPlanRequest;

export interface GrokRequestClosed extends GrokRequestIdentity {
  readonly method: GrokRequest['method'];
  readonly reason: 'selected' | 'cancelled' | 'finished' | 'disconnected';
}

export interface GrokExit {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly error: GrokAcpError;
}

export interface GrokPromptResult extends JsonObject {
  readonly stopReason: string;
}

export interface GrokTransportOptions {
  command: string;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  mcpServers: readonly GrokMcpServer[];
  clientVersion?: string;
  /** By default prefer resume (without replay), using load only if resume is unavailable. */
  restore?: { sessionId: string; replayHistory?: boolean };
  /** Attach to a running TUI. `connect` then resumes or loads `restore.sessionId` and never calls `session/new`. */
  leaderSocket?: string;
  /** Starts the ACP agent with `--always-approve` (trusted guest, no leader). */
  alwaysApprove?: true;
  requestTimeoutMs?: number;
  cancelTimeoutMs?: number;
  spawn?: (command: string, args: string[], options: SpawnOptionsWithStdioTuple<'pipe', 'pipe', 'pipe'>) => ChildProcessWithoutNullStreams;
  onUpdate?: (update: GrokSessionUpdate) => void;
  onConfig?: (event: GrokConfigEvent) => void;
  onRequest?: (request: GrokRequest) => void;
  onRequestClosed?: (request: GrokRequestClosed) => void;
  onUnsupportedRequest?: (request: { readonly method: string; readonly rpcId: RpcId }) => void;
  onExit?: (exit: GrokExit) => void;
}

interface RpcWaiter {
  method: string;
  timer: NodeJS.Timeout | undefined;
  resolve: (result: JsonObject) => void;
  reject: (reason: GrokAcpError) => void;
  accept?: (result: JsonObject) => void;
}

interface PromptTurn {
  accepting: boolean;
  cancelled: boolean;
  timer?: NodeJS.Timeout;
  requestIds: Set<RpcId>;
}

interface PendingRequest extends GrokRequestIdentity {
  method: GrokRequest['method'];
}

type RpcReply = { result: JsonObject } | { error: { code: number; message: string } };

function object(value: unknown): JsonObject | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as JsonObject : undefined;
}

function isRpcId(value: unknown): value is RpcId {
  return typeof value === 'string' || (typeof value === 'number' && Number.isSafeInteger(value));
}

function isPermissionOption(value: unknown): value is GrokPermissionOption {
  const option = object(value);
  return typeof option?.optionId === 'string' && typeof option.name === 'string'
    && (option.kind === 'allow_once' || option.kind === 'allow_always' || option.kind === 'reject_once' || option.kind === 'reject_always');
}

function parseQuestions(value: unknown): GrokQuestion[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const questions: GrokQuestion[] = [];
  for (const item of value as unknown[]) {
    const raw = object(item);
    if (typeof raw?.question !== 'string' || raw.question.trim() === '' || !Array.isArray(raw.options)
      || (raw.multiSelect != null && typeof raw.multiSelect !== 'boolean')) return undefined;
    const choices: GrokQuestionOption[] = [];
    for (const item of raw.options as unknown[]) {
      const option = object(item);
      if (typeof option?.label !== 'string' || (option.description != null && typeof option.description !== 'string')) return undefined;
      choices.push({
        label: option.label,
        ...(typeof option.description === 'string' ? { description: option.description } : {}),
      });
    }
    questions.push({ question: raw.question, multiSelect: raw.multiSelect ?? false, options: choices });
  }
  return questions;
}

function structuredAccountSignal(value: unknown): AccountErrorCode | undefined {
  if (typeof value !== 'string' || value.length > 64) return undefined;
  switch (value.toLowerCase()) {
    case 'auth_required':
    case 'authentication_required':
      return 'sign-in';
    case 'billing_required':
    case 'billing_hard_limit_reached':
    case 'payment_required':
    case 'subscription_required':
      return 'billing';
    case 'insufficient_quota':
    case 'quota_exceeded':
    case 'usage_limit_reached':
      return 'quota';
    case 'rate_limit_exceeded':
    case 'rate_limited':
    case 'too_many_requests':
      return 'rate-limit';
    default:
      return undefined;
  }
}

function accountSignal(rpcCode: number, error: JsonObject): AccountErrorCode | undefined {
  const data = object(error.data);
  const nested = object(data?.error);
  // An explicit structured category takes precedence over a status such as 429.
  const signal = structuredAccountSignal(data?.code) ?? structuredAccountSignal(data?.type)
    ?? structuredAccountSignal(nested?.code) ?? structuredAccountSignal(nested?.type);
  if (signal !== undefined) return signal;
  const status = data?.httpStatus ?? data?.status;
  if (status === 402) return 'billing';
  if (status === 429) return 'rate-limit';
  // The signed-out Grok Build probe returned this exact pair. -32000 alone is ambiguous.
  const message = error.message;
  if (rpcCode === -32000 && typeof message === 'string' && message.length <= 64 && message.trim() === 'Authentication required') {
    return 'sign-in';
  }
  return undefined;
}

function rpcError(method: string, rpcCode: number, error: JsonObject): GrokAcpError {
  // Only safe categories and client-owned method/code leave this boundary, never provider text or data.
  const account = accountSignal(rpcCode, error);
  if (account !== undefined) {
    return new GrokAcpError(ACCOUNT_ERRORS[account], account, method, rpcCode, account === 'sign-in' ? 'auth-required' : undefined);
  }
  if (method === 'session/resume' || method === 'session/load') {
    return new GrokAcpError('Grok could not restore the saved session', 'restore', method, rpcCode);
  }
  return new GrokAcpError('Grok ACP rejected ' + method + ' (RPC ' + rpcCode + ')', 'rpc', method, rpcCode);
}

/**
 * Owns one official Grok child and at most one ACP session and prompt.
 * The caller owns persistence, first-prompt instructions, and the decision UI.
 */
export function createGrokTransport(options: GrokTransportOptions) {
  if (!isAbsolute(options.cwd) || options.mcpServers.some((server) => !isAbsolute(server.command))) {
    throw new GrokAcpError('Grok ACP requires absolute workspace and MCP command paths', 'invalid');
  }
  if (options.restore?.sessionId === '' || (options.leaderSocket !== undefined && options.restore?.sessionId === undefined)) {
    throw new GrokAcpError('Grok ACP requires a saved session ID to restore', 'invalid');
  }
  if (options.leaderSocket !== undefined && !isAbsolute(options.leaderSocket)) {
    throw new GrokAcpError('Grok ACP requires an absolute leader socket path', 'invalid');
  }
  const env = grokSubscriptionEnv(options.env ?? process.env);
  const grouped = process.platform !== 'win32';
  const launch = options.spawn ?? spawn;
  const args = options.leaderSocket === undefined
    ? options.alwaysApprove === true ? ['--no-auto-update', 'agent', '--always-approve', '--no-leader', 'stdio'] : [...GROK_ACP_ARGS]
    : ['--no-auto-update', 'agent', '--leader', '--leader-socket', options.leaderSocket, 'stdio'];
  const child = launch(options.command, args, {
    cwd: options.cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: grouped, windowsHide: true,
  });
  // Never log provider stderr. ACP reserves stdout for protocol frames.
  child.stderr.resume();
  child.stdout.setEncoding('utf8');

  const outgoing = new Map<number, RpcWaiter>();
  const pending = new Map<RpcId, PendingRequest>();
  let nextId = 0;
  let sessionId: string | undefined;
  let historySession: string | undefined;
  let canClose = false;
  let ready = false;
  let changingConfig = false;
  let configRevision = 0;
  let opening: Promise<GrokConnection> | undefined;
  let closing: Promise<void> | undefined;
  let dead: GrokAcpError | undefined;
  let turn: PromptTurn | undefined;
  let shutdownTimer: NodeJS.Timeout | undefined;
  let line = '';

  function signalChild(signal: NodeJS.Signals): void {
    if (child.pid === undefined) return;
    try {
      if (grouped) process.kill(-child.pid, signal);
      else child.kill(signal);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
  }

  function disconnect(error: GrokAcpError): void {
    if (dead !== undefined) return;
    dead = error;
    ready = false;
    historySession = undefined;
    clearTimeout(turn?.timer);
    for (const waiter of outgoing.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    outgoing.clear();
    clearRequests('disconnected', false);
  }

  function shutdown(error: GrokAcpError, force: boolean): void {
    if (dead !== undefined) return;
    disconnect(error);
    child.stdin.end();
    if (force) signalChild('SIGTERM');
    shutdownTimer = setTimeout(() => signalChild('SIGKILL'), CLOSE_TIMEOUT_MS);
    shutdownTimer.unref();
  }

  function notify<T>(callback: ((event: T) => void) | undefined, event: T): void {
    try {
      callback?.(event);
    } catch {
      shutdown(new GrokAcpError('Grok ACP client callback failed', 'disconnected'), true);
    }
  }

  child.on('error', (error: NodeJS.ErrnoException) => shutdown(error.code === 'ENOENT'
    ? new GrokAcpError('Grok CLI was not found', 'missing-cli')
    : new GrokAcpError('Grok CLI could not be started', 'disconnected'), true));
  child.stdin.on('error', () => shutdown(new GrokAcpError('Grok ACP input closed', 'disconnected'), true));
  child.stdout.on('error', () => shutdown(new GrokAcpError('Grok ACP output closed', 'disconnected'), true));
  child.once('exit', () => {
    // Descendants may otherwise retain the ACP pipe descriptors after Grok exits.
    if (grouped) signalChild('SIGKILL');
  });
  const exited = new Promise<void>((resolve) => {
    child.once('close', (exitCode, signal) => {
      disconnect(new GrokAcpError('Grok ACP disconnected', 'disconnected'));
      clearTimeout(shutdownTimer);
      resolve();
      notify(options.onExit, { exitCode, signal, error: dead! });
    });
  });

  function invalidFrame(): void {
    shutdown(new GrokAcpError('Invalid frame from Grok ACP', 'protocol'), true);
  }

  child.stdout.on('data', (text: string) => {
    if (dead !== undefined) return;
    const parts = text.split('\n');
    for (const part of parts.slice(0, -1)) {
      if (line.length + part.length > MAX_LINE) return invalidFrame();
      const received = line + part;
      line = '';
      if (received.trim() === '') continue;
      let frame: JsonObject | undefined;
      try {
        frame = object(JSON.parse(received));
      } catch {
        return invalidFrame();
      }
      if (frame?.jsonrpc !== '2.0') return invalidFrame();
      receive(frame);
      if (dead !== undefined) return;
    }
    line += parts.at(-1) ?? '';
    if (line.length > MAX_LINE) invalidFrame();
  });

  function write(fields: JsonObject): boolean {
    if (dead !== undefined) return false;
    try {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...fields }) + '\n');
      return true;
    } catch {
      shutdown(new GrokAcpError('Grok ACP could not send a frame', 'disconnected'), true);
      return false;
    }
  }

  function request(method: string, params: JsonObject, timeout: number | null = options.requestTimeoutMs ?? RPC_TIMEOUT_MS, accept?: RpcWaiter['accept']): Promise<JsonObject> {
    if (dead !== undefined) return Promise.reject(dead);
    const id = ++nextId;
    return new Promise((resolve, reject) => {
      const timer = timeout === null ? undefined : setTimeout(() => {
        outgoing.delete(id);
        reject(new GrokAcpError(`Grok ACP timed out during ${method}`, 'timeout', method));
      }, timeout);
      timer?.unref();
      outgoing.set(id, { method, timer, resolve, reject, ...(accept === undefined ? {} : { accept }) });
      write({ id, method, params });
    });
  }

  function config(source: GrokConfigEvent['source'], id: string, fields: JsonObject): void {
    const configOptions = Array.isArray(fields.configOptions) ? fields.configOptions.flatMap((item: unknown) => {
      const value = object(item);
      return value === undefined ? [] : [value];
    }) : undefined;
    const modes = object(fields.modes);
    const models = object(fields.models);
    const currentModeId = typeof fields.currentModeId === 'string' ? fields.currentModeId : undefined;
    if (configOptions === undefined && modes === undefined && models === undefined && currentModeId === undefined) return;
    if (configOptions !== undefined) configRevision++;
    notify(options.onConfig, {
      sessionId: id, source,
      ...(configOptions === undefined ? {} : { configOptions }),
      ...(modes === undefined ? {} : { modes }),
      ...(models === undefined ? {} : { models }),
      ...(currentModeId === undefined ? {} : { currentModeId }),
    });
  }

  function receive(frame: JsonObject): void {
    const { id, method } = frame;
    if (typeof method === 'string') {
      const params = object(frame.params);
      if (isRpcId(id)) {
        receiveRequest(method, id, params);
      } else if (id === undefined && (method === 'session/update' || method === '_x.ai/session/update') && !closing) {
        const target = params?.sessionId;
        const update = object(params?.update);
        if (typeof target !== 'string' || (target !== sessionId && target !== historySession) || typeof update?.sessionUpdate !== 'string') return;
        const phase = historySession === target ? 'history' : 'live';
        const meta = object(params?._meta);
        // Grok v1.0.92 sends replay boundaries on this vendor method. Never
        // pass private live notifications through the standard update callback.
        if (method !== 'session/update' && (phase !== 'history' || update.sessionUpdate !== 'turn_completed' || meta?.isReplay !== true)) return;
        notify(options.onUpdate, {
          sessionId: target, phase, update: { ...update, sessionUpdate: update.sessionUpdate },
          ...(meta === undefined ? {} : { meta }),
        });
        if (phase === 'live' && (update.sessionUpdate === 'config_option_update' || update.sessionUpdate === 'current_mode_update')) {
          config('session/update', target, update);
        }
      }
      return;
    }
    if (typeof id !== 'number') return;
    const waiter = outgoing.get(id);
    if (waiter === undefined) return;
    outgoing.delete(id);
    clearTimeout(waiter.timer);
    if (waiter.method === 'session/prompt' && turn !== undefined) turn.accepting = false;

    const result = object(frame.result);
    const error = object(frame.error);
    const code = error?.code;
    if (frame.result === undefined && error !== undefined && typeof code === 'number' && Number.isSafeInteger(code)) {
      waiter.reject(rpcError(waiter.method, code, error));
    } else if (result !== undefined && frame.error === undefined) {
      try {
        waiter.accept?.(result);
        if (dead !== undefined) waiter.reject(dead);
        else waiter.resolve(result);
      } catch (error) {
        waiter.reject(error instanceof GrokAcpError ? error : new GrokAcpError('Invalid response from Grok ACP', 'protocol', waiter.method));
      }
    } else {
      waiter.reject(new GrokAcpError('Invalid response from Grok ACP', 'protocol', waiter.method));
    }
  }

  function receiveRequest(method: string, id: RpcId, params: JsonObject | undefined): void {
    if (turn?.requestIds.has(id)) return;
    if (method !== 'session/request_permission' && method !== '_x.ai/ask_user_question' && method !== '_x.ai/exit_plan_mode') {
      write({ id, error: { code: -32601, message: 'Unsupported Grok ACP client method' } });
      notify(options.onUnsupportedRequest, { method, rpcId: id });
      return;
    }
    const target = params?.sessionId;
    if (typeof target !== 'string' || target === '') {
      write({ id, error: { code: -32602, message: 'Invalid Grok ACP request session' } });
      return;
    }
    if (target !== sessionId && target !== historySession) {
      write({ id, error: { code: -32002, message: 'Unknown ACP session' } });
      return;
    }

    const current = turn;
    current?.requestIds.add(id);
    const cancelled = method === 'session/request_permission' ? PERMISSION_CANCELLED : EXTENSION_CANCELLED;
    if (!current?.accepting || current.cancelled || closing !== undefined || options.onRequest === undefined) {
      write({ id, ...cancelled });
      return;
    }

    const entry: PendingRequest = { sessionId: target, requestId: randomUUID(), rpcId: id, method };
    const respond = (result: JsonObject): boolean => {
      if (dead !== undefined || closing !== undefined || turn !== current || !current.accepting || current.cancelled
        || pending.get(id) !== entry) return false;
      return settleRequest(id, entry, 'selected', { result });
    };
    const invalid = () => write({ id, error: { code: -32602, message: 'Invalid Grok ACP client request' } });
    const publish = (request: GrokRequest) => {
      pending.set(id, entry);
      notify(options.onRequest, request);
    };

    if (method === 'session/request_permission') {
      const toolCall = object(params?.toolCall);
      const choices = params?.options;
      if (typeof toolCall?.toolCallId !== 'string' || toolCall.toolCallId === ''
        || !Array.isArray(choices) || choices.length === 0 || !choices.every(isPermissionOption)) {
        invalid();
        return;
      }
      const allowed = new Set(choices.map(({ optionId }) => optionId));
      if (allowed.size !== choices.length) {
        invalid();
        return;
      }
      publish({
        ...entry, method,
        permission: { toolCall: { ...toolCall, toolCallId: toolCall.toolCallId }, options: choices },
        respond: (optionId) => allowed.has(optionId) && respond({ outcome: { outcome: 'selected', optionId } }),
      });
      return;
    }

    const toolCallId = params?.toolCallId;
    if (typeof toolCallId !== 'string' || toolCallId === '') {
      invalid();
      return;
    }
    if (method === '_x.ai/ask_user_question') {
      const questions = parseQuestions(params?.questions);
      const mode = params?.mode;
      if (typeof mode !== 'string' || questions === undefined) {
        invalid();
        return;
      }
      const labels = new Set(questions.map(({ question }) => question));
      if (labels.size !== questions.length) {
        invalid();
        return;
      }
      publish({
        ...entry, method, toolCallId, questions, mode,
        respond(answers) {
          const supplied = object(answers);
          if (supplied === undefined) return false;
          const values = Object.entries(supplied);
          if (values.length !== labels.size || !values.every(([label, value]) => (
            labels.has(label) && typeof value === 'string' && value.trim() !== ''
          ))) return false;
          return respond({ outcome: 'accepted', answers: Object.fromEntries(values), annotations: {} });
        },
      });
      return;
    }

    const planContent = params?.planContent;
    if (planContent !== null && (typeof planContent !== 'string' || planContent.trim() === '')) {
      invalid();
      return;
    }
    publish({
      ...entry, method, toolCallId, planContent,
      respond(decision) {
        if (decision?.outcome === 'approved') return respond({ outcome: 'approved' });
        if (decision?.outcome === 'cancelled' && typeof decision.feedback === 'string' && decision.feedback.trim() !== '') {
          return respond({ outcome: 'cancelled', feedback: decision.feedback });
        }
        return false;
      },
    });
  }

  function settleRequest(id: RpcId, entry: PendingRequest, reason: GrokRequestClosed['reason'], reply?: RpcReply): boolean {
    pending.delete(id);
    const sent = reply !== undefined && write({ id, ...reply });
    notify(options.onRequestClosed, { ...entry, reason: reply !== undefined && !sent ? 'disconnected' : reason });
    return sent;
  }

  function clearRequests(reason: GrokRequestClosed['reason'], answer: boolean): void {
    for (const [id, entry] of pending) {
      const reply = entry.method === 'session/request_permission' ? PERMISSION_CANCELLED : EXTENSION_CANCELLED;
      settleRequest(id, entry, reason, answer ? reply : undefined);
    }
  }

  function connect(): Promise<GrokConnection> {
    opening ??= (async () => {
      if (closing !== undefined) throw new GrokAcpError('Grok ACP is closing', 'disconnected');
      try {
        const init = await request('initialize', {
          protocolVersion: 1,
          clientCapabilities: {},
          ...(options.clientVersion === undefined ? {} : { clientInfo: { name: 'Parley', version: options.clientVersion } }),
        });
        if (init.protocolVersion !== 1) throw new GrokAcpError('Grok CLI did not negotiate ACP v1', 'protocol', 'initialize');
        const agentCapabilities = object(init.agentCapabilities) ?? {};
        const sessionCapabilities = object(agentCapabilities.sessionCapabilities);
        canClose = object(sessionCapabilities?.close) !== undefined;

        const authMethods = Array.isArray(init.authMethods) ? init.authMethods.map((item: unknown) => object(item)?.id) : [];
        const cached = authMethods.includes('cached_token');
        const defaultAuth = object(init._meta)?.defaultAuthMethodId;
        const saved = options.restore?.sessionId;
        if (defaultAuth === 'xai.api_key' || (!cached && authMethods.includes('xai.api_key'))) {
          throw new GrokAcpError(
            API_KEY_PROFILE, 'sign-in', 'initialize', undefined, 'api-key-profile',
          );
        }
        if (!cached && saved !== undefined) throw new GrokAcpError(SIGN_IN, 'sign-in', 'initialize');
        // A signed-in profile opens directly. The clean profile returns
        // auth_required from session/new. Never send authenticate or start OAuth here.
        // A leader socket already has a TUI conversation, so session/new is never valid there.
        const leader = options.leaderSocket !== undefined;
        if (leader && (saved === undefined || saved === '')) {
          throw new GrokAcpError('Grok ACP requires a saved session ID to restore', 'invalid');
        }
        let method: OpenMethod = 'session/new';
        if (saved !== undefined) {
          const resume = object(sessionCapabilities?.resume) !== undefined;
          const load = agentCapabilities.loadSession === true;
          if (options.restore?.replayHistory !== true && resume) method = 'session/resume';
          else if (load) method = 'session/load';
          else throw new GrokAcpError('Grok CLI did not advertise the requested session restore capability', 'restore');
        } else if (leader) {
          throw new GrokAcpError('Grok ACP requires a saved session ID to restore', 'invalid');
        }
        if (method === 'session/load') historySession = saved;
        const opened = await request(method, {
          cwd: options.cwd,
          mcpServers: options.mcpServers.map(({ name, command, args, env }) => ({ name, command, args, env })),
          ...(saved === undefined ? {} : { sessionId: saved }),
        }, undefined, (result) => {
          if (!cached) throw new GrokAcpError(SIGN_IN, 'sign-in', method);
          const returned = result.sessionId;
          const metadataId = object(result._meta)?.sessionId;
          if (saved !== undefined && ((returned !== undefined && returned !== saved)
            || (metadataId != null && metadataId !== saved))) {
            throw new GrokAcpError('Grok returned a different session ID while restoring', 'restore', method);
          }
          const id = saved ?? returned;
          if (typeof id !== 'string' || id === '') throw new GrokAcpError('Grok did not return a session ID', 'protocol', method);
          sessionId = id;
          historySession = undefined;
          ready = true;
          config(method, id, result);
        });
        const count = method === 'session/load' ? object(opened._meta)?.['x.ai/session/turnCount'] : undefined;
        return {
          sessionId: sessionId!, method, authMethod: 'cached_token', agentCapabilities,
          ...(typeof count === 'number' && Number.isSafeInteger(count) && count >= 0 ? { turnCount: count } : {}),
        };
      } catch (error) {
        if (error instanceof GrokAcpError) shutdown(error, true);
        throw error;
      }
    })();
    return opening;
  }

  function idleSession(): string {
    if (dead !== undefined) throw dead;
    if (!ready || sessionId === undefined || closing !== undefined) throw new GrokAcpError('Grok ACP session is not ready', 'not-ready');
    if (turn !== undefined || changingConfig) throw new GrokAcpError('Grok ACP session is busy', 'busy');
    return sessionId;
  }

  async function prompt(text: string): Promise<GrokPromptResult> {
    const id = idleSession();
    const current: PromptTurn = { accepting: true, cancelled: false, requestIds: new Set() };
    turn = current;
    try {
      const result = await request('session/prompt', { sessionId: id, prompt: [{ type: 'text', text }] }, null);
      if (typeof result.stopReason !== 'string') {
        throw new GrokAcpError('Grok ACP prompt result lacks a stop reason', 'protocol', 'session/prompt');
      }
      return { ...result, stopReason: result.stopReason };
    } finally {
      clearTimeout(current.timer);
      clearRequests('finished', true);
      turn = undefined;
    }
  }

  async function mutate(method: 'session/set_mode' | 'session/set_config_option', fields: JsonObject): Promise<void> {
    const id = idleSession();
    const revision = configRevision;
    changingConfig = true;
    try {
      await request(method, { sessionId: id, ...fields }, undefined, (result) => {
        if (closing !== undefined) throw new GrokAcpError('Grok ACP is closing', 'disconnected', method);
        if (method === 'session/set_config_option') {
          if (!Array.isArray(result.configOptions)) {
            throw new GrokAcpError('Grok ACP did not confirm the configuration', 'protocol', method);
          }
          if (revision === configRevision) config(method, id, result);
        }
      });
    } finally {
      changingConfig = false;
    }
  }

  async function setMode(modeId: string): Promise<void> {
    if (modeId.trim() === '') throw new GrokAcpError('Grok ACP mode ID is empty', 'invalid');
    // The Grok response is empty. The CLI reports the mode with current_mode_update.
    await mutate('session/set_mode', { modeId });
  }

  async function setConfigOption(configId: string, value: string): Promise<void> {
    if (configId.trim() === '' || value.trim() === '') throw new GrokAcpError('Grok ACP config ID or value is empty', 'invalid');
    await mutate('session/set_config_option', { configId, value });
  }

  function cancel(): void {
    if (dead !== undefined || sessionId === undefined || !turn?.accepting || turn.cancelled) return;
    turn.cancelled = true;
    turn.timer = setTimeout(() => shutdown(new GrokAcpError('Grok ACP did not finish the cancelled prompt', 'timeout', 'session/cancel'), true),
      options.cancelTimeoutMs ?? CANCEL_TIMEOUT_MS);
    turn.timer.unref();
    write({ method: 'session/cancel', params: { sessionId } });
    clearRequests('cancelled', true);
  }

  function close(): Promise<void> {
    closing ??= Promise.resolve().then(async () => {
      cancel();
      if (dead === undefined && canClose && sessionId !== undefined) {
        try {
          await request('session/close', { sessionId }, CLOSE_TIMEOUT_MS);
        } catch {
          // Closing the child is still required if the RPC is rejected or unanswered.
        }
      }
      shutdown(new GrokAcpError('Grok ACP was closed', 'disconnected'), false);
      await exited;
    });
    return closing;
  }

  return { pid: child.pid, connect, prompt, setMode, setConfigOption, cancel, close };
}
