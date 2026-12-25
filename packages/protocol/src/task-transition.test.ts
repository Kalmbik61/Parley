import { describe, expect, it } from 'vitest';
import { METHODS } from './methods.js';
import { isRemoteForbidden } from './remote/allowlist.js';
import { taskTransitionCheck, taskTransitionMethodSchemas, taskTransitionRunResult, taskTransitionState } from './task-transition.js';

const check = {
  projectId: 'p-1', projectPath: '/project', to: 'db', state: 'blocked', checkId: null,
  cards: { total: 2, backlog: 1, 'in-progress': 1, review: 0, done: 0 }, suggestions: 1, files: ['/project/.parley/backlog-suggestions.json'],
  notices: [{ code: 'number-assigned', total: 1, cards: [{ number: 'b-002', title: 'Card' }] }],
  problems: [{ code: 'owner-unknown', number: 'b-001', detail: 'w-0001/s-01' }],
  blockers: [{ code: 'session-live', projectPath: '/project', workId: 'w-0001', sessionId: 's-01' }],
  inbox: { projectPath: '/inbox', mode: 'files' },
};

describe('tasks.transition wire boundary', () => {
  it('reads a check, a refusal with a fresh check and the state of a stopped transition', () => {
    expect(taskTransitionCheck.parse(check)).toEqual(check);
    expect(taskTransitionRunResult.safeParse({ state: 'refused', check }).success).toBe(true);
    expect(taskTransitionRunResult.safeParse({ state: 'done', receipt: { id: 'x', projectId: 'p-1', to: 'db', at: 'now', cards: 2 } }).success).toBe(true);
    expect(taskTransitionRunResult.safeParse({ state: 'done', check }).success).toBe(false);
    const problem = { code: 'source-changed', path: '/project/.parley/board.json', detail: 'a'.repeat(64), saved: '/home/copy' };
    const state = { projectId: 'p-1', projectPath: '/project', mode: 'db', interrupted: { to: 'files', checkId: 'x', problems: [problem] },
      external: [{ kind: 'submitted', path: '/project/.parley/board.json', number: 'b-001', title: 'Card', digest: 'a'.repeat(64) }], inbox: null };
    expect(taskTransitionState.parse(state)).toEqual(state);
  });

  it('takes only a named check: the client cannot force a transition or send its own cards', () => {
    const run = taskTransitionMethodSchemas['tasks.transition.run'];
    expect(run.safeParse({ projectId: 'p-1', checkId: 'x' }).success).toBe(true);
    for (const extra of [{ force: true }, { to: 'db' }, { cards: [] }]) expect(run.safeParse({ projectId: 'p-1', checkId: 'x', ...extra }).success).toBe(false);
    const ask = (decisions: object) => taskTransitionMethodSchemas['tasks.transition.check'].safeParse({ projectPath: '/project', to: 'files', decisions }).success;
    expect(ask({ removed: ['b-004'], ownerless: 'backlog', replace: { '/project/TODO.md': 'a'.repeat(64) } })).toBe(true);
    for (const wrong of [{ removed: ['4'] }, { ownerless: 'done' }, { replace: { '/project/TODO.md': 'yes' } }]) expect(ask(wrong)).toBe(false);
  });

  it('is not announced before its handler exists and stays away from the phone', () => {
    for (const name of Object.keys(taskTransitionMethodSchemas)) {
      expect(Object.keys(METHODS)).not.toContain(name);
      expect(isRemoteForbidden(name)).toBe(true);
    }
  });
});
