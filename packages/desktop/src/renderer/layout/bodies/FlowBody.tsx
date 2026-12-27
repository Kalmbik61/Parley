/**
 * Тело вкладки «Flow». Проект — выбранный в фильтре доски, а при «All projects» — проект активной работы. Проект в базе
 * получает новую доску, проект в файлах и хост без `tasks.*` — прежнюю.
 */
import { useEffect, useRef, useState } from 'react';
import type { ParleyBridge } from '../../../shared/bridge.js';
import { S } from '../../../shared/strings.js';
import { BoardView } from '../../board/BoardView.js';
import { useBoardProjects, useBoardStore } from '../../board/board-store.js';
import { useFlowProject } from '../../flow/use-flow-project.js';
import { FlowProject } from '../../flow/FlowProject.js';
import { TransitionBanner } from '../../flow/TransitionBanner.js';
import { TransitionDialog } from '../../flow/TransitionDialog.js';
import { DropdownMenuItem } from '../../ui/dropdown-menu.js';
import { useHostSupports } from '../../lib/capabilities.js';

/**
 * Проект без единой карточки сразу работает с базой: переносить в нём нечего. С карточками или предложениями в файлах
 * перевод начинает только человек. `true` — ещё не решено: прежнюю доску с формой показывать рано, после перевода её
 * пересоздадут, и набранное в ней пропадёт.
 */
function useEmptyProjectInParley(bridge: ParleyBridge, projectPath: string | undefined, onMoved: () => void): boolean {
  const [settled, setSettled] = useState<string>();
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
    })().catch(() => {}).finally(() => setSettled(projectPath));
  }, [bridge, projectPath]);
  return projectPath !== undefined && settled !== projectPath;
}

export function FlowBody({ bridge, active }: { bridge: ParleyBridge; active: boolean }): JSX.Element {
  const supported = useHostSupports('tasks.list');
  const projects = useBoardProjects();
  const project = useFlowProject();
  const transitions = useHostSupports('tasks.transition.run');
  const [transition, setTransition] = useState<{ projectPath: string; to: 'files' | 'db' } | null>(null);
  // Растёт после диалога перевода: стор задач читает проект заново.
  const [epoch, setEpoch] = useState(0);
  const old = <BoardView bridge={bridge} filesProject={project?.projectPath}
    onMoveToParley={transitions ? projectPath => setTransition({ projectPath, to: 'db' }) : undefined} />;
  const moving = useEmptyProjectInParley(bridge, transitions ? project?.projectPath : undefined, () => setEpoch(value => value + 1));
  const header = project === undefined ? null : (
    <>
      <h2 className="shrink-0 font-heading text-lg @max-[420px]:hidden">{S.flow.title}</h2>
      <select aria-label={S.board.filter} className="min-w-[6.5rem] max-w-[260px] shrink truncate @max-[640px]:flex-1 @max-[640px]:basis-0 rounded-md bg-background px-2 py-1 text-sm" value={project.key}
        onChange={event => useBoardStore.getState().setFilter({ kind: 'project', path: event.target.value })}>
        {projects.filter(row => !row.inbox).map(row => <option key={row.key} value={row.key}>{row.title}</option>)}
      </select>
    </>
  );
  const menu = transitions && project !== undefined ? (
    <DropdownMenuItem data-transition-action="to-files" onSelect={() => setTransition({ projectPath: project.projectPath, to: 'files' })}>
      {S.board.transition.confirm.files}
    </DropdownMenuItem>
  ) : undefined;
  return (
    <div className="flex h-full min-h-0 flex-col">
      {transitions && project !== undefined && (
        <TransitionBanner key={`${project.projectPath}:${epoch}`} bridge={bridge} projectPath={project.projectPath}
          onReview={to => setTransition({ projectPath: project.projectPath, to })} />
      )}
      <div className="min-h-0 flex-1">
        {!supported || project === undefined ? old
          : moving ? <p className="p-4 text-sm text-muted-foreground">{S.flow.loading}</p>
          : <FlowProject key={`${project.projectPath}:${epoch}`} bridge={bridge} project={project} header={header} fallback={old} visible={active} menu={menu} />}
      </div>
      {transition !== null && (
        <TransitionDialog open bridge={bridge} projectPath={transition.projectPath} to={transition.to}
          onClose={() => { setTransition(null); setEpoch(value => value + 1); }} />
      )}
    </div>
  );
}
