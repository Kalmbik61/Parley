/**
 * Отпечатки записей, которые может менять агент: по ним правка и отмена узнают, что запись с тех пор меняли.
 * Сверяет их сам обработчик записи, под своей очередью: между проверкой и записью чужая правка не вклинится.
 */
import { createHash } from 'node:crypto';
import type { CustomProviderRecord } from '@parley/core';
import { HostError } from '../errors.js';
import { hostText } from '../host-text.js';
import type { AgentSchedule } from '../parley-agents/schedule-rules.js';

const sha = (text: string): string => createHash('sha256').update(text).digest('hex');

/** Весь файл: `agent.hash` не замечает смену модели. */
export const agentSeen = (text: string | null): string | null => (text === null ? null : sha(text));

/** Без счётчиков планировщика: очередной запуск запись не меняет. */
export function scheduleSeen(schedule: AgentSchedule | null): string | null {
  if (schedule === null) return null;
  const own = { ...schedule, nextDueAt: null, failures: null, updatedAt: null };
  return sha(JSON.stringify(Object.entries(own).sort(([a], [b]) => (a < b ? -1 : 1))));
}

/** С признаком ключа: появившийся ключ меняет цену смены адреса. */
export const providerSeen = (record: CustomProviderRecord | null, hasKey: boolean): string | null =>
  record === null ? null : sha(JSON.stringify([Object.entries(record).sort(([a], [b]) => (a < b ? -1 : 1)), hasKey]));

/** `expected`: `undefined` — вызывающий не сверяет (окно), `null` — записи быть не должно. */
export function requireSeen(expected: string | null | undefined, current: string | null): void {
  if (expected !== undefined && expected !== current) throw new HostError('conflict', hostText('recordChangedSince'));
}
