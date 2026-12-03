import { describe, expect, it } from 'vitest';
import { applyAgentSwitch, PREVIOUS_AGENTS_MAX, switchBlockers } from './agent-switch.js';
import { listPreviousConversations, previousConversationCarry, previousConversationId } from './conversation-history.js';
import { addSession, parseMap } from './map.js';
import type { AgentBinding, WindowWorkMap, WorkMap } from './types.js';

const emptyMap = (): WindowWorkMap => ({
  schemaVersion: 2,
  work: {
    id: 'w-0001', title: 'Работа', goal: 'цель', status: 'active',
    createdAt: '2026-10-30T10:00:00.000Z', updatedAt: '2026-10-30T10:00:00.000Z',
  },
  sessions: [],
  messages: [],
  rooms: [],
});

const binding = (n = 0): AgentBinding => ({
  provider: 'claude', model: 'opus', effort: 'high', providerSessionId: `uuid-${n}`,
  startedAt: '2026-10-30T10:00:00.000Z', endedAt: '2026-10-30T11:00:00.000Z',
  reason: 'limit', requestedBy: 'human', carried: 'handover',
});

const stuck = { kind: 'limit', since: '2026-10-30T10:30:00.000Z', detail: null, resetsAt: null, window: null, account: null } as const;

function fixture(): WindowWorkMap {
  const map = emptyMap();
  const session = addSession(map, { provider: 'claude', label: 'a', task: 't' });
  const child = addSession(map, { provider: 'claude', label: 'b', task: 't' });
  child.parent = session.id;
  session.parent = 's-00';
  Object.assign(session, {
    providerSessionId: 'old-uuid', pid: 42, startedAtProcess: 'stamp', stuck, model: 'opus', effort: 'high',
    codexThreadBinding: { launchRevision: 'x', pid: 42, startedAtProcess: 'stamp', threadId: null },
    agentPlan: [{ text: 'step' }], worktree: { path: '/tmp/wt', branch: 'b' },
    role: { source: 'builtin', name: 'executor' },
  });
  map.rooms.push({
    id: 'r-01', ownerId: session.id, members: [session.id, child.id], lead: session.id,
  } as unknown as WorkMap['rooms'][number]);
  return map;
}

