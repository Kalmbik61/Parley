/**
 * Форма агента Parley: создание и правка. Имя файла больше не редактируется в окне:
 * новый агент сохраняется через `agents.create` (хост выбирает stem из имени),
 * правка идёт с прежним stem, предложение — через `agents.acceptProposal`.
 * Режим, цвет и провайдер выбираются в форме; инструкции считаются в байтах.
 */
import { useEffect, useId, useRef, useState } from 'react';
import { PARLEY_AGENT_TEMPLATES } from '@parley/core/parley-agent-templates';
import type { AgentColor, AgentMode, AgentProposalView, AgentRole } from '@parley/protocol';
import type { ParleyBridge } from '../../shared/bridge.js';
import { decodeIpcError } from '../../shared/ipc-error.js';
import { errorText, S } from '../../shared/strings.js';
import { Button } from '../ui/button.js';
import { Checkbox } from '../ui/checkbox.js';
import { Input } from '../ui/input.js';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select.js';
import { Textarea } from '../ui/textarea.js';
import { useProvidersStore } from '../store/providers.js';
import { useUiStore } from '../store/ui.js';
import { AGENT_DESCRIPTION_MAX, AGENT_INSTRUCTIONS_MAX_BYTES, AGENT_NAME_MAX, draftProblem, type AgentInitialDraft, type AgentProblem } from './agent-draft.js';
import { TryPanel } from './TryPanel.js';
import { AGENT_COLOR_VARS } from './AgentAvatar.js';
import { ModelField } from './ModelField.js';
import { OneTurnNote } from './OneTurnNote.js';
import { useParleyAgentsStore } from './agents-store.js';
import { okProviders, providerForMode } from './provider-for-mode.js';
import { FullAccessConsent } from './FullAccessConsent.js';
import { needsFullAccess, ProposalSchedule } from './ProposalStrip.js';

export interface AgentFormProps {
  bridge: ParleyBridge;
  /** Имя файла правимого агента; `null` — новый агент. */
  stem: string | null;
  /** Предложение агента, которое человек правит перед добавлением; тогда `stem` — `null`. */
  proposal?: AgentProposalView | undefined;
  /** Начальное содержимое для нового агента: дубликат, пример или пустой черновик. */
  initial?: AgentInitialDraft | undefined;
  /** Форма закрыта: «Back», успешное сохранение или удаление. */
  onClose: () => void;
  /** Открывает подробности пробы, если подключённый хост поддерживает запуски. */
  onOpenTryRun?: ((runId: string) => void) | undefined;
}

const EMPTY: AgentInitialDraft = { name: '', description: '', tools: [], instructions: '' };
const MODES: AgentMode[] = ['reads', 'session', 'own'];
const COLORS: AgentColor[] = ['clay', 'olive', 'slate', 'plum', 'ochre', 'teal'];
const TOOL_IDS = ['files', 'git'] as const;
/** `Record` не даст забыть роль, появившуюся в протоколе. */
const ROLES = Object.keys({ architect: 0, product: 0, builder: 0, tester: 0, reviewer: 0, analyst: 0 } satisfies Record<AgentRole, 0>) as AgentRole[];

function problemText(problem: AgentProblem): string {
  const P = S.parleyAgents.form.problems;
  switch (problem) {
    case 'nameTooLong': return P.nameTooLong(AGENT_NAME_MAX);
    case 'descriptionTooLong': return P.descriptionTooLong(AGENT_DESCRIPTION_MAX);
    case 'instructionsTooLong': return P.instructionsTooLong(AGENT_INSTRUCTIONS_MAX_BYTES / 1024);
    default: return P[problem];
  }
}

/** Сообщение хоста написано для человека и показывается как есть; чужая ошибка (код `failed`) — только общая фраза по коду. */
function failureText(err: unknown, action: string): string {
  const info = decodeIpcError(err);
  const message = info.code === 'failed' ? '' : info.message.trim();
  return message === '' ? errorText(info.code, action) : message;
}

