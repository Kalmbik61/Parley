/**
 * Держит живые PTY сессий: процесс, экран, флаг черновика и склейку вывода —
 * состояние из раздела 4.1 спеки, план, кусок 1.6.
 *
 * Знает только про `SessionRef` и байты — ничего про клиентов и сокеты. Кому
 * из подключённых клиентов реально уходит `pty.output`, решает
 * `methods/pty.ts`: там же живёт подписка `pty.attach`/`pty.detach` на
 * конкретную сессию (иначе вывод каждого PTY шёл бы всем клиентам хоста сразу).
 */

import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import path from 'node:path';
import { refKey } from '@parley/protocol';
import type { SessionRef, TerminalStatus } from '@parley/protocol';
import type { HostContext } from '../context.js';
import { grokComposer, grokMenu } from '../grok/native-screen.js';
import type { WindowCounters } from '../health/window-counters.js';
import { isKimiSubmitKey } from '../kimi/native-screen.js';
import { codexCompacting, codexSignalOfOsc, createOscReader, type CodexSignal } from './codex-terminal.js';
import { programStatusApp, programStatusOf } from './program-status.js';
import { qwenStatusFromReport, type QwenStatus } from './qwen-terminal.js';
import { DraftTracker } from './draft.js';
import { OutputBatcher } from './output-batcher.js';
import { spawnPty } from './pty-process.js';
import type { ExitInfo, PtyLaunch, PtyProcess } from './pty-process.js';
import { createScreen } from './screen.js';
import type { Screen } from './screen.js';

export interface PtyHandle {
  /** Set by the Host launch, never by a client request. */
  guest?: true;
  ref: SessionRef;
  pid: number;
  /**
   * Процесс без настоящего экрана (`PtyProcess.headless`, структурированный адаптер): потока терминала нет —
   * срок экрана старта по OSC к нему не применяется.
   */
  headless?: true;
  /**
   * Когда хост запустил этот процесс (мс, до spawn). События хуков раньше него — прошлого
   * процесса: без единого нового pty.send и будильник не печатают (fix-final-b).
   */
  startedAt: number;
  cols: number;
  rows: number;
  /** Провайдер из `PtyLaunch.provider`; `null` — не задан. */
  provider: string | null;
  generation?: string;
  /** Codex profile used by this launch, for validating thread-writer-lock paths. */
  codexHome?: string;
  kimiNative?: true;
  grokTerminal?: true;
  /** Changes on every physical input or resize, even when the draft boolean does not change. */
  inputRevision?(): number;
  /** Physical input only. Startup revalidates the repainted screen after a resize without treating it as typing. */
  rawInputRevision?(): number;
  submittedAt?(): number;
  /** Черновик человека или черновик хоста — поверх любого будильник не печатает. */
  hasDraft(): boolean;
  /** Режим bracketed paste headless-экрана сессии. */
  bracketedPaste(): boolean;
}

