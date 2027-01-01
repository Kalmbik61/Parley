/**
 * Форма запуска шага в строке панели плана (спека плана 2026-12-31, 5.2 и 5.4): кто делает, модель и усилие, отдельная
 * копия и задание. Нетронутые поля идут за предложением агента (или прошлым запуском), тронутые — за человеком: планы
 * и провайдеры меняются под открытой формой. Тронутое лежит в `launch-store` и переживает панель.
 */

import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { toast } from 'sonner';
import type { WorkSession } from '@parley/core';
import { planStepLaunchRefusal, type PlanStep } from '@parley/core/agent-plan';
import { refKey, type SessionRef } from '@parley/protocol';
import { decodeIpcError } from '../../shared/ipc-error.js';
import { S, startErrorText } from '../../shared/strings.js';
import { AgentIcon } from '../components/AgentIcon.js';
import { chosenEffort, chosenModel } from '../components/dialogs/agent-rows.js';
import { radioGroupKeyDown } from '../components/dialogs/radio-keys.js';
import { PILL } from '../components/providers/pill.js';
import { getHostClient } from '../host-client.js';
import { cn } from '../lib/cn.js';
import { defaultProvider } from '../lib/default-provider.js';
import { effortChoices } from '../lib/effort-choices.js';
import { sessionTag } from '../lib/participant.js';
import { useProvidersStore, type ProviderInfo } from '../store/providers.js';
import { Button } from '../ui/button.js';
import { Checkbox } from '../ui/checkbox.js';
import { Input } from '../ui/input.js';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../ui/select.js';
import { Textarea } from '../ui/textarea.js';
import { EMPTY_DRAFT, formsOf, patchDraft, useLaunchStore } from './launch-store.js';
import { openSession } from './open-plan.js';

/** Значение пункта «Default»: пустую строку Radix Select не принимает. */
const DEFAULT = ':default';
const CAPTION = 'mb-1 block text-[11.5px] text-muted-foreground';
const SELECT = 'h-8 px-3 text-xs';
/** Пишут в папку прямо сейчас: сданный и остановленный её уже не трогают. */
const WRITING: ReadonlySet<PlanStep['state']> = new Set(['launching', 'queued', 'waiting', 'working']);

export interface LaunchFormProps {
  hostRef: SessionRef;
  /** Сессия-хозяин плана: в своей копии она или в папке проекта. */
  host: WorkSession;
  step: PlanStep<WorkSession>;
  steps: readonly PlanStep<WorkSession>[];
  /** `startedAt` плана. */
  planAt: string;
  /** Форму только что открыли кнопкой: вернувшаяся с панелью фокус не забирает. */
  autoFocus: boolean;
  onCancel: () => void;
  onLaunched: () => void;
}

function unavailableReason(provider: ProviderInfo): string {
  const text = S.planPanel.launch.unavailable;
  return provider.needs === 'cli' ? text.cli : provider.needs === 'key' ? text.key : provider.needs === 'sign-in' ? text.signIn : text.other;
}

/** Почему запускать уже нечего: план или исполнитель сменились, пока форму заполняли. */
function refusalText(step: PlanStep<WorkSession>): string | null {
  const text = S.planPanel.launch;
  switch (planStepLaunchRefusal(step)) {
    case 'busy':
      return text.taken(sessionTag(step.executor!.id));
    case 'done':
      return text.done;
    case 'waiting-after':
      return text.waits(step.pendingAfter.join(', '));
    case 'no-task':
      return text.noTask;
    default:
      return null;
  }
}

