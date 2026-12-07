import { describe, expect, it, vi } from 'vitest';
import { createRunPidRouter } from './run-pids.js';
import type { RunHandle, RunRequest, RunResult } from './run-executor.js';

const request = (runId: string): RunRequest => ({
  runId, agent: 'daily', expectedHash: null, projectPath: '/p', task: 't', provider: 'claude', model: null, maxMinutes: 10,
});
const result = { end: { state: 'done', summary: '' }, agentHash: null, calls: 0, toolRefs: [], usage: null, providerSessionId: null } as RunResult;

describe('маршрутизатор pid запусков', () => {
  it('pid попадает в колбэк своего запуска и только в него', async () => {
    const router = createRunPidRouter();
    const finishers = new Map<string, () => void>();
    const execute = router.execute((req) => {
      const handle: RunHandle = {
        cancel: () => {},
        done: new Promise<RunResult>((resolve) => finishers.set(req.runId, () => resolve(result))),
      };
      return handle;
    });
    const first = vi.fn();
    const second = vi.fn();
    execute(request('run-a'), first);
    execute(request('run-b'), second);
    router.started('run-b', 222);
    router.started('run-a', 111);
    router.started('run-b', null);
    expect(first.mock.calls).toEqual([[111]]);
    expect(second.mock.calls).toEqual([[222], [null]]);
  });

  it('после конца запуска колбэк забыт; чужой и неизвестный запуск ничего не делают', async () => {
    const router = createRunPidRouter();
    const started = vi.fn();
    const handle = router.execute(() => ({ cancel: () => {}, done: Promise.resolve(result) }))(request('run-a'), started);
    await handle.done;
    await Promise.resolve();
    router.started('run-a', 5);
    router.started('ghost', 6);
    expect(started).not.toHaveBeenCalled();
  });

  it('исполнитель бросил — колбэк не остаётся, ошибка идёт дальше', () => {
    const router = createRunPidRouter();
    const started = vi.fn();
    const execute = router.execute(() => { throw new Error('boom'); });
    expect(() => execute(request('run-a'), started)).toThrow('boom');
    router.started('run-a', 5);
    expect(started).not.toHaveBeenCalled();
  });

  it('обещание исполнителя отвергнуто — колбэк забыт, необработанного отказа нет', async () => {
    const router = createRunPidRouter();
    const started = vi.fn();
    const handle = router.execute(() => ({ cancel: () => {}, done: Promise.reject(new Error('x')) }))(request('run-a'), started);
    await expect(handle.done).rejects.toThrow('x');
    await Promise.resolve();
    router.started('run-a', 5);
    expect(started).not.toHaveBeenCalled();
  });
});
