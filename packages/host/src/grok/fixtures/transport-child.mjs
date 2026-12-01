// Synthetic ACP v1 frames, not a recording from an authenticated Grok account.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { createInterface } from 'node:readline';
import { setTimeout } from 'node:timers';

const mode = process.argv[2];
const load = mode === 'load' || mode === 'load-fallback';
const existing = load || mode === 'resume' || mode === 'mismatch' || mode === 'missing' || mode === 'unsupported';
const sessionId = existing ? 'saved-session' : 'new-session';
let promptId;
let initialized = false;
let turns = 0;
let reverseReplies = 0;
let cancelled = false;
const send = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
const result = (id, payload = {}) => send({ id, result: payload });
const error = (id, code, message, data) => send({ id, error: { code, message, data } });
const update = (update, id = sessionId, meta) => send({
  method: 'session/update', params: { sessionId: id, update, ...(meta ? { _meta: meta } : {}) },
});
const question = (id, target = sessionId) => send({
  id, method: '_x.ai/ask_user_question',
  params: { sessionId: target, toolCallId: 'question-tool', mode: 'default', questions: [{
    question: 'Which color?',
    ...(turns === 1 ? { multiSelect: null } : {}),
    options: [{ label: 'Red', description: 'Choose red' }, { label: 'Blue', description: turns === 1 ? 'Choose blue' : null }],
  }] },
});
const plan = (id, planContent = '# Draft\nCheck lab') => send({
  id, method: '_x.ai/exit_plan_mode',
  params: { sessionId, toolCallId: 'plan-tool', planContent },
});
const configOptions = (currentValue) => [{
  id: 'reasoning_effort', type: 'select', name: 'Reasoning effort', currentValue,
  options: ['low', 'medium', 'high'].map((value) => ({ value, name: value })),
}];
const chunk = (text) => ({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
const permission = (id, target = sessionId) => send({
  id,
  method: 'session/request_permission',
  params: {
    sessionId: target,
    toolCall: { toolCallId: 'call-1', title: 'Edit fixture' },
    options: [
      { optionId: 'go', kind: 'allow_once', name: 'Allow once' },
      { optionId: 'stop', kind: 'reject_once', name: 'Reject' },
    ],
  },
});

const cliArgs = process.argv.slice(3);
const leaderAt = cliArgs.indexOf('--leader-socket');
if (leaderAt === -1) assert.deepEqual(cliArgs, ['--no-auto-update', 'agent', '--no-leader', 'stdio']);
else assert.deepEqual(cliArgs, ['--no-auto-update', 'agent', '--leader', '--leader-socket', cliArgs[leaderAt + 1], 'stdio']);
assert.equal(process.env.XAI_API_KEY, undefined);
assert.equal(process.env.GROK_API_KEY, undefined);
assert.equal(process.env.XAI_BASE_URL, undefined);
assert.equal(process.env.PARLEY_HOST_TOKEN, undefined);
assert.equal(process.env.GROK_HOME, '/stub-account-profile');

for await (const line of createInterface({ input: process.stdin })) {
  const { jsonrpc, id, method, params, result: reply, error: failure } = JSON.parse(line);
  assert.equal(jsonrpc, '2.0');
  switch (method) {
    case 'initialize':
      if (mode === 'no-initialize') break;
      assert.equal(params.protocolVersion, 1);
      assert.deepEqual(params.clientCapabilities, {});
      initialized = true;
      result(id, {
        protocolVersion: mode === 'wrong-version' ? 2 : 1,
        agentCapabilities: {
          loadSession: load,
          sessionCapabilities: {
            ...(mode === 'unsupported' || mode === 'load-fallback' ? {} : { resume: {} }),
            ...(mode === 'no-close' ? {} : { close: {} }),
          },
        },
        authMethods: [
          { id: 'grok.com', name: 'Interactive sign-in' },
          ...(mode === 'api-key-profile' ? [{ id: 'xai.api_key', name: 'API key' }] : []),
          ...(mode === 'interactive-only' ? [] : [{ id: 'cached_token', name: 'Cached token' }]),
        ],
        _meta: { defaultAuthMethodId: mode === 'api-key-profile' ? 'xai.api_key' : null },
      });
      break;
    case 'authenticate':
      assert.fail('a subscription profile must not receive authenticate');
      break;
    case 'session/new':
    case 'session/load':
    case 'session/resume':
      if (leaderAt !== -1) assert.notEqual(method, 'session/new');
      assert.equal(initialized, true);
      assert.notEqual(mode, 'api-key-profile');
      assert.equal(method, existing ? load ? 'session/load' : 'session/resume' : 'session/new');
      assert.notEqual(mode, 'unsupported');
      assert.deepEqual(params, {
        cwd: process.cwd(),
        mcpServers: [{ name: 'parley', command: process.execPath, args: ['server'], env: [{ name: 'SCOPE', value: 'stub-session' }] }],
        ...(existing ? { sessionId } : {}),
      });
      if (mode === 'interactive-only' || mode === 'expired') {
        send({ method: '_x.ai/session/setup', params: { sessionId, phase: 'persistence_init' } });
        update(chunk('provisional output'));
        error(id, -32000, 'Authentication required', { debug: 'private-auth-diagnostic' });
      } else if (mode === 'ambiguous-open') {
        error(id, -32000, 'Server error: Authentication required was not confirmed; private-diagnostic', { code: 'SERVER_ERROR' });
      } else if (mode === 'missing') error(id, -32002, 'private-session-diagnostic');
      else if (mode === 'mismatch') result(id, { _meta: { sessionId: 'some-other-session' } });
      else {
        if (load) {
          update(chunk('history'));
          send({ method: '_x.ai/session/update', params: { sessionId,
            update: { sessionUpdate: 'turn_completed', prompt_id: 'old-prompt', stop_reason: 'end_turn' },
            _meta: { isReplay: true, eventId: 'replayed-turn' },
          } });
        }
        result(id, {
          ...(existing ? { _meta: { sessionId, ...(load ? { 'x.ai/session/turnCount': 1 } : {}) } } : { sessionId }),
          ...(mode === 'mutations' ? { configOptions: configOptions('low') } : {
            modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }] },
          }),
        });
        if (load) {
          send({ method: '_x.ai/session/update', params: { sessionId,
            update: { sessionUpdate: 'turn_completed', prompt_id: 'private-live' },
            _meta: { isReplay: false },
          } });
          update(chunk('live after load'));
        }
      }
      break;
    case 'session/prompt': {
      promptId = id;
      turns++;
      assert.deepEqual(params, { sessionId, prompt: [{ type: 'text', text: 'hello' }] });
      const explicit = {
        'auth-code': { code: 'AUTH_REQUIRED' },
        'billing-error': { error: { code: 'billing_hard_limit_reached' } },
        'quota-error': { code: 'INSUFFICIENT_QUOTA', httpStatus: 429 },
        'rate-error': { httpStatus: 429 },
      }[mode];
      if (explicit !== undefined) {
        error(id, -32000, 'private-diagnostic', { ...explicit, secret: 'not-on-the-feed' });
        break;
      }
      if (mode === 'malformed') {
        process.stdout.write('not-json\n');
        break;
      }
      if (mode === 'reverse') {
        question('misbound', 'another-session');
        break;
      }
      if (mode === 'bad-question') {
        for (const [id, item] of [
          ['bad-multi', { question: 'Color?', multiSelect: 'no', options: [{ label: 'Blue' }] }],
          ['bad-description', { question: 'Color?', multiSelect: false, options: [{ label: 'Blue', description: 0 }] }],
        ]) send({ id, method: '_x.ai/ask_user_question', params: {
          sessionId, toolCallId: 'question-tool', mode: 'default', questions: [item],
        } });
        break;
      }
      if (mode === 'reverse-cancel') {
        question('question-1');
        plan('plan-1');
        break;
      }
      update(chunk('wrong session'), 'another-session');
      const unicodeFrame = Buffer.from(JSON.stringify({
        jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: chunk('Привет 🚀') },
      }) + '\n');
      const split = unicodeFrame.indexOf(Buffer.from('🚀')) + 1;
      process.stdout.write(unicodeFrame.subarray(0, split));
      process.stdout.write(unicodeFrame.subarray(split));
      update({ sessionUpdate: 'config_option_update', configOptions: [{ id: 'mode', name: 'Mode', type: 'select' }] });
      if (mode === 'stream' || mode === 'cancel' || mode === 'stubborn' || mode === 'close' || mode === 'crash' || mode === 'parallel') {
        permission('permission-1', 'another-session');
      } else result(promptId, { stopReason: 'end_turn' });
      break;
    }
    case 'session/set_mode':
      assert.deepEqual(params, { sessionId, modeId: 'plan' });
      result(id); // The 1.0.92 CLI acknowledges the RPC before reporting its state.
      update({ sessionUpdate: 'current_mode_update', currentModeId: 'plan' });
      break;
    case 'session/set_config_option':
      assert.equal(params.sessionId, sessionId);
      if (params.configId === 'mode') {
        error(id, -32602, 'unknown config variable');
      } else {
        assert.deepEqual(params, { sessionId, configId: 'reasoning_effort', value: params.value });
        assert.ok(['high', 'low'].includes(params.value));
        if (params.value === 'low') {
          update({ sessionUpdate: 'config_option_update', configOptions: configOptions('medium') });
        }
        result(id, { configOptions: configOptions(params.value) });
      }
      break;
    case 'session/cancel':
      assert.equal(id, undefined);
      assert.deepEqual(params, { sessionId });
      cancelled = true;
      break;
    case 'session/close':
      assert.notEqual(mode, 'no-close');
      assert.deepEqual(params, { sessionId });
      if (mode === 'close') assert.equal(cancelled, true);
      result(id);
      break;
    default:
      if (id === 'bad-multi' || id === 'bad-description') {
        assert.equal(failure.code, -32602);
        if (++reverseReplies === 2) result(promptId, { stopReason: 'end_turn' });
      } else if (id === 'misbound') {
        assert.equal(failure.code, -32002);
        question('question-1');
        question('question-1');
      } else if (id === 'question-1') {
        if (mode === 'reverse-cancel') {
          assert.equal(cancelled, true);
          assert.equal(failure.code, -32800);
          reverseReplies++;
        } else {
          assert.deepEqual(reply, {
            outcome: 'accepted',
            answers: { 'Which color?': turns === 1 ? 'Blue' : 'Sea green' },
            annotations: {},
          });
          question('question-1'); // A repeat after settlement is not a new human request.
          plan('plan-1', turns === 2 ? null : undefined);
        }
      } else if (id === 'plan-1') {
        if (mode === 'reverse-cancel') {
          assert.equal(failure.code, -32800);
          assert.equal(++reverseReplies, 2);
          result(promptId, { stopReason: 'cancelled' });
        } else {
          assert.deepEqual(reply, turns === 1
            ? { outcome: 'cancelled', feedback: 'Add a test step.' }
            : { outcome: 'approved' });
          if (turns === 2) update({ sessionUpdate: 'current_mode_update', currentModeId: 'default' });
          result(promptId, { stopReason: 'end_turn' });
        }
      } else if (id === 'permission-1') {
        assert.equal(failure.code, -32002);
        permission(promptId); // Intentionally collide with the client request ID.
        permission(promptId); // Duplicate while pending.
        if (mode === 'crash') setTimeout(() => process.exit(17), 30);
        if (mode === 'stream') send({ id: 'extension', method: '_grok/unverified', params: { sessionId } });
      } else if (id === 'extension') {
        assert.equal(failure.code, -32601);
      } else {
        assert.equal(id, promptId);
        if (cancelled) {
          assert.deepEqual(reply, { outcome: { outcome: 'cancelled' } });
          if (mode !== 'stubborn' && mode !== 'close') result(promptId, { stopReason: 'cancelled' });
        } else {
          assert.deepEqual(reply, { outcome: { outcome: 'selected', optionId: mode === 'parallel' ? 'stop' : 'go' } });
          result(promptId, { stopReason: 'end_turn', usage: { fixture: true } });
          // Upstream's example waits for trailing chunks. Preserve them without a debounce.
          update(chunk('tail'), sessionId, { eventId: 'tail-event', promptId: 'grok-prompt' });
        }
      }
  }
}
