import { describe, expect, it } from 'vitest';
import type { AgentRunState } from '@parley/protocol';
import { S } from '../../shared/strings.js';
import { runCancellable, runDot, runReasonText, runStateText } from './run-text.js';

const R = S.parleyAgents.runs;
const STATES: AgentRunState[] = ['queued', 'running', 'done', 'nothing', 'needs_human', 'failed', 'interrupted', 'skipped'];

describe('run-text', () => {
  it('состояние без причины — одно слово из каталога', () => {
    for (const state of STATES) expect(runStateText({ state, reason: null }), state).toBe(R.states[state]);
  });

  it('состояние с причиной: слово · причина словами', () => {
    expect(runStateText({ state: 'failed', reason: 'no-result' })).toBe(`${R.states.failed} · ${R.reasons['no-result']}`);
    expect(runStateText({ state: 'skipped', reason: 'previous-run-alive' })).toBe(`${R.states.skipped} · ${R.reasons['previous-run-alive']}`);
    expect(runStateText({ state: 'interrupted', reason: 'cancelled' })).toBe(`${R.states.interrupted} · ${R.reasons.cancelled}`);
    expect(runStateText({ state: 'interrupted', reason: 'host-restart' })).toBe(`${R.states.interrupted} · ${R.reasons['host-restart']}`);
  });

  it('причина есть для каждого кода RunFailure и для кодов runs.ts', () => {
    const codes = ['agent-missing', 'agent-invalid', 'agent-changed', 'provider-not-ready', 'start', 'limit', 'timeout', 'turn-limit',
      'tool-escape', 'unknown-event', 'no-result', 'other', 'cancelled', 'host-restart'];
    for (const code of codes) expect(R.reasons[code], code).toBeTruthy();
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
});
