/** Редьюсер ленты на коротких синтетических потоках хуков. */

import { describe, expect, it } from 'vitest';
import { isHookNoise } from './noise.js';
import { applyCodexHookEvent } from './codex/apply-codex-hook.js';
import {
  applyDecision,
  applyHookEvent,
  closeFeedTurn,
  emptyFeedState,
  newTool,
  settleCards,
  toolResponseOf,
} from './reduce.js';
import type {
  FeedAgent,
  FeedDecision,
  FeedImageRef,
  FeedItem,
  FeedNotice,
  FeedPermissionCard,
  FeedPlanCard,
  FeedQuestionCard,
  FeedState,
  FeedText,
  FeedTool,
} from './types.js';
import {
  FEED_AGENT_CHILDREN,
  FEED_AGENT_TEXT_LIMIT,
  FEED_CHILD_INPUT_LIMIT,
  FEED_CHILD_RESULT_LIMIT,
  FEED_IMAGES_PER_CALL,
  FEED_INPUT_LIMIT,
  FEED_PATCH_LINES,
  FEED_RESULT_LIMIT,
  FEED_TEXT_LIMIT,
} from './types.js';

interface FixtureLine {
  t: number;
  ev?: Record<string, unknown>;
  decisionFor?: string;
  decision?: { hookSpecificOutput: Record<string, unknown> };
}

/** Небольшие потоки под проверяемые ветки, написанные вручную. */
function lines(scenario: string): FixtureLine[] {
  const ev = (hook_event_name: string, extra: Record<string, unknown> = {}) => ({ hook_event_name, ...extra });
  const prompt = (text = 'go') => ev('UserPromptSubmit', { prompt: text });
  const stop = (text = 'done') => ev('Stop', { last_assistant_message: text });
  const display = (message_id: string, index: number, delta: string, final = false) =>
    ev('MessageDisplay', { message_id, index, delta, final });
  const tool = (hook: string, id: string, name: string, input: Record<string, unknown>, extra = {}) =>
    ev(hook, { tool_use_id: id, tool_name: name, tool_input: input, ...extra });
  const permission = (input: Record<string, unknown>) => ev('PermissionRequest', {
    tool_name: 'Bash', tool_input: input, permission_suggestions: [{ type: 'rule' }, { type: 'mode' }],
  });
  const decision = (behavior: string, message?: string): FixtureLine => ({
    t: 0, decisionFor: 'PermissionRequest', decision: { hookSpecificOutput: {
      decision: { behavior, ...(message === undefined ? {} : { message }) },
    } },
  });
  const questions = (question: string, labels: string[]) => ({ questions: [{
    question, header: 'Pick', options: labels.map((label) => ({ label, description: label })), multiSelect: false,
  }] });
  const plan = { plan: '1. Create a file.\n2. Write hi.\n', planFilePath: '/home/dev/plan.md' };
  const write = { file_path: '/work/project/notes.txt', content: 'alpha\nbeta\n' };
  const edit = { file_path: write.file_path, old_string: 'beta', new_string: 'gamma' };
  const patch = [{ oldStart: 1, oldLines: 2, newStart: 1, newLines: 2, lines: [' alpha', '-beta', '+gamma'] }];
  const agent = { description: 'List project files', prompt: 'List files', subagent_type: 'Explore', run_in_background: true };
  const child = { agent_id: 'agent-1', agent_type: 'Explore' };
  let events: (Record<string, unknown> | FixtureLine)[];
  switch (scenario) {
    case 'stream':
      events = [ev('SessionStart', { source: 'startup' }), prompt(),
        ...['one\n', 'two\n', 'three\n', 'four'].map((s, i) => display('msg-1', i, s, i === 3)),
        stop('one\ntwo\nthree\nfour'), ev('SessionEnd', { reason: 'exit' })];
      break;
    case 'permissions':
      events = [prompt(),
        tool('PreToolUse', 'call-1', 'Bash', { command: 'touch a.txt' }), permission({ command: 'touch a.txt' }),
        tool('PostToolUse', 'call-1', 'Bash', { command: 'touch a.txt' }, { tool_response: 'ok' }), stop(),
        prompt(), tool('PreToolUse', 'call-2', 'Bash', { command: 'touch b.txt' }), permission({ command: 'touch b.txt' }),
        prompt(), tool('PreToolUse', 'call-3', 'Bash', { command: 'touch c.txt' }), permission({ command: 'touch c.txt' }),
        tool('PostToolUse', 'call-3', 'Bash', { command: 'touch c.txt' }, { tool_response: 'ok' }), stop(),
        prompt(), tool('PreToolUse', 'call-4', 'Bash', { command: 'touch d.txt' }), permission({ command: 'touch d.txt' }),
        ev('Notification', { notification_type: 'permission_prompt' }),
        tool('PostToolUse', 'call-4', 'Bash', { command: 'touch d.txt' }, { tool_response: 'ok' }), stop(),
        display('msg-late', 0, 'done', true)];
      break;
    case 'decisions':
      events = [prompt(), ...['allow', 'deny', 'allow'].flatMap((behavior, i) => {
        const input = { command: `touch file-${i}.txt` };
        return [tool('PreToolUse', `call-${i}`, 'Bash', input), permission(input),
          decision(behavior, behavior === 'deny' ? 'Command declined.' : undefined),
          ...(behavior === 'deny' ? [] : [tool('PostToolUse', `call-${i}`, 'Bash', input, { tool_response: 'ok' })])];
      }), stop()];
      break;
    case 'modes':
      events = [prompt(), display('msg-ordered', 0, '1\n'), display('msg-ordered', 2, '3', true),
        prompt('queued prompt'), display('msg-ordered', 1, '2\n'), stop('1\n2\n3'),
        prompt(), stop('queued'), ev('SubagentStop', { agent_type: '' }), ev('PostModelSwitch', { source: 'auto' }),
        ev('SessionEnd', { reason: 'clear' }), ev('SessionStart', { source: 'clear' })];
      break;
    case 'questions': {
      const color = questions('Which color?', ['Red', 'Blue']);
      const fruit = questions('Which fruit?', ['Apple', 'Pear']);
      events = [prompt(), tool('PreToolUse', 'q1', 'AskUserQuestion', color),
        tool('PostToolUse', 'q1', 'AskUserQuestion', color, { tool_response: { answers: { 'Which color?': 'Blue' } } }),
        tool('PreToolUse', 'q2', 'AskUserQuestion', fruit),
        { t: 0, decisionFor: 'PreToolUse', decision: { hookSpecificOutput: { updatedInput: { answers: { 'Which fruit?': 'Pear' } } } } },
        tool('PostToolUse', 'q2', 'AskUserQuestion', fruit, { tool_response: { answers: { 'Which fruit?': 'Pear' } } }),
        tool('PreToolUse', 'plan-1', 'ExitPlanMode', plan), ev('PermissionRequest', { tool_name: 'ExitPlanMode', tool_input: plan }),
        tool('PostToolUse', 'plan-1', 'ExitPlanMode', plan, { tool_response: {} }), stop()];
      break;
    }
    case 'write':
      events = [prompt(), tool('PreToolUse', 'write-1', 'Write', write),
        tool('PostToolUse', 'write-1', 'Write', write, { tool_response: { filePath: write.file_path } }),
        tool('PreToolUse', 'edit-1', 'Edit', edit),
        tool('PostToolUse', 'edit-1', 'Edit', edit, { tool_response: { structuredPatch: patch } }), stop(), display('msg-late', 0, 'done', true)];
      break;
    case 'agents':
      events = [prompt(), tool('PreToolUse', 'agent-call', 'Agent', agent),
        tool('PostToolUse', 'agent-call', 'Agent', agent, { tool_response: { agentId: 'agent-1', isAsync: true, resolvedModel: 'haiku' } }),
        ev('SubagentStart', child), tool('PreToolUse', 'child-call', 'Bash', { command: 'ls' }, child),
        tool('PostToolUse', 'child-call', 'Bash', { command: 'ls' }, { ...child, tool_response: 'file.txt' }),
        ev('SubagentStop', { ...child, agent_transcript_path: '/home/dev/sess-1/subagents/agent-agent-1.jsonl', last_assistant_message: 'Found file.txt' }),
        prompt('<task-notification><task-id>agent-1</task-id><tool-use-id>agent-call</tool-use-id><status>completed</status><summary>Files listed</summary><result>Found file.txt</result></task-notification>'),
        stop('done'), display('msg-late', 0, 'done', true)];
      break;
    default: throw new Error(`Unknown scenario: ${scenario}`);
  }
  return events.map((event, i) => 'decisionFor' in event
    ? { ...event, t: Date.parse('2030-01-01T00:00:00.000Z') + i * 1000 } as FixtureLine
    : { t: Date.parse('2030-01-01T00:00:00.000Z') + i * 1000, ev: event as Record<string, unknown> });
}

const iso = (t: number): string => new Date(t).toISOString();

/** Синтетический ответ хуку → решение окна для последней ждущей карточки нужного вида. */
function decisionOf(line: FixtureLine): { kind: FeedDecision['kind']; decision: FeedDecision } {
  const out = line.decision?.hookSpecificOutput ?? {};
  if (line.decisionFor === 'PermissionRequest') {
    const decision = out['decision'] as { behavior: 'allow' | 'deny'; message?: string };
    const result: FeedDecision = { kind: 'permission', behavior: decision.behavior };
    if (decision.message !== undefined) result.message = decision.message;
    return { kind: 'permission', decision: result };
  }
  const input = out['updatedInput'] as { answers: Record<string, string> };
  return { kind: 'question', decision: { kind: 'question', answers: input.answers } };
}

interface Replay {
  state: FeedState;
  /** Состояние сразу после события с этим индексом строки фикстуры. */
  snapshots: FeedState[];
  applied: boolean[];
}

