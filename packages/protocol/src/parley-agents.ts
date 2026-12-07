/**
 * Протокол агентов Parley: файлы `<дом>/agents/<stem>.md` (список, чтение, запись, удаление) и событие `agents.changed`.
 * Значения из core не импортируются: пределы здесь — копия `parley-agents/file.ts`, совпадение сверяет тест хоста.
 */

import { z } from 'zod';

const stem = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/);

export const parleyAgentsMethodSchemas = {
  'agents.list': z.object({}),
  'agents.get': z.object({ stem }),
  'agents.save': z.object({
    stem,
    name: z.string().min(1).max(80),
    description: z.string().min(1).max(300),
    tools: z.array(z.enum(['files', 'git'])).max(2),
    instructions: z.string().min(1).max(32768),
    replace: z.boolean(),
  }),
  'agents.delete': z.object({ stem }),
  // Длину задания (1–2000 после обрезки пробелов) проверяет обработчик своей ошибкой: схема её не дублирует.
  'agents.runNow': z.object({ stem, projectPath: z.string().min(1), task: z.string(), provider: z.string().min(1), model: z.string().min(1).optional() }),
  'agents.runs': z.object({ scheduleId: z.string().min(1).optional(), limit: z.number().int().min(1).max(200).optional() }),
  'agents.run': z.object({ runId: z.string().min(1) }),
  'agents.cancelRun': z.object({ runId: z.string().min(1) }),
} as const;

export interface AgentSummary {
  stem: string;
  /** `parley:${stem}` */
  id: string;
  name: string;
  description: string;
  tools: string[];
  /** sha256 (hex) текста файла. */
  hash: string;
}

export interface AgentDetail extends AgentSummary {
  instructions: string;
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

/** Подробности запуска: запись и список вызовов инструментов (имя, исход, время). */
export interface AgentRunDetail extends AgentRunView {
  toolRefs: Array<{ tool: string; ok: boolean; at: number }>;
}

export interface ParleyAgentsMethodResults {
  'agents.list': { dir: string; agents: AgentSummary[]; invalid: Array<{ file: string; code: string }> };
  'agents.get': { agent: AgentDetail | null };
  'agents.save': { status: 'saved'; id: string } | { status: 'exists' };
  'agents.delete': { ok: true };
  'agents.runNow': { runId: string };
  'agents.runs': { runs: AgentRunView[] };
  'agents.run': { run: AgentRunDetail | null };
  'agents.cancelRun': { ok: boolean };
}

/** Что изменилось: файлы агентов, их запуски или расписания. */
export interface ParleyAgentsEvents {
  'agents.changed': { what: 'agents' | 'runs' | 'schedules' };
}
