/**
 * Форма «New task» (этапы 6.2д и 7.6а). Поле ввода собрано из деталей поля чата: вложения, скриншот из буфера, брошенные
 * файлы и диктовка. Черновик у каждого проекта свой и переживает закрытие формы и перезапуск окна. Задачу создаёт
 * вызывающий (`onCreate`): без него кнопки нет.
 */
import { Chevron, SUMMARY } from './disclosure.js';
import { useEffect, useRef, useState, type ClipboardEvent, type DragEvent, type KeyboardEvent, type ReactNode } from 'react';
import { toast } from 'sonner';
import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import type { TaskPriority } from '@parley/core';
import type { AgentSummary, TaskAttachment } from '@parley/protocol';
import type { ParleyBridge } from '../../shared/bridge.js';
import { isImagePath } from '../../shared/image-path.js';
import { decodeIpcError } from '../../shared/ipc-error.js';
import { S } from '../../shared/strings.js';
import { AgentChoiceList } from '../board/AgentChoiceList.js';
import { AttachButton, AttachmentRow, filePaths, pasteFiles } from '../chat/prompt-files.js';
import { pasteClipboardImage } from '../chat/paste-image.js';
import { useProvidersStore } from '../store/providers.js';
import { openCycles, usePlanningData } from './planning.js';
import { dragHasFiles } from '../terminal/drop.js';
import { Button } from '../ui/button.js';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../ui/dialog.js';
import { useDictationStore } from '../voice/dictation-store.js';
import { MicButton } from '../voice/MicButton.js';
import { useTextareaDictation } from '../voice/targets.js';

/** Кто делает. Порядок — как в макете. */
export const TASK_WHO = ['none', 'agent', 'team'] as const;
export type TaskWhoChoice = (typeof TASK_WHO)[number];

/** Столько файлов принимает `tasks.create`. */
export const TASK_ATTACHMENTS_MAX = 16;

export interface NewTaskRequest {
  /** Ключ команды: тот же при повторе того же содержимого, поэтому потерянный ответ не даёт второй задачи. */
  commandId: string;
  title: string;
  description: string;
  attachments: TaskAttachment[];
  who: TaskWhoChoice;
  /** ID агента при `who: 'agent'`. */
  agent?: string;
  /** «It is done when» — кроме `who: 'none'`. */
  criteria?: string[];
  /** Пожелания команде при `who: 'team'`. */
  wishes?: string;
  priority: TaskPriority;
  dueDate: string | null;
  workId: string | null;
  goalId?: string;
  cycleId?: string;
}

interface Draft {
  /** Цель комнаты, положенная в текст кнопкой «Создать задачу»: следующая такая просьба встаёт вместо неё. */
  asked?: string;
  text: string;
  /** Файл, каким он был в момент выбора: хост копирует только такой же. */
  attachments: readonly TaskAttachment[];
  agent: string;
  criteria: string;
  wishes: string;
  priority: TaskPriority;
  dueDate: string;
  workId: string;
  /** `undefined` — не выбирали: берётся то, что задала страница цели или цикла. */
  goalId?: string | undefined;
  cycleId?: string | undefined;
  /** Что уже отправляли и под каким ключом. */
  sent?: { body: string; id: string };
}

const EMPTY_DRAFT: Draft = { text: '', attachments: [], agent: '', criteria: '', wishes: '', priority: 'none', dueDate: '', workId: '' };

interface DraftState {
  drafts: Record<string, Draft>;
  /** Последний выбор «кто делает» — общий для проектов. */
  who: TaskWhoChoice;
  /** Проекты, чья задача сейчас записывается: переживает закрытие формы, но не перезапуск. */
  sending: Record<string, boolean>;
  setSending(project: string, sending: boolean): void;
  /** Другое место окна просит открыть форму этого проекта с таким текстом. Не переживает перезапуск. */
  requested: { path: string; text: string } | null;
  request(path: string, text: string): void;
  patch(project: string, next: Partial<Draft>): void;
  clear(project: string): void;
  setWho(who: TaskWhoChoice): void;
}