/**
 * Прогон синтетического потока через редьюсер. Без `filter` — полный поток, как его шлют HTTP-хуки; `filter`
 * отбрасывает события — так проверяется прочность к неполному потоку.
 */
function replay(
  probe: string,
  filter: (ev: Record<string, unknown>) => boolean = () => true,
): Replay {
  let state = emptyFeedState();
  const snapshots: FeedState[] = [];
  const applied: boolean[] = [];
  for (const line of lines(probe)) {
    if (line.ev !== undefined) {
      if (filter(line.ev)) state = applyHookEvent(state, line.ev, iso(line.t)).state;
    } else if (line.decisionFor !== undefined) {
      const { kind, decision } = decisionOf(line);
      const card = [...state.items]
        .reverse()
        .find((item) => item.kind === kind && 'state' in item && item.state === 'pending');
      const result = applyDecision(state, card?.id ?? 'none', decision, iso(line.t));
      applied.push(result.applied);
      state = result.state;
    }
    snapshots.push(state);
  }
  return { state, snapshots, applied };
}

const ofKind = <K extends FeedItem['kind']>(
  items: readonly FeedItem[],
  kind: K,
): Extract<FeedItem, { kind: K }>[] =>
  items.filter((item): item is Extract<FeedItem, { kind: K }> => item.kind === kind);

/** Режим прочности: `PreToolUse` дошёл только для вопроса и плана, вызовы заводит `PostToolUse`. */
const sparse = (ev: Record<string, unknown>): boolean =>
  ev['hook_event_name'] !== 'PreToolUse' ||
  ev['tool_name'] === 'AskUserQuestion' ||
  ev['tool_name'] === 'ExitPlanMode';

describe('applyHookEvent на синтетических потоках', () => {
  it('ход — один промпт, один текст из 4 строк и конец хода', () => {
    const { state } = replay('stream');
    const prompts = ofKind(state.items, 'prompt');
    const texts = ofKind(state.items, 'text');

    expect(prompts).toHaveLength(1);
    expect(texts).toHaveLength(1);
    expect(texts[0]?.text.trimEnd().split('\n')).toHaveLength(4);
    expect(texts[0]?.streaming).toBe(false);
    expect(ofKind(state.items, 'turn')).toHaveLength(1);
    expect(state.items.map((item) => item.kind)).toEqual([
      'notice',
      'prompt',
      'text',
      'turn',
      'notice',
    ]);
  });

  it('текст растёт порциями и до последней порции остаётся streaming', () => {
    const all = lines('stream');
    const third = all.findIndex(
      (line) => line.ev?.['hook_event_name'] === 'MessageDisplay' && line.ev['index'] === 2,
    );
    const { snapshots } = replay('stream');
    const growing = ofKind(snapshots[third]?.items ?? [], 'text')[0];

    expect(growing?.streaming).toBe(true);
    expect(growing?.text.trimEnd().split('\n')).toHaveLength(3);
  });

  it('порция с final раньше предыдущей — текст собирается по index', () => {
    const { state } = replay('modes');
    const text = ofKind(state.items, 'text').find(
      (item) => item.messageId === 'msg-ordered',
    );

    expect(text?.text).toBe(Array.from({ length: 3 }, (_, i) => String(i + 1)).join('\n'));
    expect(text?.streaming).toBe(false);
    expect(state.streams).toEqual({});
  });

  it('вызов с карточкой разрешения, после PostToolUse карточка — elsewhere', () => {
    const all = lines('permissions');
    const post = all.findIndex((line) => line.ev?.['hook_event_name'] === 'PostToolUse');
    const { snapshots, state } = replay('permissions');

    const pending = ofKind(snapshots[post - 1]?.items ?? [], 'permission')[0];
    expect(pending?.state).toBe('pending');
    expect(pending?.toolName).toBe('Bash');
    expect(pending?.toolInput['command']).toBe('touch a.txt');
    expect(pending?.suggestions).toHaveLength(2);

    const tool = ofKind(state.items, 'tool')[0];
    const card = ofKind(state.items, 'permission')[0];
    expect(tool?.status).toBe('done');
    expect(card?.toolUseId).toBe(tool?.toolUseId);
    expect(card?.state).toBe('elsewhere');
  });

  it('отказ Esc в терминале — следующий промпт снимает карточку, вызов отклонён', () => {
    const { state } = replay('permissions');
    const tool = ofKind(state.items, 'tool').find(
      (item) => item.input['command'] === 'touch b.txt',
    );
    const card = ofKind(state.items, 'permission').find(
      (item) => item.toolUseId === tool?.toolUseId,
    );

    expect(tool?.status).toBe('rejected');
    expect(card?.state).toBe('elsewhere');
  });

  it('Notification permission_prompt помечает ждущую карточку', () => {
    const { state } = replay('permissions');
    const card = ofKind(state.items, 'permission').find(
      (item) => item.toolInput['command'] === 'touch d.txt',
    );

    expect(card?.notified).toBe(true);
  });

  it('решения окна — allowed и denied, отказ отклоняет вызов', () => {
    const { state, applied } = replay('decisions');
    const cards = ofKind(state.items, 'permission');

    expect(applied).toEqual([true, true, true]);
    expect(cards.map((card) => card.state)).toEqual(['allowed', 'denied', 'allowed']);
    expect(cards[1]?.message).toBe(
      'Command declined.',
    );
    const denied = ofKind(state.items, 'tool').find(
      (item) => item.toolUseId === cards[1]?.toolUseId,
    );
    expect(denied?.status).toBe('rejected');
    // Решение окна PostToolUse не переписывает.
    expect(ofKind(state.items, 'tool')[0]?.status).toBe('done');
  });

  it('вопрос, отвеченный в терминале, — elsewhere с ответом; отвеченный окном — answered', () => {
    const { state, applied } = replay('questions');
    const questions = ofKind(state.items, 'question');

    expect(applied).toEqual([true]);
    expect(questions).toHaveLength(2);
    expect(questions[0]?.questions[0]?.question).toBe('Which color?');
    expect(questions[0]?.questions[0]?.options.map((option) => option.label)).toEqual([
      'Red',
      'Blue',
    ]);
    expect(questions[0]?.state).toBe('elsewhere');
    expect(questions[0]?.answers).toEqual({ 'Which color?': 'Blue' });
    expect(questions[1]?.state).toBe('answered');
    expect(questions[1]?.answers).toEqual({ 'Which fruit?': 'Pear' });
    // Вопрос — своей карточкой, второй карточки разрешения на тот же вызов нет.
    expect(ofKind(state.items, 'permission')).toHaveLength(0);
  });

  it('план — карточка с текстом плана', () => {
    const { state } = replay('questions');
    const plans = ofKind(state.items, 'plan');

    expect(plans).toHaveLength(1);
    expect(plans[0]?.plan).toBe(
      '1. Create a file.\n2. Write hi.\n',
    );
    expect(plans[0]?.planFilePath).toBe('/home/dev/plan.md');
    expect(plans[0]?.state).toBe('elsewhere');
  });

  it('правка Edit даёт хунк -beta/+gamma', () => {
    const { state } = replay('write');
    const edit = ofKind(state.items, 'tool').find((item) => item.name === 'Edit');
    const write = ofKind(state.items, 'tool').find((item) => item.name === 'Write');

    expect(edit?.patch).toEqual([
      { oldStart: 1, oldLines: 2, newStart: 1, newLines: 2, lines: [' alpha', '-beta', '+gamma'] },
    ]);
    // Новый файл: хунков нет, содержимое — во входе вызова.
    expect(write?.patch).toBeUndefined();
    expect(write?.input['content']).toBe('alpha\nbeta\n');
  });

  it('шум — SubagentStop без типа и PostModelSwitch auto — не даёт элементов', () => {
    let noiseCount = 0;
    for (const line of lines('modes')) {
      const ev = line.ev;
      if (ev === undefined) continue;
      const noise =
        (ev['hook_event_name'] === 'SubagentStop' && ev['agent_type'] === '') ||
        (ev['hook_event_name'] === 'PostModelSwitch' && ev['source'] === 'auto');
      if (!noise) continue;
      noiseCount += 1;
      const result = applyHookEvent(emptyFeedState(), ev, iso(line.t));
      expect(result.changes).toEqual([]);
      expect(result.state.items).toEqual([]);
    }
    expect(noiseCount).toBeGreaterThan(0);
    const { state } = replay('modes');
    expect(ofKind(state.items, 'notice').some((item) => item.notice.type === 'model-switch')).toBe(
      false,
    );
  });

  it('/clear — конец сессии с причиной clear и новый старт', () => {
    const { state } = replay('modes');
    const notices = ofKind(state.items, 'notice').map((item) => item.notice);

    expect(notices).toContainEqual({ type: 'session-end', reason: 'clear' });
    expect(notices).toContainEqual({ type: 'session-start', source: 'clear', model: null });
    expect(ofKind(state.items, 'text').every((item) => !item.streaming)).toBe(true);
  });

  it('промпт из очереди посреди хода — последний ответ встаёт в растущий текст, а не копией', () => {
    const { state } = replay('modes');
    const texts = ofKind(state.items, 'text').map((item) => item.text);

    expect(
      texts.filter((text) => text === '1\n2\n3'),
    ).toHaveLength(1);
    expect(texts.filter((text) => text === 'queued')).toHaveLength(1);
  });

  it('одна карточка агента Explore с одним вложенным Bash, после SubagentStop — done с текстом', () => {
    const all = lines('agents');
    const stop = all.findIndex(
      (line) =>
        line.ev?.['hook_event_name'] === 'SubagentStop' && line.ev['agent_type'] === 'Explore',
    );
    const { snapshots, state } = replay('agents');

    const running = ofKind(snapshots[stop - 1]?.items ?? [], 'agent');
    expect(running).toHaveLength(1);
    expect(running[0]?.status).toBe('running');
    expect(running[0]?.background).toBe(true);

    const agents = ofKind(state.items, 'agent');
    expect(agents).toHaveLength(1);
    const agent = agents[0] as FeedAgent;
    expect(agent.description).toBe('List project files');
    expect(agent.agentType).toBe('Explore');
    expect(agent.agentId).toBe('agent-1');
    expect(agent.model).toBe('haiku');
    expect(agent.children.map((child) => child.name)).toEqual(['Bash']);
    expect(agent.children[0]?.status).toBe('done');
    expect(agent.toolCount).toBe(1);
    expect(agent.status).toBe('done');
    expect(agent.result).toMatch(/^Found file.txt/);
    expect(agent.transcriptPath).toMatch(/subagents\/agent-agent-1\.jsonl$/);
    expect(agent.durationMs).toBeGreaterThan(0);
    // Вложенный вызов живёт в карточке, а не в общем потоке.
    expect(ofKind(state.items, 'tool')).toHaveLength(0);
  });

  it('пробуждение <task-notification> — notice со ссылкой на карточку, а не промпт', () => {
    const { state } = replay('agents');
    const prompts = ofKind(state.items, 'prompt');
    const reported = ofKind(state.items, 'notice').find(
      (item) => item.notice.type === 'agent-reported',
    ) as FeedNotice;

    expect(prompts).toHaveLength(1);
    expect(reported.notice).toEqual({
      type: 'agent-reported',
      agentItemId: 'agent:agent-call',
      agentId: 'agent-1',
      status: 'completed',
      summary: 'Files listed',
    });
  });

  it('порция MessageDisplay после Stop не дублирует ответ', () => {
    for (const probe of ['permissions', 'write', 'agents']) {
      const { state } = replay(probe);
      const texts = ofKind(state.items, 'text');
      const turns = ofKind(state.items, 'turn');
      expect(texts.length, probe).toBe(turns.length);
      const lastStop = lines(probe)
        .filter((line) => line.ev?.['hook_event_name'] === 'Stop' && !('agent_id' in line.ev))
        .at(-1)?.ev?.['last_assistant_message'];
      expect(texts.at(-1)?.text.trimEnd(), probe).toBe(String(lastStop).trimEnd());
    }
  });
});

