/** Правила флоу (7.2в): таблицы переходов целиком, следующий этап, счёт неудач и очередь. */

import { describe, expect, it } from 'vitest';
import {
  FlowRuleError, flowAttemptEnded, flowAttemptTransition, flowPartOrder, nextFlowPart, flowProposalTransition, flowRunTransition, flowStuck,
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
  ...(['resume', 'recovered'] as const).flatMap((type): FlowRunEvent[] => [{ type, open: null }, { type, open: 'limit' }]),
  { type: 'checks-passed' }, { type: 'criteria-changed' }, { type: 'accept' }, { type: 'return' },
  { type: 'stop' }, { type: 'stopped' },
];
const eventName = (event: FlowRunEvent): string =>
  ('reason' in event ? `${event.type}:${event.reason}` : 'open' in event && event.open ? `${event.type}:${event.open}` : event.type);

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
  const goOn = (from: string, event: string): void => {
    add(from, event, 'working');
    add(from, `${event}:limit`, 'waiting/limit');
  };
  for (const reason of FLOW_WAIT_REASONS) {
    goOn(`waiting/${reason}`, 'resume');
    for (const second of FLOW_WAIT_REASONS) add(`waiting/${reason}`, `wait:${second}`, `waiting/${reason}`);
  }
  for (const reason of FLOW_PAUSE_REASONS) for (const wait of FLOW_WAIT_REASONS) add(`paused/${reason}`, `wait:${wait}`, `paused/${reason}`);
  goOn('paused/interrupted', 'resume');
  goOn('paused/unknown', 'recovered');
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

  it('процесс нашёлся живым: запуск идёт дальше без выдуманного обрыва', () => {
    const paused = flowRunTransition({ state: 'working', reason: null }, { type: 'lose', reason: 'unknown' });
    expect(flowAttemptTransition(flowAttemptTransition('running', 'lose'), 'started')).toBe('running');
    expect(flowRunTransition(paused, { type: 'recovered', open: null })).toEqual({ state: 'working', reason: null });
  });

  it('два вопроса: первый ответ не продолжает запуск, второй продолжает', () => {
    let status = flowRunTransition({ state: 'working', reason: null }, { type: 'wait', reason: 'question' });
    status = flowRunTransition(status, { type: 'wait', reason: 'question' });
    status = flowRunTransition(status, { type: 'wait', reason: 'setup' });
    expect(status).toEqual({ state: 'waiting', reason: 'question' });
    status = flowRunTransition(status, { type: 'resume', open: 'question' });
    status = flowRunTransition(status, { type: 'resume', open: 'setup' });
    expect(status).toEqual({ state: 'waiting', reason: 'setup' });
    expect(flowRunTransition(status, { type: 'resume', open: null })).toEqual({ state: 'working', reason: null });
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

  it('после ответа на not-checked этап проверяется ещё раз на том же коде', () => {
    const unchecked = outcome('test', { verdicts: verdicts('pass', 'not-checked') });
    expect(step([developed, { ...unchecked, answered: true }])).toEqual(stage('test'));
    expect(step([developed, { ...unchecked, answered: true }, passed])).toEqual(stage('review'));
    expect(step([developed, { ...unchecked, answered: true }, unchecked])).toEqual({ kind: 'not-checked', criterionIds: ['b'] });
  });

  it('ревью без решения или с вердиктами поверх тестов — ошибка, а не повтор и не публикация', () => {
    expect(() => step([developed, passed, outcome('review')])).toThrow('must hand in a decision');
    expect(() => step([developed, passed, { ...approved, verdicts: verdicts('pass', 'fail') }])).toThrow('verdicts only when there is no test stage');
  });

  it('тесты добавили после ревью: проверяют они, затем новое ревью', () => {
    const judged = { ...approved, verdicts: verdicts('pass', 'not-checked') };
    expect(step([developed, judged])).toEqual(stage('test'));
    expect(step([developed, judged, passed])).toEqual(stage('review'));
    expect(step([developed, judged, passed, approved])).toEqual({ kind: 'publish', checked: true });
  });

  it('части разрабатывают по порядку, проверяют все вместе; возвратами они не считаются', () => {
    const parts = [{ id: 'c', after: ['a', 'b'] }, { id: 'a', after: [] }, { id: 'b', after: ['a'] }];
    expect(flowPartOrder(parts)?.map(({ id }) => id)).toEqual(['a', 'b', 'c']);
    expect(flowPartOrder([...parts, { id: 'd', after: ['e'] }])).toBeNull();
    expect(flowPartOrder([{ id: 'a', after: ['b'] }, { id: 'b', after: ['a'] }])).toBeNull();
    const failed = outcome('test', { verdicts: verdicts('pass', 'fail') });
    const rounds = [...Array.from({ length: 7 }, () => developed), ...Array.from({ length: 6 }, () => [failed, developed]).flat(), failed];
    expect(step(rounds.slice(0, -2))).toEqual(stage('develop'));
    expect(step(rounds)).toEqual({ kind: 'rework-limit', reworks: 6 });
  });

  it('вместе идут независимые части, не больше трёх; несошедшаяся ждёт остальных и делается одна', () => {
    const part = (id: string, ...after: string[]) => ({ id, title: id, criterionIds: [], after });
    const parts = [part('a'), part('b'), part('c', 'a'), part('d'), part('e')];
    const next = (made: string[], running: string[], redo: string[] = []) => nextFlowPart(parts, { made: new Set(made), running: new Set(running), redo: new Set(redo) })?.id;
    expect([next([], []), next([], ['a']), next([], ['a', 'b']), next([], ['a', 'b', 'd'])]).toEqual(['a', 'b', 'd', undefined]);
    expect(next(['a'], ['b'])).toBe('c');
    expect([next(['a'], ['c'], ['b']), next(['a', 'c'], [], ['b']), next(['a', 'c'], ['b'], ['b'])]).toEqual([undefined, 'b', undefined]);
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
    expect(step([developed, failed], { history })).toEqual({ kind: 'stuck', criterionIds: ['b'], review: false });
    const rounds = Array.from({ length: 7 }, () => [developed, failed]).flat();
    expect(step(rounds.slice(0, -2))).toEqual(stage('develop'));
    expect(step(rounds)).toEqual({ kind: 'rework-limit', reworks: 6 });
    expect(step(rounds, { reworkAllowances: 1 })).toEqual(stage('develop'));
    const twice = [...rounds, ...rounds.slice(0, -2)];
    expect(step(twice, { reworkAllowances: 1 })).toEqual({ kind: 'rework-limit', reworks: 12 });
  });
});

