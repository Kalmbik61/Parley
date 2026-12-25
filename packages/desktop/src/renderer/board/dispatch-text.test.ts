// @vitest-environment node
import { BOARD_ATTEMPTS_MAX, BOARD_RETRIES_MAX, OWN_NOTHING_CHANGED as CORE_NOTHING_CHANGED, ownCaptureDetail } from '@parley/core';
import type { DispatchReason } from '@parley/core';
import type { DispatchView } from '@parley/protocol';
import { describe, expect, it } from 'vitest';
import { collaborationStrings } from '../../shared/catalogs/collaboration.js';
import { makeSession, makeWork } from '../test-utils/work-fixtures.js';
import { ATTEMPTS_MAX, OWN_NOTHING_CHANGED, RETRIES_MAX, cardAgentOutcome, isOwnLive, ownResult, ownSkippedRepositories, cardDispatch, countdown, countdownProgress, dispatchHistory, dispatchLine, roleName, waitLine } from './dispatch-text.js';

const NOW = new Date('2026-12-08T10:00:00Z');
const row = (patch: Partial<DispatchView> = {}): DispatchView => ({
  id: 'bd7', cardProjectPath: '/p', workProjectPath: '/p', cardId: 'b-012', workId: 'w-01', trigger: 'delegate',
  target: { kind: 'role', role: 'builtin:executor' }, provider: 'claude', model: null, worktree: false, prompt: '',
  state: 'waiting', reason: null, detail: '', startAt: '2026-12-08T10:01:58Z', attempts: 0, label: null, runRef: null,
  lastSeenAt: null, doneAt: null, createdAt: '2026-12-08T09:51:00Z', updatedAt: '2026-12-08T09:51:00Z', ...patch,
});

describe('копии пределов', () => {
  it('совпадают с ядром', () => {
    expect(ATTEMPTS_MAX).toBe(BOARD_ATTEMPTS_MAX);
    expect(RETRIES_MAX).toBe(BOARD_RETRIES_MAX);
    expect(OWN_NOTHING_CHANGED).toBe(CORE_NOTHING_CHANGED);
  });
});

describe('итог и живость записи own (11.5)', () => {
  const own = { stem: 'bug-fixer', name: 'Bug fixer', color: 'olive', mode: 'own' } as const;
  const session = { ...own, mode: 'session' } as const;

  it('ownResult: ветка, refs/parley при branch-exists, Nothing changed; не own и не done — ничего', () => {
    expect(ownResult(row({ agent: own, state: 'done', branch: 'agent/b-012-1', filesChanged: 3 }))).toEqual({ kind: 'branch', name: 'agent/b-012-1', files: 3 });
    expect(ownResult(row({ agent: own, state: 'done', reason: 'branch-exists', branch: 'refs/parley/agent-copies/bd7-1', filesChanged: 1 })))
      .toEqual({ kind: 'kept', name: 'refs/parley/agent-copies/bd7-1', files: 1 });
    expect(ownResult(row({ agent: own, state: 'done', detail: OWN_NOTHING_CHANGED, branch: null, filesChanged: 0 }))).toEqual({ kind: 'nothing' });
    // Без изменений, но с пропущенными вложенными репозиториями: строка ядра начинается с той же фразы.
    expect(ownResult(row({ agent: own, state: 'done', detail: ownCaptureDetail(false, 2), branch: null, filesChanged: 0 }))).toEqual({ kind: 'nothing' });
    // Число пропущенных окно читает из строки ядра: формат `ownCaptureDetail` и разбор окна не разойдутся.
    expect([ownCaptureDetail(true, 1), ownCaptureDetail(false, 3), ownCaptureDetail(true, 0)].map(detail => ownSkippedRepositories(row({ agent: own, state: 'done', detail }))))
      .toEqual([1, 3, 0]);
    expect(ownSkippedRepositories(row({ agent: session, state: 'done', detail: ownCaptureDetail(true, 2) }))).toBe(0);
    expect(ownResult(row({ agent: own, state: 'done' }))).toBeNull();
    expect(ownResult(row({ agent: own, state: 'capturing', branch: 'agent/b-012-1' }))).toBeNull();
    expect(ownResult(row({ agent: session, state: 'done', branch: 'agent/b-012-1', filesChanged: 3 }))).toBeNull();
    expect(ownResult(null)).toBeNull();
  });

  it('isOwnLive: живые состояния own, включая capturing; законченные и session — нет', () => {
    for (const state of ['waiting', 'starting', 'running', 'needs-you', 'returning', 'capturing'] as const) {
      expect(isOwnLive(row({ agent: own, state })), state).toBe(true);
    }
    for (const state of ['done', 'failed', 'cancelled', 'expired'] as const) {
      expect(isOwnLive(row({ agent: own, state })), state).toBe(false);
    }
    expect(isOwnLive(row({ agent: session, state: 'running' }))).toBe(false);
    expect(isOwnLive(row({ agent: null, state: 'running' }))).toBe(false);
    expect(isOwnLive(null)).toBe(false);
  });
});

