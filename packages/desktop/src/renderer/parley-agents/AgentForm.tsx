/**
 * Форма агента Parley: создание и правка файла `<дом>/agents/<имя>.md`. Имя файла выводится из имени, пока человек
 * его не правил (как в `RecipeSavePanel`); занятое имя хост не перезаписывает — форма предлагает Rename или Replace.
 * При правке агент грузится через `agents.get`, имя файла не меняется. Удаление — после подтверждения.
 * С `proposal` форма открыта над предложением агента: поля взяты из него, сохранение шлёт `agents.acceptProposal` с правкой
 * и не заменяет чужой файл. Поле инструкций прокручивается, кнопки внизу остаются на виду: форма помещается в окно 800×500.
 */
import { useEffect, useId, useRef, useState } from 'react';
import type { AgentColor, AgentMode, AgentProposalView } from '@parley/protocol';
import type { ParleyBridge } from '../../shared/bridge.js';
import { decodeIpcError } from '../../shared/ipc-error.js';
import { errorText, S } from '../../shared/strings.js';
import { Button } from '../ui/button.js';
import { Checkbox } from '../ui/checkbox.js';
import { Input } from '../ui/input.js';
import { Textarea } from '../ui/textarea.js';
import { AGENT_DESCRIPTION_MAX, AGENT_INSTRUCTIONS_MAX_BYTES, AGENT_NAME_MAX, agentStem, draftProblem, type AgentDraft, type AgentProblem } from './agent-draft.js';
import { useParleyAgentsStore } from './agents-store.js';

export interface AgentInitialDraft extends AgentDraft {
  mode?: AgentMode | undefined;
  color?: AgentColor | undefined;
  provider?: string | undefined;
}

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
}

const EMPTY: AgentInitialDraft = { stem: '', name: '', description: '', tools: [], instructions: '' };
const TOOL_IDS = ['files', 'git'] as const;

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

