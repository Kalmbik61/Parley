/**
 * Форма «New task» (этапы 6.2д и 7.6а). Поле ввода собрано из деталей поля чата: вложения, скриншот из буфера, брошенные
 * файлы и диктовка. Черновик у каждого проекта свой и переживает закрытие формы и перезапуск окна. Задачу создаёт
 * вызывающий (`onCreate`): без него кнопки нет.
 */
import { useEffect, useRef, useState, type ClipboardEvent, type DragEvent, type KeyboardEvent } from 'react';
import { Paperclip } from 'lucide-react';
import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import type { TaskPriority } from '@parley/core';
import type { AgentSummary } from '@parley/protocol';
import type { ParleyBridge } from '../../shared/bridge.js';
import { isImagePath } from '../../shared/image-path.js';
import { decodeIpcError } from '../../shared/ipc-error.js';
import { S } from '../../shared/strings.js';
import { AgentChoiceList } from '../board/AgentChoiceList.js';
import { AttachmentChip } from '../chat/AttachmentChip.js';
import { addAttachments } from '../chat/attachments.js';
import { pasteClipboardImage } from '../chat/paste-image.js';
import { dragHasFiles, pasteHasOnlyImage } from '../terminal/drop.js';
import { Button } from '../ui/button.js';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../ui/dialog.js';
import { useDictationStore } from '../voice/dictation-store.js';
import { MicButton } from '../voice/MicButton.js';
import { useTextareaDictation } from '../voice/targets.js';

/** Кто делает. Порядок — как в макете. */
export const TASK_WHO = ['none', 'agent', 'team'] as const;
export type TaskWhoChoice = (typeof TASK_WHO)[number];

export interface NewTaskRequest {
  title: string;
  description: string;
  attachments: string[];
  who: TaskWhoChoice;
  /** ID агента при `who: 'agent'`. */
  agent?: string;
  /** Пожелания команде при `who: 'team'`. */
  criteria?: string[];
  wishes?: string;
  priority: TaskPriority;
  dueDate: string | null;
  workId: string | null;
}

interface Draft {
  text: string;
  attachments: readonly string[];
  agent: string;
  criteria: string;
  wishes: string;
  priority: TaskPriority;
  dueDate: string;
  workId: string;
}

const EMPTY_DRAFT: Draft = { text: '', attachments: [], agent: '', criteria: '', wishes: '', priority: 'none', dueDate: '', workId: '' };

interface DraftState {
  drafts: Record<string, Draft>;
  /** Последний выбор «кто делает» — общий для проектов. */
  who: TaskWhoChoice;
  patch(project: string, next: Partial<Draft>): void;
  clear(project: string): void;
  setWho(who: TaskWhoChoice): void;
}

export const useNewTaskDrafts = create<DraftState>()(persist(set => ({
  drafts: {},
  who: 'none',
  patch: (project, next) => set(state => ({ drafts: { ...state.drafts, [project]: { ...EMPTY_DRAFT, ...state.drafts[project], ...next } } })),
  clear: project => set(state => {
    const drafts = { ...state.drafts };
    delete drafts[project];
    return { drafts };
  }),
  setWho: who => set({ who }),
}), { name: 'parley.new-task', version: 1 }));

/** Название — первая фраза; полный текст остаётся описанием. */
export function taskTitle(text: string): string {
  const line = text.trim().split('\n')[0] ?? '';
  return (/^.*?[.!?…](?=\s|$)/.exec(line)?.[0] ?? line).replace(/\.$/, '').trim();
}

const lines = (text: string): string[] => text.split('\n').map(line => line.trim()).filter(Boolean);

export interface NewTaskProps {
  open: boolean;
  onClose(): void;
  bridge: ParleyBridge;
  projectPath: string;
  /** Workspace спрашиваем, только если их несколько. */
  workspaces: readonly { id: string; title: string }[];
  /** Почему «A team» сейчас нельзя; нет — можно. */
  teamUnavailable?: string | undefined;
  onCreate?: ((task: NewTaskRequest) => Promise<void>) | undefined;
}