describe('dispatchLine', () => {
  it('отсчёт 1:58 при сроке через 118 с', () => {
    expect(countdown('2026-12-08T10:01:58Z', NOW)).toBe('1:58');
    expect(dispatchLine(row(), NOW, null)).toBe('Starts in 1:58 · Executor · Claude');
    // Ждёт с причиной и срок впереди — «Next try in»; срок прошёл — как раньше «Starts in 0:00».
    const future = new Date(NOW.getTime() + 599_000).toISOString();
    expect(dispatchLine(row({ reason: 'limit-work', startAt: future }), NOW, null)).toBe('Next try in 9:59 · Executor · Claude');
    expect(dispatchLine(row({ reason: 'limit-work', startAt: new Date(NOW.getTime() - 5_000).toISOString() }), NOW, null)).toBe('Starts in 0:00 · Executor · Claude');
  });
  it('агент own (задача 11.4): capturing — сбор изменений, причины остановки — свои фразы', () => {
    expect(dispatchLine(row({ state: 'capturing', attempts: 1 }), NOW, null)).toBe('Collecting the changes…');
    expect(cardDispatch([row({ state: 'capturing' })], 'b-012').alive?.state).toBe('capturing');
    expect(dispatchLine(row({ state: 'failed', reason: 'asked-approval', attempts: 1 }), NOW, null)).toBe('Failed: the agent asked for an approval · attempt 1 of 3');
    expect(dispatchLine(row({ state: 'failed', reason: 'time-limit', attempts: 1 }), NOW, null)).toBe('Failed: the attempt ran out of its 60 minutes · attempt 1 of 3');
    expect(dispatchLine(row({ state: 'failed', reason: 'capture-failed', detail: 'fatal: bad object', attempts: 1 }), NOW, null))
      .toBe('Failed: the changes could not be collected: fatal: bad object · attempt 1 of 3');
    // Причина хоста (12.10) — вместо общей фразы; нет её — общая фраза.
    for (const reason of ['start-failed', 'limit'] as const) {
      expect(dispatchLine(row({ state: 'failed', reason, detail: 'the CLI said: <b>no</b>', attempts: 1 }), NOW, null)).toBe('Failed: the CLI said: <b>no</b> · attempt 1 of 3');
      expect(dispatchLine(row({ state: 'failed', reason, attempts: 1 }), NOW, null)).toContain(collaborationStrings.en.board.dispatch.reason[reason]);
    }
    expect(dispatchLine(row({ state: 'returning', reason: 'start-failed', detail: 'No commit.' }), NOW, null)).toBe('Failed: No commit. The card could not be returned; move it back by hand.');
    const ru = collaborationStrings.ru.board.dispatch;
    expect(ru.capturing).toBe('Собираю изменения…');
    for (const reason of ['asked-approval', 'asked-question', 'sign-in', 'limit', 'time-limit', 'capture-failed', 'branch-exists', 'interrupted'] as const) {
      expect(ru.reason[reason]).not.toBe(collaborationStrings.en.board.dispatch.reason[reason]);
    }
  });
  it('срок прошёл — 0:00', () => {
    expect(countdown('2026-12-08T09:00:00Z', NOW)).toBe('0:00');
  });
  it('по тексту на состояние', () => {
    expect(dispatchLine(row({ state: 'starting' }), NOW, null)).toBe('Starting…');
    expect(dispatchLine(row({ state: 'running', attempts: 1, runRef: 'w-01/s-01' }), NOW, null)).toBe('From the board · attempt 1 of 3');
    const map = makeWork('w-01', { sessions: [makeSession('s-01', 'S', { lifecycle: 'pending' })] }).map;
    expect(dispatchLine(row({ state: 'running', attempts: 1, runRef: 'w-01/s-01' }), NOW, map)).toBe('Queued: the machine is at its limit');
    const running = row({ state: 'running', attempts: 1, runRef: 'w-01/s-01' });
    expect(dispatchLine(running, NOW, null, 'asks')).toBe('Waits for you: the session asks you something');
    expect(dispatchLine(running, NOW, null, 'consent')).toBe('Waits for you: the launch needs your consent');
    expect(dispatchLine(running, NOW, null, 'plan')).toBe('Waits for you: the room plan');
    expect(dispatchLine(running, NOW, null, 'decision')).toBe("Waits for you: the room's decision");
    expect(dispatchLine(row({ state: 'needs-you', reason: 'room-no-lead' }), NOW, null)).toBe('Waits for you: the room has no live lead');
    expect(dispatchLine(row({ state: 'needs-you', reason: 'plan-cancelled' }), NOW, null)).toBe('Waits for you: the room plan was cancelled');
    expect(dispatchLine(running, NOW, map, 'asks')).toBe('Waits for you: the session asks you something');
    expect(dispatchLine(row({ state: 'needs-you', reason: 'reported-failed', detail: 'tests do not build' }), NOW, null))
      .toBe('Waits for you: the session reported failed: tests do not build');
    expect(dispatchLine(row({ state: 'needs-you', reason: 'cannot-wake' }), NOW, null)).toBe('Waits for you: the session cannot be woken');
    expect(dispatchLine(row({ state: 'needs-you', reason: 'silent' }), NOW, null)).toBe('No activity for 2 h');
    expect(dispatchLine(row({ state: 'needs-you', reason: 'silent', detail: 'something else' }), NOW, null)).toBe('No activity for 2 h');
    expect(dispatchLine(row({ state: 'needs-you', reason: 'silent', detail: 'workspace-unreadable' }), NOW, null)).toBe('Waits for you: the workspace could not be read');
    expect(dispatchLine(row({ state: 'failed', reason: 'session-closed', attempts: 1 }), NOW, null))
      .toBe('Failed: the session was closed before it handed in the card · attempt 1 of 3');
    expect(dispatchLine(row({ state: 'failed', reason: 'room-archived', attempts: 1 }), NOW, null)).toBe('Failed: the room was archived');
    expect(dispatchLine(row({ state: 'failed', reason: 'retries-used', attempts: 1 }), NOW, null))
      .toBe('Failed after 5 tries: the retries are used · attempt 1 of 3');
    expect(dispatchLine(row({ state: 'failed', reason: 'retries-used', detail: 'limit-work', attempts: 1 }), NOW, null))
      .toBe('Failed after 5 tries: the workspace launch budget stayed full · attempt 1 of 3');
    expect(dispatchLine(row({ state: 'failed', reason: 'retries-used', detail: 'provider-unavailable', attempts: 1 }), NOW, null))
      .toBe('Failed after 5 tries: the provider is not available · attempt 1 of 3');
    expect(dispatchLine(row({ state: 'failed', reason: 'retries-used', detail: 'weird text', attempts: 1 }), NOW, null))
      .toBe('Failed after 5 tries: weird text · attempt 1 of 3');
    expect(dispatchLine(row({ state: 'failed', reason: 'retries-used', detail: 'toString', attempts: 1 }), NOW, null))
      .toBe('Failed after 5 tries: toString · attempt 1 of 3');
    expect(dispatchLine(row({ state: 'failed', reason: 'return-failed', detail: 'session-closed' }), NOW, null))
      .toBe('Failed: the session was closed before it handed in the card. The card could not be returned; move it back by hand.');
    expect(dispatchLine(row({ state: 'returning', reason: 'return-failed' }), NOW, null)).toContain('move it back by hand.');
    expect(dispatchLine(row({ state: 'expired', reason: 'overdue' }), NOW, null))
      .toBe('Not started: Parley was closed or the Mac was asleep when it was due');
    expect(dispatchLine(row({ state: 'expired', reason: 'waited-too-long' }), NOW, null)).toBe('Not started: it waited 24 hours for a free slot');
    expect(dispatchLine(row({ state: 'cancelled', reason: 'card-gone' }), NOW, null)).toBe('Cancelled: the card is gone or was moved');
    expect(dispatchLine(row({ state: 'done' }), NOW, null)).toBe('');
  });
  it('причины ожидания строкой ниже', () => {
    expect(waitLine(row({ reason: 'limit-work' }))).toBe('Waits: the workspace launch budget is full');
    expect(waitLine(row({ reason: 'limit-hour' }))).toBe('Waits: 6 starts from the board in the last hour');
    expect(waitLine(row({ reason: 'limit-alive', detail: 'b-004, b-007 (waits for you)' }))).toBe('Waits: 3 board runs are already working: b-004, b-007 (waits for you)');
    expect(waitLine(row({ reason: 'spacing' }))).toBe('Waits: another card is starting');
    expect(waitLine(row({ reason: 'previous-run-open', detail: 'b-012 · Executor · bd7-1' }))).toBe('Waits: the previous session is still open: b-012 · Executor · bd7-1');
    expect(waitLine(row({ reason: 'previous-run-open' }))).toBe('Waits: the previous session is still open');
    expect(waitLine(row())).toBe('');
  });
  it('каждая причина ядра есть в каталогах en и ru', () => {
    const reasons: DispatchReason[] = ['limit-hour', 'limit-alive', 'limit-work', 'spacing', 'start-failed', 'provider-unavailable', 'role-missing', 'recipe-gone',
      'taken-elsewhere', 'card-gone', 'work-unavailable', 'session-closed', 'room-archived', 'reported-failed', 'cannot-wake', 'silent', 'room-no-lead',
      'plan-cancelled', 'vendor-error', 'done-without-card', 'overdue', 'waited-too-long', 'attempts-used', 'retries-used', 'return-failed', 'previous-run-open',
      'asked-approval', 'asked-question', 'sign-in', 'limit', 'time-limit', 'capture-failed', 'branch-exists', 'interrupted'];
    for (const locale of ['en', 'ru'] as const) {
      const block = collaborationStrings[locale].board.dispatch.reason as Record<string, string>;
      expect(Object.keys(block).sort()).toEqual([...reasons].sort());
    }
  });
});

