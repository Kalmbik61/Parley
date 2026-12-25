/** Запрос агента этапа и подтверждение ответа (7.3б). */
import type { SessionNeed, WorkSession } from '@parley/core';
import type { SessionRef } from '@parley/protocol';
import { expect, it } from 'vitest';
import type { ActivityService } from '../activity/activity-service.js';
import { watchFlowRequests } from './requests.js';

const ref: SessionRef = { projectPath: '/project', workId: 'w-01', sessionId: 's-01' };
const plain: SessionRef = { ...ref, sessionId: 's-02' };

it('запрос приходит с ID и текстом, ответ подтверждается, конец процесса ответом не считается', () => {
  let publish: Parameters<ActivityService['onChange']>[0] = () => {};
  let alive = true;
  let stopped = false;
  const seen: unknown[] = [];
  const stop = watchFlowRequests({
    activity: { onChange: (listener) => { publish = listener; return () => { stopped = true; }; } },
    session: ({ sessionId }) => (sessionId === 's-01' ? { flowAttempt: 'attempt-1' } : {}) as WorkSession,
    alive: () => alive,
    asked: (_ref, attemptId, request) => seen.push([attemptId, request.id, request.text]),
    answered: (_ref, attemptId, id) => seen.push([attemptId, 'answered', id]),
  });
  const need = (kind: SessionNeed['kind'], since: string, detail: string | null = null, at = ref) =>
    publish(at, { activity: { need: { kind, since, detail, resetsAt: null, window: null, account: null } }, metrics: null } as never);
  const clear = () => publish(ref, { activity: { need: null }, metrics: null } as never);
  const take = () => seen.splice(0);

  need('approval', 't1', 'npm test');
  need('approval', 't1', 'npm test');
  need('approval', 't1', 'npm test -- --run');
  expect(take()).toEqual([['attempt-1', 'approval:t1', 'npm test'], ['attempt-1', 'approval:t1', 'npm test -- --run']]);
  // Ответили, и сразу пришёл следующий.
  need('question', 't2');
  clear();
  expect(take()).toEqual([['attempt-1', 'answered', 'approval:t1'], ['attempt-1', 'question:t2', null], ['attempt-1', 'answered', 'question:t2']]);

  need('approval', 't3', 'rm x');
  alive = false;
  clear();
  expect(take()).toEqual([['attempt-1', 'approval:t3', 'rm x']]);
  alive = true;
  // Лимит — не запрос, а чужие сессии сюда не попадают.
  need('limit', 't4');
  need('approval', 't5', 'ls', plain);
  expect(take()).toEqual([]);
  stop();
  expect(stopped).toBe(true);
});
