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

export interface ParleyAgentsMethodResults {
  'agents.list': { dir: string; agents: AgentSummary[]; invalid: Array<{ file: string; code: string }> };
  'agents.get': { agent: AgentDetail | null };
  'agents.save': { status: 'saved'; id: string } | { status: 'exists' };
  'agents.delete': { ok: true };
}

/** Что изменилось: файлы агентов, их запуски или расписания. */
export interface ParleyAgentsEvents {
  'agents.changed': { what: 'agents' | 'runs' | 'schedules' };
}
