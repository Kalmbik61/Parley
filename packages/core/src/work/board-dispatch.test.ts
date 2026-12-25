import { describe, expect, it } from 'vitest';
import {
  ALIVE_STATES, BOARD_ATTEMPTS_MAX, BOARD_BRIEF_MAX, BOARD_LEASE_IDLE_MS, BOARD_OVERDUE_MAX_MS,
  BOARD_REPORT_GRACE_MS, BOARD_RETURN_TRIES_MAX, BOARD_RETRIES_MAX, BOARD_RUNS_ALIVE_MAX, BOARD_START_DELAY_MS,
  BOARD_START_SPACING_MS, BOARD_STARTS_PER_HOUR, BOARD_TICK_MS, BOARD_WAIT_MAX_MS, BOARD_WAITING_MAX, BOARD_WAKE_DELAY_MS,
  RULE_PROMPT_MAX, aliveRunsList, aliveRunsText, catchUp, recipeBrief, recipeKey, recordTag, reviewTask, ruleOnMove,
  runVerdict, sessionLabel, startDecision, startText, OWN_COPY_MAX_MINUTES, OWN_NOTHING_CHANGED, ownBranch, ownCaptureDetail, ownNeedReason,
  type ColumnRule, type DispatchRow, type RunObservation, type StartGate,
} from './board-dispatch.js';
import { boardCardMessage } from './board-card.js';

const NOW = Date.parse('2026-12-08T12:00:00.000Z');
const iso = (ms: number): string => new Date(ms).toISOString();

function row(over: Partial<DispatchRow> = {}): DispatchRow {
  return {
    id: 'bd7', cardProjectPath: '/p', workProjectPath: '/p', cardId: 'b-012', workId: 'w-0042', trigger: 'delegate',
    target: { kind: 'role', role: 'builtin:executor' }, provider: 'claude', model: null, worktree: false, prompt: '',
    state: 'running', reason: null, detail: '', startAt: iso(NOW - 60_000), attempts: 1, retries: 0, returnTo: null,
    returnTries: 0, seenResult: null, seenSummaryHash: null, label: null, runRef: 'w-0042/s-900', lastSeenAt: iso(NOW - 1000),
    ackAt: null, doneAt: null, createdAt: iso(NOW - 600_000), updatedAt: iso(NOW - 1000), ...over,
  };
}

function obs(over: Partial<RunObservation> = {}, session: Partial<NonNullable<RunObservation['session']>> | null = {}): RunObservation {
  return {
    card: 'in-progress', takenByRun: true,
    session: session === null ? null : {
      lifecycle: 'active', result: null, resultAt: null, summaryFirstLine: '', wakeBlockedSince: null, waitsForHuman: false, ...session,
    },
    room: null, lastSignAt: NOW - 1000, reportChanged: false, ...over,
  };
}

const gate = (over: Partial<StartGate> = {}): StartGate => ({
  now: NOW, startsLastHour: 0, aliveRuns: 0, lastStartAt: null, budgetFits: true, ...over,
});

