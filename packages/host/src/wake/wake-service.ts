/**
 * Будильник сессий без канала (план, куски 1.8 и 3.4): когда простаивающего
 * агента ждёт непрочитанное письмо, хост сам печатает в его терминал текст
 * указателя и, если человек за это время не начал печатать своё, нажимает
 * Enter. Спящую сессию письмо поднимает: `resume` с указателем первым ходом,
 * не чаще `resumeRate` в час (спека 7.2, 7.4); усыплённую хостом — вне окон запусков, но в том же часе `resumeRate` (спека сна агентов 4.1).
 *
 * Правило «печатать, поднимать или нет» — чистая `deliveryAction` из core;
 * сервис здесь решает, КОГДА её позвать (по событиям `works`/`activity`/`draft`
 * и по `resume`, без опроса), и держит между вызовами состояние попытки: какие
 * письма уже указаны и не в полёте ли уже указатель.
 *
 * Тем же путём печати сессию, упёршуюся в лимит, возвращают после сброса (спека «Застрявшие сессии», 6.3):
 * срок, предохранители и тексты отказа — в `limit-return.ts`, таймер и счётчик возвратов — здесь.
 */

import { performance } from 'node:perf_hooks';
import {
  DEFAULT_CONFIG,
  deliveryAction,
  hookedSince,
  HUMAN,
  isRoomArchived,
  LIMIT_RETRY_MS,
  LIMIT_RETURN_GRACE_MS,
  limitReturnText,
  liveLead,
  loadConfig,
  loadProviders,
  openEvents,
  byFamily,
  providerFamily,
  parleyNote,
  sessionMention,
  sessionTag,
  SYSTEM,
  PARLEY,
  letterById,
  resumablePlanLetter,
  unreadCount,
  unreadLetters,
  wakesNobody,
  updateMap,
  viewMap,
  workPaths,
  writeLettersAsync,
  type DeliveryAction,
  type DeliveryInput,
  type Message,
  type SessionActivity,
  type WorkEntry,
  type WorkSession,
  type ProviderFamily,
} from '@parley/core';
import { refKey } from '@parley/protocol';
import type { MailWait, NoticeKind, SessionRef } from '@parley/protocol';
import type { ActivityService } from '../activity/activity-service.js';
import { hostText, type HostText } from '../host-text.js';
import type { HostContext } from '../context.js';
import type { WindowCounters } from '../health/window-counters.js';
import { HostError } from '../errors.js';
import { isFlowSession } from '../flow/launch.js';
import { mailSessions } from '../mail-sessions.js';
import { CODEX_SUBMIT_DELAY_MS } from '../pty/codex-input.js';
import { GROK_ENTER_DELAY_MS, KIMI_ENTER_DELAY_MS } from '../pty/send.js';
import { choiceInProgress } from '../pty/effort-switch.js';
import type { PtyHandle, PtyManager } from '../pty/pty-manager.js';
import { typeAndSubmit } from '../pty/type-and-submit.js';
import type { OpencodeAddress } from '../feed/opencode-source.js';
import { sendOpencodePrompt } from './opencode-prompt.js';
import { deliverRecipeToNewLeads } from '../rooms/rooms-service.js';
import type { LimitsService } from '../limits/limits-service.js';
import type { Attempt, AttemptOutcome } from '../pty/type-and-submit.js';
import type { SessionsService } from '../sessions/sessions-service.js';
import type { MailNotice, WorksService } from '../works/works-service.js';
import { limitReturnDue, limitWindowFree, returnBlock, returnBlockReason } from './limit-return.js';
import { ResumeLimiter } from './resume-limiter.js';

export interface WakeServiceOptions {
  grokSubmit?: (ref: SessionRef, text: string) => 'submitted' | 'busy' | 'blocked';
  /** ACP runtime: Chat owns an idle conversation. Native TUI: its journal and screen, as `kimiReady`. */
  grokReady?: (ref: SessionRef, draft?: boolean, purpose?: 'inbox') => boolean;
  grokOwnedByTerminal?: (ref: SessionRef) => boolean;
  /** Unix Grok uses a native TUI without ACP state, including when it is sleeping. */
  grokTerminalOnly?: (ref: SessionRef) => boolean;
  kimiReady?: (ref: SessionRef, draft?: boolean, purpose?: 'inbox') => boolean;
  /** Счётчики окна строки состояния: каждый `recompute` сессии — одна запись. */
  windowCounters?: WindowCounters;
  /** Пауза перед Enter — если человек уже не печатает, указатель уходит как ход (спека 7.3). */
  enterDelayMs?: number;
  /** Ход не начался за это время после указателя — предупреждение, повторного набора нет. */
  pointerTimeoutMs?: number;
  /**
   * Паузы перед повторным указателем после таймаута: первая — после первого таймаута, вторая — после второго; таймаут сверх
   * списка вводит живую сессию в wake-blocked. По умолчанию `POINTER_REARM_MS`. Рычаг тестов.
   */
  pointerRearmMs?: readonly number[];
  /** Сколько непрочитанная почта и текст в поле ввода держатся подряд до уведомления человеку; по умолчанию `DRAFT_NOTICE_MS`. Рычаг тестов. */
  draftNoticeMs?: number;
  /** Лимит подъёмов; по умолчанию — `resumeRate` из настроек. Тесты подставляют свой. */
  limiter?: ResumeLimiter;
  /** Поднятая сессия вышла раньше этого срока без единого хука — подъём не удался (спека 10). */
  resumeFailWindowMs?: number;
  /** Сжатие контекста ждёт или идёт (`CompactionService.holds`, спека 2026-10-15, 5.4): указатель не печатается. */
  compacting?: (ref: SessionRef) => boolean;
  /**
   * Лимиты провайдеров хоста: время сброса неизвестно, а данные новее удара показывают свободное окно — сессию возвращают
   * через тот же запас, что после известного сброса, не дожидаясь `retryMs` (спека застрявших 6.3). Без них — только срок.
   */
  limits?: Pick<LimitsService, 'get'>;
  /** Допуск сессий флоу (`FlowGate.mayType`): можно ли ещё печатать в живой терминал этапа. Без него — нельзя. */
  flowMayType?: (ref: SessionRef, session: WorkSession) => boolean;
  /** Сроки возврата после сброса лимита; по умолчанию `LIMIT_RETURN_GRACE_MS` и `LIMIT_RETRY_MS`. Рычаги E2E. */
  limitReturn?: { graceMs?: number; retryMs?: number };
  /** Окно тишины для несрочных писем и его потолок (мс); не заданы — `SETTLE_MS` и `SETTLE_MAX_MS` из core. Рычаги тестов. */
  settleMs?: number;
  settleMaxMs?: number;
  /**
   * OpenCode (spec 2026-11-12, 4.5): where the session's server answers now. With it the brief, the pointer and the limit-return
   * text go through the server API; without it (or without a server) they are typed into the terminal.
   */
  opencodeServer?: (ref: SessionRef) => OpencodeAddress | undefined;
  /** HTTP and per-request timeout of the OpenCode API delivery; tests substitute them. */
  opencodeFetch?: typeof fetch;
  opencodeTimeoutMs?: number;
}

export interface WakeService {
  start(): void;
  paused(): boolean;
  pause(): void;
  resume(): void;
  stop(): void;
  /** Текст указателя напечатан, а Enter ещё не ушёл (таймер Enter взведён). */
  inFlight(ref: SessionRef): boolean;
  /** Any scheduled or active delivery that must settle before Kimi can change owners. */
  kimiPending(ref: SessionRef): boolean;
  kimiReadyChanged(ref: SessionRef): void;
  grokReadyChanged(ref: SessionRef): void;
  /** Пауза перед Enter из WakeServiceOptions — одна на будильник и pty.send. */
  readonly enterDelayMs: number;
  /**
   * Согласие на папку пришло (спека 2026-10-21, 4.2) или в очереди машины освободился слот (спека сна агентов 4.2):
   * удержание подъёма снимается, пауза после отказа бюджета — тоже, и сессия пересчитывается: письма, оставшиеся
   * непрочитанными, поднимают её обычным путём. У спящей сессии без процесса письма заново считаются неуказанными —
   * и после перезапуска хоста тоже.
   */
  retry(ref: SessionRef): void;
  /**
   * Агента сессии заменили (спека замены агента, 5.3 шаг 8): прежний подъём забыт — недоступный resume, удержание
   * согласия, очередь машины, пауза бюджета, эпизод лимита и указанные письма; ждавшие письма доставляются новому
   * агенту заново.
   */
  switched(ref: SessionRef): void;
  /**
   * The first message of a new conversation that the runner could not take as an argument (`LaunchPlan.deferredPrompt`,
   * Qwen Code): typed once into process `pid` when it is ready, before any mail pointer. A new process forgets it.
   */
  deferFirst(ref: SessionRef, pid: number, text: string): void;
}

/**
 * How the host types into a session: Codex paste and timing, Qwen plain, plain. Qwen gets plain text, not a bracketed
 * paste: qwen 0.27.2 wraps a large paste in `<clipboard-paste>` and tells the model it "issues no instructions of its
 * own", while typed text arrives as is — LF is a newline in its field and only `\r` submits (observed, mock lab).
 */
type InputMode = 'plain' | 'codex' | 'qwen' | 'opencode' | 'kimi' | 'grok' | 'grok-tui';

const inputModeOf = (provider: string | null): InputMode =>
  provider === 'codex'
    ? 'codex'
    : provider === null
      ? 'plain'
      // OpenCode takes the host's prompts through its server API (O7, `sendOpencodePrompt`).
      : byFamily(provider, { claude: 'plain', codex: 'plain', qwen: 'qwen', opencode: 'opencode', grok: 'grok', neutral: 'plain' });

/** The mode of a live process: a native Kimi or Grok TUI is told apart by its handle. */
const modeOf = (handle: PtyHandle): InputMode =>
  handle.kimiNative === true ? 'kimi'
    : handle.provider === 'grok' && handle.grokTerminal === true ? 'grok-tui'
      : inputModeOf(handle.provider);

/** TUIs that take the pointer as a bracketed paste and say themselves when they can be typed into. */
const judged = (mode: InputMode): boolean => mode === 'kimi' || mode === 'grok-tui';

const DEFAULT_ENTER_DELAY_MS = 500;
/** Сколько будильник верит прочитанному реестру провайдеров. */
const REGISTRY_TTL_MS = 2000;
const DEFAULT_POINTER_TIMEOUT_MS = 10_000;
const DEFAULT_RESUME_FAIL_WINDOW_MS = 5_000;
/** Пауза перед повторным указателем после первого и второго таймаута подряд; третий таймаут — wake-blocked живой сессии. */
const POINTER_REARM_MS: readonly number[] = [30_000, 120_000];
/** Непрочитанная почта и текст в поле ввода (черновик человека или наш указатель) столько подряд — уведомление; печати поверх текста нет. */
const DRAFT_NOTICE_MS = 300_000;
/** Уведомление о черновике — не чаще раза в час на сессию. */
const DRAFT_NOTICE_EVERY_MS = 3_600_000;
/** Уведомление о лимите подъёмов — не чаще раза в час на сессию (план, кусок 3.4). */
const LIMIT_NOTICE_EVERY_MS = 60 * 60 * 1000;
/** Пауза между просьбами о слоте после отказа бюджета работы (P37). */
const BUDGET_RETRY_MS = 30_000;
/**
 * Codex получает указатель только вставкой, а режима вставки на экране хоста может ещё не быть: экран
 * разбирает поток чуть позже сигнала терминала, по которому будильник и проснулся. Пересчёт стоит
 * повторить: 15 раз через 200 мс, дальше — до следующего события сессии.
 */
const PASTE_MODE_RETRY_MS = 200;
const PASTE_MODE_RETRIES = 15;
/**
 * Идёт смена модели или effort, либо на экране ползунок `/effort`: указатель не печатается. Смена занимает секунды —
 * пересчёт каждые 200 мс, до 30 с; дальше — до следующего события сессии.
 */
const CHOICE_RETRIES = 150;
/**
 * Запас к сроку окна тишины: таймер Node может сработать на миллисекунду раньше часов, и пересчёт увидел бы тот же
 * `settling` с остатком в одну миллисекунду.
 */
const SETTLE_SLACK_MS = 50;

/**
 * Ступень таймера возврата. Срок бывает в часах и днях, а таймер Node на macOS не идёт, пока Mac спит: один длинный
 * `setTimeout` после сна срабатывал бы на часы позже срока. Поэтому ждём ступенями по минуте и на каждой смотрим на часы.
 */
const LIMIT_TIMER_STEP_MS = 60_000;

/**
 * Эпизод лимита сессии, пока Parley ждёт срока возврата (спека застрявших 6.3). Ведётся по сессии, а не по точному
 * `since`: индекс лога сдвигает `since` в том же эпизоде, и срок от этого уходить не должен.
 */
interface LimitEpisode {
  /** Время сброса, по которому взят срок: появилось или сменилось — срок переставляется; сдвиг `since` — нет. */
  resetsAt: string | null;
  /** Когда пора вернуть сессию (мс от начала эпохи). */
  due: number;
  timer: NodeJS.Timeout | undefined;
  /** Срок наступил: условия проверяются на каждом пересчёте, пока возврат не напечатан и не отказан. */
  reached: boolean;
  /**
   * Когда исход принят (мс): возврат напечатан либо отказан уведомлением; до конца эпизода второй раз не пробуем.
   * `need` с более поздним `since` — уже новый эпизод, а не тот же. `null` — исхода ещё нет.
   */
  settledAt: number | null;
  /** Когда впервые увидели, что окно провайдера снова свободно (мс): срок встал на это время плюс запас, один раз. */
  freeAt: number | null;
}

