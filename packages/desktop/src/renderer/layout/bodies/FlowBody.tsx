/**
 * Тело вкладки «Flow». Проект — выбранный в фильтре, а при «All projects» — проект активной работы или первый в списке.
 * «Входящие» — такой же проект. Задачи хранит база; проект, ещё не переехавший из файлов, окно переводит само
 * (решение человека 30.12.2026) и называет помеху. Проект с повреждённым файлом снимка не имеет, но в списке остаётся.
 */
import { useBoardStore, useBoardProjects } from '../../board/board-store.js';
import { boardProjectPaths } from '../../board/board-model.js';
import { useFlowSelection } from '../../flow/use-flow-project.js';
import { FlowProject } from '../../flow/FlowProject.js';
import { FilesProject } from '../../flow/FilesProject.js';
import { useState } from 'react';
import type { ParleyBridge } from '../../../shared/bridge.js';
import { S } from '../../../shared/strings.js';
import { useHostSupports } from '../../lib/capabilities.js';
import { folderName } from '../../sidebar/sort.js';
import { useWorksStore } from '../../store/works.js';

const note = 'p-(--space-4) text-sm text-muted-foreground';

export function FlowBody({ bridge, active }: { bridge: ParleyBridge; active: boolean }): JSX.Element {
  const supported = useHostSupports('tasks.list');
  const boardSupported = useBoardStore(state => state.supported);
  const projects = useBoardProjects();
  const { project, pending } = useFlowSelection();
  const slots = useBoardStore(state => state.slots);
  const entries = useWorksStore(state => state.entries);
  // Растёт после переезда проекта: стор задач читает проект заново.
  const [epoch, setEpoch] = useState(0);
  if (!supported || !boardSupported) return <div className={note}>{S.board.unavailable}</div>;
  const unreadable = boardProjectPaths(entries).filter(path => slots.get(path)?.failed === true);
  const path = project?.projectPath ?? (pending !== undefined && unreadable.includes(pending) ? pending : undefined);
  if (path === undefined) return <p className={note}>{S.flow.loading}</p>;
  const header = (
    <>
      <h2 className="shrink-0 font-heading text-lg @max-[420px]:hidden">{S.flow.title}</h2>
      <select aria-label={S.board.filter} className="min-w-[6.5rem] max-w-[260px] shrink truncate @max-[640px]:flex-1 @max-[640px]:basis-0 rounded-md bg-background px-2 py-1 text-sm" value={project?.key ?? path}
        onChange={event => {
          const next = projects.find(row => row.key === event.target.value);
          useBoardStore.getState().setFilter(next?.inbox === true ? { kind: 'inbox' } : { kind: 'project', path: event.target.value });
        }}>
        {projects.map(row => <option key={row.key} value={row.key}>{row.title}</option>)}
        {unreadable.map(row => <option key={row} value={row}>{folderName(row)}</option>)}
      </select>
    </>
  );
  // После переезда снимок доски читается заново: у проекта с повреждённым файлом подписки ещё не было.
  const files = <FilesProject key={`${path}:${epoch}`} bridge={bridge} projectPath={path} header={header} visible={active}
    onMoved={() => { void useBoardStore.getState().refresh(bridge, path); setEpoch(value => value + 1); }} />;
  if (project === undefined) return files;
  return <FlowProject key={`${path}:${epoch}`} bridge={bridge} project={project} header={header} fallback={files} visible={active} />;
}
