import { describe, expect, it } from 'vitest';
import type { Message, Proposal, Room, SessionActivity, SessionNeed, WindowWorkEntry, WorkSession } from '@parley/core';
import { refKey, type MailWait } from '@parley/protocol';
import type { ActivityEntry } from '../store/activity.js';
import { makeNeed } from '../test-utils/work-fixtures.js';
import {
  ATTENTION_RANK,
  attentionOf,
  forYouTarget,
  humanUnreadCallbacks,
  humanUnreadLetters,
  humanUnreadMentions,
  isHumanCallback,
  isHumanMention,
  isHumanUnread,
  mailWaitText,
  needLabel,
  needTooltip,
  roomAwaitsDecision,
  roomDecisionReturned,
  roomUnreadForHuman,
  sameWorkAttention,
  sessionAttention,
  sessionNeed,
  workAttention,
} from './derive.js';

function session(id: string, lifecycle: WorkSession['lifecycle'] = 'active'): WorkSession {
  return {
    id,
    provider: 'claude',
    label: id,
    task: '',
    parent: null,
    contextFrom: [],
    lifecycle,
    result: null,
    resultAt: null,
    closedAt: null,
    history: [],
    startedAt: null,
    endedAt: null,
    pid: null,
    startedAtProcess: null,
    launchedBy: 'host',
    providerSessionId: null,
    metrics: null,
    summary: null,
    summarySource: null,
    artifacts: [],
    agent: null,
    worktree: null,
  };
}

function live(activity: SessionActivity['activity'], lastEventAt: string | null = null): SessionActivity {
  return {
    activity,
    subagents: 0,
    turnEndedAt: null,
    lastEventAt,
    source: 'hooks',
    hooksMissing: false,
  };
}

function letter(over: Partial<Message> & Pick<Message, 'id' | 'from' | 'to'>): Message {
  return { roomId: null, at: '2026-09-27T10:00:00.000Z', text: '', kind: 'note', readBy: {}, ...over };
}

function entry(sessions: WorkSession[], messages: Message[] = [], updatedAt = '2026-09-27T09:00:00.000Z'): WindowWorkEntry {
  return {
    projectPath: '/tmp/p',
    map: {
      schemaVersion: 2,
      work: { id: 'work-01', title: 'W', goal: '', status: 'active', createdAt: updatedAt, updatedAt },
      sessions,
      messages,
      rooms: [{ id: 'r-01', title: 'R', creator: 'human', members: ['s-01', 's-02'], createdAt: updatedAt }],
    },
  };
}

function activityOf(e: WindowWorkEntry, byId: Record<string, SessionActivity>): Record<string, ActivityEntry> {
  const out: Record<string, ActivityEntry> = {};
  for (const [sessionId, activity] of Object.entries(byId)) {
    const ref = { projectPath: e.projectPath, workId: e.map.work.id, sessionId };
    out[refKey(ref)] = { ref, activity, metrics: null };
  }
  return out;
}

describe('sessionAttention (1)', () => {
  it('таблица 7.1', () => {
    expect(sessionAttention(session('s-01', 'closed'), live('blocked'))).toBe('off');
    expect(sessionAttention(session('s-01', 'pending'), null)).toBe('idle');
    expect(sessionAttention(session('s-01', 'sleeping'), live('working'))).toBe('idle');
    expect(sessionAttention(session('s-01'), null)).toBe('idle');
    expect(sessionAttention(session('s-01'), live('blocked'))).toBe('needs-you');
    expect(sessionAttention(session('s-01'), live('unseen'))).toBe('unseen');
    expect(sessionAttention(session('s-01'), live('working'))).toBe('working');
    expect(sessionAttention(session('s-01'), live('idle'))).toBe('idle');
  });

  it('ранги 4..0', () => {
    expect(ATTENTION_RANK).toEqual({ 'needs-you': 4, unseen: 3, working: 2, idle: 1, off: 0 });
  });
});

// Тест 7 куска 4.2: таблица случаев теста 1 куска 4.1 (`markHumanRead` в core) дословно —
// рантайм core окну недоступен, общего модуля нет, и правило должно совпадать с хостом.
describe('isHumanUnread (7 куска 4.2)', () => {
  it('таблица случаев «непрочитано человеком» теста 1 куска 4.1', () => {
    // письмо S01 человеку → непрочитано; после отметки — уже нет
    expect(isHumanUnread(letter({ id: 'm1', from: 's-01', to: ['human'] }))).toBe(true);
    expect(isHumanUnread(letter({ id: 'm1', from: 's-01', to: ['human'], readBy: { human: '2026-09-27T11:00:00.000Z' } }))).toBe(false);
    // письмо S01 человеку и S02, прочитанное S02, но не человеком → непрочитано
    expect(
      isHumanUnread(letter({ id: 'm2', from: 's-01', to: ['human', 's-02'], readBy: { 's-02': '2026-09-27T11:00:00.000Z' } })),
    ).toBe(true);
    // письмо S01 агенту S02 → не человеку
    expect(isHumanUnread(letter({ id: 'm3', from: 's-01', to: ['s-02'] }))).toBe(false);
    // сообщение комнаты от S02 → непрочитано; от человека → нет
    expect(isHumanUnread(letter({ id: 'm4', from: 's-02', to: [], roomId: 'r-01' }))).toBe(true);
    expect(isHumanUnread(letter({ id: 'm5', from: 'human', to: [], roomId: 'r-01' }))).toBe(false);
    // письмо человека агенту S01 → нет
    expect(isHumanUnread(letter({ id: 'm6', from: 'human', to: ['s-01'] }))).toBe(false);
  });
});