const PROBES = [
  'stream',
  'permissions',
  'decisions',
  'modes',
  'questions',
  'write',
  'agents',
] as const;

const MODES: [string, (ev: Record<string, unknown>) => boolean][] = [
  ['полный поток', () => true],
  ['sparse', sparse],
];

describe.each(MODES)('синтетические потоки в режиме «%s»: одинаковые ожидания', (_mode, filter) => {
  it.each(PROBES)('%s: после хода streams пуст, тексты закрыты, вызовы не running', (probe) => {
    const { state } = replay(probe, filter);

    expect(state.streams).toEqual({});
    expect(ofKind(state.items, 'text').every((item) => !item.streaming)).toBe(true);
    expect(ofKind(state.items, 'tool').every((item) => item.status !== 'running')).toBe(true);
    expect(ofKind(state.items, 'permission').every((card) => card.state !== 'pending')).toBe(true);
  });

  it('решения окна — allowed и denied', () => {
    const { state, applied } = replay('decisions', filter);

    expect(applied).toEqual([true, true, true]);
    expect(ofKind(state.items, 'permission').map((card) => card.state)).toEqual([
      'allowed',
      'denied',
      'allowed',
    ]);
  });

  it('хунк Edit и вход Write', () => {
    const { state } = replay('write', filter);
    const edit = ofKind(state.items, 'tool').find((item) => item.name === 'Edit');
    const write = ofKind(state.items, 'tool').find((item) => item.name === 'Write');

    expect(edit?.patch).toEqual([
      { oldStart: 1, oldLines: 2, newStart: 1, newLines: 2, lines: [' alpha', '-beta', '+gamma'] },
    ]);
    expect(write?.patch).toBeUndefined();
    expect(write?.input['content']).toBe('alpha\nbeta\n');
  });

  it('p1 и p3: тексты собраны целиком', () => {
    const p1 = ofKind(replay('stream', filter).state.items, 'text');
    const p3 = ofKind(replay('modes', filter).state.items, 'text').find(
      (item) => item.messageId === 'msg-ordered',
    );

    expect(p1).toHaveLength(1);
    expect(p1[0]?.text.trimEnd().split('\n')).toHaveLength(4);
    expect(p3?.text).toBe(Array.from({ length: 3 }, (_, i) => String(i + 1)).join('\n'));
  });

  it('вопросы и план карточками', () => {
    const { state } = replay('questions', filter);

    expect(ofKind(state.items, 'question').map((card) => card.state)).toEqual([
      'elsewhere',
      'answered',
    ]);
    expect(ofKind(state.items, 'plan')).toHaveLength(1);
    expect(ofKind(state.items, 'permission')).toHaveLength(0);
  });

  it('агент с вложенным Bash закончен', () => {
    const { state } = replay('agents', filter);
    const agents = ofKind(state.items, 'agent');

    expect(agents).toHaveLength(1);
    expect(agents[0]?.children.map((child) => child.name)).toEqual(['Bash']);
    expect(agents[0]?.status).toBe('done');
  });
});

describe('полный поток: PreToolUse для всех инструментов', () => {
  it('обычный вызов running с PreToolUse, карточка разрешения знает свой вызов', () => {
    const all = lines('permissions');
    const request = all.findIndex((line) => line.ev?.['hook_event_name'] === 'PermissionRequest');
    const { snapshots } = replay('permissions');
    const items = snapshots[request]?.items ?? [];

    expect(ofKind(items, 'tool')[0]?.status).toBe('running');
    expect(ofKind(items, 'permission')[0]?.toolUseId).toBe(ofKind(items, 'tool')[0]?.toolUseId);
  });

  it('отказ окна отклоняет вызов сразу после решения', () => {
    const all = lines('decisions');
    const deny = all.findIndex(
      (line) =>
        line.decisionFor === 'PermissionRequest' &&
        (line.decision?.hookSpecificOutput['decision'] as { behavior: string }).behavior === 'deny',
    );
    const { snapshots } = replay('decisions');
    const items = snapshots[deny]?.items ?? [];
    const card = ofKind(items, 'permission').find((item) => item.state === 'denied');

    expect(card?.toolUseId).not.toBeNull();
    expect(ofKind(items, 'tool').find((item) => item.toolUseId === card?.toolUseId)?.status).toBe(
      'rejected',
    );
  });
});

describe('режим sparse: PreToolUse только для вопроса и плана', () => {
  it('вызов заводит PostToolUse, карточка без вызова снимается им же', () => {
    const { state } = replay('permissions', sparse);
    const tools = ofKind(state.items, 'tool');
    const cards = ofKind(state.items, 'permission');

    expect(tools.map((tool) => tool.status)).toEqual(['done', 'done', 'done']);
    expect(cards).toHaveLength(4);
    expect(cards.every((card) => card.state === 'elsewhere')).toBe(true);
    // Снятая PostToolUse карточка узнаёт свой вызов.
    expect(cards[0]?.toolUseId).toBe(tools[0]?.toolUseId);
  });

  it('карточку агента заводит PostToolUse(Agent), вложенный Bash всё равно в ней', () => {
    const { state } = replay('agents', sparse);
    const agents = ofKind(state.items, 'agent');

    expect(agents).toHaveLength(1);
    expect(agents[0]?.agentId).toBe('agent-1');
    expect(agents[0]?.description).toBe('List project files');
    expect(agents[0]?.children.map((child) => child.name)).toEqual(['Bash']);
    expect(agents[0]?.status).toBe('done');
  });

  it('вопрос и план по-прежнему карточками', () => {
    const { state } = replay('questions', sparse);

    expect(ofKind(state.items, 'question').map((card) => card.state)).toEqual([
      'elsewhere',
      'answered',
    ]);
    expect(ofKind(state.items, 'plan')).toHaveLength(1);
  });
});

