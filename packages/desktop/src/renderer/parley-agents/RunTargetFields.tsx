/**
 * Общие поля цели автономного запуска: проект, провайдер, модель и задача. Их делят «Run now» и форма расписания: что можно
 * выбрать, решает хост. Готовность берётся из `agentModes`; «Run now» для Reads сохраняет совместимость со старыми хостами
 * через `agentRuns`. Недоступные провайдеры выключены, под ними причина хоста или нейтральная подпись из каталога.
 */
import { useEffect, useId, useMemo, useState, type ReactNode } from 'react';
import type { AgentMode, Result } from '@parley/protocol';
import type { ParleyBridge } from '../../shared/bridge.js';
import { S } from '../../shared/strings.js';
import { projectName } from '../lib/project-name.js';
import { useUiStore } from '../store/ui.js';
import { useWorksStore } from '../store/works.js';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select.js';
import { Textarea } from '../ui/textarea.js';
import { OneTurnNote } from './OneTurnNote.js';

type ProviderRow = Result<'providers.list'>['providers'][number];
type TargetKind = AgentMode | 'legacy-reads' | 'builder' | 'scheduled-session';

/** Значение пункта «по умолчанию»: Radix требует непустое значение, а идентификатор модели не содержит пробелов. */
const DEFAULT_MODEL = 'default model';

function providerReady(row: ProviderRow, kind: TargetKind): boolean {
  if (kind === 'builder') return row.available;
  if (kind === 'legacy-reads') return row.agentModes?.reads.ok ?? row.agentRuns === true;
  if (kind === 'scheduled-session') return row.agentModes?.session?.ok === true && row.scheduledSession?.ok === true;
  return row.agentModes?.[kind]?.ok === true;
}

function providerReason(row: ProviderRow, kind: TargetKind): string | undefined {
  if (kind === 'builder') return S.parleyAgents.agentStart.providerUnavailable;
  if (kind === 'legacy-reads' && row.agentModes === undefined) return row.agentRunsReason;
  if (kind === 'scheduled-session' && row.scheduledSession?.ok !== true) {
    return row.scheduledSession?.reason ?? S.parleyAgents.schedules.form.sessionProfileUnavailable;
  }
  const mode = kind === 'scheduled-session' ? 'session' : kind === 'legacy-reads' ? 'reads' : kind;
  const status = row.agentModes?.[mode];
  return status?.ok === false ? status.reason : undefined;
}

/**
 * Открытый список не выше места, которое окну даёт Radix (`--radix-select-content-available-height`), и прокручивается внутри:
 * общий `SelectContent` держит `max-h-96`, и на окне 800×500 длинный список (семь провайдеров по две строки) у нижнего поля
 * вставал вверх и уходил за верхний край. Остальные экраны с `Select` остаются как были.
 */
export const FIT_LIST = 'max-h-[min(24rem,var(--radix-select-content-available-height))]';

/** Начальный выбор формы правки; у «Run now» его нет. */
export interface RunTargetInitial { project: string; provider: string | null; model: string | null }

export interface RunTarget {
  /** Проект, провайдер и модель, как они уйдут на хост; `null` — выбора нет. */
  project: string | null;
  provider: string | null;
  model: string | null;
  projects: string[];
  providers: ProviderRow[] | null;
  providersFailed: boolean;
  providerReady: boolean;
  showModel: boolean;
  modelUnavailable: boolean;
  kind: TargetKind;
  setProject(value: string): void;
  setProvider(value: string): void;
  setModel(value: string | null): void;
}

/**
 * Состояние выбора цели. Первый выбор — подсказка, не решение: единственный проект и первый доступный провайдер подставляются,
 * пока человек не выбрал. Проект правимого расписания остаётся в списке, даже если окну он больше не известен.
 */
