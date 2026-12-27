import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPendingSession, createWork, writeLetters } from '@parley/core';
import type { SessionRef } from '@parley/protocol';
import type { SessionLive } from '../activity/activity-service.js';
import { lastLetterFrom, wireSigns } from './signs.js';

describe('wireSigns', () => {
  it('смена активности отслеживаемой сессии зовёт sign; другой сессии той же работы — нет', () => {
    let listener: ((ref: SessionRef, value: SessionLive) => void) | null = null;
    const activity = { onChange: (fn: (ref: SessionRef, value: SessionLive) => void) => { listener = fn; return () => { listener = null; }; } };
    const watched: SessionRef = { projectPath: '/p', workId: 'w-1', sessionId: 's-9' };
    const sign = vi.fn();
    const recheck = vi.fn();
    const stop = wireSigns({ activity, dispatcher: { sign, need: vi.fn(), recheck }, watched: () => [watched], now: () => 42 });
    const live = { activity: { activity: 'working' } } as unknown as SessionLive;
    listener!({ ...watched, sessionId: 's-8' }, live);
    expect(sign).not.toHaveBeenCalled();
    listener!({ ...watched }, live);
    expect(sign).toHaveBeenCalledWith(watched, 42);
    stop();
    expect(listener).toBeNull();
  });
  it('S6: взгляд человека (unseen → idle) и пересчёт без смены активности — не признак; смена активности — признак', () => {
    let listener: ((ref: SessionRef, value: SessionLive) => void) | null = null;
    const activity = { onChange: (fn: (ref: SessionRef, value: SessionLive) => void) => { listener = fn; return () => undefined; } };
    const watched: SessionRef = { projectPath: '/p', workId: 'w-1', sessionId: 's-9' };
    const sign = vi.fn();
    const recheck = vi.fn();
    wireSigns({ activity, dispatcher: { sign, need: vi.fn(), recheck }, watched: () => [watched], now: () => 1 });
    const live = (state: string) => ({ activity: { activity: state }, metrics: null }) as unknown as SessionLive;
    listener!(watched, live('working'));
    listener!(watched, live('working')); // метрики, субагенты
    expect(sign).toHaveBeenCalledTimes(1);
    listener!(watched, live('unseen')); // ход окончен — это сделала сессия
    expect(sign).toHaveBeenCalledTimes(2);
    listener!(watched, live('idle')); // markSeen: человек посмотрел
    expect(sign).toHaveBeenCalledTimes(2);
    listener!(watched, live('blocked'));
    expect(sign).toHaveBeenCalledTimes(3);
  });

  it('тик сразу — в конце хода и при смене отказа вендора; начало хода, повтор и чужая сессия его не зовут', () => {
    let listener: ((ref: SessionRef, value: SessionLive) => void) | null = null;
    const activity = { onChange: (fn: (ref: SessionRef, value: SessionLive) => void) => { listener = fn; return () => undefined; } };
    const watched: SessionRef = { projectPath: '/p', workId: 'w-1', sessionId: 's-9' };
    const recheck = vi.fn();
    wireSigns({ activity, dispatcher: { sign: vi.fn(), need: vi.fn(), recheck }, watched: () => [watched], now: () => 1 });
    const live = (state: string, since?: string) => ({ activity: { activity: state, ...(since === undefined ? {} : { failure: { since } }) } }) as unknown as SessionLive;
    const calls = (state: string, since?: string, ref = watched): number => {
      recheck.mockClear();
      listener!(ref, live(state, since));
      return recheck.mock.calls.length;
    };
    expect(calls('working')).toBe(0);
    expect(calls('unseen')).toBe(1);
    expect(calls('idle')).toBe(0);
    expect(calls('idle', 't-1')).toBe(1);
    expect(calls('idle', 't-1')).toBe(0);
    expect(calls('idle', 't-2')).toBe(1);
    expect(calls('working')).toBe(1); // отказ прошёл
    expect(calls('unseen', 't-3', { ...watched, sessionId: 's-8' })).toBe(0);
  });
});

describe('lastLetterFrom', () => {
  let project = '';
  afterEach(async () => { if (project) await rm(project, { recursive: true, force: true }); });

  it('время последнего письма от сессии; писем нет — null', async () => {
    project = await mkdtemp(path.join(tmpdir(), 'parley-board-signs-'));
    const workId = (await createWork(project, { title: 'Signs', goal: '' })).work.id;
    const sessionId = await createPendingSession(project, workId, { provider: 'claude', label: 'a', task: 't', parent: null, contextFrom: [] });
    const other = await createPendingSession(project, workId, { provider: 'claude', label: 'b', task: 't', parent: null, contextFrom: [] });
    const ref = { projectPath: project, workId, sessionId };
    expect(lastLetterFrom(ref)).toBeNull();
    writeLetters(project, workId, (letters) => { letters.add({ roomId: null, from: sessionId, to: [other], text: 'hi', kind: 'note' }); });
    const at = lastLetterFrom(ref);
    expect(at).not.toBeNull();
    expect(Math.abs(Date.now() - at!)).toBeLessThan(60_000);
    expect(lastLetterFrom({ ...ref, sessionId: other })).toBeNull();
  });
});
