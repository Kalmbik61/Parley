import { describe, expect, expectTypeOf, it } from 'vitest';
import { METHODS } from './methods.js';
import type { Params, Result } from './methods.js';
import type { AgentColor, AgentDetail, AgentMode, AgentSummary } from './parley-agents.js';
import { isRemoteForbidden } from './remote/allowlist.js';

const baseSave = {
  stem: 'reviewer',
  name: 'Reviewer',
  description: 'Reviews diffs',
  tools: ['files'] as ['files'],
  instructions: 'Read the diff.\n',
  replace: false,
};

describe('agents.save schema accepts mode, color and provider', () => {
  it('accepts valid modes and colors', () => {
    const modes: AgentMode[] = ['reads', 'session', 'own'];
    const colors: AgentColor[] = ['clay', 'olive', 'slate', 'plum', 'ochre', 'teal'];
    for (const mode of modes) {
      expect(METHODS['agents.save'].safeParse({ ...baseSave, mode }).success).toBe(true);
    }
    for (const color of colors) {
      expect(METHODS['agents.save'].safeParse({ ...baseSave, color }).success).toBe(true);
    }
  });

  it('rejects unknown mode or color', () => {
    expect(METHODS['agents.save'].safeParse({ ...baseSave, mode: 'auto' }).success).toBe(false);
    expect(METHODS['agents.save'].safeParse({ ...baseSave, color: 'cyan' }).success).toBe(false);
  });

  it('provider is optional and bounded to 1–64 characters', () => {
    expect(METHODS['agents.save'].safeParse({ ...baseSave, provider: 'qwen' }).success).toBe(true);
    expect(METHODS['agents.save'].safeParse({ ...baseSave, provider: '' }).success).toBe(false);
    expect(METHODS['agents.save'].safeParse({ ...baseSave, provider: 'x'.repeat(65) }).success).toBe(false);
  });

  it('mode, color and provider are optional for the old window', () => {
    expect(METHODS['agents.save'].safeParse(baseSave).success).toBe(true);
    expectTypeOf<Params<'agents.save'>>().toHaveProperty('mode');
    expectTypeOf<Params<'agents.save'>>().toHaveProperty('color');
    expectTypeOf<Params<'agents.save'>>().toHaveProperty('provider');
  });
});

describe('agents.acceptProposal edit carries new keys', () => {
  it('accepts mode, color and provider in edit', () => {
    expect(METHODS['agents.acceptProposal'].safeParse({
      id: 'ap-1', edit: { mode: 'session', color: 'slate', provider: 'claude' },
    }).success).toBe(true);
  });

  it('rejects unknown values in edit', () => {
    expect(METHODS['agents.acceptProposal'].safeParse({
      id: 'ap-1', edit: { mode: 'auto' },
    }).success).toBe(false);
    expect(METHODS['agents.acceptProposal'].safeParse({
      id: 'ap-1', edit: { color: 'cyan' },
    }).success).toBe(false);
    expect(METHODS['agents.acceptProposal'].safeParse({
      id: 'ap-1', edit: { provider: 'x'.repeat(65) },
    }).success).toBe(false);
  });
});

describe('AgentSummary and AgentDetail expose mode, color and optional provider', () => {
  it('types have the new fields', () => {
    expectTypeOf<AgentSummary>().toHaveProperty('mode');
    expectTypeOf<AgentSummary>().toHaveProperty('color');
    expectTypeOf<AgentSummary>().toHaveProperty('provider');
    expectTypeOf<AgentDetail>().toHaveProperty('instructions');
  });
});

describe('agents.list exposes modesReady', () => {
  it('modesReady is an array of known agent modes', () => {
    const result: Result<'agents.list'> = { dir: '/tmp/agents', agents: [], invalid: [], modesReady: ['reads'] };
    expect(result.modesReady).toEqual(['reads']);
    expectTypeOf<Result<'agents.list'>>().toHaveProperty('modesReady');
  });
});

describe('agents.activity schema', () => {
  it('accepts the activity states and optional limit through 200', () => {
    const schema = METHODS['agents.activity'];
    expect(schema.parse({})).toEqual({});
    for (const state of ['queued', 'running', 'waits', 'done', 'nothing', 'failed', 'cancelled']) {
      expect(schema.parse({ state, limit: 200 })).toEqual({ state, limit: 200 });
    }
    for (const limit of [0, 1.5, 201]) expect(schema.safeParse({ limit }).success).toBe(false);
    expect(schema.safeParse({ state: 'needs_human' }).success).toBe(false);
  });
});

describe('agents schedule wire compatibility', () => {
  const target = { id: null, agent: 'reviewer', projectPath: '/project', task: 'Check', provider: 'claude', model: null };
  const save = METHODS['agents.saveSchedule'];

  it('runs a saved timer by id only, on local clients, with the existing Run now result', () => {
    const run = METHODS['agents.runScheduleNow'];
    expect(run.parse({ id: 'schedule' })).toEqual({ id: 'schedule' });
    expect(run.safeParse({ id: '' }).success).toBe(false);
    expect(run.safeParse({ id: 'schedule', task: 'Override' }).success).toBe(false);
    expect(isRemoteForbidden('agents.runScheduleNow')).toBe(true);
    expectTypeOf<Result<'agents.runScheduleNow'>>().toEqualTypeOf<Result<'agents.runNow'>>();
  });

  it('accepts a legacy interval, a local timer and a column rule', () => {
    expect(save.safeParse({ ...target, everyMinutes: 30 }).success).toBe(true);
    expect(save.safeParse({ ...target, when: { at: '00:00', days: [1, 7] }, expiresDays: 30, workId: 'w-1' }).success).toBe(true);
    expect(save.safeParse({ ...target, kind: 'column', columnKey: 'review', workId: 'w-1' }).success).toBe(true);
  });

  it('accepts explicit full session access only on timer saves', () => {
    const timer = { ...target, when: { every: 30 } };
    expect(save.parse(timer)).not.toHaveProperty('sessionAccess');
    expect(save.parse({ ...timer, sessionAccess: 'full' })).toHaveProperty('sessionAccess', 'full');
    for (const sessionAccess of [false, null, 'other']) {
      expect(save.safeParse({ ...timer, sessionAccess }).success).toBe(false);
    }
    expect(save.safeParse({ ...target, kind: 'column', columnKey: 'review', sessionAccess: 'full' }).success).toBe(false);
  });

  it('rejects invalid local times, ISO days and inconsistent schedule inputs', () => {
    for (const when of [{ at: '24:00', days: [1] }, { at: '09:60', days: [1] }, { at: '09:00', days: [0] }, { at: '09:00', days: [] }]) {
      expect(save.safeParse({ ...target, when }).success).toBe(false);
    }
    expect(save.safeParse(target).success).toBe(false);
    expect(save.safeParse({ ...target, kind: 'column', workId: 'w-1' }).success).toBe(false);
    expect(save.safeParse({ ...target, kind: 'column', columnKey: 'review', when: { every: 30 } }).success).toBe(false);
    expect(save.safeParse({ ...target, everyMinutes: 30, expiresDays: 14 }).success).toBe(false);
  });

  it('requires a schedule id and bounds the optional history limit', () => {
    const history = METHODS['agents.scheduleHistory'];
    expect(history.safeParse({ scheduleId: 'schedule' }).success).toBe(true);
    expect(history.safeParse({ scheduleId: 'schedule', limit: 200 }).success).toBe(true);
    expect(history.safeParse({ scheduleId: 'schedule', limit: 201 }).success).toBe(false);
    expect(history.safeParse({}).success).toBe(false);
  });
});
