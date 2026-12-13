import { createHash } from 'node:crypto';
import type { AgentSchedule } from './schedule-rules.js';

/** Отпечаток согласованного задания. Режим агента входит в хеш файла. */
export function scheduleFingerprint(schedule: AgentSchedule): string {
  const { agentHash, agent, task, projectPath, provider, model, workId, expiresAt, when } = schedule;
  return createHash('sha256').update(JSON.stringify([agentHash, agent, task, projectPath, provider, model, workId, expiresAt, when])).digest('hex');
}
