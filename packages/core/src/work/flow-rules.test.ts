/** Правила флоу (7.2в): таблицы переходов целиком, следующий этап, счёт неудач и очередь. */

import { describe, expect, it } from 'vitest';
import {
  FlowRuleError, flowAttemptEnded, flowAttemptTransition, flowProposalTransition, flowRunTransition, flowStuck, nextFlowLaunch,
  nextFlowStep, type FlowAttemptEvent, type FlowFailEvent, type FlowOutcome, type FlowProposalEvent, type FlowRunEvent,
  type FlowRunStatus, type FlowStepInput,
} from './flow-rules.js';
import {
  FLOW_ATTEMPT_STATES, FLOW_PAUSE_REASONS, FLOW_PROPOSAL_STATES, FLOW_WAIT_REASONS, type FlowVerdict,
} from './flow-store.js';

const name = (status: FlowRunStatus): string => (status.reason === null ? status.state : `${status.state}/${status.reason}`);

const STATUSES: FlowRunStatus[] = [
  { state: 'working', reason: null },
  ...FLOW_WAIT_REASONS.map((reason): FlowRunStatus => ({ state: 'waiting', reason })),
  ...FLOW_PAUSE_REASONS.map((reason): FlowRunStatus => ({ state: 'paused', reason })),
  { state: 'stopping', reason: null }, { state: 'review', reason: null }, { state: 'released', reason: null },
];
const EVENTS: FlowRunEvent[] = [
  ...FLOW_WAIT_REASONS.map((reason): FlowRunEvent => ({ type: 'wait', reason })),
  ...FLOW_PAUSE_REASONS.map((reason): FlowRunEvent => ({ type: 'lose', reason })),
  { type: 'resume' }, { type: 'checks-passed' }, { type: 'criteria-changed' }, { type: 'accept' }, { type: 'return' },
  { type: 'stop' }, { type: 'stopped' },
];
const eventName = (event: FlowRunEvent): string => ('reason' in event ? `${event.type}:${event.reason}` : event.type);

/** Все разрешённые переходы; остальные сочетания — отказ. */
function allowedRun(): Map<string, string> {
  const map = new Map<string, string>();
  const add = (from: string, event: string, to: string): void => void map.set(`${from} ${event}`, to);
  for (const reason of FLOW_WAIT_REASONS) add('working', `wait:${reason}`, `waiting/${reason}`);
  const open = ['working', ...FLOW_WAIT_REASONS.map((r) => `waiting/${r}`), ...FLOW_PAUSE_REASONS.map((r) => `paused/${r}`)];
  for (const from of open) {
    for (const reason of FLOW_PAUSE_REASONS) add(from, `lose:${reason}`, `paused/${reason}`);
    add(from, 'criteria-changed', from);
    add(from, 'stop', 'stopping');
  }
  for (const reason of FLOW_WAIT_REASONS) add(`waiting/${reason}`, 'resume', 'working');
  add('paused/interrupted', 'resume', 'working');
  add('working', 'checks-passed', 'review');
  for (const reason of FLOW_PAUSE_REASONS) add('stopping', `lose:${reason}`, 'stopping');
  add('stopping', 'stopped', 'released');
  add('review', 'accept', 'released');
  add('review', 'return', 'working');
  add('review', 'criteria-changed', 'working');
  add('review', 'stop', 'stopping');
  return map;
}