describe('humanUnreadLetters (2)', () => {
  it('считает только непрочитанные письма человеку не от человека', () => {
    const e = entry(
      [],
      [
        letter({ id: 'm1', from: 's-01', to: ['s-02'] }),
        letter({ id: 'm2', from: 's-01', to: ['human'] }),
        letter({ id: 'm3', from: 's-01', to: ['human'], readBy: { human: '2026-09-27T11:00:00.000Z' } }),
        letter({ id: 'm4', from: 'human', to: ['human', 's-01'] }),
        letter({ id: 'm5', from: 's-01', to: ['human'], roomId: 'r-01' }),
      ],
    );
    expect(humanUnreadLetters(e.map).map((m) => m.id)).toEqual(['m2']);
  });
});

describe('roomUnreadForHuman (3)', () => {
  it('сообщение сессии — 1, человека — 0, прочитанное — 0', () => {
    const fromAgent = letter({ id: 'm1', from: 's-01', to: [], roomId: 'r-01' });
    expect(roomUnreadForHuman(entry([], [fromAgent]).map, 'r-01')).toBe(1);
    expect(roomUnreadForHuman(entry([], [letter({ id: 'm2', from: 'human', to: [], roomId: 'r-01' })]).map, 'r-01')).toBe(0);
    const read = { ...fromAgent, readBy: { human: '2026-09-27T11:00:00.000Z' } };
    expect(roomUnreadForHuman(entry([], [read]).map, 'r-01')).toBe(0);
    expect(roomUnreadForHuman(entry([], [fromAgent]).map, 'r-02')).toBe(0);
  });
});

describe('workAttention (4)', () => {
  it('blocked + unseen → needs-you, счётчики по сессиям', () => {
    const e = entry([session('s-01'), session('s-02'), session('s-03')]);
    const a = workAttention(e, activityOf(e, { 's-01': live('blocked'), 's-02': live('unseen'), 's-03': live('working') }));
    expect(a.level).toBe('needs-you');
    expect(a.needsYou).toBe(1);
    expect(a.unseen).toBe(1);
    expect(a.humanUnread).toBe(0);
    expect(a.roomsUnread).toEqual({});
  });

  it('только письмо человеку → unseen (ранг 3, спека 2.7), а не needs-you', () => {
    const e = entry([], [letter({ id: 'm1', from: 's-01', to: ['human'] })]);
    const a = workAttention(e, {});
    expect(a.level).toBe('unseen');
    expect(ATTENTION_RANK[a.level]).toBe(3);
    expect(a.humanUnread).toBe(1);
    expect(a.needsYou).toBe(0);
  });

  it('непрочитанная комната уровень не поднимает', () => {
    const e = entry([session('s-01')], [letter({ id: 'm1', from: 's-01', to: [], roomId: 'r-01' })]);
    const a = workAttention(e, activityOf(e, { 's-01': live('working') }));
    expect(a.level).toBe('working');
    expect(a.roomsUnread).toEqual({ 'r-01': 1 });
  });

  it('без сессий и писем — off', () => {
    expect(workAttention(entry([]), {}).level).toBe('off');
  });

  it('lastEventAt — максимум сессий, updatedAt и последнего письма', () => {
    const e = entry([session('s-01')], [letter({ id: 'm1', from: 's-01', to: ['s-02'], at: '2026-09-27T12:00:00.000Z' })]);
    expect(workAttention(e, {}).lastEventAt).toBe('2026-09-27T12:00:00.000Z');
    const withLive = activityOf(e, { 's-01': live('idle', '2026-09-27T13:00:00.000Z') });
    expect(workAttention(e, withLive).lastEventAt).toBe('2026-09-27T13:00:00.000Z');
    expect(workAttention(entry([]), {}).lastEventAt).toBe('2026-09-27T09:00:00.000Z');
  });

  it('не-ISO время письма или сессии не становится lastEventAt', () => {
    for (const bad of ['w-9999', 's-01', '', 'garbage']) {
      const e = entry([session('s-01')], [letter({ id: 'm1', from: 's-01', to: ['s-02'], at: bad })]);
      const withLive = activityOf(e, { 's-01': live('idle', bad) });
      expect(workAttention(e, withLive).lastEventAt).toBe('2026-09-27T09:00:00.000Z');
    }
  });

  it('битый updatedAt уступает любому ISO; ISO с +00:00 сравнивается как время', () => {
    const e = entry([], [letter({ id: 'm1', from: 's-01', to: ['s-02'], at: '2026-09-27T08:00:00+00:00' })], 'w-9999');
    expect(workAttention(e, {}).lastEventAt).toBe('2026-09-27T08:00:00+00:00');
    const later = entry([], [letter({ id: 'm1', from: 's-01', to: ['s-02'], at: '2026-09-27T09:00:01+00:00' })]);
    expect(workAttention(later, {}).lastEventAt).toBe('2026-09-27T09:00:01+00:00');
  });
});

