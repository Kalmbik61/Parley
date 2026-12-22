import type { WorksSnapshot } from '@parley/protocol';
import { expect, it, vi } from 'vitest';
import { createLinkSleepBlocker } from './sleep-blocker.js';

const snapshot = (...shared: boolean[]): WorksSnapshot => ({
  entries: [{ projectPath: '/tmp/synthetic', map: { sessions: shared.map((value, at) => ({ id: `s-${at}`, ...(value ? { shared: true } : {}) })) } }],
}) as unknown as WorksSnapshot;

it('holds off idle sleep once while any session is shared', () => {
  const blocker = { start: vi.fn(() => 0), stop: vi.fn() };
  const works = createLinkSleepBlocker(blocker);
  works(snapshot(false));
  expect(blocker.start).not.toHaveBeenCalled();
  works(snapshot(false, true));
  works(snapshot(true, true));
  expect(blocker.start.mock.calls).toEqual([['prevent-app-suspension']]);
  expect(blocker.stop).not.toHaveBeenCalled();
  works(snapshot(false, false));
  works(snapshot(false));
  // The blocker id may be 0: it still has to be released, once.
  expect(blocker.stop.mock.calls).toEqual([[0]]);
});