describe('cardDispatch и roleName', () => {
  it('живая и последняя законченная', () => {
    const rows = [row({ id: 'bd1', state: 'failed', reason: 'session-closed', updatedAt: '2026-12-08T09:00:00Z' }), row({ id: 'bd2', cardId: 'b-099' }),
      row({ id: 'bd3', state: 'cancelled', reason: null, updatedAt: '2026-12-08T09:30:00Z' })];
    expect(cardDispatch(rows, 'b-012')).toEqual({ alive: null, last: rows[0] });
    expect(cardDispatch(rows, 'b-099').alive).toBe(rows[1]);
    expect(cardDispatch(rows, null)).toEqual({ alive: null, last: null });
  });
  it('роль для глаз', () => {
    expect(roleName(row({ target: { kind: 'role', role: 'parley:reviewer' } }))).toBe('Reviewer');
  });
});

describe('dispatchHistory', () => {
  it('строки по записи', () => {
    const lines = dispatchHistory([row({ state: 'failed', reason: 'session-closed', attempts: 1, label: 'b-012 · Executor · bd7-1', doneAt: '2026-12-08T09:59:00Z', startAt: '2026-12-08T09:59:00Z' })], NOW);
    expect(lines).toEqual([
      'Delegated to Executor · 9m ago',
      'Attempt 1 started: b-012 · Executor · bd7-1 · 1m ago',
      'Attempt 1 failed: the session was closed before it handed in the card · 1m ago',
    ]);
  });
});

