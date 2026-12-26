// @vitest-environment jsdom
import { renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { useWaitingCount } from './use-waiting-count.js';

vi.mock('../lib/capabilities.js', () => ({ useHostSupports: () => true }));

const bridge = (mode: 'db' | 'files') => ({
  on: () => () => {},
  call: vi.fn(async (method: string) => method === 'tasks.transition.get' ? { mode, projectId: 'p' }
    : { items: [{ snoozedUntil: null }, { snoozedUntil: null }, { snoozedUntil: 'later' }] }),
});
const project = { projectPath: '/p', snapshot: {} } as never;

describe('число у «Flow»', () => {
  it('равно числу «Ждёт вас» без отложенных', async () => {
    const host = bridge('db') as never;
    const { result } = renderHook(() => useWaitingCount(host, project));
    await waitFor(() => expect(result.current).toBe(2));
  });

  it('у проекта в файлах не считается', async () => {
    const host = bridge('files');
    const { result } = renderHook(() => useWaitingCount(host as never, project));
    await waitFor(() => expect(host.call).toHaveBeenCalledTimes(1));
    expect(result.current).toBeNull();
  });
});
