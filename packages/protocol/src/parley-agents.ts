/**
 * Протокол агентов Parley: файлы `<дом>/agents/<stem>.md` (список, чтение, запись, удаление), запуски, расписания и событие `agents.changed`.
 * Значения из core не импортируются: пределы здесь — копия `parley-agents/file.ts`, совпадение сверяет тест хоста.
 */

import { z } from 'zod';
import type { DispatchView } from './board-dispatch.js';
import type { SessionRef } from './types.js';

// Копия пределов `core/src/parley-agents/file.ts`; совпадение сверяет тест хоста.
const AGENT_MODES = ['reads', 'session', 'own'] as const;
/** Копия `AGENT_ROLES` из core: протокол от core не зависит. */
const AGENT_ROLES = ['architect', 'product', 'builder', 'tester', 'reviewer', 'analyst'] as const;
const AGENT_COLORS = ['clay', 'olive', 'slate', 'plum', 'ochre', 'teal'] as const;
const AGENT_PROVIDER_MAX = 64;
const AGENT_MODEL_MAX = 200;

const stem = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/);
const mode = z.enum(AGENT_MODES).optional();
const color = z.enum(AGENT_COLORS).optional();
const provider = z.string().min(1).max(AGENT_PROVIDER_MAX).optional();
const model = z.string().min(1).max(AGENT_MODEL_MAX).optional();
const role = z.enum(AGENT_ROLES).optional();
/** Отпечаток записи, который видел вызывающий; `null` — записи ещё не было. С ним ответ несёт новый отпечаток. Окно его не шлёт. */
const seen = z.string().max(64).nullable().optional();
const activityState = z.enum(['queued', 'running', 'waits', 'done', 'nothing', 'failed', 'cancelled']);

export const scheduleWhenSchema = z.union([
  z.strictObject({ every: z.number() }),
  z.strictObject({ at: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/), days: z.array(z.number().int().min(1).max(7)).min(1).max(7) }),
]);
export type ScheduleWhen = z.infer<typeof scheduleWhenSchema>;
export type ScheduleKind = 'timer' | 'column';
export type ScheduleExpiryDays = 7 | 30;

