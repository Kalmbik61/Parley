import { afterEach, describe, expect, it } from 'vitest';
import type { ScheduleView } from '@parley/protocol';
import { setAppLocale } from '../../shared/app-locale.js';
import { S } from '../../shared/strings.js';
import { formatDuration } from '../lib/metrics-line.js';
import { makeRun, makeSchedule, SCHEDULE_NOW } from './fixtures.js';
import { runReasonText, runStateText } from './run-text.js';
import { everyText, isWaiting, runsPerDay, scheduleStateText, waitingCount, SCHEDULE_EVERY_MAX, SCHEDULE_EVERY_MIN, SCHEDULE_EXPIRY_DAYS, SCHEDULE_TASK_MAX } from './schedule-text.js';

const T = () => S.parleyAgents.schedules.state;
// Коды — копия `PAUSE_REASONS` и `SKIP_REASONS` хоста (`schedule-rules.ts`): окно код хоста не импортирует.
const PAUSE_REASONS = ['human', 'failures', 'needs-human', 'expired', 'agent-changed', 'agent-missing', 'tool-escape'] as const;
const SKIP_REASONS = ['previous-run-alive', 'memory', 'daily-budget', 'limit-near'] as const;

afterEach(() => setAppLocale('en'));

describe('schedule-text', () => {
  it('границы формы — числа хоста', () => {
    expect([SCHEDULE_EVERY_MIN, SCHEDULE_EVERY_MAX, SCHEDULE_EXPIRY_DAYS, SCHEDULE_TASK_MAX]).toEqual([15, 10_080, 7, 2000]);
  });

  it('everyText: минуты, часы и дни нацело', () => {
    expect(everyText(30)).toBe(S.parleyAgents.schedules.every.minutes(30));
    expect(everyText(120)).toBe(S.parleyAgents.schedules.every.hours(2));
    expect(everyText(1440)).toBe(S.parleyAgents.schedules.every.days(1));
    expect(everyText(90)).toBe(S.parleyAgents.schedules.every.minutes(90));
    expect(everyText(2880)).toBe(S.parleyAgents.schedules.every.days(2));
  });

  it('runsPerDay: 15 минут — 96, час — 24, сутки — 1, неделя — 0', () => {
    expect([runsPerDay(15), runsPerDay(60), runsPerDay(1440), runsPerDay(SCHEDULE_EVERY_MAX)]).toEqual([96, 24, 1, 0]);
  });

  it('активное расписание: «next run in» строится из formatDuration; идущее — «running»; срок настал — «due»', () => {
    const schedule = makeSchedule('s1');
    expect(scheduleStateText(schedule, SCHEDULE_NOW)).toBe(T().next(formatDuration(12 * 60_000)));
    const runWith = (state: 'queued' | 'running') => makeRun('r1', { scheduleId: 's1', state });
    expect(scheduleStateText({ ...schedule, running: true, lastRun: runWith('running') }, SCHEDULE_NOW)).toBe(T().running);
    expect(scheduleStateText({ ...schedule, running: true, lastRun: runWith('queued') }, SCHEDULE_NOW)).toBe(T().waiting);
    expect(scheduleStateText({ ...schedule, running: true, lastRun: null }, SCHEDULE_NOW)).toBe(T().waiting);
    expect(T().waiting).not.toBe(T().running);
    expect(scheduleStateText(schedule, Date.parse(schedule.nextDueAt))).toBe(T().due);
    expect(scheduleStateText(schedule, Date.parse(schedule.nextDueAt) + 1000)).toBe(T().due);
  });

  it('у каждой причины паузы свой текст, и пауза не показывает «next run in»', () => {
    const texts = PAUSE_REASONS.map((reason) => {
      const text = scheduleStateText(makeSchedule('s1', { state: 'paused', pauseReason: reason }), SCHEDULE_NOW);
      expect(text, reason).not.toBe('');
      expect(text, reason).not.toContain(T().next('').trim());
      return text;
    });
    expect(new Set(texts.filter((text, index) => PAUSE_REASONS[index] !== 'human')).size).toBe(PAUSE_REASONS.length - 1);
  });

  it('agent-changed говорит, что файл изменился после сохранения и Resume принимает новый; expired — что срок вышел', () => {
    const changed = scheduleStateText(makeSchedule('s1', { state: 'paused', pauseReason: 'agent-changed' }), SCHEDULE_NOW);
    expect(changed).toContain('changed after the schedule was saved');
    expect(changed).toContain('Resume accepts the new file');
    expect(scheduleStateText(makeSchedule('s1', { state: 'paused', pauseReason: 'expired' }), SCHEDULE_NOW)).toContain('expired');
  });

  it('tool-escape не обвиняет агента и говорит словами текстов запусков', () => {
    const text = scheduleStateText(makeSchedule('s1', { state: 'paused', pauseReason: 'tool-escape' }), SCHEDULE_NOW);
    expect(text).toContain(runReasonText('tool-escape'));
    setAppLocale('ru');
    expect(scheduleStateText(makeSchedule('s1', { state: 'paused', pauseReason: 'tool-escape' }), SCHEDULE_NOW)).toContain(runReasonText('tool-escape'));
  });

  it('активное расписание с вышедшим сроком названо истёкшим, а не «next run in»', () => {
    const schedule = makeSchedule('s1', { expiresAt: '2026-12-07T11:59:00.000Z' });
    expect(scheduleStateText(schedule, SCHEDULE_NOW)).toBe(T().pause['expired']);
  });

  it('пауза без причины и неизвестный код показаны, а не потеряны', () => {
    expect(scheduleStateText(makeSchedule('s1', { state: 'paused', pauseReason: null }), SCHEDULE_NOW)).toBe(T().paused);
    expect(scheduleStateText(makeSchedule('s1', { state: 'paused', pauseReason: 'new-code' as never }), SCHEDULE_NOW)).toBe(`${T().paused} · new-code`);
  });

  it('пауза с идущим запуском: фраза о запуске, причина паузы остаётся после неё; активное расписание не затронуто', () => {
    const alive = (patch: Partial<ScheduleView>): ScheduleView => makeSchedule('s1', { running: true, ...patch });
    expect(scheduleStateText(alive({ state: 'paused', pauseReason: 'human' }), SCHEDULE_NOW)).toBe(T().pausedRunning);
    expect(scheduleStateText(alive({ state: 'paused', pauseReason: null }), SCHEDULE_NOW)).toBe(T().pausedRunning);
    expect(scheduleStateText(alive({ state: 'paused', pauseReason: 'needs-human' }), SCHEDULE_NOW)).toBe(`${T().pausedRunning} · the agent needs your attention`);
    expect(scheduleStateText(alive({ state: 'paused', pauseReason: 'new-code' as never }), SCHEDULE_NOW)).toBe(`${T().pausedRunning} · new-code`);
    expect(scheduleStateText(alive({ state: 'paused', pauseReason: 'expired' }), SCHEDULE_NOW)).toBe(`${T().pausedRunning} · ${T().pause['expired']}`);
    expect(scheduleStateText(alive({}), SCHEDULE_NOW)).toBe(T().waiting);
    setAppLocale('ru');
    expect(scheduleStateText(alive({ state: 'paused', pauseReason: 'needs-human' }), SCHEDULE_NOW)).toBe(`${T().pausedRunning} · ${T().pause['needs-human']!.replace(`${T().paused} · `, '')}`);
  });

  it('и английский, и русский каталог: у каждой причины паузы и пропуска есть свой непустой текст', () => {
    for (const locale of ['en', 'ru'] as const) {
      setAppLocale(locale);
      for (const reason of PAUSE_REASONS) expect(T().pause[reason], `${locale} ${reason}`).toBeTruthy();
      for (const reason of SKIP_REASONS) {
        const text = runStateText({ state: 'skipped', reason });
        expect(S.parleyAgents.runs.reasons[reason], `${locale} ${reason}`).toBeTruthy();
        expect(text, `${locale} ${reason}`).toContain(S.parleyAgents.runs.reasons[reason]!);
      }
      expect(S.parleyAgents.schedules.state.pause['agent-changed']).toContain(locale === 'en' ? 'Resume' : 'Возобновить');
    }
  });

  it('waitingCount считает паузы не по слову человека; активные и ручная пауза не в счёте', () => {
    const rows = [
      makeSchedule('a'),
      makeSchedule('b', { state: 'paused', pauseReason: 'human' }),
      makeSchedule('c', { state: 'paused', pauseReason: 'failures' }),
      makeSchedule('d', { state: 'paused', pauseReason: 'agent-changed' }),
    ];
    expect(waitingCount(rows)).toBe(2);
    expect(waitingCount([])).toBe(0);
    expect(isWaiting(rows[1]!)).toBe(false);
    expect(isWaiting(rows[2]!)).toBe(true);
  });

  it('последний запуск-пропуск читается как «skipped · причина»', () => {
    const run = makeRun('r1', { state: 'skipped', reason: 'daily-budget' });
    expect(runStateText(run)).toBe(`${S.parleyAgents.runs.states.skipped} · ${S.parleyAgents.runs.reasons['daily-budget']}`);
  });
});
