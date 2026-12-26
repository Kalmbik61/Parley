/** Задания этапов и разбор сдачи (7.4а). */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { FLOW_ROLE_DRAFTS, buildFlowBrief, parseFlowSubmission, type FlowBriefInput, type FlowSubmissionInput } from './flow-brief.js';
import { FLOW_ATTEMPT_STAGES } from './flow-store.js';

const input: FlowBriefInput = {
  stage: 'develop', taskId: 't-1', attemptId: 'a-7', criteriaVersion: 3, title: 'Keep report filters',
  request: 'Please keep the filters.', folder: '/copies/one', instructions: 'Be careful.',
  criteria: [{ id: 'c1', text: 'Filters survive a restart' }, { id: 'c2', text: 'Dates survive too' }],
};

describe('задание этапа', () => {
  it.each(FLOW_ATTEMPT_STAGES)('%s: роль, задача, критерии с номерами, папка, сдача и вопрос', (stage) => {
    const brief = buildFlowBrief({ ...input, stage });
    for (const part of ['Be careful.', 'Keep report filters', 'Please keep the filters.', '1. [c1] Filters survive a restart',
      '2. [c2] Dates survive too', '/copies/one', 'task_submit with taskId "t-1", attemptId "a-7", commandId "a-7", criteriaVersion 3',
      'task_ask with taskId "t-1", attemptId "a-7", commandId "a-7-q1"', 'language of their request']) expect(brief).toContain(part);
    expect(FLOW_ROLE_DRAFTS[stage]).not.toBe('');
  });

  it('разбор сам выбирает агентов: один вендор — не повод спрашивать', () => {
    expect(FLOW_ROLE_DRAFTS.parse).toContain('not a condition of the person');
    expect(FLOW_ROLE_DRAFTS.parse).toContain('or which agent to take: that is your decision');
  });

  it('проверяющему сказано не править код, запускать простые команды и писать «ожидали / получили»', () => {
    for (const stage of ['test', 'review'] as const) {
      expect(buildFlowBrief({ ...input, stage })).toContain('do not fix the code');
      expect(buildFlowBrief({ ...input, stage })).toContain('one simple command at a time');
      expect(FLOW_ROLE_DRAFTS[stage]).toContain('what you expected and what you got');
    }
    // Разбор большой задачи без этого начинал с цикла по файлам и сразу звал человека.
    expect(buildFlowBrief({ ...input, stage: 'parse' })).toContain('one simple command at a time');
    expect(buildFlowBrief({ ...input, stage: 'review' })).not.toContain('one entry in `checks`');
    expect(buildFlowBrief({ ...input, stage: 'review', judgesCriteria: true })).toContain('one entry in `checks`');
  });

  it('часть: что уже готово, что делают другие и с чем разошлась прежняя работа', () => {
    const part = { title: 'Store', criterionIds: ['c1'], number: 1, total: 3, done: ['Screen'] };
    const brief = buildFlowBrief({ ...input, part });
    for (const text of ['in 3 parts. You do part 1: Store.', 'It has to meet [c1].', 'Already in your folder: Screen.', 'Leave the rest to the others']) expect(brief).toContain(text);
    expect(brief).not.toContain('## Conflict');
    expect(buildFlowBrief({ ...input, unfinished: 'sha-0', part: { ...part, merged: ['Menu'] } })).toMatch(/not in your folder: Menu\.[^]*git diff sha-0\.\.\.HEAD/);
    const last = buildFlowBrief({ ...input, part: { ...part, done: ['Screen', 'Menu'], conflict: { sha: 'sha-1', files: ['a.ts', 'b.ts'] } } });
    expect(last).not.toContain('Leave the rest');
    expect(last).toContain('in: a.ts, b.ts.\nSee it with `git diff HEAD...sha-1`');
  });

  it('обсудить перед планом: разбор знает маршрут, участники — что решать не человеку, план — выводы', () => {
    expect(buildFlowBrief({ ...input, stage: 'parse' })).not.toContain('## Discussion before the plan');
    expect(buildFlowBrief({ ...input, stage: 'parse', discussBeforePlan: true })).toMatch(/the route is "analysis-change"[^]*"route": "analysis-change" \| "analysis"/);
    const talk = { speaker: 'one', remarks: [] };
    expect(buildFlowBrief({ ...input, stage: 'discuss', talk })).toContain('## The answer must cover');
    const said = buildFlowBrief({ ...input, stage: 'discuss', talk, discussBeforePlan: true });
    expect(said).toContain('## Criteria');
    expect(said).toContain('do not do it yourself');
    const findings = { answer: 'Keep them in the store', options: [{ title: 'Store', text: 'One place' }, { title: 'Address', text: 'Easy to share' }], disagreements: ['Dates'], unknown: ['The size'] };
    const plan = buildFlowBrief({ ...input, stage: 'plan', findings });
    for (const text of ['Keep them in the store', '- Store: One place\n- Address: Easy to share', '- Dates', '- The size']) expect(plan).toContain(text);
    expect(buildFlowBrief({ ...input, stage: 'plan' })).not.toContain('## Findings');
  });

  it('замечания, подсказка и список агентов — только когда есть', () => {
    const plain = buildFlowBrief(input);
    expect(plain).not.toContain('## Fix these');
    expect(plain).not.toContain('## Hint');
    const full = buildFlowBrief({ ...input, remarks: ['dates are lost'], hint: 'look at storage', agents: [
      { id: 'dev', name: 'Developer', vendor: 'Acme', description: 'writes code', unavailable: null },
      { id: 'tester', name: 'tester', vendor: 'Other', description: 'checks', unavailable: 'Sign in first' },
    ] });
    for (const part of ['- dates are lost', 'look at storage', '- dev ("Developer", vendor Acme): writes code', '- tester (vendor Other, NOT AVAILABLE: Sign in first): checks']) expect(full).toContain(part);
  });

  it('имён вендоров в файле нет', () => {
    const source = readFileSync(new URL('./flow-brief.ts', import.meta.url), 'utf8');
    expect(source).not.toMatch(/claude|codex|qwen|kimi|grok|opencode|\bglm\b|openai|anthropic|gemini/i);
  });
});

