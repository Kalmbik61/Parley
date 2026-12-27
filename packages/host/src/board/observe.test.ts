import { describe, expect, it } from 'vitest';
import { addRoom, addSession, runVerdict, transitionSession } from '@parley/core';
import type { BoardItem, DispatchRow, Proposal, RoomPlan, WorkMap } from '@parley/core';
import type { SessionLive } from '../activity/activity-service.js';
import { observeRun, runRoomId, summaryHash } from './observe.js';

const NOW = Date.parse('2026-12-08T12:00:00.000Z');
const iso = (ms: number): string => new Date(ms).toISOString();
const WORK = 'w-0042';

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

  it('отказ вендора переносится, без текста — его код; работа или новый конец хода — recovered', () => {
    const { map, cards, row } = fixture();
    const see = (activity: object) => observeRun(row, { cards, map, activity: { activity } as unknown as SessionLive, lastSignAt: null }).session;
    const failure = { since: iso(NOW), error: 'server_error', text: 'API Error: 500', turnId: null };
    expect(see({ activity: 'unseen', turnEndedAt: null, failure })).toMatchObject({ failure: { since: iso(NOW), text: 'API Error: 500' }, recovered: false });
    expect(see({ activity: 'unseen', turnEndedAt: null, failure: { ...failure, text: '' } })?.failure?.text).toBe('server_error');
    expect(see({ activity: 'working', turnEndedAt: null })).toMatchObject({ failure: null, recovered: true });
    expect(see({ activity: 'idle', turnEndedAt: iso(NOW) })?.recovered).toBe(true);
    expect(see({ activity: 'idle', turnEndedAt: iso(NOW - 90_000) })?.recovered).toBe(false);
    expect(observeRun(row, { cards, map, activity: undefined, lastSignAt: null }).session).toMatchObject({ failure: null, recovered: false });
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

describe('observeRun: комната запуска', () => {
  function roomFixture() {
    const { map, session, cards, row } = fixture();
    const room = addRoom(map, { title: 'b-012 · plan-build', creator: 'human', ownerId: null, members: [session.id], lead: session.id });
    const runRef = `${WORK}/${room.id}`;
    return { map, session, room, cards: [{ ...cards[0]!, taken: runRef }], row: { ...row, runRef, target: { kind: 'recipe', recipeId: 'builtin:plan-build' } as DispatchRow['target'] } };
  }
  const base = { activity: undefined, lastSignAt: null };

  it('runRoomId узнаёт только комнату своей работы', () => {
    const { row } = roomFixture();
    expect(runRoomId(row)).toMatch(/^r-/);
    expect(runRoomId({ ...row, runRef: `${WORK}/s-01` })).toBeNull();
  });

  it('открытая комната с живым ведущим — keep', () => {
    const { map, cards, row } = roomFixture();
    const seen = observeRun(row, { cards, map, ...base });
    expect(seen.room).toEqual({ archived: false, liveLead: true, plan: 'none' });
    expect(seen.takenByRun).toBe(true);
    expect(runVerdict(row, seen, NOW).kind).toBe('keep');
  });

  it('комната в архиве — dead room-archived с возвратом карточки', () => {
    const { map, room, cards, row } = roomFixture();
    map.rooms.find((candidate) => candidate.id === room.id)!.archivedAt = iso(NOW);
    const seen = observeRun(row, { cards, map, ...base });
    expect(seen.room?.archived).toBe(true);
    expect(runVerdict(row, seen, NOW)).toEqual({ kind: 'dead', reason: 'room-archived', returnCard: true });
  });

  it('комнаты нет в карте — как архив', () => {
    const { map, cards, row } = roomFixture();
    map.rooms = [];
    expect(runVerdict(row, observeRun(row, { cards, map, ...base }), NOW).kind).toBe('dead');
  });

  it('ведущего нет — needs-you room-no-lead, а не session-closed', () => {
    const { map, session, cards, row } = roomFixture();
    transitionSession(map, session.id, 'closed');
    const seen = observeRun(row, { cards, map, ...base });
    expect(seen).toMatchObject({ session: null, room: { liveLead: false } });
    expect(runVerdict(row, seen, NOW)).toEqual({ kind: 'needs-you', reason: 'room-no-lead', detail: '' });
  });

  it('вместо закрытого ведущего подменяет живой участник', () => {
    const { map, session, room, cards, row } = roomFixture();
    const other = addSession(map, { provider: 'claude', label: 'o', task: 't' });
    map.rooms.find((candidate) => candidate.id === room.id)!.members.push(other.id);
    transitionSession(map, session.id, 'closed');
    const seen = observeRun(row, { cards, map, ...base });
    expect(seen.room?.liveLead).toBe(true);
    expect(runVerdict(row, seen, NOW).kind).toBe('keep');
  });

  const SILENT = 10 * 3_600_000;
  const silent = (row: DispatchRow): DispatchRow => ({ ...row, lastSeenAt: iso(NOW - SILENT), updatedAt: iso(NOW - SILENT) });
  const planOf = (roomId: string, status: RoomPlan['status']): RoomPlan => ({
    id: 'pl-01', roomId, mode: 'verified', status, rev: 1, goal: '', items: [], backlog: [],
    acceptedAt: null, completedAt: null, cancelledAt: null, completionSummary: null,
  });
  const proposalOf = (extra: Partial<Proposal>): Proposal => ({ id: 'p-01', from: 's-01', text: 't', rev: 0, at: iso(NOW), ...extra });

  it('план предложен — аренда не тикает, даже при долгой тишине', () => {
    const { map, room, cards, row } = roomFixture();
    map.rooms.find((candidate) => candidate.id === room.id)!.proposal = proposalOf({ kind: 'decision', plan: planOf(room.id, 'proposed') });
    const old = silent(row);
    const seen = observeRun(old, { cards, map, ...base });
    expect(seen.room?.plan).toBe('proposed');
    expect(seen.session?.waitsForHuman).toBe(true);
    expect(runVerdict(old, seen, NOW)).toEqual({ kind: 'keep', seenAt: NOW });
  });

  it('любое ожидающее предложение — ожидание человека: решение без плана и предложение сдачи', () => {
    const { map, room, cards, row } = roomFixture();
    const stored = map.rooms.find((candidate) => candidate.id === room.id)!;
    const old = silent(row);
    expect(runVerdict(old, observeRun(old, { cards, map, ...base }), NOW)).toEqual({ kind: 'needs-you', reason: 'silent', detail: '' });
    for (const proposal of [proposalOf({ kind: 'decision' }), proposalOf({ kind: 'completion', planId: 'pl-01', planRev: 1 })]) {
      stored.proposal = proposal;
      const seen = observeRun(old, { cards, map, ...base });
      expect(seen.room?.plan).toBe('none');
      expect(runVerdict(old, seen, NOW)).toEqual({ kind: 'keep', seenAt: NOW });
    }
  });

  it('план отменён — needs-you plan-cancelled', () => {
    const { map, room, cards, row } = roomFixture();
    map.plans = [planOf(room.id, 'cancelled')];
    const seen = observeRun(row, { cards, map, ...base });
    expect(seen.room?.plan).toBe('cancelled');
    expect(runVerdict(row, seen, NOW)).toEqual({ kind: 'needs-you', reason: 'plan-cancelled', detail: '' });
  });

  it('любой участник blocked или с согласием — ожидание человека', () => {
    const { map, cards, row } = roomFixture();
    const blocked = { activity: { activity: 'blocked' } } as unknown as SessionLive;
    expect(observeRun(row, { cards, map, ...base }).session?.waitsForHuman).toBe(false);
    expect(observeRun(row, { cards, map, ...base, memberActivities: [undefined, blocked] }).session?.waitsForHuman).toBe(true);
    expect(observeRun(row, { cards, map, ...base, anyMemberHeld: true }).session?.waitsForHuman).toBe(true);
  });
});

