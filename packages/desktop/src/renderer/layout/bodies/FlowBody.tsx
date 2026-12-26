/**
 * Тело вкладки «Flow». Проект — выбранный в фильтре доски, а при «All projects» — проект активной работы. Проект в базе
 * получает новую доску, проект в файлах и хост без `tasks.*` — прежнюю.
 */
import { useEffect, useRef, useState } from 'react';
import { MoreHorizontal } from 'lucide-react';
import type { ParleyBridge } from '../../../shared/bridge.js';
import { S } from '../../../shared/strings.js';
import { workKey } from '../../../shared/work-keys.js';
import { BoardView } from '../../board/BoardView.js';
import { useBoardProjects, useBoardStore } from '../../board/board-store.js';
import { FlowProject } from '../../flow/FlowProject.js';
import { TransitionBanner } from '../../flow/TransitionBanner.js';
import { TransitionDialog } from '../../flow/TransitionDialog.js';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../../ui/dropdown-menu.js';
import { useHostSupports } from '../../lib/capabilities.js';
import { useWorksStore } from '../../store/works.js';
import { useLayoutStore } from '../store.js';

/**
 * Проект без единой карточки сразу работает с базой: переносить в нём нечего. С карточками или предложениями в файлах
 * перевод начинает только человек.
 */
function useEmptyProjectInParley(bridge: ParleyBridge, projectPath: string | undefined, onMoved: () => void): void {
  const moved = useRef(onMoved);
  moved.current = onMoved;
  useEffect(() => {
    if (projectPath === undefined) return;
    void (async () => {
      const state = await bridge.call('tasks.transition.get', { projectPath });
      if (state.mode !== 'files' || state.interrupted !== null || state.returned === true) return;
      const check = await bridge.call('tasks.transition.check', { projectPath, to: 'db' });
      if (check.state !== 'ready' || check.checkId === null || check.cards?.total !== 0 || (check.suggestions ?? 0) !== 0) return;
      const result = await bridge.call('tasks.transition.run', { projectId: check.projectId, checkId: check.checkId });
      if (result.state === 'done') moved.current();
      // Отказ или прежний хост оставляют прежнюю доску.
    })().catch(() => {});
  }, [bridge, projectPath]);
}

export function FlowBody({ bridge, active }: { bridge: ParleyBridge; active: boolean }): JSX.Element {
  const supported = useHostSupports('tasks.list');
  const filter = useBoardStore(state => state.filter);
  const projects = useBoardProjects();
  const entries = useWorksStore(state => state.entries);
  const activeKey = useLayoutStore(state => state.activeWorkKey);
  const activePath = entries.find(entry => workKey(entry.projectPath, entry.map.work.id) === activeKey)?.projectPath;
  const path = filter.kind === 'project' ? filter.path : filter.kind === 'all' ? activePath : undefined;
  const project = path === undefined ? undefined : projects.find(row => !row.inbox && (row.key === path || row.paths.includes(path)));
  const transitions = useHostSupports('tasks.transition.run');
  const [transition, setTransition] = useState<{ projectPath: string; to: 'files' | 'db' } | null>(null);
  // Растёт после диалога перевода: стор задач читает проект заново.
  const [epoch, setEpoch] = useState(0);
  const old = <BoardView bridge={bridge} filesProject={project?.projectPath}
    onMoveToParley={transitions ? projectPath => setTransition({ projectPath, to: 'db' }) : undefined} />;
  useEmptyProjectInParley(bridge, transitions ? project?.projectPath : undefined, () => setEpoch(value => value + 1));
  const header = project === undefined ? null : (
    <>
      <h2 className="shrink-0 font-heading text-lg">{S.flow.title}</h2>
      <select aria-label={S.board.filter} className="min-w-0 max-w-[260px] truncate rounded-md bg-background px-2 py-1 text-sm" value={project.key}
        onChange={event => useBoardStore.getState().setFilter({ kind: 'project', path: event.target.value })}>
        {projects.filter(row => !row.inbox).map(row => <option key={row.key} value={row.key}>{row.title}</option>)}
      </select>
      {transitions && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button type="button" aria-label={S.board.projectMenu} title={S.board.projectMenu}
              className="ml-auto inline-flex size-8 shrink-0 items-center justify-center rounded-full hover:bg-foreground/10">
              <MoreHorizontal className="size-4" aria-hidden="true" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem data-transition-action="to-files" onSelect={() => setTransition({ projectPath: project.projectPath, to: 'files' })}>
              {S.board.transition.confirm.files}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </>
  );
  return (
    <div className="flex h-full min-h-0 flex-col">
      {transitions && project !== undefined && (
        <TransitionBanner key={`${project.projectPath}:${epoch}`} bridge={bridge} projectPath={project.projectPath}
          onReview={to => setTransition({ projectPath: project.projectPath, to })} />
      )}
      <div className="min-h-0 flex-1">
        {!supported || project === undefined ? old
          : <FlowProject key={`${project.projectPath}:${epoch}`} bridge={bridge} project={project} header={header} fallback={old} visible={active} />}
      </div>
      {transition !== null && (
        <TransitionDialog open bridge={bridge} projectPath={transition.projectPath} to={transition.to}
          onClose={() => { setTransition(null); setEpoch(value => value + 1); }} />
      )}
    </div>
  );
}