describe('applyAgentSwitch', () => {
  it('seeds old map ownership, retains it past accounting compaction, and keeps actual outgoing provider bindings', () => {
    let map: WorkMap = emptyMap();
    const session = addSession(map, { provider: 'qwen', label: 'a', task: 't' });
    session.previousAgents = [binding(0)];
    let firstId: string | undefined;
    for (let n = 1; n <= PREVIOUS_AGENTS_MAX + 1; n += 1) {
      const current = map.sessions[0]!;
      const providerSessionId = `uuid-${n}`;
      current.providerSessionId = providerSessionId;
      if (n === 1) current.qwenTranscript = { path: '/qwen/source.jsonl', cwd: '/project' };
      if (n === 3) current.grokBinding = { home: '/grok/profile', cwd: '/project' };
      map = applyAgentSwitch(map, session.id, { provider: n % 2 === 0 ? 'grok' : 'claude' },
        { ...binding(n), provider: current.provider, model: null, endedAt: `2026-10-31T11:00:${String(n).padStart(2, '0')}.000Z` },
        `rev-${n}`);
      if (n === 1) firstId = listPreviousConversations(map.sessions[0]!)[0]?.id;
      if (n === 3) expect(map.sessions[0]!.grokBinding).toBeUndefined();
    }
    const reopened = parseMap(JSON.stringify(map), 'map.json').sessions[0]!;
    expect(reopened.previousAgents).toHaveLength(PREVIOUS_AGENTS_MAX);
    const history = listPreviousConversations(reopened);
    expect(history).toHaveLength(PREVIOUS_AGENTS_MAX + 2);
    expect(history[0]).toMatchObject({ id: firstId, provider: 'claude', providerSessionId: 'uuid-0', model: 'opus' });
    expect(history[1]).toMatchObject({ provider: 'qwen', providerSessionId: 'uuid-1', model: null,
      qwenTranscript: { path: '/qwen/source.jsonl', cwd: '/project' } });
    expect(history[3]).toMatchObject({ provider: 'grok', providerSessionId: 'uuid-3',
      grokBinding: { home: '/grok/profile', cwd: '/project' } });
  });

  it('fences legacy identity by provider and preserves carry intent without assuming the copy exists', () => {
    const map = emptyMap();
    const session = addSession(map, { provider: 'codex', label: 'a', task: 't' });
    session.previousAgents = [
      { ...binding(), carried: 'transcript' },
      { ...binding(), provider: 'custom-claude-2' },
      { ...binding(), provider: 'qwen' },
      binding(),
    ];
    const reopened = parseMap(JSON.stringify(map), 'map.json').sessions[0]!;
    const history = listPreviousConversations(reopened);
    expect(history.map(c => c.provider)).toEqual(['claude', 'custom-claude-2', 'qwen']);
    expect(history[1]?.carriedFrom).toEqual({ provider: 'claude', providerSessionId: 'uuid-0' });
    expect(history[0]?.id).toBe(previousConversationId('claude', 'uuid-0', ''));
    expect(history[0]?.id).not.toBe(history[1]?.id);
    Object.assign(reopened, { provider: 'claude', providerSessionId: 'uuid-0' });
    expect(listPreviousConversations(reopened).map(c => c.provider)).toEqual(['custom-claude-2', 'qwen']);
  });

  it('preserves a fork source for the current and later historical destination, not for handover fallback', () => {
    let map: WorkMap = emptyMap();
    const initial = addSession(map, { provider: 'claude', label: 'a', task: 't' });
    initial.providerSessionId = 'uuid-0';
    map = applyAgentSwitch(map, initial.id, { provider: 'custom-claude-2' }, { ...binding(), carried: 'transcript' }, 'rev-1');
    const fork = map.sessions[0]!;
    fork.providerSessionId = 'uuid-1';
    expect(previousConversationCarry(fork)).toMatchObject({ provider: 'claude', providerSessionId: 'uuid-0' });
    fork.previousAgents![0]!.carried = 'handover';
    expect(previousConversationCarry(fork)).toBeNull();
    fork.previousAgents![0]!.carried = 'transcript';
    map = applyAgentSwitch(map, initial.id, { provider: 'codex' }, {
      ...binding(1), provider: 'custom-claude-2', endedAt: '2026-10-30T12:00:00.000Z',
    }, 'rev-2');
    expect(listPreviousConversations(map.sessions[0]!)[1]).toMatchObject({
      provider: 'custom-claude-2', providerSessionId: 'uuid-1', agentRevision: 'rev-1',
      carriedFrom: { provider: 'claude', providerSessionId: 'uuid-0' },
    });
    expect(previousConversationCarry(map.sessions[0]!)).toBeNull();
  });

  it('resets the conversation fields and leaves identity, rooms, plan and worktree alone', () => {
    const map = fixture();
    const before = structuredClone(map);
    const next = applyAgentSwitch(map, 's-01', { provider: 'codex', model: 'gpt-6.1-sol' }, binding(), 'rev-1');
    const session = next.sessions[0]!;
    expect(session.provider).toBe('codex');
    expect(session.model).toBe('gpt-6.1-sol');
    expect(session).not.toHaveProperty('effort');
    expect(session.providerSessionId).toBeNull();
    expect(session.pid).toBeNull();
    expect(session.startedAtProcess).toBeNull();
    expect(session.stuck).toBeNull();
    expect(session).not.toHaveProperty('codexThreadBinding');
    expect(session.previousAgents).toEqual([binding()]);
    expect(session.agentRevision).toBe('rev-1');
    for (const key of ['id', 'parent', 'role', 'worktree', 'agentPlan'] as const) {
      expect(session[key]).toEqual(before.sessions[0]![key]);
    }
    expect(next.sessions[1]).toEqual(before.sessions[1]);
    expect(next.rooms).toEqual(before.rooms);
    expect(map).toEqual(before);
  });

  it('merges the two oldest segments at the cap instead of dropping them', () => {
    const usage = (n: number) => ({
      input: n, output: n, cacheRead: null, cacheWrite: 0, totalInput: n, source: 'frozen-snapshot', observedAt: `t${n}`,
      stale: false, completeness: 'complete', coverage: 'conversation', binding: 'b', epoch: null, closed: true,
    }) as AgentBinding['usage'];
    let map: WorkMap = fixture();
    for (let n = 0; n < PREVIOUS_AGENTS_MAX + 1; n += 1) {
      map = applyAgentSwitch(map, 's-01', { provider: n % 2 === 0 ? 'codex' : 'claude' },
        { ...binding(n), startedAt: `s${n}`, endedAt: `e${n}`, usage: usage(n + 1), costUsd: n === 0 ? null : 1 }, `rev-${n}`);
    }
    const list = map.sessions[0]!.previousAgents!;
    expect(list).toHaveLength(PREVIOUS_AGENTS_MAX);
    expect(list[0]).toMatchObject({ startedAt: 's0', endedAt: 'e1', providerSessionId: 'uuid-1', costUsd: null });
    expect(list[0]!.usage).toMatchObject({ input: 3, output: 3, cacheRead: null, cacheWrite: 0, observedAt: 't2' });
    expect(list.at(-1)!.providerSessionId).toBe(`uuid-${PREVIOUS_AGENTS_MAX}`);
  });

  it('роль: undefined оставляет её, null и значение меняют и кладут прежнюю в привязку', () => {
    const executor = { source: 'builtin', name: 'executor' };
    const same = applyAgentSwitch(fixture(), 's-01', { provider: 'codex' }, binding(), 'rev-1').sessions[0]!;
    expect(same.role).toEqual(executor);
    expect(same.previousAgents![0]).not.toHaveProperty('role');

    const none = applyAgentSwitch(fixture(), 's-01', { provider: 'codex', role: null }, binding(), 'rev-1').sessions[0]!;
    expect(none.role).toBeNull();
    expect(none.previousAgents![0]!.role).toEqual(executor);

    const architect = { source: 'codex', name: 'architect' } as const;
    const changed = applyAgentSwitch(fixture(), 's-01', { provider: 'codex', role: architect }, binding(), 'rev-1').sessions[0]!;
    expect(changed.role).toEqual(architect);
    expect(changed.previousAgents![0]!.role).toEqual(executor);
  });

  it('снимает wakeBlocked и не меняет исходную карту', () => {
    const map = fixture();
    map.sessions[0]!.wakeBlocked = { since: '2026-10-30T10:40:00.000Z', reason: 'launch failed' };
    const before = structuredClone(map);
    const next = applyAgentSwitch(map, 's-01', { provider: 'codex' }, binding(), 'rev-1');
    expect(next.sessions[0]).not.toHaveProperty('wakeBlocked');
    expect(map).toEqual(before);
  });

  it('throws for an unknown session', () => {
    expect(() => applyAgentSwitch(fixture(), 's-99', { provider: 'codex' }, binding(), 'rev-1')).toThrow('not found');
  });
});

