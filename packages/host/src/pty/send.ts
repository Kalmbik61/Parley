/**
 * `pty.send` (спека 8.6, кусок 5.1): окно отдаёт агенту текст «сразу, но с защитой» —
 * только по явному действию человека. Хост не вставляет текст в диалог агента
 * (`blocked`), не жмёт Enter поверх черновика или ввода человека и не печатает
 * одновременно с будильником (`busy`). Автоповторов нет: исход решает человек.
 */

import { hostText } from '../host-text.js';
import { performance } from 'node:perf_hooks';
import { byFamily, cleanMultiline, hookedSince, isClaudeCode } from '@parley/core';
import { refKey } from '@parley/protocol';
import type { SendResult, SessionRef } from '@parley/protocol';
import type { ActivityService } from '../activity/activity-service.js';
import { HostError } from '../errors.js';
import type { GrokJournalSessions } from '../grok/journal-session.js';
import type { KIMI_STEER_DRAFT_KEY, KIMI_STEER_KEY } from '../kimi/native-screen.js';
import type { Log } from '../log.js';
import type { WakeService } from '../wake/wake-service.js';
import { CODEX_SUBMIT_DELAY_MS, KEY_ENTER, KEY_TAB, codexSubmitKey } from './codex-input.js';
import { choiceInProgress } from './effort-switch.js';
import { guestPtyWriter } from './pty-manager.js';
import type { PtyManager } from './pty-manager.js';
import { guestTurnText } from '../guest/turns.js';
import type { GuestSend } from '../guest/turns.js';
import { typeAndSubmit } from './type-and-submit.js';
import type { AttemptOutcome } from './type-and-submit.js';

/** Предел текста `pty.send` — 64 КиБ в байтах UTF-8 (сквозные ограничения плана). */
const MAX_SEND_BYTES = 64 * 1024;
export const KIMI_ENTER_DELAY_MS = 150;
/** The pause between the paste into the native Grok TUI and its Enter. */
export const GROK_ENTER_DELAY_MS = 150;

export type KimiSendTarget =
  | { id: string | null; mode: 'idle' }
  | { id: string; mode: 'steer'; key: typeof KIMI_STEER_KEY | typeof KIMI_STEER_DRAFT_KEY | '\r' };

/** Очистка спеки 8.6, шаг 2; пусто или > 64 КиБ — HostError('bad_request'). */
export function sanitizeForSend(text: string): string {
  const clean = cleanMultiline(text);
  if (clean.length === 0) throw new HostError('bad_request', hostText('emptyText'));
  if (Buffer.byteLength(clean, 'utf8') > MAX_SEND_BYTES) {
    throw new HostError('bad_request', hostText('textLimit'));
  }
  return clean;
}

type SendReason = 'blocked' | 'busy' | 'no-paste-mode';

const refused = (reason: SendReason): SendResult => ({
  inserted: false,
  submitted: false,
  reason,
});

