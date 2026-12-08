import type { DispatchView } from '@parley/protocol';
import type { Proposal, RoomPlan } from '@parley/core';
import { describe, expect, it } from 'vitest';
import { activityMap, makeActivity, makeRoom, makeSession, makeWork } from '../test-utils/work-fixtures.js';
import { runWait } from './dispatch-live.js';

const row = (patch: Partial<DispatchView> = {}): DispatchView => ({
  id: 'bd1', cardProjectPath: '/p', workProjectPath: '/p', cardId: 'b-001', workId: 'w-01', trigger: 'delegate',
  target: { kind: 'recipe', recipeId: 'builtin:plan-build' }, provider: 'claude', model: null, worktree: false, prompt: '',
  state: 'running', reason: null, detail: '', startAt: '2026-12-08T10:00:00Z', attempts: 1, label: null, runRef: 'w-01/r-01',
  lastSeenAt: null, doneAt: null, createdAt: '2026-12-08T10:00:00Z', updatedAt: '2026-12-08T10:00:00Z', ...patch,
});
const proposal = (patch: Partial<Proposal> = {}): Proposal => ({ id: 'p-01', from: 's-01', text: 'text', rev: 0, at: '2026-12-08T10:00:00Z', ...patch });
const entries = (value: Proposal | null) =>
  [makeWork('w-01', { projectPath: '/p', sessions: [makeSession('s-01', 'Lead')], rooms: [{ ...makeRoom('r-01', 'Room'), proposal: value }] })];

describe('runWait · комната запуска рецепта', () => {
  it('предложение с планом — plan', () => {
    expect(runWait(row(), entries(proposal({ plan: {} as RoomPlan })), {}, [])).toBe('plan');
  });
  it('решение Free без плана — decision', () => {
    expect(runWait(row(), entries(proposal({ kind: 'decision' })), {}, [])).toBe('decision');
    expect(runWait(row(), entries(proposal()), {}, [])).toBe('decision');
  });
  it('сдача (completion) без плана — decision', () => {
    expect(runWait(row(), entries(proposal({ kind: 'completion' })), {}, [])).toBe('decision');
  });
  it('нет предложения, нет комнаты или запись не running — null', () => {
    expect(runWait(row(), entries(null), {}, [])).toBeNull();
    expect(runWait(row({ runRef: 'w-01/r-99' }), entries(proposal()), {}, [])).toBeNull();
    expect(runWait(row({ state: 'needs-you' }), entries(proposal()), {}, [])).toBeNull();
  });
});

describe('runWait · участники комнаты', () => {
  const members = (value: Proposal | null = null) =>
    [makeWork('w-01', { projectPath: '/p', sessions: [makeSession('s-01', 'Lead'), makeSession('s-02', 'Worker')], rooms: [{ ...makeRoom('r-01', 'Room'), members: ['s-01', 's-02'], proposal: value }] })];
  const blocked = (id: string) => activityMap([makeActivity({ projectPath: '/p', workId: 'w-01', sessionId: id }, 'blocked')]);

  it('участник, не ведущий, задал вопрос — asks', () => {
    expect(runWait(row(), members(), blocked('s-02'), [])).toBe('asks');
  });
  it('участник держится согласием — consent', () => {
    const card = { id: 'c1', kind: 'project-mcp', state: 'pending', requestedBy: { source: 'agent', sessionId: 's-02', workId: 'w-01' } } as never;
    expect(runWait(row(), members(), {}, [card])).toBe('consent');
  });
  it('никто не ждёт — null', () => {
    expect(runWait(row(), members(), {}, [])).toBeNull();
  });
  it('предложение комнаты важнее ждущего участника', () => {
    expect(runWait(row(), members(proposal({ plan: {} as RoomPlan })), blocked('s-02'), [])).toBe('plan');
  });
});