describe('числа', () => {
  it('держат значения спеки', () => {
    expect([BOARD_START_DELAY_MS, BOARD_STARTS_PER_HOUR, BOARD_RUNS_ALIVE_MAX, BOARD_WAITING_MAX, BOARD_WAIT_MAX_MS,
      BOARD_ATTEMPTS_MAX, BOARD_RETRIES_MAX, BOARD_RETURN_TRIES_MAX, BOARD_START_SPACING_MS, BOARD_LEASE_IDLE_MS,
      BOARD_TICK_MS, BOARD_WAKE_DELAY_MS, BOARD_REPORT_GRACE_MS, BOARD_OVERDUE_MAX_MS, BOARD_BRIEF_MAX]).toEqual([
      120_000, 6, 3, 20, 86_400_000, 3, 5, 5, 30_000, 7_200_000, 60_000, 60_000, 600_000, 1_800_000, 4096]);
  });
  it('агент own (задача 11.4): предел 60 минут, ветка попытки, причина по виду need', () => {
    expect(OWN_COPY_MAX_MINUTES).toBe(60);
    expect(ownBranch('b-014', 2)).toBe('agent/b-014-2');
    expect((['approval', 'question', 'startup', 'sign-in', 'limit'] as const).map(ownNeedReason))
      .toEqual(['asked-approval', 'asked-question', 'asked-question', 'sign-in', 'limit']);
  });
  it('агент own: detail итога — без изменений и число пропущенных вложенных репозиториев', () => {
    expect(ownCaptureDetail(true, 0)).toBe('');
    expect(ownCaptureDetail(false, 0)).toBe(OWN_NOTHING_CHANGED);
    expect(ownCaptureDetail(true, 1)).toBe('Skipped 1 nested git repository');
    expect(ownCaptureDetail(false, 3)).toBe('Nothing changed. Skipped 3 nested git repositories');
  });
  it('живые состояния', () => {
    expect([...ALIVE_STATES].sort()).toEqual(['capturing', 'needs-you', 'returning', 'running', 'starting', 'waiting']);
  });
});

describe('ruleOnMove', () => {
  const rule: ColumnRule = {
    column: 'review', target: { kind: 'role', role: 'builtin:executor' },
    provider: 'claude', prompt: 'Review the work.', worktree: false,
  };

  it('ход агента только предлагает запуск', () => {
    expect(ruleOnMove(rule, { from: 'in-progress', to: 'review', by: 'agent' })).toEqual({ start: false, offer: true });
  });

  it('ход человека в колонку с правилом запускает его', () => {
    expect(ruleOnMove(rule, { from: 'in-progress', to: 'review', by: 'human' })).toEqual({ start: true });
  });

  it('без подходящего правила или смены колонки ничего не происходит', () => {
    expect(ruleOnMove(null, { from: 'in-progress', to: 'review', by: 'human' })).toEqual({ start: false, offer: false });
    expect(ruleOnMove(rule, { from: 'review', to: 'done', by: 'agent' })).toEqual({ start: false, offer: false });
    expect(ruleOnMove(rule, { from: 'review', to: 'review', by: 'human' })).toEqual({ start: false, offer: false });
  });
});

describe('reviewTask', () => {
  const card = { id: 'b-012', title: 'Card', details: 'Details', project: 'Project' };
  const prompt = 'Review the work.';

  it('складывает правило, карточку и первые 2000 знаков отчёта', () => {
    const report = 'r'.repeat(2000);
    expect(RULE_PROMPT_MAX).toBe(4096);
    expect(reviewTask(card, prompt, { label: 'Executor', summary: report + 'tail' })).toBe(
      `${prompt}\n\n${boardCardMessage(card)}\n\nHanded in by Executor: ${report}`,
    );
    expect(reviewTask(card, prompt, null)).toBe(`${prompt}\n\n${boardCardMessage(card)}`);
  });

  it('обрезает весь текст до 8000 знаков', () => {
    const longCard = { ...card, details: 'd'.repeat(9000) };
    expect(reviewTask(longCard, prompt, null)).toBe(`${prompt}\n\n${boardCardMessage(longCard)}`.slice(0, 8000));
  });
});