export function useRunTarget(bridge: ParleyBridge, initial?: RunTargetInitial, options?: { preferredProvider?: string | undefined; kind?: AgentMode | 'builder'; scheduleTimer?: boolean }): RunTarget {
  const mode = options === undefined ? 'legacy-reads' : (options.kind ?? 'session');
  const kind = mode === 'session' && options?.scheduleTimer ? 'scheduled-session' : mode;
  const entries = useWorksStore(s => s.entries);
  const hidden = useUiStore(s => s.ui.hiddenProjects);
  const initialProject = initial?.project;
  const projects = useMemo(() => {
    const known = [...new Set(entries.map(entry => entry.projectPath))].filter(path => !hidden.includes(path));
    if (initialProject !== undefined && !known.includes(initialProject)) known.push(initialProject);
    return known.sort();
  }, [entries, hidden, initialProject]);
  const [providers, setProviders] = useState<ProviderRow[] | null>(null);
  const [providersFailed, setProvidersFailed] = useState(false);
  const [project, setProject] = useState<string | null>(initial?.project ?? null);
  const [provider, setProviderState] = useState<string | null>(initial?.provider ?? null);
  const [model, setModel] = useState<string | null>(initial?.model ?? null);

  useEffect(() => {
    let generation = 0;
    const load = (): void => {
      const current = ++generation;
      void bridge.call('providers.list', {}).then((result) => {
        if (current === generation) { setProviders(result.providers); setProvidersFailed(false); }
      }).catch((err: unknown) => {
        console.warn('[parley] providers.list', err);
        if (current === generation) { setProviders(rows => rows ?? []); setProvidersFailed(true); }
      });
    };
    load();
    // Готовность меняется и при открытой форме: вход, ключ, конец проверки песочницы (12.10).
    const off = bridge.on('providers.changed', load);
    return () => { generation = -1; off(); };
  }, [bridge]);

  const usable = (providers ?? []).filter(row => providerReady(row, kind));
  const defaultProvider = usable.find(row => row.id === options?.preferredProvider) ?? usable[0];
  const effectiveProvider = provider ?? defaultProvider?.id ?? null;
  const models = providers?.find(row => row.id === effectiveProvider)?.models;
  const showModel = options?.scheduleTimer === true || kind === 'reads' || kind === 'legacy-reads' || model !== null;
  return {
    project: project ?? projects[0] ?? null,
    provider: effectiveProvider,
    model,
    providerReady: (options?.scheduleTimer !== true || !providersFailed) && usable.some(row => row.id === effectiveProvider),
    showModel,
    modelUnavailable: model !== null && models != null && !models.some(item => item.id === model),
    projects, providers, providersFailed, kind,
    setProject,
    setProvider: (value) => {
      setProviderState(value);
      if (value !== effectiveProvider) setModel(null);
    },
    // Выбор модели закрепляет провайдера: сменится умолчание — модель прошлого не уедет к новому.
    setModel: (value) => {
      setProviderState(effectiveProvider);
      setModel(value);
    },
  };
}

export interface RunTargetFieldsProps {
  target: RunTarget;
  /** Поля выключены, пока идёт запрос. */
  busy: boolean;
  workspace?: ReactNode;
}