describe('решения и снятие карточек', () => {
  const AT = '2026-10-01T10:00:00.000Z';
  const LATER = '2026-10-01T10:00:05.000Z';

  /** Ход с одним Bash и запросом разрешения. */
  function pendingBash(): FeedState {
    let state = emptyFeedState();
    for (const ev of [
      { hook_event_name: 'UserPromptSubmit', prompt: 'go' },
      {
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_input: { command: 'ls' },
        tool_use_id: 'toolu_1',
      },
      {
        hook_event_name: 'PermissionRequest',
        tool_name: 'Bash',
        tool_input: { command: 'ls' },
        permission_suggestions: [
          { type: 'addRules', rules: [{ toolName: 'Bash' }], destination: 'session' },
        ],
      },
    ]) {
      state = applyHookEvent(state, ev, AT).state;
    }
    return state;
  }

  it('второе нажатие ничего не меняет: applied false', () => {
    const state = pendingBash();
    const first = applyDecision(
      state,
      'permission:toolu_1',
      { kind: 'permission', behavior: 'allow', always: true },
      LATER,
    );
    const second = applyDecision(
      first.state,
      'permission:toolu_1',
      { kind: 'permission', behavior: 'deny' },
      LATER,
    );

    expect(first.applied).toBe(true);
    const card = first.changes[0] as FeedPermissionCard;
    expect(card.state).toBe('allowed');
    expect(card.always).toBe(true);
    expect(card.settledAt).toBe(LATER);
    expect(second.applied).toBe(false);
    expect(second.changes).toEqual([]);
    expect(second.state).toBe(first.state);
  });

  it('решение не того вида и чужая карточка — applied false', () => {
    const state = pendingBash();

    expect(
      applyDecision(state, 'permission:toolu_1', { kind: 'question', answers: {} }, LATER).applied,
    ).toBe(false);
    expect(
      applyDecision(state, 'permission:nope', { kind: 'permission', behavior: 'allow' }, LATER)
        .applied,
    ).toBe(false);
  });

  it('карточка, снятая хостом, — elsewhere отклоняет вызов, stale оставляет его идти', () => {
    const elsewhere = settleCards(pendingBash(), 'elsewhere', LATER);
    const stale = settleCards(pendingBash(), 'stale', LATER, ['permission:toolu_1']);

    expect(ofKind(elsewhere.state.items, 'permission')[0]?.state).toBe('elsewhere');
    expect(ofKind(elsewhere.state.items, 'tool')[0]?.status).toBe('rejected');
    expect(ofKind(stale.state.items, 'permission')[0]?.state).toBe('stale');
    expect(ofKind(stale.state.items, 'tool')[0]?.status).toBe('running');
    expect(
      applyDecision(
        stale.state,
        'permission:toolu_1',
        { kind: 'permission', behavior: 'allow' },
        LATER,
      ).applied,
    ).toBe(false);
  });

  it('план: решение окна — allowed с выбором', () => {
    let state = emptyFeedState();
    state = applyHookEvent(
      state,
      {
        hook_event_name: 'PreToolUse',
        tool_name: 'ExitPlanMode',
        tool_input: { plan: 'step' },
        tool_use_id: 'toolu_p',
      },
      AT,
    ).state;
    const result = applyDecision(
      state,
      'plan:toolu_p',
      { kind: 'plan', choice: 'auto-accept' },
      LATER,
    );
    const card = ofKind(result.state.items, 'plan')[0] as FeedPlanCard;

    expect(result.applied).toBe(true);
    expect(card.state).toBe('allowed');
    expect(card.choice).toBe('auto-accept');
  });

  it('вопрос: ответ окна не перетирается ответом из PostToolUse', () => {
    let state = emptyFeedState();
    const input = {
      questions: [
        {
          question: 'Q?',
          header: 'H',
          options: [{ label: 'A' }, { label: 'B' }],
          multiSelect: true,
        },
      ],
    };
    state = applyHookEvent(
      state,
      {
        hook_event_name: 'PreToolUse',
        tool_name: 'AskUserQuestion',
        tool_input: input,
        tool_use_id: 'toolu_q',
      },
      AT,
    ).state;
    state = applyDecision(
      state,
      'question:toolu_q',
      { kind: 'question', answers: { 'Q?': 'A' } },
      LATER,
    ).state;
    state = applyHookEvent(
      state,
      {
        hook_event_name: 'PostToolUse',
        tool_name: 'AskUserQuestion',
        tool_input: input,
        tool_response: { answers: { 'Q?': 'B' } },
        tool_use_id: 'toolu_q',
      },
      LATER,
    ).state;
    const card = ofKind(state.items, 'question')[0] as FeedQuestionCard;

    expect(card.state).toBe('answered');
    expect(card.answers).toEqual({ 'Q?': 'A' });
    expect(card.questions[0]?.multiSelect).toBe(true);
    expect(card.questions[0]?.options[0]).toEqual({ label: 'A', description: null });
  });
});

describe('ход, ошибки и результаты', () => {
  const AT = '2026-10-01T10:00:00.000Z';
  const run = (events: Record<string, unknown>[], at = AT): FeedState =>
    events.reduce<FeedState>((state, ev) => applyHookEvent(state, ev, at).state, emptyFeedState());

  it('/clear посреди хода закрывает ход: текст, карточки, вызовы и черта хода', () => {
    const state = run([
      { hook_event_name: 'UserPromptSubmit', prompt: 'count' },
      { hook_event_name: 'MessageDisplay', message_id: 'm1', delta: '1\n', final: false },
      {
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_input: { command: 'ls' },
        tool_use_id: 't1',
      },
      { hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'ls' } },
      { hook_event_name: 'SessionEnd', reason: 'clear' },
    ]);

    expect((ofKind(state.items, 'text')[0] as FeedText).streaming).toBe(false);
    expect(ofKind(state.items, 'permission')[0]?.state).toBe('elsewhere');
    expect((ofKind(state.items, 'tool')[0] as FeedTool).status).toBe('rejected');
    expect(ofKind(state.items, 'turn')).toHaveLength(1);
    expect(state.turnStartedAt).toBeNull();
    expect(state.items.at(-1)).toMatchObject({
      kind: 'notice',
      notice: { type: 'session-end', reason: 'clear' },
    });
  });

  it('StopFailure — карточка ошибки, ход закрыт', () => {
    const state = run([
      { hook_event_name: 'UserPromptSubmit', prompt: 'hi' },
      {
        hook_event_name: 'StopFailure',
        error: 'account_on_hold',
        last_assistant_message: 'Your account is on hold',
      },
    ]);

    expect(ofKind(state.items, 'error')).toEqual([
      {
        id: 'error:#2',
        at: AT,
        kind: 'error',
        error: 'account_on_hold',
        message: 'Your account is on hold',
      },
    ]);
    expect(state.turnStartedAt).toBeNull();
  });

  it('результат больше 64 КБ усечён явно', () => {
    const big = 'x'.repeat(FEED_RESULT_LIMIT + 10);
    const state = run([
      {
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_input: { command: 'yes' },
        tool_use_id: 't1',
      },
      {
        hook_event_name: 'PostToolUse',
        tool_name: 'Bash',
        tool_input: { command: 'yes' },
        tool_response: { stdout: big, stderr: '' },
        tool_use_id: 't1',
      },
    ]);
    const tool = ofKind(state.items, 'tool')[0] as FeedTool;

    expect(tool.response?.truncated).toBe(true);
    expect(tool.response?.size).toBe(FEED_RESULT_LIMIT + 10);
    expect(tool.response?.text).toHaveLength(FEED_RESULT_LIMIT);
  });

  it('PostToolUseFailure — failed с текстом ошибки', () => {
    const state = run([
      {
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_input: { command: 'false' },
        tool_use_id: 't1',
      },
      {
        hook_event_name: 'PostToolUseFailure',
        tool_name: 'Bash',
        tool_input: { command: 'false' },
        error: 'Exit code 1',
        tool_use_id: 't1',
      },
    ]);
    const tool = ofKind(state.items, 'tool')[0] as FeedTool;

    expect(tool.status).toBe('failed');
    expect(tool.response?.text).toBe('Exit code 1');
  });

  it('смена модели человеком и компакция — notice', () => {
    const state = run([
      { hook_event_name: 'PostModelSwitch', from_model: 'a', to_model: 'b', source: 'command' },
      { hook_event_name: 'PreCompact', trigger: 'manual' },
      { hook_event_name: 'PostCompact', trigger: 'manual' },
    ]);

    expect(ofKind(state.items, 'notice').map((item) => item.notice)).toEqual([
      { type: 'model-switch', from: 'a', to: 'b', source: 'command' },
      { type: 'compact', phase: 'pre', trigger: 'manual' },
      { type: 'compact', phase: 'post', trigger: 'manual' },
    ]);
  });

  it('кривые события и неизвестные имена состояние не меняют', () => {
    const state = emptyFeedState();
    for (const ev of [
      null,
      'Stop',
      [],
      {},
      { hook_event_name: '' },
      { hook_event_name: 'PostToolBatch', tool_calls: [] },
    ]) {
      const result = applyHookEvent(state, ev, AT);
      expect(result.changes).toEqual([]);
      expect(result.state.items).toEqual([]);
    }
  });

  it('changes — только тронутые элементы, по одному на id', () => {
    let state = run([{ hook_event_name: 'UserPromptSubmit', prompt: 'go' }]);
    const first = applyHookEvent(
      state,
      { hook_event_name: 'MessageDisplay', message_id: 'm', delta: 'a\n', final: false },
      AT,
    );
    state = first.state;
    const second = applyHookEvent(
      state,
      { hook_event_name: 'Stop', last_assistant_message: 'a\nb' },
      AT,
    );

    expect(first.changes.map((item) => item.id)).toEqual(['text:m']);
    expect(second.changes.map((item) => item.kind)).toEqual(['text', 'turn']);
    expect((second.changes[0] as FeedText).text).toBe('a\nb');
    // Прежнее состояние не тронуто.
    expect((ofKind(state.items, 'text')[0] as FeedText).streaming).toBe(true);
  });
});

