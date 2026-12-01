import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createGrokTransport, type GrokPermissionRequest, type GrokRequest, type GrokTransportOptions } from './transport.js';

const cwd = fileURLToPath(new URL('./fixtures', import.meta.url));
const stub = fileURLToPath(new URL('./fixtures/transport-child.mjs', import.meta.url));
const transports: Array<ReturnType<typeof createGrokTransport>> = [];

function launch(mode: string, overrides: Partial<GrokTransportOptions> = {}) {
  const transport = createGrokTransport({
    command: '/official/grok',
    cwd,
    env: { ...process.env, GROK_HOME: '/stub-account-profile', XAI_API_KEY: 'test-key', GROK_API_KEY: 'test-key', XAI_BASE_URL: 'test-host', PARLEY_HOST_TOKEN: 'test-token' },
    mcpServers: [{ name: 'parley', command: process.execPath, args: ['server'], env: [{ name: 'SCOPE', value: 'stub-session' }] }],
    spawn: (command, args, options) => {
      expect(command).toBe('/official/grok');
      return spawn(process.execPath, [stub, mode, ...args], options);
    },
    ...overrides,
  });
  transports.push(transport);
  return transport;
}

afterEach(async () => {
  await Promise.all(transports.splice(0).map((transport) => transport.close()));
});