/** Состояние одной попытки доставки указателя, живёт между пересчётами сессии. */
/** Причины, при которых письма живой сессии лежат и ждут сами по себе: о них — строка в логе. */
const LOGGED_REASONS: ReadonlySet<MailWait> = new Set<MailWait>(['busy', 'draft', 'in-flight', 'no-hooks', 'stuck', 'folder-trust', 'wake-blocked']);

/** Сколько подъёмов подряд должны не удаться, чтобы сессия вошла в wake-blocked: первый сбой как раньше, второй — вход. */
const WAKE_BLOCK_AFTER = 2;
/** Причина в письме и уведомлении — одной строкой и не длиннее этого: текст ошибки запуска бывает многострочным. */
const WAKE_BLOCK_REASON_MAX = 200;

interface AttemptState {
  /** Id писем, на которые указатель уже печатали, — второй раз не набираем. */
  pointed: Set<string>;
  /** First message still to type into process `pid` (`deferFirst`); taken out once it is typed. */
  deferred?: { pid: number; text: string } | undefined;
  /** Указатель напечатан, ход по нему ещё не начался и не признан пропавшим. */
  inFlight: boolean;
  /**
   * OpenCode (O7): the prompt goes through the server API, so it is submitted when the POST arrives and the bridge can journal
   * the whole turn before the answer returns. `apiDelivery` marks such an attempt; `apiTurnSeen` — a turn began while the POST
   * was still in flight (that `working` is ours, unlike the one before a typed Enter).
   */
  apiDelivery?: boolean;
  apiTurnSeen?: boolean;
  /**
   * The server itself confirmed the API delivery (`sendOpencodePrompt` → `submitted` via the API). Only then a turn may
   * settle the attempt: a cancelled (unconfirmed) one keeps its timeout and retry, whatever turn the human starts.
   */
  apiAccepted?: boolean;
  /** When the API delivery began (ms): a turn that ended after it is the answer, even if no `working` was observed. */
  apiStartedAt?: number;
  /** Причина, по которой письма сессии сейчас не забраны, — уже отданная окну и записанная в лог; `null` — писем нет. */
  waiting: MailWait | null;
  /**
   * Печать указателя, чей Enter ещё не ушёл (`typeAndSubmit`). Наружу — `inFlight(ref)`:
   * `pty.send` в это время отвечает busy, а не печатает поверх.
   */
  typing: Attempt | undefined;
  timeoutTimer: NodeJS.Timeout | undefined;
  /** Идёт подъём этой сессии: пока PTY не заведён, второй подъём не начинаем. */
  resuming: boolean;
  /**
   * Когда будильник поднял сессию, — для распознавания провалившегося подъёма
   * по раннему выходу. `null` — процесс поднимал не будильник или срок прошёл.
   */
  resumedAt: number | null;
  /** Сколько хуков было в журнале до подъёма: новых нет — процесс не ожил. */
  journalBase: number;
  /** Письма, которыми подняли: их отправителям уходит письмо о сбое. */
  resumeLetters: string[];
  /**
   * Процесс вышел, пока `launch` подъёма ещё не вернулся: проверка раннего выхода ждёт его исхода. Запуск
   * мог сам остановить процесс, чей старт не записался в карту, — тогда о сбое скажет его ошибка, своей причиной.
   */
  earlyExit: (() => Promise<void>) | undefined;
  /**
   * Подняли без промпта (в `resumeArgs` нет `{prompt}`): указатель печатается
   * обычным путём, но только после конца хода нового процесса — до первого хука
   * старый журнал выдал бы простой ещё не запущенного агента (спека 7.3).
   */
  pointerAfter: number | null;
  /**
   * Поднять письмом нечем: у провайдера нет `resumeArgs` или id его сессии не
   * известен. Письма ждут, пока сессию поднимет человек (спека 7.5), — новый
   * процесс по брифу начал бы задачу заново. Сессию Claude с id, но без разговора
   * (транскрипта нет: процесс умер до первого сообщения), письмо поднимает новым
   * процессом с тем же id (0.2.0, `core/work/launch.ts`): задачу она так и не
   * начала, и «заново» тут нечего.
   */
  resumeUnavailable: boolean;
  /**
   * Есть ли провайдер сессии в реестре (`loadProviders` асинхронен, пересчёт — нет): последний ответ проверки.
   * Нет провайдера — сессия не поднимается и ждёт человека (`provider-missing`), слот часа не берётся.
   */
  providerCheck: { provider: string; present: boolean } | null;
  /**
   * Когда бюджет работы отказал в подъёме (P37): письма ждут, а не считаются указанными. Новую попытку не начинаем
   * `BUDGET_RETRY_MS` — иначе каждое событие карты заново стучалось бы за слотом. Это пауза между просьбами, а не
   * снятие чьего-то резерва.
   */
  budgetDeniedAt: number | null;
  /**
   * Подъём Codex удержан до согласия человека на папку (`launch` → `held`): письма ждут, а не считаются указанными, и
   * новых попыток нет, пока `retry` не снимет удержание (иначе каждое событие карты заводило бы новую просьбу). Живой
   * процесс тоже снимает его: сессию подняли другим путём.
   */
  trustHeld: boolean;
  /**
   * Класс, которым подъём стоит в очереди машины (`launch` → `queued`, спека сна агентов 4.2); `null` — не стоит. Письма
   * ждут, а не считаются указанными, и новых попыток нет, пока очередь не позовёт `retry` (иначе каждое событие карты
   * заново ставило бы запись). Исключение — письмо человека поверх класса `mail`: класс выше, и подъём пробуется сразу
   * (`recompute`). Живой процесс тоже снимает очередь: сессию подняли другим путём.
   */
  queued: 'human' | 'mail' | null;
  /**
   * Под текущий подъём взят слот часа (`limiter.tryTake`) и ещё не возвращён: вернуть (`releaseSlot`) можно только
   * взятый. Сессия, которую усыпил хост, слот не берёт (спека сна агентов 4.1), и возвращать ей нечего: иначе возврат
   * списал бы чужой подъём из счёта часа.
   */
  slotTaken: boolean;
  /** Повтор пересчёта, пока у Codex нет режима вставки (`PASTE_MODE_RETRIES`). */
  pasteRetry: NodeJS.Timeout | undefined;
  /** Пересчёт по сроку окна тишины (`settling`): один на сессию, новый срок заменяет старый. */
  settleTimer: NodeJS.Timeout | undefined;
  /** Сколько повторов уже было; с режимом вставки на экране счёт начинается заново. */
  pasteRetries: number;
  /** Повторов пересчёта, пока идёт смена модели или effort (`CHOICE_RETRIES`); без смены счёт начинается заново. */
  choiceRetries: number;
  /** Идущий эпизод лимита, срока возврата которого Parley ждёт; `undefined` — сессия не в лимите. */
  limit: LimitEpisode | undefined;
  /**
   * Автовозвратов подряд (6.3): сбрасывается ходом без ошибки лимита и ходом не от будильника, то есть промптом
   * человека. Живёт у сессии, а не у эпизода: возврат начинает ход, и ход снова упирается в лимит уже новым эпизодом.
   */
  returns: number;
  /** Ход по нашему возврату: напечатан и не начался (`pending`), идёт (`running`); `null` — такого хода нет. */
  returnTurn: 'pending' | 'running' | null;
  /** Подряд неудавшихся подъёмов (`resumeFailed`); обнуляется, когда новый процесс дал хоть один хук, и заменой агента. */
  failures: number;
  /**
   * Сессия с `wakeBlocked` в карте после перезапуска хоста: одна свежая попытка подъёма. Снимается самой попыткой; её
   * сбой возвращает состояние без новых писем (поле в карте уже стоит).
   */
  fresh: boolean;
  /**
   * Идущий подъём — та самая свежая попытка. Запуск снимает `wakeBlocked` в карте (`transitionSession`), и сбой ранним
   * выходом нашёл бы поле пустым и написал письма заново — раз на каждый перезапуск хоста. Поле тогда возвращается молча.
   * Снимается первым хуком нового процесса, концом сбоя и заменой агента.
   */
  freshRunning: boolean;
  /** Запись `wakeBlocked` в карту не удалась: состояние держится в памяти, иначе каждое новое письмо снова билось бы о подъём. */
  blockedLocal: boolean;
  /** Таймаутов указателя подряд; обнуляется ходом и новым процессом. */
  timeouts: number;
  /** Повтор указателя после таймаута: письма попытки выйдут из `pointed` по этому таймеру. */
  rearmTimer: NodeJS.Timeout | undefined;
  /** Процесс, который будильник видел в прошлый раз: другой pid — новый процесс сессии. */
  pid: number | null;
  /** Письма, которыми подняли сессию `prompt`-ом подъёма: на новом процессе только они остаются указанными. */
  promptIds: string[];
  /**
   * «Наш текст лежит в поле ввода процесса `pid`»: после исходов `input` и `blocked` указатель не печатается вовсе.
   * Письма `ids` снова свободны, когда после простоя (`idleSeen`) начался ход — поле отправлено — или процесс сменился.
   * `enter` — Qwen: Enter отложен, потому что за паузу перед ним начался новый ход; после этого хода хост сам жмёт Enter
   * у того же текста (`submitLeftover`), второго указателя не печатая.
   */
  leftover: { pid: number; ids: string[]; idleSeen: boolean; enter?: true } | null;
  /** Сколько писем было непрочитано в момент печати последнего указателя; `null` — проверка брошенного чтения не нужна. */
  unreadAtPointer: number | null;
  /** С какого момента почта и текст в поле держатся подряд; `null` — не держатся. */
  draftSince: number | null;
  /** Когда ушло последнее уведомление о черновике; не обнуляется выходом процесса: час считается на сессию. */
  draftNoticedAt: number | null;
  /** Срок ближайшего уведомления о черновике. */
  draftTimer: NodeJS.Timeout | undefined;
}


/** Отказ бюджета работы из `sessions.launch` (P37): код ошибки хоста несёт `data.code`. */
const isResourceDenial = (error: unknown): boolean =>
  error instanceof HostError && error.data?.['code'] === 'resource-budget';

const workKeyOf = (projectPath: string, workId: string): string => `${projectPath}\u0000${workId}`;

/** Данные доставки для журнала задержек (`mail.deliver`): когда отправлено самое новое письмо и в какой оно комнате. */
interface DeliveryTrace {
  newestAt: string | null;
  roomId: string | null;
}

/** Самое новое из писем `letterIds` среди `letters` (`at` — ISO, сравнивается строкой); таких писем нет — пусто. */
function traceOf(letters: readonly Message[], letterIds: readonly string[]): DeliveryTrace {
  let newest: Message | undefined;
  for (const message of letters) {
    if (!letterIds.includes(message.id)) continue;
    if (newest === undefined || message.at >= newest.at) newest = message;
  }
  return { newestAt: newest?.at ?? null, roomId: newest?.roomId ?? null };
}

/** Мс от отправки письма до сейчас; метки нет или она не разбирается — `null`; часы разошлись — 0. */
function sinceSentMs(newestAt: string | null): number | null {
  if (newestAt === null) return null;
  const sentAt = Date.parse(newestAt);
  return Number.isNaN(sentAt) ? null : Math.max(0, Date.now() - sentAt);
}

/** Число хуков в журнале сессии; журнала нет — ноль. `family` — семейство провайдера сессии (разбор фактов Qwen). */
async function journalLength(ref: SessionRef, family: ProviderFamily | null): Promise<number> {
  const events = await openEvents(workPaths(ref.projectPath, ref.workId).events, family)
    .read(ref.sessionId)
    .catch(() => null);
  return events?.length ?? 0;
}