describe('startDecision', () => {
  it('всё свободно — старт', () => {
    expect(startDecision(row({ attempts: 0 }), gate())).toEqual({ start: true });
  });
  it('каждый предел — своя причина', () => {
    expect(startDecision(row({ attempts: 3 }), gate())).toEqual({ start: false, reason: 'attempts-used' });
    expect(startDecision(row(), gate({ startsLastHour: 6 }))).toEqual({ start: false, reason: 'limit-hour' });
    expect(startDecision(row(), gate({ aliveRuns: 3 }))).toEqual({ start: false, reason: 'limit-alive' });
    expect(startDecision(row(), gate({ lastStartAt: NOW - 29_999 }))).toEqual({ start: false, reason: 'spacing' });
    expect(startDecision(row(), gate({ lastStartAt: NOW - 30_000 }))).toEqual({ start: true });
  });
  it('бюджет не помещается — limit-work', () => {
    expect(startDecision(row(), gate({ budgetFits: false }))).toEqual({ start: false, reason: 'limit-work' });
  });
  it('порядок: попытки, час, живые, пауза, бюджет', () => {
    const all = gate({ startsLastHour: 6, aliveRuns: 3, lastStartAt: NOW, budgetFits: false });
    expect(startDecision(row({ attempts: 3 }), all)).toMatchObject({ reason: 'attempts-used' });
    expect(startDecision(row(), all)).toMatchObject({ reason: 'limit-hour' });
    expect(startDecision(row(), { ...all, startsLastHour: 0 })).toMatchObject({ reason: 'limit-alive' });
    expect(startDecision(row(), { ...all, startsLastHour: 0, aliveRuns: 0 })).toMatchObject({ reason: 'spacing' });
  });
});