// Спека окна 2026-09-29, 2.7: комната с ждущим решением — ранг 4 «нужен ты», как blocked; непрочитанная
// почта человеку — ранг 3 (в прототипе handoff `workRank`: письмо — max(r, 3), решение — max(r, 4)).
describe('roomAwaitsDecision (2.7)', () => {
  const base: Room = { id: 'r-01', title: 'R', creator: 'human', members: ['s-01'], createdAt: '2026-09-29T09:00:00.000Z', lead: null, proposal: null };
  const proposal: Proposal = { id: 'p-01', from: 's-01', text: 'Возврат больше суммы — ошибка', rev: 0, at: '2026-09-29T10:00:00.000Z' };

  it('комната с Room.proposal ждёт, с proposal: null — нет', () => {
    expect(roomAwaitsDecision({ ...base, proposal })).toBe(true);
    expect(roomAwaitsDecision(base)).toBe(false);
  });

  it('у комнаты карты до 2026-09-29 поля proposal нет вовсе — это «не ждёт»', () => {
    const old = { id: 'r-01', title: 'R', creator: 'human', members: [], createdAt: '2026-01-01T00:00:00.000Z' } as unknown as Room;
    expect(roomAwaitsDecision(old)).toBe(false);
  });
});

// Спека окна 2026-09-29, 1.10: после `Return for rework` ведущий приносит новое решение с новым `id`, и уведомление
// говорит «revised». Признак — последний ответ человека в ленте комнаты: письмо возврата или письмо принятия.
describe('roomDecisionReturned (1.10)', () => {
  const answer = (id: string, text: string, roomId = 'r-01'): Message =>
    letter({ id, from: 'human', to: ['s-01'], roomId, text });
  const mapOf = (messages: Message[]) => entry([session('s-01')], messages).map;

  it('письмо «Returned for rework: …» и «Returned for rework.» — возврат', () => {
    expect(roomDecisionReturned(mapOf([answer('m-1', 'Returned for rework: add the tests')]), 'r-01')).toBe(true);
    expect(roomDecisionReturned(mapOf([answer('m-1', 'Returned for rework.')]), 'r-01')).toBe(true);
  });

  it('ответов человека ещё не было или последний — принятие («Decision accepted.») — не возврат', () => {
    expect(roomDecisionReturned(mapOf([]), 'r-01')).toBe(false);
    expect(roomDecisionReturned(mapOf([answer('m-1', 'Decision accepted.')]), 'r-01')).toBe(false);
    // Возврат был, потом принято следующее решение: решает последний ответ.
    expect(roomDecisionReturned(mapOf([answer('m-1', 'Returned for rework.'), answer('m-2', 'Decision accepted.')]), 'r-01')).toBe(false);
    // И наоборот: принято, потом вернули следующее.
    expect(roomDecisionReturned(mapOf([answer('m-1', 'Decision accepted.'), answer('m-2', 'Returned for rework.')]), 'r-01')).toBe(true);
  });

  it('обычные сообщения человека, чужие комнаты и письма агентов возврата не делают', () => {
    expect(roomDecisionReturned(mapOf([answer('m-1', 'Returned for rework: x', 'r-02')]), 'r-01')).toBe(false);
    expect(roomDecisionReturned(mapOf([letter({ id: 'm-1', from: 's-01', to: [], roomId: 'r-01', text: 'Returned for rework' })]), 'r-01')).toBe(false);
    // Возврат, за которым человек написал в комнату что-то своё, остаётся возвратом.
    expect(roomDecisionReturned(mapOf([answer('m-1', 'Returned for rework.'), answer('m-2', 'Also cover refunds')]), 'r-01')).toBe(true);
  });
});

describe('workAttention — решение и почта человеку (2.7)', () => {
  const proposal: Proposal = { id: 'p-01', from: 's-01', text: 'Решение', rev: 0, at: '2026-09-29T10:00:00.000Z' };
  const room = (id: string, patch: Partial<Room> = {}): Room => ({
    id,
    title: id,
    creator: 'human',
    members: ['s-01', 's-02'],
    createdAt: '2026-09-29T09:00:00.000Z',
    lead: null,
    proposal: null,
    ...patch,
  });
  const withRooms = (sessions: WorkSession[], rooms: Room[], messages: Message[] = []): WindowWorkEntry => {
    const base = entry(sessions, messages);
    return { ...base, map: { ...base.map, rooms } };
  };

  it('ждущее решение — needs-you (ранг 4) даже без единой сессии в blocked; оно входит в needsYou', () => {
    const e = withRooms([session('s-01'), session('s-02')], [room('r-01', { proposal })]);
    const a = workAttention(e, activityOf(e, { 's-01': live('idle'), 's-02': live('idle') }));
    expect(a.level).toBe('needs-you');
    expect(ATTENTION_RANK[a.level]).toBe(4);
    expect(a.needsYou).toBe(1);
  });

  it('blocked-сессия и каждая комната с решением считаются по одной: 1 сессия + 2 комнаты — needsYou 3', () => {
    const e = withRooms([session('s-01'), session('s-02')], [room('r-01', { proposal }), room('r-02', { proposal: { ...proposal, id: 'p-02' } })]);
    expect(workAttention(e, activityOf(e, { 's-01': live('blocked') })).needsYou).toBe(3);
  });

  it('решение бьёт working и unseen', () => {
    const e = withRooms([session('s-01'), session('s-02')], [room('r-01', { proposal })]);
    expect(workAttention(e, activityOf(e, { 's-01': live('working'), 's-02': live('unseen') })).level).toBe('needs-you');
  });

  it('комната старой карты без proposal и комната с proposal: null уровня не поднимают', () => {
    const old = { id: 'r-02', title: 'Старая', creator: 'human', members: [], createdAt: '2026-01-01T00:00:00.000Z' } as unknown as Room;
    const e = withRooms([session('s-01')], [room('r-01'), old]);
    const a = workAttention(e, activityOf(e, { 's-01': live('working') }));
    expect(a.level).toBe('working');
    expect(a.needsYou).toBe(0);
  });

  it('письмо человеку — ранг 3: выше working и простоя, ниже blocked и решения', () => {
    const mail = [letter({ id: 'm1', from: 's-01', to: ['human'] })];
    const working = entry([session('s-01')], mail);
    expect(workAttention(working, activityOf(working, { 's-01': live('working') })).level).toBe('unseen');
    const idle = entry([session('s-01')], mail);
    expect(workAttention(idle, activityOf(idle, { 's-01': live('idle') })).level).toBe('unseen');
    const blocked = entry([session('s-01')], mail);
    expect(workAttention(blocked, activityOf(blocked, { 's-01': live('blocked') })).level).toBe('needs-you');
    const decision = withRooms([session('s-01')], [room('r-01', { proposal })], mail);
    expect(workAttention(decision, activityOf(decision, { 's-01': live('idle') })).level).toBe('needs-you');
  });

  it('письмо человеку не меняет needsYou и unseen сессий: счётчики — только по сессиям и решениям', () => {
    const e = entry([session('s-01')], [letter({ id: 'm1', from: 's-01', to: ['human'] })]);
    const a = workAttention(e, activityOf(e, { 's-01': live('working') }));
    expect(a).toMatchObject({ needsYou: 0, unseen: 0, humanUnread: 1 });
  });
});