export const parleyAgentsMethodSchemas = {
  'agents.list': z.object({}),
  'agents.get': z.object({ stem }),
  'agents.create': z.object({
    name: z.string().min(1).max(80),
    // Пустое описание — не ошибка: хост берёт первую строку инструкций (так же у `agents.save` и принятия предложения).
    description: z.string().max(300).optional(),
    mode,
    color,
    provider,
    model,
    role,
    tools: z.array(z.enum(['files', 'git'])).max(2),
    instructions: z.string().min(1).max(32768),
  }),
  'agents.save': z.object({
    stem,
    name: z.string().min(1).max(80),
    description: z.string().max(300).optional(),
    tools: z.array(z.enum(['files', 'git'])).max(2),
    instructions: z.string().min(1).max(32768),
    mode,
    color,
    provider,
    model,
    role,
    replace: z.boolean(),
    seen,
  }),
  'agents.delete': z.object({ stem, seen }),
  'agents.proposals': z.object({}),
  // Пределы полей правки — те же, что у `agents.save`.
  'agents.acceptProposal': z.object({
    id: z.string().min(1),
    edit: z.object({
      stem: stem.optional(),
      name: z.string().min(1).max(80).optional(),
      description: z.string().max(300).optional(),
      tools: z.array(z.enum(['files', 'git'])).max(2).optional(),
      instructions: z.string().min(1).max(32768).optional(),
      mode,
      color,
      provider,
      model,
      role,
    }).optional(),
    // Окно показало расписание предложения: без этого принять предложение с расписанием нельзя.
    schedule: z.literal(true).optional(),
    // Согласие человека на полный доступ расписания сессионного агента; предложение его не несёт.
    fullAccess: z.boolean().optional(),
  }),
  'agents.returnProposal': z.object({ id: z.string().min(1), projectPath: z.string().min(1), note: z.string().trim().min(1).max(2000) }),
  'agents.dismissProposal': z.object({ id: z.string().min(1) }),
  // Длину задания (1–2000 после обрезки пробелов) проверяет обработчик своей ошибкой: схема её не дублирует.
  'agents.runNow': z.union([
    z.object({
      stem, projectPath: z.string().min(1), workId: z.string().regex(/^w-\d+$/).max(128).optional(),
      task: z.string(), provider: z.string().min(1), model: z.string().min(1).optional(),
      accept: z.array(z.enum(['run', 'card'])).optional(),
      seen,
      draft: z.never().optional(),
    }),
    z.strictObject({
      draft: z.strictObject({
        name: z.string().min(1).max(80),
        instructions: z.string().min(1).max(32768),
        tools: z.array(z.enum(['files', 'git'])).max(2),
      }),
      projectPath: z.string().min(1), task: z.string(), provider: z.string().min(1), model: z.string().min(1).optional(),
    }),
  ]),
  'agents.runScheduleNow': z.strictObject({ id: z.string().min(1), seen }),
  'agents.runs': z.object({ scheduleId: z.string().min(1).optional(), limit: z.number().int().min(1).max(200).optional() }),
  'agents.scheduleHistory': z.object({ scheduleId: z.string().min(1), limit: z.number().int().min(1).max(200).optional() }),
  'agents.activity': z.object({ state: activityState.optional(), limit: z.number().int().min(1).max(200).optional() }),
  'agents.run': z.object({ runId: z.string().min(1) }),
  'agents.runSteps': z.object({ runId: z.string().min(1), afterSeq: z.number().int().nonnegative().optional() }),
  'agents.cancelRun': z.object({ runId: z.string().min(1) }),
  'agents.changes': z.object({}),
  'agents.undoChange': z.strictObject({ id: z.string().min(1) }),
  // Полный доступ — отдельное согласие человека, как в `agents.acceptProposal`.
  'agents.acceptChange': z.strictObject({ id: z.string().min(1), fullAccess: z.literal(true).optional() }),
  'agents.dismissChange': z.strictObject({ id: z.string().min(1) }),
  'agents.schedules': z.object({}),
  // Границы интервала, длину задания, модель, провайдера и предел числа расписаний проверяет обработчик своими ошибками: пределы живут в хосте.
  'agents.saveSchedule': z.object({
    id: z.string().min(1).nullable(),
    agent: stem,
    projectPath: z.string().min(1),
    task: z.string(),
    provider: z.string().min(1),
    model: z.string().min(1).nullable(),
    // everyMinutes остаётся входом для окон до Agents v2.
    everyMinutes: z.number().optional(),
    when: scheduleWhenSchema.nullable().optional(),
    name: z.string().trim().max(80).nullable().optional(),
    kind: z.enum(['timer', 'column']).optional(),
    columnKey: z.enum(['in-progress', 'review']).nullable().optional(),
    workId: z.string().regex(/^w-\d+$/).max(128).nullable().optional(),
    expiresDays: z.union([z.literal(7), z.literal(30)]).optional(),
    startWithoutMe: z.boolean().optional(),
    sessionAccess: z.literal('full').optional(),
    seen,
  }).refine((params) => params.kind === 'column'
    ? params.columnKey != null && params.when == null && params.sessionAccess === undefined
    : params.columnKey == null && (params.when != null || params.everyMinutes !== undefined)),
  'agents.setSchedule': z.object({ id: z.string().min(1), state: z.enum(['active', 'paused']), seen }),
  'agents.deleteSchedule': z.object({ id: z.string().min(1), seen }),
} as const;

export type AgentMode = (typeof AGENT_MODES)[number];
export type AgentColor = (typeof AGENT_COLORS)[number];
export type AgentRole = (typeof AGENT_ROLES)[number];

export interface AgentSummary {
  stem: string;
  /** `parley:${stem}` */
  id: string;
  name: string;
  description: string;
  tools: string[];
  mode: AgentMode;
  color: AgentColor;
  provider?: string;
  model?: string;
  role?: AgentRole;
  /** sha256 (hex) текста файла без строк `model` и `role`. */
  hash: string;
}

export interface AgentDetail extends AgentSummary {
  instructions: string;
}