describe('runVerdict', () => {
  it.each(['delegate', 'run', 'schedule'] as const)('%s: карточка определяет отмену, сдачу и возврат', (trigger) => {
    const r = row({ trigger });
    expect(runVerdict(r, obs({ takenByRun: false }), NOW)).toEqual({ kind: 'cancelled' });
    expect(runVerdict(r, obs({ card: 'review' }), NOW)).toEqual({ kind: 'done' });
    expect(runVerdict(r, obs({}, { lifecycle: 'closed' }), NOW)).toEqual({
      kind: 'dead', reason: 'session-closed', returnCard: true,
    });
  });
  it('1: карточку увели — cancelled, кроме rule:review', () => {
    expect(runVerdict(row(), obs({ takenByRun: false }), NOW)).toEqual({ kind: 'cancelled' });
    expect(runVerdict(row({ trigger: 'rule:in-progress' }), obs({ takenByRun: false }), NOW)).toEqual({ kind: 'cancelled' });
    expect(runVerdict(row({ trigger: 'rule:review' }), obs({ takenByRun: false, card: 'review' }), NOW)).not.toEqual({ kind: 'cancelled' });
  });
  it('2: review или done — done; для rule:review нужен итог done', () => {
    expect(runVerdict(row(), obs({ card: 'review' }), NOW)).toEqual({ kind: 'done' });
    expect(runVerdict(row(), obs({ card: 'done' }), NOW)).toEqual({ kind: 'done' });
    const r = row({ trigger: 'rule:review' });
    expect(runVerdict(r, obs({ card: 'review' }), NOW)).toEqual({ kind: 'keep', seenAt: null });
    expect(runVerdict(r, obs({ card: 'review' }, { result: 'done' }), NOW)).toEqual({ kind: 'done' });
  });
  it('3: закрытая сессия и архив — смерть; проверяющий карточку не возвращает', () => {
    expect(runVerdict(row(), obs({}, { lifecycle: 'closed' }), NOW)).toEqual({ kind: 'dead', reason: 'session-closed', returnCard: true });
    expect(runVerdict(row({ trigger: 'rule:review' }), obs({ card: 'review' }, { lifecycle: 'closed' }), NOW))
      .toEqual({ kind: 'dead', reason: 'session-closed', returnCard: false });
    const room = { archived: true, liveLead: true, plan: 'active' as const };
    expect(runVerdict(row(), obs({ room }, null), NOW)).toEqual({ kind: 'dead', reason: 'room-archived', returnCard: true });
  });
  it('4: done без карточки после льготы', () => {
    const at = (ago: number) => ({ result: 'done' as const, resultAt: iso(NOW - ago) });
    expect(runVerdict(row(), obs({}, at(BOARD_REPORT_GRACE_MS - 1)), NOW)).toEqual({ kind: 'keep', seenAt: null });
    expect(runVerdict(row(), obs({}, at(BOARD_REPORT_GRACE_MS)), NOW)).toEqual({ kind: 'review-without-card' });
  });
  it('5: failed и wakeBlocked — needs-you, не dead', () => {
    const v = runVerdict(row(), obs({}, { result: 'failed', resultAt: iso(NOW - 5000), summaryFirstLine: 'x'.repeat(300) }), NOW);
    expect(v).toEqual({ kind: 'needs-you', reason: 'reported-failed', detail: 'x'.repeat(200) });
    expect(runVerdict(row(), obs({}, { wakeBlockedSince: iso(NOW - 5000) }), NOW)).toMatchObject({ kind: 'needs-you', reason: 'cannot-wake' });
    expect(runVerdict(row(), obs({ room: { archived: false, liveLead: false, plan: 'active' } }, null), NOW))
      .toMatchObject({ reason: 'room-no-lead' });
    expect(runVerdict(row(), obs({ room: { archived: false, liveLead: true, plan: 'cancelled' } }, null), NOW))
      .toMatchObject({ reason: 'plan-cancelled' });
  });
  it('5: тот же failed после «Keep waiting» — не needs-you', () => {
    const s = { result: 'failed' as const, resultAt: iso(NOW - 5000) };
    expect(runVerdict(row({ ackAt: iso(NOW - 1000) }), obs({}, s), NOW)).toEqual({ kind: 'keep', seenAt: null });
    expect(runVerdict(row({ ackAt: iso(NOW - 9000) }), obs({}, s), NOW)).toMatchObject({ kind: 'needs-you' });
  });
  it('5: отказ вендора — needs-you с его текстом; новый текст обновляет запись, тот же — нет', () => {
    const refused = { failure: { since: iso(NOW - 5000), text: 'API Error: 404' } };
    const waiting = row({ state: 'needs-you', reason: 'vendor-error', detail: 'API Error: 404' });
    expect(runVerdict(row(), obs({}, refused), NOW)).toEqual({ kind: 'needs-you', reason: 'vendor-error', detail: 'API Error: 404' });
    expect(runVerdict(waiting, obs({}, refused), NOW)).toEqual({ kind: 'keep', seenAt: null });
    expect(runVerdict(waiting, obs({}, { failure: { since: iso(NOW - 100), text: 'API Error: 500' } }), NOW)).toMatchObject({ detail: 'API Error: 500' });
    expect(runVerdict(row({ ackAt: iso(NOW - 1000) }), obs({}, refused), NOW)).toEqual({ kind: 'keep', seenAt: null });
  });
  it('5: отказ вендора снимает только новый ход: сама пропажа ошибки — ещё не работа', () => {
    const waiting = row({ state: 'needs-you', reason: 'vendor-error', detail: 'x', lastSeenAt: iso(NOW - 3 * BOARD_LEASE_IDLE_MS) });
    expect(runVerdict(waiting, obs({}, { failure: null, recovered: false }), NOW)).toEqual({ kind: 'keep', seenAt: null });
    expect(runVerdict(waiting, obs({}, { failure: null, recovered: true }), NOW)).toEqual({ kind: 'resumed' });
    expect(runVerdict(row({ state: 'needs-you', reason: 'silent' }), obs({}, { recovered: true }), NOW)).toEqual({ kind: 'keep', seenAt: null });
  });
  it('8: запись уже в needs-you с той же причиной — keep без смены', () => {
    const s = { result: 'failed' as const, resultAt: iso(NOW - 5000) };
    expect(runVerdict(row({ state: 'needs-you', reason: 'reported-failed' }), obs({}, s), NOW)).toEqual({ kind: 'keep', seenAt: null });
  });
  it('sleeping без итога — жива', () => {
    expect(runVerdict(row(), obs({}, { lifecycle: 'sleeping' }), NOW)).toEqual({ kind: 'keep', seenAt: null });
  });
  it('6: ожидание человека — аренда не тикает', () => {
    const old = row({ lastSeenAt: iso(NOW - 10 * BOARD_LEASE_IDLE_MS) });
    expect(runVerdict(old, obs({ lastSignAt: null }, { waitsForHuman: true }), NOW)).toEqual({ kind: 'keep', seenAt: NOW });
  });
  it('7: ровно BOARD_LEASE_IDLE_MS — keep, на 1 мс больше — silent', () => {
    const o = obs({ lastSignAt: null });
    expect(runVerdict(row({ lastSeenAt: iso(NOW - BOARD_LEASE_IDLE_MS) }), o, NOW)).toEqual({ kind: 'keep', seenAt: null });
    expect(runVerdict(row({ lastSeenAt: iso(NOW - BOARD_LEASE_IDLE_MS - 1) }), o, NOW))
      .toEqual({ kind: 'needs-you', reason: 'silent', detail: '' });
  });
  it('7: признак от письма или подтверждения сдвигает отсчёт', () => {
    const old = row({ lastSeenAt: iso(NOW - 3 * BOARD_LEASE_IDLE_MS) });
    expect(runVerdict(old, obs({ lastSignAt: NOW - 1000 }), NOW)).toEqual({ kind: 'keep', seenAt: null });
    expect(runVerdict({ ...old, ackAt: iso(NOW - 1000) }, obs({ lastSignAt: null }), NOW)).toEqual({ kind: 'keep', seenAt: null });
  });
  it('7: смена итога или отчёта — keep, не silent', () => {
    const old = row({ lastSeenAt: iso(NOW - 3 * BOARD_LEASE_IDLE_MS) });
    expect(runVerdict(old, obs({ lastSignAt: null, reportChanged: true }), NOW)).toEqual({ kind: 'keep', seenAt: NOW });
    expect(runVerdict(old, obs({ lastSignAt: null }), NOW)).toMatchObject({ reason: 'silent' });
  });
  it('7: silent у записи уже в needs-you с той же причиной — keep', () => {
    const old = row({ state: 'needs-you', reason: 'silent', lastSeenAt: iso(NOW - 3 * BOARD_LEASE_IDLE_MS) });
    expect(runVerdict(old, obs({ lastSignAt: null }), NOW)).toEqual({ kind: 'keep', seenAt: null });
  });
});