export function AgentForm({ bridge, stem, proposal, initial, onClose }: AgentFormProps): JSX.Element {
  const F = S.parleyAgents.form;
  const editing = stem !== null;
  const [draft, setDraft] = useState<AgentInitialDraft>(EMPTY);
  const [loaded, setLoaded] = useState(!editing);
  const [gone, setGone] = useState(false);
  const [fileTouched, setFileTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [exists, setExists] = useState(false);
  /** Имя, под которым хост отдал агента при загрузке: подтверждение удаления называет сохранённый файл, а не черновик поля. */
  const [savedName, setSavedName] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  /** Номер текущей формы: ответ, пришедший после закрытия или смены агента, ничего не трогает. */
  const generation = useRef(0);
  const fileInput = useRef<HTMLInputElement>(null);
  const uid = useId();
  const fid = (name: string): string => `${uid}-${name}`;

  useEffect(() => {
    const current = ++generation.current;
    // Имя файла предложения человек не выводил из имени: считаем его уже правленным.
    if (proposal !== undefined) {
      setDraft({ stem: proposal.stem, name: proposal.name, description: proposal.description, tools: proposal.tools, instructions: proposal.instructions });
    } else if (stem === null && initial !== undefined) {
      setDraft({ ...EMPTY, ...initial, stem: initial.stem || agentStem(initial.name) });
    } else {
      setDraft(EMPTY);
    }
    setLoaded(stem === null); setGone(false); setFileTouched(proposal !== undefined || (stem === null && initial !== undefined && initial.stem !== ''));
    setBusy(false); setError(null); setExists(false); setConfirmDelete(false); setSavedName('');
    if (stem !== null) {
      void bridge.call('agents.get', { stem }).then((result) => {
        if (current !== generation.current) return;
        if (result.agent === null) { setGone(true); return; }
        const { agent } = result;
        setDraft({ stem: agent.stem, name: agent.name, description: agent.description, tools: agent.tools, instructions: agent.instructions, mode: agent.mode, color: agent.color, provider: agent.provider });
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

  const patch = (next: Partial<AgentInitialDraft>): void => { setDraft((current) => ({ ...current, ...next })); setExists(false); };
  const problem = draftProblem(draft);

  const fields = {
    name: draft.name.trim(),
    description: draft.description.trim(),
    tools: draft.tools as Array<'files' | 'git'>,
    instructions: draft.instructions,
    ...(draft.mode !== undefined && { mode: draft.mode }),
    ...(draft.color !== undefined && { color: draft.color }),
    ...(draft.provider !== undefined && { provider: draft.provider }),
  };

  /** Сохранение: новый агент — `agents.create`, правка — `agents.save`, предложение — `agents.acceptProposal`. */
  const save = async (replace: boolean): Promise<void> => {
    if (busy || problem !== null) return;
    const current = generation.current;
    setBusy(true); setError(null);
    try {
      if (proposal !== undefined) {
        const answer = await bridge.call('agents.acceptProposal', {
          id: proposal.id,
          edit: { stem: draft.stem, ...fields },
        });
        if (current !== generation.current) return;
        if (answer.status === 'exists') { setExists(true); return; }
        useParleyAgentsStore.getState().removeProposal(proposal.id);
        void useParleyAgentsStore.getState().load(bridge);
        onClose();
        return;
      }
      if (editing) {
        const result = await bridge.call('agents.save', { stem: draft.stem, ...fields, replace: true });
        if (current !== generation.current) return;
        if (result.status === 'exists') { setExists(true); return; }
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
  const renameFile = (): void => { setExists(false); fileInput.current?.focus(); fileInput.current?.select(); };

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
  return (
    <div className="flex h-full min-h-0 flex-col gap-3 p-(--space-3)" data-agent-form={editing ? 'edit' : 'new'}>
      {heading}
      <div className="scrollbar-sleek flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto pr-1 text-sm">
        <div className="grid grid-cols-2 gap-3">
          <div className="flex min-w-0 flex-col gap-1">
            <label htmlFor={fid('name')} className="text-xs text-muted-foreground">{F.name}</label>
            <Input id={fid('name')} value={draft.name} disabled={locked}
              onChange={(event) => {
                const name = event.target.value;
                // Имя файла следует за именем, пока его не правили руками; при правке агента оно не меняется.
                patch(!editing && !fileTouched ? { name, stem: agentStem(name) } : { name });
              }} />
          </div>
          <div className="flex min-w-0 flex-col gap-1">
            <label htmlFor={fid('file')} className="text-xs text-muted-foreground">{F.file}</label>
            <Input id={fid('file')} ref={fileInput} value={draft.stem} disabled={locked || editing} spellCheck={false}
              onChange={(event) => { setFileTouched(true); patch({ stem: event.target.value }); }} />
          </div>
        </div>
        <div className="flex min-w-0 flex-col gap-1">
          <label htmlFor={fid('description')} className="text-xs text-muted-foreground">{F.description}</label>
          <Input id={fid('description')} value={draft.description} disabled={locked} onChange={(event) => patch({ description: event.target.value })} />
        </div>
        <fieldset className="flex min-w-0 flex-col gap-1.5">
          <legend className="text-xs text-muted-foreground">{F.tools}</legend>
          <p className="text-xs text-muted-foreground">{F.toolsHint}</p>
          {TOOL_IDS.map((tool) => (
            <label key={tool} className="flex items-start gap-2 text-xs">
              <Checkbox aria-label={F[tool]} checked={draft.tools.includes(tool)} disabled={locked} onCheckedChange={(on) => toggleTool(tool, on === true)} />
              <span className="flex min-w-0 flex-col"><span className="text-sm">{F[tool]}</span><span className="text-muted-foreground">{F[`${tool}Hint` as const]}</span></span>
            </label>
          ))}
        </fieldset>
        <div className="flex min-w-0 flex-col gap-1">
          <label htmlFor={fid('instructions')} className="text-xs text-muted-foreground">{F.instructions}</label>
          <Textarea id={fid('instructions')} className="min-h-[140px]" value={draft.instructions} disabled={locked} spellCheck={false}
            onChange={(event) => patch({ instructions: event.target.value })} />
        </div>
      </div>
      <div className="flex min-w-0 shrink-0 flex-col gap-2">
        <div className="flex min-w-0 flex-col gap-0.5 text-xs">
          {error !== null ? <p role="alert" className="break-words text-destructive">{error}</p> : null}
          {exists ? <p role="alert" data-agent-exists className="break-words text-destructive">{proposal === undefined ? F.exists(draft.stem) : F.existsProposal(draft.stem)}</p> : null}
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
            {exists ? (
              <>
                <Button type="button" size="sm" variant="outline" disabled={busy} onClick={renameFile}>{F.rename}</Button>
                {proposal === undefined ? <Button type="button" size="sm" disabled={busy} onClick={() => void save(true)}>{F.replace}</Button> : null}
              </>
            ) : (
              <Button type="button" size="sm" disabled={busy || problem !== null} onClick={() => void save(false)}>{busy ? F.saving : F.save}</Button>
            )}
            <Button type="button" size="sm" variant="outline" disabled={busy} onClick={onClose}>{F.back}</Button>
            {editing ? <Button type="button" size="sm" variant="outline" className="ml-auto" disabled={busy} onClick={() => setConfirmDelete(true)}>{F.deleteAgent}</Button> : null}
          </div>
        )}
      </div>
    </div>
  );
}