describe('переходы', () => {
  it('запуск: таблица «состояние × событие» целиком', () => {
    const allowed = allowedRun();
    for (const status of STATUSES) {
      for (const event of EVENTS) {
        const to = allowed.get(`${name(status)} ${eventName(event)}`);
        const label = `${name(status)} × ${eventName(event)}`;
        if (to === undefined) expect(() => flowRunTransition(status, event), label).toThrow(FlowRuleError);
        else expect(name(flowRunTransition(status, event)), label).toBe(to);
      }
    }
    expect(() => flowRunTransition({ state: 'bogus', reason: null } as never, { type: 'stop' })).toThrow(FlowRuleError);
    expect(() => flowRunTransition(STATUSES[0]!, { type: 'bogus' } as never)).toThrow(FlowRuleError);
  });

  it('попытка: таблица целиком, место отдают только доказанные концы', () => {
    const events: FlowAttemptEvent[] = ['start', 'started', 'submit', 'finish', 'give-up', 'refuse', 'lose', 'die', 'continue', 'cancel'];
    const allowed: Record<string, string> = {
      'reserved start': 'starting', 'reserved refuse': 'refused', 'reserved cancel': 'cancelled',
      'starting started': 'running', 'starting submit': 'submitted', 'starting refuse': 'refused', 'starting lose': 'unknown',
      'starting die': 'interrupted', 'starting cancel': 'cancelled',
      'running submit': 'submitted', 'running give-up': 'not-submitted', 'running lose': 'unknown', 'running die': 'interrupted',
      'running cancel': 'cancelled',
      'submitted finish': 'finished', 'submitted lose': 'unknown', 'submitted cancel': 'cancelled',
      'not-submitted continue': 'starting', 'not-submitted cancel': 'cancelled',
      'interrupted continue': 'starting', 'interrupted cancel': 'cancelled',
      'unknown started': 'running', 'unknown submit': 'submitted', 'unknown die': 'interrupted',
    };
    for (const state of FLOW_ATTEMPT_STATES) {
      for (const event of events) {
        const to = allowed[`${state} ${event}`];
        if (to === undefined) expect(() => flowAttemptTransition(state, event), `${state} × ${event}`).toThrow(FlowRuleError);
        else expect(flowAttemptTransition(state, event), `${state} × ${event}`).toBe(to);
      }
    }
    expect(FLOW_ATTEMPT_STATES.filter(flowAttemptEnded)).toEqual(['finished', 'cancelled', 'refused']);
  });

  it('предложение: таблица целиком, поздний разбор после отказа ничего не меняет', () => {
    const events: FlowProposalEvent[] = ['parse', 'parsed', 'parse-failed', 'edit', 'start', 'dismiss'];
    const allowed: Record<string, string> = {
      'none parse': 'parsing',
      'parsing parsed': 'ready', 'parsing parse-failed': 'failed', 'parsing dismiss': 'dismissed',
      'ready edit': 'ready', 'ready start': 'ready', 'ready parse': 'parsing', 'ready dismiss': 'dismissed',
      'failed parse': 'parsing', 'failed dismiss': 'dismissed',
      'dismissed parse': 'parsing',
    };
    for (const state of ['none', ...FLOW_PROPOSAL_STATES] as const) {
      for (const event of events) {
        const to = allowed[`${state} ${event}`];
        if (to === undefined) expect(() => flowProposalTransition(state, event), `${state} × ${event}`).toThrow(FlowRuleError);
        else expect(flowProposalTransition(state, event), `${state} × ${event}`).toBe(to);
      }
    }
  });
});

const CRITERIA = [{ id: 'a', sinceVersion: 1 }, { id: 'b', sinceVersion: 1 }];
const outcome = (stage: FlowOutcome['stage'], extra: Partial<FlowOutcome> = {}): FlowOutcome =>
  ({ stage, codeSha: 'sha', criteriaVersion: 1, verdicts: [], ...extra });
const verdicts = (a: FlowVerdict, b: FlowVerdict) => [{ criterionId: 'a', verdict: a }, { criterionId: 'b', verdict: b }];
const developed = outcome('develop');
const passed = outcome('test', { verdicts: verdicts('pass', 'pass') });
const approved = outcome('review', { review: 'approved' });
const step = (outcomes: FlowOutcome[], extra: Partial<FlowStepInput> = {}) => nextFlowStep({
  stages: ['develop', 'test', 'review'], criteria: CRITERIA, criteriaVersion: 1, headSha: 'sha', outcomes, history: [], ...extra,
});
const stage = (value: string) => ({ kind: 'stage', stage: value });

describe('следующий этап', () => {
  it('разработка → тесты → ревью → ветка', () => {
    expect(step([])).toEqual(stage('develop'));
    expect(step([developed])).toEqual(stage('test'));
    expect(step([developed, passed])).toEqual(stage('review'));
    expect(step([developed, passed, approved])).toEqual({ kind: 'publish', checked: true });
  });

  it('провал тестов или замечания — разработка, затем все проверки заново даже при том же SHA', () => {
    expect(step([developed, outcome('test', { verdicts: verdicts('pass', 'fail') })])).toEqual(stage('develop'));
    expect(step([developed, passed, outcome('review', { review: 'changes' })])).toEqual(stage('develop'));
    expect(step([developed, passed, approved, developed])).toEqual(stage('test'));
  });

  it('вердикт другого SHA или версии условий не засчитан', () => {
    expect(step([developed, passed], { headSha: 'other' })).toEqual(stage('test'));
    expect(step([developed, passed, approved], { criteriaVersion: 2 })).toEqual(stage('test'));
  });

  it('not-checked и пропущенный вердикт при тестах — вопрос человеку', () => {
    expect(step([developed, outcome('test', { verdicts: verdicts('pass', 'not-checked') })])).toEqual({ kind: 'not-checked', criterionIds: ['b'] });
    expect(step([developed, outcome('test')])).toEqual({ kind: 'not-checked', criterionIds: ['a', 'b'] });
  });

  it('без тестов критерии проверяет ревьюер; без ревью хватает тестов; без обоих — «not checked»', () => {
    const noTests = { stages: ['develop', 'review'] as const };
    expect(step([developed], noTests)).toEqual(stage('review'));
    expect(step([developed, approved], noTests)).toEqual({ kind: 'not-checked', criterionIds: ['a', 'b'] });
    expect(step([developed, outcome('review', { review: 'approved', verdicts: verdicts('pass', 'fail') })], noTests)).toEqual(stage('develop'));
    expect(step([developed, outcome('review', { review: 'approved', verdicts: verdicts('pass', 'pass') })], noTests)).toEqual({ kind: 'publish', checked: true });
    expect(step([developed, passed], { stages: ['develop', 'test'] })).toEqual({ kind: 'publish', checked: true });
    expect(step([developed], { stages: ['develop'] })).toEqual({ kind: 'publish', checked: false });
  });

  it('третья неудача подряд и шестой возврат в круге зовут человека', () => {
    const failed = outcome('test', { verdicts: verdicts('pass', 'fail') });
    const history: FlowFailEvent[] = [fail('b'), fail('b'), fail('b')];
    expect(step([developed, failed], { history })).toEqual({ kind: 'stuck', criterionIds: ['b'], review: false, reworks: 0 });
    const rounds = Array.from({ length: 7 }, () => [developed, failed]).flat();
    expect(step(rounds.slice(0, -2))).toEqual(stage('develop'));
    expect(step(rounds)).toEqual({ kind: 'stuck', criterionIds: [], review: false, reworks: 6 });
    expect(step(rounds, { reworkAllowances: 1 })).toEqual(stage('develop'));
  });
});

