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
    const stop = wireSigns({ activity, dispatcher: { sign }, watched: () => [watched], now: () => 42 });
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
    wireSigns({ activity, dispatcher: { sign }, watched: () => [watched], now: () => 1 });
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