// Parley 0.3.0: сообщение комнаты с `@human` адресовано человеку, как прямое письмо ему. Распознаёт `hasHumanMention` из
// `components/rooms/room-remark.ts` — тот же разбор Markdown, которым лента рисует чип «@you» (сверка с лентой на корпусе
// текстов — `components/rooms/room-remark.test.tsx`).
describe('isHumanMention и humanUnreadMentions (Parley 0.3.0)', () => {
  const mention = (patch: Partial<Message> = {}): Message =>
    letter({
      id: 'm1',
      from: 's-02',
      to: [],
      roomId: 'r-01',
      text: 'Ready for review, @human',
      ...patch,
    });

  it('сообщение комнаты от сессии с @human — упоминание; регистр не важен, токен может стоять в любой строке', () => {
    expect(isHumanMention(mention())).toBe(true);
    expect(isHumanMention(mention({ text: '@Human, ping' }))).toBe(true);
    expect(isHumanMention(mention({ text: 'first line\n\nand @human at the end' }))).toBe(true);
  });

  it('не упоминание: письмо без комнаты, сообщение от человека, системное и текст без токена', () => {
    expect(isHumanMention(mention({ roomId: null, to: ['human'] }))).toBe(false);
    expect(isHumanMention(mention({ from: 'human' }))).toBe(false);
    expect(isHumanMention(mention({ from: 'system' }))).toBe(false);
    expect(isHumanMention(mention({ text: 'no mention here' }))).toBe(false);
  });

  it('@humans и user@human.dev — не упоминание: границы те же, что у чипа ленты', () => {
    expect(isHumanMention(mention({ text: 'ask the @humans' }))).toBe(false);
    expect(isHumanMention(mention({ text: 'mail user@human.dev' }))).toBe(false);
  });

  it('правило ленты: в коде, в подписи и адресе ссылки, в alt картинки — не упоминание; в выделении и цитате — упоминание', () => {
    for (const text of [
      '`@human`',
      '```\n@human\n```',
      '[ask @human](https://x.dev)',
      'https://github.com/@human',
      '![@human](https://x.dev/a.png)',
    ]) {
      expect(isHumanMention(mention({ text })), text).toBe(false);
    }
    for (const text of ['_@human_', '__@human__', '**@human**', '> @human here', '- @human here']) {
      expect(isHumanMention(mention({ text })), text).toBe(true);
    }
  });

  it('humanUnreadMentions: только непрочитанные упоминания, в порядке карты; письма с @human в них не входят', () => {
    const e = entry(
      [],
      [
        mention({ id: 'm1' }),
        mention({ id: 'm2', readBy: { human: '2026-09-27T11:00:00.000Z' } }),
        mention({ id: 'm3', text: 'no token' }),
        mention({ id: 'm4', from: 'human' }),
        mention({ id: 'm5', roomId: 'r-02' }),
        letter({ id: 'm6', from: 's-01', to: ['human'], text: '@human, direct letter' }),
      ],
    );
    expect(humanUnreadMentions(e.map).map((m) => m.id)).toEqual(['m1', 'm5']);
    expect(humanUnreadLetters(e.map).map((m) => m.id)).toEqual(['m6']);
  });
});