let n = 0;
/** Каждая неудача — на новой сдаче разработчика, если она не названа. */
function fail(criterionId: string, criteriaVersion = 1, handIn = `d-${++n}`): FlowFailEvent {
  return { type: 'check', criterionId, verdict: 'fail', criteriaVersion, handIn };
}
const pass: FlowFailEvent = { type: 'check', criterionId: 'a', verdict: 'pass', criteriaVersion: 1, handIn: 'd' };
const changes = (handIn = `d-${++n}`): FlowFailEvent => ({ type: 'review', verdict: 'changes', handIn });
const stuck = (history: FlowFailEvent[], criteria = CRITERIA) => flowStuck(criteria, history);
const free = { criterionIds: [], review: false };

describe('счёт неудач', () => {
  it('три подряд останавливают, «две, успех, две» — нет', () => {
    expect(stuck([fail('a'), fail('a'), fail('a')])).toEqual({ criterionIds: ['a'], review: false });
    expect(stuck([fail('a'), fail('a'), pass, fail('a'), fail('a')])).toEqual(free);
    expect(stuck([fail('a'), fail('a'), { type: 'check', criterionId: 'a', verdict: 'not-checked', criteriaVersion: 1, handIn: 'd' }, fail('a')]).criterionIds).toEqual(['a']);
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

  it('повторная проверка той же сдачи счёт не увеличивает', () => {
    // Человек трижды правил критерий a: b проверяли заново, но исправить его никто не пробовал.
    expect(stuck([fail('b', 1, 'x'), fail('b', 2, 'x'), fail('b', 3, 'x')])).toEqual(free);
    expect(stuck([fail('b', 1, 'x'), fail('b', 2, 'x'), fail('b', 2, 'y'), fail('b', 2, 'z')]).criterionIds).toEqual(['b']);
    expect(stuck([changes('x'), changes('x'), changes('x')])).toEqual(free);
  });

  it('у замечаний ревью свой счёт', () => {
    expect(stuck([changes(), changes(), changes()])).toEqual({ criterionIds: [], review: true });
    expect(stuck([changes(), changes(), { type: 'review', verdict: 'approved', handIn: 'd' }, changes()])).toEqual(free);
    expect(stuck([changes(), changes(), changes(), { type: 'answer', criterionId: 'review' }])).toEqual(free);
  });
});