describe('строка агента', () => {
  const agent = { stem: 'mira', name: 'Mira', color: 'teal', mode: 'session' } as const;
  const agentRow = (patch: Partial<DispatchView> = {}): DispatchView => row({ agent, ...patch });
  const running = agentRow({ state: 'running', startAt: '2026-12-08T09:54:00Z', runRef: 'w-01/s-01' });
  const map = makeWork('w-01', { sessions: [makeSession('s-01', 'Mira')] }).map;

  it.each([
    ['read', 'reading files'], ['edit', 'editing files'], ['execute', 'running a command'],
    ['search', 'searching'], ['delegate', 'delegating'], ['other', ''], [null, ''],
  ] as const)('показывает только известный тип текущего шага (%s)', (category, label) => {
    expect(dispatchLine(running, NOW, map, null, { category }))
      .toBe(label === '' ? 'Working · 6 min' : `Working · 6 min · ${label}`);
  });

  it('берёт начало работы из сессии, а не из запланированного срока', () => {
    const started = makeWork('w-01', { sessions: [makeSession('s-01', 'Mira', { startedAt: '2026-12-08T09:59:00Z' })] }).map;
    expect(dispatchLine(running, NOW, started)).toBe('Working · 1 min');
  });

  it('показывает только detail живой потребности и не сохраняет хвост шага', () => {
    expect(dispatchLine(running, NOW, map, 'asks', { needDetail: 'pnpm install', category: 'execute' })).toBe('Waits for you · pnpm install');
    expect(dispatchLine(running, NOW, map, 'asks', { needDetail: null })).toBe('Waits for you');
    expect(dispatchLine(running, NOW, map, 'consent')).toBe('Waits for you');
    expect(dispatchLine(agentRow({ state: 'needs-you', reason: 'silent' }), NOW, null)).toBe('Waits for you');
    expect(dispatchLine(agentRow({ state: 'needs-you' }), NOW, map, null, { needDetail: 'Pick a provider' })).toBe('Waits for you · Pick a provider');
  });

  it('ограничивает полосу отсчёта началом и сроком', () => {
    const waiting = agentRow({ startAt: '2026-12-08T10:02:00Z', createdAt: '2026-12-08T09:58:00Z' });
    expect(countdownProgress(waiting, NOW)).toBe(50);
    expect(countdownProgress(waiting, new Date('2026-12-08T09:57:00Z'))).toBe(0);
    expect(countdownProgress(waiting, new Date(waiting.startAt))).toBe(100);
  });

  it('не показывает старый итог агента после более новой записи обычной роли', () => {
    const done = agentRow({ state: 'done' });
    expect(cardAgentOutcome([done], done.cardId)).toBe(done);
    expect(cardAgentOutcome([done, row({ state: 'done', updatedAt: NOW.toISOString() })], done.cardId)).toBeNull();
    expect(cardAgentOutcome([done], 'b-999')).toBeNull();
  });

  it('сохраняет очередь и показывает отсчёт, старт и итог', () => {
    const pending = makeWork('w-01', { sessions: [makeSession('s-01', 'Mira', { lifecycle: 'pending' })] }).map;
    expect(dispatchLine(running, NOW, pending)).toBe('Queued: the machine is at its limit');
    expect(dispatchLine(agentRow(), NOW, null)).toBe('Starts in 1:58');
    expect(dispatchLine(agentRow({ reason: 'limit-work' }), NOW, null)).toBe('Next try in 1:58');
    expect(dispatchLine(agentRow({ state: 'starting' }), NOW, null)).toBe('Starting…');
    const reported = makeWork('w-01', { sessions: [makeSession('s-01', 'Mira', { result: 'done', summary: 'Updated the docs' })] }).map;
    expect(dispatchLine({ ...running, state: 'done' }, NOW, reported)).toBe('Done · Updated the docs');
    expect(dispatchLine(agentRow({ state: 'done' }), NOW, null)).toBe('Done');
    expect(dispatchLine(agentRow({ state: 'failed', reason: 'room-archived' }), NOW, null)).toBe('Failed: the room was archived');
    expect(dispatchLine(agentRow({ state: 'returning', reason: 'return-failed' }), NOW, null)).toContain('move it back by hand.');
    expect(dispatchLine(agentRow({ state: 'expired', reason: 'overdue' }), NOW, null)).toContain('Not started:');
    expect(dispatchLine(agentRow({ state: 'cancelled' }), NOW, null)).toBe('Cancelled');
  });
});