describe('catchUp', () => {
  const min = 60_000;
  it('разрыв 29 мин: созревшая получает новый срок с разводкой', () => {
    const gap = { from: NOW - 29 * min, to: NOW };
    const r = row({ state: 'waiting', startAt: iso(NOW - 10 * min) });
    expect(catchUp(r, gap, 0)).toEqual({ startAt: iso(NOW + BOARD_START_DELAY_MS) });
    expect(catchUp(r, gap, 2)).toEqual({ startAt: iso(NOW + BOARD_START_DELAY_MS + 2 * BOARD_START_SPACING_MS) });
  });
  it('разрыв 31 мин со сроком внутри — expired: overdue', () => {
    const gap = { from: NOW - 31 * min, to: NOW };
    expect(catchUp(row({ state: 'waiting', startAt: iso(NOW - 10 * min) }), gap, 0)).toEqual({ state: 'expired', reason: 'overdue' });
  });
  it('ждала предела 40 мин до разрыва 5 мин — без изменений', () => {
    const gap = { from: NOW - 5 * min, to: NOW };
    expect(catchUp(row({ state: 'waiting', startAt: iso(NOW - 40 * min) }), gap, 0)).toBeNull();
  });
  it('срок позже разрыва — без изменений', () => {
    expect(catchUp(row({ state: 'waiting', startAt: iso(NOW + min) }), { from: NOW - 40 * min, to: NOW }, 0)).toBeNull();
  });
  it('running и needs-you — lastSeenAt = gap.to; starting и returning — null', () => {
    const gap = { from: NOW - 40 * min, to: NOW };
    expect(catchUp(row({ state: 'running' }), gap, 0)).toEqual({ lastSeenAt: iso(NOW) });
    expect(catchUp(row({ state: 'needs-you' }), gap, 0)).toEqual({ lastSeenAt: iso(NOW) });
    expect(catchUp(row({ state: 'starting' }), gap, 0)).toBeNull();
    expect(catchUp(row({ state: 'returning' }), gap, 0)).toBeNull();
  });
});