describe('workAttention — упоминания человека в комнатах (Parley 0.3.0)', () => {
  const mention = (id: string, patch: Partial<Message> = {}): Message =>
    letter({
      id,
      from: 's-02',
      to: [],
      roomId: 'r-01',
      text: '@human, please take a look',
      ...patch,
    });
  const room = (id: string): Room => ({
    id,
    title: id,
    creator: 'human',
    members: ['s-01', 's-02'],
    createdAt: '2026-09-27T09:00:00.000Z',
    lead: null,
    proposal: null,
  });
  const withRooms = (
    rooms: Room[],
    messages: Message[],
    sessions: WorkSession[] = [],
  ): WindowWorkEntry => {
    const base = entry(sessions, messages);
    return { ...base, map: { ...base.map, rooms } };
  };

  it('непрочитанное упоминание: humanUnread +1, roomMentions[комната] = 1, уровень — unseen; счётчики сессий не трогает', () => {
    const e = entry([], [mention('m1')]);
    const a = workAttention(e, {});
    expect(a.humanUnread).toBe(1);
    expect(a.roomMentions).toEqual({ 'r-01': 1 });
    // Упоминание — и сообщение комнаты тоже: `#N` и слово «N new» строки комнаты считают его, как прежде.
    expect(a.roomsUnread).toEqual({ 'r-01': 1 });
    expect(a.level).toBe('unseen');
    expect(a).toMatchObject({ needsYou: 0, unseen: 0 });
  });

  it('не считаются: прочитанное, от человека, системное и @humans', () => {
    const e = entry(
      [],
      [
        mention('m1', { readBy: { human: '2026-09-27T11:00:00.000Z' } }),
        mention('m2', { from: 'human' }),
        mention('m3', { from: 'system' }),
        mention('m4', { text: 'the @humans decide' }),
      ],
    );
    const a = workAttention(e, {});
    expect(a.humanUnread).toBe(0);
    expect(a.roomMentions).toEqual({});
    expect(a.level).toBe('off');
  });

  it('счётчик идёт по правилу ленты: упоминание в коде и в ссылке не считается, в выделении — считается', () => {
    const e = entry(
      [],
      [
        mention('m1', { text: 'run `@human` in the shell' }),
        mention('m2', { text: '[ask @human](https://x.dev)' }),
        mention('m3', { text: 'cc _@human_' }),
      ],
    );
    const a = workAttention(e, {});
    expect(a.humanUnread).toBe(1);
    expect(a.roomMentions).toEqual({ 'r-01': 1 });
    expect(humanUnreadMentions(e.map).map((m) => m.id)).toEqual(['m3']);
  });

  it('прямое письмо плюс упоминание — 2: каждое сообщение считается один раз', () => {
    const e = entry([], [letter({ id: 'm1', from: 's-01', to: ['human'] }), mention('m2')]);
    const a = workAttention(e, {});
    expect(a.humanUnread).toBe(2);
    expect(a.roomMentions).toEqual({ 'r-01': 1 });
    expect(a.level).toBe('unseen');
  });

  it('roomMentions — только комнаты с упоминанием; roomsUnread считает и простые сообщения комнат', () => {
    const e = withRooms(
      [room('r-01'), room('r-02'), room('r-03')],
      [
        mention('m1'),
        mention('m2'),
        mention('m3', { roomId: 'r-02', text: 'just a status' }),
        mention('m4', { roomId: 'r-03', readBy: { human: '2026-09-27T11:00:00.000Z' } }),
      ],
    );
    const a = workAttention(e, {});
    expect(a.roomMentions).toEqual({ 'r-01': 2 });
    expect(a.roomsUnread).toEqual({ 'r-01': 2, 'r-02': 1 });
    expect(a.humanUnread).toBe(2);
  });

  it('упоминание поднимает работу до unseen поверх working и простоя; простое сообщение комнаты — нет', () => {
    for (const state of ['working', 'idle'] as const) {
      const mentioned = entry([session('s-01')], [mention('m1')]);
      expect(workAttention(mentioned, activityOf(mentioned, { 's-01': live(state) })).level).toBe(
        'unseen',
      );
      const plain = entry([session('s-01')], [mention('m1', { text: 'just a status' })]);
      expect(workAttention(plain, activityOf(plain, { 's-01': live(state) })).level).toBe(state);
    }
  });

  it('упоминание не перебивает blocked и ждущее решение: уровень остаётся needs-you', () => {
    const blocked = entry([session('s-01')], [mention('m1')]);
    expect(workAttention(blocked, activityOf(blocked, { 's-01': live('blocked') })).level).toBe(
      'needs-you',
    );
    const proposal: Proposal = {
      id: 'p-01',
      from: 's-01',
      text: 'Решение',
      rev: 0,
      at: '2026-09-29T10:00:00.000Z',
    };
    const decision = withRooms([{ ...room('r-01'), proposal }], [mention('m1')], [session('s-01')]);
    expect(workAttention(decision, activityOf(decision, { 's-01': live('idle') })).level).toBe(
      'needs-you',
    );
  });
});

describe('sameWorkAttention и attentionOf — roomMentions (Parley 0.3.0)', () => {
  const base = workAttention(
    entry([], [letter({ id: 'm1', from: 's-02', to: [], roomId: 'r-01', text: '@human' })]),
    {},
  );

  it('различает roomMentions: число упоминаний и состав комнат', () => {
    expect(base.roomMentions).toEqual({ 'r-01': 1 });
    expect(sameWorkAttention(base, { ...base, roomMentions: { 'r-01': 1 } })).toBe(true);
    expect(sameWorkAttention(base, { ...base, roomMentions: { 'r-01': 2 } })).toBe(false);
    expect(sameWorkAttention(base, { ...base, roomMentions: { 'r-02': 1 } })).toBe(false);
    expect(sameWorkAttention(base, { ...base, roomMentions: {} })).toBe(false);
    expect(sameWorkAttention(base, { ...base, roomMentions: { 'r-01': 1, 'r-02': 1 } })).toBe(
      false,
    );
  });

  it('работе без расчёта attentionOf отдаёт пустые roomMentions и roomsUnread', () => {
    const fallback = attentionOf({}, entry([]));
    expect(fallback).toMatchObject({
      level: 'off',
      humanUnread: 0,
      roomsUnread: {},
      roomMentions: {},
    });
  });
});