function fail(criterionId: string, criteriaVersion = 1): FlowFailEvent {
  return { type: 'check', criterionId, verdict: 'fail', criteriaVersion };
}
const pass: FlowFailEvent = { type: 'check', criterionId: 'a', verdict: 'pass', criteriaVersion: 1 };
const changes: FlowFailEvent = { type: 'review', verdict: 'changes' };
const stuck = (history: FlowFailEvent[], criteria = CRITERIA) => flowStuck(criteria, history);
const free = { criterionIds: [], review: false };

describe('счёт неудач', () => {
  it('три подряд останавливают, «две, успех, две» — нет', () => {
    expect(stuck([fail('a'), fail('a'), fail('a')])).toEqual({ criterionIds: ['a'], review: false });
    expect(stuck([fail('a'), fail('a'), pass, fail('a'), fail('a')])).toEqual(free);
    expect(stuck([fail('a'), fail('a'), { type: 'check', criterionId: 'a', verdict: 'not-checked', criteriaVersion: 1 }, fail('a')]).criterionIds).toEqual(['a']);
    expect(stuck([fail('a'), fail('b'), fail('a'), fail('b')])).toEqual(free);
  });

  it('правка текста критерия, ответ человека и Return обнуляют; убранный критерий не считается', () => {
    const edited = [{ id: 'a', sinceVersion: 3 }];
    expect(stuck([fail('a', 1), fail('a', 2), fail('a', 3)], edited)).toEqual(free);
    expect(stuck([fail('a', 3), fail('a', 3), fail('a', 4)], edited).criterionIds).toEqual(['a']);
    expect(stuck([fail('a'), fail('a'), fail('a'), { type: 'answer', criterionId: 'a' }])).toEqual(free);
    expect(stuck([fail('a'), fail('a'), { type: 'return' }, fail('a')])).toEqual(free);
    expect(stuck([fail('gone'), fail('gone'), fail('gone')])).toEqual(free);
  });

  it('у замечаний ревью свой счёт', () => {
    expect(stuck([changes, changes, changes])).toEqual({ criterionIds: [], review: true });
    expect(stuck([changes, changes, { type: 'review', verdict: 'approved' }, changes])).toEqual(free);
    expect(stuck([changes, changes, changes, { type: 'answer', criterionId: 'review' }])).toEqual(free);
  });
});

describe('очередь проекта', () => {
  const working: FlowRunStatus = { state: 'working', reason: null };
  const item = (runId: string, queueSeq: number, launch: 'ready' | 'preparing' | 'none', status = working) => ({ runId, queueSeq, launch, status });

  it('по порядку Start: пока ранний готовит копию, поздний ждёт', () => {
    expect(nextFlowLaunch([item('b', 2, 'ready'), item('a', 1, 'ready')])).toBe('a');
    expect(nextFlowLaunch([item('a', 1, 'preparing'), item('b', 2, 'ready')])).toBeNull();
    expect(nextFlowLaunch([])).toBeNull();
  });

  it('ждущий человека, лимит или паузу никого не держит', () => {
    const waiting: FlowRunStatus = { state: 'waiting', reason: 'limit' };
    const paused: FlowRunStatus = { state: 'paused', reason: 'unknown' };
    expect(nextFlowLaunch([item('a', 1, 'ready', waiting), item('b', 2, 'preparing', paused), item('c', 3, 'none'), item('d', 4, 'ready')])).toBe('d');
  });
});