describe('aliveRunsList', () => {
  it('только список: needs-you помечены, без фразы вокруг', () => {
    expect(aliveRunsList([
      { cardId: 'b-004', needsYou: false }, { cardId: 'b-007', needsYou: true }, { cardId: 'b-011', needsYou: false },
    ])).toBe('b-004, b-007 (waits for you), b-011');
  });
});

describe('aliveRunsText', () => {
  it('называет карточки и помечает needs-you', () => {
    expect(aliveRunsText([
      { cardId: 'b-004', needsYou: false }, { cardId: 'b-007', needsYou: true }, { cardId: 'b-011', needsYou: false },
    ])).toBe('Waits: 3 board runs are already working: b-004, b-007 (waits for you), b-011');
  });
});

describe('тексты', () => {
  const card = { id: 'b-012', title: 'Update zod', details: 'Fix the types', project: 'my_harnas' };
  it('recordTag, метка и ключ уникальны для разных записей одной карточки', () => {
    expect(recordTag('bd7', 1)).toBe('board record bd7-1');
    expect(sessionLabel('b-012', 'Executor', 'bd7', 1)).toBe('b-012 · Executor · bd7-1');
    expect(recipeKey('b-012', 'bd7', 1)).toBe('board:b-012:bd7-1');
    const tags = new Set([recordTag('bd7', 1), recordTag('bd7', 2), recordTag('bd8', 1), recordTag('bd17', 1), recordTag('bd1', 71)]);
    expect(tags.size).toBe(5);
    expect(new Set([sessionLabel('b-012', 'Executor', 'bd7', 1), sessionLabel('b-012', 'Executor', 'bd8', 1)]).size).toBe(2);
    expect(recipeKey('b-012', 'bd7', 1)).toMatch(/^[A-Za-z0-9:_-]{1,200}$/);
  });
  it('startText: первая строка кончается recordTag, затем текст карточки', () => {
    const [first, blank, ...rest] = startText(card, 1, 'bd7').split('\n');
    expect(first).toBe("Started from the board by the person's Delegate (attempt 1 of 3, board record bd7-1).");
    expect(blank).toBe('');
    expect(rest.join('\n')).toContain('Board card b-012 (my_harnas): Update zod');
    expect(startText(card, 2, 'bd7').split('\n')[0]).toContain('attempt 2 of 3, board record bd7-2).');
  });
  it('startText: источник запуска из Agents и расписания', () => {
    expect(startText(card, 1, 'bd7', 'run').split('\n')[0])
      .toBe('Started from the Agents tab (attempt 1 of 3, board record bd7-1).');
    expect(startText(card, 1, 'bd7', 'schedule', 'Daily review').split('\n')[0])
      .toBe('Started by the schedule Daily review (attempt 1 of 3, board record bd7-1).');
  });
  it('recipeBrief: короткий — как есть; длинный — 3900 знаков и хвост, не больше 4096', () => {
    expect(recipeBrief(card)).toContain('Update zod');
    const long = recipeBrief({ ...card, details: 'x'.repeat(10_000) });
    expect(long.length).toBeLessThanOrEqual(BOARD_BRIEF_MAX);
    expect(long.endsWith('The card continues on the board: read it with backlog_list.')).toBe(true);
    expect(long.startsWith('Board card b-012')).toBe(true);
  });
});