// Кнопка «для тебя» карточки: письма ведут в Mail, одни упоминания — в комнату самого позднего из них.
describe('forYouTarget (Parley 0.3.0)', () => {
  const mention = (id: string, roomId: string, patch: Partial<Message> = {}): Message =>
    letter({ id, from: 's-02', to: [], roomId, text: '@human, your call', ...patch });
  const mapOf = (messages: Message[]) => entry([], messages).map;

  it('есть непрочитанное письмо человеку — Mail, даже если есть и упоминания', () => {
    const messages = [mention('m1', 'r-01'), letter({ id: 'm2', from: 's-01', to: ['human'] })];
    expect(forYouTarget(mapOf(messages))).toEqual({ kind: 'mail' });
  });

  it('одни упоминания — комната самого позднего непрочитанного (по порядку карты)', () => {
    expect(forYouTarget(mapOf([mention('m1', 'r-01'), mention('m2', 'r-02')]))).toEqual({
      kind: 'room',
      roomId: 'r-02',
    });
    expect(forYouTarget(mapOf([mention('m1', 'r-02'), mention('m2', 'r-01')]))).toEqual({
      kind: 'room',
      roomId: 'r-01',
    });
    // Позднее упоминание уже прочитано — берётся самое позднее из непрочитанных.
    const read = { human: '2026-09-27T11:00:00.000Z' };
    expect(
      forYouTarget(mapOf([mention('m1', 'r-01'), mention('m2', 'r-02', { readBy: read })])),
    ).toEqual({
      kind: 'room',
      roomId: 'r-01',
    });
  });

  it('прочитанные письма и упоминания, простые сообщения комнат и пустая карта — null', () => {
    const read = { human: '2026-09-27T11:00:00.000Z' };
    expect(forYouTarget(mapOf([]))).toBeNull();
    expect(
      forYouTarget(
        mapOf([
          letter({ id: 'm1', from: 's-01', to: ['human'], readBy: read }),
          mention('m2', 'r-01', { readBy: read }),
        ]),
      ),
    ).toBeNull();
    expect(forYouTarget(mapOf([mention('m1', 'r-01', { text: 'just a status' })]))).toBeNull();
  });
});

// Архив комнат (спека 2026-10-08, 5.3): архивная комната не источник внимания.
describe('архивная комната не учитывается во внимании (5.3)', () => {
  const ARCHIVED_AT = '2026-10-08T12:00:00.000Z';
  const proposal: Proposal = { id: 'p-01', from: 's-01', text: 'Решение', rev: 0, at: '2026-10-08T10:00:00.000Z' };
  const room = (id: string, patch: Partial<Room> = {}): Room => ({
    id,
    title: id,
    creator: 'human',
    members: ['s-01', 's-02'],
    createdAt: '2026-10-08T09:00:00.000Z',
    lead: null,
    proposal: null,
    ...patch,
  });
  const mention = (id: string, roomId: string, patch: Partial<Message> = {}): Message =>
    letter({ id, from: 's-02', to: [], roomId, text: '@human, please decide', ...patch });
  const withRooms = (rooms: Room[], messages: Message[] = []): WindowWorkEntry => {
    const base = entry([session('s-01')], messages);
    return { ...base, map: { ...base.map, rooms } };
  };

  it('roomAwaitsDecision: архивная комната решения не ждёт, даже если слот остался', () => {
    expect(roomAwaitsDecision(room('r-01', { proposal }))).toBe(true);
    expect(roomAwaitsDecision(room('r-01', { proposal, archivedAt: ARCHIVED_AT }))).toBe(false);
  });

  it('решение в архивной комнате не делает работу needs-you и в needsYou не входит', () => {
    const attention = workAttention(withRooms([room('r-01', { proposal, archivedAt: ARCHIVED_AT })]), {});
    expect(attention.level).not.toBe('needs-you');
    expect(attention.needsYou).toBe(0);
  });

  it('непрочитанное и упоминание в архивной комнате: ни roomsUnread, ни roomMentions, ни humanUnread, ни уровня unseen', () => {
    const e = withRooms([room('r-01', { archivedAt: ARCHIVED_AT })], [mention('m1', 'r-01')]);
    const attention = workAttention(e, {});
    expect(attention.roomsUnread).toEqual({});
    expect(attention.roomMentions).toEqual({});
    expect(attention.humanUnread).toBe(0);
    expect(attention.level).not.toBe('unseen');
    expect(humanUnreadMentions(e.map)).toEqual([]);
    expect(forYouTarget(e.map)).toBeNull();
  });

  it('открытая соседка считается как раньше: упоминание в ней остаётся, в архивной — нет', () => {
    const e = withRooms(
      [room('r-01', { archivedAt: ARCHIVED_AT }), room('r-02')],
      [mention('m1', 'r-01'), mention('m2', 'r-02')],
    );
    const attention = workAttention(e, {});
    expect(attention.roomMentions).toEqual({ 'r-02': 1 });
    expect(attention.roomsUnread).toEqual({ 'r-02': 1 });
    expect(attention.humanUnread).toBe(1);
    expect(humanUnreadMentions(e.map).map((message) => message.id)).toEqual(['m2']);
  });

  it('лента архивной комнаты не двигает lastEventAt: строка «Room archived by the human.» карточку не поднимает', () => {
    const archiveLine = letter({
      id: 'm9',
      from: 'system',
      to: ['human'],
      roomId: 'r-01',
      at: '2026-10-08T13:00:00.000Z',
      text: 'Room archived by the human.',
      readBy: { human: '2026-10-08T13:00:00.000Z' },
    });
    const archived = workAttention(withRooms([room('r-01', { archivedAt: ARCHIVED_AT })], [archiveLine]), {});
    // Остаётся время карты работы (`entry`: updatedAt 2026-09-27), а не время строки об архивации.
    expect(archived.lastEventAt).toBe('2026-09-27T09:00:00.000Z');
    // Та же строка в открытой комнате — обычное событие работы.
    const open = workAttention(withRooms([room('r-01')], [archiveLine]), {});
    expect(open.lastEventAt).toBe('2026-10-08T13:00:00.000Z');
  });
});

