/**
 * Общие поля цели автономного запуска: проект, провайдер, модель и задача. Их делят «Run now» и форма расписания: что можно
 * выбрать, решает хост — провайдер без `agentRuns === true` выключен, под ним слова хоста (`agentRunsReason`); хост до запусков
 * агентов поля не отдаёт — тогда нейтральная подпись из каталога. Для Session готовность берётся из agentModes.
 * Модель и проект окно не проверяет: пустое поле — единственное
 * его условие, отказ хоста показан его же словами.
 */
import { useEffect, useId, useMemo, useState, type ReactNode } from 'react';
import type { Result } from '@parley/protocol';
import type { ParleyBridge } from '../../shared/bridge.js';
import { S } from '../../shared/strings.js';
import { projectName } from '../lib/project-name.js';
import { useUiStore } from '../store/ui.js';
import { useWorksStore } from '../store/works.js';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select.js';
import { Textarea } from '../ui/textarea.js';

type ProviderRow = Result<'providers.list'>['providers'][number];
type TargetKind = 'reads' | 'session' | 'builder';

/** Значение пункта «по умолчанию»: у Radix пустой строки в пункте быть не может. */
const DEFAULT_MODEL = '__default';

function providerReady(row: ProviderRow, kind: TargetKind): boolean {
  if (kind === 'builder') return row.available;
  return kind === 'session' ? row.agentModes?.session?.ok === true : row.agentRuns === true;
}

function providerReason(row: ProviderRow, kind: TargetKind): string | undefined {
  if (kind === 'builder') return S.parleyAgents.agentStart.providerUnavailable;
  if (kind === 'reads') return row.agentRunsReason;
  const status = row.agentModes?.session;
  return status?.ok === false ? status.reason : undefined;
}

/**
 * Открытый список не выше места, которое окну даёт Radix (`--radix-select-content-available-height`), и прокручивается внутри:
 * общий `SelectContent` держит `max-h-96`, и на окне 800×500 длинный список (семь провайдеров по две строки) у нижнего поля
 * вставал вверх и уходил за верхний край. Остальные экраны с `Select` остаются как были.
 */
export const FIT_LIST = 'max-h-[min(24rem,var(--radix-select-content-available-height))]';

/** Начальный выбор формы правки; у «Run now» его нет. */
export interface RunTargetInitial { project: string; provider: string; model: string | null }

export interface RunTarget {
  /** Проект, провайдер и модель, как они уйдут на хост; `null` — выбора нет. */
  project: string | null;
  provider: string | null;
  model: string | null;
  projects: string[];
  providers: ProviderRow[] | null;
  providersFailed: boolean;
  kind: TargetKind;
  setProject(value: string): void;
  setProvider(value: string): void;
  setModel(value: string | null): void;
}

/**
 * Состояние выбора цели. Первый выбор — подсказка, не решение: единственный проект и первый доступный провайдер подставляются,
 * пока человек не выбрал. Проект правимого расписания остаётся в списке, даже если окну он больше не известен.
 */
export function useRunTarget(bridge: ParleyBridge, initial?: RunTargetInitial, options?: { preferredProvider?: string | undefined; kind?: 'builder' }): RunTarget {
  const kind = options === undefined ? 'reads' : (options.kind ?? 'session');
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
    let alive = true;
    void bridge.call('providers.list', {}).then((result) => {
      if (alive) setProviders(result.providers);
    }).catch((err: unknown) => {
      console.warn('[parley] providers.list', err);
      if (alive) { setProviders([]); setProvidersFailed(true); }
    });
    return () => { alive = false; };
  }, [bridge]);

  const usable = (providers ?? []).filter(row => providerReady(row, kind));
  const defaultProvider = usable.find(row => row.id === options?.preferredProvider) ?? usable[0];
  return {
    project: project ?? projects[0] ?? null,
    provider: provider ?? defaultProvider?.id ?? null,
    model,
    projects, providers, providersFailed, kind,
    setProject,
    setProvider: (value) => { setProviderState(value); setModel(null); },
    setModel,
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
  const models = kind === 'reads' ? (providers ?? []).find(row => row.id === target.provider)?.models ?? [] : [];
  const noProvider = kind === 'builder' ? S.parleyAgents.agentStart.noProvider : F.noProviderCanRun;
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
            <SelectTrigger aria-label={F.provider} className="min-w-0 max-w-full"><SelectValue /></SelectTrigger>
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
        {providers !== null && !providersFailed && !hasProvider && <p className="text-xs text-muted-foreground">{noProvider}</p>}
      </div>
      {models.length > 0 && (
        <div className="flex min-w-0 flex-col gap-1">
          <span className="text-xs text-muted-foreground">{F.model}</span>
          <Select value={target.model ?? DEFAULT_MODEL} disabled={busy} onValueChange={(value) => target.setModel(value === DEFAULT_MODEL ? null : value)}>
            <SelectTrigger aria-label={F.model} className="min-w-0 max-w-full"><SelectValue /></SelectTrigger>
            <SelectContent className={FIT_LIST} collisionPadding={8}>
              <SelectItem value={DEFAULT_MODEL}>{F.modelDefault}</SelectItem>
              {models.map(item => <SelectItem key={item.id} value={item.id}>{item.label}</SelectItem>)}
            </SelectContent>
          </Select>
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
}

/** Поле задания и подсказка под ним. */
export function TaskField({ value, disabled, onChange, hint = S.parleyAgents.runs.form.taskHint }: TaskFieldProps): JSX.Element {
  const F = S.parleyAgents.runs.form;
  const id = useId();
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <label htmlFor={id} className="text-xs text-muted-foreground">{F.task}</label>
      <Textarea id={id} className="min-h-[96px]" value={value} disabled={disabled} onChange={(event) => onChange(event.target.value)} />
      <p className="text-xs text-muted-foreground">{hint}</p>
    </div>
  );
}