export function RunTargetFields({ target, busy, workspace }: RunTargetFieldsProps): JSX.Element {
  const F = S.parleyAgents.runs.form;
  const uid = useId();
  const { projects, providers, providersFailed, kind } = target;
  const hasProvider = (providers ?? []).some(row => providerReady(row, kind));
  const selectedProvider = providers?.find(row => row.id === target.provider);
  const models = selectedProvider?.models ?? [];
  const unknownProvider = providers !== null && target.provider !== null && selectedProvider === undefined;
  const selectedReason = selectedProvider === undefined || providerReady(selectedProvider, kind)
    ? null : providerReason(selectedProvider, kind) ?? F.providerUnavailable;
  const savedModel = target.model !== null && !models.some(item => item.id === target.model) ? target.model : null;
  const noProvider = kind === 'builder' ? S.parleyAgents.agentStart.noProvider
    : kind === 'scheduled-session' ? S.parleyAgents.schedules.form.sessionProfileUnavailable : F.noProviderCanRun;
  return (
    <>
      <div className="flex min-w-0 flex-col gap-1">
        <span id={`${uid}-project`} className="text-xs text-muted-foreground">{F.project}</span>
        {projects.length === 0 ? <p className="text-muted-foreground">{F.noProjects}</p> : (
          <Select value={target.project ?? ''} disabled={busy} onValueChange={target.setProject}>
            <SelectTrigger aria-label={F.project} className="min-w-0 max-w-full"><SelectValue /></SelectTrigger>
            <SelectContent className={FIT_LIST} collisionPadding={8}>
              {projects.map(path => <SelectItem key={path} value={path} title={path}>{projectName(path)}</SelectItem>)}
            </SelectContent>
          </Select>
        )}
        {target.project !== null && <p className="truncate text-xs text-muted-foreground" title={target.project}>{target.project}</p>}
      </div>
      {workspace}
      <div className="flex min-w-0 flex-col gap-1">
        <span className="text-xs text-muted-foreground">{F.provider}</span>
        {providers === null ? <p className="text-muted-foreground">{F.providerLoading}</p> : (
          <Select value={target.provider ?? ''} disabled={busy} onValueChange={target.setProvider}>
            <SelectTrigger aria-label={F.provider} className="min-w-0 max-w-full">
              <SelectValue>{selectedProvider?.label ?? target.provider}</SelectValue>
            </SelectTrigger>
            <SelectContent className={FIT_LIST} collisionPadding={8}>
              {providers.map(row => {
                const ok = providerReady(row, kind);
                const why = ok ? null : (providerReason(row, kind) ?? F.providerUnavailable);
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
        {kind === 'own' && <OneTurnNote provider={target.provider} />}
        {selectedReason !== null && <p role="alert" className="text-xs text-destructive">{selectedReason}</p>}
        {unknownProvider && <p role="alert" className="text-xs text-destructive">{F.providerUnavailable}</p>}
        {providers !== null && !providersFailed && !hasProvider && selectedReason === null && !unknownProvider &&
          <p className="text-xs text-muted-foreground">{noProvider}</p>}
      </div>
      {target.showModel && (models.length > 0 || savedModel !== null) && (
        <div className="flex min-w-0 flex-col gap-1">
          <span className="text-xs text-muted-foreground">{F.model}</span>
          <Select value={target.model ?? DEFAULT_MODEL} disabled={busy} onValueChange={(value) => target.setModel(value === DEFAULT_MODEL ? null : value)}>
            <SelectTrigger aria-label={F.model} className="min-w-0 max-w-full"><SelectValue /></SelectTrigger>
            <SelectContent className={FIT_LIST} collisionPadding={8}>
              <SelectItem value={DEFAULT_MODEL}>{F.modelDefault}</SelectItem>
              {savedModel !== null && <SelectItem value={savedModel} disabled={target.modelUnavailable}>{savedModel}</SelectItem>}
              {models.map(item => <SelectItem key={item.id} value={item.id}>{item.label}</SelectItem>)}
            </SelectContent>
          </Select>
          {target.modelUnavailable && <p role="alert" className="text-xs text-destructive">{S.parleyAgents.schedules.form.problems.modelUnavailable}</p>}
        </div>
      )}
    </>
  );
}

export interface TaskFieldProps {
  value: string;
  disabled: boolean;
  onChange(value: string): void;
  hint?: string;
  label?: string;
}

/** Поле задания и подсказка под ним. */
export function TaskField({ value, disabled, onChange, hint = S.parleyAgents.runs.form.taskHint, label = S.parleyAgents.runs.form.task }: TaskFieldProps): JSX.Element {
  const id = useId();
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <label htmlFor={id} className="text-xs text-muted-foreground">{label}</label>
      <Textarea id={id} className="min-h-[96px]" value={value} disabled={disabled} onChange={(event) => onChange(event.target.value)} />
      <p className="text-xs text-muted-foreground">{hint}</p>
    </div>
  );
}
