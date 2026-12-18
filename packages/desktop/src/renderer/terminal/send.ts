/**
 * Одна отправка окна агенту (кусок 5.4, спека 8.6) — на 5.4, 8.x и 9.x: `pty.send`, тост по
 * таблице 8.6 и его кнопки. Отправка — только явным действием человека (бросок, вставка,
 * кнопка тоста): никаких автоповторов. Исключение — очередь Chat (chat/chat-outbox.ts): она сама повторяет
 * busy и blocked для того, что человек уже отправил. При `blocked` хост текст не вставляет, окно лишь
 * предлагает скопировать его и открыть сессию.
 */

import { toast } from 'sonner';
import type { WorkSession } from '@parley/core';
import { liveStatus } from '@parley/core/session-state';
import type { SendResult, SessionRef } from '@parley/protocol';
import type { ParleyBridge } from '../../shared/bridge.js';
import { decodeIpcError } from '../../shared/ipc-error.js';
import { errorText, S, startErrorText } from '../../shared/strings.js';
import { sessionRowLabel, sessionTag } from '../lib/participant.js';

export type SendOutcome = SendResult | { error: 'not_found' | 'failed'; message: string };

/**
 * Отказ вызова разбирает decodeIpcError (E.1): код not_found → not_found, прочее → failed.
 * `requestedAt` — момент нажатия Send (очередь Chat): хост считает по нему `queueMs`; без него поля в вызове нет.
 */
export async function sendToAgent(
  bridge: ParleyBridge,
  ref: SessionRef,
  text: string,
  submit: boolean,
  requestedAt?: number,
  intent?: 'steer',
): Promise<SendOutcome> {
  try {
    return await bridge.call('pty.send', { ref, text, submit, ...(requestedAt === undefined ? {} : { requestedAt }), ...(intent === undefined ? {} : { intent }) });
  } catch (error) {
    const { code, message } = decodeIpcError(error);
    // Текст хоста — только в консоль, человеку — свой тост.
    console.warn('[parley] pty.send', message);
    return { error: code === 'not_found' ? 'not_found' : 'failed', message };
  }
}

/**
 * Меню сессии (`sidebar/SessionRowMenu.tsx`) теперь тоже берёт `canResume` — одно правило для меню, карточки терминала
 * и тоста отправки: у активной без PTY хост поднял бы второй процесс.
 */
const RESUMABLE: ReadonlySet<string> = new Set(['exited', 'done', 'failed']);

/** «Resume» уместна: status exited, done или failed и lifecycle не closed — её же берёт меню сессии. */
export function canResume(session: WorkSession): boolean {
  // У закрытой `sessions.resume` падает (host/sessions/sessions-service.ts).
  if (session.lifecycle === 'closed') return false;
  if (session.guest !== undefined || session.guestLaunch !== undefined) return false;
  return RESUMABLE.has(liveStatus(session));
}

/**
 * «Resume» неживой сессии: отказ — тостом, а не молча (раунд main-r2, п. 2); общая у терминала, чата и кнопки тоста
 * отправки. Отказ бюджета называет причину и что делать (`startErrorText`); `name` — ярлык сессии, если он известен.
 */
export function resumeSession(bridge: ParleyBridge, ref: SessionRef, name?: string): void {
  bridge.call('sessions.resume', { ref }).catch((error: unknown) => {
    const failure = decodeIpcError(error);
    console.warn('[parley] sessions.resume', failure.message);
    toast.error(startErrorText(failure, name === undefined ? S.errors.actions.resumeSession : S.errors.actions.resumeNamed(name)));
  });
}

export interface SendToast {
  text: string;
  actions: Array<'copy' | 'open' | 'retry' | 'resume'>;
  error: boolean;
}

/** Таблица спеки 8.6; null — тоста нет: вставлено без Enter по просьбе (submit: false, reason: null). */
export function sendToast(outcome: SendOutcome, label: string, resumable: boolean): SendToast | null {
  if ('error' in outcome) {
    if (outcome.error === 'not_found') return { text: S.send.notRunning(label), actions: resumable ? ['resume'] : [], error: true };
    return { text: errorText('failed', S.errors.actions.assignToAgent), actions: [], error: true };
  }
  switch (outcome.reason) {
    case null:
      return outcome.submitted ? { text: S.send.sent(label), actions: [], error: false } : null;
    case 'draft':
      return { text: S.send.insertedDraft(label), actions: [], error: false };
    case 'input':
      return { text: S.send.insertedInput(label), actions: [], error: false };
    case 'restarted':
      return { text: S.send.insertedRestarted(label), actions: [], error: false };
    case 'blocked-before-enter':
      // Текст уже в поле ввода; ответить на диалог человек может только в терминале — туда «Open».
      return { text: S.send.insertedBlocked(label), actions: ['open'], error: false };
    case 'blocked':
      return { text: S.send.blocked(label), actions: ['copy', 'open'], error: true };
    case 'busy':
      return { text: S.send.busy(label), actions: ['retry'], error: true };
    case 'no-paste-mode':
      return { text: S.send.noPasteMode(label), actions: ['copy'], error: true };
  }
}

