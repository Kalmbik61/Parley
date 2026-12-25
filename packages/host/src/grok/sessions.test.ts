import { describe, expect, it, vi } from 'vitest';
import type { SessionRef } from '@parley/protocol';
import { createGrokSessions } from './sessions.js';
import { GrokAcpError, type GrokTransportOptions, type GrokPromptResult, type GrokRequest } from './transport.js';

const ref: SessionRef = { projectPath: '/project', workId: 'w-01', sessionId: 's-01' };
const binary = '/usr/local/bin/grok';
const input = { command: binary, cwd: '/project', env: {}, mcpServers: [], savedId: null };

function rig(options: { fail?: GrokAcpError; refuseScheduledPrompt?: (ref: SessionRef, kind: 'approval' | 'question') => boolean } = {}) {
  let hooks!: GrokTransportOptions;
  let end!: (value: GrokPromptResult) => void;
  const feed = {
    grokStart: vi.fn(async () => ({ replayHistory: true })),
    grokPrompt: vi.fn(), grokUpdate: vi.fn(), grokRequest: vi.fn(), grokRequestClosed: vi.fn(),
    grokTurnEnd: vi.fn(), grokDisconnect: vi.fn(),
  };
  const prompt = vi.fn(() => new Promise<GrokPromptResult>(resolve => end = resolve));
  const cancel = vi.fn();
  const auth = vi.fn();
  const factory = vi.fn((wire: GrokTransportOptions) => {
    hooks = wire;
    return {
      pid: 123,
      async connect() {
        if (options.fail) throw options.fail;
        return { sessionId: wire.restore?.sessionId ?? 'returned-id', method: 'session/new' as const, authMethod: 'cached_token' as const, agentCapabilities: {} };
      },
      prompt, cancel, setMode: vi.fn(async () => {}), setConfigOption: vi.fn(async () => {}),
      close: vi.fn(async () => hooks.onExit?.({ exitCode: 0, signal: null, error: new GrokAcpError('closed', 'disconnected') })),
    };
  });
  const activity = vi.fn();
  const runtime = createGrokSessions({ feed, transport: factory, observeAuth: auth, activity,
    ...(options.refuseScheduledPrompt === undefined ? {} : { refuseScheduledPrompt: options.refuseScheduledPrompt }),
  });
  return { runtime, feed, factory, prompt, cancel, auth, activity, complete: () => end({ stopReason: 'end_turn' }), wire: () => hooks };
}