describe('Grok ACP transport', () => {
  it('gates prompts on readiness and streams updates and provider config', async () => {
    const onUpdate = vi.fn();
    const onConfig = vi.fn();
    const onRequest = vi.fn();
    const onUnsupportedRequest = vi.fn();
    const transport = launch('stream', { onUpdate, onConfig, onRequest, onUnsupportedRequest });
    await expect(transport.prompt('hello')).rejects.toMatchObject({ code: 'not-ready' });
    const open = transport.connect();
    expect(transport.connect()).toBe(open);
    await expect(open).resolves.toMatchObject({ sessionId: 'new-session', method: 'session/new', authMethod: 'cached_token' });
    expect(onConfig).toHaveBeenCalledWith(expect.objectContaining({ source: 'session/new', modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }] } }));
    const turn = transport.prompt('hello');
    await expect(transport.prompt('hello')).rejects.toMatchObject({ code: 'busy' });
    await vi.waitFor(() => expect(onUnsupportedRequest).toHaveBeenCalledWith({ method: '_grok/unverified', rpcId: 'extension' }));
    expect(onUpdate).toHaveBeenCalledWith({ sessionId: 'new-session', phase: 'live', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Привет 🚀' } } });
    expect(onUpdate).not.toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'another-session' }));
    expect(onConfig).toHaveBeenLastCalledWith(expect.objectContaining({ source: 'session/update', configOptions: [{ id: 'mode', name: 'Mode', type: 'select' }] }));
    expect(onRequest).toHaveBeenCalledTimes(1);
    const request: GrokPermissionRequest = onRequest.mock.calls[0]![0];
    expect(request.permission.toolCall.toolCallId).toBe('call-1');
    expect(request.respond('not-offered')).toBe(false);
    expect(request.respond('go')).toBe(true);
    expect(request.respond('stop')).toBe(false);
    await expect(turn).resolves.toMatchObject({ stopReason: 'end_turn', usage: { fixture: true } });
    await vi.waitFor(() => expect(onUpdate).toHaveBeenLastCalledWith(expect.objectContaining({ update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'tail' } }, meta: { eventId: 'tail-event', promptId: 'grok-prompt' } })));
  });

  it.each(['interactive-only', 'expired'])('uses the direct open error without binding provisional IDs (%s)', async (mode) => {
    const onUpdate = vi.fn();
    const onConfig = vi.fn();
    const transport = launch(mode, { onUpdate, onConfig });
    const error = await transport.connect().catch((failure: unknown) => failure);
    expect(error).toMatchObject({ code: 'sign-in', reason: 'auth-required', method: 'session/new', rpcCode: -32000 });
    expect(String(error)).not.toContain('private-auth-diagnostic');
    expect(onUpdate).not.toHaveBeenCalled();
    expect(onConfig).not.toHaveBeenCalled();
  });

  it('does not infer sign-in from an ambiguous -32000 or auth words inside free text', async () => {
    const error = await launch('ambiguous-open').connect().catch((failure: unknown) => failure);
    expect(error).toMatchObject({ code: 'rpc', method: 'session/new', rpcCode: -32000 });
    expect(String(error)).not.toMatch(/Authentication required|private-diagnostic/);
  });

  it.each([
    ['auth-code', 'sign-in'], ['billing-error', 'billing'], ['quota-error', 'quota'], ['rate-error', 'rate-limit'],
  ])('classifies a structured signal without forwarding provider diagnostics (%s)', async (mode, code) => {
    const transport = launch(mode);
    await transport.connect();
    const error = await transport.prompt('hello').catch((failure: unknown) => failure);
    expect(error).toMatchObject({ code, method: 'session/prompt', rpcCode: -32000,
      ...(code === 'sign-in' ? { reason: 'auth-required' } : {}),
    });
    expect(String(error)).not.toMatch(/private-diagnostic|not-on-the-feed/);
  });

  it.each([false, true])('blocks an API-key default even with a cached subscription (restoring=%s)', async (restoring) => {
    const transport = launch('api-key-profile', restoring ? { restore: { sessionId: 'saved-session' } } : {});
    await expect(transport.connect()).rejects.toMatchObject({
      code: 'sign-in',
      method: 'initialize',
      message: expect.stringContaining('Choose a subscription-backed Grok profile or model'),
    });
  });

  it.each(['resume', 'load', 'load-fallback'])('uses the negotiated %s operation with the saved ID', async (mode) => {
    const onUpdate = vi.fn();
    const transport = launch(mode, { restore: { sessionId: 'saved-session', replayHistory: mode === 'load' }, onUpdate });
    await expect(transport.connect()).resolves.toMatchObject({ sessionId: 'saved-session',
      ...(mode === 'resume' ? { method: 'session/resume' } : { method: 'session/load', turnCount: 1 }),
    });
    if (mode === 'resume') {
      expect(onUpdate).not.toHaveBeenCalled();
    } else {
      expect(onUpdate).toHaveBeenNthCalledWith(1, expect.objectContaining({ sessionId: 'saved-session', phase: 'history' }));
      expect(onUpdate).toHaveBeenNthCalledWith(2, expect.objectContaining({
        sessionId: 'saved-session', phase: 'history',
        update: expect.objectContaining({ sessionUpdate: 'turn_completed', prompt_id: 'old-prompt' }),
      }));
      await vi.waitFor(() => expect(onUpdate).toHaveBeenNthCalledWith(3, expect.objectContaining({ sessionId: 'saved-session', phase: 'live' })));
      expect(onUpdate).toHaveBeenCalledTimes(3);
    }
  });

  it.each(['resume', 'load-fallback'])('leader attach uses %s and the leader argv, never session/new', async (mode) => {
    const seen: string[][] = [];
    const socket = '/tmp/parley-grok-leader/leader.sock';
    const transport = createGrokTransport({
      command: '/official/grok',
      cwd,
      env: { ...process.env, GROK_HOME: '/stub-account-profile', XAI_API_KEY: 'test-key', GROK_API_KEY: 'test-key' },
      mcpServers: [{ name: 'parley', command: process.execPath, args: ['server'], env: [{ name: 'SCOPE', value: 'stub-session' }] }],
      leaderSocket: socket,
      restore: { sessionId: 'saved-session' },
      spawn(command, args, options) {
        expect(command).toBe('/official/grok');
        seen.push(args);
        return spawn(process.execPath, [stub, mode, ...args], options);
      },
    });
    transports.push(transport);
    await expect(transport.connect()).resolves.toMatchObject({
      sessionId: 'saved-session',
      method: mode === 'resume' ? 'session/resume' : 'session/load',
    });
    expect(seen).toEqual([['--no-auto-update', 'agent', '--leader', '--leader-socket', socket, 'stdio']]);
  });

  it('does not spawn a leader subscriber without a session id', () => {
    const spawnImpl = vi.fn();
    expect(() => createGrokTransport({
      command: '/official/grok',
      cwd,
      mcpServers: [{ name: 'parley', command: process.execPath, args: [], env: [] }],
      leaderSocket: '/tmp/parley-grok-leader/leader.sock',
      spawn: spawnImpl,
    })).toThrow(/saved session ID/);
    expect(spawnImpl).not.toHaveBeenCalled();
  });

  it.each(['mismatch', 'missing', 'unsupported'])('fails restoration without replacing its ID (%s)', async (mode) => {
    const transport = launch(mode, { restore: { sessionId: 'saved-session' } });
    await expect(transport.connect()).rejects.toMatchObject({ code: 'restore', ...(mode === 'missing' ? { rpcCode: -32002 } : {}) });
  });

  it('does not run an unnegotiated history replay', async () => {
    const transport = launch('resume', { restore: { sessionId: 'saved-session', replayHistory: true } });
    await expect(transport.connect()).rejects.toMatchObject({ code: 'restore' });
  });

  it('routes question and plan replies exactly once even when wire IDs are reused', async () => {
    const requests: GrokRequest[] = [];
    const onConfig = vi.fn();
    const transport = launch('reverse', { onRequest: (request) => requests.push(request), onConfig });
    await transport.connect();
    const first = transport.prompt('hello');
    await vi.waitFor(() => expect(requests).toHaveLength(1));
    const question = requests[0]!;
    if (question.method !== '_x.ai/ask_user_question') throw new Error('Expected a question');
    expect(question).toMatchObject({ sessionId: 'new-session', toolCallId: 'question-tool', mode: 'default', questions: [{
      question: 'Which color?', multiSelect: false,
      options: [{ label: 'Red', description: 'Choose red' }, { label: 'Blue', description: 'Choose blue' }],
    }] });
    expect(question.respond({})).toBe(false);
    expect(question.respond({ 'Which color?': ' ', 'Not asked': 'Blue' })).toBe(false);
    expect(question.respond({ 'Which color?': 'Blue' })).toBe(true);
    expect(question.respond({ 'Which color?': 'Red' })).toBe(false);

    await vi.waitFor(() => expect(requests).toHaveLength(2));
    const plan = requests[1]!;
    if (plan.method !== '_x.ai/exit_plan_mode') throw new Error('Expected a plan');
    expect(plan).toMatchObject({ toolCallId: 'plan-tool', planContent: '# Draft\nCheck lab' });
    expect(plan.respond({ outcome: 'cancelled', feedback: '' })).toBe(false);
    expect(plan.respond({ outcome: 'cancelled', feedback: 'Add a test step.' })).toBe(true);
    await expect(first).resolves.toMatchObject({ stopReason: 'end_turn' });

    const second = transport.prompt('hello');
    await vi.waitFor(() => expect(requests).toHaveLength(3));
    expect(question.respond({ 'Which color?': 'Blue' })).toBe(false);
    const nextQuestion = requests[2]!;
    if (nextQuestion.method !== '_x.ai/ask_user_question') throw new Error('Expected a question');
    expect(nextQuestion.rpcId).toBe(question.rpcId);
    expect(nextQuestion.questions[0]?.multiSelect).toBe(false);
    expect(nextQuestion.questions[0]?.options[1]).toEqual({ label: 'Blue' });
    expect(nextQuestion.requestId).not.toBe(question.requestId);
    expect(nextQuestion.respond({ 'Which color?': 'Sea green' })).toBe(true);
    await vi.waitFor(() => expect(requests).toHaveLength(4));
    const nextPlan = requests[3]!;
    if (nextPlan.method !== '_x.ai/exit_plan_mode') throw new Error('Expected a plan');
    expect(nextPlan.planContent).toBeNull();
    expect(plan.respond({ outcome: 'approved' })).toBe(false);
    expect(nextPlan.respond({ outcome: 'approved' })).toBe(true);
    await expect(second).resolves.toMatchObject({ stopReason: 'end_turn' });
    expect(onConfig).toHaveBeenLastCalledWith(expect.objectContaining({ currentModeId: 'default', source: 'session/update' }));
  });

  it('rejects non-null malformed question fields without showing a card', async () => {
    const onRequest = vi.fn();
    const transport = launch('bad-question', { onRequest });
    await transport.connect();
    await expect(transport.prompt('hello')).resolves.toMatchObject({ stopReason: 'end_turn' });
    expect(onRequest).not.toHaveBeenCalled();
  });

  it('cancels question and plan without treating lifecycle cancellation as a human choice', async () => {
    const requests: GrokRequest[] = [];
    const onRequestClosed = vi.fn();
    const transport = launch('reverse-cancel', { onRequest: (request) => requests.push(request), onRequestClosed });
    await transport.connect();
    const turn = transport.prompt('hello');
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    transport.cancel();
    const [question, plan] = requests;
    if (question?.method !== '_x.ai/ask_user_question' || plan?.method !== '_x.ai/exit_plan_mode') throw new Error('Unexpected request');
    expect(question.respond({ 'Which color?': 'Blue' })).toBe(false);
    expect(plan.respond({ outcome: 'approved' })).toBe(false);
    expect(onRequestClosed.mock.calls.map(([request]) => request.reason)).toEqual(['cancelled', 'cancelled']);
    await expect(turn).resolves.toMatchObject({ stopReason: 'cancelled' });
  });

  it('sends scoped mode and option mutations and publishes confirmed state only', async () => {
    const onConfig = vi.fn();
    const transport = launch('mutations', { onConfig });
    await expect(transport.setMode('plan')).rejects.toMatchObject({ code: 'not-ready' });
    await transport.connect();
    expect(onConfig).toHaveBeenCalledTimes(1);
    expect(onConfig).toHaveBeenCalledWith(expect.objectContaining({ source: 'session/new' }));
    const changing = transport.setMode('plan');
    await expect(transport.setConfigOption('reasoning_effort', 'high')).rejects.toMatchObject({ code: 'busy' });
    await expect(transport.prompt('hello')).rejects.toMatchObject({ code: 'busy' });
    await changing;
    await vi.waitFor(() => expect(onConfig).toHaveBeenLastCalledWith({
      sessionId: 'new-session', currentModeId: 'plan', source: 'session/update',
    }));

    await expect(transport.setConfigOption('mode', 'plan')).rejects.toMatchObject({ rpcCode: -32602 });
    expect(onConfig).toHaveBeenCalledTimes(2);
    await transport.setConfigOption('reasoning_effort', 'high');
    expect(onConfig).toHaveBeenLastCalledWith(expect.objectContaining({
      source: 'session/set_config_option',
      configOptions: [expect.objectContaining({ id: 'reasoning_effort', currentValue: 'high' })],
    }));

    await transport.setConfigOption('reasoning_effort', 'low');
    expect(onConfig).toHaveBeenCalledTimes(4);
    expect(onConfig).toHaveBeenLastCalledWith(expect.objectContaining({
      source: 'session/update',
      configOptions: [expect.objectContaining({ id: 'reasoning_effort', currentValue: 'medium' })],
    }));
  });

  it('keeps identical wire IDs in different processes isolated', async () => {
    const handlers = [vi.fn(), vi.fn()];
    const first = launch('stream', { onRequest: handlers[0]! });
    const second = launch('parallel', { onRequest: handlers[1]! });
    await Promise.all([first.connect(), second.connect()]);
    const firstTurn = first.prompt('hello');
    const secondTurn = second.prompt('hello');
    await vi.waitFor(() => handlers.forEach((handler) => expect(handler).toHaveBeenCalledTimes(1)));
    const requests = handlers.map((handler) => handler.mock.calls[0]![0] as GrokPermissionRequest);
    expect(requests[0]!.rpcId).toBe(requests[1]!.rpcId);
    expect(requests[0]!.requestId).not.toBe(requests[1]!.requestId);
    expect(requests[1]!.respond('stop')).toBe(true);
    expect(requests[0]!.respond('go')).toBe(true);
    await expect(Promise.all([firstTurn, secondTurn])).resolves.toHaveLength(2);
  });

  it('cancels held requests once and invalidates their response handles', async () => {
    const onRequest = vi.fn();
    const onRequestClosed = vi.fn();
    const transport = launch('cancel', { onRequest, onRequestClosed });
    await transport.connect();
    const turn = transport.prompt('hello');
    await vi.waitFor(() => expect(onRequest).toHaveBeenCalledTimes(1));
    const request: GrokPermissionRequest = onRequest.mock.calls[0]![0];
    transport.cancel();
    transport.cancel();
    expect(request.respond('go')).toBe(false);
    expect(onRequestClosed).toHaveBeenCalledTimes(1);
    expect(onRequestClosed).toHaveBeenCalledWith(expect.objectContaining({ requestId: request.requestId, reason: 'cancelled' }));
    await expect(turn).resolves.toMatchObject({ stopReason: 'cancelled' });
  });

  it('closes the negotiated session during a prompt and drops pending work', async () => {
    const onRequest = vi.fn();
    const onExit = vi.fn();
    const transport = launch('close', { onRequest, onExit });
    await transport.connect();
    const turn = expect(transport.prompt('hello')).rejects.toMatchObject({ code: 'disconnected' });
    await vi.waitFor(() => expect(onRequest).toHaveBeenCalledTimes(1));
    const request: GrokPermissionRequest = onRequest.mock.calls[0]![0];
    const closed = transport.close();
    expect(transport.close()).toBe(closed);
    expect(request.respond('go')).toBe(false);
    await closed;
    await turn;
    expect(onExit).toHaveBeenCalledWith(expect.objectContaining({ exitCode: 0 }));
  });

  it('closes the child without sending the unadvertised session/close method', async () => {
    const onExit = vi.fn();
    const transport = launch('no-close', { onExit });
    await transport.connect();
    await transport.close();
    expect(onExit).toHaveBeenCalledWith(expect.objectContaining({ exitCode: 0 }));
  });

  it('terminates a child that ignores prompt cancellation', async () => {
    const onRequest = vi.fn();
    const transport = launch('stubborn', { onRequest, cancelTimeoutMs: 50 });
    await transport.connect();
    const turn = expect(transport.prompt('hello')).rejects.toMatchObject({ code: 'timeout', method: 'session/cancel' });
    await vi.waitFor(() => expect(onRequest).toHaveBeenCalledTimes(1));
    transport.cancel();
    await turn;
  });

  it('invalidates permissions and rejects the prompt when the child exits', async () => {
    const onRequestClosed = vi.fn();
    const onExit = vi.fn();
    let request: GrokPermissionRequest | undefined;
    const transport = launch('crash', { onRequest: (value) => { if (value.method === 'session/request_permission') request = value; }, onRequestClosed, onExit });
    await transport.connect();
    await expect(transport.prompt('hello')).rejects.toMatchObject({ code: 'disconnected' });
    expect(request?.respond('go')).toBe(false);
    expect(onRequestClosed).toHaveBeenCalledWith(expect.objectContaining({ reason: 'disconnected' }));
    expect(onExit).toHaveBeenCalledWith(expect.objectContaining({ exitCode: 17 }));
  });

  it('reports malformed frames without echoing their contents', async () => {
    const transport = launch('malformed');
    await transport.connect();
    await expect(transport.prompt('hello')).rejects.toMatchObject({ code: 'protocol', message: 'Invalid frame from Grok ACP' });
  });

  it('rejects relative MCP commands before launching Grok', () => {
    const start = vi.fn();
    expect(() => launch('unused', {
      mcpServers: [{ name: 'parley', command: './relative', args: [], env: [] }],
      spawn: start,
    })).toThrow('Grok ACP requires absolute workspace and MCP command paths');
    expect(start).not.toHaveBeenCalled();
  });

  it('rejects non-v1 and missing CLI handshakes', async () => {
    await expect(launch('wrong-version').connect()).rejects.toMatchObject({ code: 'protocol' });
    await expect(launch('unused', { command: '/no/such/grok', spawn }).connect()).rejects.toMatchObject({ code: 'missing-cli' });
  });

  it('bounds a stalled handshake', async () => {
    await expect(launch('no-initialize', { requestTimeoutMs: 50 }).connect()).rejects.toMatchObject({ code: 'timeout', method: 'initialize' });
  });
});
