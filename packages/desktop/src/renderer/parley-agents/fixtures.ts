import type { AgentProposalView, AgentRunDetail, AgentRunView, ScheduleView } from '@parley/protocol';

/** Запись запуска для тестов вкладки. */
export const makeRun = (id: string, patch: Partial<AgentRunView> = {}): AgentRunView => ({
  id, scheduleId: null, agent: 'a', agentHash: 'h', projectPath: '/tmp/proj', task: 'Look around', provider: 'claude', model: null,
  trigger: 'manual', state: 'done', reason: null, summary: '', toolCalls: 0, usage: null, maxMinutes: 10,
  createdAt: '2026-12-07T10:00:00.000Z', startedAt: null, endedAt: null, ...patch,
});

export const makeDetail = (id: string, patch: Partial<AgentRunDetail> = {}): AgentRunDetail => ({ ...makeRun(id), toolRefs: [], ...patch });

/** Расписание для тестов вкладки: активное, ждёт срока через 12 минут от `NOW`. */
export const SCHEDULE_NOW = Date.parse('2026-12-07T12:00:00.000Z');
export const makeSchedule = (id: string, patch: Partial<ScheduleView> = {}): ScheduleView => ({
  id, agent: 'a', agentHash: 'h', projectPath: '/tmp/proj', task: 'Look around', provider: 'claude', model: null,
  when: { every: 30 }, name: null, kind: 'timer', columnKey: null, workId: null, expiresDays: 7, startWithoutMe: false,
  everyMinutes: 30, maxMinutes: 10, state: 'active', pauseReason: null,
  nextDueAt: '2026-12-07T12:12:00.000Z', expiresAt: '2026-12-14T12:00:00.000Z', failures: 0,
  createdAt: '2026-12-07T10:00:00.000Z', updatedAt: '2026-12-07T10:00:00.000Z',
  agentName: 'Night Watch', running: false, aliveRunId: null, lastRun: null, ...patch,
});

/** Предложение агента для тестов вкладки. */
export const makeProposal = (id: string, patch: Partial<AgentProposalView> = {}): AgentProposalView => ({
  id, stem: `stem-${id}`, name: `Proposal ${id}`, description: `Does ${id}`, tools: ['files'], instructions: `Line one of ${id}\nLine two`,
  why: `Because ${id}`, by: { workId: 'w-1', sessionId: 's-7' }, createdAt: '2026-12-08T10:00:00.000Z', ...patch,
});
