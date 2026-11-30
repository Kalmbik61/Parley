import { isRoomArchived, viewMap, type FeedCard, type FeedItem } from '@parley/core';
import { grokConfigOption, grokModeId, type GrokConfigOption, type GrokModeId, type GrokOwner, type GrokSessionState, type SessionRef } from '@parley/protocol';
import type { Handler } from '../context.js';
import { HostError } from '../errors.js';
import type { FeedService } from '../feed/feed-service.js';

export interface GrokStateSource {
  generation: number;
  sessionId: string | null;
  busy: boolean;
  owner: GrokSessionState['owner'];
  currentModeId?: string | null | undefined;
  modes?: Readonly<Record<string, unknown>> | null | undefined;
  configOptions?: readonly unknown[] | undefined;
}

export interface GrokMethodRuntime {
  state(ref: SessionRef): GrokStateSource | null;
  setMode(ref: SessionRef, modeId: string, generation: number): unknown;
  setConfigOption(ref: SessionRef, configId: string, value: string, generation: number): unknown;
  interrupt(ref: SessionRef, generation: number): unknown;
}

function configChoices(config: GrokConfigOption): string[] {
  return config.options.flatMap(item => 'group' in item ? item.options.map(option => option.value) : [item.value]);
}

// The CLI may omit the modes list while supporting these two modes. Never
// infer its current mode or expose raw provider metadata in desktop events.
export function grokSessionState(state: GrokStateSource | null): GrokSessionState | null {
  if (state === null) return null;
  const offered = state.modes?.availableModes;
  const modes: GrokModeId[] = Array.isArray(offered)
    ? offered.flatMap((item: unknown) => {
        if (item === null || typeof item !== 'object') return [];
        const parsed = grokModeId.safeParse((item as { id?: unknown }).id);
        return parsed.success ? [parsed.data] : [];
      })
    : state.sessionId === null ? [] : ['default', 'plan'];
  const configOptions = (state.configOptions ?? []).flatMap(raw => {
    const parsed = grokConfigOption.safeParse(raw);
    if (!parsed.success) return [];
    const { id, category, options } = parsed.data;
    return options.length > 0 && (id === 'model' || id === 'reasoning_effort' || category === 'model' || category === 'thought_level')
      ? [parsed.data] : [];
  });
  const currentModeId = state.currentModeId !== undefined ? state.currentModeId : state.modes?.currentModeId;
  return {
    generation: state.generation, sessionId: state.sessionId, owner: state.owner, busy: state.busy,
    currentModeId: typeof currentModeId === 'string' ? currentModeId : null,
    modes, configOptions,
  };
}

const pendingCard = (item: FeedItem): item is FeedCard =>
  (item.kind === 'permission' || item.kind === 'question' || item.kind === 'plan') && item.state === 'pending';

async function roomGrokMembers(projectPath: string, workId: string, roomId: string): Promise<string[]> {
  return viewMap(projectPath, workId, map => {
    const room = map.rooms.find(item => item.id === roomId);
    if (room === undefined) throw new HostError('not_found', 'Room not found');
    if (map.work.status !== 'active' || isRoomArchived(room)) return [];
    const members = new Set(room.members);
    return map.sessions.filter(item => item.provider === 'grok' && item.lifecycle === 'active' && members.has(item.id)).map(item => item.id);
  });
}

export type GrokSetOwner = (ref: SessionRef, owner: GrokOwner, generation: number) => Promise<GrokStateSource>;

export function createGrokHandlers(grok: GrokMethodRuntime, feed?: Pick<FeedService, 'snapshot' | 'decide'>, handoff?: GrokSetOwner) {
  function owned(ref: SessionRef, generation: number, idle: boolean): GrokSessionState {
    const state = grokSessionState(grok.state(ref));
    if (state === null || state.generation !== generation || state.owner !== 'chat' || state.sessionId === null) {
      throw new HostError('conflict', 'Grok Chat no longer owns this connection');
    }
    if (idle && state.busy) throw new HostError('conflict', 'Grok session is busy');
    return state;
  }

  const getState: Handler<'grok.getState'> = async ({ ref }) => grokSessionState(grok.state(ref));
  const setMode: Handler<'grok.setMode'> = async ({ ref, generation, modeId }) => {
    if (!owned(ref, generation, true).modes.includes(modeId)) throw new HostError('bad_request', 'Grok did not offer that mode');
    await grok.setMode(ref, modeId, generation);
    return owned(ref, generation, false);
  };
  const setConfigOption: Handler<'grok.setConfigOption'> = async ({ ref, generation, configId, value }) => {
    const option = owned(ref, generation, true).configOptions.find(item => item.id === configId);
    if (option === undefined || !configChoices(option).includes(value)) throw new HostError('bad_request', 'Grok did not offer that setting');
    await grok.setConfigOption(ref, configId, value, generation);
    return owned(ref, generation, false);
  };
  const setOwner: Handler<'grok.setOwner'> = async ({ ref, generation, owner }) => {
    if (handoff === undefined) throw new HostError('not_found', 'Grok ownership transfer is unavailable');
    const before = grokSessionState(grok.state(ref));
    if (before === null || before.sessionId === null || before.generation !== generation || before.owner === 'switching') {
      throw new HostError('conflict', 'Grok ownership changed');
    }
    if (before.owner === owner) return before;
    if (before.busy) throw new HostError('conflict', 'Grok is busy');
    const result = await handoff(ref, owner, generation);
    const current = grokSessionState(grok.state(ref));
    if (current === null || result.generation <= generation || current.generation !== result.generation
      || result.owner !== owner || current.owner !== owner || result.sessionId !== before.sessionId || current.sessionId !== before.sessionId) {
      throw new HostError('conflict', 'Grok did not confirm ownership of the same conversation');
    }
    return current;
  };
  const interrupt: Handler<'grok.interrupt'> = async ({ ref, generation }) => {
    owned(ref, generation, false);
    await grok.interrupt(ref, generation);
    return { ok: true };
  };
  const roomActions: Handler<'grok.roomActions'> = async ({ projectPath, workId, roomId }, { client }) => {
    if (feed === undefined || client.role === 'remote') throw new HostError('not_found', 'Grok room actions are unavailable');
    const ids = await roomGrokMembers(projectPath, workId, roomId);
    const actions = await Promise.all(ids.map(async sessionId => {
      const ref = { projectPath, workId, sessionId };
      const state = grok.state(ref);
      if (state?.owner !== 'chat' || state.sessionId === null) return [];
      const snapshot = await feed.snapshot(ref, undefined, 'attention', client);
      const current = grok.state(ref);
      if (current?.generation !== state.generation || current.owner !== 'chat') return [];
      return snapshot.items.filter(pendingCard).map(card => ({ sessionId, card }));
    }));
    return { actions: actions.flat() };
  };
  const decideRoomAction: Handler<'grok.decideRoomAction'> = async ({ ref, roomId, cardId, decision }, { client }) => {
    if (feed === undefined || client.role === 'remote') throw new HostError('not_found', 'Grok room actions are unavailable');
    const ids = await roomGrokMembers(ref.projectPath, ref.workId, roomId);
    const state = grok.state(ref);
    if (!ids.includes(ref.sessionId) || state?.owner !== 'chat' || state.sessionId === null) return { applied: false, state: 'stale' };
    // The same pending-card authority as feed.decide enforces card/run identity and exact-once settlement.
    return feed.decide(ref, cardId, decision);
  };
  return { getState, setMode, setConfigOption, setOwner, interrupt, roomActions, decideRoomAction };
}