// Спека застрявших 7.3: слово причины, подсказка и текст строки доставки. Слова видов — из `needWord` (core);
// здесь — обрамление и время сброса. Время строится из частей даты, а не из ISO: результат не зависит от пояса машины.
describe('метки need', () => {
  const NOW = new Date(2026, 9, 21, 12, 0).getTime();
  const at = (day: number, hour: number, minute: number): string => new Date(2026, 9, day, hour, minute).toISOString();
  const limit = (resetsAt: string | null): SessionNeed => makeNeed('limit', { resetsAt });

  it('слово вида из core: approval, question, starting, sign-in', () => {
    expect(needLabel(makeNeed('approval'), NOW)).toBe('approval');
    expect(needLabel(makeNeed('question'), NOW)).toBe('question');
    expect(needLabel(makeNeed('startup'), NOW)).toBe('starting');
    expect(needLabel(makeNeed('sign-in', { account: 'auth' }), NOW)).toBe('sign-in');
    expect(needLabel(makeNeed('sign-in', { account: 'account' }), NOW)).toBe('sign-in');
  });

  it('лимит: сегодня — время, другой день — дата и время, после сброса — reset, без времени — слово', () => {
    expect(needLabel(limit(at(21, 19, 27)), NOW)).toBe('limit · 19:27');
    expect(needLabel(limit(at(22, 3, 5)), NOW)).toBe('limit · Oct 22, 03:05');
    expect(needLabel(limit(at(14, 19, 27)), NOW)).toBe('limit · reset');
    expect(needLabel(limit(at(21, 12, 0)), NOW)).toBe('limit · reset');
    expect(needLabel(limit(null), NOW)).toBe('limit');
    expect(needLabel(limit('не время'), NOW)).toBe('limit');
  });

  it('подсказка: обрамление и detail; без detail — одно обрамление', () => {
    expect(needTooltip(makeNeed('approval', { detail: 'Bash: rm -rf dist' }))).toBe('Waiting for approval: Bash: rm -rf dist');
    expect(needTooltip(makeNeed('approval'))).toBe('Waiting for approval');
    expect(needTooltip(makeNeed('question', { detail: 'Which branch?' }))).toBe('Has a question: Which branch?');
    expect(needTooltip(makeNeed('limit', { detail: "You've hit your limit" }))).toBe("Usage limit reached: You've hit your limit");
    expect(needTooltip(makeNeed('sign-in', { account: 'auth' }))).toBe('Needs sign-in');
    expect(needTooltip(makeNeed('sign-in', { account: 'account', detail: 'Account on hold' }))).toBe('Account problem: Account on hold');
    expect(needTooltip(makeNeed('startup', { detail: 'Trust this folder?' }))).toBe('Waiting while starting: Trust this folder?');
  });

  it('mailWaitText: stuck берёт текст из need — по виду', () => {
    expect(mailWaitText('stuck', makeNeed('approval'), NOW)).toBe('waiting for your approval');
    expect(mailWaitText('stuck', makeNeed('question'), NOW)).toBe('asked you a question');
    expect(mailWaitText('stuck', makeNeed('sign-in', { account: 'auth' }), NOW)).toBe('signed out');
    // Проблема аккаунта или оплаты — не «вышел из аккаунта»: как «Account problem in …» у needReason.
    expect(mailWaitText('stuck', makeNeed('sign-in', { account: 'account' }), NOW)).toBe('account problem');
    expect(mailWaitText('stuck', makeNeed('startup'), NOW)).toBe('waiting at startup');
  });

  it('mailWaitText: лимит — до времени, после сброса и без времени', () => {
    expect(mailWaitText('stuck', limit(at(21, 19, 27)), NOW)).toBe('usage limit until 19:27');
    expect(mailWaitText('stuck', limit(at(22, 3, 5)), NOW)).toBe('usage limit until Oct 22, 03:05');
    expect(mailWaitText('stuck', limit(at(14, 19, 27)), NOW)).toBe('usage limit has reset');
    expect(mailWaitText('stuck', limit(null), NOW)).toBe('usage limit');
  });

  it('mailWaitText: прочие причины — таблица окна; stuck без need, незнакомая причина — waiting; null — null', () => {
    expect(mailWaitText('busy', null, NOW)).toBe('busy');
    // need бывает у сессии и при другой причине (письмо ждёт её живую занятость) — текст всё равно по причине.
    expect(mailWaitText('draft', makeNeed('approval'), NOW)).toBe('unsent text in its terminal');
    expect(mailWaitText('stuck', null, NOW)).toBe('waiting');
    expect(mailWaitText('from-a-newer-host' as MailWait, null, NOW)).toBe('waiting');
    expect(mailWaitText(null, makeNeed('approval'), NOW)).toBeNull();
  });
});