/** Держит «свой Enter в полёте» по ref: второй вызов той же сессии до исхода первого — busy. */
export function createSender(deps: {
  pty: PtyManager;
  activity: ActivityService;
  wake: Pick<WakeService, 'inFlight' | 'enterDelayMs'>;
  /** Замок смены модели и effort этой сессии занят: клавиши смены идут в PTY, текст среди них не нужен. */
  switching?: (ref: SessionRef) => boolean;
  isGuest?: (ref: SessionRef) => boolean;
  /**
   * A trusted guest's chat types its rounds through this sender, like an owner's message. Only the sender built for that
   * lists them: the ordinary one keeps refusing every guest, and the PTY of a guest still takes only a guest writer.
   */
  allowGuest?: (ref: SessionRef) => boolean;
  grokSubmit?: (ref: SessionRef, text: string) => 'submitted' | 'busy' | 'blocked';
  /** The journal of a native Grok TUI: the only judge of whether it can be typed into. */
  grokJournal?: Pick<GrokJournalSessions, 'state' | 'ready'>;
  kimiSendTarget?: (ref: SessionRef, draft: boolean, steer: boolean) => KimiSendTarget | undefined;
}): (
  params: { ref: SessionRef; text: string; submit: boolean; requestedAt?: number | undefined; intent?: 'steer' | undefined; proceed?: (() => boolean) | undefined },
  log?: Log,
) => Promise<SendResult> {
  // Сессии, у которых вставка с submit ждёт своего Enter: иначе Enter первого вызова
  // отправил бы и текст второго, а тост второго сказал бы «без Enter».
  const waiting = new Set<string>();

  return async ({ ref, text, submit, requestedAt, intent, proceed }, log) => {
    const startedAt = performance.now();
    // Метка окна — мс эпохи, а не performance.now(): окно и хост на одной машине, часы одни. Метка из будущего
    // (расхождение часов) даёт 0, а не отрицательное ожидание.
    const queueMs = requestedAt === undefined ? null : Math.max(0, Date.now() - requestedAt);
    const handle = deps.pty.get(ref);
    if (handle === undefined) throw new HostError('not_found', hostText('sessionNotRunning'));
    if ((handle.guest === true || deps.isGuest?.(ref) === true) && deps.allowGuest?.(ref) !== true) return refused('blocked');
    const codex = handle.provider === 'codex';
    const kimi = handle.kimiNative === true;
    const clean = sanitizeForSend(text);
    const steer = submit && intent === 'steer' && (codex || kimi);

    // Журнал задержек (спека диагностики, A4): одна запись на вызов, длины и идентификаторы без текста.
    // typeMs — от входа в обработчик до возврата typeAndSubmit; enterMs — от него до исхода Enter (null, если Enter не ждали).
    // Журнал синхронный и при ENOSPC/EACCES бросает: запись не должна ломать отправку, поэтому ошибка гасится.
    const note = (
      outcome: SendReason | AttemptOutcome | 'draft' | 'failed',
      typeMs: number,
      enterMs: number | null,
    ): void => {
      if (log === undefined) return;
      try {
        log.info('сообщение в сессию', {
          op: 'pty.send',
          ref,
          chars: clean.length,
          queueMs,
          typeMs,
          enterMs,
          outcome,
        });
      } catch {
        // Диагностика не должна ломать основной путь.
      }
    };
    const refuse = (reason: SendReason): SendResult => {
      note(reason, Math.round(performance.now() - startedAt), null);
      return refused(reason);
    };

    // A native Grok TUI is typed into like the other TUIs; without one (Windows) the text goes to the ACP runtime.
    const grokTui = handle.provider === 'grok' && handle.grokTerminal === true ? deps.grokJournal : undefined;
    if (handle.provider === 'grok' && (!submit || intent === 'steer' || deps.switching?.(ref) === true)) return refuse('blocked');
    if (handle.provider === 'grok' && grokTui === undefined) {
      const result = deps.grokSubmit?.(ref, clean) ?? 'blocked';
      if (result !== 'submitted') return refuse(result);
      note('submitted', Math.round(performance.now() - startedAt), null);
      return { inserted: true, submitted: true, reason: null };
    }

    // Ползунок `/effort`: Enter в нём сохраняет уровень умолчанием в настройках CLI, а текст стал бы его вводом. Хост
    // закрывает ползунок сам (Esc), но поздний, открывшийся после паузы, мог остаться на экране; пока идёт смена,
    // ползунок открыт намеренно. В обоих случаях в PTY не уходит ни одного байта.
    const inputBlocked = () => {
      const state = deps.activity.get(ref);
      const compact = state?.metrics?.compaction;
      return choiceInProgress(ref, deps) || state?.activity.activity === 'blocked' || grokTui?.state(ref)?.dialog !== undefined ||
        deps.activity.qwenBlocked(ref) || (steer && (compact === 'pending' || compact === 'running'));
    };
    if (inputBlocked()) return refuse('blocked');

    // Отсюда и до pty.write — ни одного await: иначе будильник успел бы напечатать
    // указатель между проверками и вставкой.
    // Пока агент показывает диалог, вставленные символы может прочитать сам диалог —
    // это был бы автоответ, запрещённый рамкой.
    const live = deps.activity.get(ref)?.activity;
    // Ни одного хука с запуска процесса — хост не знает, что у агента на экране: у свежей
    // сессии это может быть вопрос доверия к папке, где Enter выбрал бы «Yes, proceed»
    // (fix-final-b). Отвечаем как на blocked: человек смотрит в терминал сам.
    const target = kimi ? deps.kimiSendTarget?.(ref, false, steer) : undefined;
    if (grokTui === undefined && (kimi ? target === undefined : !hookedSince(live, handle.startedAt))) return refuse('blocked');
    const key = refKey(ref);
    if (deps.wake.inFlight(ref) || waiting.has(key)) return refuse('busy');
    const paste = handle.bracketedPaste();
    // Grok — only a bracketed paste into an idle TUI with an empty composer: anything else writes not a byte.
    if (grokTui !== undefined && (!paste || !grokTui.ready(ref))) return refuse('busy');
    // Codex — всегда вставкой: без неё поток знаков он не считает вставкой, и Enter внутри него отправил бы
    // сообщение раньше времени. Режима вставки нет — TUI ещё не поднялся, и писать в него нечего.
    // Qwen Code — always typed: LF is a newline in its field and only `\r` submits, while a large bracketed paste is
    // framed to its model as material that "issues no instructions of its own" (qwen 0.27.2, mock lab).
    // OpenCode is not typed like Qwen: until its API delivery (O7) it keeps the plain/paste path.
    const qwen = handle.provider !== null && byFamily(handle.provider, { claude: false, codex: false, qwen: true, opencode: false, neutral: false });
    if ((codex || kimi) ? !paste : clean.includes('\n') && !paste && !qwen) return refuse('no-paste-mode');

    // Черновик считается до вставки: человека или хоста от прошлой вставки без Enter.
    const hadDraft = handle.hasDraft();
    if (steer && hadDraft) return refuse('blocked');
    let steered = false;
    let kimiTarget = target;
    const attempt = typeAndSubmit(
      { pty: deps.pty, enterDelayMs: deps.wake.enterDelayMs },
      ref,
      // Typed into Qwen, a Tab could accept a completion: it becomes spaces.
      qwen ? clean.replace(/\t/g, '  ') : clean,
      submit && !hadDraft,
      {
        hostDraft: true,
        wrap: codex ? 'codex' : paste && !qwen ? 'paste' : 'plain',
        multiline: true,
        // blocked приходит хуком с задержкой: запрос разрешения мог появиться за паузу.
        beforeEnter: () => {
          if (inputBlocked() || (steer && !deps.pty.get(ref)?.bracketedPaste()) || proceed?.() === false) return false;
          // The paste is on screen, and still no turn and no dialog.
          if (grokTui !== undefined) return grokTui.ready(ref, true);
          if (!kimi) return true;
          const current = deps.kimiSendTarget?.(ref, true, steer);
          if (current === undefined || current.id !== target?.id) return false;
          kimiTarget = current;
          return true;
        },
        ...(kimi ? {
          delayMs: KIMI_ENTER_DELAY_MS,
          submitKey: () => {
            if (kimiTarget?.mode !== 'steer') return KEY_ENTER;
            steered = true;
            return kimiTarget.key;
          },
        } : {}),
        ...(grokTui === undefined ? {} : { delayMs: GROK_ENTER_DELAY_MS }),
        // Codex: Tab keeps ordinary sends queued, Enter is the explicit native steer.
        ...(codex ? {
          delayMs: CODEX_SUBMIT_DELAY_MS,
          submitKey: () => {
            const key = codexSubmitKey(deps.activity.get(ref)?.activity.activity);
            steered = steer && key === KEY_TAB;
            return steered ? KEY_ENTER : key;
          },
        } : {}),
      },
    );

    const typeMs = Math.round(performance.now() - startedAt);
    if (!submit) {
      note('typed', typeMs, null);
      return { inserted: true, submitted: false, reason: null };
    }
    if (hadDraft) {
      note('draft', typeMs, null);
      return { inserted: true, submitted: false, reason: 'draft' };
    }

    waiting.add(key);
    const enterFrom = performance.now();
    try {
      const outcome = await attempt.done;
      note(outcome, typeMs, Math.round(performance.now() - enterFrom));
      if (outcome === 'submitted') return { inserted: true, submitted: true, reason: null, ...(steered ? { steered: true } : {}) };
      if (outcome === 'input') return { inserted: true, submitted: false, reason: 'input' };
      if (outcome === 'blocked') return { inserted: true, submitted: false, reason: 'blocked-before-enter' };
      // Остаётся restarted: попытку отправителя никто не отменяет, а typed бывает только без submit.
      return { inserted: true, submitted: false, reason: 'restarted' };
    } catch (error) {
      // Отклонённый Enter (запись в PTY упала): в журнале остаётся след, ошибка уходит вызывающему как раньше.
      note('failed', typeMs, Math.round(performance.now() - enterFrom));
      throw error;
    } finally {
      waiting.delete(key);
    }
  };
}