export interface PtyManager {
  start(ref: SessionRef, launch: PtyLaunch, size?: { cols: number; rows: number }): PtyHandle;
  get(ref: SessionRef): PtyHandle | undefined;
  list(): PtyHandle[];
  /** Печать хоста (например, текст указателя) — черновик человека не трогает. */
  write(ref: SessionRef, data: string, authorization?: typeof GUEST_INPUT): void;
  /** Ввод человека — идёт через `DraftTracker`. Гостевой PTY принимает ввод только через `ownerPtyInput`. */
  input(ref: SessionRef, data: string, authorization?: typeof OWNER_INPUT): void;
  resize(ref: SessionRef, cols: number, rows: number): void;
  snapshot(ref: SessionRef): { snapshot: string; cols: number; rows: number };
  /** Последние `rows` строк экрана сессии чистым текстом (`Screen.text`); `undefined` — сессии нет. */
  screenText(ref: SessionRef, rows?: number): string[] | undefined;
  /** Черновик хоста: текст, вставленный печатью хоста без Enter. Событие draft не шлёт; смена значения — host-draft. */
  setHostDraft(ref: SessionRef, value: boolean): void;
  stop(ref: SessionRef, options?: { graceMs?: number }): Promise<ExitInfo>;
  on(event: 'output', listener: (ref: SessionRef, data: string) => void): () => void;
  on(event: 'exit', listener: (ref: SessionRef, exit: ExitInfo) => void): () => void;
  /** Новый PTY на ref — и первый старт, и `sessions.resume` после выхода; ручка уже в `get()`. */
  on(event: 'start', listener: (ref: SessionRef) => void): () => void;
  on(event: 'draft', listener: (ref: SessionRef, hasDraft: boolean) => void): () => void;
  /** Черновик хоста поставлен или снят. Слушает будильник (пересчёт сессии); typeAndSubmit — нет. */
  on(event: 'host-draft', listener: (ref: SessionRef, hasHostDraft: boolean) => void): () => void;
  /**
   * Сигнал терминала Codex (заголовок окна, уведомление OSC 9): только у сессий `provider: 'codex'`,
   * в порядке появления в потоке. Состояние из него выводит сервис активности.
   */
  on(event: 'signal', listener: (ref: SessionRef, signal: CodexSignal) => void): () => void;
  /**
   * Qwen Code program status (OSC 7501): only for `provider: 'qwen'` sessions and only from the session's current
   * process — output of a process the session has already replaced is not reported.
   */
  on(event: 'program-status', listener: QwenStatusListener): () => void;
  /**
   * Display-only root OSC 7501 reports from the current process. Null is an explicit clear;
   * consumers discard any previous generation's display data on start and exit.
   */
  on(event: 'terminal-status', listener: TerminalStatusListener): () => void;
}

const DEFAULT_SIZE = { cols: 120, rows: 40 };
/** Через сколько после SIGHUP хост добивает процесс SIGKILL (спека 4.1). */
const DEFAULT_GRACE_MS = 3000;
const BATCH_INTERVAL_MS = 16;

interface Session {
  guest: boolean;
  ref: SessionRef;
  process: PtyProcess;
  startedAt: number;
  screen: Screen;
  draft: DraftTracker;
  batcher: OutputBatcher;
  cols: number;
  rows: number;
  provider: string | null;
  generation?: string;
  codexHome?: string;
  kimiNative?: true;
  grokTerminal?: true;
  grokTerminalReady?: () => boolean;
  inputRevision: number;
  rawInputRevision: number;
  submittedAt: number;
  codexCompacting: boolean;
  codexInspectionTimer: NodeJS.Timeout | undefined;
  /** Undefined until the first OSC report; null is an explicit clear. */
  terminalStatus: TerminalStatus | null | undefined;
  /** Current PTY's OSC reports, decoded in stream order. */
  terminal: { feed(data: string): PtyTerminalReport[] } | null;
  /** Ждущие завершения процесса вызовы `stop()` — резолвятся общим обработчиком `onExit`. */
  stopWaiters: Array<(exit: ExitInfo) => void>;
}

function terminalOwnsInput(session: Session): boolean {
  // A shared Chat|Terminal TUI owns the keyboard as soon as it starts. The optional
  // callback is the old handoff gate and stays false until that path sets the owner.
  return session.grokTerminal === true && (session.grokTerminalReady === undefined || session.grokTerminalReady());
}

/** A key that hands the composer of a native TUI to its agent. */
function isSubmit(session: Session, data: string): boolean {
  return (session.kimiNative === true && isKimiSubmitKey(data)) || (session.grokTerminal === true && data === '\r');
}

function toHandle(session: Session): PtyHandle {
  return {
    ref: session.ref,
    ...(session.guest ? { guest: true } : {}),
    pid: session.process.pid,
    ...(session.process.headless === true ? { headless: true } : {}),
    startedAt: session.startedAt,
    cols: session.cols,
    rows: session.rows,
    provider: session.provider,
    ...(session.generation === undefined ? {} : { generation: session.generation }),
    ...(session.codexHome === undefined ? {} : { codexHome: session.codexHome }),
    ...(session.kimiNative === true ? { kimiNative: true } : {}),
    ...(terminalOwnsInput(session) ? { grokTerminal: true } : {}),
    rawInputRevision: () => session.rawInputRevision,
    ...(session.kimiNative === true || session.provider === 'codex' ? { inputRevision: () => session.inputRevision } : {}),
    ...(session.kimiNative === true || session.grokTerminal === true ? { submittedAt: () => session.submittedAt } : {}),
    hasDraft: () => session.draft.hasDraft || session.draft.hasHostDraft,
    bracketedPaste: () => session.screen.bracketedPaste(),
  };
}

