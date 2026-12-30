/**
 * Проект, который показывает Flow: выбранный в фильтре (в том числе «Входящие»), а при «All projects» — проект активной
 * работы, без неё первый в списке.
 */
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
  const byPath = (path: string | undefined): BoardProject | undefined =>
    path === undefined ? undefined : projects.find(row => row.key === path || row.paths.includes(path));
  // «Входящие» ждут своего снимка: другой проект на их месте показывать нельзя.
  if (filter.kind === 'inbox') return projects.find(row => row.inbox);
  return (filter.kind === 'project' ? byPath(filter.path) : undefined) ?? byPath(activePath) ?? projects[0];
}
