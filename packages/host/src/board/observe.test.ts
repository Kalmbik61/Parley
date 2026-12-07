import { describe, expect, it } from 'vitest';
import { addSession, runVerdict, transitionSession } from '@parley/core';
import type { BoardItem, DispatchRow, WorkMap } from '@parley/core';
import type { SessionLive } from '../activity/activity-service.js';
import { observeRun, summaryHash } from './observe.js';

const NOW = Date.parse('2026-12-08T12:00:00.000Z');
const iso = (ms: number): string => new Date(ms).toISOString();
const WORK = 'w-0054';

function fixture() {
  const map: WorkMap = {
    schemaVersion: 2,
    work: { id: WORK, title: 'w', goal: '', status: 'active', createdAt: iso(NOW), updatedAt: iso(NOW) },
    sessions: [],
    rooms: [],
  };
  const session = addSession(map, { provider: 'claude', label: 'b-012 · Executor · bd7-1', task: 'board record bd7-1' });
  transitionSession(map, session.id, 'active');
  const runRef = `${WORK}/${session.id}`;
  const cards: BoardItem[] = [{ id: 'b-012', title: 't', details: '', checked: false, section: null, state: 'in-progress', taken: runRef }];
  const row: DispatchRow = {
    id: 'bd7', cardProjectPath: '/p', workProjectPath: '/p', cardId: 'b-012', workId: WORK, trigger: 'delegate',
    target: { kind: 'role', role: 'builtin:executor' }, provider: 'claude', model: null, worktree: false, prompt: '',
    state: 'running', reason: null, detail: '', startAt: iso(NOW - 60_000), attempts: 1, retries: 0, returnTo: null, returnTries: 0,
    seenResult: null, seenSummaryHash: null, label: null, runRef, lastSeenAt: iso(NOW - 60_000), ackAt: null, doneAt: null,
    createdAt: iso(NOW - 120_000), updatedAt: iso(NOW - 60_000),
  };
  return { map, session, cards, row };
}

describe('observeRun', () => {
  it('sleeping без итога — запуск жив', () => {
    const { map, session, cards, row } = fixture();
    transitionSession(map, session.id, 'sleeping');
    const seen = observeRun(row, { cards, map, activity: undefined, lastSignAt: null });
    expect(seen).toMatchObject({ card: 'in-progress', takenByRun: true, session: { lifecycle: 'sleeping', result: null } });
    expect(runVerdict(row, seen, NOW).kind).toBe('keep');
  });

  it('R1: waitsForHuman — blocked, согласие (held) или pending в очереди машины; голая pending — нет', () => {
    const { map, cards, row } = fixture();
    const pending = addSession(map, { provider: 'claude', label: 'p', task: 't' });
    const run = { ...row, runRef: `${WORK}/${pending.id}` };
    const own = [{ ...cards[0]!, taken: run.runRef }];
    expect(observeRun(run, { cards: own, map, activity: undefined, lastSignAt: null }).session?.waitsForHuman).toBe(false);
    expect(observeRun(run, { cards: own, map, activity: undefined, held: true, lastSignAt: null }).session?.waitsForHuman).toBe(true);
    map.sessions.find((candidate) => candidate.id === pending.id)!.queued = {
      class: 'agent', mode: 'launch', by: 'board', at: iso(NOW), reason: 'machine-limit', live: 18, limit: 18,
    };
    expect(observeRun(run, { cards: own, map, activity: undefined, lastSignAt: null }).session?.waitsForHuman).toBe(true);
    const blocked = { activity: { activity: 'blocked' } } as unknown as SessionLive;
    expect(observeRun(row, { cards, map, activity: blocked, lastSignAt: null }).session?.waitsForHuman).toBe(true);
    expect(observeRun(row, { cards, map, activity: undefined, lastSignAt: null }).session?.waitsForHuman).toBe(false);
  });

  it('wakeBlocked переносится', () => {
    const { map, session, cards, row } = fixture();
    map.sessions.find((candidate) => candidate.id === session.id)!.wakeBlocked = { since: iso(NOW - 5_000), reason: 'x' };
    expect(observeRun(row, { cards, map, activity: undefined, lastSignAt: null }).session?.wakeBlockedSince).toBe(iso(NOW - 5_000));
  });

  it('решение 4: сессии нет в карте — closed, вердикт dead', () => {
    const { map, cards, row } = fixture();
    map.sessions = [];
    const seen = observeRun(row, { cards, map, activity: undefined, lastSignAt: null });
    expect(seen.session?.lifecycle).toBe('closed');
    expect(runVerdict(row, seen, NOW)).toEqual({ kind: 'dead', reason: 'session-closed', returnCard: true });
  });

  it('карточка увели — takenByRun false; первая строка summary — до 200 знаков; новый summary — reportChanged', () => {
    const { map, session, cards, row } = fixture();
    const found = map.sessions.find((candidate) => candidate.id === session.id)!;
    found.summary = `\n${'x'.repeat(300)}\nsecond`;
    const seen = observeRun(row, { cards: [{ ...cards[0]!, taken: `${WORK}/s-99` }], map, activity: undefined, lastSignAt: 5 });
    expect(seen).toMatchObject({ takenByRun: false, lastSignAt: 5, reportChanged: true });
    expect(seen.session?.summaryFirstLine).toHaveLength(200);
    const known = { ...row, seenSummaryHash: summaryHash(found.summary) };
    expect(observeRun(known, { cards, map, activity: undefined, lastSignAt: null }).reportChanged).toBe(false);
  });
});
