import { describe, expect, it } from 'vitest';
import type { AgentRunState } from '@parley/protocol';
import { S } from '../../shared/strings.js';
import { formatDuration } from '../lib/metrics-line.js';
import { runCancellable, runDot, runDurationText, runReasonText, runStateText } from './run-text.js';

const R = S.parleyAgents.runs;
const STATES: AgentRunState[] = ['queued', 'running', 'done', 'nothing', 'needs_human', 'failed', 'interrupted', 'skipped'];

describe('run-text', () => {
  it('состояние без причины — одно слово из каталога', () => {
    for (const state of STATES) expect(runStateText({ state, reason: null }), state).toBe(R.states[state]);
  });

  it('состояние с причиной: слово · причина словами', () => {
    expect(runStateText({ state: 'failed', reason: 'no-result' })).toBe(`${R.states.failed} · ${R.reasons['no-result']}`);
    expect(runStateText({ state: 'skipped', reason: 'previous-run-alive' })).toBe(`${R.states.skipped} · ${R.reasons['previous-run-alive']}`);
    expect(runStateText({ state: 'skipped', reason: 'previous-card-open' })).toBe('skipped · previous card still open');
    expect(runStateText({ state: 'interrupted', reason: 'cancelled' })).toBe(`${R.states.interrupted} · ${R.reasons.cancelled}`);
    expect(runStateText({ state: 'interrupted', reason: 'host-restart' })).toBe(`${R.states.interrupted} · ${R.reasons['host-restart']}`);
  });

  it('причина есть для каждого кода RunFailure и для кодов runs.ts', () => {
    const codes = ['agent-missing', 'agent-invalid', 'agent-changed', 'provider-not-ready', 'start', 'limit', 'timeout', 'turn-limit',
      'tool-escape', 'unknown-event', 'no-result', 'other', 'cancelled', 'host-restart'];
    for (const code of codes) expect(R.reasons[code], code).toBeTruthy();
  });

  it('needs_human — «needs your attention», tool-escape не обвиняет агента', () => {
    expect(R.states.needs_human).toBe('needs your attention');
    expect(runStateText({ state: 'needs_human', reason: null })).toBe('needs your attention');
    expect(runReasonText('tool-escape')).toBe("something outside the agent's tools ran");
  });

  it('неизвестный код показывается как есть', () => {
    expect(runReasonText('some-new-code')).toBe('some-new-code');
    expect(runStateText({ state: 'failed', reason: 'some-new-code' })).toBe(`${R.states.failed} · some-new-code`);
  });

  it('значок: идущий — working, ждущий — pending, итоги — свои', () => {
    expect(runDot('running')).toBe('working');
    expect(runDot('queued')).toBe('pending');
    expect(runDot('done')).toBe('done');
    expect(runDot('failed')).toBe('failed');
    expect(runDot('needs_human')).toBe('blocked');
    for (const state of STATES) expect(runDot(state), state).toBeTruthy();
  });

  it('отменить можно только ждущий и идущий', () => {
    expect(STATES.filter(runCancellable)).toEqual(['queued', 'running']);
  });

  it('длительность: до минуты — секунды, с минуты — общий формат', () => {
    const start = '2026-12-07T10:00:00.000Z';
    const at = (seconds: number): string => new Date(Date.parse(start) + seconds * 1000).toISOString();
    const text = (seconds: number): string => runDurationText({ startedAt: start, endedAt: at(seconds) }, 0);
    expect(text(0)).toBe(R.details.seconds(0));
    expect(text(5)).toBe(R.details.seconds(5));
    expect(text(59)).toBe(R.details.seconds(59));
    expect(text(60)).toBe(formatDuration(60_000));
    expect(text(150)).toBe(formatDuration(150_000));
    expect(text(59.9)).toBe(R.details.seconds(59));
  });

  it('идущий запуск считается от старта до «сейчас»; не начатый — тире', () => {
    const start = Date.parse('2026-12-07T10:00:00.000Z');
    expect(runDurationText({ startedAt: new Date(start).toISOString(), endedAt: null }, start + 12_000)).toBe(R.details.seconds(12));
    expect(runDurationText({ startedAt: new Date(start).toISOString(), endedAt: null }, start - 5_000)).toBe(R.details.seconds(0));
    expect(runDurationText({ startedAt: null, endedAt: null }, start)).toBe(R.details.notStarted);
    expect(runDurationText({ startedAt: null, endedAt: '2026-12-07T10:00:00.000Z' }, start)).toBe(R.details.notStarted);
  });
});