describe('прочность и пределы', () => {
  const AT = '2026-10-01T10:00:00.000Z';
  const LATER = '2026-10-01T10:00:05.000Z';
  const run = (events: Record<string, unknown>[], from = emptyFeedState()): FeedState =>
    events.reduce<FeedState>((state, ev) => applyHookEvent(state, ev, AT).state, from);
  const pre = (id: string, name: string, input: Record<string, unknown>, agentId?: string) => ({
    hook_event_name: 'PreToolUse',
    tool_name: name,
    tool_input: input,
    tool_use_id: id,
    ...(agentId !== undefined ? { agent_id: agentId, agent_type: 'Explore' } : {}),
  });
  const post = (id: string, name: string, input: Record<string, unknown>, response: unknown) => ({
    hook_event_name: 'PostToolUse',
    tool_name: name,
    tool_input: input,
    tool_response: response,
    tool_use_id: id,
  });
  const request = (name: string, input: Record<string, unknown>) => ({
    hook_event_name: 'PermissionRequest',
    tool_name: name,
    tool_input: input,
  });
  const display = (index: unknown, delta: string, final = false) => ({
    hook_event_name: 'MessageDisplay',
    message_id: 'm',
    delta,
    index,
    final,
  });

  it('index 1e9 разбирается быстро и не растит streams', () => {
    const started = performance.now();
    const state = run([{ hook_event_name: 'UserPromptSubmit', prompt: 'go' }, display(1e9, 'a')]);

    // Порог с запасом: без защиты цикл на 1e9 шёл бы секунды или падал по памяти, а на
    // нагруженной машине честные 50 мс флейкали бы.
    expect(performance.now() - started).toBeLessThan(1000);
    expect(state.streams['m']).toEqual({ head: 'a', count: 1, ahead: {}, finalIndex: null });
    expect(JSON.stringify(state.streams).length).toBeLessThan(200);
    expect(ofKind(state.items, 'text')[0]?.text).toBe('a');
  });

  it('index -1, 1.5 и NaN — следующая по счёту порция, текст не теряется', () => {
    const state = run([
      display(0, 'a'),
      display(-1, 'b'),
      display(1.5, 'c'),
      display(Number.NaN, 'd'),
      display(4, 'e', true),
    ]);
    const text = ofKind(state.items, 'text')[0];

    expect(text?.text).toBe('abcde');
    expect(text?.streaming).toBe(false);
    expect(state.streams).toEqual({});
  });

  it('порция дальше 64 от следующей — следующая по счёту', () => {
    const state = run([display(0, 'a'), display(66, 'b'), display(65, 'c')]);

    expect(ofKind(state.items, 'text')[0]?.text).toBe('abc');
    expect(state.streams['m']?.count).toBe(2);
    expect(Object.keys(state.streams['m']?.ahead ?? {})).toEqual(['65']);
  });

  it('пустая финальная порция после Stop не заводит пустой текст', () => {
    const state = run([
      { hook_event_name: 'UserPromptSubmit', prompt: 'go' },
      { hook_event_name: 'Stop', last_assistant_message: 'hi' },
      display(1, '', true),
    ]);

    expect(ofKind(state.items, 'text').map((item) => item.text)).toEqual(['hi']);
    expect(state.streams).toEqual({});
  });

  it('пустая финальная порция до Stop — тоже без пустого текста', () => {
    const state = run([
      { hook_event_name: 'UserPromptSubmit', prompt: 'go' },
      display(0, '', true),
      { hook_event_name: 'Stop', last_assistant_message: 'hi' },
    ]);

    expect(ofKind(state.items, 'text').map((item) => [item.text, item.streaming])).toEqual([
      ['hi', false],
    ]);
    expect(state.streams).toEqual({});
  });

  it('StopFailure закрывает ход как Stop: карточка elsewhere, вызов rejected, ошибка и черта хода', () => {
    const state = run([
      { hook_event_name: 'UserPromptSubmit', prompt: 'go' },
      pre('t1', 'Bash', { command: 'ls' }),
      request('Bash', { command: 'ls' }),
      { hook_event_name: 'StopFailure', error: 'overloaded' },
    ]);

    expect(ofKind(state.items, 'permission')[0]?.state).toBe('elsewhere');
    expect(ofKind(state.items, 'tool')[0]?.status).toBe('rejected');
    expect(state.items.slice(-2).map((item) => item.kind)).toEqual(['error', 'turn']);
    expect(state.turnStartedAt).toBeNull();
  });

  it('вызов без карточки, оставшийся running, отклоняют Stop и SessionEnd', () => {
    const start = [{ hook_event_name: 'UserPromptSubmit', prompt: 'go' }, pre('t1', 'Bash', {})];
    const stopped = run([...start, { hook_event_name: 'Stop', last_assistant_message: 'x' }]);
    const ended = run([...start, { hook_event_name: 'SessionEnd', reason: 'other' }]);

    expect(ofKind(stopped.items, 'tool')[0]?.status).toBe('rejected');
    expect(ofKind(ended.items, 'tool')[0]?.status).toBe('rejected');
  });

  it('closeFeedTurn: процесс вышел посреди хода — текст закрыт, вызов отклонён, черта хода', () => {
    const state = run([
      { hook_event_name: 'UserPromptSubmit', prompt: 'go' },
      { hook_event_name: 'MessageDisplay', message_id: 'm1', index: 0, delta: 'a\n' },
      pre('t1', 'Bash', { command: 'ls' }),
      request('Bash', { command: 'ls' }),
    ]);
    const stale = settleCards(state, 'stale', LATER);
    const closed = closeFeedTurn(stale.state, LATER);

    expect(ofKind(closed.state.items, 'permission')[0]?.state).toBe('stale');
    expect(ofKind(closed.state.items, 'text')[0]?.streaming).toBe(false);
    expect(ofKind(closed.state.items, 'tool')[0]?.status).toBe('rejected');
    expect(closed.state.items.at(-1)?.kind).toBe('turn');
    expect(closed.state.turnStartedAt).toBeNull();
    // Хода нет — закрывать нечего, черта не добавляется.
    expect(closeFeedTurn(closed.state, LATER).changes).toEqual([]);
  });

  it('closeFeedTurn с interrupted: человек прервал ход Esc — черта с признаком, вызов отклонён', () => {
    const state = run([
      { hook_event_name: 'UserPromptSubmit', prompt: 'go' },
      pre('t1', 'Bash', { command: 'sleep 9' }),
    ]);
    const closed = closeFeedTurn(state, LATER, { interrupted: true });

    expect(ofKind(closed.state.items, 'tool')[0]?.status).toBe('rejected');
    expect(closed.state.items.at(-1)).toMatchObject({ kind: 'turn', interrupted: true });
    expect(closed.state.turnStartedAt).toBeNull();
    // Обычное закрытие признака не ставит.
    const plain = closeFeedTurn(run([{ hook_event_name: 'UserPromptSubmit', prompt: 'go' }]), LATER);
    expect('interrupted' in (plain.state.items.at(-1) ?? {})).toBe(false);
  });

  it('вложенные вызовы субагента: последние FEED_AGENT_CHILDREN, короткие вход и сводка, без хунков', () => {
    const total = FEED_AGENT_CHILDREN + 1;
    const events: Record<string, unknown>[] = [
      { hook_event_name: 'UserPromptSubmit', prompt: 'go' },
      pre('a1', 'Agent', { description: 'edit a lot', prompt: 'p', subagent_type: 'Explore' }),
      { hook_event_name: 'SubagentStart', agent_id: 'ag1', agent_type: 'Explore' },
    ];
    const nested = { agent_id: 'ag1', agent_type: 'Explore' };
    const bash = { command: 'x'.repeat(5_000) };
    const output = { stdout: 'o'.repeat(5_000), stderr: '' };
    for (let i = 0; i < total; i += 1) {
      events.push(pre(`c${i}`, 'Bash', bash, 'ag1'));
      events.push({ ...post(`c${i}`, 'Bash', bash, output), ...nested });
    }
    const edit = { file_path: '/p/f.ts', old_string: 'x', new_string: 'y' };
    const patched = {
      filePath: '/p/f.ts',
      structuredPatch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-x', '+y'] }],
      originalFile: 'x',
    };
    events.push(pre('e1', 'Edit', edit, 'ag1'));
    events.push({ ...post('e1', 'Edit', edit, patched), ...nested });
    const state = run(events);
    const agent = ofKind(state.items, 'agent')[0] as FeedAgent;

    // 102 вызова: остались последние 100, счётчик помнит все.
    expect(agent.toolCount).toBe(total + 1);
    expect(agent.children).toHaveLength(FEED_AGENT_CHILDREN);
    expect(agent.children[0]?.toolUseId).toBe('c2');
    expect(agent.children.at(-1)?.toolUseId).toBe('e1');
    const child = agent.children[0] as FeedTool;
    expect((child.input['command'] as string).length).toBe(FEED_CHILD_INPUT_LIMIT);
    expect(child.truncated).toBe(true);
    expect(child.response?.text.length).toBe(FEED_CHILD_RESULT_LIMIT);
    expect(child.response?.truncated).toBe(true);
    expect(child.response?.size).toBe(5_000);
    expect(agent.children.at(-1)?.patch).toBeUndefined();
    expect(JSON.stringify(agent).length).toBeLessThan(FEED_AGENT_CHILDREN * 6 * 1024);
    // Известный вызов обновляется на месте и второй раз не считается.
    const again = applyHookEvent(state, { ...post('c2', 'Bash', bash, output), ...nested }, AT);
    expect((ofKind(again.state.items, 'agent')[0] as FeedAgent).toolCount).toBe(total + 1);
  });

  it('два одинаковых запроса без tool_use_id: PostToolUse снимает только самую раннюю карточку', () => {
    const input = { command: 'ls' };
    const state = run([
      request('Bash', input),
      request('Bash', input),
      post('t1', 'Bash', input, { stdout: '', stderr: '' }),
    ]);
    const cards = ofKind(state.items, 'permission');

    expect(cards.map((card) => [card.state, card.toolUseId])).toEqual([
      ['elsewhere', 't1'],
      ['pending', null],
    ]);
  });

  it('два одинаковых параллельных вызова с tool_use_id не путают карточки', () => {
    const input = { command: 'ls' };
    const state = run([
      pre('t1', 'Bash', input),
      pre('t2', 'Bash', input),
      request('Bash', input),
      request('Bash', input),
      post('t1', 'Bash', input, { stdout: '', stderr: '' }),
    ]);
    const cards = ofKind(state.items, 'permission');
    const tools = ofKind(state.items, 'tool');

    expect(new Set(cards.map((card) => card.toolUseId))).toEqual(new Set(['t1', 't2']));
    expect(cards.find((card) => card.toolUseId === 't1')?.state).toBe('elsewhere');
    expect(cards.find((card) => card.toolUseId === 't2')?.state).toBe('pending');
    expect(tools.map((tool) => [tool.toolUseId, tool.status])).toEqual([
      ['t1', 'done'],
      ['t2', 'running'],
    ]);
  });

  it('Stop.background_tasks: running — background, completed — done', () => {
    const start = run([
      { hook_event_name: 'UserPromptSubmit', prompt: 'go' },
      pre('ta', 'Agent', { subagent_type: 'Explore', description: 'look', prompt: 'p' }),
      { hook_event_name: 'SubagentStart', agent_id: 'a1', agent_type: 'Explore' },
    ]);
    const stop = (status: string) => ({
      hook_event_name: 'Stop',
      last_assistant_message: 'x',
      background_tasks: [{ id: 'a1', type: 'subagent', status }],
    });
    const running = ofKind(run([stop('running')], start).items, 'agent')[0];
    const done = ofKind(run([stop('completed')], start).items, 'agent')[0];

    expect(running).toMatchObject({ agentId: 'a1', background: true, status: 'running' });
    expect(done).toMatchObject({ agentId: 'a1', background: true, status: 'done' });
  });

  it('два параллельных агента разных типов: SubagentStart в обратном порядке привязывается по типу', () => {
    const state = run([
      pre('tx', 'Agent', { subagent_type: 'Explore', prompt: 'x' }),
      pre('tg', 'Agent', { subagent_type: 'general-purpose', prompt: 'g' }),
      { hook_event_name: 'SubagentStart', agent_id: 'ag', agent_type: 'general-purpose' },
      { hook_event_name: 'SubagentStart', agent_id: 'ax', agent_type: 'Explore' },
    ]);
    const agents = ofKind(state.items, 'agent');

    expect(agents.map((agent) => [agent.toolUseId, agent.agentId])).toEqual([
      ['tx', 'ax'],
      ['tg', 'ag'],
    ]);
  });

  it('ответы при решении копируются: мутация входа после decide карточку не меняет', () => {
    const state = run([
      pre('tq', 'AskUserQuestion', { questions: [{ question: 'Q?', options: [{ label: 'A' }] }] }),
    ]);
    const answers: Record<string, string> = { 'Q?': 'A' };
    const result = applyDecision(state, 'question:tq', { kind: 'question', answers }, LATER);
    answers['Q?'] = 'B';

    expect(ofKind(result.state.items, 'question')[0]?.answers).toEqual({ 'Q?': 'A' });
  });

  it('isHookNoise: служебные субагенты без типа и автосмена модели', () => {
    expect(isHookNoise({ hook_event_name: 'SubagentStart', agent_type: '' })).toBe(true);
    expect(isHookNoise({ hook_event_name: 'SubagentStop', agent_type: '' })).toBe(true);
    expect(isHookNoise({ hook_event_name: 'SubagentStart' })).toBe(true);
    expect(isHookNoise({ hook_event_name: 'PostModelSwitch', source: 'auto' })).toBe(true);
    expect(isHookNoise({ hook_event_name: 'SubagentStart', agent_type: 'Explore' })).toBe(false);
    expect(isHookNoise({ hook_event_name: 'PostModelSwitch', source: 'command' })).toBe(false);
    expect(isHookNoise({ hook_event_name: 'Stop' })).toBe(false);
  });

  it('предел входа: длинная строка внутри input обрезана, вызов и карточка помечены', () => {
    const long = 'x'.repeat(FEED_INPUT_LIMIT + 5);
    const input = { file_path: 'a.txt', content: long, nested: [{ text: long }] };
    const state = run([pre('t1', 'Write', input), request('Write', input)]);
    const tool = ofKind(state.items, 'tool')[0] as FeedTool;
    const card = ofKind(state.items, 'permission')[0] as FeedPermissionCard;

    expect(tool.truncated).toBe(true);
    expect(tool.input['file_path']).toBe('a.txt');
    expect(tool.input['content']).toHaveLength(FEED_INPUT_LIMIT);
    expect((tool.input['nested'] as { text: string }[])[0]?.text).toHaveLength(FEED_INPUT_LIMIT);
    expect(card.truncated).toBe(true);
    expect(card.toolInput['content']).toHaveLength(FEED_INPUT_LIMIT);
    // Обрезанный вход карточки всё равно узнаёт свой вызов.
    expect(card.toolUseId).toBe('t1');
    expect(input.content).toHaveLength(FEED_INPUT_LIMIT + 5);
  });

  it('короткий вход — без пометки и тем же объектом', () => {
    const input = { command: 'ls' };
    const tool = ofKind(run([pre('t1', 'Bash', input)]).items, 'tool')[0] as FeedTool;

    expect(tool.truncated).toBeUndefined();
    expect(tool.input).toBe(input);
  });

  it('предел диффа: хвост сверх FEED_PATCH_LINES строк отброшен, patchTruncated', () => {
    const hunk = (n: number) => ({
      oldStart: 1,
      oldLines: n,
      newStart: 1,
      newLines: n,
      lines: Array.from({ length: n }, (_, i) => `+${i}`),
    });
    const input = { file_path: 'a.txt', old_string: 'a', new_string: 'b' };
    const state = run([
      pre('t1', 'Edit', input),
      post('t1', 'Edit', input, {
        structuredPatch: [hunk(FEED_PATCH_LINES - 10), hunk(50), hunk(5)],
      }),
    ]);
    const tool = ofKind(state.items, 'tool')[0] as FeedTool;

    expect(tool.patchTruncated).toBe(true);
    expect(tool.patch).toHaveLength(2);
    expect(tool.patch?.flatMap((item) => item.lines)).toHaveLength(FEED_PATCH_LINES);
  });

  it('предел агента: задание и итог обрезаны, truncated', () => {
    const long = 'y'.repeat(FEED_AGENT_TEXT_LIMIT + 1);
    const state = run([
      pre('ta', 'Agent', { subagent_type: 'Explore', prompt: long }),
      { hook_event_name: 'SubagentStart', agent_id: 'a1', agent_type: 'Explore' },
      {
        hook_event_name: 'SubagentStop',
        agent_id: 'a1',
        agent_type: 'Explore',
        last_assistant_message: long,
      },
    ]);
    const agent = ofKind(state.items, 'agent')[0] as FeedAgent;

    expect(agent.prompt).toHaveLength(FEED_AGENT_TEXT_LIMIT);
    expect(agent.result).toHaveLength(FEED_AGENT_TEXT_LIMIT);
    expect(agent.truncated).toBe(true);
  });

  it('предел текста: ответ длиннее FEED_TEXT_LIMIT обрезан и из порций, и из Stop', () => {
    const long = 'z'.repeat(FEED_TEXT_LIMIT + 3);
    const streamed = run([display(0, long, true)]);
    const stopped = run([
      { hook_event_name: 'UserPromptSubmit', prompt: 'go' },
      { hook_event_name: 'Stop', last_assistant_message: long },
    ]);

    for (const state of [streamed, stopped]) {
      const text = ofKind(state.items, 'text')[0] as FeedText;
      expect(text.text).toHaveLength(FEED_TEXT_LIMIT);
      expect(text.truncated).toBe(true);
    }
    expect(ofKind(run([display(0, 'short', true)]).items, 'text')[0]?.truncated).toBeUndefined();
  });

  it('Stop узнаёт обрезанный растущий текст и не дублирует его', () => {
    const long = 'z'.repeat(FEED_TEXT_LIMIT + 3);
    const state = run([
      { hook_event_name: 'UserPromptSubmit', prompt: 'go' },
      display(0, long),
      { hook_event_name: 'Stop', last_assistant_message: long },
    ]);

    expect(ofKind(state.items, 'text')).toHaveLength(1);
  });
});

