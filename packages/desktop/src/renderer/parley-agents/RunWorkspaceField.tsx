import { useState } from 'react';
import type { ParleyBridge } from '../../shared/bridge.js';
import { S } from '../../shared/strings.js';
import { workKey } from '../../shared/work-keys.js';
import { dialogWorkOf } from '../board/board-send.js';
import { useBoardProjects } from '../board/board-store.js';
import { useLayoutStore } from '../layout/store.js';
import { useWorksStore, listedWorks } from '../store/works.js';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select.js';
import { Button } from '../ui/button.js';
import { hostSentence } from './run-text.js';
import { FIT_LIST } from './RunTargetFields.js';

export interface WorkspaceChoice { projectPath: string; id: string; title: string }

/** Выбор активной работы проекта по тому же правилу, что у Delegate. */
export function useRunWorkspace(bridge: ParleyBridge, project: string | null, disabled: boolean, initial?: WorkspaceChoice): {
  workspace: WorkspaceChoice | null; workspaceField: JSX.Element | null; creating: boolean;
} {
  const F = S.parleyAgents.runs.form;
  const title = 'Agents';
  const entries = useWorksStore(s => listedWorks(s.entries));
  const boardProjects = useBoardProjects();
  const activeKey = useLayoutStore(s => s.activeWorkKey);
  const [selectedWorkspace, setSelectedWorkspace] = useState<string | null>(() => initial === undefined ? null : workKey(initial.projectPath, initial.id));
  const [createdWorkspace, setCreatedWorkspace] = useState<WorkspaceChoice | null>(null);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const boardProject = project !== null ? boardProjects.find(p => !p.inbox && (p.key === project || p.paths.some(path => path === project))) : undefined;
  const activeWorks = project !== null ? entries.filter(entry => entry.map.work.status === 'active' && (
    entry.projectPath === project || boardProject?.paths.includes(entry.projectPath)
  )) : [];
  const choices = activeWorks.map(entry => ({ projectPath: entry.projectPath, id: entry.map.work.id, title: entry.map.work.title }));
  // Сохранённый выбор не заменяем молча, даже если его рабочее пространство архивировали или ещё не загрузили.
  if (initial !== undefined && initial.projectPath === project && !choices.some(choice => choice.id === initial.id)) {
    const saved = entries.find(entry => entry.projectPath === project && entry.map.work.id === initial.id);
    choices.push({ ...initial, title: saved?.map.work.title ?? initial.title });
  }
  const defaultEntry = boardProject === undefined ? activeWorks[0] : dialogWorkOf(boardProject, activeWorks, activeKey);
  // works.create возвращает id раньше снимка работ; до снимка не теряем сделанный выбор.
  if (createdWorkspace !== null && createdWorkspace.projectPath === project
      && !entries.some(entry => entry.projectPath === project && entry.map.work.id === createdWorkspace.id)) {
    choices.push(createdWorkspace);
  }
  const workspace = choices.find(choice => workKey(choice.projectPath, choice.id) === selectedWorkspace)
    ?? choices.find(choice => choice.id === defaultEntry?.map.work.id && choice.projectPath === defaultEntry?.projectPath)
    ?? choices[0] ?? null;
  const busy = disabled || creating;
  const createWorkspace = async (): Promise<void> => {
    if (busy || project === null) return;
    setCreating(true); setError(null);
    try {
      const { workId } = await bridge.call('works.create', { projectPath: project, title, goal: '' });
      setCreatedWorkspace({ projectPath: project, id: workId, title });
      setSelectedWorkspace(workKey(project, workId));
    } catch (err: unknown) {
      console.warn('[parley] works.create', err);
      setError(hostSentence(err, F.newWorkspaceFailed));
    } finally {
      setCreating(false);
    }
  };

  const workspaceField = project !== null ? (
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
      {error !== null && <p role="alert" className="break-words text-xs text-destructive">{error}</p>}
    </div>
  ) : null;

  return { workspace, workspaceField, creating };
}