/** Изменение, которое агент внёс или предложил (этап 4, задача 4.3): строка в Agents. */
export interface AgentChangeView {
  id: string;
  state: 'running' | 'unknown' | 'proposed' | 'applied' | 'undone';
  action: 'create' | 'edit' | 'delete' | 'run' | 'pause' | 'resume';
  object: 'agent' | 'schedule' | 'vendor';
  objectId: string | null;
  /** Имя записи на момент изменения; `null` — тогда оно не записано (у расписания без имени, у запуска). */
  name: string | null;
  why: string;
  /** Слова человека, по которым действие выполнено. */
  request: string | null;
  reason: 'asked' | 'not-confirmed' | 'key-address' | 'full-access' | null;
  by: { projectPath: string; workId: string; sessionId: string };
  createdAt: string;
  updatedAt: string;
  fields: { field: string; before: unknown; after: unknown }[];
  /** Сохранённый ключ провайдера уйдёт на другой адрес. */
  keyAddress: { before: string; after: string } | null;
  /** Принять можно только с согласием на полный доступ. */
  fullAccess: boolean;
}

/** Предложение агента, которое показывает окно: поля сохранённого предложения без поисков по сессиям. */
export interface AgentProposalView {
  id: string;
  stem: string;
  name: string;
  description: string;
  tools: string[];
  instructions: string;
  why: string;
  by: { workId: string; sessionId: string } | null;
  createdAt: string;
  /** Поля ниже хост старше не шлёт. */
  provider?: string;
  model?: string;
  mode?: AgentMode;
  schedule?: {
    when: { every: number } | { at: string; days: number[] };
    task: string;
    projectPath: string;
    workId: string;
    /** Первый запуск, если принять сейчас; ISO. */
    firstRunAt: string;
  };
  version?: number;
  returned?: { note: string; at: string };
}

export type AgentRunState = 'queued' | 'running' | 'done' | 'nothing' | 'needs_human' | 'failed' | 'interrupted' | 'skipped';

/** Запись запуска без списка вызовов инструментов: так её отдаёт `agents.runs`. */
export interface AgentRunView {
  id: string;
  scheduleId: string | null;
  agent: string;
  agentHash: string;
  projectPath: string;
  task: string;
  provider: string;
  model: string | null;
  trigger: 'manual' | 'schedule';
  state: AgentRunState;
  /** Код причины сбоя, пропуска или отмены; `null` — причины нет. */
  reason: string | null;
  summary: string;
  toolCalls: number;
  usage: { inputTokens: number | null; outputTokens: number | null; costUsd: number | null } | null;
  maxMinutes: number;
  createdAt: string;
  startedAt: string | null;
  endedAt: string | null;
}

export type AgentActivityState = z.infer<typeof activityState>;

export interface AgentActivityItem {
  kind: 'run' | 'card';
  id: string;
  /** Stem агента или метка черновика на языке клиента (`(draft)`) для пробного запуска. */
  agent: string;
  title: string;
  /** Вендор и модель запуска; у старого хоста полей нет. */
  provider?: string;
  model?: string | null;
  source: { kind: 'run' | 'schedule' | 'card' | 'rule'; name?: string };
  state: AgentActivityState;
  startedAt: string;
  endedAt?: string;
  /** startedAt is the creation time when the run has never started. */
  notStarted?: true;
  cardId?: string;
  /** Full card description when the board has one. */
  task?: string;
  reason?: string;
  /** Dispatch outcome detail, localized where the stored reason supports it. */
  detail?: string;
  /** Stored session summary, if available. Read-run reports use agents.run. */
  summary?: string;
  sessionRef?: SessionRef;
}

/** Подробности запуска: запись и список вызовов инструментов (имя, исход, время). */
export interface AgentRunDetail extends AgentRunView {
  toolRefs: Array<{ tool: string; ok: boolean; at: number }>;
}

/** Причина паузы расписания; копия `PAUSE_REASONS` хоста, совпадение сверяет тест хоста. */
export type SchedulePauseReason = 'human' | 'failures' | 'needs-human' | 'expired' | 'agent-changed' | 'agent-missing' | 'tool-escape' | 'workspace-archived' | 'dispatch-failed' | 'needs-you' | 'session-unavailable' | 'target-unavailable' | 'resave-required';