export function NewTask({ open, onClose, bridge, projectPath, workspaces, teamUnavailable, onCreate }: NewTaskProps): JSX.Element {
  const N = S.flow.newTask;
  const draft = useNewTaskDrafts(state => state.drafts[projectPath]) ?? EMPTY_DRAFT;
  const chosen = useNewTaskDrafts(state => state.who);
  const who = chosen === 'team' && teamUnavailable !== undefined ? 'none' : chosen;
  const patch = (next: Partial<Draft>): void => useNewTaskDrafts.getState().patch(projectPath, next);
  const current = (): Draft => useNewTaskDrafts.getState().drafts[projectPath] ?? EMPTY_DRAFT;
  const attach = (paths: readonly string[]): void => {
    if (paths.length > 0) patch({ attachments: addAttachments(current().attachments, paths) });
  };

  const [agents, setAgents] = useState<AgentSummary[]>([]);
  useEffect(() => {
    if (!open) return;
    let stale = false;
    void bridge.call('agents.list', {}).then(result => {
      if (!stale) setAgents(result?.agents.filter(agent => agent.mode !== 'reads' && result.modesReady?.includes(agent.mode)) ?? []);
    }, () => { if (!stale) setAgents([]); });
    return () => { stale = true; };
  }, [open, bridge]);

  const field = useRef<HTMLTextAreaElement>(null);
  const dictationId = `new-task:${projectPath}`;
  useTextareaDictation(dictationId, field, text => patch({ text }));

  // Двойное нажатие успевает прийти раньше перерисовки, поэтому сторож — ссылка, а не состояние.
  const sending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const agent = agents.find(item => item.id === draft.agent);
  const workId = workspaces.find(item => item.id === draft.workId)?.id ?? workspaces[0]?.id ?? null;
  const missing = draft.text.trim() === '' ? N.needsText : who === 'agent' && agent === undefined ? N.needsAgent : null;

  const submit = async (): Promise<void> => {
    if (onCreate === undefined || useDictationStore.getState().finishBeforeSend(dictationId)) return;
    if (missing !== null || sending.current) return;
    sending.current = true;
    setBusy(true);
    setFailed(false);
    const sent = current();
    try {
      await onCreate({
        title: taskTitle(sent.text), description: sent.text.trim(), attachments: [...sent.attachments], who,
        ...(who === 'agent' && agent !== undefined ? { agent: agent.id } : {}),
        ...(who === 'team' ? { criteria: lines(sent.criteria), wishes: sent.wishes.trim() } : {}),
        priority: sent.priority, dueDate: sent.dueDate === '' ? null : sent.dueDate, workId,
      });
      useNewTaskDrafts.getState().clear(projectPath);
      onClose();
    } catch (error) {
      console.warn('[parley] new task', decodeIpcError(error).message);
      setFailed(true);
    } finally {
      sending.current = false;
      setBusy(false);
    }
  };

  const pickFiles = async (): Promise<void> => {
    try {
      const chosenFiles = await bridge.app.chooseFiles();
      attach(await Promise.all(chosenFiles.map(path => (isImagePath(path) ? bridge.app.importDropImage(path) : path))));
    } catch (error) {
      console.warn('[parley] chooseFiles', decodeIpcError(error).message);
    }
  };
  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>): void => {
    if (!pasteHasOnlyImage(event.clipboardData)) return;
    event.preventDefault();
    void pasteClipboardImage(bridge).then(saved => { if (saved !== null) attach([saved]); });
  };
  const onDrop = (event: DragEvent): void => {
    if (!dragHasFiles(event.dataTransfer)) return;
    event.preventDefault();
    attach(Array.from(event.dataTransfer.files).map(file => bridge.app.pathForFile(file)).filter(path => path !== ''));
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    void submit();
  };

  const control = 'h-8 min-w-0 rounded-md border bg-background px-2 text-sm text-foreground';
  const area = 'min-w-0 resize-y rounded-xl border border-input bg-transparent px-3 py-2 text-sm [overflow-wrap:anywhere] placeholder:text-muted-foreground';
  const caption = 'flex min-w-0 flex-col gap-1 text-xs font-medium text-muted-foreground';

  return (
    <Dialog open={open} onOpenChange={next => { if (!next) onClose(); }}>
      <DialogContent className="max-w-[560px]">
        <DialogHeader>
          <DialogTitle>{N.title}</DialogTitle>
          <DialogDescription className="sr-only">{N.placeholder}</DialogDescription>
        </DialogHeader>
        <div className="flex min-w-0 flex-col gap-3">
          <div className="flex min-w-0 shrink-0 flex-col gap-2 rounded-2xl border border-input p-3 focus-within:border-ring" data-new-task-box
            onDragOver={event => { if (dragHasFiles(event.dataTransfer)) event.preventDefault(); }} onDrop={onDrop}>
            {draft.attachments.length > 0 && (
              <div className="flex max-h-[124px] flex-wrap items-center gap-2 overflow-y-auto">
                {draft.attachments.map(path => (
                  <AttachmentChip key={path} path={path} bridge={bridge} size="composer"
                    onRemove={() => patch({ attachments: draft.attachments.filter(item => item !== path) })} />
                ))}
              </div>
            )}
            <textarea ref={field} autoFocus rows={4} disabled={busy} aria-label={N.what} placeholder={N.placeholder} value={draft.text}
              onChange={event => patch({ text: event.target.value })} onKeyDown={onKeyDown} onPaste={onPaste}
              className="max-h-[240px] w-full min-w-0 resize-none bg-transparent text-sm outline-none [field-sizing:content] [overflow-wrap:anywhere] placeholder:text-muted-foreground" />
            <div className="flex min-w-0 items-center gap-2">
              <Button type="button" variant="outline" disabled={busy} title={S.chat.composer.attach} aria-label={S.chat.composer.attach}
                onClick={() => { void pickFiles(); }} className="size-[38px] shrink-0 rounded-full px-0">
                <Paperclip className="size-4" aria-hidden />
              </Button>
              <MicButton targetId={dictationId} />
              <span className="min-w-0 text-xs text-muted-foreground">{N.hint}</span>
            </div>
          </div>

          <div role="radiogroup" aria-label={N.who} className="flex flex-col gap-1.5">
            <span className="text-xs font-medium text-muted-foreground">{N.who}</span>
            <div className="grid grid-cols-1 gap-2 min-[520px]:grid-cols-3">
              {TASK_WHO.map(value => (
                <button key={value} type="button" role="radio" aria-checked={who === value} data-who={value}
                  disabled={busy || (value === 'team' && teamUnavailable !== undefined)}
                  onClick={() => useNewTaskDrafts.getState().setWho(value)}
                  className={`flex min-w-0 flex-col items-start rounded-2xl border px-3 py-2 text-start outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 ${who === value ? 'border-primary bg-accent' : 'border-border'}`}>
                  <span className="text-sm font-medium">{N.whoName[value]}</span>
                  <span className="text-xs text-muted-foreground">{N.whoHint[value]}</span>
                </button>
              ))}
            </div>
            {teamUnavailable !== undefined && <p className="m-0 text-xs text-muted-foreground" data-team-reason>{N.teamUnavailable(teamUnavailable)}</p>}
          </div>

          {who === 'agent' && (agents.length > 0
            ? <AgentChoiceList agents={agents} selected={draft.agent} disabled={busy} onSelect={item => patch({ agent: item.id })} />
            : <p className="m-0 text-xs text-muted-foreground">{N.noAgents}</p>)}

          {who === 'team' && (
            <>
              <details open={draft.criteria !== ''}>
                <summary className="cursor-pointer text-sm">{N.criteria} <span className="text-xs text-muted-foreground">{N.criteriaHint}</span></summary>
                <textarea rows={3} disabled={busy} aria-label={N.criteria} placeholder={N.criteriaPlaceholder} value={draft.criteria}
                  onChange={event => patch({ criteria: event.target.value })} className={`${area} mt-1.5 w-full`} />
              </details>
              <details open={draft.wishes !== ''}>
                <summary className="cursor-pointer text-sm">{N.wishes} <span className="text-xs text-muted-foreground">{N.wishesHint}</span></summary>
                <textarea rows={2} disabled={busy} aria-label={N.wishes} placeholder={N.wishesPlaceholder} value={draft.wishes}
                  onChange={event => patch({ wishes: event.target.value })} className={`${area} mt-1.5 w-full`} />
              </details>
            </>
          )}

          <details>
            <summary className="cursor-pointer text-sm">{N.more} <span className="text-xs text-muted-foreground">{N.optional}</span></summary>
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
              {workspaces.length > 1 && (
                <label className={caption}>{N.workspace}
                  <select value={workId ?? ''} disabled={busy} className={control} onChange={event => patch({ workId: event.target.value })}>
                    {workspaces.map(item => <option key={item.id} value={item.id}>{item.title}</option>)}
                  </select>
                </label>
              )}
            </div>
          </details>

          {failed && <p role="alert" className="m-0 text-xs text-destructive">{N.failed}</p>}
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
            <span className="min-w-0 flex-1 text-xs text-muted-foreground">{missing ?? N.note[who]}</span>
            {onCreate !== undefined && (
              <Button type="button" size="sm" disabled={busy || missing !== null} data-new-task-create onClick={() => { void submit(); }}>{N.create}</Button>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