export function LaunchForm({ hostRef, host, step, steps, planAt, autoFocus, onCancel, onLaunched }: LaunchFormProps): JSX.Element {
  const text = S.planPanel.launch;
  const uid = useId();
  const stepId = step.item.id!;
  const session = refKey(hostRef);
  const draft = useLaunchStore((state) => formsOf(state, session, planAt)?.drafts[stepId]) ?? EMPTY_DRAFT;
  const patch = (next: typeof draft): void => patchDraft(session, planAt, stepId, next);
  const providers = useProvidersStore((state) => state.providers);
  const previous = step.executor;
  const suggested =
    previous !== null
      ? { provider: previous.provider, model: previous.model ?? null, effort: previous.effort ?? null }
      : { provider: step.item.executor?.provider ?? host.provider, model: step.item.executor?.model ?? null, effort: step.item.executor?.effort ?? null };
  const task = draft.task ?? (previous?.task || step.item.task || '');
  const ownCopyOfHost = host.worktree !== null && !host.worktree.removedAt;
  const [git, setGit] = useState(true);
  // Ответ про git для отправки: пока он не пришёл, `git` в рендере — догадка, и проект без него получил бы отказ хоста.
  const gitAnswer = useRef<Promise<boolean>>(Promise.resolve(true));
  const [dirty, setDirty] = useState(0);
  const sending = draft.sending === true;
  const error = draft.error ?? null;
  const formRef = useRef<HTMLFormElement>(null);

  const usable = (id: string): boolean => providers.some((entry) => entry.id === id && entry.available);
  const providerId =
    draft.provider ?? (usable(suggested.provider) ? suggested.provider : (defaultProvider(providers, host.provider) ?? suggested.provider));
  const info = providers.find((entry) => entry.id === providerId);
  const proposed = providerId === suggested.provider ? suggested : { model: null, effort: null };
  const wanted = {
    model: draft.model !== undefined ? draft.model : proposed.model,
    effort: draft.effort !== undefined ? draft.effort : proposed.effort,
  };
  const model = chosenModel(wanted, info);
  const effort = chosenEffort(wanted, info);
  const models = info?.models ?? [];
  const typedModel = info?.family === 'qwen' && models.length === 0;
  const efforts = effortChoices(info, model);

  const neighbours = steps.filter(
    (other) => other.item.id !== stepId && other.executor !== null && other.executor.worktree == null && WRITING.has(other.state),
  );
  const ownCopy = ownCopyOfHost || (git && (draft.copy ?? neighbours.length > 0));
  const refusal = sending ? null : refusalText(step);
  const blocked = sending || refusal !== null || info?.available !== true || task.trim() === '';

  useEffect(() => {
    if (!autoFocus) return;
    const form = formRef.current;
    form?.querySelector<HTMLElement>('[role="radio"][aria-checked="true"]')?.focus({ preventScroll: true });
    form?.scrollIntoView?.({ block: 'nearest' });
  }, []);

  // Только пока форма открыта. Своя копия хозяина берётся с её коммита, изменения папки проекта к ней не относятся.
  const { projectPath, workId, sessionId } = hostRef;
  useEffect(() => {
    let stale = false;
    const bridge = getHostClient();
    gitAnswer.current = bridge.call('worktrees.available', { projectPath }).then(
      (result) => result.available,
      (failure: unknown) => {
        console.warn('[parley] worktrees.available', failure);
        return true;
      },
    );
    void gitAnswer.current.then((available) => !stale && setGit(available));
    if (!ownCopyOfHost) {
      void bridge.call('changes.project', { ref: { projectPath, workId, sessionId }, patch: false }).then(
        (result) => !stale && setDirty(result.files.length),
        (failure: unknown) => console.warn('[parley] changes.project', failure),
      );
    }
    return () => {
      stale = true;
    };
  }, [projectPath, workId, sessionId, ownCopyOfHost]);

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    // Стор, а не значение рендера: двойное нажатие приходит раньше, чем форма перерисуется.
    if (formsOf(useLaunchStore.getState(), session, planAt)?.drafts[stepId]?.sending === true || blocked) return;
    patch({ sending: true, error: null });
    try {
      const worktree = ownCopyOfHost || ((await gitAnswer.current) && (draft.copy ?? neighbours.length > 0));
      const { ref } = await getHostClient().call('sessions.launchPlanStep', {
        ref: hostRef,
        step: stepId,
        provider: providerId,
        ...(model === null ? {} : { model }),
        ...(effort === null ? {} : { effort }),
        worktree,
        task,
      });
      toast(text.started(stepId, sessionTag(ref.sessionId)), {
        action: { label: S.planPanel.openSession, onClick: () => openSession(ref) },
      });
      onLaunched();
    } catch (failure) {
      console.warn('[parley] sessions.launchPlanStep', failure);
      const decoded = decodeIpcError(failure);
      // Отказы хоста по шагу и запуску уже на языке окна и называют причину: номера шагов, занявшую сессию.
      patch({
        sending: false,
        error:
          (decoded.code === 'conflict' || decoded.code === 'bad_request') && decoded.message !== ''
            ? decoded.message
            : startErrorText(decoded, S.errors.actions.createSession),
      });
    }
  };

  return (
    <form
      ref={formRef}
      data-testid="launch-form"
      aria-label={text.formLabel(stepId)}
      onSubmit={(event) => void submit(event)}
      onKeyDown={(event) => {
        // Меню модели и усилия закрывается само: оно отменяет действие по умолчанию и лежит в портале вне формы.
        if (event.key !== 'Escape' || event.defaultPrevented || !event.currentTarget.contains(event.target as Node)) return;
        event.preventDefault();
        if (!sending) onCancel();
      }}
      className="mb-1 mt-2.5 flex min-w-0 flex-col gap-2.5 text-xs text-foreground"
    >
      <div>
        <span className={CAPTION}>{text.who}</span>
        <div role="radiogroup" aria-label={text.who} onKeyDown={radioGroupKeyDown} className="flex flex-wrap gap-1.5">
          {providers.map((entry) => {
            const on = entry.id === providerId;
            return (
              <button
                key={entry.id}
                type="button"
                role="radio"
                aria-checked={on}
                tabIndex={on ? 0 : -1}
                disabled={!entry.available || sending}
                // Модель и усилие прежнего провайдера новому не подходят.
                onClick={() => !on && patch({ provider: entry.id, model: undefined, effort: undefined })}
                className={cn(PILL, 'max-w-full [overflow-wrap:anywhere]', on ? 'border-ring font-semibold' : 'border-border hover:bg-foreground/7', !entry.available && 'border-dashed text-muted-foreground')}
              >
                <span aria-hidden="true" className="inline-flex">
                  <AgentIcon provider={entry.id} size={14} />
                </span>
                {entry.available ? entry.label : `${entry.label}: ${unavailableReason(entry)}`}
              </button>
            );
          })}
        </div>
        {info?.available === true ? null : (
          <p role="status" className="mt-1 text-accent-800">
            {providers.some((entry) => entry.available) ? text.providerGone(info?.label ?? providerId) : text.noProvider}
          </p>
        )}
      </div>

      <div className="grid grid-cols-2 gap-2">
        <div className="min-w-0">
          <label htmlFor={`${uid}-model`} className={CAPTION}>{text.model}</label>
          {typedModel ? (
            <Input
              id={`${uid}-model`}
              className={SELECT}
              value={wanted.model ?? ''}
              placeholder={text.byDefault}
              disabled={sending}
              maxLength={200}
              spellCheck={false}
              autoComplete="off"
              onChange={(event) => patch({ model: event.target.value.trim() || null })}
            />
          ) : (
            <Select
              value={model ?? DEFAULT}
              disabled={sending || models.length === 0}
              onValueChange={(value) => {
                // Radix внутри формы при смене списка пунктов сам присылает пустую строку: это не выбор человека.
                if (value === '') return;
                const next = value === DEFAULT ? null : value;
                patch({ model: next, effort: chosenEffort({ model: next, effort: wanted.effort }, info) });
              }}
            >
              <SelectTrigger id={`${uid}-model`} className={SELECT}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={DEFAULT}>{text.byDefault}</SelectItem>
                {models.map((option) => (
                  <SelectItem key={option.id} value={option.id}>{option.label}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        </div>
        <div className="min-w-0">
          <label htmlFor={`${uid}-effort`} className={CAPTION}>{text.effort}</label>
          <Select
            value={efforts === null ? DEFAULT : (effort ?? DEFAULT)}
            disabled={sending || efforts === null}
            onValueChange={(value) => value !== '' && patch({ effort: value === DEFAULT ? null : value })}
          >
            <SelectTrigger id={`${uid}-effort`} className={SELECT}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={DEFAULT}>{efforts === null ? text.noLevels : text.byDefault}</SelectItem>
              {(efforts ?? []).map((level) => (
                <SelectItem key={level.id} value={level.id}>{level.label}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>

      {git || ownCopyOfHost ? (
        <div className="flex items-start gap-2">
          <Checkbox
            id={`${uid}-copy`}
            className="mt-px"
            checked={ownCopy}
            disabled={sending || ownCopyOfHost}
            aria-describedby={`${uid}-copy-note`}
            onCheckedChange={(value) => patch({ copy: value === true })}
          />
          <div className="min-w-0">
            <label htmlFor={`${uid}-copy`}>{text.ownCopy}</label>
            <p id={`${uid}-copy-note`} className="text-[11.5px] text-muted-foreground">
              {ownCopyOfHost
                ? text.hostCopy
                : neighbours.length > 0
                  ? text.working(neighbours.map((other) => sessionTag(other.executor!.id)).join(', '))
                  : text.nobody}
            </p>
            {!ownCopyOfHost && ownCopy && dirty > 0 ? <p className="text-[11.5px] text-accent-800">{text.uncommitted(dirty)}</p> : null}
          </div>
        </div>
      ) : null}

      <label className="block min-w-0">
        <span className={CAPTION}>{previous === null ? text.taskByAgent : S.planPanel.task}</span>
        <Textarea className="min-h-28 text-xs" value={task} readOnly={sending} onChange={(event) => patch({ task: event.target.value })} />
      </label>

      {refusal === null ? null : <p role="status" className="text-accent-800">{refusal}</p>}
      {error === null ? null : <p role="alert" className="text-accent-800 [overflow-wrap:anywhere]">{error}</p>}

      <div className="flex flex-wrap gap-1.5">
        {/* На время отправки — только `aria-disabled`: выключенная кнопка отдала бы фокус, и после отказа он пропал бы. */}
        <Button type="submit" size="xs" disabled={blocked && !sending} aria-disabled={sending || undefined} className="aria-disabled:opacity-50">
          {sending ? S.planPanel.state.launchingLine : text.go(stepId)}
        </Button>
        <Button type="button" size="xs" variant="ghost" disabled={sending} onClick={onCancel}>
          {text.cancel}
        </Button>
      </div>
    </form>
  );
}
