/**
 * `useRepoChanges` (план 2026-12-05, §4.5) — поддельные таймеры: дроссель 2 с проверяется временем.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';
import type { NestedChanges, WindowWorkEntry } from '@parley/core';
import { HOST_ERROR_REASONS, refKey } from '@parley/protocol';
import { useActivityStore } from '../store/activity.js';
import { useHostStore } from '../store/host.js';
import { createFakeBridge, type FakeBridge } from '../test-utils/fake-bridge.js';
import { activityMap, makeActivity, makeSession, makeWork } from '../test-utils/work-fixtures.js';
import { useRepoChanges } from './use-repo-changes.js';

function work(title = 'w-a'): WindowWorkEntry {
  return makeWork('w-a', { title, sessions: [makeSession('s-02', 'S02'), makeSession('s-03', 'S03', { provider: 'codex' })] });
}

const answer: NestedChanges = { repos: [], truncated: false };

let bridge: FakeBridge;

function count(): number {
  return bridge.calls.filter((call) => call.method === 'changes.repos').length;
}

async function flush(ms = 0): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

function emitWorks(entries: WindowWorkEntry[]): void {
  act(() => {
    bridge.emit('works.changed', { entries, branches: {} });
  });
}

function turn(sessionId: string, activity: 'working' | 'idle', workId = 'w-a'): void {
  const ref = { projectPath: '/tmp/proj', workId, sessionId };
  act(() => {
    useActivityStore.setState((state) => ({ byRef: { ...state.byRef, ...activityMap([makeActivity(ref, activity)]) } }));
  });
  expect(useActivityStore.getState().byRef[refKey(ref)]?.activity.activity).toBe(activity);
}

function render(enabled = true) {
  return renderHook(({ on }: { on: boolean }) => useRepoChanges({ bridge, entry: work(), enabled: on }), { initialProps: { on: enabled } });
}

beforeEach(() => {
  vi.useFakeTimers();
  bridge = createFakeBridge();
  bridge.setHandler('changes.repos', () => answer);
  useActivityStore.setState({ byRef: {} });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  useHostStore.setState({ status: { state: 'connecting' } });
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('useRepoChanges', () => {
  it('монтирование — changes.repos по папке проекта', async () => {
    const { result } = render();
    expect(result.current.data).toBeNull();
    await flush();
    expect(bridge.calls.filter((call) => call.method === 'changes.repos').map((call) => call.params)).toEqual([{ projectPath: '/tmp/proj' }]);
    expect(result.current.data).toEqual(answer);
    expect(result.current.error).toBeNull();
  });

  it('enabled: false — ни вызова, ни реакции на сигналы; выключение забывает ответ', async () => {
    const hook = render(false);
    emitWorks([work('t1')]);
    await flush(3000);
    expect(count()).toBe(0);
    hook.rerender({ on: true });
    await flush();
    expect(hook.result.current.data).toEqual(answer);
    hook.rerender({ on: false });
    expect(hook.result.current.data).toBeNull();
  });

  it('конец хода любой сессии работы — перечитывание не чаще раза в 2 с, каждый раз новый объект', async () => {
    const { result } = render();
    await flush();
    const first = result.current.data;
    turn('s-02', 'working');
    turn('s-02', 'idle');
    await flush(1000);
    // Вторая сессия закончила ход внутри окна дросселя — всё ещё один отложенный запрос.
    turn('s-03', 'working');
    turn('s-03', 'idle');
    await flush(900);
    expect(count()).toBe(1);
    await flush(100);
    expect(count()).toBe(2);
    expect(result.current.data).toEqual(answer);
    expect(result.current.data).not.toBe(first);

    // Дроссель прошёл — ход другой сессии перечитывает сразу.
    await flush(2000);
    turn('s-03', 'working');
    expect(count()).toBe(2);
    turn('s-03', 'idle');
    await flush();
    expect(count()).toBe(3);
  });

  it('ход сессии чужой работы вызова не даёт', async () => {
    render();
    await flush();
    turn('s-02', 'working', 'w-b');
    turn('s-02', 'idle', 'w-b');
    await flush(3000);
    expect(count()).toBe(1);
  });

  it('works.changed своей работы со сменой карты — один отложенный запрос; без смены и чужая — ничего', async () => {
    render();
    await flush();
    emitWorks([work()]);
    emitWorks([makeWork('w-b', { title: 'other' })]);
    await flush(3000);
    expect(count()).toBe(1);
    await flush(2000);
    emitWorks([work('t1')]);
    expect(count()).toBe(2);
    // Две смены внутри окна дросселя — один отложенный запрос.
    await flush(100);
    emitWorks([work('t2')]);
    emitWorks([work('t3')]);
    await flush(1800);
    expect(count()).toBe(2);
    await flush(3000);
    expect(count()).toBe(3);
  });

  it('восстановление связи перечитывает', async () => {
    render();
    await flush(2000);
    act(() => useHostStore.setState((state) => ({ connections: state.connections + 1 })));
    await flush();
    expect(count()).toBe(2);
  });

  it('refresh() не ждёт дросселя; во время запроса — повтор после него, а устаревший ответ не применяется', async () => {
    const replies: Array<(value: NestedChanges) => void> = [];
    bridge.setHandler('changes.repos', () => new Promise<NestedChanges>((resolve) => replies.push(resolve)));
    const { result } = render();
    act(() => result.current.refresh());
    expect(count()).toBe(1);
    await act(async () => replies[0]?.({ repos: [], truncated: true }));
    expect(result.current.data).toBeNull();
    expect(count()).toBe(2);
    await act(async () => replies[1]?.(answer));
    expect(result.current.data).toEqual(answer);
    act(() => result.current.refresh());
    expect(count()).toBe(3);
  });

  it('отказ хоста — свой текст по причине; следующий удачный ответ его снимает', async () => {
    bridge.setHandler('changes.repos', () => {
      throw { code: 'git_failed', message: 'spawn git ENOENT', data: { reason: HOST_ERROR_REASONS.gitMissing } };
    });
    const { result } = render();
    await flush();
    expect(result.current.error).toBe('Git not found');
    expect(result.current.data).toBeNull();
    bridge.setHandler('changes.repos', () => answer);
    act(() => result.current.refresh());
    await flush();
    expect(result.current.error).toBeNull();
    expect(result.current.data).toEqual(answer);
  });
});