/**
 * Видимое поле ввода живого Codex: последняя строка с меткой `›` в нулевой колонке — пустой
 * композер (одна метка или с подсказкой-заполнителем). Набранный текст, меню и варианты вопроса
 * метку с текстом не проходят; строка модели под полем меткой не является, варианты диалогов
 * идут с отступом. Экрана нет (TUI не поднялся) — поля нет.
 */
const CODEX_COMPOSER_READY = /^›(?: Ask Codex to do anything)? ?$/u;
function codexComposerClean(lines: string[] | undefined): boolean {
  if (lines === undefined) return false;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]!.trimEnd();
    if (!line.startsWith('›')) continue;
    return CODEX_COMPOSER_READY.test(line);
  }
  return false;
}

/** Only journaled Host messages; a failed write can have delivered bytes and must never be retried blindly. */
export function createGuestSender(deps: {
  pty: PtyManager;
  activity: Pick<ActivityService, 'get'>;
  wake: Pick<WakeService, 'inFlight' | 'enterDelayMs'>;
  switching?: (ref: SessionRef) => boolean;
  isGuest(ref: SessionRef): boolean;
  /** The screen proved a stop of this process (`FeedService.restsAfterInterrupt`): its activity is not asked for rest. */
  restsAfterInterrupt?(ref: SessionRef): boolean;
  spendInterruptRest?(ref: SessionRef): void;
  canDeliver?(ref: import('@parley/core').GuestSessionRef, input: import('../guest/turns.js').GuestTurnInput, pasted?: boolean): boolean;
}): GuestSend & { ready(ref: import('@parley/core').GuestSessionRef): boolean; blocked(ref: SessionRef): boolean }{
  const waiting = new Set<string>();
  const uncertain = new Map<string, { pid: number; startedAt: number; generation?: string }>();
  const pty = { ...deps.pty, write: guestPtyWriter(deps.pty) };
  const ready = (ref: SessionRef, beforeEnter = false): boolean => {
    const key = refKey(ref);
    try {
      const handle = deps.pty.get(ref);
      const live = deps.activity.get(ref)?.activity;
      const previous = uncertain.get(key);
      const atRest = (live?.activity === 'idle' || live?.activity === 'unseen') && live.quietTurn !== true;
      const phaseReady = (atRest || deps.restsAfterInterrupt?.(ref) === true) && live?.need == null;
      if (handle === undefined || handle.guest !== true || handle.provider === null ||
          !deps.isGuest(ref) || !handle.bracketedPaste() || !phaseReady ||
          deps.wake.inFlight(ref) || deps.switching?.(ref) === true) return false;
      // Живой Codex (G35/G37) принимает общий ход в свой TUI: готовность до вставки — по сигналам
      // активности, видимому чистому полю и bracketed paste, не по хукам Claude (их у Codex нет).
      // Перед Enter чистое поле не требуется: там уже лежит наша вставка — перерисовка TUI его
      // показывает. Процессу без экрана (headless) и любому другому провайдеру, кроме Claude Code,
      // ввод не пишется.
      const codex = handle.provider === 'codex';
      if (codex) {
        if (handle.headless === true || (!beforeEnter && !codexComposerClean(deps.pty.screenText(ref)))) return false;
      } else if (!isClaudeCode(handle.provider) || !hookedSince(live, handle.startedAt)) {
        return false;
      }
      return beforeEnter || (!handle.hasDraft() && !waiting.has(key) &&
        !(previous && previous.pid === handle.pid && previous.startedAt === handle.startedAt && previous.generation === handle.generation));
    } catch { return false; }
  };
  const send = async (ref: import('@parley/core').GuestSessionRef, input: import('../guest/turns.js').GuestTurnInput): Promise<import('../guest/turns.js').GuestSendOutcome> => {
    const key = refKey(ref);
    const handle = deps.pty.get(ref);
    const previous = uncertain.get(key);
    if (!handle || waiting.has(key) || !ready(ref) || handle.hasDraft() || deps.canDeliver?.(ref, input) === false ||
      (previous && previous.pid === handle.pid && previous.startedAt === handle.startedAt && previous.generation === handle.generation)) return 'refused';
    let text: string;
    try {
      if (typeof input.id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(input.id) || !['owner', 'guest'].includes(input.author.kind)) return 'refused';
      text = guestTurnText(input);
      if (Buffer.byteLength(text, 'utf8') > MAX_SEND_BYTES) return 'refused';
    } catch { return 'refused'; }
    waiting.add(key);
    try {
      const attempt = typeAndSubmit({ pty, enterDelayMs: deps.wake.enterDelayMs }, ref, text, true, {
        hostDraft: true,
        // Codex — вставка по его правилам (sanitize `/ ! $` и меню-токенов) и его пауза; Enter всегда
        // Enter: Tab-очередь и steer для гостевого хода не используются.
        wrap: handle.provider === 'codex' ? 'codex' : 'paste',
        multiline: true,
        beforeEnter: () => ready(ref, true) && deps.canDeliver?.(ref, input, true) !== false,
        ...(handle.provider === 'codex' ? { delayMs: CODEX_SUBMIT_DELAY_MS, submitKey: () => KEY_ENTER } : {}),
      });
      if (await attempt.done === 'submitted') return 'submitted';
    } catch { /* A failed write gives no proof that the PTY received no bytes. */ }
    finally {
      waiting.delete(key);
      deps.spendInterruptRest?.(ref);
      // Отменённая попытка оставляет в поле вставленный текст под флагом черновика хоста: без
      // снятия владелец потерял бы клавиатуру навсегда (даже Esc). Флаг снимаем только тому же
      // процессу и поколению; повтор этого хода по-прежнему закрыт записью uncertain ниже.
      const current = deps.pty.get(ref);
      if (current !== undefined && current.pid === handle.pid && current.generation === handle.generation) {
        deps.pty.setHostDraft(ref, false);
      }
    }
    uncertain.set(key, { pid: handle.pid, startedAt: handle.startedAt, ...(handle.generation === undefined ? {} : { generation: handle.generation }) });
    return 'unknown';
  };
  /** The live process may still hold an uncertain paste; a record of a gone process is dropped. */
  const blocked = (ref: SessionRef): boolean => {
    const key = refKey(ref);
    const previous = uncertain.get(key);
    if (!previous) return false;
    const handle = deps.pty.get(ref);
    if (handle && previous.pid === handle.pid && previous.startedAt === handle.startedAt && previous.generation === handle.generation) return true;
    uncertain.delete(key);
    return false;
  };
  return Object.assign(send, { ready: (ref: import('@parley/core').GuestSessionRef): boolean => ready(ref), blocked });
}