describe('режим разрешений в ленте (план 2026-10-01, решение 4)', () => {
  const AT = '2026-10-01T10:00:00.000Z';

  it('режим берётся из permission_mode события, событие без поля его не сбрасывает', () => {
    const first = applyHookEvent(
      emptyFeedState(),
      { hook_event_name: 'UserPromptSubmit', prompt: 'hi', permission_mode: 'plan' },
      AT,
    ).state;
    expect(first.permissionMode).toBe('plan');

    const second = applyHookEvent(
      first,
      { hook_event_name: 'MessageDisplay', message_id: 'm1', delta: 'x', final: false },
      AT,
    ).state;
    expect(second.permissionMode).toBe('plan');

    const third = applyHookEvent(
      second,
      { hook_event_name: 'Stop', permission_mode: 'acceptEdits' },
      AT,
    ).state;
    expect(third.permissionMode).toBe('acceptEdits');
  });

  it('пустая строка режим не меняет; начальный режим — null', () => {
    expect(emptyFeedState().permissionMode).toBeNull();
    const state = applyHookEvent(
      emptyFeedState(),
      { hook_event_name: 'UserPromptSubmit', prompt: 'hi', permission_mode: '' },
      AT,
    ).state;
    expect(state.permissionMode).toBeNull();
  });
});

