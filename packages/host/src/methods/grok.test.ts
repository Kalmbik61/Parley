import { expect, it, vi } from 'vitest';
import type { FeedPermissionCard, WorkMap } from '@parley/core';
import { viewMap } from '@parley/core';
import { fakeClient, REF } from '../../test/feed-fakes.js';
import type { RequestInfo } from '../context.js';
import { createGrokHandlers, grokSessionState, type GrokStateSource } from './grok.js';

vi.mock('@parley/core', async (original) => ({
  ...(await original<typeof import('@parley/core')>()),
  viewMap: vi.fn(),
}));

const local = { client: fakeClient() } as RequestInfo;
const state: GrokStateSource = {
  generation: 12, sessionId: 'grok-session', owner: 'chat', busy: false,
  configOptions: [
    { id: 'reasoning_effort', type: 'select', name: 'Effort', currentValue: 'low',
      options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High', _meta: 'not exposed' }] },
    { id: 'permission', type: 'select', name: 'Permission', currentValue: 'allow',
      options: [{ value: 'allow', name: 'Allow' }] },
  ],
};

function runtime() {
  let current = state;
  return {
    state: vi.fn(() => current),
    setMode: vi.fn(async () => { current = { ...state, currentModeId: 'plan' }; }),
    setConfigOption: vi.fn(),
    interrupt: vi.fn(),
    replace(next: GrokStateSource) { current = next; },
  };
}

it('accepts an active runtime with no optional settings payload', () => {
  expect(grokSessionState({ generation: 7, sessionId: 'native-id', owner: 'chat', busy: false })).toEqual({
    generation: 7, sessionId: 'native-id', owner: 'chat', busy: false,
    modes: ['default', 'plan'], currentModeId: null, configOptions: [],
  });
});

it('projects only offered settings and never assumes the current planning mode', () => {
  const result = grokSessionState(state);
  expect(result).toMatchObject({
    modes: ['default', 'plan'], currentModeId: null,
    configOptions: [{ id: 'reasoning_effort', currentValue: 'low' }],
  });
  expect(result?.configOptions).toHaveLength(1);
  expect(JSON.stringify(result)).not.toContain('not exposed');
});

it('rejects stale generations and unadvertised options before invoking the runtime', async () => {
  const service = runtime();
  const handlers = createGrokHandlers(service);
  await expect(handlers.setMode({ ref: REF, generation: 11, modeId: 'plan' }, local)).rejects.toMatchObject({ code: 'conflict' });
  await expect(handlers.setConfigOption({ ref: REF, generation: 12, configId: 'reasoning_effort', value: 'other' }, local))
    .rejects.toMatchObject({ code: 'bad_request' });
  expect(service.setConfigOption).not.toHaveBeenCalled();
  expect(service.setMode).not.toHaveBeenCalled();
  await expect(handlers.setMode({ ref: REF, generation: 12, modeId: 'plan' }, local)).resolves.toMatchObject({ currentModeId: 'plan' });
  expect(service.setMode).toHaveBeenCalledTimes(1);
  expect(service.setMode).toHaveBeenCalledWith(REF, 'plan', 12);
  service.replace({ ...state, owner: 'terminal' });
  await expect(handlers.interrupt({ ref: REF, generation: 12 }, local)).rejects.toMatchObject({ code: 'conflict' });
  expect(service.interrupt).not.toHaveBeenCalled();
});

it('does not return a mutation acknowledgement from a replaced process', async () => {
  const service = runtime();
  service.setMode.mockImplementationOnce(async () => { service.replace({ ...state, generation: 13 }); });
  await expect(createGrokHandlers(service).setMode({ ref: REF, generation: 12, modeId: 'plan' }, local)).rejects.toMatchObject({ code: 'conflict' });
});

it('publishes only member cards and rechecks membership when settling through the shared feed', async () => {
  let members = [REF.sessionId, 'claude-session'];
  vi.mocked(viewMap).mockImplementation(async (_path, _workId, reader) => reader({
    work: { status: 'active' },
    rooms: [{ id: 'r-01', members }],
    sessions: [
      { id: REF.sessionId, lifecycle: 'active', provider: 'grok' },
      { id: 'claude-session', lifecycle: 'active', provider: 'claude' },
      { id: 'other-grok', lifecycle: 'active', provider: 'grok' },
    ],
  } as WorkMap));
  const card: FeedPermissionCard = {
    kind: 'permission', id: 'allow-id', cardId: 'allow-id', at: '2026-11-30T00:00:00Z',
    state: 'pending', toolName: 'Edit', toolUseId: 'call-1', toolInput: {}, suggestions: [], notified: false,
  };
  const feed = {
    snapshot: vi.fn().mockResolvedValue({ items: [card, { kind: 'text', id: 'private', text: 'private letter' }] }),
    decide: vi.fn().mockResolvedValueOnce({ applied: true, state: 'allowed' }).mockResolvedValue({ applied: false, state: 'allowed' }),
  };
  const handlers = createGrokHandlers(runtime(), feed);
  const params = { projectPath: REF.projectPath, workId: REF.workId, roomId: 'r-01' };
  await expect(handlers.roomActions(params, local)).resolves.toEqual({ actions: [{ sessionId: REF.sessionId, card }] });
  expect(feed.snapshot).toHaveBeenCalledTimes(1);
  expect(feed.snapshot).toHaveBeenCalledWith(REF, undefined, 'attention', local.client);
  const input = { ref: REF, roomId: 'r-01', cardId: card.cardId, decision: { kind: 'permission', behavior: 'allow' } } as const;
  await expect(handlers.decideRoomAction(input, local)).resolves.toMatchObject({ applied: true });
  await expect(handlers.decideRoomAction(input, local)).resolves.toMatchObject({ applied: false });
  expect(feed.decide).toHaveBeenCalledWith(REF, card.cardId, input.decision);
  members = [];
  await expect(handlers.decideRoomAction(input, local)).resolves.toMatchObject({ applied: false, state: 'stale' });
  expect(feed.decide).toHaveBeenCalledTimes(2);
  await expect(handlers.roomActions(params, { client: { role: 'remote' } } as RequestInfo)).rejects.toMatchObject({ code: 'not_found' });
});

it('fences handoff against the incoming generation and acknowledges only the same native conversation', async () => {
  const service = runtime();
  const setOwner = vi.fn(async (): Promise<GrokStateSource> => {
    const next = { ...state, generation: 13, owner: 'terminal' as const };
    service.replace(next);
    return next;
  });
  const handlers = createGrokHandlers(service, undefined, setOwner);
  const input = { ref: REF, owner: 'terminal' as const };
  await expect(handlers.setOwner({ ...input, generation: 11 }, local)).rejects.toMatchObject({ code: 'conflict' });
  expect(setOwner).not.toHaveBeenCalled();
  await expect(handlers.setOwner({ ...input, generation: 12 }, local)).resolves.toMatchObject({
    owner: 'terminal', generation: 13, sessionId: state.sessionId,
  });
  expect(setOwner).toHaveBeenCalledWith(REF, 'terminal', 12);
  setOwner.mockImplementationOnce(async () => {
    const next = { ...state, generation: 14, owner: 'chat' as const, sessionId: 'other-conversation' };
    service.replace(next);
    return next;
  });
  await expect(handlers.setOwner({ ref: REF, owner: 'chat', generation: 13 }, local)).rejects.toMatchObject({ code: 'conflict' });
});
