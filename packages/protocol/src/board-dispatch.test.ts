import { describe, expect, it } from 'vitest';
import { BOARD_DISPATCH_FEATURE, boardDispatchMethodSchemas, dispatchView } from './board-dispatch.js';
import { METHODS } from './methods.js';
import { isRemoteForbidden, REMOTE_METHODS } from './remote/allowlist.js';

const delegate = {
  projectPath: '/p', workProjectPath: '/p', cardId: 'b-001', workId: 'w-0001',
  target: { kind: 'role', role: 'builtin:executor' }, provider: 'claude', model: null, worktree: false,
};
const view = {
  id: 'bd1', cardProjectPath: '/p', workProjectPath: '/p', cardId: 'b-001', workId: 'w-0001', trigger: 'delegate',
  target: { kind: 'role', role: 'builtin:executor' }, provider: 'claude', model: null, worktree: false, prompt: '',
  state: 'waiting', reason: null, detail: '', startAt: '2026-12-08T00:00:00.000Z', attempts: 0, label: null, runRef: null,
  lastSeenAt: null, doneAt: null, createdAt: '2026-12-08T00:00:00.000Z', updatedAt: '2026-12-08T00:00:00.000Z',
};

describe('board.dispatch schemas', () => {
  const s = boardDispatchMethodSchemas;
  it('accepts well-formed params', () => {
    expect(BOARD_DISPATCH_FEATURE).toBe('board-dispatch');
    expect(s['board.dispatch.startRule'].safeParse({ cardId: 'b-001' }).success).toBe(true);
    expect(s['board.dispatch.startRule'].safeParse({ cardId: 'bd1' }).success).toBe(false);
    expect(s['board.dispatch.list'].safeParse({ projectPath: '/p' }).success).toBe(true);
    expect(s['board.dispatch.delegate'].safeParse(delegate).success).toBe(true);
    for (const m of ['cancel', 'startNow', 'retry', 'keepWaiting', 'clear'] as const) {
      expect(s[`board.dispatch.${m}`].safeParse({ rowId: 'bd7' }).success, m).toBe(true);
    }
  });
  it('refuses an extra field', () => {
    expect(s['board.dispatch.list'].safeParse({ projectPath: '/p', extra: 1 }).success).toBe(false);
    expect(s['board.dispatch.delegate'].safeParse({ ...delegate, launchBy: 'board' }).success).toBe(false);
    expect(s['board.dispatch.cancel'].safeParse({ rowId: 'bd1', extra: 1 }).success).toBe(false);
  });
  it('refuses a wrong target', () => {
    for (const target of [{ kind: 'x', role: 'r' }, { kind: 'role' }, { kind: 'role', role: 'r', recipeId: 'q' }, 'role', null]) {
      expect(s['board.dispatch.delegate'].safeParse({ ...delegate, target }).success, JSON.stringify(target)).toBe(false);
    }
  });
  it('is registered in METHODS', () => {
    for (const name of Object.keys(s)) expect(METHODS).toHaveProperty(name);
  });
  it('resultDiff is local and accepts only a dispatch row ID', () => {
    const method = 'board.dispatch.resultDiff';
    expect(METHODS[method].safeParse({ rowId: 'bd7' }).success).toBe(true);
    for (const extra of [{ projectPath: '/p' }, { ref: 'HEAD' }, { path: 'README.md' }]) {
      expect(METHODS[method].safeParse({ rowId: 'bd7', ...extra }).success).toBe(false);
    }
    expect(METHODS[method].safeParse({ rowId: 'HEAD' }).success).toBe(false);
    expect(isRemoteForbidden(method)).toBe(true);
  });
});

describe('DispatchView', () => {
  it.each(['delegate', 'run', 'schedule', 'rule:review', 'rule:in-progress'])('accepts %s as a dispatch trigger', (trigger) => {
    expect(dispatchView.parse({ ...view, trigger }).trigger).toBe(trigger);
  });
  it('parses a record and refuses internal fields', () => {
    expect(dispatchView.safeParse(view).success).toBe(true);
    for (const key of ['retries', 'ackAt', 'returnTo', 'returnTries', 'seenResult', 'seenSummaryHash']) {
      expect(dispatchView.safeParse({ ...view, [key]: null }).success, key).toBe(false);
    }
    expect(dispatchView.safeParse({ ...view, state: 'bogus' }).success).toBe(false);
  });
});

describe('remote and window boundaries', () => {
  it('board.dispatch.* is not in REMOTE_METHODS', () => {
    expect((REMOTE_METHODS as readonly string[]).filter(m => m.startsWith('board.dispatch.'))).toEqual([]);
  });
  it('sessions.create drops launchBy, deferLaunch, origin, requestedBy, recipeStart', () => {
    const create = { projectPath: '/p', workId: 'w-0001', provider: 'claude', label: '', task: '', parent: null };
    const parsed = METHODS['sessions.create'].safeParse({
      ...create, launchBy: 'board', deferLaunch: true, origin: 'board', requestedBy: 's-01', recipeStart: { recipeId: 'x' },
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      for (const key of ['launchBy', 'deferLaunch', 'origin', 'requestedBy', 'recipeStart']) expect(parsed.data).not.toHaveProperty(key);
    }
  });
});