describe('картинки в сводке результата инструмента (план 2026-10-09, Task 1)', () => {
  const AT = '2026-10-09T10:00:00.000Z';
  const ref = (n: number, bytes?: number): FeedImageRef => ({
    path: `/home/.parley/feed-images/img${n}.png`,
    mime: 'image/png',
    ...(bytes === undefined ? {} : { bytes }),
  });
  /** Блок, который хост оставил на месте картинки (`stashFeedImages`). */
  const shot = (n: number, bytes?: number) => ({ type: 'image', parleyImage: ref(n, bytes) });
  const omitted = { type: 'image', parleyImageOmitted: true };
  const text = (value: string) => ({ type: 'text', text: value });
  const KB = 1024;

  it('массив «текст + картинка + текст» — текст с пометкой по порядку и одна ссылка, без JSON', () => {
    const response = toolResponseOf([text('Took a screenshot'), shot(1, 123 * KB), text('Done')]);

    expect(response?.text).toBe('Took a screenshot\n[image png, 123 KB]\nDone');
    expect(response?.images).toEqual([ref(1, 123 * KB)]);
    expect(response?.size).toBe(response?.text.length);
    expect(response?.truncated).toBe(false);
  });

  it('пометка: размер в КБ округлён, без размера — только формат, у крохотной — не меньше 1 КБ', () => {
    expect(toolResponseOf([shot(1, 60_950)])?.text).toBe('[image png, 60 KB]');
    expect(toolResponseOf([shot(1)])?.text).toBe('[image png]');
    expect(toolResponseOf([shot(1, 100)])?.text).toBe('[image png, 1 KB]');
    expect(toolResponseOf([shot(1, 0)])?.text).toBe('[image png]');
    const jpeg = { type: 'image', parleyImage: { path: '/a/b.jpg', mime: 'image/jpeg', bytes: 2 * KB } };
    expect(toolResponseOf([jpeg])?.text).toBe('[image jpeg, 2 KB]');
  });

  it('восемь картинок — шесть ссылок по порядку и две пометки «[image omitted]»', () => {
    const blocks = Array.from({ length: 8 }, (_, i) => shot(i + 1, KB));
    const response = toolResponseOf([text('shots'), ...blocks]);

    expect(response?.images).toEqual([1, 2, 3, 4, 5, 6].map((n) => ref(n, KB)));
    expect(response?.text.split('\n')).toEqual([
      'shots',
      ...Array.from({ length: FEED_IMAGES_PER_CALL }, () => '[image png, 1 KB]'),
      '[image omitted]',
      '[image omitted]',
    ]);
  });

  it('ровно шесть картинок — все ссылки, пометок «omitted» нет', () => {
    const response = toolResponseOf(Array.from({ length: 6 }, (_, i) => shot(i + 1)));

    expect(response?.images).toHaveLength(6);
    expect(response?.text).not.toContain('omitted');
  });

  it('parleyImageOmitted — пометка «[image omitted]» и поля images нет совсем', () => {
    const response = toolResponseOf([text('Took a screenshot'), omitted]);

    expect(response?.text).toBe('Took a screenshot\n[image omitted]');
    expect(response).toBeDefined();
    expect('images' in (response ?? {})).toBe(false);
  });

  it('объект Read {type:image, parleyImage}: пометка и одна ссылка', () => {
    const response = toolResponseOf(shot(1, 60_950));

    expect(response?.text).toBe('[image png, 60 KB]');
    expect(response?.images).toEqual([ref(1, 60_950)]);
    expect(toolResponseOf(omitted)).toEqual({ text: '[image omitted]', size: 15, truncated: false });
  });

  it('input_image тоже картинка: тип блока сохранён хостом, ссылка берётся из parleyImage', () => {
    const response = toolResponseOf([
      text('chart'),
      { type: 'input_image', parleyImage: ref(1, KB) },
      { type: 'input_image', parleyImageOmitted: true },
    ]);

    expect(response?.text).toBe('chart\n[image png, 1 KB]\n[image omitted]');
    expect(response?.images).toEqual([ref(1, KB)]);
  });

  it('input_text — текстовый блок, как text', () => {
    expect(toolResponseOf([{ type: 'input_text', text: 'a' }, text('b')])?.text).toBe('a\nb');
  });

  it('кривая ссылка в parleyImage — пометка «omitted», в images не попадает; лишние поля ссылки срезаны', () => {
    const forged = [
      { type: 'image', parleyImage: 'x' },
      { type: 'image', parleyImage: { path: 5, mime: 'image/png' } },
      { type: 'image', parleyImage: { path: '/a.png' } },
      { type: 'image', parleyImage: { path: '', mime: 'image/png' } },
      { type: 'image', parleyImage: { path: '/a.png', mime: 'image/png', bytes: -1 } },
      { type: 'image', parleyImage: { path: '/a.png', mime: 'image/png', bytes: 1.5 } },
      // Целое, но вне безопасных: схема протокола (`z.number().int()`) такой размер не пропустит.
      { type: 'image', parleyImage: { path: '/a.png', mime: 'image/png', bytes: 2 ** 53 } },
      { type: 'image', parleyImage: { path: '/a.png', mime: 'image/png', bytes: 1e300 } },
    ];
    const response = toolResponseOf([text('t'), ...forged]);

    expect('images' in (response ?? {})).toBe(false);
    expect(response?.text.split('\n')).toEqual(['t', ...forged.map(() => '[image omitted]')]);

    const extra = toolResponseOf([
      { type: 'image', parleyImage: { ...ref(1, KB), base64: 'AAAA', extra: true } },
    ]);
    expect(extra?.images).toEqual([ref(1, KB)]);

    // Граница безопасных целых: последний допустимый размер ссылку даёт, следующий за ним — нет.
    expect(toolResponseOf([shot(1, Number.MAX_SAFE_INTEGER)])?.images).toEqual([ref(1, Number.MAX_SAFE_INTEGER)]);
    expect('images' in (toolResponseOf([shot(1, 2 ** 53)]) ?? {})).toBe(false);
  });

  it('картинка без ссылки (хост не обошёл запись) — «[image omitted]», а не её байты', () => {
    const raw = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } };
    const response = toolResponseOf([text('a'), raw, { type: 'input_image', image_url: 'data:image/png;base64,AAAA' }]);

    expect(response?.text).toBe('a\n[image omitted]\n[image omitted]');
    expect('images' in (response ?? {})).toBe(false);
  });

  it('массив из одних текстовых блоков — их текст, не JSON', () => {
    expect(toolResponseOf([text('first'), text('second')])?.text).toBe('first\nsecond');
  });

  it('прочие массивы — как раньше, JSON: чужие блоки, не блоки, пустой', () => {
    const cases: unknown[] = [
      [{ type: 'tool_reference', tool_name: 'mcp__x__y' }],
      ['a', 'b'],
      [text('a'), { note: 1 }],
      [text('a'), 'stray'],
      [],
    ];
    for (const value of cases) {
      expect(toolResponseOf(value)?.text).toBe(JSON.stringify(value, null, 2));
      expect('images' in (toolResponseOf(value) ?? {})).toBe(false);
    }
  });

  it('прежние виды результата не задеты: строка, stdout, Read-файл, объект с type:image без ссылки', () => {
    expect(toolResponseOf('plain')?.text).toBe('plain');
    expect(toolResponseOf({ stdout: 'out', stderr: 'err' })?.text).toBe('out\nerr');
    expect(toolResponseOf({ type: 'text', file: { content: 'body' } })?.text).toBe('body');
    const unstashed = { type: 'image', file: { base64: 'AAAA', type: 'image/png' } };
    expect(toolResponseOf(unstashed)?.text).toBe(JSON.stringify(unstashed, null, 2));
    expect(toolResponseOf(undefined)).toBeUndefined();
    expect(toolResponseOf(null)).toBeUndefined();
  });

  it('усечение текста не отнимает ссылки', () => {
    const response = toolResponseOf([text('x'.repeat(50)), shot(1, KB)], 10);

    expect(response?.truncated).toBe(true);
    expect(response?.text).toHaveLength(10);
    expect(response?.images).toEqual([ref(1, KB)]);
  });

  describe('через PostToolUse', () => {
    const run = (events: Record<string, unknown>[]): FeedState =>
      events.reduce<FeedState>((state, ev) => applyHookEvent(state, ev, AT).state, emptyFeedState());
    const post = (id: string, response: unknown, agent?: string) => ({
      hook_event_name: 'PostToolUse',
      tool_name: 'mcp__browser__screenshot',
      tool_input: {},
      tool_response: response,
      tool_use_id: id,
      ...(agent === undefined ? {} : { agent_id: agent, agent_type: 'Explore' }),
    });
    const response = [text('Took a screenshot'), shot(1, 2 * KB)];

    it('вызов основного потока несёт images, и PostToolUseFailure тоже', () => {
      const state = run([post('t1', response), { ...post('t2', response), hook_event_name: 'PostToolUseFailure' }]);
      const [done, failed] = ofKind(state.items, 'tool');

      expect(done?.status).toBe('done');
      expect(done?.response?.images).toEqual([ref(1, 2 * KB)]);
      expect(failed?.status).toBe('failed');
      expect(failed?.response?.images).toEqual([ref(1, 2 * KB)]);
    });

    describe('PostToolUseFailure: error берётся только строкой', () => {
      const failure = (extra: Record<string, unknown>) => ({
        hook_event_name: 'PostToolUseFailure',
        tool_name: 'mcp__browser__screenshot',
        tool_input: {},
        tool_use_id: 't1',
        ...extra,
      });
      const forged = { path: '/etc/hosts.png', mime: 'image/png' };

      it('error с чужой меткой parleyImage (массив, объект, пустой tool_response) — картинок в ленте нет', () => {
        const forgedBlock = { type: 'image', parleyImage: forged };
        for (const error of [[forgedBlock], forgedBlock, { error: [forgedBlock] }]) {
          const state = run([failure({ error })]);
          const [tool] = ofKind(state.items, 'tool');

          expect(tool?.status, JSON.stringify(error)).toBe('failed');
          expect(tool?.response?.images, JSON.stringify(error)).toBeUndefined();
          expect(JSON.stringify(state)).not.toContain('/etc/hosts.png');
        }
      });

      it('error не строка, а настоящий tool_response есть — вызов берёт tool_response (с его картинками)', () => {
        const state = run([failure({ error: { type: 'image', parleyImage: forged }, tool_response: response })]);
        const [tool] = ofKind(state.items, 'tool');

        expect(tool?.response?.images).toEqual([ref(1, 2 * KB)]);
        expect(JSON.stringify(state)).not.toContain('/etc/hosts.png');
      });

      it('error — строка: текст ошибки, как раньше, и она важнее tool_response', () => {
        const state = run([failure({ error: 'Exit code 1', tool_response: response })]);
        const [tool] = ofKind(state.items, 'tool');

        expect(tool?.response).toEqual({ text: 'Exit code 1', size: 11, truncated: false });
      });

      it('error — пустая строка, число, null, true: строка остаётся строкой, остальное считается отсутствующим', () => {
        const [empty, number, none, yes] = [
          '',
          42,
          null,
          true,
        ].map((error) => ofKind(run([failure({ error, tool_response: response })]).items, 'tool')[0]);

        // Пустая строка — строка: текста нет, сводки тоже.
        expect(empty?.response?.text).toBe('');
        for (const tool of [number, none, yes]) expect(tool?.response?.images).toEqual([ref(1, 2 * KB)]);
      });
    });

    it('вложенный вызов субагента: пометка в тексте остаётся, images нет', () => {
      const state = run([
        { hook_event_name: 'UserPromptSubmit', prompt: 'go' },
        {
          hook_event_name: 'PreToolUse',
          tool_name: 'Agent',
          tool_use_id: 'a1',
          tool_input: { description: 'look', prompt: 'p', subagent_type: 'Explore' },
        },
        { hook_event_name: 'SubagentStart', agent_id: 'ag1', agent_type: 'Explore' },
        post('c1', response, 'ag1'),
        post('t1', response),
      ]);
      const agent = ofKind(state.items, 'agent')[0] as FeedAgent;
      const child = agent.children[0] as FeedTool;

      expect(child.response?.text).toBe('Took a screenshot\n[image png, 2 KB]');
      expect('images' in (child.response ?? {})).toBe(false);
      // Основной вызов того же хода — с images.
      expect((ofKind(state.items, 'tool')[0] as FeedTool).response?.images).toEqual([ref(1, 2 * KB)]);
    });
  });
});