export function AgentForm({ bridge, stem, proposal, initial, onClose, onOpenTryRun }: AgentFormProps): JSX.Element {
  const F = S.parleyAgents.form;
  const editing = stem !== null;
  const modesReady = useParleyAgentsStore((s) => s.modesReady);
  const providers = useProvidersStore((s) => s.providers);
  const providersLoaded = useProvidersStore((s) => s.loaded);
  const lastProvider = useUiStore((s) => s.ui.lastProvider);
  const dir = useParleyAgentsStore((s) => s.dir);

  /** Провайдер агента или выбор человека: пока он не готов, форма предлагает другой, а когда стал готов — возвращает его. */
  const wantedProvider = useRef<string | undefined>(undefined);

  const normalize = (base: AgentInitialDraft): AgentInitialDraft => {
    const mode = base.mode ?? modesReady[0] ?? 'reads';
    const color = base.color ?? COLORS[0];
    wantedProvider.current = base.provider;
    const provider = providerForMode(providers, mode, base.provider, lastProvider);
    return { ...base, mode, color, provider };
  };

  /** Пустой новый агент — обычная сессия любого вендора; у дубликата и агента из файла без mode — Reads. */
  const blank = (): AgentInitialDraft => (modesReady.includes('session') ? { ...EMPTY, mode: 'session' } : EMPTY);

  const [draft, setDraft] = useState<AgentInitialDraft>(() => normalize(EMPTY));
  const [loaded, setLoaded] = useState(!editing);
  const [gone, setGone] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Имя, под которым хост отдал агента при загрузке: подтверждение удаления называет сохранённый файл, а не черновик поля. */
  const [savedName, setSavedName] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [fullAccess, setFullAccess] = useState(false);
  /** Выбранный пример «Start from»; `''` — чистый агент. */
  const [template, setTemplate] = useState('');
  /** Номер текущей формы: ответ, пришедший после закрытия или смены агента, ничего не трогает. */
  const generation = useRef(0);
  const uid = useId();
  const fid = (name: string): string => `${uid}-${name}`;

  useEffect(() => {
    const current = ++generation.current;
    if (proposal !== undefined) {
      setDraft(normalize({ ...EMPTY, name: proposal.name, description: proposal.description, tools: proposal.tools, instructions: proposal.instructions, stem: proposal.stem,
        mode: proposal.mode, provider: proposal.provider, model: proposal.model }));
    } else if (stem === null && initial !== undefined) {
      setDraft(normalize({ ...EMPTY, ...initial, stem: initial.stem ?? undefined }));
    } else {
      setDraft(normalize(stem === null ? blank() : EMPTY));
    }
    setLoaded(stem === null); setGone(false);
    setBusy(false); setError(null); setConfirmDelete(false); setSavedName(''); setFullAccess(false); setTemplate('');
    if (stem !== null) {
      void bridge.call('agents.get', { stem }).then((result) => {
        if (current !== generation.current) return;
        if (result.agent === null) { setGone(true); return; }
        const { agent } = result;
        setDraft(normalize({ stem: agent.stem, name: agent.name, description: agent.description, tools: agent.tools, instructions: agent.instructions, mode: agent.mode, color: agent.color, provider: agent.provider, model: agent.model, role: agent.role }));
        setSavedName(agent.name);
        setLoaded(true);
      }).catch((err: unknown) => {
        if (current !== generation.current) return;
        console.warn('[parley] agents.get', err);
        setError(failureText(err, S.errors.actions.loadAgent));
      });
    }
    return () => { ++generation.current; };
  }, [bridge, stem, proposal?.id, initial]);

  useEffect(() => {
    setDraft((current) => {
      if (current.mode === undefined) return current;
      const nextProvider = providerForMode(providers, current.mode, wantedProvider.current ?? current.provider, lastProvider);
      if (nextProvider === current.provider) return current;
      return { ...current, provider: nextProvider };
    });
  }, [providers, lastProvider]);

  const patch = (next: Partial<AgentInitialDraft>): void => { setDraft((current) => ({ ...current, ...next })); };

  const setMode = (mode: AgentMode): void => {
    patch({ mode, provider: providerForMode(providers, mode, wantedProvider.current ?? draft.provider, lastProvider) });
  };

  const startFrom = stem === null && proposal === undefined && initial === undefined;
  const templates = PARLEY_AGENT_TEMPLATES.filter((item) => modesReady.includes(item.mode));
  const pickTemplate = (id: string): void => {
    const found = templates.find((item) => item.id === id);
    setTemplate(id);
    setDraft(normalize(found === undefined ? blank()
      : { name: found.name, description: found.description, mode: found.mode, color: found.color, role: 'role' in found ? found.role : undefined, tools: [...found.tools], instructions: found.instructions }));
  };

  const problem = draftProblem(draft);
  const consent = proposal !== undefined && needsFullAccess(proposal, draft.mode);
  const saveStem = stem ?? proposal?.stem ?? undefined;

  const fields = {
    name: draft.name.trim(),
    description: draft.description.trim(),
    tools: draft.tools as Array<'files' | 'git'>,
    instructions: draft.instructions,
    mode: draft.mode!,
    color: draft.color!,
    ...(draft.role !== undefined ? { role: draft.role } : {}),
    ...(draft.provider !== undefined && draft.provider !== '' ? { provider: draft.provider } : {}),
    // Модель принадлежит своему провайдеру: подставленный вместо неготового её не получает.
    ...(draft.model !== undefined && draft.model !== '' && (wantedProvider.current ?? draft.provider) === draft.provider ? { model: draft.model } : {}),
  };

  /** Сохранение: новый агент — `agents.create`, правка — `agents.save`, предложение — `agents.acceptProposal`. */
  const save = async (): Promise<void> => {
    if (busy || problem !== null) return;
    const current = generation.current;
    setBusy(true); setError(null);
    try {
      if (proposal !== undefined) {
        const answer = await bridge.call('agents.acceptProposal', {
          id: proposal.id,
          edit: saveStem !== undefined ? { stem: saveStem, ...fields } : fields,
          ...(proposal.schedule === undefined ? {} : { schedule: true }),
          ...(consent && fullAccess ? { fullAccess: true } : {}),
        });
        if (current !== generation.current) return;
        if (answer.status === 'exists') { setError(errorText('failed', S.errors.actions.saveAgent)); return; }
        useParleyAgentsStore.getState().removeProposal(proposal.id);
        void useParleyAgentsStore.getState().load(bridge);
        onClose();
        return;
      }
      if (editing) {
        const result = await bridge.call('agents.save', { stem: saveStem!, ...fields, replace: true });
        if (current !== generation.current) return;
        if (result.status === 'exists') { setError(errorText('failed', S.errors.actions.saveAgent)); return; }
      } else {
        await bridge.call('agents.create', fields);
      }
      void useParleyAgentsStore.getState().load(bridge);
      onClose();
    } catch (err: unknown) {
      if (current !== generation.current) return;
      console.warn(proposal === undefined ? (editing ? '[parley] agents.save' : '[parley] agents.create') : '[parley] agents.acceptProposal', err);
      setError(failureText(err, S.errors.actions.saveAgent));
    } finally {
      if (current === generation.current) setBusy(false);
    }
  };

  const remove = async (): Promise<void> => {
    if (busy || stem === null) return;
    const current = generation.current;
    setBusy(true); setError(null);
    try {
      await bridge.call('agents.delete', { stem });
      if (current !== generation.current) return;
      void useParleyAgentsStore.getState().load(bridge);
      onClose();
    } catch (err: unknown) {
      if (current !== generation.current) return;
      console.warn('[parley] agents.delete', err);
      setError(failureText(err, S.errors.actions.deleteAgent));
      setConfirmDelete(false);
    } finally {
      if (current === generation.current) setBusy(false);
    }
  };

  const toggleTool = (tool: string, on: boolean): void =>
    patch({ tools: on ? [...draft.tools.filter((t) => t !== tool), tool] : draft.tools.filter((t) => t !== tool) });

  const heading = <h2 className="shrink-0 font-heading text-lg">{editing ? F.titleEdit : proposal !== undefined ? F.titleProposal : F.titleNew}</h2>;
  if (editing && !loaded) {
    return (
      <div className="flex h-full min-h-0 flex-col gap-3 p-(--space-3)">
        {heading}
        {gone ? <p role="alert" className="text-sm text-destructive">{F.gone}</p> : error === null ? <p className="text-sm text-muted-foreground">{F.loading}</p> : <p role="alert" className="text-sm text-destructive">{error}</p>}
        <div><Button type="button" size="sm" variant="outline" onClick={onClose}>{F.back}</Button></div>
      </div>
    );
  }

  const locked = busy;
  const instructionsBytes = new TextEncoder().encode(draft.instructions).length;
  const showModeCards = modesReady.length > 1;
  const showReadsTools = draft.mode === 'reads';
  const okForMode = okProviders(providers, draft.mode!);
  const unreadyForMode = providers.filter((provider) => {
    if (provider.agentModes === undefined) return false;
    const modeState = provider.agentModes[draft.mode!];
    return modeState.ok === false;
  });
  // `own` выбирается только при допущенном провайдере (Р10); сохранённый агент `own` остаётся выбранным, но выбрать заново нельзя.
  const ownBlocked = providersLoaded && okProviders(providers, 'own').length === 0;
  const advancedPath = editing && dir !== null && stem !== null ? `${dir}/${stem}.md` : null;

  return (
    <div className="@container flex h-full min-h-0 flex-col gap-3 p-(--space-3)" data-agent-form={editing ? 'edit' : 'new'}>
      {heading}
      <div className="scrollbar-sleek flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto pr-1 text-sm @min-[640px]:flex-row @min-[640px]:items-start">
        <div className="flex min-w-0 flex-1 flex-col gap-3">
          {startFrom && (
            <div className="flex min-w-0 flex-col gap-1">
              <span className="text-xs text-muted-foreground">{F.startFrom}</span>
              <div className="flex min-w-0 flex-wrap gap-1.5" role="group" aria-label={F.startFrom}>
                {[{ id: '', name: F.blank }, ...templates].map((item) => (
                  <Button key={item.id} type="button" size="xs" variant={template === item.id ? 'default' : 'outline'} aria-pressed={template === item.id}
                    data-template={item.id} disabled={locked} onClick={() => pickTemplate(item.id)}>
                    {item.name}
                  </Button>
                ))}
              </div>
            </div>
          )}
          <div className="flex min-w-0 flex-col gap-3 min-[520px]:flex-row min-[520px]:items-start">
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <label htmlFor={fid('name')} className="text-xs text-muted-foreground">{F.name}</label>
              <Input id={fid('name')} value={draft.name} disabled={locked} onChange={(event) => patch({ name: event.target.value })} />
            </div>
            <div className="flex min-w-0 flex-col gap-1.5">
              <span className="text-xs text-muted-foreground">{F.color}</span>
              <div className="flex min-w-0 flex-wrap gap-2" role="group" aria-label={F.color}>
                {COLORS.map((color) => (
                  <button
                    key={color}
                    type="button"
                    aria-label={F.colors[color]}
                    aria-pressed={draft.color === color}
                    disabled={locked}
                    onClick={() => patch({ color })}
                    className={`h-7 w-7 shrink-0 rounded-full transition-all ${draft.color === color ? 'ring-2 ring-offset-2 ring-ring' : 'hover:scale-105'}`}
                    style={{ backgroundColor: AGENT_COLOR_VARS[color] }}
                  />
                ))}
              </div>
            </div>
          </div>
          <div className="flex min-w-0 flex-col gap-1">
            <span className="text-xs text-muted-foreground">{F.role}</span>
            <div className="flex min-w-0 flex-wrap gap-1.5" role="group" aria-label={F.role}>
              {[undefined, ...ROLES].map((role) => (
                <Button key={role ?? ''} type="button" size="xs" variant={draft.role === role ? 'default' : 'outline'} aria-pressed={draft.role === role}
                  data-agent-role={role ?? ''} disabled={locked} onClick={() => patch({ role })}>
                  {role === undefined ? F.noRole : S.parleyAgents.roles[role]}
                </Button>
              ))}
            </div>
          </div>
          {showModeCards && (
            <fieldset className="flex min-w-0 flex-col gap-1.5">
              <legend className="text-xs text-muted-foreground">{F.mode}</legend>
              <div className="grid grid-cols-1 min-[480px]:grid-cols-3 gap-2" role="group" aria-label={F.mode}>
                {MODES.filter((mode) => modesReady.includes(mode)).map((mode) => {
                  const selected = draft.mode === mode;
                  const blocked = mode === 'own' && ownBlocked;
                  return (
                    <button
                      key={mode}
                      type="button"
                      aria-pressed={selected}
                      disabled={locked || (blocked && !selected)}
                      data-agent-mode={mode}
                      onClick={() => setMode(mode)}
                      className={`flex min-w-0 flex-col gap-0.5 rounded-xl border p-2.5 text-start transition-colors ${selected ? 'border-ring bg-accent' : 'border-border bg-card hover:bg-accent'}`}
                    >
                      <span className="text-sm font-medium">{S.parleyAgents.modes[mode]}</span>
                      <span className="text-xs text-muted-foreground">{blocked ? F.ownUnavailable : F.modeHint[mode]}</span>
                    </button>
                  );
                })}
              </div>
              {/* Выбран другой режим: причины отказа `own` видны здесь, у выбранного `own` — под Runs on. */}
              {ownBlocked && modesReady.includes('own') && draft.mode !== 'own' && (
                <div className="space-y-1 text-xs text-muted-foreground" data-agent-own-reasons="">
                  {providers.map((provider) => {
                    const state = provider.agentModes?.own;
                    // Та же причина уже стоит под Runs on у выбранного режима — второй раз её не повторяем.
                    const shown = provider.agentModes?.[draft.mode!];
                    if (state === undefined || state.ok || (shown?.ok === false && shown.reason === state.reason)) return null;
                    return <p key={provider.id} className="break-words">{F.providerReason(provider.label, state.reason)}</p>;
                  })}
                </div>
              )}
            </fieldset>
          )}
          <div className="flex min-w-0 flex-col gap-1">
            <label htmlFor={fid('instructions')} className="text-xs text-muted-foreground">{F.instructions}</label>
            <Textarea id={fid('instructions')} className="min-h-[120px]" value={draft.instructions} disabled={locked} spellCheck={false}
              onChange={(event) => patch({ instructions: event.target.value })} />
            <div className="flex min-w-0 flex-wrap justify-between gap-1 text-xs text-muted-foreground">
              <span>{F.instructionsHint}</span>
              <span className={instructionsBytes > AGENT_INSTRUCTIONS_MAX_BYTES ? 'text-destructive' : undefined}>{F.bytesCounter(instructionsBytes, AGENT_INSTRUCTIONS_MAX_BYTES)}</span>
            </div>
          </div>
          {showReadsTools && (
            <fieldset className="flex min-w-0 flex-col gap-1.5">
              <legend className="text-xs text-muted-foreground">{F.whatItMayRead}</legend>
              <p className="text-xs text-muted-foreground">{F.whatItMayReadHint}</p>
              <div className="grid grid-cols-1 gap-2 min-[520px]:grid-cols-2">
                {TOOL_IDS.map((tool) => (
                  <label key={tool} className="flex items-start gap-2 rounded-xl border border-border bg-card p-3 text-xs transition-colors hover:bg-accent has-[[data-state=checked]]:border-ring has-[[data-state=checked]]:bg-accent">
                    <Checkbox aria-label={F[tool]} checked={draft.tools.includes(tool)} disabled={locked} onCheckedChange={(on) => toggleTool(tool, on === true)} />
                    <span className="flex min-w-0 flex-col"><span className="text-sm font-medium">{F[tool]}</span><span className="text-muted-foreground">{F[`${tool}Hint` as const]}</span></span>
                  </label>
                ))}
              </div>
            </fieldset>
          )}
          <div className="grid grid-cols-1 gap-3 min-[520px]:grid-cols-2">
            <div className="flex min-w-0 flex-col gap-1">
              <span className="text-xs text-muted-foreground">{F.runsOn}</span>
              {!providersLoaded ? (
                <p className="text-sm text-muted-foreground">{S.parleyAgents.runs.form.providerLoading}</p>
              ) : (
                <>
                  {okForMode.length > 0 ? (
                    <Select {...(draft.provider !== undefined ? { value: draft.provider } : {})} onValueChange={(provider) => { wantedProvider.current = provider; patch({ provider, ...(provider === draft.provider ? {} : { model: undefined }) }); }} disabled={locked}>
                      <SelectTrigger aria-label={F.runsOn}>
                        <SelectValue placeholder={F.providerDefault} />
                      </SelectTrigger>
                      <SelectContent>
                        {okForMode.map((provider) => (
                          <SelectItem key={provider.id} value={provider.id}>{provider.label}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  ) : (
                    <p className="text-xs text-muted-foreground">{F.noProvider}</p>
                  )}
                  {draft.mode === 'own' && <OneTurnNote provider={draft.provider} />}
                  <ModelField value={draft.model ?? null} provider={providers.find(row => row.id === draft.provider)} disabled={locked}
                    onChange={(model) => { wantedProvider.current = draft.provider; patch({ model: model ?? undefined }); }} />
                  {unreadyForMode.length > 0 && (
                    <div className="space-y-1 text-xs text-muted-foreground">
                      {unreadyForMode.map((provider) => {
                        const state = provider.agentModes![draft.mode!];
                        return state.ok === false ? <p key={provider.id}>{F.providerReason(provider.label, state.reason)}</p> : null;
                      })}
                    </div>
                  )}
                </>
              )}
            </div>
            <div className="flex min-w-0 flex-col gap-1">
              <label htmlFor={fid('description')} className="text-xs text-muted-foreground">{F.description}</label>
              <Input id={fid('description')} value={draft.description} disabled={locked} onChange={(event) => patch({ description: event.target.value })} />
            </div>
          </div>
          <div className="flex min-w-0 flex-col gap-1">
            <span className="text-xs text-muted-foreground">{F.advanced}</span>
            <p className="text-xs text-muted-foreground">
              {advancedPath !== null ? F.advancedStored(advancedPath) : F.advancedAfterSave}
            </p>
          </div>
        </div>
        {showReadsTools && onOpenTryRun !== undefined && (
          <div className="min-w-0 @min-[640px]:w-1/3 @min-[640px]:shrink-0">
            <TryPanel
              bridge={bridge}
              draft={{ name: fields.name, instructions: fields.instructions, tools: fields.tools }}
              provider={fields.provider}
              model={fields.model}
              locked={locked}
              valid={draftProblem({ ...fields, description: '' }) === null}
              onOpenRun={onOpenTryRun}
            />
          </div>
        )}
      </div>
      <div className="flex min-w-0 shrink-0 flex-col gap-2">
        <div className="flex min-w-0 flex-col gap-0.5 text-xs">
          {error !== null ? <p role="alert" className="break-words text-destructive">{error}</p> : null}
          {proposal?.schedule !== undefined && <p className="break-words text-muted-foreground"><ProposalSchedule proposal={proposal} /></p>}
          {consent && <FullAccessConsent checked={fullAccess} disabled={busy} onChange={setFullAccess} />}
          {problem !== null && (draft.name !== '' || draft.description !== '' || draft.instructions !== '')
            ? <p className="break-words text-muted-foreground">{problemText(problem)}</p> : null}
        </div>
        {confirmDelete ? (
          <div className="space-y-2 rounded-xl border border-destructive/40 p-3" role="group" aria-label={F.deleteAgent}>
            <p className="text-xs">{F.deleteConfirm(savedName, `${stem ?? ''}.md`)}</p>
            <div className="flex gap-2">
              <Button type="button" size="sm" variant="destructive" disabled={busy} onClick={() => void remove()}>{F.deleteConfirmButton}</Button>
              <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => setConfirmDelete(false)}>{F.cancel}</Button>
            </div>
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" size="sm" disabled={busy || problem !== null || (consent && !fullAccess)} onClick={() => void save()}>{busy ? F.saving : proposal?.schedule !== undefined ? S.parleyAgents.proposals.acceptSchedule : F.save}</Button>
            <Button type="button" size="sm" variant="outline" disabled={busy} onClick={onClose}>{F.back}</Button>
            {editing ? <Button type="button" size="sm" variant="outline" className="ms-auto" disabled={busy} onClick={() => setConfirmDelete(true)}>{F.deleteAgent}</Button> : null}
          </div>
        )}
      </div>
    </div>
  );
}
