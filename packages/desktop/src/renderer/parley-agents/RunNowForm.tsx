/**
 * «Run now»: автономный запуск Reads или немедленный запуск Session через карточку доски.
 * Поля проекта и провайдера общие с формой расписания; отказ хоста показан его же словами.
 */
import { useState } from 'react';
import { toast } from 'sonner';
import type { ParleyBridge } from '../../shared/bridge.js';
import { S } from '../../shared/strings.js';
import { workKey } from '../../shared/work-keys.js';
import { dialogWorkOf } from '../board/board-send.js';
import { useBoardProjects, useBoardStore } from '../board/board-store.js';
import { tabId } from '../layout/ids.js';
import { useLayoutStore } from '../layout/store.js';
import { openTab } from '../layout/tree.js';
import { useWorksStore } from '../store/works.js';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select.js';
import { Button } from '../ui/button.js';
import { useParleyAgentsStore } from './agents-store.js';
import { hostSentence } from './run-text.js';
import { FIT_LIST, RunTargetFields, TaskField, useRunTarget } from './RunTargetFields.js';

const NEW_WORKSPACE_TITLE = 'Agents';

interface WorkspaceChoice { projectPath: string; id: string; title: string }

function openBoard(work: WorkspaceChoice): void {
  const key = workKey(work.projectPath, work.id);
  useBoardStore.getState().setFilter({ kind: 'project', path: work.projectPath });
  const layout = useLayoutStore.getState();
  layout.setActiveWork(key);
  layout.apply(key, current => openTab(current, { kind: 'board', id: tabId.board() }));
}

export interface RunNowFormProps {
  bridge: ParleyBridge;
  /** Имя файла агента. */
  stem: string;
  /** Форма закрыта: «Back» или принятый хостом запуск. */
  onClose: () => void;
}

export function RunNowForm({ bridge, stem, onClose }: RunNowFormProps): JSX.Element {
  const F = S.parleyAgents.runs.form;
  const agent = useParleyAgentsStore(s => s.agents.find(a => a.stem === stem));
  const agentName = agent?.name ?? stem;
  const session = agent?.mode === 'session';
  const target = useRunTarget(bridge, undefined, session ? { preferredProvider: agent?.provider } : undefined);
  const entries = useWorksStore(s => s.entries);
  const boardProjects = useBoardProjects();
  const activeKey = useLayoutStore(s => s.activeWorkKey);
  const [selectedWorkspace, setSelectedWorkspace] = useState<string | null>(null);
  const [createdWorkspace, setCreatedWorkspace] = useState<WorkspaceChoice | null>(null);
  const [task, setTask] = useState('');
  const [pending, setPending] = useState<'create' | 'run' | null>(null);
  const [error, setError] = useState<string | null>(null);

  const { project, provider, model } = target;
  const boardProject = session ? boardProjects.find(p => !p.inbox && (p.key === project || p.paths.some(path => path === project))) : undefined;
  const activeWorks = session ? entries.filter(entry => entry.map.work.status === 'active' && (
    entry.projectPath === project || boardProject?.paths.includes(entry.projectPath)
  )) : [];
  const choices = activeWorks.map(entry => ({ projectPath: entry.projectPath, id: entry.map.work.id, title: entry.map.work.title }));
  const defaultEntry = boardProject === undefined ? activeWorks[0] : dialogWorkOf(boardProject, activeWorks, activeKey);
  // works.create возвращает id раньше снимка работ; до снимка не теряем сделанный выбор.
  if (createdWorkspace !== null && createdWorkspace.projectPath === project
      && !entries.some(entry => entry.projectPath === project && entry.map.work.id === createdWorkspace.id)) {
    choices.push(createdWorkspace);
  }
  const workspace = choices.find(choice => workKey(choice.projectPath, choice.id) === selectedWorkspace)
    ?? choices.find(choice => choice.id === defaultEntry?.map.work.id && choice.projectPath === defaultEntry?.projectPath)
    ?? choices[0] ?? null;
  const busy = pending !== null;
  const canStart = !busy && project !== null && provider !== null && task.trim() !== '' && (!session || workspace !== null);

  const createWorkspace = async (): Promise<void> => {
    if (busy || project === null) return;
    setPending('create'); setError(null);
    try {
      const { workId } = await bridge.call('works.create', { projectPath: project, title: NEW_WORKSPACE_TITLE, goal: '' });
      setCreatedWorkspace({ projectPath: project, id: workId, title: NEW_WORKSPACE_TITLE });
      setSelectedWorkspace(workKey(project, workId));
    } catch (err: unknown) {
      console.warn('[parley] works.create', err);
      setError(hostSentence(err, F.newWorkspaceFailed));
    } finally {
      setPending(null);
    }
  };

  const start = async (): Promise<void> => {
    if (!canStart || project === null || provider === null) return;
    setPending('run'); setError(null);
    try {
      const result = await bridge.call('agents.runNow', {
        stem, task, provider,
        ...(workspace === null
          ? { projectPath: project, ...(model === null ? {} : { model }) }
          : { projectPath: workspace.projectPath, workId: workspace.id, accept: ['run', 'card'] }),
      });
      if (result.kind === 'card' && workspace !== null) {
        toast(F.cardCreated(result.cardId), { action: { label: F.openBoard, onClick: () => openBoard(workspace) } });
      } else {
        void useParleyAgentsStore.getState().loadRuns(bridge);
      }
      onClose();
    } catch (err: unknown) {
      console.warn('[parley] agents.runNow', err);
      setError(hostSentence(err, F.failed));
      setPending(null);
    }
  };

  const workspaceField = session && project !== null ? (
    <div className="flex min-w-0 flex-col gap-1">
      <span className="text-xs text-muted-foreground">{F.workspace}</span>
      {workspace === null ? (
        <Button type="button" size="sm" variant="outline" className="self-start" disabled={busy} onClick={() => void createWorkspace()}>{F.newWorkspace}</Button>
      ) : (
        <Select value={workKey(workspace.projectPath, workspace.id)} disabled={busy} onValueChange={setSelectedWorkspace}>
          <SelectTrigger aria-label={F.workspace} className="min-w-0 max-w-full"><SelectValue /></SelectTrigger>
          <SelectContent className={FIT_LIST} collisionPadding={8}>
            {choices.map(choice => {
              const key = workKey(choice.projectPath, choice.id);
              return <SelectItem key={key} value={key}>{choice.title}</SelectItem>;
            })}
          </SelectContent>
        </Select>
      )}
    </div>
  ) : null;

  return (
    <div className="flex h-full min-h-0 flex-col gap-3 p-(--space-3)" data-run-now-form={stem}>
      <h2 className="shrink-0 truncate font-heading text-lg" title={F.title(agentName)}>{F.title(agentName)}</h2>
      <div className="scrollbar-sleek flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto pr-1 text-sm">
        <RunTargetFields target={target} busy={busy} workspace={workspaceField} />
        <TaskField value={task} disabled={busy} onChange={setTask} hint={session ? F.sessionNote : F.taskHint} />
      </div>
      <div className="flex min-w-0 shrink-0 flex-col gap-2">
        {error !== null && <p role="alert" className="break-words text-xs text-destructive">{error}</p>}
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" size="sm" disabled={!canStart} onClick={() => void start()}>{pending === 'run' ? F.starting : F.start}</Button>
          <Button type="button" size="sm" variant="outline" disabled={busy} onClick={onClose}>{F.back}</Button>
        </div>
      </div>
    </div>
  );
}