describe('host-owned Grok ACP sessions', () => {
  it('opens with a single generation, publishes only after persistence and sends one turn', async () => {
    const { runtime, feed, factory, prompt, complete, auth } = rig();
    const opened = await runtime.open(ref, input);
    expect(opened.sessionId).toBe('returned-id');
    expect(factory).toHaveBeenCalledTimes(1);
    expect(auth).toHaveBeenCalledWith(true);
    await expect(runtime.open(ref, input)).rejects.toMatchObject({ code: 'conflict' });
    expect(runtime.state(ref)).toBeNull();
    expect(runtime.submit(ref, 'too early')).toBe('blocked');
    runtime.activate(ref, opened.generation);
    expect(runtime.state(ref)).toMatchObject({ sessionId: 'returned-id', busy: false });
    expect(runtime.submit(ref, 'first')).toBe('submitted');
    expect(runtime.submit(ref, 'second')).toBe('busy');
    expect(prompt.mock.calls).toEqual([['first']]);
    expect(feed.grokPrompt.mock.calls).toEqual([[ref, expect.any(String), 'first']]);
    complete();
    await vi.waitFor(() => expect(runtime.state(ref)?.busy).toBe(false));
    expect(feed.grokTurnEnd.mock.calls).toEqual([[ref, expect.any(String), { stopReason: 'end_turn' }]]);
    await runtime.close(ref);
    expect(runtime.state(ref)).toBeNull();
  });

  it.each([false, true])('routes Grok ACP requests before blocked activity (unattended: %s)', async (unattended) => {
    const refuseScheduledPrompt = vi.fn(() => unattended);
    const { runtime, feed, activity, complete, wire } = rig({ refuseScheduledPrompt });
    const opened = await runtime.open(ref, input);
    runtime.activate(ref, opened.generation);
    runtime.submit(ref, 'first');
    const respond = vi.fn(() => true);
    const identity = { sessionId: opened.sessionId, requestId: 'request', rpcId: 1, respond };
    const requests = [
      { ...identity, method: 'session/request_permission', permission: { toolCall: { toolCallId: 'tool' },
        options: [{ optionId: 'once', name: 'Allow once', kind: 'allow_once' }] } },
      { ...identity, method: '_x.ai/ask_user_question', toolCallId: 'question', questions: [], mode: 'default' },
      { ...identity, method: '_x.ai/exit_plan_mode', toolCallId: 'plan', planContent: null },
    ] satisfies GrokRequest[];
    for (const request of requests) wire().onRequest?.(request);

    expect(refuseScheduledPrompt.mock.calls).toEqual([[ref, 'approval'], [ref, 'question'], [ref, 'approval']]);
    expect(feed.grokRequest).toHaveBeenCalledTimes(unattended ? 0 : requests.length);
    expect(activity.mock.calls.filter(([, state]) => state === 'blocked')).toHaveLength(unattended ? 0 : requests.length);
    expect(respond).not.toHaveBeenCalled();
    complete();
    await runtime.close(ref);
  });

  it('passes a saved provider ID back with replay and does not auto-submit a turn', async () => {
    const { runtime, factory, prompt } = rig();
    const opened = await runtime.open(ref, { ...input, savedId: 'old' });
    expect(opened.sessionId).toBe('old');
    expect(factory).toHaveBeenCalledWith(expect.objectContaining({ restore: { sessionId: 'old', replayHistory: true } }));
    runtime.activate(ref, opened.generation);
    expect(prompt).not.toHaveBeenCalled();
    await runtime.close(ref);
  });

  it('closes a failed startup and records only explicit auth rejection', async () => {
    const { runtime, auth, feed } = rig({ fail: new GrokAcpError('sign in', 'sign-in', 'session/new', -32000, 'auth-required') });
    await expect(runtime.open(ref, input)).rejects.toMatchObject({ code: 'bad_request' });
    expect(auth).toHaveBeenCalledWith(false);
    expect(feed.grokDisconnect).toHaveBeenCalledTimes(1);
    expect(runtime.state(ref)).toBeNull();
  });

  it.each([
    ['rpc', 'Grok could not start an ACP session (session/new, RPC -32000).'],
    ['billing', 'Grok reports a billing or subscription issue. Check your account in the Grok CLI.'],
  ] as const)('keeps %s startup errors separate from sign-in without copying provider text', async (code, message) => {
    const { runtime, auth } = rig({ fail: new GrokAcpError('secret diagnostic', code, 'session/new', -32000) });
    await expect(runtime.open(ref, input)).rejects.toMatchObject({ message });
    expect(auth).not.toHaveBeenCalled();
  });

  it.each([
    [new GrokAcpError('secret diagnostic', 'rpc', 'session/prompt', -32000),
      'Grok could not complete this turn (session/prompt, RPC -32000).', false],
    [new GrokAcpError('secret diagnostic', 'sign-in', 'session/prompt', -32000, 'auth-required'),
      'Grok could not complete this turn. Sign in using the Grok CLI terminal. No cached subscription authentication is available.', true],
    [new Error('secret diagnostic'), 'Grok could not complete this turn.', false],
  ] as const)('labels prompt errors as turns and only updates auth on explicit rejection', async (error, message, signedOut) => {
    const { runtime, feed, prompt, auth, activity } = rig();
    const opened = await runtime.open(ref, input);
    runtime.activate(ref, opened.generation);
    prompt.mockRejectedValueOnce(error);
    expect(runtime.submit(ref, 'first')).toBe('submitted');
    await vi.waitFor(() => expect(feed.grokTurnEnd).toHaveBeenCalledWith(ref, expect.any(String), { stopReason: 'error', message }));
    expect(auth.mock.calls).toEqual(signedOut ? [[true], [false]] : [[true]]);
    // Only an answer of the provider is its error.
    await vi.waitFor(() => expect(activity.mock.lastCall).toEqual([ref, 'ended', undefined, error instanceof GrokAcpError ? { error: error.code, text: message } : undefined]));
    await runtime.close(ref);
  });

  it('holds mode busy until authoritative config arrives and allows only one owner per native ID', async () => {
    const { runtime, wire, factory } = rig();
    const roomRef = { ...ref, sessionId: 's-02' };
    const opened = await runtime.open(ref, { ...input, savedId: 'same-native-id' });
    await expect(runtime.open(roomRef, { ...input, savedId: 'same-native-id' })).rejects.toMatchObject({ code: 'conflict' });
    expect(factory).toHaveBeenCalledTimes(1);
    runtime.activate(ref, opened.generation);
    const mode = runtime.setMode(ref, 'plan', opened.generation);
    await Promise.resolve();
    expect(runtime.state(ref)).toMatchObject({ busy: true });
    expect(runtime.state(ref)?.currentModeId).toBeUndefined();
    expect(runtime.submit(ref, 'concurrent')).toBe('busy');
    wire().onConfig?.({ sessionId: 'same-native-id', source: 'session/update', currentModeId: 'plan' });
    await expect(mode).resolves.toMatchObject({ currentModeId: 'plan', busy: false });
    await runtime.close(ref);
  });

  it('advances the generation when an early native takeover failure keeps Chat alive', async () => {
    const { runtime } = rig();
    const opened = await runtime.open(ref, input);
    runtime.activate(ref, opened.generation);
    const ticket = runtime.handoff.begin(ref, opened.generation);
    expect(runtime.state(ref)).toMatchObject({ owner: 'switching', generation: ticket });
    expect(runtime.submit(ref, 'too early')).toBe('blocked');
    runtime.handoff.release(ref, ticket);
    expect(runtime.state(ref)).toMatchObject({ owner: 'chat', sessionId: opened.sessionId });
    expect(runtime.state(ref)!.generation).toBeGreaterThan(ticket);
    expect(() => runtime.interrupt(ref, opened.generation)).toThrow('generation is not active');
    await runtime.close(ref);
  });

  it('ignores late callbacks from a closed generation and rejects stale configuration changes', async () => {
    const { runtime, feed, wire } = rig();
    const first = await runtime.open(ref, input);
    const old = wire();
    runtime.activate(ref, first.generation);
    await runtime.close(ref);
    const next = await runtime.open(ref, input);
    runtime.activate(ref, next.generation);
    old.onUpdate?.({ sessionId: 'returned-id', phase: 'live', update: { sessionUpdate: 'agent_message_chunk' } });
    expect(feed.grokUpdate).not.toHaveBeenCalled();
    await expect(runtime.setMode(ref, 'plan', first.generation)).rejects.toMatchObject({ code: 'conflict' });
    await runtime.close(ref);
  });

  it('reattaches a leader subscriber without a new session or a disconnect', async () => {
    let alive = true;
    const died = () => ({ exitCode: 9, signal: null, error: new GrokAcpError('died', 'disconnected') });
    const { runtime, feed, factory, wire } = rig();
    await expect(runtime.open(ref, { ...input, leaderSocket: '/tmp/leader.sock', tuiAlive: () => alive }))
      .rejects.toMatchObject({ code: 'bad_request' });
    expect(factory).not.toHaveBeenCalled();

    const opened = await runtime.open(ref, {
      ...input, savedId: 'same', leaderSocket: '/tmp/leader.sock', tuiAlive: () => alive,
    });
    expect(opened.sessionId).toBe('same');
    expect(factory.mock.calls[0]?.[0]).toEqual(expect.objectContaining({
      leaderSocket: '/tmp/leader.sock',
      restore: { sessionId: 'same', replayHistory: true },
    }));
    const first = wire();
    first.onExit?.(died());
    expect(feed.grokDisconnect).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(factory).toHaveBeenCalledTimes(2), { timeout: 2000 });
    const second = factory.mock.calls[1]?.[0];
    expect(second).toEqual(expect.objectContaining({
      leaderSocket: '/tmp/leader.sock',
      restore: { sessionId: 'same' },
    }));
    expect(second?.restore?.replayHistory).not.toBe(true);
    first.onExit?.(died());
    expect(factory).toHaveBeenCalledTimes(2);
    expect(feed.grokDisconnect).not.toHaveBeenCalled();

    alive = false;
    second?.onExit?.(died());
    expect(feed.grokDisconnect).toHaveBeenCalledTimes(1);
    await runtime.close(ref);
  });
});