const STAGE = { stage: 'develop', agent: 'developer', spares: [], why: 'writes code', namedByHuman: false };
const PROPOSAL = { title: 'Keep report filters', route: 'change', criteria: [{ text: 'Filters survive', author: 'human' }], stages: [STAGE] };
const parse = (patch: Partial<FlowSubmissionInput>) => parseFlowSubmission({ stage: 'parse', criteria: ['c1', 'c2'], ...patch });
const errorsOf = (patch: Partial<FlowSubmissionInput>): string[] => {
  const result = parse(patch);
  return result.ok ? [] : result.errors;
};

describe('разбор сдачи', () => {
  it('верное предложение проходит как есть', () => {
    expect(parse({ output: PROPOSAL })).toEqual({ ok: true, output: PROPOSAL, checks: [] });
  });

  it('длинное название, лишнее поле и пропущенные части дают список всех ошибок', () => {
    const errors = errorsOf({ output: { ...PROPOSAL, title: 'x'.repeat(61), extra: 1, criteria: [], stages: [{ ...STAGE, stage: 'test', agent: '' }, { ...STAGE, stage: 'test' }] } });
    expect(errors).toEqual([
      'output has an unknown field "extra".',
      'output.title is longer than 60 characters.',
      'output.criteria must not be empty.',
      'output.stages[0].agent must be a non-empty string.',
      'output.stages[1].stage is listed twice.',
      'output.stages must include "develop".',
    ]);
    expect(errorsOf({ output: { ...PROPOSAL, title: '😀'.repeat(60) } })).toEqual([]);
    expect(errorsOf({})).toEqual(['output must be an object.']);
  });

  it('пропущенный, чужой и повторный вердикт; fail без «получили», not-checked без причины', () => {
    const checks = [{ criterionId: 'c1', verdict: 'fail', expected: 'a' }, { criterionId: 'c1', verdict: 'pass' }, { criterionId: 'zz', verdict: 'not-checked' }];
    expect(errorsOf({ stage: 'test', judgesCriteria: true, checks })).toEqual([
      'checks[0].actual is required for "fail".',
      'checks[1].criterionId "c1" has two verdicts.',
      'checks[2].criterionId is not a criterion of this task.',
      'checks[2].reason is required for "not-checked".',
      'checks has no verdict for criterion "c2".',
    ]);
    expect(errorsOf({ stage: 'test', judgesCriteria: true })).toHaveLength(2);
    // Тестам флаг не нужен: забытый `judgesCriteria` не пропускает неполную проверку.
    expect(errorsOf({ stage: 'test' })).toEqual(['checks has no verdict for criterion "c1".', 'checks has no verdict for criterion "c2".']);
    expect(errorsOf({ stage: 'test', checks: [{ criterionId: 'c1', verdict: 'pass' }] })).toEqual(['checks has no verdict for criterion "c2".']);
    expect(parse({ stage: 'test', judgesCriteria: true, checks: [{ criterionId: 'c1', verdict: 'pass' }, { criterionId: 'c2', verdict: 'not-checked', reason: 'no device' }] }).ok).toBe(true);
  });

  it('ревью: замечания обязательны при changes; разработчик не присылает ни вердиктов, ни output', () => {
    expect(parse({ stage: 'review', output: { verdict: 'approved', notes: [] } }).ok).toBe(true);
    expect(errorsOf({ stage: 'review', output: { verdict: 'changes', notes: [] } })).toEqual(['output.notes must not be empty when the verdict is "changes".']);
    expect(errorsOf({ stage: 'review', judgesCriteria: true, output: { verdict: 'approved', notes: [] } })).toHaveLength(2);
    // Тесты прошли, а ревьюер прислал fail: сдача отклонена, а не опубликована молча.
    expect(errorsOf({ stage: 'review', output: { verdict: 'approved', notes: [] }, checks: [{ criterionId: 'c1', verdict: 'fail', expected: 'a', actual: 'b' }] }))
      .toEqual([expect.stringContaining('the review takes no checks')]);
    expect(errorsOf({ stage: 'review' })).toEqual(['output must be an object.']);
    expect(errorsOf({ stage: 'develop', output: {}, checks: [] })).toEqual(['Stage "develop" takes no output.', 'Stage "develop" takes no checks.']);
    expect(parse({ stage: 'develop' })).toEqual({ ok: true, output: null, checks: [] });
  });
});

it('роль агента видна в списке для разбора вместе с подсказкой; без ролей подсказки нет (2.2б)', () => {
  const one = { id: 'dev', name: 'dev', vendor: 'Acme', description: 'writes code', unavailable: null };
  const parse = buildFlowBrief({ ...input, stage: 'parse', agents: [{ ...one, role: 'builder' }] });
  expect(parse).toContain('- dev (vendor Acme, role builder): writes code');
  expect(parse).toContain('it is only a hint');
  expect(buildFlowBrief({ ...input, stage: 'parse', agents: [one] })).not.toContain('it is only a hint');
});