/** Цель из комнаты в набранный текст: набранное человеком остаётся, цель прежней просьбы заменяется, а не склеивается. */
export function withAsked(draft: { text: string; asked?: string } | undefined, asked: string): { text: string; asked: string } {
  const typed = draft?.asked === undefined ? draft?.text ?? '' : draft.text.replace(draft.asked, '').trim();
  return { text: typed.includes(asked) ? typed : typed.trim() === '' ? asked : `${typed}\n\n${asked}`, asked };
}

export const useNewTaskDrafts = create<DraftState>()(persist(set => ({
  drafts: {},
  who: 'none',
  sending: {},
  requested: null,
  request: (path, text) => set({ requested: { path, text } }),
  setSending: (project, sending) => set(state => ({ sending: { ...state.sending, [project]: sending } })),
  patch: (project, next) => set(state => ({ drafts: { ...state.drafts, [project]: { ...EMPTY_DRAFT, ...state.drafts[project], ...next } } })),
  clear: project => set(state => {
    const drafts = { ...state.drafts };
    delete drafts[project];
    return { drafts };
  }),
  setWho: who => set({ who }),
}), { name: 'parley.new-task', version: 2, partialize: ({ drafts, who }) => ({ drafts, who }) }));

export const TASK_TITLE_MAX = 120;

/** Название — первая непустая строка, обрезанная по слову; полный текст остаётся описанием. */
export function taskTitle(text: string): string {
  const line = text.split('\n').map(item => item.trim()).find(Boolean) ?? '';
  if (line.length <= TASK_TITLE_MAX) return line;
  const space = line.lastIndexOf(' ', TASK_TITLE_MAX);
  // Без пробела режем по знаку, не разрывая суррогатную пару.
  return line.slice(0, space > 0 ? space : TASK_TITLE_MAX).replace(/[\uD800-\uDBFF]$/, '').trimEnd();
}

const lines = (text: string): string[] => text.split('\n').map(line => line.trim()).filter(Boolean);

/** Свёрнутый блок: открытость держит сам, чтобы стёртый текст не схлопывал его под руками. */
function Fold({ title, hint, filled, children }: { title: string; hint: string; filled: boolean; children: ReactNode }): JSX.Element {
  const [open, setOpen] = useState(filled);
  return (
    <details className="group" open={open} onToggle={event => setOpen(event.currentTarget.open)}>
      <summary className={SUMMARY}><Chevron />{title} <span className="text-xs text-muted-foreground">{hint}</span></summary>
      {children}
    </details>
  );
}

export interface NewTaskProps {
  open: boolean;
  onClose(): void;
  /** Открыть форму снова: запись не удалась уже после её закрытия. */
  onReopen(): void;
  bridge: ParleyBridge;
  projectPath: string;
  /** Workspace спрашиваем, только если их несколько. */
  workspaces: readonly { id: string; title: string }[];
  /** Цель и цикл страницы, с которой открыли форму. */
  preset?: { goalId?: string; cycleId?: string } | undefined;
  /** Почему «A team» сейчас нельзя; пустая строка — причина ещё неизвестна; нет — можно. */
  teamUnavailable?: string | undefined;
  /** «Check before the start» выключен (§7.8): команда начинает без подтверждения. */
  teamStartsNow?: boolean | undefined;
  onCreate?: ((task: NewTaskRequest) => Promise<void>) | undefined;
  /** Открыть вкладку «Агенты», когда работать некому. */
  onCreateAgent?: (() => void) | undefined;
  /** «Входящие»: агенту и команде негде работать, и выбора исполнителя нет. */
  noProject?: boolean | undefined;
}