/** Расписание автономных запусков агента и то, что окну нужно рядом с ним. */
export interface ScheduleView {
  id: string;
  /** Имя файла агента (stem). */
  agent: string;
  agentHash: string;
  projectPath: string;
  task: string;
  provider: string;
  model: string | null;
  everyMinutes: number;
  when: ScheduleWhen | null;
  name: string | null;
  kind: ScheduleKind;
  columnKey: string | null;
  workId: string | null;
  expiresDays: ScheduleExpiryDays;
  startWithoutMe: boolean;
  maxMinutes: number;
  state: 'active' | 'paused';
  pauseReason: SchedulePauseReason | null;
  nextDueAt: string;
  expiresAt: string;
  failures: number;
  createdAt: string;
  updatedAt: string;
  /** Имя агента из его файла; `null` — файла нет или он неверен. */
  agentName: string | null;
  /** У расписания есть живой запуск или карточка. */
  running: boolean;
  /** Id запуска расписания в очереди или на ходу — того, что можно отменить; `null` — живого запуска нет. Окно его не угадывает. */
  aliveRunId: string | null;
  /** Последняя запись запуска расписания (в том числе пропуск); `null` — запусков не было. */
  lastRun: AgentRunView | null;
  lastDispatch?: DispatchView;
  aliveDispatchId?: string;
}

export interface ParleyAgentsMethodResults {
  'agents.list': { dir: string; agents: AgentSummary[]; invalid: Array<{ file: string; code: string }>; modesReady: AgentMode[] };
  'agents.get': { agent: AgentDetail | null };
  'agents.create': { stem: string };
  'agents.save': { status: 'saved'; id: string; seen?: string | null } | { status: 'exists' };
  'agents.delete': { ok: true };
  'agents.proposals': { proposals: AgentProposalView[] };
  'agents.acceptProposal': { status: 'saved'; id: string } | { status: 'exists' };
  'agents.returnProposal': { ok: true };
  'agents.dismissProposal': { ok: true };
  'agents.changes': { changes: AgentChangeView[] };
  /** `resume` — столько расписаний агента остались на паузе из-за отменённой правки: возобновить их должен человек. */
  'agents.undoChange': { ok: true; resume: number };
  'agents.acceptChange': { ok: true };
  'agents.dismissChange': { ok: true };
  'agents.runNow': { kind: 'run'; runId: string } | { kind: 'card'; cardId: string; dispatchId: string };
  'agents.runScheduleNow': ParleyAgentsMethodResults['agents.runNow'];
  'agents.runs': { runs: AgentRunView[] };
  'agents.scheduleHistory': { runs: AgentRunView[]; dispatches: DispatchView[] };
  'agents.activity': {
    items: AgentActivityItem[];
    /** По всем записям, начатым за последние сутки, независимо от фильтра и лимита. */
    counters: { running: number; waits: number; failed: number };
    /** Последнее состояние по stem агента до фильтра и лимита ленты. */
    latestByAgent?: Record<string, AgentActivityState>;
  };
  'agents.run': { run: AgentRunDetail | null };
  'agents.runSteps': { steps: Array<{
    seq: number;
    kind: 'tool' | 'note';
    tool: string | null;
    ok: boolean | null;
    input: string | null;
    output: string | null;
    startedAt: number;
    durationMs: number | null;
  }> };
  'agents.cancelRun': { ok: boolean };
  /**
   * Бюджет автономных запусков на машину. `spentMinutes` — только потраченное за последние 24 часа; `reservedMinutes` — уже обещанное
   * (ждущие запуски целиком, идущие по остатку своего предела). Планировщик сверяет с `limitMinutes` их сумму.
   */
  'agents.schedules': { schedules: ScheduleView[]; budget: { spentMinutes: number; reservedMinutes: number; limitMinutes: number } };
  'agents.saveSchedule': { id: string; seen?: string | null };
  'agents.setSchedule': { ok: true; seen?: string | null };
  'agents.deleteSchedule': { ok: true };
}

/** Что изменилось: файлы агентов, их запуски или расписания. */
export interface ParleyAgentsEvents {
  'agents.changed': { what: 'agents' | 'runs' | 'schedules' | 'changes' } | { what: 'run-steps'; runId: string };
}
