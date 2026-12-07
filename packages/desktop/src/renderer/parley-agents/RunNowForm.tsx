/**
 * «Run now»: проект, провайдер, модель и задача для одного запуска агента. Что можно выбрать, решает хост: провайдер без
 * `agentRuns === true` выключен, под ним — предложение хоста (`agentRunsReason`) как есть; хост до запусков агентов
 * поля не отдаёт — тогда нейтральная подпись из каталога. Модель и проект окно не проверяет: пустое поле — единственное
 * его условие, отказ хоста показан его же словами.
 */
import { useEffect, useId, useMemo, useState } from 'react';
import type { Result } from '@parley/protocol';
import type { ParleyBridge } from '../../shared/bridge.js';
import { decodeIpcError } from '../../shared/ipc-error.js';
import { S } from '../../shared/strings.js';
import { projectName } from '../lib/project-name.js';
import { useUiStore } from '../store/ui.js';
import { useWorksStore } from '../store/works.js';
import { Button } from '../ui/button.js';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select.js';
import { Textarea } from '../ui/textarea.js';
import { useParleyAgentsStore } from './agents-store.js';

type ProviderRow = Result<'providers.list'>['providers'][number];

/** Значение пункта «по умолчанию»: у Radix пустой строки в пункте быть не может. */
const DEFAULT_MODEL = '__default';

export interface RunNowFormProps {
  bridge: ParleyBridge;
  /** Имя файла агента. */
  stem: string;
  /** Форма закрыта: «Back» или принятый хостом запуск. */
  onClose: () => void;
}

