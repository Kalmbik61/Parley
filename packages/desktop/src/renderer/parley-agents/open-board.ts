import { workKey } from '../../shared/work-keys.js';
import { useBoardStore } from '../board/board-store.js';
import { tabId } from '../layout/ids.js';
import { useLayoutStore } from '../layout/store.js';
import { openTab } from '../layout/tree.js';

export function openBoard(work: { projectPath: string; id: string }, cardId?: string): void {
  const key = workKey(work.projectPath, work.id);
  useBoardStore.setState({
    filter: { kind: 'project', path: work.projectPath },
    cardToOpen: cardId === undefined ? null : { projectPath: work.projectPath, id: cardId },
  });
  const layout = useLayoutStore.getState();
  layout.setActiveWork(key);
  layout.apply(key, current => openTab(current, { kind: 'board', id: tabId.board() }));
}