export interface SendWithToastDeps {
  bridge: ParleyBridge;
  /** Сессия из снимка работ (useWorksStore) — для canResume; null — её нет. */
  session(ref: SessionRef): WorkSession | null;
  /**
   * «Open S02»: applyFocusTarget({ kind: 'session', ref }, …) из 4.3 — работа, вкладка и фокус терминала;
   * зависимости — как у обработчика onFocusTarget в App.tsx.
   */
  openSession(ref: SessionRef): void;
  /**
   * Исход каждой попытки — первой и каждого Retry из тоста. Исход Retry вызывающему иначе не дойти:
   * по нему 8.4b ставит заметкам sentAt (сверка этапа 8, I2).
   */
  onOutcome?(outcome: SendOutcome): void;
  /**
   * Постоянный id тоста (sonner): следующая попытка того же набора заменяет прежний тост, а не
   * добавляет второй со своим «Retry» (раунд fix-8.4b, п. 3).
   */
  toastId?: string;
  /**
   * Своя «Retry» вместо повтора тем же вызовом: вызывающий держит одну незавершённую отправку на
   * набор и решает, жив ли ещё этот повтор (8.4b, заметки).
   */
  retry?(): void;
}

export interface SendWithToastOptions {
  /**
   * Не показывать тост успеха («Sent to S01»: отправлено с Enter): вид «Chat» и так показывает
   * отправленное в ленте. Отказы и вставки без Enter — с прежними тостами.
   */
  silentSuccess?: boolean;
}

interface ToastButton {
  label: string;
  onClick: () => void;
}

/**
 * Тост исхода `outcome` по таблице 8.6 и его кнопки — без отправки. `sendWithToast` зовёт его после своей попытки,
 * очередь Chat (`chat/chat-outbox.ts`) — только на окончательных исходах.
 */
export function showSendToast(
  deps: SendWithToastDeps,
  ref: SessionRef,
  text: string,
  submit: boolean,
  outcome: SendOutcome,
  sendOptions: SendWithToastOptions = {},
): void {
  const label = sessionTag(ref.sessionId);
  const session = deps.session(ref);
  const shown = sendToast(outcome, label, session !== null && canResume(session));
  if (shown === null) return;
  if (sendOptions.silentSuccess === true && !('error' in outcome) && outcome.reason === null) return;

  const buttons: Record<SendToast['actions'][number], ToastButton> = {
    copy: {
      label: S.common.copy,
      onClick: () => {
        navigator.clipboard.writeText(text).catch((error: unknown) => console.warn('[parley] clipboard', error));
      },
    },
    open: { label: S.send.openSession(label), onClick: () => deps.openSession(ref) },
    // Повтор — тем же путём и с теми же deps: его исход тоже уходит в onOutcome.
    retry: { label: S.common.retry, onClick: () => (deps.retry === undefined ? void sendWithToast(deps, ref, text, submit, sendOptions) : deps.retry()) },
    resume: {
      label: S.sidebar.sessionMenu.resume,
      onClick: () => resumeSession(deps.bridge, ref, session === null ? undefined : sessionRowLabel(session.id, session.label)),
    },
  };
  // У sonner две кнопки: `action` и `cancel` — таблице 8.6 больше двух не нужно.
  const [first, second] = shown.actions.map((action) => buttons[action]);
  const options = {
    ...(deps.toastId === undefined ? {} : { id: deps.toastId }),
    ...(first === undefined ? {} : { action: first }),
    ...(second === undefined ? {} : { cancel: second }),
  };
  if (shown.error) toast.error(shown.text, options);
  else toast(shown.text, options);
}

/**
 * Одна отправка окна на 5.4, 8.x и 9.x: sendToAgent, тост sendToast через sonner (ярлык — sessionTag) и его
 * кнопки: Copy — исходный текст в буфер, Open — openSession, Retry — тот же вызов, Resume — sessions.resume.
 * Возвращает исход первой попытки; исходы всех попыток, включая Retry, — в deps.onOutcome.
 */
export async function sendWithToast(
  deps: SendWithToastDeps,
  ref: SessionRef,
  text: string,
  submit: boolean,
  sendOptions: SendWithToastOptions = {},
): Promise<SendOutcome> {
  const outcome = await sendToAgent(deps.bridge, ref, text, submit);
  deps.onOutcome?.(outcome);
  showSendToast(deps, ref, text, submit, outcome, sendOptions);
  return outcome;
}