export function NewTask({ open, onClose, onReopen, bridge, projectPath, workspaces, preset, teamUnavailable: hostReason, teamStartsNow = false, onCreate, onCreateAgent, noProject = false }: NewTaskProps): JSX.Element {
  const N = S.flow.newTask;
  const draft = useNewTaskDrafts(state => state.drafts[projectPath]) ?? EMPTY_DRAFT;
  const chosen = useNewTaskDrafts(state => state.who);
  const [agents, setAgents] = useState<AgentSummary[]>([]);
  /** В библиотеке нет ни одного агента с провайдером: команде не из кого собраться. */
  const [noTeam, setNoTeam] = useState(false);
  const teamUnavailable = noTeam ? S.flow.newTask.teamNoAgents : hostReason;
  const who = noProject || (chosen === 'team' && teamUnavailable !== undefined) ? 'none' : chosen;
  const patch = (next: Partial<Draft>): void => useNewTaskDrafts.getState().patch(projectPath, next);
  const current = (): Draft => useNewTaskDrafts.getState().drafts[projectPath] ?? EMPTY_DRAFT;
  const attach = async (paths: readonly string[]): Promise<void> => {
    // Пока задача записывается, новые файлы в неё уже не попадут и пропали бы вместе с черновиком.
    if (paths.length === 0 || useNewTaskDrafts.getState().sending[projectPath] === true) return;
    try {
      const facts = await bridge.app.fileFacts([...paths]);
      const files = facts.filter((file): file is TaskAttachment => file !== null);
      if (files.length < facts.length) toast(N.notFile);
      if (files.length === 0 || useNewTaskDrafts.getState().sending[projectPath] === true) return;
      // Файл, приложенный снова, заменяет прежний: у него новые размер и время.
      const fresh = new Map(files.map(file => [file.path, file]));
      const known = current().attachments;
      patch({ attachments: [...known.map(file => fresh.get(file.path) ?? file), ...files.filter(file => !known.some(item => item.path === file.path))] });
      setRefused(null);
    } catch (error) {
      console.warn('[parley] fileFacts', decodeIpcError(error).message);
    }
  };

  useEffect(() => {
    if (!open) return;
    let stale = false;
    void bridge.call('agents.list', {}).then(result => {
      if (stale) return;
      setAgents(result?.agents.filter(agent => agent.mode !== 'reads' && result.modesReady?.includes(agent.mode)) ?? []);
      setNoTeam(result?.agents !== undefined && !result.agents.some(agent => agent.provider !== undefined));
    }, () => { if (!stale) setAgents([]); });
    return () => { stale = true; };
  }, [open, bridge]);

  const field = useRef<HTMLTextAreaElement>(null);
  const dictationId = `new-task:${projectPath}`;
  useTextareaDictation(dictationId, field, text => patch({ text }));

  // Двойное нажатие успевает прийти раньше перерисовки: сторож читает стор напрямую, а не отрисованное значение.
  const busy = useNewTaskDrafts(state => state.sending[projectPath] === true);
  const sending = (): boolean => useNewTaskDrafts.getState().sending[projectPath] === true;
  const [failed, setFailed] = useState<string | null>(null);
  /** Файл, из-за которого хост не создал задачу. */
  const [refused, setRefused] = useState<string | null>(null);
  // Открыта ли форма сейчас — для ответа, который пришёл позже.
  const shown = useRef(open);
  shown.current = open;
  useEffect(() => () => { shown.current = false; }, []);
  useEffect(() => { if (!open) setFailed(null); }, [open]);
  // Кто открыл форму: запоминаем при отрисовке, пока поле не забрало фокус себе.
  const opener = useRef<HTMLElement | null>(null);
  const wasOpen = useRef(false);
  if (open && !wasOpen.current) opener.current = document.activeElement as HTMLElement | null;
  wasOpen.current = open;
  const providers = useProvidersStore(state => state.providers);
  const agent = agents.find(item => item.id === draft.agent);
  const planning = usePlanningData();
  // Выбранное раньше могли удалить: тогда поле пустое и в задачу не уходит.
  const goalId = (planning.goals ?? []).find(item => item.id === (draft.goalId ?? preset?.goalId))?.id ?? '';
  const cycleId = (openCycles(planning) ?? []).find(item => item.id === (draft.cycleId ?? preset?.cycleId))?.id ?? '';
  const workId = workspaces.find(item => item.id === draft.workId)?.id ?? workspaces[0]?.id ?? null;
  const missing = draft.text.trim() === '' ? N.needsText : draft.attachments.length > TASK_ATTACHMENTS_MAX ? N.tooManyFiles(TASK_ATTACHMENTS_MAX) : who === 'agent' && agent === undefined ? N.needsAgent : null;

  const submit = async (): Promise<void> => {
    if (onCreate === undefined || useDictationStore.getState().finishBeforeSend(dictationId)) return;
    if (missing !== null || sending()) return;
    useNewTaskDrafts.getState().setSending(projectPath, true);
    setFailed(null);
    setRefused(null);
    const sent = current();
    try {
      const request = {
        title: taskTitle(sent.text), description: sent.text.trim(), attachments: [...sent.attachments], who,
        ...(who === 'agent' && agent !== undefined ? { agent: agent.id } : {}),
        ...(who === 'none' ? {} : { criteria: lines(sent.criteria) }),
        ...(who === 'team' ? { wishes: sent.wishes.trim() } : {}),
        priority: sent.priority, dueDate: sent.dueDate === '' ? null : sent.dueDate, workId,
        ...(goalId === '' ? {} : { goalId }), ...(cycleId === '' ? {} : { cycleId }),
      };
      const body = JSON.stringify(request);
      const commandId = sent.sent?.body === body ? sent.sent.id : crypto.randomUUID();
      patch({ sent: { body, id: commandId } });
      await onCreate({ commandId, ...request });
      useNewTaskDrafts.getState().clear(projectPath);
      onClose();
    } catch (error) {
      const { message, data } = decodeIpcError(error);
      console.warn('[parley] new task', message);
      // Отказ по файлу хост называет сам: его текст и чип говорят, какой приложить снова.
      const file = String(data?.['code']).startsWith('task-file-') ? String(data?.['file']) : null;
      const text = file === null ? N.failed : message;
      if (shown.current) { setFailed(text); setRefused(file); }
      else toast.error(text, { action: { label: N.reopen, onClick: onReopen } });
    } finally {
      useNewTaskDrafts.getState().setSending(projectPath, false);
    }
  };

  // Картинка с диска идёт копией в drops/, как в чате Codex: исходная папка агенту может быть недоступна.
  const attachCopied = async (paths: readonly string[]): Promise<void> => {
    await attach(await Promise.all(paths.map(path => (isImagePath(path) ? bridge.app.importDropImage(path) : path))));
  };
  const addCopied = (paths: readonly string[]): void => {
    void attachCopied(paths).catch(error => { console.warn('[parley] importDropImage', decodeIpcError(error).message); toast.error(S.terminal.imageImportFailed); });
  };
  const [dropping, setDropping] = useState(false);
  const pickFiles = async (): Promise<void> => {
    try {
      await attachCopied(await bridge.app.chooseFiles());
    } catch (error) {
      console.warn('[parley] chooseFiles', decodeIpcError(error).message);
    }
  };
  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>): void => {
    pasteFiles(event, bridge, addCopied, () => pasteClipboardImage(bridge));
  };
  // Файл можно бросить на всю форму, как на весь вид чата.
  const onDragOver = (event: DragEvent): void => {
    if (!dragHasFiles(event.dataTransfer)) return;
    event.preventDefault();
    setDropping(true);
  };
  const onDragLeave = (event: DragEvent): void => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropping(false);
  };
  const onDrop = (event: DragEvent): void => {
    setDropping(false);
    if (!dragHasFiles(event.dataTransfer)) return;
    event.preventDefault();
    if (sending()) return;
    addCopied(filePaths(event.dataTransfer, bridge));
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    void submit();
  };

  const choose = (value: TaskWhoChoice): void => useNewTaskDrafts.getState().setWho(value);
  const onWhoKey = (event: KeyboardEvent<HTMLDivElement>): void => {
    const step = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1 : event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 0;
    if (step === 0) return;
    event.preventDefault();
    const allowed = TASK_WHO.filter(value => value !== 'team' || teamUnavailable === undefined);
    const next = allowed[(allowed.indexOf(who) + step + allowed.length) % allowed.length]!;
    choose(next);
    event.currentTarget.querySelector<HTMLElement>(`[data-who="${next}"]`)?.focus();
  };
  const vendor = (item: AgentSummary): string | undefined => providers.find(provider => provider.id === item.provider)?.label;

  const control = 'h-8 min-w-0 rounded-md border border-input bg-background px-2 text-sm text-foreground';
  const area = 'min-w-0 resize-y rounded-xl border border-input bg-transparent px-3 py-2 text-sm [overflow-wrap:anywhere] placeholder:text-muted-foreground';
  const caption = 'flex min-w-0 flex-col gap-1 text-xs font-medium text-muted-foreground';

  return (
    <Dialog open={open} onOpenChange={next => { if (!next) onClose(); }}>
      <DialogContent className={`max-w-[560px]${dropping ? ' ring-2 ring-inset ring-ring' : ''}`} onDragOver={onDragOver} onDragLeave={onDragLeave} onDrop={onDrop} onCloseAutoFocus={event => { event.preventDefault(); opener.current?.focus(); }}>
        <DialogHeader>
          <DialogTitle>{N.title}</DialogTitle>
          <DialogDescription className="sr-only">{N.placeholder}</DialogDescription>
        </DialogHeader>
        <div className="flex min-w-0 flex-col gap-3">
          <div className="flex min-w-0 shrink-0 flex-col gap-2 rounded-2xl border border-input p-3 focus-within:border-ring" data-new-task-box>
            <AttachmentRow paths={draft.attachments.map(file => file.path)} bridge={bridge}
              onRemove={path => !sending() && patch({ attachments: current().attachments.filter(item => item.path !== path) })}
              mark={(path, chip) => <span key={path} data-file-error={refused === path ? '' : undefined} className="rounded-xl data-[file-error]:ring-2 data-[file-error]:ring-destructive">{chip}</span>} />
            <textarea ref={field} autoFocus rows={4} disabled={busy} aria-label={N.what} placeholder={N.placeholder} value={draft.text}
              onChange={event => patch({ text: event.target.value })} onKeyDown={onKeyDown} onPaste={onPaste}
              className="max-h-[240px] w-full min-w-0 resize-none bg-transparent text-sm outline-none [field-sizing:content] [overflow-wrap:anywhere] placeholder:text-muted-foreground" />
            <div className="flex min-w-0 items-center gap-2">
              <AttachButton disabled={busy} onClick={() => { void pickFiles(); }} />
              <MicButton targetId={dictationId} />
              <span className="min-w-0 text-xs text-muted-foreground">{N.hint}</span>
            </div>
          </div>

          {!noProject && (
            <div role="radiogroup" aria-label={N.who} className="flex flex-col gap-1.5" onKeyDown={onWhoKey}>
              <span className="text-xs font-medium text-muted-foreground">{N.who}</span>
              <div className="grid grid-cols-1 gap-2 min-[520px]:grid-cols-3">
                {TASK_WHO.map(value => (
                  <button key={value} type="button" role="radio" aria-checked={who === value} data-who={value}
                    disabled={busy || (value === 'team' && teamUnavailable !== undefined)}
                    tabIndex={who === value ? 0 : -1} onClick={() => choose(value)}
                    className={`flex min-w-0 flex-col items-start rounded-2xl border px-3 py-2 text-start outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 ${who === value ? 'border-primary bg-accent' : 'border-border'}`}>
                    <span className="text-sm font-medium">{N.whoName[value]}</span>
                    <span className="text-xs text-muted-foreground">{N.whoHint[value]}</span>
                  </button>
                ))}
              </div>
              {!!teamUnavailable && <p className="m-0 text-xs text-muted-foreground" data-team-reason>{teamUnavailable}</p>}
            </div>
          )}
          {!noProject && onCreateAgent !== undefined && (noTeam || (who === 'agent' && agents.length === 0)) && (
            <Button type="button" size="sm" variant="outline" className="self-start" data-create-agent="" onClick={onCreateAgent}>{N.createAgent}</Button>
          )}

          {who === 'agent' && (agents.length > 0
            ? <AgentChoiceList agents={agents} selected={draft.agent} disabled={busy} detail={vendor} onSelect={item => patch({ agent: item.id })} />
            : <p className="m-0 text-xs text-muted-foreground">{N.noAgents}</p>)}

          {who !== 'none' && (
            <Fold title={N.criteria} hint={who === 'team' ? N.criteriaHint : N.optional} filled={draft.criteria !== ''}>
              <textarea rows={3} disabled={busy} aria-label={N.criteria} placeholder={N.criteriaPlaceholder} value={draft.criteria}
                onChange={event => patch({ criteria: event.target.value })} className={`${area} mt-1.5 w-full`} />
            </Fold>
          )}
          {who === 'team' && (
            <Fold title={N.wishes} hint={N.wishesHint} filled={draft.wishes !== ''}>
              <textarea rows={2} disabled={busy} aria-label={N.wishes} placeholder={N.wishesPlaceholder} value={draft.wishes}
                onChange={event => patch({ wishes: event.target.value })} className={`${area} mt-1.5 w-full`} />
            </Fold>
          )}

          <details className="group">
            <summary className={SUMMARY}><Chevron />{N.more} <span className="text-xs text-muted-foreground">{N.optional}</span></summary>
            <div className="mt-1.5 grid grid-cols-1 gap-2 min-[520px]:grid-cols-2">
              <label className={caption}>{N.priority}
                <select value={draft.priority} disabled={busy} className={control} onChange={event => patch({ priority: event.target.value as TaskPriority })}>
                  <option value="none">{N.noPriority}</option>
                  {(['low', 'medium', 'high', 'urgent'] as const).map(value => <option key={value} value={value}>{S.flow.priority[value]}</option>)}
                </select>
              </label>
              <label className={caption}>{N.due}
                <input type="date" value={draft.dueDate} disabled={busy} className={control} onChange={event => patch({ dueDate: event.target.value })} />
              </label>
              {([
                ['goalId', planning.goals, goalId, S.flow.view.goal, S.flow.view.noGoal],
                ['cycleId', openCycles(planning), cycleId, S.flow.view.cycle, S.flow.view.noCycle],
              ] as const).map(([key, list, value, title, none]) => list !== null && list.length > 0 && (
                <label key={key} className={caption}>{title}
                  <select value={value} disabled={busy} className={control} data-new-task-field={key} onChange={event => patch({ [key]: event.target.value })}>
                    <option value="">{none}</option>
                    {list.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
                  </select>
                </label>
              ))}
              {workspaces.length > 1 && (
                <label className={caption}>{N.workspace}
                  <select value={workId ?? ''} disabled={busy} className={control} onChange={event => patch({ workId: event.target.value })}>
                    {workspaces.map(item => <option key={item.id} value={item.id}>{item.title}</option>)}
                  </select>
                </label>
              )}
            </div>
          </details>

          {failed !== null && <p role="alert" className="m-0 text-xs text-destructive [overflow-wrap:anywhere]">{failed}</p>}
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
            <span className="min-w-0 flex-1 text-xs text-muted-foreground">{missing ?? (who === 'team' && teamStartsNow ? N.noteTeamNow : N.note[who])}</span>
            {onCreate !== undefined && (
              <Button type="button" size="sm" disabled={busy || missing !== null} data-new-task-create onClick={() => { void submit(); }}>{who === 'agent' || (who === 'team' && teamStartsNow) ? N.createAndStart : N.create}</Button>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