describe('sessionNeed и sessionAttention окна', () => {
  it('need — needs-you у живой, спящая с need — idle (общее правило core)', () => {
    const need = makeNeed('limit');
    const withNeed: SessionActivity = { ...live('idle'), need };
    expect(sessionAttention(session('s-01'), withNeed)).toBe('needs-you');
    expect(sessionAttention(session('s-01', 'sleeping'), withNeed)).toBe('idle');
    expect(sessionNeed(session('s-01'), withNeed)).toBe(need);
    expect(sessionNeed(session('s-01', 'sleeping'), withNeed)).toBeNull();
  });
});

// Ответ ведущего в комнате (`kind: callback`) — отдельный сигнал для строки комнаты и уведомления.
describe('isHumanCallback и humanUnreadCallbacks', () => {
  const callback = (id: string, patch: Partial<Message> = {}): Message =>
    letter({ id, from: 's-02', to: [], roomId: 'r-01', kind: 'callback', text: 'Summary', ...patch });

  it('callback от сессии, непрочитанный — ответ человеку; от человека, системы или прочитанный — нет', () => {
    expect(isHumanCallback(callback('m1'))).toBe(true);
    expect(isHumanCallback(callback('m2', { from: 'human' }))).toBe(false);
    expect(isHumanCallback(callback('m3', { from: 'system' }))).toBe(false);
    expect(isHumanCallback(callback('m4', { readBy: { human: '2026-09-27T11:00:00.000Z' } }))).toBe(false);
  });

  it('humanUnreadCallbacks: только непрочитанные callback в комнатах; note и @human не мешают', () => {
    const e = entry([], [
      callback('m1'),
      callback('m2', { from: 'human' }),
      callback('m3', { readBy: { human: '2026-09-27T11:00:00.000Z' } }),
      letter({ id: 'm4', from: 's-02', to: [], roomId: 'r-01', text: '@human', kind: 'note' }),
      callback('m5', { roomId: 'r-02' }),
    ]);
    expect(humanUnreadCallbacks(e.map).map((m) => m.id)).toEqual(['m1', 'm5']);
  });
});

describe('workAttention — ответ ведущего (`callback`)', () => {
  const callback = (id: string, patch: Partial<Message> = {}): Message =>
    letter({ id, from: 's-02', to: [], roomId: 'r-01', kind: 'callback', text: 'Summary', ...patch });
  const room = (id: string, patch: Partial<Room> = {}): Room => ({
    id,
    title: id,
    creator: 'human',
    members: ['s-01', 's-02'],
    createdAt: '2026-09-27T09:00:00.000Z',
    ...patch,
  });

  it('непрочитанный callback: roomCallbacks[комната] = 1, но humanUnread и forYouTarget не меняются', () => {
    const e = entry([], [callback('m1')]);
    const a = workAttention(e, {});
    expect(a.roomCallbacks).toEqual({ 'r-01': 1 });
    expect(a.humanUnread).toBe(0);
    expect(a.roomMentions).toEqual({});
    expect(forYouTarget(e.map)).toBeNull();
  });

  it('callback считается в roomsUnread как обычное непрочитанное, но не в roomMentions', () => {
    const e = entry([], [callback('m1')]);
    const a = workAttention(e, {});
    expect(a.roomsUnread).toEqual({ 'r-01': 1 });
    expect(a.roomMentions).toEqual({});
  });

  it('прочитанный, от человека и системы — не roomCallbacks', () => {
    const e = entry([], [
      callback('m1', { readBy: { human: '2026-09-27T11:00:00.000Z' } }),
      callback('m2', { from: 'human' }),
      callback('m3', { from: 'system' }),
    ]);
    expect(workAttention(e, {}).roomCallbacks).toEqual({});
  });

  it('несколько callback в одной комнате считаются поштучно', () => {
    const e = entry([], [callback('m1'), callback('m2')]);
    expect(workAttention(e, {}).roomCallbacks).toEqual({ 'r-01': 2 });
  });

  it('архивная комната с callback не попадает в roomCallbacks', () => {
    const archived: Room = { ...room('r-01'), archivedAt: '2026-10-08T12:00:00.000Z' };
    const e = { ...entry([], [callback('m1')]), map: { ...entry([], [callback('m1')]).map, rooms: [archived] } };
    expect(workAttention(e, {}).roomCallbacks).toEqual({});
  });
});

describe('sameWorkAttention и attentionOf — roomCallbacks', () => {
  const base = workAttention(
    entry([], [letter({ id: 'm1', from: 's-02', to: [], roomId: 'r-01', kind: 'callback', text: 'Summary' })]),
    {},
  );

  it('различает roomCallbacks: число и состав комнат', () => {
    expect(base.roomCallbacks).toEqual({ 'r-01': 1 });
    expect(sameWorkAttention(base, { ...base, roomCallbacks: { 'r-01': 1 } })).toBe(true);
    expect(sameWorkAttention(base, { ...base, roomCallbacks: { 'r-01': 2 } })).toBe(false);
    expect(sameWorkAttention(base, { ...base, roomCallbacks: {} })).toBe(false);
    expect(sameWorkAttention(base, { ...base, roomCallbacks: { 'r-02': 1 } })).toBe(false);
  });

  it('работе без расчёта attentionOf отдаёт пустые roomCallbacks', () => {
    const fallback = attentionOf({}, entry([]));
    expect(fallback.roomCallbacks).toEqual({});
  });
});