export function RunNowForm({ bridge, stem, onClose }: RunNowFormProps): JSX.Element {
  const F = S.parleyAgents.runs.form;
  const uid = useId();
  const agentName = useParleyAgentsStore(s => s.agents.find(a => a.stem === stem)?.name ?? stem);
  const entries = useWorksStore(s => s.entries);
  const hidden = useUiStore(s => s.ui.hiddenProjects);
  const projects = useMemo(
    () => [...new Set(entries.map(entry => entry.projectPath))].filter(path => !hidden.includes(path)).sort(),
    [entries, hidden],
  );
  const [providers, setProviders] = useState<ProviderRow[] | null>(null);
  const [providersFailed, setProvidersFailed] = useState(false);
  const [project, setProject] = useState<string | null>(null);
  const [provider, setProvider] = useState<string | null>(null);
  const [model, setModel] = useState<string | null>(null);
  const [task, setTask] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    void bridge.call('providers.list', {}).then((result) => {
      if (alive) setProviders(result.providers);
    }).catch((err: unknown) => {
      console.warn('[parley] providers.list', err);
      if (alive) { setProviders([]); setProvidersFailed(true); }
    });
    return () => { alive = false; };
  }, [bridge]);

  // Первый выбор — подсказка, не решение: единственный проект и первый доступный провайдер подставляются, пока человек не выбрал.
  const effectiveProject = project ?? projects[0] ?? null;
  const usable = (providers ?? []).filter(row => row.agentRuns === true);
  const effectiveProvider = provider ?? usable[0]?.id ?? null;
  const chosen = (providers ?? []).find(row => row.id === effectiveProvider) ?? null;
  const models = chosen?.models ?? [];
  const canStart = !busy && effectiveProject !== null && effectiveProvider !== null && task.trim() !== '';

  const start = async (): Promise<void> => {
    if (!canStart || effectiveProject === null || effectiveProvider === null) return;
    setBusy(true); setError(null);
    try {
      await bridge.call('agents.runNow', {
        stem, projectPath: effectiveProject, task, provider: effectiveProvider,
        ...(model === null ? {} : { model }),
      });
      void useParleyAgentsStore.getState().loadRuns(bridge);
      onClose();
    } catch (err: unknown) {
      console.warn('[parley] agents.runNow', err);
      // Сообщение хоста английское и написано для человека: показывается как есть.
      // Чужая ошибка (код `failed`: нет метки хоста) несёт технический текст Electron — для неё общая фраза.
      const info = decodeIpcError(err);
      const message = info.code === 'failed' ? '' : info.message.trim();
      setError(message === '' ? F.failed : message);
      setBusy(false);
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col gap-3 p-(--space-3)" data-run-now-form={stem}>
      <h2 className="shrink-0 truncate font-heading text-lg" title={F.title(agentName)}>{F.title(agentName)}</h2>
      <div className="scrollbar-sleek flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto pr-1 text-sm">
        <div className="flex min-w-0 flex-col gap-1">
          <span id={`${uid}-project`} className="text-xs text-muted-foreground">{F.project}</span>
          {projects.length === 0 ? <p className="text-muted-foreground">{F.noProjects}</p> : (
            <Select value={effectiveProject ?? ''} disabled={busy} onValueChange={setProject}>
              <SelectTrigger aria-label={F.project} className="min-w-0 max-w-full"><SelectValue /></SelectTrigger>
              <SelectContent>
                {projects.map(path => <SelectItem key={path} value={path} title={path}>{projectName(path)}</SelectItem>)}
              </SelectContent>
            </Select>
          )}
          {effectiveProject !== null && <p className="truncate text-xs text-muted-foreground" title={effectiveProject}>{effectiveProject}</p>}
        </div>
        <div className="flex min-w-0 flex-col gap-1">
          <span className="text-xs text-muted-foreground">{F.provider}</span>
          {providers === null ? <p className="text-muted-foreground">{F.providerLoading}</p> : (
            <Select value={effectiveProvider ?? ''} disabled={busy} onValueChange={(value) => { setProvider(value); setModel(null); }}>
              <SelectTrigger aria-label={F.provider} className="min-w-0 max-w-full"><SelectValue /></SelectTrigger>
              <SelectContent>
                {providers.map(row => {
                  const ok = row.agentRuns === true;
                  const why = ok ? null : (row.agentRunsReason ?? F.providerUnavailable);
                  return (
                    <SelectItem key={row.id} value={row.id} disabled={!ok} data-provider={row.id}>
                      <span className="flex min-w-0 flex-col">
                        <span className="truncate">{row.label}</span>
                        {why !== null && <span className="whitespace-normal text-xs text-muted-foreground">{why}</span>}
                      </span>
                    </SelectItem>
                  );
                })}
              </SelectContent>
            </Select>
          )}
          {providersFailed && <p role="alert" className="text-xs text-destructive">{F.providersFailed}</p>}
          {providers !== null && !providersFailed && usable.length === 0 && <p className="text-xs text-muted-foreground">{F.noProviderCanRun}</p>}
        </div>
        {models.length > 0 && (
          <div className="flex min-w-0 flex-col gap-1">
            <span className="text-xs text-muted-foreground">{F.model}</span>
            <Select value={model ?? DEFAULT_MODEL} disabled={busy} onValueChange={(value) => setModel(value === DEFAULT_MODEL ? null : value)}>
              <SelectTrigger aria-label={F.model} className="min-w-0 max-w-full"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value={DEFAULT_MODEL}>{F.modelDefault}</SelectItem>
                {models.map(item => <SelectItem key={item.id} value={item.id}>{item.label}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
        )}
        <div className="flex min-w-0 flex-col gap-1">
          <label htmlFor={`${uid}-task`} className="text-xs text-muted-foreground">{F.task}</label>
          <Textarea id={`${uid}-task`} className="min-h-[96px]" value={task} disabled={busy} onChange={(event) => setTask(event.target.value)} />
          <p className="text-xs text-muted-foreground">{F.taskHint}</p>
        </div>
      </div>
      <div className="flex min-w-0 shrink-0 flex-col gap-2">
        {error !== null && <p role="alert" className="break-words text-xs text-destructive">{error}</p>}
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" size="sm" disabled={!canStart} onClick={() => void start()}>{busy ? F.starting : F.start}</Button>
          <Button type="button" size="sm" variant="outline" disabled={busy} onClick={onClose}>{F.back}</Button>
        </div>
      </div>
    </div>
  );
}
