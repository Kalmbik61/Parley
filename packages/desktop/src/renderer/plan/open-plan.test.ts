import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionRef } from '@parley/protocol';

vi.mock('sonner', () => ({ toast: vi.fn() }));

import { toast } from 'sonner';
import { S } from '../../shared/strings.js';
import { EMPTY_HISTORY } from '../layout/history.js';
import { useLayoutStore } from '../layout/store.js';
import { emptyLayout, findTab, openTab, updateTab } from '../layout/tree.js';
import { useWorksStore } from '../store/works.js';
import { makeSession, makeWork } from '../test-utils/work-fixtures.js';
import { openPlanInChat } from './open-plan.js';

const KEY = '/tmp/p w-01';
const REF: SessionRef = { projectPath: '/tmp/p', workId: 'w-01', sessionId: 's-01' };

beforeEach(() => {
  vi.mocked(toast).mockClear();
  useWorksStore.setState({ entries: [makeWork('w-01', { projectPath: '/tmp/p', sessions: [makeSession('s-01', 'lead')] })] });
  const room = openTab(emptyLayout(), { kind: 'room', id: 'room:r-01', roomId: 'r-01' }, 'active');
  useLayoutStore.setState({ activeWorkKey: KEY, layouts: { [KEY]: room }, hydrated: { [KEY]: true }, pending: {}, history: EMPTY_HISTORY, mru: {}, navigating: false });
});

const layout = () => useLayoutStore.getState().layouts[KEY]!;

describe('openPlanInChat', () => {
  it('открывает вкладку сессии с панелью плана; вид вкладки не переключает', () => {
    openPlanInChat(REF);
    const found = findTab(layout(), 'terminal:s-01')!;
    expect(found.group.activeTabId).toBe('terminal:s-01');
    expect(found.group.tabs[found.index]).not.toHaveProperty('view');
    expect(layout().planPanels?.['s-01']?.open).toBe(true);

    useLayoutStore.getState().apply(KEY, (current) => updateTab(current, 'terminal:s-01', { view: 'terminal' }));
    openPlanInChat(REF);
    expect(findTab(layout(), 'terminal:s-01')!.group.tabs[found.index]).toMatchObject({ view: 'terminal' });
  });

  it('сессии больше нет — тост, раскладка прежняя', () => {
    const before = layout();
    openPlanInChat({ ...REF, sessionId: 's-09' });
    expect(toast).toHaveBeenCalledWith(S.notifications.targetGone);
    expect(layout()).toBe(before);
  });
});
