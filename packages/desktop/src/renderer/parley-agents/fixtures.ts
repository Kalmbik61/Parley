import type { AgentRunDetail, AgentRunView } from '@parley/protocol';

/** Запись запуска для тестов вкладки. */
export const makeRun = (id: string, patch: Partial<AgentRunView> = {}): AgentRunView => ({
  id, scheduleId: null, agent: 'a', agentHash: 'h', projectPath: '/tmp/proj', task: 'Look around', provider: 'claude', model: null,
  trigger: 'manual', state: 'done', reason: null, summary: '', toolCalls: 0, usage: null, maxMinutes: 10,
  createdAt: '2026-12-07T10:00:00.000Z', startedAt: null, endedAt: null, ...patch,
});

export const makeDetail = (id: string, patch: Partial<AgentRunDetail> = {}): AgentRunDetail => ({ ...makeRun(id), toolRefs: [], ...patch });
