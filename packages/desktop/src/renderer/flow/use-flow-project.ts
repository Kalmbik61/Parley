/** Проект, который показывает Flow: выбранный в фильтре доски, а при «All projects» — проект активной работы. */
import { workKey } from '../../shared/work-keys.js';
import type { BoardProject } from '../board/board-model.js';
import { useBoardProjects, useBoardStore } from '../board/board-store.js';
import { useLayoutStore } from '../layout/store.js';
import { useWorksStore } from '../store/works.js';

export function useFlowProject(): BoardProject | undefined {
  const filter = useBoardStore(state => state.filter);
  const projects = useBoardProjects();
  const entries = useWorksStore(state => state.entries);
  const activeKey = useLayoutStore(state => state.activeWorkKey);
  const activePath = entries.find(entry => workKey(entry.projectPath, entry.map.work.id) === activeKey)?.projectPath;
  const path = filter.kind === 'project' ? filter.path : filter.kind === 'all' ? activePath : undefined;
  return path === undefined ? undefined : projects.find(row => !row.inbox && (row.key === path || row.paths.includes(path)));
}
