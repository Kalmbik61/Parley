/**
 * Проект, который показывает Flow: выбранный в фильтре (в том числе «Входящие»), а при «All projects» — проект активной
 * работы, без неё первый в списке. Пока снимка нужного проекта нет, другой на его месте не показывается.
 */
import { workKey } from '../../shared/work-keys.js';
import { boardProjectPaths, type BoardProject } from '../board/board-model.js';
import { useBoardProjects, useBoardStore } from '../board/board-store.js';
import { useLayoutStore } from '../layout/store.js';
import { useWorksStore } from '../store/works.js';

/** `pending` — путь нужного проекта, снимок которого ещё не пришёл или не читается. */
export function useFlowSelection(): { project?: BoardProject | undefined; pending?: string | undefined } {
  const filter = useBoardStore(state => state.filter);
  const projects = useBoardProjects();
  const entries = useWorksStore(state => state.entries);
  const activeKey = useLayoutStore(state => state.activeWorkKey);
  const activePath = entries.find(entry => workKey(entry.projectPath, entry.map.work.id) === activeKey)?.projectPath;
  const byPath = (path: string | undefined): BoardProject | undefined =>
    path === undefined ? undefined : projects.find(row => row.key === path || row.paths.includes(path));
  if (filter.kind === 'inbox') return { project: projects.find(row => row.inbox) };
  const wanted = boardProjectPaths(entries);
  const known = (path: string): boolean => byPath(path) !== undefined || wanted.includes(path);
  const path = filter.kind === 'project' && known(filter.path) ? filter.path : activePath;
  const found = byPath(path);
  if (found === undefined && path !== undefined && wanted.includes(path)) return { pending: path };
  return { project: found ?? projects[0] };
}

export function useFlowProject(): BoardProject | undefined {
  return useFlowSelection().project;
}
