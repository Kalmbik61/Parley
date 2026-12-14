import { createHash } from 'node:crypto';
import type { AgentSchedule } from './schedule-rules.js';

/** Отпечаток согласованного задания. Режим агента входит в хеш файла. */
export function scheduleFingerprint(schedule: AgentSchedule): string {
  const { agentHash, agent, task, projectPath, provider, model, workId, expiresAt, when, sessionAccess, name } = schedule;
  const fields = [agentHash, agent, task, projectPath, provider, model, workId, expiresAt, when];
  if (sessionAccess === 'full') fields.push(sessionAccess, name); // Без маркера сохраняем отпечаток прежних запусков.
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex');
}