describe('switchBlockers', () => {
  const target = { provider: 'codex' };

  it('allows a plain switch', () => {
    expect(switchBlockers(fixture(), 's-01', target)).toEqual([]);
  });

  it('refuses a missing session', () => {
    expect(switchBlockers(fixture(), 's-99', target)).toEqual(['session not found']);
  });

  it('refuses autonomous engine sessions', () => {
    const map = fixture();
    map.sessions[0]!.workspace = { kind: 'artifacts', path: '/tmp/x' } as never;
    expect(switchBlockers(map, 's-01', target)).toEqual(['autonomous engine sessions cannot change agent']);
  });

  it('refuses a closed session, archived work and the current provider', () => {
    const map = fixture();
    map.sessions[0]!.lifecycle = 'closed';
    map.work.status = 'archived';
    expect(switchBlockers(map, 's-01', { provider: 'claude' })).toEqual([
      'session is closed', 'work is archived', 'target is the current provider',
    ]);
  });
});

describe('agent fields in parseMap', () => {
  const read = (patch: Record<string, unknown>) => {
    const map = emptyMap();
    Object.assign(addSession(map, { provider: 'claude', label: 'a', task: 't' }), patch);
    return parseMap(JSON.stringify(map), 'map.json').sessions[0]!;
  };

  it('reads an old map without the fields as is', () => {
    const session = read({});
    expect(session).not.toHaveProperty('previousAgents');
    expect(session).not.toHaveProperty('switching');
    expect(session).not.toHaveProperty('agentRevision');
  });

  it('keeps valid values', () => {
    const switching = { id: 'sw-1', to: 'codex', since: '2026-10-30T12:00:00.000Z' };
    const session = read({ previousAgents: [{ ...binding(), reason: 'model', costUsd: 1.5 }], switching, agentRevision: 'rev' });
    expect(session.previousAgents).toEqual([{ ...binding(), reason: 'model', costUsd: 1.5 }]);
    expect(session.switching).toEqual(switching);
    expect(session.agentRevision).toBe('rev');
  });

  it('keeps usable history when entries or their private sources are malformed', () => {
    const base = { provider: 'qwen', providerSessionId: 'owned', endedAt: '2026-12-02T12:00:00.000Z', boundary: 'switch' };
    const session = read({
      codexHistoryThreadId: '019ce3d5-584a-7be2-922e-b8185a8d7c19',
      previousConversations: [
        null, { ...base, endedAt: null },
        { ...base, model: 42, qwenTranscript: { path: '/private.jsonl' }, kimiNativeBinding: { home: '/home', cwd: '/project' } },
      ],
    });
    expect(session.codexHistoryThreadId).toBeUndefined();
    expect(session.previousConversations).toEqual([{ ...base, model: null }]);
  });

  it('drops malformed values without rejecting the map', () => {
    const session = read({
      previousAgents: [binding(1), { provider: 5 }, null, { ...binding(2), usage: 'bad', model: 7, costUsd: -1 }],
      switching: { id: 1 },
      agentRevision: 5,
    });
    expect(session.previousAgents).toHaveLength(2);
    expect(session.previousAgents![1]).toMatchObject({ providerSessionId: 'uuid-2', model: null });
    expect(session.previousAgents![1]).not.toHaveProperty('usage');
    expect(session.previousAgents![1]).not.toHaveProperty('costUsd');
    expect(session).not.toHaveProperty('switching');
    expect(session).not.toHaveProperty('agentRevision');
    expect(read({ previousAgents: 'x' })).not.toHaveProperty('previousAgents');
  });

  it('wakeBlocked: верное значение и null остаются, кривое убирается', () => {
    const blocked = { since: '2026-10-30T10:40:00.000Z', reason: 'launch failed' };
    expect(read({}).wakeBlocked).toBeUndefined();
    expect(read({ wakeBlocked: blocked }).wakeBlocked).toEqual(blocked);
    expect(read({ wakeBlocked: null }).wakeBlocked).toBeNull();
    for (const bad of [{ since: 1, reason: 'x' }, { since: 'x' }, 'x', 5]) {
      expect(read({ wakeBlocked: bad }), JSON.stringify(bad)).not.toHaveProperty('wakeBlocked');
    }
  });

  it('роль привязки: верная и null остаются, кривая убирается, запись читаема', () => {
    const role = { source: 'codex', name: 'architect' };
    const session = read({
      previousAgents: [
        { ...binding(1), role },
        { ...binding(2), role: null },
        { ...binding(3), role: { source: 'other', name: 'x' } },
        { ...binding(4), role: 'x' },
        { ...binding(5), role: { source: 'claude', name: '' } },
        binding(6),
      ],
    });
    expect(session.previousAgents).toHaveLength(6);
    expect(session.previousAgents![0]!.role).toEqual(role);
    expect(session.previousAgents![1]!.role).toBeNull();
    for (const index of [2, 3, 4, 5]) expect(session.previousAgents![index]).not.toHaveProperty('role');
  });

  it('trims an over-long history to the newest 20', () => {
    const session = read({ previousAgents: Array.from({ length: 25 }, (_, n) => binding(n)) });
    expect(session.previousAgents).toHaveLength(20);
    expect(session.previousAgents![0]!.providerSessionId).toBe('uuid-5');
  });
});

it('does not carry an old Kimi creation preference across a provider replacement', () => {
  const map = emptyMap();
  const s = addSession(map, { provider: 'kimi', label: 'Kimi', task: 'Task', kimiPermissionMode: 'auto' });
  const next = applyAgentSwitch(map, s.id, { provider: 'codex' }, { ...binding(), provider: 'kimi' }, 'rev-1');
  expect(next.sessions[0]).not.toHaveProperty('kimiPermissionMode');
  expect(s.kimiPermissionMode).toBe('auto');
});

it('does not bind a replacement provider to the previous Kimi Chat checkpoint', () => {
  const map = emptyMap();
  const s = addSession(map, { provider: 'kimi', label: 'Kimi', task: 'Task' });
  s.kimiChatCheckpoint = { archive: '52d99180-78b4-4c18-a36f-869b6c7341d6', priorArchive: '51d250ab-c781-4f8c-8866-7ac344cd84b2', cwd: '/project', home: '/kimi' };
  const next = applyAgentSwitch(map, s.id, { provider: 'codex' }, { ...binding(), provider: 'kimi' }, 'rev-1');
  expect(next.sessions[0]).not.toHaveProperty('kimiChatCheckpoint');
  expect(s.kimiChatCheckpoint).toBeDefined();
});