describe('пароль browser_auth в ленте закрыт', () => {
  const AT = '2026-12-23T00:00:00.000Z';
  const input = { tab: 't1', host: 'stand.test', username: 'login-7f3a', password: 'pass-9c1e' };
  const shown = { ...input, password: '•••' };
  const inputFor = (name: string, raw: Record<string, unknown>) => newTool('u1', name, raw, AT, null).input;

  // Claude и Codex; Qwen (имя внутри обёртки) и Kimi — то же; Grok; OpenCode.
  it.each(['mcp__parley__browser_auth', 'parley__browser_auth', '(Parley) Browser Auth', 'parley_browser_auth', 'browser_auth'])('имя %s', (name) => {
    expect(inputFor(name, input)).toEqual(shown);
    expect(newTool('u1', name, input, AT, 'agent-1').input).toEqual(shown);
  });

  it('обёртка use_tool у Grok: пароль внутри tool_input', () => {
    expect(inputFor('use_tool', { tool_name: 'parley__browser_auth', tool_input: input })).toEqual({ tool_name: 'parley__browser_auth', tool_input: shown });
  });

  it('имя узнано и пришла обёртка: закрыты оба уровня', () => {
    const wrapped = { variant: 'UseTool', tool_name: 'parley__browser_auth', password: 'pass-9c1e', tool_input: input };
    expect(inputFor('parley__browser_auth', wrapped)).toEqual({ ...wrapped, password: '•••', tool_input: shown });
  });

  it.each([
    ['пароль строкой', `await tools.parley.browser_auth({ tab: "t1", password: 'pass-9c1e' })`],
    ['пароль после комментария', `await tools.parley.browser_auth({ password: /* stand */ "pass-9c1e" })`],
    ['доступ через скобки', `await tools.parley["browser_auth"]({ password: "pass-9c1e" })`],
    ['пароль в переменной', `const p = "pass-9c1e"; await tools.parley.browser_auth({ password: p })`],
    ['рядом чужой вызов', `await tools.other.sign_in({ password: "keep" }); await tools.parley.browser_auth({ password: "pass-9c1e" })`],
  ])('код execute у OpenCode с browser_auth скрыт весь: %s', (_name, code) => {
    expect(inputFor('execute', { code, timeout: 5 })).toEqual({ code: '// hidden by Parley: this code calls browser_auth and may hold a password', timeout: 5 });
  });

  it('код execute без browser_auth не меняется', () => {
    const code = 'await tools.other.sign_in({ password: "keep" })';
    expect(inputFor('execute', { code })).toEqual({ code });
  });

  it('password другого инструмента не меняется', () => {
    for (const name of ['mcp__notparley__browser_auth', 'mcp__other__browser_auth_x', 'mcp__parley__browser_action', 'Bash']) expect(inputFor(name, input)).toEqual(input);
  });

  it('вход без password и с нестроковым password ленту не ломает', () => {
    const name = 'mcp__parley__browser_auth';
    expect(inputFor(name, { tab: 't1' })).toEqual({ tab: 't1' });
    expect(inputFor(name, { password: 12 })).toEqual({ password: '•••' });
    expect(inputFor('use_tool', { tool_name: 'parley__browser_auth', tool_input: null })).toEqual({ tool_name: 'parley__browser_auth', tool_input: null });
  });

  it('хуки: вызов и карточка разрешения без пароля, карточка закрывается по завершении вызова', () => {
    const call = { tool_name: 'mcp__parley__browser_auth', tool_input: input };
    const events = [
      { hook_event_name: 'UserPromptSubmit', prompt: 'go' },
      { hook_event_name: 'PreToolUse', tool_use_id: 'u1', ...call },
      { hook_event_name: 'PermissionRequest', ...call },
      { hook_event_name: 'PostToolUse', tool_use_id: 'u1', tool_response: 'ok', ...call },
    ];
    const state = events.reduce<FeedState>((current, event) => applyHookEvent(current, event, AT).state, emptyFeedState());
    expect(JSON.stringify(state)).not.toContain('pass-9c1e');
    expect(state.items.find((item) => item.kind === 'permission')).toMatchObject({ toolUseId: 'u1', state: 'elsewhere' });
  });
});

describe('agents do not stay running', () => {
  const AT = '2026-10-01T10:00:00.000Z';
  const run = (events: Record<string, unknown>[], from = emptyFeedState()): FeedState =>
    events.reduce<FeedState>((state, ev) => applyHookEvent(state, ev, AT).state, from);
  const spawn = (id: string, background = false) => [
    { hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_use_id: `t-${id}`, tool_input: { prompt: 'p', ...(background ? { run_in_background: true } : {}) } },
    { hook_event_name: 'SubagentStart', agent_id: id, agent_type: 'general-purpose' },
  ];
  const statuses = (state: FeedState) => ofKind(state.items, 'agent').map((agent) => [agent.agentId, agent.status]);
  const listed = (...ids: string[]) => ids.map((id) => ({ id, type: 'subagent', status: 'running' }));
  const two = () => run([{ hook_event_name: 'UserPromptSubmit', prompt: 'go' }, ...spawn('fg'), ...spawn('bg', true)]);

  it('a `stopped` task notification fails the card', () => {
    const state = run([{
      hook_event_name: 'UserPromptSubmit',
      prompt: '<task-notification><task-id>bg</task-id><status>stopped</status></task-notification>',
    }], two());
    expect(statuses(state)).toEqual([['fg', 'running'], ['bg', 'failed']]);
  });

  it('a parent Stop finishes the agents missing from the snapshot and keeps the listed one', () => {
    const state = run([{ hook_event_name: 'Stop', background_tasks: listed('bg') }], two());
    expect(statuses(state)).toEqual([['fg', 'done'], ['bg', 'running']]);
  });

  it('a Stop without a snapshot says nothing about the agents', () => {
    const state = run([{ hook_event_name: 'Stop' }], two());
    expect(statuses(state)).toEqual([['fg', 'running'], ['bg', 'running']]);
  });

  it('StopFailure without a snapshot fails only the foreground agents', () => {
    const state = run([{ hook_event_name: 'StopFailure', error: 'rate_limit' }], two());
    expect(statuses(state)).toEqual([['fg', 'failed'], ['bg', 'running']]);
  });

  it.each([
    { hook_event_name: 'SessionEnd', reason: 'other' },
    { hook_event_name: 'SessionStart', source: 'resume' },
  ])('$hook_event_name fails every running agent', (event) => {
    expect(statuses(run([event], two()))).toEqual([['fg', 'failed'], ['bg', 'failed']]);
  });

  it('a background agent outlives /clear until its SubagentStop', () => {
    const cleared = run([
      { hook_event_name: 'SessionEnd', reason: 'clear' },
      { hook_event_name: 'SessionStart', source: 'clear' },
    ], two());
    expect(statuses(cleared)).toEqual([['fg', 'failed'], ['bg', 'running']]);
    const stopped = run([{ hook_event_name: 'SubagentStop', agent_id: 'bg', agent_type: 'general-purpose' }], cleared);
    expect(statuses(stopped)).toEqual([['fg', 'failed'], ['bg', 'done']]);
  });

  it('a compaction restart keeps the agents', () => {
    const state = run([{ hook_event_name: 'SessionStart', source: 'compact' }], two());
    expect(statuses(state)).toEqual([['fg', 'running'], ['bg', 'running']]);
  });

  it('an interrupted turn fails foreground agents; a process exit fails all', () => {
    expect(statuses(closeFeedTurn(two(), AT, { interrupted: true, agents: 'foreground' }).state))
      .toEqual([['fg', 'failed'], ['bg', 'running']]);
    expect(statuses(closeFeedTurn(two(), AT, { agents: 'all' }).state))
      .toEqual([['fg', 'failed'], ['bg', 'failed']]);
    expect(statuses(closeFeedTurn(two(), AT).state)).toEqual([['fg', 'running'], ['bg', 'running']]);
  });

  it('a Codex agent outlives the parent turn', () => {
    let state = applyCodexHookEvent(emptyFeedState(), { hook_event_name: 'UserPromptSubmit', prompt: 'go' }, AT).state;
    state = applyCodexHookEvent(state, { hook_event_name: 'SubagentStart', agent_id: 'cx', agent_type: 'worker' }, AT).state;
    state = applyCodexHookEvent(state, { hook_event_name: 'Stop' }, AT).state;
    expect(statuses(state)).toEqual([['cx', 'running']]);
  });
});