export function createWakeService(
  host: HostContext,
  works: WorksService,
  activity: ActivityService,
  pty: PtyManager,
  // `exclusive` — замок смены модели и effort: пока он взят, указатель не печатается.
  sessions: Pick<SessionsService, 'launch'> & Partial<Pick<SessionsService, 'exclusive' | 'kimiBlocksChat'>>,
  options: WakeServiceOptions = {},
): WakeService {
  const enterDelayMs = options.enterDelayMs ?? DEFAULT_ENTER_DELAY_MS;
  const pointerTimeoutMs = options.pointerTimeoutMs ?? DEFAULT_POINTER_TIMEOUT_MS;
  const pointerRearmMs = options.pointerRearmMs ?? POINTER_REARM_MS;
  const draftNoticeMs = options.draftNoticeMs ?? DRAFT_NOTICE_MS;
  const resumeFailWindowMs = options.resumeFailWindowMs ?? DEFAULT_RESUME_FAIL_WINDOW_MS;
  /** Семейство провайдера сессии по снимку работ; сессии нет — `null`. */
  const familyOfRef = (ref: SessionRef): ProviderFamily | null => {
    const provider = works.entry(ref.projectPath, ref.workId)?.map.sessions.find((session) => session.id === ref.sessionId)?.provider;
    return provider === undefined ? null : providerFamily(provider);
  };
  const limitGraceMs = options.limitReturn?.graceMs ?? LIMIT_RETURN_GRACE_MS;
  const limitRetryMs = options.limitReturn?.retryMs ?? LIMIT_RETRY_MS;
  const settle = {
    ...(options.settleMs !== undefined ? { settleMs: options.settleMs } : {}),
    ...(options.settleMaxMs !== undefined ? { settleMaxMs: options.settleMaxMs } : {}),
  };

  // Как `silenceThresholdMs` в активности: настройка читается на старте.
  let resumeRate = DEFAULT_CONFIG.resumeRate;
  const limiter = options.limiter ?? new ResumeLimiter(() => resumeRate);
  const limitNoticedAt = new Map<string, number>();
  // Работы, которые будильник уже видел: письма, лежавшие непрочитанными до
  // этого, спящих не поднимают — иначе старт хоста поднял бы всех, кому
  // когда-то писали, без согласия человека (спека 10).
  const knownWorks = new Set<string>();

  const attempts = new Map<string, AttemptState>();
  let isPaused = false;
  let started = false;
  let unsubscribeWorks: (() => void) | undefined;
  let unsubscribeMail: (() => void) | undefined;
  let unsubscribeActivity: (() => void) | undefined;
  let unsubscribeDraft: (() => void) | undefined;
  let unsubscribeHostDraft: (() => void) | undefined;
  let unsubscribeProgramStatus: (() => void) | undefined;
  let unsubscribeExit: (() => void) | undefined;

  function stateFor(key: string): AttemptState {
    let state = attempts.get(key);
    if (state === undefined) {
      state = {
        pointed: new Set(),
        inFlight: false,
        waiting: null,
        typing: undefined,
        timeoutTimer: undefined,
        resuming: false,
        resumedAt: null,
        journalBase: 0,
        resumeLetters: [],
        earlyExit: undefined,
        pointerAfter: null,
        resumeUnavailable: false,
        providerCheck: null,
        budgetDeniedAt: null,
        trustHeld: false,
        queued: null,
        slotTaken: false,
        pasteRetry: undefined,
        settleTimer: undefined,
        pasteRetries: 0,
        choiceRetries: 0,
        limit: undefined,
        returns: 0,
        returnTurn: null,
        failures: 0,
        fresh: false,
        freshRunning: false,
        blockedLocal: false,
        timeouts: 0,
        rearmTimer: undefined,
        pid: null,
        promptIds: [],
        leftover: null,
        unreadAtPointer: null,
        draftSince: null,
        draftNoticedAt: null,
        draftTimer: undefined,
      };
      attempts.set(key, state);
    }
    return state;
  }

  function clearTimers(state: AttemptState): void {
    if (state.typing !== undefined) {
      const typing = state.typing;
      state.typing = undefined;
      typing.cancel();
    }
    if (state.timeoutTimer !== undefined) {
      clearTimeout(state.timeoutTimer);
      state.timeoutTimer = undefined;
    }
    if (state.rearmTimer !== undefined) {
      clearTimeout(state.rearmTimer);
      state.rearmTimer = undefined;
    }
    if (state.draftTimer !== undefined) {
      clearTimeout(state.draftTimer);
      state.draftTimer = undefined;
    }
    if (state.pasteRetry !== undefined) {
      clearTimeout(state.pasteRetry);
      state.pasteRetry = undefined;
    }
    if (state.settleTimer !== undefined) {
      clearTimeout(state.settleTimer);
      state.settleTimer = undefined;
    }
  }

  /**
   * Несрочные письма ждут тишины в комнате (`settling`): событий, которые разбудили бы сессию к сроку, может не быть —
   * пересчёт взводится на срок. Таймер один на сессию, новый срок заменяет старый; он не держит процесс хоста.
   */
  function settleLater(ref: SessionRef, state: AttemptState, retryInMs: number): void {
    if (state.settleTimer !== undefined) clearTimeout(state.settleTimer);
    state.settleTimer = setTimeout(() => {
      state.settleTimer = undefined;
      recompute(ref);
    }, retryInMs + SETTLE_SLACK_MS);
    state.settleTimer.unref();
  }

  /** Пересчёт через короткий срок, но не бесконечно: у Codex ещё нет режима вставки либо идёт смена модели. */
  function retryLater(ref: SessionRef, state: AttemptState, kind: 'paste' | 'choice'): void {
    if (state.pasteRetry !== undefined) return;
    if (kind === 'paste') {
      if (state.pasteRetries >= PASTE_MODE_RETRIES) return;
      state.pasteRetries += 1;
    } else {
      if (state.choiceRetries >= CHOICE_RETRIES) return;
      state.choiceRetries += 1;
    }
    state.pasteRetry = setTimeout(() => {
      state.pasteRetry = undefined;
      recompute(ref);
    }, PASTE_MODE_RETRY_MS);
  }

  /** Идёт смена модели или effort, открыт ползунок `/effort` (общая проверка с `pty.send`) или сжатие держит сессию. */
  const choiceNow = (ref: SessionRef): boolean =>
    options.compacting?.(ref) === true ||
    choiceInProgress(ref, { pty, switching: (target) => sessions.exclusive?.held(target) === true });

  /**
   * Журнал задержек доставки письма (спека диагностики хоста, A4): сколько прошло с отправки самого нового письма
   * и сколько заняла сама доставка. Только длины и идентификаторы — текста письма в записи нет.
   */
  function logDelivery(
    ref: SessionRef,
    action: { letterIds: readonly string[] } & DeliveryTrace,
    mode: 'pointer' | 'resume',
    startedAt: number,
    outcome: string,
  ): void {
    try {
      host.log.info('письмо доставлено', {
        op: 'mail.deliver',
        ref,
        roomId: action.roomId,
        letters: action.letterIds.length,
        sinceSentMs: sinceSentMs(action.newestAt),
        mode,
        ms: Math.round(performance.now() - startedAt),
        outcome,
      });
    } catch {
      // Журнал синхронный и при ENOSPC/EACCES бросает: диагностика не должна ломать доставку письма.
    }
  }

  function notice(kind: NoticeKind, ref: SessionRef, text: string): void {
    // И в лог: уведомление видит только открытое окно, а разбирать «сессия не ответила» приходится позже.
    host.log.info('будильник: уведомление', { kind, ref });
    host.broadcast('host.notice', { kind, ref, text, at: new Date().toISOString() });
  }

  /**
   * Причина, по которой письма сессии ещё не забраны, — окну (`LiveMetrics.mailWaiting`: комната пишет её
   * рядом с «not picked up yet») и в лог хоста, раз на причину: черновик и попытка живут только в памяти
   * хоста, и без следа «сессия не отвечает в комнате» по файлам работы не разобрать. Зовётся последним
   * делом пересчёта: рассылка активности возвращается сюда же вложенным пересчётом.
   */
  function publishWaiting(ref: SessionRef, state: AttemptState, reason: MailWait | null): void {
    if (reason === state.waiting) return;
    state.waiting = reason;
    if (reason !== null && LOGGED_REASONS.has(reason)) {
      host.log.info('будильник: письма ждут', { ref, reason });
    }
    activity.mailWaiting(ref, reason);
  }

  /**
   * Непрочитанное сессии. Пересчёт зовётся на каждое изменение работ для каждой сессии каждой работы, поэтому карту
   * берём ту, что хост уже держит (`entry.map`): из базы при числе работ больше кэша карт каждый проход грузил бы их заново
   * (спека хранилища 6.2). Живые правила идут по этой карте, письма из базы нужны только в таблицах (задача 7).
   */
  const unreadOf = (entry: WorkEntry, sessionId: string): Message[] =>
    unreadLetters(entry.projectPath, entry.map.work.id, sessionId, { map: entry.map }).filter(
      (message) => !wakesNobody(message, entry.map.rooms),
    );

  /** Есть ли непрочитанное: счёт без копий писем, карта снимка — по тем же причинам, что у `unreadOf` (спека хранилища 6.2). */
  const hasUnread = (entry: WorkEntry, sessionId: string): boolean =>
    entry.map.rooms.some((room) => room.mode === 'autonomous' || room.retiredSeq !== undefined)
      ? unreadOf(entry, sessionId).length > 0
      : unreadCount(entry.projectPath, entry.map.work.id, sessionId, { map: entry.map }).total > 0;

  /** Письма, непрочитанные сейчас, считаются уже указанными: будить ими некого. */
  function markUnreadPointed(ref: SessionRef, state: AttemptState, allowPlanRestart = false): void {
    const entry = works.entry(ref.projectPath, ref.workId);
    if (entry === undefined) return;
    for (const message of unreadOf(entry, ref.sessionId)) {
      if (!allowPlanRestart || !resumablePlanLetter(entry.map, message, ref.sessionId, (id) => letterById(entry.projectPath, entry.map.work.id, id))) {
        state.pointed.add(message.id);
      }
    }
  }

  /**
   * Хост усыпляет сессию (отметка `autoSleepPending`) или уже усыпил (`autoSleep`): спека сна агентов 4.1. Смотрим карту в базе,
   * а не снимок службы работ: снимок отстаёт от записи на окно сбора, а процесс останавливают сразу за отметкой. Карта не
   * прочиталась (работу сняли) — не усыпляет: остальное решит прежнее правило.
   */
  function hostSleeps(ref: SessionRef): boolean {
    try {
      return viewMap(ref.projectPath, ref.workId, (map) => {
        const session = map.sessions.find((candidate) => candidate.id === ref.sessionId);
        return session !== undefined && (session.autoSleepPending != null || session.autoSleep != null);
      });
    } catch {
      return false;
    }
  }

  /**
   * Первая встреча с работой: её непрочитанные у неживых считаются указанными.
   * Зовётся из самого пересчёта, а не только из подписки на работы: активность
   * узнаёт о новой работе раньше будильника и зовёт пересчёт первой. Кроме усыплённых хостом (`autoSleep`):
   * их письма ждали подъёма, а не остановил их человек, — после перезапуска хоста они поднимают сессию (спека сна агентов 4.1).
   */
  function ensureKnown(entry: WorkEntry): void {
    const wk = workKeyOf(entry.projectPath, entry.map.work.id);
    if (knownWorks.has(wk)) return;
    knownWorks.add(wk);
    for (const session of entry.map.sessions) {
      const ref = { projectPath: entry.projectPath, workId: entry.map.work.id, sessionId: session.id };
      if (pty.get(ref) === undefined && session.autoSleep == null) markUnreadPointed(ref, stateFor(refKey(ref)), true);
      // Хост перезапущен, а сессия заблокирована с прошлого раза: одна свежая попытка; её сбой — второй подряд.
      if (session.wakeBlocked != null) {
        const state = stateFor(refKey(ref));
        state.fresh = true;
        state.failures = WAKE_BLOCK_AFTER - 1;
      }
    }
  }

  /** Лимит подъёмов исчерпан — письма ждут, человеку уведомление раз в час. */
  function limitNotice(ref: SessionRef, reason: HostText = hostText('resumeHourlyLimit')): void {
    const key = refKey(ref);
    const at = Date.now();
    const last = limitNoticedAt.get(key);
    if (last !== undefined && at - last < LIMIT_NOTICE_EVERY_MS) return;
    limitNoticedAt.set(key, at);
    notice('resume-limit', ref, hostText('resumeLimit', { session: sessionTag(ref.sessionId), reason: reason.in(host.locale?.()) }).in(host.locale?.()));
  }

  /**
   * Подъём не удался: каждому отправителю ожидавших писем — системное письмо,
   * человеку — уведомление (спека 10). Письма считаются указанными: иначе тот
   * же сбой повторялся бы на каждом изменении карты до конца лимита.
   */
  async function resumeFailed(
    ref: SessionRef,
    state: AttemptState,
    letterIds: readonly string[],
    reason: string,
  ): Promise<void> {
    for (const id of letterIds) state.pointed.add(id);
    state.failures += 1;
    if (state.failures >= WAKE_BLOCK_AFTER) {
      await enterBlocked(ref, state, reason);
      return;
    }
    const text = hostText('resumeFailed', { session: sessionTag(ref.sessionId), reason });
    const ids = new Set(letterIds);
    try {
      // Только письма: отправители ожидавших писем читаются запросом, карта целиком не разбирается (спека хранилища 6.2).
      await writeLettersAsync(ref.projectPath, ref.workId, (letters, map) => {
        const senders = new Set(letters.query({ ids: [...ids], limit: ids.size }).map((message) => message.from));
        // Человек узнаёт из уведомления, системе писать незачем, себе — тоже.
        senders.delete(HUMAN);
        senders.delete(SYSTEM);
        senders.delete(PARLEY);
        senders.delete(ref.sessionId);
        for (const sender of senders) {
          if (!map.sessions.some((session) => session.id === sender)) continue;
          letters.add({ roomId: null, from: SYSTEM, to: [sender], text: text.english, kind: 'note' });
        }
      });
    } catch (error) {
      host.log.error('письмо о сбое подъёма не записалось', { ref, error: String(error) });
    }
    notice('resume-failed', ref, text.in(host.locale?.()));
  }

  /**
   * Вход в wake-blocked (решение 3): одна запись карты ставит `session.wakeBlocked` и пишет письма `parley` живым ведущим
   * открытых комнат сессии и отправителям её непрочитанных писем, затем — одно уведомление. Поле уже стоит (второй вход,
   * сбой свежей попытки после перезапуска хоста) — выход без писем и без уведомления: проверка внутри записи, под замком карты.
   * Запись не удалась — состояние держится в памяти (`blockedLocal`), будильник сессию больше не поднимает.
   */
  async function enterBlocked(ref: SessionRef, state: AttemptState, reason: string): Promise<void> {
    const oneLine = reason.replace(/\s+/g, ' ').trim();
    const shown = oneLine.length > WAKE_BLOCK_REASON_MAX ? `${oneLine.slice(0, WAKE_BLOCK_REASON_MAX)}...` : oneLine;
    // Сбой свежей попытки после перезапуска хоста: поле возвращается в карту, а письма и уведомление не повторяются.
    const quiet = state.freshRunning;
    state.freshRunning = false;
    let entered = false;
    try {
      await updateMap(ref.projectPath, ref.workId, (map, letters) => {
        entered = false;
        const session = map.sessions.find((candidate) => candidate.id === ref.sessionId);
        if (session === undefined || session.wakeBlocked != null) return;
        const at = new Date().toISOString();
        session.wakeBlocked = { since: at, reason: shown };
        if (quiet) return;
        entered = true;
        // Получатели, как у `notifyWaiting` в sessions-service: ведущий комнаты получает письмо в ней, отправитель — в общей
        // комнате или прямое; без самой сессии, закрытых и не-сессий (человек, система, `parley`).
        const rooms = map.rooms.filter((room) => room.members.includes(ref.sessionId) && !isRoomArchived(room));
        const to = new Map<string, string | null>();
        for (const room of rooms) {
          const lead = liveLead(map, room);
          if (lead !== null && !to.has(lead)) to.set(lead, room.id);
        }
        const senders = new Set<string>();
        for (const message of letters.unreadFor(ref.sessionId)) {
          if (message.deleted === true) continue;
          senders.add(message.from);
          if (to.has(message.from)) continue;
          to.set(message.from, message.roomId !== null && rooms.some((room) => room.id === message.roomId) ? message.roomId : null);
        }
        to.delete(ref.sessionId);
        const mention = sessionMention(ref.sessionId);
        for (const [id, roomId] of to) {
          if (!map.sessions.some((candidate) => candidate.id === id && candidate.lifecycle !== 'closed')) continue;
          const text = senders.has(id)
            ? `${mention} cannot be woken (${shown}); your message is held.`
            : `${mention} cannot be woken (${shown}); messages to it are held.`;
          if (roomId !== null) parleyNote(map, letters, roomId, id, text, at);
          else letters.add({ roomId: null, from: PARLEY, to: [id], text, kind: 'note', at });
        }
      });
    } catch (error) {
      host.log.error('wake-blocked не записался в карту', { ref, error: String(error) });
      state.blockedLocal = true;
      entered = !quiet;
    }
    if (entered) {
      // Окно показывает не текст хоста, а свою фразу по виду: спящей — «не поднялась», живой — «указатель без хода».
      notice(
        pty.get(ref) === undefined ? 'resume-failed' : 'pointer-timeout',
        ref,
        `${sessionTag(ref.sessionId)} cannot be woken (${shown}); messages to it are held. Resume it by hand or continue it on another provider.`,
      );
    }
  }

  /** Возвращает слот часа, если под этот подъём он был взят: подъёма не было, и час не должен платить за него. */
  function releaseSlot(ref: SessionRef, state: AttemptState): void {
    if (!state.slotTaken) return;
    state.slotTaken = false;
    limiter.release(ref);
  }

  /**
   * Поднимает спящую: указатель последним аргументом, если провайдер его
   * принимает (`{prompt}` в `resumeArgs`), иначе — без промпта и с печатью
   * указателя после первого простоя нового процесса. Terminal-only Grok получает сами письма
   * в argv: после успешного запуска они прочитаны без ожидания хуков ACP.
   */
  async function resumeSession(
    ref: SessionRef,
    session: WorkSession,
    state: AttemptState,
    action: { text: string; letterIds: string[]; letters: Message[]; launchClass: 'human' | 'mail' } & DeliveryTrace,
  ): Promise<void> {
    state.resuming = true;
    // Свежая попытка после перезапуска хоста тратится на этот подъём; если подъёма не вышло (нечем, удержан, бюджет), она возвращается.
    const wasFresh = state.fresh;
    state.fresh = false;
    state.freshRunning = wasFresh;
    let failed = false;
    try {
      const registry = await loadProviders();
      const template = registry[session.provider]?.runner.resumeArgs;
      // Новый агент после замены ещё не стартовал (спека замены агента, 5.3 шаг 9): письмо поднимает его — `launch`
      // сессий сам переведёт подъём в запуск с пакетом передачи, указатель уйдёт после первого простоя.
      const awaiting = (session.previousAgents?.length ?? 0) > 0 && session.providerSessionId === null;
      // Без id у провайдера core запустил бы новый процесс по брифу, а не `resume`.
      if ((template === undefined && session.provider !== 'grok') || (session.providerSessionId === null && !awaiting)) {
        state.resumeUnavailable = true;
        state.fresh = wasFresh;
        state.freshRunning = false;
        // Подъёма не будет — слот часа, взятый под него, не потрачен.
        releaseSlot(ref, state);
        // Окно уже видит «resuming»: пересчёт покажет, что письма ждут (`sleeping`). `resuming` снимается до него, иначе
        // пересчёт снова записал бы «resuming».
        state.resuming = false;
        recompute(ref);
        return;
      }
      const withPrompt = (session.provider === 'grok' || template?.includes('{prompt}') === true) && !awaiting;

      state.journalBase = await journalLength(ref, familyOfRef(ref));
      state.resumeLetters = [...action.letterIds];
      state.resumedAt = Date.now();
      if (withPrompt) {
        for (const id of action.letterIds) state.pointed.add(id);
        // На новом процессе указанными остаются только письма подъёма: остальные получат указатель после первого хука.
        state.promptIds = [...action.letterIds];
      } else if (!byFamily(session.provider, { claude: false, codex: false, qwen: true, opencode: false, neutral: false })) state.pointerAfter = state.resumedAt;
      // Qwen has no `{prompt}` and fires no `idle_prompt` before a turn, so "after the first idle" would never come: its
      // readiness (OSC 7501 idle + Parley MCP connected, `hookedSince`) already holds the pointer until it can be typed.

      const terminalPrompt = withPrompt && session.provider === 'grok' && options.grokTerminalOnly?.(ref) === true;
      const prompt = terminalPrompt
        ? 'Parley messages delivered with this launch (full contents below; marked read after startup):\n' + JSON.stringify({ messages: action.letters })
        : action.text;
      const launchStartedAt = performance.now();
      let outcome: Awaited<ReturnType<SessionsService['launch']>>;
      const choice = { by: 'wake', launchClass: action.launchClass };
      try {
        outcome = await sessions.launch(ref, 'resume', withPrompt ? { ...choice, prompt } : choice);
      } catch (error) {
        logDelivery(ref, action, 'resume', launchStartedAt, 'failed');
        throw error;
      }
      if (outcome === 'held' || outcome === 'queued') {
        // Запуск не начался и не сорвался: `held` — Codex ждёт согласия человека на папку, `queued` — потолок машины или
        // давление памяти держат его в очереди (спека сна агентов 4.2). Процесса нет, слот часа не потрачен, письма не
        // прочитаны, а сбоя нет — ни письма отправителям, ни уведомления. Как отказ бюджета, но ожидание снимает не срок:
        // согласие либо очередь, позвавшая `retry`.
        logDelivery(ref, action, 'resume', launchStartedAt, outcome);
        state.earlyExit = undefined;
        state.resumedAt = null;
        state.pointerAfter = null;
        state.promptIds = [];
        releaseSlot(ref, state);
        for (const id of action.letterIds) state.pointed.delete(id);
        state.fresh = wasFresh;
        state.freshRunning = false;
        if (outcome === 'held') state.trustHeld = true;
        else state.queued = action.launchClass;
        // `resuming` снимается до публикации: вложенный пересчёт, который она вызывает, иначе записал бы «resuming».
        state.resuming = false;
        publishWaiting(ref, state, outcome === 'held' ? 'folder-trust' : 'queued');
        return;
      }
      if (outcome === 'started' && terminalPrompt && pty.get(ref) !== undefined) {
        await writeLettersAsync(ref.projectPath, ref.workId, letters => {
          letters.markRead(ref.sessionId, action.letterIds, new Date().toISOString());
        });
        state.promptIds = [];
        state.resumedAt = null;
        state.earlyExit = undefined;
        state.failures = 0;
        state.freshRunning = false;
        recompute(ref);
      }
      logDelivery(ref, action, 'resume', launchStartedAt, 'launched');
      const earlyExit = state.earlyExit;
      state.earlyExit = undefined;
      if (earlyExit !== undefined) void earlyExit();
    } catch (error) {
      state.earlyExit = undefined;
      state.resumedAt = null;
      state.pointerAfter = null;
      state.promptIds = [];
      if (isResourceDenial(error)) {
        // Бюджет работы отказал до запуска: процесса нет, слот не получен. Это не сбой подъёма — письма остаются
        // непрочитанными и ждут, а счёт часа возвращается, чтобы отказ не расходовал его впустую.
        releaseSlot(ref, state);
        for (const id of action.letterIds) state.pointed.delete(id);
        state.fresh = wasFresh;
        state.freshRunning = false;
        state.budgetDeniedAt = Date.now();
        limitNotice(ref, hostText('resumeBudgetExhausted', { detail: (error as Error).message }));
        publishWaiting(ref, state, 'resume-limit');
      } else {
        failed = true;
        await resumeFailed(ref, state, action.letterIds, (error as Error).message);
      }
    } finally {
      state.resuming = false;
    }
    // Сбой подъёма: ожидание «resuming» осталось с начала попытки, а карта могла не измениться (у свежей попытки после
    // перезапуска хоста `wakeBlocked` уже записан) — без пересчёта окно так и показало бы «resuming».
    if (failed) recompute(ref);
  }

  /** Процесс поднятой сессии вышел в срок сбоя: ни одного нового хука — не ожил. */
  async function checkEarlyExit(
    ref: SessionRef,
    state: AttemptState,
    exitCode: number,
    base: number,
    letterIds: readonly string[],
  ): Promise<void> {
    if ((await journalLength(ref, familyOfRef(ref))) > base) return;
    await resumeFailed(ref, state, letterIds, `the process exited with code ${exitCode} before starting work`);
    // Как в конце неудачного `resumeSession`: `resuming` уже снят, а карта могла не измениться.
    recompute(ref);
  }

  /**
   * The deferred first message (`deferFirst`, Qwen's brief): the same guards as a pointer — the process is ready (a hook
   * of this process reached the fold: for Qwen that is its readiness), the agent is at its prompt with nothing to ask,
   * no dialog in its terminal, no draft of the human or ours, nothing of ours in flight and no model change runs. Then it is taken out of the state and typed once; whatever the outcome, it is not typed again.
   */
  function deliverDeferred(
    ref: SessionRef,
    state: AttemptState,
    handle: PtyHandle,
    live: SessionActivity | undefined,
    mode: InputMode,
    letters: boolean,
  ): void {
    const wait = (reason: MailWait): void => publishWaiting(ref, state, letters ? reason : null);
    if (mode === 'kimi' ? options.kimiReady?.(ref) !== true : !hookedSince(live, handle.startedAt)) return wait('no-hooks');
    if (live === undefined || live.need != null || live.activity === 'blocked') return wait('stuck');
    if (mode === 'qwen' && activity.qwenBlocked(ref)) return wait('busy');
    if (live.activity !== 'idle' && live.activity !== 'unseen') return wait('busy');
    if (handle.hasDraft() || state.leftover !== null) return wait('draft');
    if (state.inFlight || state.typing !== undefined) return wait('in-flight');
    if ((mode === 'codex' || mode === 'kimi') && !handle.bracketedPaste()) {
      retryLater(ref, state, 'paste');
      return wait('busy');
    }
    if (choiceNow(ref)) {
      retryLater(ref, state, 'choice');
      return wait('busy');
    }
    const text = state.deferred?.text ?? '';
    state.deferred = undefined;
    beginAttempt(ref, state, { text, letterIds: [], multiline: true, newestAt: null, roomId: null }, mode);
    host.log.info('будильник: первое сообщение напечатано', { ref, chars: text.length });
    wait('in-flight');
  }

  /**
   * Qwen pointer whose Enter was deferred because a new turn started during the pause before it (`leftover.enter`): the
   * text is still in the field. Once that turn is over and nothing else holds the session, the host presses Enter on it —
   * the letters stay pointed, no second pointer is typed. Input of the human on top of it makes it theirs: an ordinary
   * leftover, no Enter of ours.
   */
  function submitLeftover(
    ref: SessionRef,
    state: AttemptState,
    handle: PtyHandle,
    live: SessionActivity | undefined,
    entry: WorkEntry,
  ): void {
    const leftover = state.leftover!;
    const wait = (reason: MailWait): void => publishWaiting(ref, state, reason);
    if (handle.hasDraft()) {
      delete leftover.enter;
      return wait('draft');
    }
    if (isPaused) return wait('paused');
    if (state.inFlight || state.typing !== undefined) return wait('in-flight');
    if (live === undefined || live.need != null || live.activity === 'blocked' || activity.qwenBlocked(ref)) return wait('stuck');
    if (live.activity !== 'idle' && live.activity !== 'unseen') return wait('busy');
    if (choiceNow(ref)) {
      retryLater(ref, state, 'choice');
      return wait('busy');
    }
    const ids = leftover.ids.filter((id) => unreadOf(entry, ref.sessionId).some((letter) => letter.id === id));
    state.leftover = null;
    beginAttempt(ref, state, { text: '', letterIds: ids, ...traceOf(unreadOf(entry, ref.sessionId), ids) }, 'qwen');
    host.log.info('будильник: отложенный Enter указателя Qwen', { ref, letters: ids.length });
    wait('in-flight');
  }

  /**
   * OpenCode: did the turn of an API delivery already happen? A turn began while the POST was in flight, is running now, or
   * ended after the delivery started. The bridge may journal a short turn in one piece, so no `working` is ever observed and
   * only `turnEndedAt` shows it (the end of an earlier turn is older than the start, less a small clock slack).
   */
  function apiTurnHappened(state: AttemptState, live: SessionActivity | undefined): boolean {
    if (state.apiDelivery !== true || state.apiAccepted !== true) return false;
    if (state.apiTurnSeen === true) return true;
    if (live?.activity === 'working' && !live.heldByBackground) return true;
    return live?.turnEndedAt != null && Date.parse(live.turnEndedAt) >= (state.apiStartedAt ?? 0) - 50;
  }

  /**
   * Печатает текст указателя и заводит оба таймера попытки: Enter и предохранитель. Codex — своим
   * порядком: вставка в маркерах bracketed paste, пауза десятки миллисекунд и Enter у приглашения.
   * Если за паузу начался ход или письма прочитаны, указатель отзывается, а не уходит в очередь Tab.
   */
  const tuiReady = (mode: InputMode, ref: SessionRef, draft: boolean, purpose?: 'inbox'): boolean =>
    (mode === 'kimi' ? options.kimiReady : options.grokReady)?.(ref, draft, purpose) === true;

  function beginAttempt(
    ref: SessionRef,
    state: AttemptState,
    action: { text: string; letterIds: string[]; queue?: true; multiline?: true } & DeliveryTrace,
    mode: InputMode = 'plain',
  ): void {
    const codex = mode === 'codex';
    // Печать и Enter — общая механика с pty.send (кусок 5.1): Enter через паузу тому же
    // pid, отмена по вводу человека. Черновиком хоста свой указатель не помечается —
    // правила будильника (спека 7.3) прежние.
    // Перед Enter — снова `blocked`: запрос разрешения мог появиться за паузу (fix-final-b).
    const startedAt = performance.now();
    let withdrawn = false;
    // Qwen: a new turn started during the pause before Enter (a hook of input submitted just before the pointer).
    let turnStarted = false;
    const typeNow = (text: string): Attempt => typeAndSubmit(
      { pty, enterDelayMs },
      ref,
      // Одна логическая строка (очистка в typeAndSubmit): свой указатель можно безопасно убрать Ctrl+U перед Enter.
      // Typed into Qwen, a Tab could accept a completion: it becomes spaces.
      mode === 'qwen' ? text.replace(/\t/g, '  ') : text,
      true,
      {
        // Qwen: typed text, then `\r` after the pause (observed on qwen 0.27.2); a brief keeps its paragraphs.
        wrap: codex ? 'codex' : judged(mode) ? 'paste' : 'plain',
        ...(mode === 'kimi' ? { delayMs: KIMI_ENTER_DELAY_MS, hostDraft: true } : {}),
        ...(mode === 'grok-tui' ? { delayMs: GROK_ENTER_DELAY_MS, hostDraft: true } : {}),
        ...(action.multiline === true ? { multiline: true } : {}),
        // Смена модели или ползунок могли открыться за паузу: Enter в ползунке сохранил бы уровень умолчанием.
        beforeEnter: () => {
          if (judged(mode)) return !choiceNow(ref) && tuiReady(mode, ref, true, action.letterIds.length ? 'inbox' : undefined);
          const live = activity.get(ref)?.activity;
          if (live?.activity === 'blocked' || choiceNow(ref)) return false;
          // Qwen's terminal reports a dialog (OSC 7501 `blocked`) before any hook: Enter would answer it.
          if (mode === 'qwen' && activity.qwenBlocked(ref)) return false;
          // Qwen in a new turn: Enter now would submit the pointer into it. It waits for the turn to end instead.
          if (mode === 'qwen' && live?.activity === 'working' && !live.heldByBackground) {
            turnStarted = true;
            return false;
          }
          if (codex) {
            const entry = works.entry(ref.projectPath, ref.workId);
            const busy = live?.activity === 'working' && !live.heldByBackground;
            // Возврат после лимита нужен и без писем; обычный указатель — только пока его письма не прочитаны.
            const read = state.returnTurn !== 'pending' &&
              (entry === undefined || !unreadOf(entry, ref.sessionId).some((letter) => action.letterIds.includes(letter.id)));
            withdrawn = busy || read;
          }
          return !withdrawn;
        },
        ...(codex
          ? {
              delayMs: CODEX_SUBMIT_DELAY_MS,
            }
          : {}),
      },
    );
    // OpenCode: through the server API; the terminal only when the API definitely did not take the prompt (O7).
    // `viaApi` exists on an API delivery only (`sendOpencodePrompt`).
    const typing: Attempt & { viaApi?: () => boolean } = mode === 'opencode'
      ? sendOpencodePrompt(
          {
            server: (target) => options.opencodeServer?.(target),
            sessionId: (target) => works.entry(target.projectPath, target.workId)?.map.sessions.find((candidate) => candidate.id === target.sessionId)?.providerSessionId ?? null,
            log: host.log,
            ...(options.opencodeFetch === undefined ? {} : { fetchImpl: options.opencodeFetch }),
            ...(options.opencodeTimeoutMs === undefined ? {} : { timeoutMs: options.opencodeTimeoutMs }),
          },
          ref,
          action.text,
          typeNow,
        )
      : mode === 'grok'
        ? (() => {
          let cancelled = false;
          const pid = pty.get(ref)?.pid;
          return {
            cancel: () => { cancelled = true; },
            viaApi: () => true,
            done: Promise.resolve().then((): AttemptOutcome => {
              if (cancelled) return 'cancelled';
              if (pid === undefined || pty.get(ref)?.pid !== pid) return 'restarted';
              if (choiceNow(ref)) return 'blocked';
              return options.grokSubmit?.(ref, action.text) === 'submitted' ? 'submitted' : 'blocked';
            }),
          };
        })()
        : typeNow(action.text);
    state.typing = typing;
    // The safety timer came due while this API attempt was still unresolved.
    let apiTimerDue = false;
    state.apiDelivery = mode === 'opencode' || mode === 'grok';
    state.apiTurnSeen = false;
    state.apiAccepted = false;
    state.apiStartedAt = Date.now();
    for (const id of action.letterIds) state.pointed.add(id);
    // Сколько писем ждало в момент печати: если за ход их станет меньше, а остаток так и лежит указанным — это брошенное чтение страниц.
    const waiting = works.entry(ref.projectPath, ref.workId);
    state.unreadAtPointer = waiting === undefined ? null : unreadOf(waiting, ref.sessionId).filter((message) => message.deleted !== true).length;

    // Указатель в очереди занятого агента хода не начинает — начнёт его сам Codex, когда дойдёт очередь,
    // и ждать «ход после указателя» нечего: `inFlight` и предохранитель были бы ложной тревогой.
    if (action.queue !== true) {
      state.inFlight = true;

      // Предохранитель считает с момента печати, а не с Enter: без хуков (или без
      // самого Enter, если его отменил ввод человека) хост иначе ждал бы хода
      // вечно — сигнала «письмо доставлено» без него не бывает вовсе.
      state.timeoutTimer = setTimeout(() => {
        state.timeoutTimer = undefined;
        // An OpenCode API attempt still unresolved (an ambiguous POST, its inbox and message checks, a retry can outlast the
        // timer): its outcome decides, not the clock. No notice and no rearm until it resolves (`apiTimerDue` below).
        if (state.apiDelivery === true && state.typing === typing) {
          apiTimerDue = true;
          return;
        }
        pointerTimedOut();
      }, pointerTimeoutMs);
    }

    /** The safety timer's verdict: the turn of an answered API delivery settles it; otherwise the pointer is lost. */
    function pointerTimedOut(): void {
        // An API delivery whose turn already ran (its end may be the only trace) is answered, not lost.
        if (apiTurnHappened(state, activity.get(ref)?.activity)) {
          clearTimers(state);
          state.inFlight = false;
          state.timeouts = 0;
          recompute(ref);
          return;
        }
        // Попытка признана пропавшей — Enter, если ещё не ушёл, теперь не нужен:
        // ход всё равно не будет замечен.
        clearTimers(state);
        state.inFlight = false;
        abandonReturn(state);
        notice('pointer-timeout', ref, hostText('pointerTimeout', { sessionId: ref.sessionId }).in(host.locale?.()));
        // Таймаут бывает только после записанного Enter: поле пусто, и указатель можно набрать снова — через паузу.
        state.timeouts += 1;
        const rearmMs = pointerRearmMs[state.timeouts - 1];
        if (rearmMs !== undefined) {
          state.rearmTimer = setTimeout(() => {
            state.rearmTimer = undefined;
            for (const id of action.letterIds) state.pointed.delete(id);
            recompute(ref);
          }, rearmMs);
          // Таймер повтора не держит процесс хоста на выходе.
          state.rearmTimer.unref();
        } else {
          void enterBlocked(ref, state, hostText('noTurnAfterPointers', { count: pointerRearmMs.length + 1 }).in(host.locale?.()));
        }
    }

    void typing.done.then((outcome) => {
      // В журнал — любой исход, и у сменённой или отменённой попытки: по нему видно, сколько указатель пролежал.
      logDelivery(ref, action, 'pointer', startedAt, outcome);
      // Попытку уже сменили или отменили — её исход ничего не решает.
      if (state.typing !== typing) return;
      state.typing = undefined;
      if (state.apiDelivery === true) {
        if (outcome === 'submitted' && typing.viaApi?.() === true) {
          state.apiAccepted = true;
          // A Grok runtime reserves the entire accepted turn synchronously. Never retry that pointer if delivery is ambiguous.
          if (mode === 'grok') state.apiTurnSeen = true;
        }
        // The typed fallback is an ordinary typed attempt from here on: its turn is found by the usual `working` rule.
        else if (outcome === 'submitted') state.apiDelivery = false;
      }
      // The safety timer ran out while the API attempt was unresolved: decide now, once.
      if (apiTimerDue && state.inFlight) {
        apiTimerDue = false;
        if (state.apiDelivery === true) {
          // Accepted just now and no turn yet: the turn cannot have been journaled at this instant. Like the typed fallback
          // below, the prompt gets its own safety window from the acceptance; a turn inside it settles it (the activity
          // listener, `typing` is clear now), none — the usual verdict once.
          if (state.apiAccepted === true && !apiTurnHappened(state, activity.get(ref)?.activity)) {
            state.timeoutTimer = setTimeout(() => {
              state.timeoutTimer = undefined;
              pointerTimedOut();
            }, pointerTimeoutMs);
            return;
          }
          // A turn of the accepted prompt already seen settles it; an unconfirmed one (cancelled) times out and is rearmed.
          pointerTimedOut();
          return;
        }
        // Typed fallback: the text reached the terminal only now, so its own safety window starts now.
        if (outcome === 'submitted') {
          state.timeoutTimer = setTimeout(() => {
            state.timeoutTimer = undefined;
            pointerTimedOut();
          }, pointerTimeoutMs);
        }
      }
      // OpenCode: the API took the prompt and its turn already began (and may have ended) before the answer came back. The
      // `working` event was seen while `typing` was set, so the check above skipped it; settle it here, not by the timer.
      if (state.apiDelivery === true && state.apiAccepted === true && state.inFlight) {
        if (apiTurnHappened(state, activity.get(ref)?.activity)) {
          clearTimers(state);
          state.inFlight = false;
          state.timeouts = 0;
          recompute(ref);
          return;
        }
      }
      if (mode === 'grok' && outcome === 'blocked') {
        // Nothing was submitted, so leave no terminal draft or accepted pointer behind.
        clearTimers(state);
        state.inFlight = false;
        for (const id of action.letterIds) state.pointed.delete(id);
        abandonReturn(state);
        retryLater(ref, state, 'choice');
        return;
      }
      if (outcome === 'input') {
        // Человек уже печатает своё — Enter чужого текста испортил бы его строку.
        // Текст указателя остаётся в поле ввода, письма — в `pointed`: повторно
        // не набираем, следующий подъём — только на новое письмо.
        clearTimers(state);
        state.inFlight = false;
        abandonReturn(state);
        leaveText(ref, state, action.letterIds, true);
        notice('pointer-cancelled', ref, hostText('pointerCancelled', { sessionId: ref.sessionId }).in(host.locale?.()));
      } else if (outcome === 'blocked') {
        if (turnStarted) {
          // The pointer stays in the field and its letters pointed; after that turn the host presses Enter once.
          clearTimers(state);
          state.inFlight = false;
          abandonReturn(state);
          leaveText(ref, state, action.letterIds, false);
          if (state.leftover !== null) state.leftover.enter = true;
          host.log.info('будильник: Enter указателя Qwen отложен — начался ход', { ref });
          return;
        }
        if (withdrawn) {
          // typeAndSubmit уже проверил pid и отсутствие ввода человека. Убираем только собственную вставку.
          try {
            pty.write(ref, '\x15');
          } catch (error) {
            host.log.error('Указатель Codex не удалось убрать', { ref, error: String(error) });
            return;
          }
          clearTimers(state);
          state.inFlight = false;
          for (const id of action.letterIds) state.pointed.delete(id);
          abandonReturn(state);
          recompute(ref);
          return;
        }
        // Агент показал диалог за паузу перед Enter: отвечать на него нельзя (рамка 15.1).
        // Указатель остаётся в поле ввода, письма — в `pointed`, как при вводе человека.
        clearTimers(state);
        state.inFlight = false;
        abandonReturn(state);
        // Диалог идущего хода поле не отправляет: письма свободны, когда после простоя начнётся ход (Enter человека).
        const nowKind = activity.get(ref)?.activity.activity;
        leaveText(ref, state, action.letterIds, nowKind === 'idle' || nowKind === 'unseen');
        notice(
          'pointer-cancelled',
          ref,
          choiceNow(ref)
            ? hostText('pointerModelChange', { sessionId: ref.sessionId }).in(host.locale?.())
            : hostText('pointerAnswerWaiting', { sessionId: ref.sessionId }).in(host.locale?.()),
        );
      }
    }, (error: unknown) => {
      // Enter указателя не записался (PTY умер в окне ожидания). Сессию дальше ведёт
      // предохранитель указателя и выход процесса — здесь только след в логе.
      if (state.typing === typing) state.typing = undefined;
      host.log.error('Enter указателя не записался', { ref, error: String(error) });
    });
  }

  /** Возврат не дошёл до хода (указатель пропал, человек начал печатать, диалог): хода «по нашей просьбе» ждать нечего. */
  function abandonReturn(state: AttemptState): void {
    if (state.returnTurn === 'pending') state.returnTurn = null;
  }

  /** Наш текст остался в поле ввода процесса: пока он там, указатель не печатается (`leftover`). Процесса уже нет — оставлять нечего. */
  function leaveText(ref: SessionRef, state: AttemptState, ids: readonly string[], idleSeen: boolean): void {
    const handle = pty.get(ref);
    state.leftover = handle === undefined ? null : { pid: handle.pid, ids: [...ids], idleSeen };
  }

  /** Живая сессия в wake-blocked ответила — начался ход: поле снимается, письма, ждавшие снятия, получат указатель. */
  function releaseLiveBlock(ref: SessionRef, state: AttemptState): void {
    if (pty.get(ref) === undefined) return;
    const entry = works.entry(ref.projectPath, ref.workId);
    if (entry?.map.sessions.find((candidate) => candidate.id === ref.sessionId)?.wakeBlocked == null) return;
    state.failures = 0;
    if (entry !== undefined) for (const message of unreadOf(entry, ref.sessionId)) state.pointed.delete(message.id);
    void updateMap(ref.projectPath, ref.workId, (map) => {
      const session = map.sessions.find((candidate) => candidate.id === ref.sessionId);
      if (session !== undefined) delete session.wakeBlocked;
    }).catch((error: unknown) => {
      host.log.error('wake-blocked не снялся в карте', { ref, error: String(error) });
    });
  }

  /**
   * Брошенное чтение страниц: ход кончился, непрочитанное есть, всё оно указано, а за ход сессия прочла хотя бы одно письмо
   * (непрочитанных меньше, чем при печати указателя) — остаток один раз выходит из `pointed`, и обычный проход печатает один
   * указатель на весь остаток. Сессия, не прочитавшая ничего, повтора не получает: проигнорированный указатель не повторяется.
   */
  function releaseAbandonedPages(ref: SessionRef, state: AttemptState): void {
    const before = state.unreadAtPointer;
    if (before === null) return;
    state.unreadAtPointer = null;
    const entry = works.entry(ref.projectPath, ref.workId);
    if (entry === undefined) return;
    const unread = unreadOf(entry, ref.sessionId).filter((message) => message.deleted !== true);
    if (unread.length === 0 || unread.length >= before) return;
    if (!unread.every((message) => state.pointed.has(message.id))) return;
    for (const message of unread) state.pointed.delete(message.id);
  }

  /**
   * Почта ждёт, а в поле ввода текст (черновик человека или наш `leftover`): печатать поверх нельзя, поэтому человеку —
   * одно уведомление через `draftNoticeMs` подряд и повтор не чаще раза в час. Отправителям ничего. Пересчёт зовёт это на
   * каждом проходе живой ветки; таймер (`unref`) будит пересчёт к сроку, а снятый `clearTimers` взводится следующим проходом.
   */
  function trackDraft(ref: SessionRef, state: AttemptState, held: boolean): void {
    if (state.draftTimer !== undefined) {
      clearTimeout(state.draftTimer);
      state.draftTimer = undefined;
    }
    if (!held) {
      state.draftSince = null;
      return;
    }
    const now = Date.now();
    state.draftSince ??= now;
    let dueAt = state.draftSince + draftNoticeMs;
    if (state.draftNoticedAt !== null) dueAt = Math.max(dueAt, state.draftNoticedAt + DRAFT_NOTICE_EVERY_MS);
    if (now >= dueAt) {
      notice('pointer-cancelled', ref, `Mail for ${sessionTag(ref.sessionId)} is waiting: unsent text in its terminal blocks delivery.`);
      state.draftNoticedAt = now;
      dueAt = Math.max(state.draftSince + draftNoticeMs, now + DRAFT_NOTICE_EVERY_MS);
    }
    state.draftTimer = setTimeout(() => {
      state.draftTimer = undefined;
      recompute(ref);
    }, dueAt - now);
    // Таймер черновика не держит процесс хоста на выходе.
    state.draftTimer.unref();
  }

  /** Эпизод лимита кончился или сессии больше нет: таймер возврата снимается, ничего не печатается. */
  function dropLimit(state: AttemptState): void {
    if (state.limit === undefined) return;
    clearTimeout(state.limit.timer);
    state.limit = undefined;
  }

  /**
   * Взводит таймер эпизода на `due`. Срок уже прошёл — таймера нет, эпизод сразу `reached`. Ждём ступенями
   * `LIMIT_TIMER_STEP_MS`: на каждой срок сверяется с часами, а не с отсчётом таймера, который во сне стоит.
   */
  function armLimit(ref: SessionRef, episode: LimitEpisode, requested: number): void {
    clearTimeout(episode.timer);
    episode.timer = undefined;
    // Непонятное время в `need` (NaN) срока не даёт: ждём повторный срок от сейчас, а не печатаем сразу.
    const due = Number.isNaN(requested) ? Date.now() + limitRetryMs : requested;
    episode.due = due;
    const delay = due - Date.now();
    if (delay <= 0) {
      episode.reached = true;
      return;
    }
    episode.reached = false;
    episode.timer = setTimeout(() => {
      episode.timer = undefined;
      // Ступень кончилась раньше срока (или таймер Node сработал на миллисекунду раньше часов): ждём остаток.
      if (episode.due > Date.now()) {
        armLimit(ref, episode, episode.due);
        return;
      }
      episode.reached = true;
      recompute(ref);
    }, Math.min(delay, LIMIT_TIMER_STEP_MS));
    // Хост живёт клиентами и сессиями, а не этим таймером (срок бывает в днях): он не должен удерживать процесс.
    episode.timer.unref?.();
  }

  /**
   * Возврат после сброса лимита (спека застрявших 6.3). Эпизод берётся из `need` активности сессии: пока он `limit` и
   * процесс жив, на срок (`limitReturnDue`) взведён один таймер. Claude Code с собственным ожиданием продолжит сам —
   * начало хода снимет `need`, и к сроку печатать будет нечего; остальных (Codex, GLM, Claude без ожидания) Parley
   * возвращает печатью. Зовётся на каждом пересчёте сессии: ведёт эпизод, счётчик возвратов и, когда срок наступил,
   * пробует вернуть сессию.
   */
  function trackLimit(
    ref: SessionRef,
    state: AttemptState,
    entry: WorkEntry,
    session: WorkSession,
    handle: PtyHandle | undefined,
  ): void {
    if (handle === undefined) {
      // Процесс вышел: эпизод кончился без «back», спящую Parley сам не поднимает (6.3).
      state.returnTurn = null;
      dropLimit(state);
      return;
    }
    const act: SessionActivity | undefined = activity.get(ref)?.activity;

    // Счётчик возвратов (6.3): ход начался не от будильника — это промпт человека; ход по возврату кончился без
    // ошибки лимита — сессия вернулась по-настоящему. Кончился ошибкой (`need` не пуст) — счёт остаётся.
    if (act !== undefined) {
      if (act.activity === 'working' && !act.heldByBackground) {
        if (state.returnTurn === 'pending') state.returnTurn = 'running';
        else if (state.returnTurn === null) state.returns = 0;
      } else if ((act.activity === 'idle' || act.activity === 'unseen') && state.returnTurn === 'running') {
        state.returnTurn = null;
        if (act.need === null) state.returns = 0;
      }
    }

    const need = session.lifecycle === 'active' ? (act?.need ?? null) : null;
    if (need === null || need.kind !== 'limit') {
      dropLimit(state);
      return;
    }
    let episode = state.limit;
    // Исход принят (возврат напечатан или отказан), а `need` с более поздним `since`: ход и ошибка уложились в одну
    // склейку активности, `need` не был пуст ни разу — лимит новый, а не тот же.
    if (episode?.settledAt != null && Date.parse(need.since) > episode.settledAt) {
      dropLimit(state);
      // Возврат был напечатан, а хода не видели: указатель не «в полёте», и предохранитель, ждавший его начала, не нужен.
      if (state.returnTurn === 'pending') {
        state.returnTurn = null;
        clearTimers(state);
        state.inFlight = false;
      }
      episode = undefined;
    }
    if (episode === undefined) {
      episode = {
        resetsAt: need.resetsAt,
        due: 0,
        timer: undefined,
        reached: false,
        settledAt: null,
        freeAt: null,
      };
      state.limit = episode;
      armLimit(ref, episode, limitReturnDue(need, limitGraceMs, limitRetryMs));
    } else if (episode.settledAt === null && need.resetsAt !== null && need.resetsAt !== episode.resetsAt) {
      // Время сброса появилось или уточнилось (квота GLM, данные провайдера): срок идёт от него.
      episode.resetsAt = need.resetsAt;
      armLimit(ref, episode, limitReturnDue(need, limitGraceMs, limitRetryMs));
    }
    // Срок по часам прошёл, а таймер ещё не сработал (Mac спал, цикл событий стоял): не ждём его ступени.
    if (!episode.reached && Date.now() >= episode.due) {
      clearTimeout(episode.timer);
      episode.timer = undefined;
      episode.reached = true;
    }
    // Время сброса неизвестно, а окно провайдера снова свободно: срок встаёт на это время плюс тот же запас, что после
    // известного сброса, — Claude мог продолжить сам, и «сразу» значит «не через 15 минут» (6.3). Один раз за эпизод.
    if (
      !episode.reached &&
      episode.settledAt === null &&
      episode.freeAt === null &&
      options.limits !== undefined &&
      limitWindowFree(need, options.limits.get(session.provider))
    ) {
      episode.freeAt = Date.now();
      if (episode.freeAt + limitGraceMs < episode.due) armLimit(ref, episode, episode.freeAt + limitGraceMs);
    }
    if (episode.reached && episode.settledAt === null) tryLimitReturn(ref, state, entry, session, handle, episode, act);
  }

  /**
   * Срок возврата наступил. Не вовремя — ждём, повтор на следующем пересчёте (конец хода, `resume()`): сессия не у
   * приглашения, будильник на паузе, свой указатель ещё в полёте. Помешали черновик, меню лимита или два возврата подряд —
   * печатать нельзя, человек получает `limit-return-blocked` с причиной, эпизод остаётся (6.3, 6.4). Иначе — тот же путь,
   * что у указателя: печать и Enter.
   */
  function tryLimitReturn(
    ref: SessionRef,
    state: AttemptState,
    entry: WorkEntry,
    session: WorkSession,
    handle: PtyHandle,
    episode: LimitEpisode,
    act: SessionActivity | undefined,
  ): void {
    if (isPaused || state.typing !== undefined || state.inFlight) return;
    if (act?.activity !== 'unseen' && act?.activity !== 'idle') return;

    // Наш же указатель, оставшийся в поле (`leftover`), для просьбы продолжить тот же черновик: печатать поверх нельзя.
    const block = returnBlock({
      hasDraft: handle.hasDraft() || state.leftover !== null,
      screen: pty.screenText(ref),
      returns: state.returns,
    });
    if (block !== null) {
      episode.settledAt = Date.now();
      notice(
        'limit-return-blocked',
        ref,
        hostText('limitReturnBlocked', { session: sessionTag(ref.sessionId), reason: returnBlockReason(block, host.locale?.()) }).in(host.locale?.()),
      );
      return;
    }
    const mode = inputModeOf(handle.provider);
    // Как у указателя: Codex только вставкой, а режима вставки на экране может ещё не быть; смена модели или effort идёт.
    if (mode === 'codex' && !handle.bracketedPaste()) {
      retryLater(ref, state, 'paste');
      return;
    }
    if (choiceNow(ref)) {
      retryLater(ref, state, 'choice');
      return;
    }
    state.pasteRetries = 0;
    state.choiceRetries = 0;

    const letters = unreadOf(entry, session.id).filter((message) => message.deleted !== true);
    const letterIds = letters.map((message) => message.id);
    beginAttempt(
      ref,
      state,
      { text: limitReturnText(letters, entry.map.rooms), letterIds, ...traceOf(letters, letterIds) },
      mode,
    );
    episode.settledAt = Date.now();
    state.returns += 1;
    state.returnTurn = 'pending';
    host.log.info('будильник: возврат после сброса лимита', { ref, returns: state.returns, letters: letterIds.length });
  }

  // Реестр провайдеров на короткий срок: пересчёт каждой спящей сессии с письмами иначе читал бы три файла каждый раз.
  let registryCache: { at: number; value: Promise<Record<string, unknown>> } | undefined;
  const registryNow = (): Promise<Record<string, unknown>> => {
    if (registryCache === undefined || Date.now() - registryCache.at > REGISTRY_TTL_MS) {
      registryCache = { at: Date.now(), value: loadProviders() };
    }
    return registryCache.value;
  };

  /**
   * Спрашивает реестр о провайдере сессии; ответ изменился — пересчёт. Реестр не прочитался (битый `providers.json`) —
   * провайдер считается на месте, как до проверки: подъём сам отчитается сбоем, а хост не падает.
   */
  async function checkProvider(ref: SessionRef, state: AttemptState, provider: string): Promise<void> {
    let present = true;
    try {
      present = provider in (await registryNow());
    } catch (error) {
      host.log.warn('будильник: реестр провайдеров не прочитался', { ref, error: String(error) });
    }
    const before = state.providerCheck;
    state.providerCheck = { provider, present };
    if (before?.provider !== provider || before.present !== present) recompute(ref);
  }

  function recompute(ref: SessionRef): void {
    if (!started) return;
    const entry = works.entry(ref.projectPath, ref.workId);
    const session = entry?.map.sessions.find((candidate) => candidate.id === ref.sessionId);
    if (entry === undefined || session === undefined) return;
    options.windowCounters?.recompute();
    ensureKnown(entry);

    const state = stateFor(refKey(ref));
    if (session.provider === 'grok' && options.grokOwnedByTerminal?.(ref) === true) {
      publishWaiting(ref, state, hasUnread(entry, session.id) ? 'busy' : null);
      return;
    }
    if (session.provider === 'kimi' && sessions.kimiBlocksChat?.(ref) === true) {
      publishWaiting(ref, state, hasUnread(entry, session.id) ? 'paused' : null);
      return;
    }
    // Идёт замена агента (спека замены агента, 6.3): ни подъёма, ни указателя, ни возврата после лимита — письма ждут
    // нового агента, а путь resume будильника мимо замка замены прошёл бы. Снимает `switched` по концу замены.
    if (session.switching !== null && session.switching !== undefined) {
      publishWaiting(ref, state, hasUnread(entry, session.id) ? 'resuming' : null);
      return;
    }
    const handle = pty.get(ref);
    // Этап флоу письмо не поднимает: его продолжает движок. В живой терминал пишем, пока этап не остановлен.
    if (isFlowSession(session) && (handle === undefined || options.flowMayType?.(ref, session) !== true)) {
      state.returnTurn = null;
      dropLimit(state);
      publishWaiting(ref, state, null);
      return;
    }
    trackLimit(ref, state, entry, session, handle);

    if (handle === undefined) {
      const letters = hasUnread(entry, session.id);
      // Без нашего PTY письмо поднимает только спящую: живая без него —
      // сессия, поднятая не хостом (CLI), со своим каналом звонка, `pending`
      // поднимает autoLaunch, закрытая не поднимается ничем (спека 7.2). Спящую архивной работы
      // письмо ждёт до Reopen: архив освобождает процессы агентов.
      const archived = entry.map.work.status === 'archived';
      if (session.lifecycle !== 'sleeping' || archived || state.resuming || state.resumeUnavailable) {
        const reason: MailWait | null = !letters
          ? null
          : session.lifecycle === 'pending'
            ? 'pending'
            : session.lifecycle !== 'sleeping'
              ? null
              : state.resuming
                ? 'resuming'
                : 'sleeping';
        publishWaiting(ref, state, reason);
        return;
      }
      // Два подъёма подряд не удались: сессию поднимает только человек. Ни подъёма, ни слота часа, ни писем; свежая попытка
      // после перезапуска хоста (`fresh`) проходит дальше.
      if ((session.wakeBlocked != null || state.blockedLocal) && !state.fresh) {
        publishWaiting(ref, state, letters ? 'wake-blocked' : null);
        return;
      }
      // Провайдера нет в реестре: сессия ждёт человека. До лимита часа — слот под подъём, которого не будет, не берём.
      if (letters) {
        void checkProvider(ref, state, session.provider).catch((error: unknown) => {
          host.log.warn('будильник: проверка провайдера упала', { ref, error: String(error) });
        });
        const known = state.providerCheck?.provider === session.provider ? state.providerCheck.present : null;
        if (known === null) {
          // Ответа реестра ещё нет: подъём ждёт его, пересчёт придёт следом. Ожидание не публикуется — иначе окно мигнуло
          // бы промежуточным «sleeping» перед настоящим состоянием.
          return;
        }
        if (!known) {
          publishWaiting(ref, state, 'provider-missing');
          return;
        }
      }
      const input: DeliveryInput = {
        session,
        activity: null,
        hasDraft: false,
        paused: isPaused,
        unread: unreadOf(entry, session.id),
        rooms: entry.map.rooms,
        pointed: state.pointed,
        inFlight: false,
        resumeAllowed: true,
        // Процесса нет: подъём заводит новый, хуки старого тут ни при чём.
        hooked: false,
        now: Date.now(),
        ...settle,
      };
      // Подъём стоит в очереди классом `mail`, а теперь его будит и письмо человека (спека сна агентов 4.2): класс выше,
      // и ждать `retry` значило бы отдать это письмо в хвост очереди писем. Очередь снимается — новая попытка идёт сразу,
      // классом `human`, и запись очереди поднимет класс (`mergeQueued`). Подъём, уже стоящий как `human`, ждёт, как был.
      // Удалённые письма не в счёт, как и у `deliveryAction`: иначе такая попытка шла бы по кругу на каждое событие карты.
      if (state.queued === 'mail' && input.unread.some((message) => message.from === HUMAN && message.deleted !== true)) {
        state.queued = null;
      }
      // Лимит берём только под настоящий подъём: каждый пересчёт без писем
      // иначе съедал бы его впустую.
      let action = deliveryAction(input);
      const backedOff =
        state.trustHeld ||
        state.queued !== null ||
        (state.budgetDeniedAt !== null && Date.now() - state.budgetDeniedAt < BUDGET_RETRY_MS);
      // Подъём хотели, но его не пускает удержание согласия (письма ждут человека) или очередь машины (письма ждут
      // слота): это не часовой лимит.
      const heldWait: MailWait | null =
        action.kind !== 'resume' ? null : state.trustHeld ? 'folder-trust' : state.queued !== null ? 'queued' : null;
      if (action.kind === 'resume') {
        // Подъём усыплённой хостом вызван решением хоста, а лимит часа защищает от агентов, будящих друг друга: слот под
        // него не берётся (спека сна агентов 4.1). Остановленную человеком считают по-старому.
        const hostSlept = session.autoSleep != null;
        state.slotTaken = !backedOff && !hostSlept && limiter.tryTake(ref);
        if (backedOff || !(hostSlept || state.slotTaken)) action = deliveryAction({ ...input, resumeAllowed: false });
      }
      if (action.kind === 'resume') {
        const { letterIds } = action;
        // Класс подъёма для очереди машины (спека сна агентов 4.2): среди будящих писем есть письмо человека — `human`.
        const launchClass = input.unread.some((message) => message.from === HUMAN && letterIds.includes(message.id))
          ? 'human'
          : 'mail';
        void resumeSession(ref, session, state, { ...action, letters: input.unread.filter(message => letterIds.includes(message.id)), ...traceOf(input.unread, letterIds), launchClass });
      } else if (action.kind === 'none' && action.reason === 'resume-limit' && heldWait === null) limitNotice(ref);
      else if (action.kind === 'none' && action.reason === 'settling') settleLater(ref, state, action.retryInMs);
      publishWaiting(
        ref,
        state,
        !letters
          ? null
          : action.kind === 'resume'
            ? 'resuming'
            : heldWait !== null
              ? heldWait
              : action.kind === 'none' && action.reason === 'resume-limit'
                ? 'resume-limit'
                : action.kind === 'none' && action.reason === 'paused'
                  ? 'paused'
                  : action.kind === 'none' && action.reason === 'settling'
                    ? 'settling'
                    : 'sleeping',
      );
      return;
    }

    // Процесс поднят — человеком или нами: следующий сон снова можно будить письмом.
    state.resumeUnavailable = false;
    state.trustHeld = false;
    state.queued = null;
    state.blockedLocal = false;
    const live = activity.get(ref);
    // Новый процесс дал хоть один хук — подъём удался, счёт сбоев начинается заново.
    if (hookedSince(live?.activity, handle.startedAt)) {
      state.failures = 0;
      state.freshRunning = false;
    }
    // Новый процесс сессии (Resume человека, автозапуск, подъём письмом): указанными остаются только письма, отданные подъёму
    // аргументом, — остальные получат указатель после первого хука. На выходе процесса и на старте хоста письма остаются
    // указанными (Stop человека не должен тут же поднимать сессию), поэтому сброс стоит здесь, на старте нового процесса.
    if (state.pid !== handle.pid) {
      state.pid = handle.pid;
      state.pointed = new Set(state.promptIds);
      state.promptIds = [];
      state.leftover = null;
      state.timeouts = 0;
      state.unreadAtPointer = null;
    }
    trackDraft(ref, state, hasUnread(entry, session.id) && (handle.hasDraft() || state.leftover !== null));
    // Наш текст лежит в поле ввода, либо живую сессию заблокировали три указателя без хода: ничего не печатаем.
    if (state.leftover !== null && hasUnread(entry, session.id)) {
      if (state.leftover.enter === true) {
        submitLeftover(ref, state, handle, live?.activity, entry);
        return;
      }
      publishWaiting(ref, state, 'draft');
      return;
    }
    if (session.wakeBlocked != null && hasUnread(entry, session.id)) {
      publishWaiting(ref, state, 'wake-blocked');
      return;
    }
    if (state.pointerAfter !== null) {
      const endedAt = live?.activity.turnEndedAt ?? null;
      if (endedAt === null || Date.parse(endedAt) < state.pointerAfter) {
        publishWaiting(ref, state, hasUnread(entry, session.id) ? 'resuming' : null);
        return;
      }
      state.pointerAfter = null;
    }

    const mode = modeOf(handle);
    if (mode === 'grok' && options.grokReady?.(ref) !== true) {
      publishWaiting(ref, state, hasUnread(entry, session.id) ? 'busy' : null);
      return;
    }
    // The deferred first message of this process goes before any pointer, exactly once; another process forgets it.
    if (state.deferred !== undefined && state.deferred.pid !== handle.pid) state.deferred = undefined;
    if (state.deferred !== undefined) {
      deliverDeferred(ref, state, handle, live?.activity, mode, hasUnread(entry, session.id));
      return;
    }

    // Указатель ждёт конца хода и строится по актуальному непрочитанному. Очередь Tab
    // внутри Codex не отзывается, даже если агент уже забрал письма через check_inbox / wait_for.
    const action = deliveryAction({
      session,
      activity: live?.activity ?? null,
      hasDraft: handle.hasDraft(),
      paused: isPaused,
      unread: unreadOf(entry, session.id),
      rooms: entry.map.rooms,
      pointed: state.pointed,
      inFlight: state.inFlight,
      resumeAllowed: false,
      // A native Grok TUI is judged right before typing (below): a busy one waits as `busy`, not as one without hooks.
      hooked: mode === 'grok-tui' ? true
        : mode === 'grok' ? options.grokReady?.(ref) === true
        : mode === 'kimi' ? options.kimiReady?.(ref, false, 'inbox') === true
        : hookedSince(live?.activity, handle.startedAt),
      now: Date.now(),
      ...settle,
    });

    if (action.kind !== 'type-pointer') {
      if (action.kind === 'none' && action.reason === 'settling') settleLater(ref, state, action.retryInMs);
      // Пауза будильника проверяется раньше писем: без непрочитанных причины нет и на паузе.
      const letters = hasUnread(entry, session.id);
      publishWaiting(ref, state, letters ? waitingOf(action, state) : null);
      return;
    }
    // Qwen's terminal reports a dialog (OSC 7501 `blocked`) before its hooks do: nothing is typed into it. The next
    // status report re-evaluates the session (`program-status`).
    if (mode === 'qwen' && activity.qwenBlocked(ref)) {
      publishWaiting(ref, state, 'busy');
      return;
    }
    if (mode === 'grok-tui' && !tuiReady(mode, ref, false, 'inbox')) {
      publishWaiting(ref, state, 'busy');
      return;
    }
    if (mode === 'codex' || judged(mode)) {
      // Codex — только вставкой, как в `pty.send`: без режима вставки на экране TUI ещё не поднялся (или его
      // сменил), и маркеры ушли бы в поле ввода знаками. Отказа, как у `pty.send`, тут вернуть некому — пересчёт
      // повторяется сам.
      if (!handle.bracketedPaste()) {
        retryLater(ref, state, 'paste');
        publishWaiting(ref, state, 'busy');
        return;
      }
      state.pasteRetries = 0;
    }
    // Идёт смена модели или effort, либо открыт ползунок: ни текста, ни Enter. Пересчёт повторится сам.
    if (choiceNow(ref)) {
      retryLater(ref, state, 'choice');
      publishWaiting(ref, state, 'busy');
      return;
    }
    state.choiceRetries = 0;
    beginAttempt(ref, state, { ...action, ...traceOf(unreadOf(entry, session.id), action.letterIds) }, mode);
    // Указатель в очереди занятого Codex хода не начинает — он «сообщён», а не «в полёте».
    publishWaiting(ref, state, action.queue === true ? 'pointed' : 'in-flight');
  }

  /** Причина ожидания по отказу `deliveryAction` у сессии с живым процессом; `null` — писем нет. */
  function waitingOf(action: Extract<DeliveryAction, { kind: 'none' | 'resume' }>, state: AttemptState): MailWait | null {
    if (action.kind === 'resume') return 'resuming';
    switch (action.reason) {
      case 'no-letters':
      case 'closed':
        return null;
      case 'paused':
        return 'paused';
      // Указатель напечатан: ход по нему ещё не начался — или уже идёт, а письма агент пока не прочёл.
      case 'already-pointed':
        return state.inFlight ? 'in-flight' : 'pointed';
      case 'not-live':
        return 'pending';
      case 'resume-limit':
        return 'resume-limit';
      case 'settling':
        return 'settling';
      case 'stuck':
      case 'no-hooks':
      case 'busy':
      case 'draft':
      case 'in-flight':
        return action.reason;
    }
  }

  // Работы, в которых письмо новому ведущему уже пишется: два события подряд не ставят второе письмо.
  const recipeDelivering = new Set<string>();

  /**
   * Смена ведущего у комнаты с рецептом: письмо с плейбуком пишется в карту, а подъём и указатель
   * делает этот же будильник по следующему изменению карты (спека рецептов, 6.4).
   */
  function deliverRecipes(): void {
    for (const entry of works.snapshot().entries) {
      const key = workKeyOf(entry.projectPath, entry.map.work.id);
      if (recipeDelivering.has(key)) continue;
      recipeDelivering.add(key);
      void deliverRecipeToNewLeads(entry.projectPath, entry.map)
        .catch((error: unknown) => {
          host.log.error('плейбук рецепта новому ведущему не записался', { key, error: String(error) });
        })
        .finally(() => recipeDelivering.delete(key));
    }
  }

  /** Сессии уведомлений `onMail`, ждущие пересчёта в конце хода (`flushMail`); ключ — `refKey`. */
  const mailDirty = new Map<string, SessionRef>();
  let mailFlushQueued = false;

  /** Версия и создание работы на прошлом проходе по всем работам: те же — карта та же, пересчитывать нечего. */
  const seenWorks = new Map<string, { version: number; incarnation: number }>();

  /**
   * Сессия работы ждёт того, что со временем проходит само и не зовёт пересчёт: час подъёмов и отказ бюджета (нет таймера).
   * Такую работу проход пересчитывает, как раньше, а не пропускает.
   */
  const waitsOnClock = (entry: WorkEntry): boolean =>
    entry.map.sessions.some((session) => {
      const state = attempts.get(refKey({ projectPath: entry.projectPath, workId: entry.map.work.id, sessionId: session.id }));
      return state !== undefined && (state.waiting === 'resume-limit' || state.budgetDeniedAt !== null);
    });

  /**
   * Все сессии всех работ: живые получают указатель, спящие — подъём. `skipUnchanged` — только проход по изменению работ:
   * работа с той же определённой версией и тем же созданием, что на прошлом проходе, пропускается. Старт и снятие паузы
   * пересчитывают всё; таймеры, события активности, PTY и хуков зовут `recompute(ref)` напрямую и под пропуск не попадают.
   */
  function recomputeAll(skipUnchanged = false): void {
    const present = new Set<string>();
    for (const entry of works.snapshot().entries) {
      const key = workKeyOf(entry.projectPath, entry.map.work.id);
      present.add(key);
      const { version, incarnation } = entry;
      if (version === undefined || incarnation === undefined) {
        seenWorks.delete(key);
      } else {
        const before = seenWorks.get(key);
        seenWorks.set(key, { version, incarnation });
        if (skipUnchanged && before?.version === version && before.incarnation === incarnation && !waitsOnClock(entry)) continue;
      }
      for (const session of entry.map.sessions) {
        recompute({ projectPath: entry.projectPath, workId: entry.map.work.id, sessionId: session.id });
      }
    }
    for (const key of seenWorks.keys()) if (!present.has(key)) seenWorks.delete(key);
  }

  /**
   * Запись писем (спека rooms.mail 6.7): без записи карты `onChange` молчит, и письмо будит только свои адресатов, а отметка
   * прочтения снимает «письма ждут» только у читателя. Смешанная запись зовёт и это, и `onChange`: пересчёт идемпотентен.
   * Карта — из снимка работ: адресаты комнаты берутся по ней, и комната, заведённая записью, ещё не попавшей в снимок, до
   * её `onChange` адресатов не имеет.
   */
  function recomputeAddressees(notice: MailNotice): void {
    const entry = works.entry(notice.projectPath, notice.workId);
    if (entry === undefined) return;
    for (const sessionId of mailSessions(notice, entry.map)) {
      const ref: SessionRef = { projectPath: notice.projectPath, workId: notice.workId, sessionId };
      mailDirty.set(refKey(ref), ref);
    }
    if (mailDirty.size === 0 || mailFlushQueued) return;
    mailFlushQueued = true;
    queueMicrotask(flushMail);
  }

  /**
   * Каждая запись письма зовёт `onMail` отдельно, и пересчёт на каждое уведомление давал на пачку из 60 писем в комнату из
   * трёх 120 пересчётов вместо трёх у `onChange` мастера с его debounce. Сессии уведомлений собираются в `mailDirty`, и в
   * конце текущего синхронного хода (микрозадача, не таймер: пересчёт письма не ждёт окна, а письма одной пачки, записанные
   * подряд без `await`, делят один проход) каждая пересчитывается один раз. Адресаты берутся по карте на момент уведомления,
   * сам пересчёт видит уже свежее состояние. Упавший пересчёт — предупреждение, а не необработанное исключение микрозадачи:
   * подписчика `onMail` защищает `try` службы работ, а здесь его уже нет.
   */
  function flushMail(): void {
    mailFlushQueued = false;
    const refs = [...mailDirty.values()];
    mailDirty.clear();
    for (const ref of refs) {
      try {
        recompute(ref);
      } catch (error) {
        host.log.warn('будильник: пересчёт после письма упал', { ref, error: String(error) });
      }
    }
  }

  return {
    enterDelayMs,

    inFlight: (ref) => attempts.get(refKey(ref))?.typing !== undefined,
    kimiReadyChanged: recompute,
    grokReadyChanged: recompute,
    kimiPending(ref) {
      const state = attempts.get(refKey(ref));
      return state?.inFlight === true || state?.typing !== undefined || state?.resuming === true || state?.timeoutTimer !== undefined;
    },
    deferFirst(ref, pid, text) {
      if (text.trim() === '') return;
      stateFor(refKey(ref)).deferred = { pid, text };
      recompute(ref);
    },

    retry(ref) {
      const state = stateFor(refKey(ref));
      state.trustHeld = false;
      state.queued = null;
      state.budgetDeniedAt = null;
      // Спящая сессия без процесса: каждое её непрочитанное письмо снова свежее — именно это и делает будильник при
      // подъёме. Без этого после перезапуска хоста старт (`ensureKnown`) уже записал бы такие письма как указанные, и
      // согласие ничего бы не подняло. У живого процесса `pointed` не трогаем: повторный указатель задвоил бы доставку.
      if (pty.get(ref) === undefined) state.pointed.clear();
      recompute(ref);
    },

    switched(ref) {
      const state = stateFor(refKey(ref));
      clearTimers(state);
      dropLimit(state);
      state.inFlight = false;
      state.pointed.clear();
      state.pointerAfter = null;
      state.resumedAt = null;
      state.resumeLetters = [];
      state.earlyExit = undefined;
      state.resumeUnavailable = false;
      state.trustHeld = false;
      state.queued = null;
      state.budgetDeniedAt = null;
      state.returns = 0;
      state.returnTurn = null;
      state.failures = 0;
      state.fresh = false;
      state.freshRunning = false;
      state.blockedLocal = false;
      state.timeouts = 0;
      state.promptIds = [];
      state.leftover = null;
      state.unreadAtPointer = null;
      state.draftSince = null;
      recompute(ref);
    },

    start() {
      if (started) return;
      started = true;

      void loadConfig()
        .then(({ config }) => {
          resumeRate = config.resumeRate;
        })
        .catch(() => {});

      for (const entry of works.snapshot().entries) ensureKnown(entry);
      unsubscribeWorks = works.onChange(() => {
        deliverRecipes();
        recomputeAll(true);
      });
      unsubscribeMail = works.onMail(recomputeAddressees);
      unsubscribeActivity = activity.onChange((ref, value) => {
        const state = attempts.get(refKey(ref));
        // Ход начался (`UserPromptSubmit`) — попытка удалась, предохранитель не нужен. Сессия, которую
        // держат одни фоновые субагенты, `working` и до указателя: любой её пересчёт — не начало хода,
        // и Enter указателя он отменять не вправе. Пока свой Enter ещё не ушёл (`typing`), `working` —
        // тоже не ход по указателю: записи журнала Claude Code сразу после Stop возвращают сессию в
        // `working` на порог тишины, и отмена оставляла бы указатель в поле ввода без Enter, а письма —
        // «указанными» навсегда (живая проверка 2026-10-02: сессия не отвечала в комнате).
        if (
          state?.inFlight === true &&
          state.typing === undefined &&
          // An API delivery the server did not confirm: a turn now is the human's, not ours; the timeout and retry stay.
          !(state.apiDelivery === true && state.apiAccepted !== true) &&
          value.activity.activity === 'working' &&
          !value.activity.heldByBackground
        ) {
          clearTimers(state);
          state.inFlight = false;
        }
        // An API delivery whose POST has returned: a turn that ended since it began is its answer even when no `working` was seen.
        if (state?.inFlight === true && state.typing === undefined && apiTurnHappened(state, value.activity)) {
          clearTimers(state);
          state.inFlight = false;
          state.timeouts = 0;
        }
        // An API delivery has no Enter to wait for: a turn that begins while the POST is in flight is the answer to it.
        if (
          state?.inFlight === true &&
          state.typing !== undefined &&
          state.apiDelivery === true &&
          value.activity.activity === 'working' &&
          !value.activity.heldByBackground
        ) {
          state.apiTurnSeen = true;
        }
        if (state !== undefined && state.typing === undefined) {
          const kind = value.activity.activity;
          if (kind === 'idle' || kind === 'unseen') {
            if (state.leftover !== null) state.leftover.idleSeen = true;
            // Ход кончился: если по указателю прочитали часть писем, а остаток лежит указанным, — один повторный указатель.
            if (!state.inFlight) releaseAbandonedPages(ref, state);
          } else if (kind === 'working' && !value.activity.heldByBackground) {
            // Начался ход: счёт таймаутов с нуля; поле ввода, отправленное после простоя, освобождает свои письма;
            // живая сессия, заблокированная тремя указателями, ответила.
            state.timeouts = 0;
            if (state.leftover?.idleSeen === true) {
              for (const id of state.leftover.ids) state.pointed.delete(id);
              state.leftover = null;
            }
            releaseLiveBlock(ref, state);
          }
        }
        recompute(ref);
      });
      // Ввод человека в окне ожидания Enter ловит сама печать (`typeAndSubmit`).
      unsubscribeDraft = pty.on('draft', (ref) => recompute(ref));
      // Черновик хоста снят (свой Enter pty.send) — письмо, пришедшее за ожидание, уходит
      // сразу, а не ждёт следующего события сессии: у агента без хуков оно не пришло бы.
      unsubscribeHostDraft = pty.on('host-draft', (ref) => recompute(ref));
      // Qwen's terminal status (OSC 7501) changes without a hook: a dialog closing must re-evaluate the session.
      unsubscribeProgramStatus = pty.on('program-status', (ref) => recompute(ref));
      unsubscribeExit = pty.on('exit', (ref, exit) => {
        const state = stateFor(refKey(ref));
        clearTimers(state);
        dropLimit(state);
        state.returnTurn = null;
        state.inFlight = false;
        state.pointerAfter = null;
        // Поле ввода умерло вместе с процессом; письма остаются указанными (правило ниже), новый pid сбросит их сам.
        state.leftover = null;
        state.timeouts = 0;
        state.unreadAtPointer = null;
        state.draftSince = null;
        // Уснувшую будят новые письма, а не те, что лежали при выходе: иначе
        // «Остановить» при непрочитанном тут же поднимало бы сессию обратно, а
        // провалившийся подъём без промпта повторялся бы до конца лимита. Кроме усыплённой хостом (спека сна агентов 4.1):
        // письма, что пришли, пока их держала ограда, агент не прочёл, и они ждут подъёма, а не «лежали». Указанными
        // их не считаем, а указатели, ушедшие в умирающий процесс, забываем: письма поднимут сессию обычным путём.
        if (hostSleeps(ref)) state.pointed.clear();
        else markUnreadPointed(ref, state);

        const resumedAt = state.resumedAt;
        state.resumedAt = null;
        if (resumedAt !== null && Date.now() - resumedAt <= resumeFailWindowMs) {
          const check = (): Promise<void> =>
            checkEarlyExit(ref, state, exit.exitCode, state.journalBase, state.resumeLetters);
          if (state.resuming) state.earlyExit = check;
          else void check();
        }
      });

      recomputeAll();
    },

    paused: () => isPaused,

    pause() {
      if (isPaused) return;
      isPaused = true;
      host.broadcast('wake.changed', { paused: isPaused });
    },

    resume() {
      if (!isPaused) return;
      isPaused = false;
      host.broadcast('wake.changed', { paused: isPaused });
      recomputeAll();
    },

    stop() {
      if (!started) return;
      started = false;
      unsubscribeWorks?.();
      unsubscribeMail?.();
      unsubscribeActivity?.();
      unsubscribeDraft?.();
      unsubscribeHostDraft?.();
      unsubscribeProgramStatus?.();
      unsubscribeExit?.();
      mailDirty.clear();
      seenWorks.clear();
      for (const state of attempts.values()) {
        clearTimers(state);
        dropLimit(state);
      }
      attempts.clear();
    },
  };
}
