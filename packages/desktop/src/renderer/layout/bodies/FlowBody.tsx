/**
 * Тело вкладки «Flow». Проект — выбранный в фильтре доски, а при «All projects» — проект активной работы. Проект в базе
 * получает новую доску, проект в файлах и хост без `tasks.*` — прежнюю.
 */
import type { ParleyBridge } from '../../../shared/bridge.js';
import { S } from '../../../shared/strings.js';
import { workKey } from '../../../shared/work-keys.js';
import { BoardView } from '../../board/BoardView.js';
import { useBoardProjects, useBoardStore } from '../../board/board-store.js';
import { FlowProject } from '../../flow/FlowProject.js';
import { useHostSupports } from '../../lib/capabilities.js';
import { useWorksStore } from '../../store/works.js';
import { useLayoutStore } from '../store.js';

export function FlowBody({ bridge }: { bridge: ParleyBridge; active: boolean }): JSX.Element {
  const supported = useHostSupports('tasks.list');
  const filter = useBoardStore(state => state.filter);
  const projects = useBoardProjects();
  const entries = useWorksStore(state => state.entries);
  const activeKey = useLayoutStore(state => state.activeWorkKey);
  const activePath = entries.find(entry => workKey(entry.projectPath, entry.map.work.id) === activeKey)?.projectPath;
  const path = filter.kind === 'project' ? filter.path : filter.kind === 'all' ? activePath : undefined;
  const project = path === undefined ? undefined : projects.find(row => !row.inbox && (row.key === path || row.paths.includes(path)));
  const old = <BoardView bridge={bridge} />;
  if (!supported || project === undefined) return old;
  const header = (
    <>
      <h2 className="shrink-0 font-heading text-lg">{S.flow.title}</h2>
      <select aria-label={S.board.filter} className="min-w-0 max-w-[260px] truncate rounded-md bg-background px-2 py-1 text-sm" value={project.key}
        onChange={event => useBoardStore.getState().setFilter({ kind: 'project', path: event.target.value })}>
        {projects.filter(row => !row.inbox).map(row => <option key={row.key} value={row.key}>{row.title}</option>)}
      </select>
    </>
  );
  return <FlowProject key={project.projectPath} bridge={bridge} project={project} header={header} fallback={old} />;
}
