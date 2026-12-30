/**
 * Тело вкладки «Flow». Проект — выбранный в фильтре, а при «All projects» — проект активной работы или первый в списке.
 * «Входящие» — такой же проект. Задачи хранит база; проект, ещё не переехавший из файлов, окно переводит само
 * (решение человека 30.12.2026) и называет помеху.
 */
import { useBoardStore, useBoardProjects } from '../../board/board-store.js';
import { useFlowProject } from '../../flow/use-flow-project.js';
import { FlowProject } from '../../flow/FlowProject.js';
import { FilesProject } from '../../flow/FilesProject.js';
import { useState } from 'react';
import type { ParleyBridge } from '../../../shared/bridge.js';
import { S } from '../../../shared/strings.js';
import { useHostSupports } from '../../lib/capabilities.js';

const note = 'p-(--space-4) text-sm text-muted-foreground';

export function FlowBody({ bridge, active }: { bridge: ParleyBridge; active: boolean }): JSX.Element {
  const supported = useHostSupports('tasks.list');
  const boardSupported = useBoardStore(state => state.supported);
  const projects = useBoardProjects();
  const project = useFlowProject();
  // Растёт после переезда проекта: стор задач читает проект заново.
  const [epoch, setEpoch] = useState(0);
  if (!supported || !boardSupported) return <div className={note}>{S.board.unavailable}</div>;
  if (project === undefined) return <p className={note}>{S.flow.loading}</p>;
  const header = (
    <>
      <h2 className="shrink-0 font-heading text-lg @max-[420px]:hidden">{S.flow.title}</h2>
      <select aria-label={S.board.filter} className="min-w-[6.5rem] max-w-[260px] shrink truncate @max-[640px]:flex-1 @max-[640px]:basis-0 rounded-md bg-background px-2 py-1 text-sm" value={project.key}
        onChange={event => {
          const next = projects.find(row => row.key === event.target.value);
          if (next !== undefined) useBoardStore.getState().setFilter(next.inbox ? { kind: 'inbox' } : { kind: 'project', path: next.key });
        }}>
        {projects.map(row => <option key={row.key} value={row.key}>{row.title}</option>)}
      </select>
    </>
  );
  const files = <FilesProject bridge={bridge} projectPath={project.projectPath} header={header} visible={active} onMoved={() => setEpoch(value => value + 1)} />;
  return <FlowProject key={`${project.projectPath}:${epoch}`} bridge={bridge} project={project} header={header} fallback={files} visible={active} />;
}