type OutputListener = (ref: SessionRef, data: string) => void;
type ExitListener = (ref: SessionRef, exit: ExitInfo) => void;
type StartListener = (ref: SessionRef) => void;
type DraftListener = (ref: SessionRef, hasDraft: boolean) => void;
type HostDraftListener = (ref: SessionRef, hasHostDraft: boolean) => void;
type SignalListener = (ref: SessionRef, signal: CodexSignal) => void;
type QwenStatusListener = (ref: SessionRef, status: QwenStatus) => void;
type TerminalStatusListener = (ref: SessionRef, status: TerminalStatus | null) => void;
type PtyTerminalReport =
  | { kind: 'codex'; signal: CodexSignal }
  | { kind: 'program'; status: TerminalStatus | null; qwen: QwenStatus | null };
type PtyListener =
  | OutputListener
  | ExitListener
  | StartListener
  | DraftListener
  | HostDraftListener
  | SignalListener
  | QwenStatusListener
  | TerminalStatusListener;

const GUEST_INPUT = Symbol('verified guest PTY input');
const OWNER_INPUT = Symbol('verified owner PTY input');

/** Internal capability; only the journal sender and verified local permission replies may use it. */
export function guestPtyWriter(pty: Pick<PtyManager, 'write'>): PtyManager['write'] {
  return (ref, data) => pty.write(ref, data, GUEST_INPUT);
}

/** Internal capability; only the methods layer may hand a guest PTY to the attached local owner. */
export function ownerPtyInput(pty: Pick<PtyManager, 'input'>): PtyManager['input'] {
  return (ref, data) => pty.input(ref, data, OWNER_INPUT);
}

export function createPtyManager(host: HostContext, windowCounters?: WindowCounters): PtyManager {
  const sessions = new Map<string, Session>();
  const outputListeners = new Set<OutputListener>();
  const exitListeners = new Set<ExitListener>();
  const startListeners = new Set<StartListener>();
  const draftListeners = new Set<DraftListener>();
  const hostDraftListeners = new Set<HostDraftListener>();
  const signalListeners = new Set<SignalListener>();
  const qwenStatusListeners = new Set<QwenStatusListener>();
  const terminalStatusListeners = new Set<TerminalStatusListener>();

  function requireSession(ref: SessionRef): Session {
    const session = sessions.get(refKey(ref));
    if (session === undefined) {
      throw new Error(`no live PTY for session ${ref.sessionId}`);
    }
    return session;
  }

  function start(ref: SessionRef, launch: PtyLaunch, size = DEFAULT_SIZE): PtyHandle {
    const key = refKey(ref);
    // До spawn: хук процесса пишется в журнал только после, и его mtime не раньше этой метки.
    const startedAt = Date.now();
    // Не `process`: имя затенило бы глобальный `process` до конца функции.
    if (launch.provider === 'grok' && launch.process === undefined && launch.grokTerminal !== true) throw new Error('Grok must run through the host ACP runtime.');
    if (launch.process === undefined) launch.verifyCwd?.(launch.cwd);
    const ptyProcess = launch.process ?? spawnPty(launch, size);
    const screen = createScreen(size.cols, size.rows);
    const batcher = new OutputBatcher((data) => {
      if (sessions.get(key) !== session) return;
      for (const listener of outputListeners) listener(ref, data);
    }, BATCH_INTERVAL_MS);

    const provider = launch.provider ?? null;
    const app = programStatusApp(provider);
    const session: Session = {
      guest: launch.guest !== undefined,
      ref,
      process: ptyProcess,
      startedAt,
      screen,
      draft: new DraftTracker(),
      batcher,
      cols: size.cols,
      rows: size.rows,
      provider,
      ...(launch.guest !== undefined || launch.provider === 'kimi' || launch.grokTerminal === true ? { generation: randomUUID() } : {}),
      ...(provider === 'codex' ? {
        codexHome: path.resolve(launch.cwd, launch.env['CODEX_HOME'] || path.join(launch.env['HOME'] ?? homedir(), '.codex')),
      } : {}),
      ...(launch.kimiNative === true ? { kimiNative: true } : {}),
      ...(launch.grokTerminal === true ? { grokTerminal: true } : {}),
      ...(launch.grokTerminalReady === undefined ? {} : { grokTerminalReady: launch.grokTerminalReady }),
      inputRevision: 0,
      rawInputRevision: 0,
      submittedAt: 0,
      codexCompacting: false,
      codexInspectionTimer: undefined,
      terminalStatus: undefined,
      terminal: provider !== 'codex' && app === null ? null : createOscReader((body): PtyTerminalReport | null => {
        // Keep legacy Codex titles and notifications separate from advisory status, in the same stream order.
        if (provider === 'codex') {
          const signal = codexSignalOfOsc(body);
          if (signal !== null) return { kind: 'codex', signal };
        }
        const report = app === null ? null : programStatusOf(body, app);
        return report === null ? null : {
          kind: 'program',
          status: report.status,
          qwen: provider === 'qwen' ? qwenStatusFromReport(report) : null,
        };
      }),
      stopWaiters: [],
    };
    const previous = sessions.get(key);
    if (previous !== undefined) {
      previous.terminal = null;
      if (previous.codexInspectionTimer !== undefined) clearTimeout(previous.codexInspectionTimer);
    }
    sessions.set(key, session);

    // Subscribers can replace or stop the PTY synchronously during a notification.
    function* currentListeners<T>(listeners: Set<T>): Iterable<T> {
      for (const listener of Array.from(listeners)) {
        if (sessions.get(key) !== session) return;
        yield listener;
      }
    }

    // Живой PTY занимает таймер простоя хоста (сквозные ограничения плана).
    host.busy(key, true);

    ptyProcess.onData((data) => {
      if (sessions.get(key) !== session) return;
      windowCounters?.pty(Buffer.byteLength(data));
      session.screen.write(data, provider === 'codex' ? () => {
        if (sessions.get(key) !== session || session.terminal === null) return;
        // Coalesce parsed writes: a burst costs at most one visibility scan per display interval.
        if (session.codexInspectionTimer !== undefined) return;
        session.codexInspectionTimer = setTimeout(() => {
          session.codexInspectionTimer = undefined;
          if (sessions.get(key) !== session || session.terminal === null) return;
          const state = session.terminalStatus?.state;
          const compacting = (session.terminalStatus === undefined || state === 'working') && codexCompacting(session.screen.text(), session.screen.cursor());
          if (compacting === session.codexCompacting) return;
          session.codexCompacting = compacting;
          notifyListeners(currentListeners(terminalStatusListeners), 'terminal status listener failed', ref,
            compacting ? { state: 'compacting' } : session.terminalStatus ?? null);
        }, BATCH_INTERVAL_MS);
      } : undefined);
      session.batcher.push(data);
      // Bound to the process generation: a replaced process's late output reports nothing.
      if (session.terminal === null || sessions.get(key) !== session) return;
      for (const report of session.terminal.feed(data)) {
        if (sessions.get(key) !== session) return;
        if (report.kind === 'codex') {
          notifyListeners(currentListeners(signalListeners), 'terminal signal listener failed', ref, report.signal);
        } else {
          if (report.qwen !== null) {
            notifyListeners(currentListeners(qwenStatusListeners), 'Qwen status listener failed', ref, report.qwen);
          }
          session.terminalStatus = report.status;
          if (report.status?.state !== 'working') session.codexCompacting = false;
          notifyListeners(currentListeners(terminalStatusListeners), 'terminal status listener failed', ref,
            session.codexCompacting ? { state: 'compacting' } : report.status);
        }
      }
    });

    ptyProcess.onExit((exit) => {
      const current = sessions.get(key) === session;
      session.terminal = null;
      if (session.codexInspectionTimer !== undefined) clearTimeout(session.codexInspectionTimer);
      if (current) session.batcher.drain();
      session.batcher.dispose();
      session.screen.dispose();
      // Процессы песочницы `own`, которые помощник не добил, переживают остановку: это надо видеть в журнале.
      if (exit.reap !== undefined && !exit.reap.ok) host.log.error('добивание песочницы own не удалось', { ref, ...exit.reap });
      try {
        if (!current) return;
        sessions.delete(key);
        host.busy(key, false);
        try {
          host.broadcast('pty.exit', { ref, exitCode: exit.exitCode, signal: exit.signal });
        } catch (error) {
          host.log.error('рассылка pty.exit упала', { ref, error: String(error) });
        }
        notifyListeners(Array.from(exitListeners), 'PTY exit listener failed', ref, exit);
      } finally {
        // Даже сбой рассылки не должен повесить stop().
        for (const resolve of session.stopWaiters) resolve(exit);
      }
    });

    // Последним: слушатель (methods/pty.ts) шлёт окнам pty.resync, и их pty.attach должен
    // уже застать ручку и обработчики процесса.
    notifyListeners(Array.from(startListeners), 'PTY start listener failed', ref);

    return toHandle(session);
  }

  /** Каждый слушатель — в своём try/catch: один упавший не мешает остальным и пути выхода PTY. */
  function notifyListeners<Args extends unknown[]>(
    listeners: Iterable<(...args: Args) => void>,
    label: string,
    ...args: Args
  ): void {
    for (const listener of listeners) {
      try {
        listener(...args);
      } catch (error) {
        host.log.error(label, { ref: args[0], error: String(error) });
      }
    }
  }

  function get(ref: SessionRef): PtyHandle | undefined {
    const session = sessions.get(refKey(ref));
    return session === undefined ? undefined : toHandle(session);
  }

  /**
   * `draft` — только ввод человека: смена его черновика или снятие черновика хоста его
   * Enter, ⌃C, ⌃U. Печать хоста его не шлёт — иначе ожидание Enter приняло бы
   * собственную вставку за ввод человека.
   */
  function forwardDraftChange(session: Session, before: boolean, hostBefore: boolean): void {
    if (session.draft.hasDraft === before && session.draft.hasHostDraft === hostBefore) return;
    const hasDraft = session.draft.hasDraft || session.draft.hasHostDraft;
    // По снимку подписчиков: будильник на этом же событии печатает указатель, и его
    // `typeAndSubmit` подписывается на draft посреди рассылки — живой `Set` отдал бы
    // ему то же событие, и собственный Enter отменился бы вводом, которого не было.
    for (const listener of Array.from(draftListeners)) listener(session.ref, hasDraft);
  }

  // Настоящие перегрузки функции, а не одна сигнатура с объединением: у
  // объекта-литерала для одного метода нельзя объявить несколько сигнатур
  // вызова, а `on('output', ...)` должен разрешать `listener` именно по
  // значению `event`, а не принимать все три формы сразу.
  function on(event: 'output', listener: OutputListener): () => void;
  function on(event: 'exit', listener: ExitListener): () => void;
  function on(event: 'start', listener: StartListener): () => void;
  function on(event: 'draft', listener: DraftListener): () => void;
  function on(event: 'host-draft', listener: HostDraftListener): () => void;
  function on(event: 'signal', listener: SignalListener): () => void;
  function on(event: 'program-status', listener: QwenStatusListener): () => void;
  function on(event: 'terminal-status', listener: TerminalStatusListener): () => void;
  function on(
    event: 'output' | 'exit' | 'start' | 'draft' | 'host-draft' | 'signal' | 'program-status' | 'terminal-status',
    listener: PtyListener,
  ): () => void {
    if (event === 'output') {
      const typed = listener as OutputListener;
      outputListeners.add(typed);
      return () => outputListeners.delete(typed);
    }
    if (event === 'exit') {
      const typed = listener as ExitListener;
      exitListeners.add(typed);
      return () => exitListeners.delete(typed);
    }
    if (event === 'start') {
      const typed = listener as StartListener;
      startListeners.add(typed);
      return () => startListeners.delete(typed);
    }
    if (event === 'host-draft') {
      const typed = listener as HostDraftListener;
      hostDraftListeners.add(typed);
      return () => hostDraftListeners.delete(typed);
    }
    if (event === 'signal') {
      const typed = listener as SignalListener;
      signalListeners.add(typed);
      return () => signalListeners.delete(typed);
    }
    if (event === 'program-status') {
      const typed = listener as QwenStatusListener;
      qwenStatusListeners.add(typed);
      return () => qwenStatusListeners.delete(typed);
    }
    if (event === 'terminal-status') {
      const typed = listener as TerminalStatusListener;
      terminalStatusListeners.add(typed);
      return () => terminalStatusListeners.delete(typed);
    }
    const typed = listener as DraftListener;
    draftListeners.add(typed);
    return () => draftListeners.delete(typed);
  }

  return {
    start,
    get,
    list: () => Array.from(sessions.values()).map(toHandle),

    write(ref, data, authorization) {
      const session = requireSession(ref);
      if (session.guest && authorization !== GUEST_INPUT) throw new Error('Guest PTY requires verified input');
      if (session.provider === 'grok' && !terminalOwnsInput(session)) return;
      if (isSubmit(session, data)) session.submittedAt = Date.now();
      session.process.write(data);
    },

    input(ref, data, authorization) {
      const session = requireSession(ref);
      if (session.guest && authorization !== OWNER_INPUT) throw new Error('Guest PTY rejects raw input');
      // Ввод владельца поверх неотправленной вставки хоста испортил бы письмо: его знаки и Enter
      // ушли бы в чужой текст. Журнальная отправка заново проверит поле после снятия черновика.
      if (session.guest && authorization === OWNER_INPUT && session.draft.hasHostDraft) return;
      if (session.provider === 'grok' && !terminalOwnsInput(session)) return;
      session.inputRevision++;
      session.rawInputRevision++;
      const kimiSubmit = session.kimiNative === true && isKimiSubmitKey(data);
      if (isSubmit(session, data)) session.submittedAt = Date.now();
      const before = session.draft.hasDraft;
      const hostBefore = session.draft.hasHostDraft;
      // Track native queue/steer like Return without changing any bytes sent.
      // The Kimi screen gate still checks the actual editor before host input.
      // Only a key typed into a visible composer of the native Grok TUI can start a draft. A key typed into a dialog,
      // recognized or not, is its answer: nothing of it stays in the composer, and no Enter follows that would clear it.
      const view = session.grokTerminal === true ? session.screen.text() : undefined;
      const intoComposer = view === undefined || (grokComposer(view) !== undefined && grokMenu(view) === undefined);
      if (intoComposer) session.draft.input(kimiSubmit ? '\r' : data);
      session.process.write(data);
      forwardDraftChange(session, before, hostBefore);
    },

    setHostDraft(ref, value) {
      // Процесса уже нет — снимать нечего: у нового процесса сессии черновик свой, пустой.
      const session = sessions.get(refKey(ref));
      if (session === undefined || session.draft.hasHostDraft === value) return;
      if (value) session.draft.markHost();
      else session.draft.clearHost();
      for (const listener of Array.from(hostDraftListeners)) listener(ref, value);
    },

    resize(ref, cols, rows) {
      const session = requireSession(ref);
      if (session.provider === 'grok' && !terminalOwnsInput(session)) return;
      session.inputRevision++;
      session.cols = cols;
      session.rows = rows;
      session.process.resize(cols, rows);
      session.screen.resize(cols, rows);
    },

    snapshot(ref) {
      const session = requireSession(ref);
      return { snapshot: session.screen.snapshot(), cols: session.cols, rows: session.rows };
    },

    screenText(ref, rows) {
      return sessions.get(refKey(ref))?.screen.text(rows);
    },

    async stop(ref, options = {}) {
      const session = requireSession(ref);
      const graceMs = options.graceMs ?? DEFAULT_GRACE_MS;

      const exit = new Promise<ExitInfo>((resolve) => session.stopWaiters.push(resolve));
      session.process.kill('SIGHUP');
      const timer = setTimeout(() => session.process.kill('SIGKILL'), graceMs);
      try {
        return await exit;
      } finally {
        clearTimeout(timer);
      }
    },

    on,
  };
}
