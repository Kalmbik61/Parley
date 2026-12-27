import { randomUUID } from 'node:crypto';
import { constants } from 'node:os';
import { refKey, type SessionRef } from '@parley/protocol';
import { HostError } from '../errors.js';
import type { NativeFailure } from '../activity/activity-service.js';
import type { FeedService } from '../feed/feed-service.js';
import type { ExitInfo, PtyProcess } from '../pty/pty-process.js';
import {
  createGrokTransport, GrokAcpError, grokAccountFailureMessage,
  type GrokConfigEvent, type GrokMcpServer, type GrokTransportOptions,
} from './transport.js';

type Feed = Pick<FeedService, 'grokPrompt' | 'grokUpdate' | 'grokRequest' | 'grokRequestClosed' | 'grokTurnEnd' | 'grokDisconnect'> & {
  grokStart(ref: SessionRef, run: string, options?: { mergeHistory?: boolean; firstContext?: string }): Promise<{ replayHistory: boolean }>;
  grokFinishHistory?(ref: SessionRef, run: string, sessionId: string, turnCount: number | undefined): void;
};
type Transport = ReturnType<typeof createGrokTransport>;
type NativeActivity = 'ready' | 'working' | 'blocked' | 'ended';
export interface GrokRuntimeState {
  readonly generation: number;
  readonly owner: 'chat' | 'terminal' | 'switching';
  readonly sessionId: string | null;
  /** Host ACP busy state. A native Terminal's idle state is not observable by the host. */
  readonly busy: boolean;
  readonly configOptions: NonNullable<GrokConfigEvent['configOptions']>;
  readonly modes?: NonNullable<GrokConfigEvent['modes']>;
  readonly models?: NonNullable<GrokConfigEvent['models']>;
  readonly currentModeId?: string;
}

interface OpenOptions {
  command: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  mcpServers: readonly GrokMcpServer[];
  savedId: string | null;
  replayHistory?: boolean;
  /** A trusted guest on Windows: the ACP agent approves every tool call itself. */
  alwaysApprove?: true;
  handoff?: number;
  /** Unix shared TUI. When set, connect resumes or loads `savedId` and never calls session/new. */
  leaderSocket?: string;
  /** True while that TUI is still the session PTY. */
  tuiAlive?: () => boolean;
  /** Quiet/new context accompanies the first real turn. It never creates a turn by itself. */
  firstContext?: string;
}

interface Opened {
  generation: number;
  sessionId: string;
  process: PtyProcess;
}

interface Runtime {
  ref: SessionRef;
  feedRun: string;
  profile: string;
  reservedId: string | null;
  handoff?: number;
  generation: number;
  transport?: Transport;
  id?: string;
  ready: boolean;
  busy: boolean;
  configuring: boolean;
  stopping: boolean;
  closing?: Promise<void>;
  turn: number;
  config: Pick<GrokRuntimeState, 'configOptions' | 'modes' | 'models' | 'currentModeId'>;
  configListeners: Set<() => void>;
  pending: Set<string>;
  exit?: ExitInfo;
  exitListeners: Set<(event: ExitInfo) => void>;
  firstContext?: string;
  restartTimer?: ReturnType<typeof setTimeout>;
}

interface Options {
  feed: Feed;
  transport?: (opts: GrokTransportOptions) => Transport;
  observeAuth?: (signedIn: boolean) => void;
  activity?: (ref: SessionRef, state: NativeActivity, detail?: string, failure?: NativeFailure) => void;
  refuseScheduledPrompt?(ref: SessionRef, kind: 'approval' | 'question'): boolean;
  onState?: (ref: SessionRef, state: GrokRuntimeState | null) => void;
}

const SUBSCRIBER_RESTART_MS = 250;
const failureLabels = {
  start: 'Grok could not start an ACP session',
  restore: 'Grok could not restore this saved conversation',
  turn: 'Grok could not complete this turn',
  configure: 'Grok could not change this setting',
};
const safeRpcMethods = new Set([
  'initialize', 'session/new', 'session/load', 'session/resume', 'session/prompt',
  'session/cancel', 'session/close', 'session/set_mode', 'session/set_config_option',
]);

function safeHostError(error: unknown, phase: keyof typeof failureLabels): HostError {
  // Preserve internal host decisions (for example a refused history merge), not messages from the prompt.
  if (error instanceof HostError && phase !== 'turn') return error;
  const label = failureLabels[phase];
  const retained = phase === 'restore' ? ' Its session ID was kept.' : '';
  if (!(error instanceof GrokAcpError)) return new HostError('conflict', label + '.' + retained);

  const method = error.method !== undefined && safeRpcMethods.has(error.method) ? error.method : undefined;
  const rpcCode = Number.isSafeInteger(error.rpcCode) ? error.rpcCode : undefined;
  const details = { ...(method === undefined ? {} : { method }), ...(rpcCode === undefined ? {} : { rpcCode }) };
  const diagnostic = [method, ...(rpcCode === undefined ? [] : ['RPC ' + rpcCode])].filter(part => part !== undefined).join(', ');
  const account = grokAccountFailureMessage(error);
  if (account !== undefined) {
    return new HostError(error.code === 'sign-in' ? 'bad_request' : 'conflict',
      (phase === 'turn' ? label + '. ' : '') + account + retained, { reason: 'grok-' + error.code, ...details });
  }
  const specific = error.code === 'missing-cli' ? 'The Grok CLI was not found.'
    : error.code === 'busy' ? 'Grok is busy.'
    : error.code === 'not-ready' ? 'The Grok session is not ready.'
    : error.code === 'disconnected' ? 'The Grok connection closed.'
    : error.code === 'invalid' ? 'Grok received invalid session parameters.'
    : undefined;
  const message = specific !== undefined
    ? (phase === 'turn' || phase === 'restore' ? label + '. ' : '') + specific
    : label + (diagnostic === '' ? '.' : ' (' + diagnostic + ').');
  return new HostError(error.code === 'invalid' ? 'bad_request' : 'conflict', message + retained, details);
}

export function createGrokSessions(options: Options) {
  const live = new Map<string, Runtime>();
  const owners = new Map<string, GrokRuntimeState>();
  const transport = options.transport ?? createGrokTransport;
  let nextGeneration = Date.now() * 1_000;
  let stopped = false;
  const owns = (run: Runtime): boolean => live.get(refKey(run.ref)) === run;
  const stateOf = (run: Runtime): GrokRuntimeState | null => !run.ready || run.id === undefined ? null
    : { ...run.config, generation: run.generation, sessionId: run.id, busy: run.busy || run.configuring || run.stopping, owner: run.stopping ? 'switching' : 'chat' };
  function state(ref: SessionRef): GrokRuntimeState | null {
    const key = refKey(ref);
    const owner = owners.get(key);
    if (owner !== undefined) return owner;
    const run = live.get(key);
    return run === undefined ? null : stateOf(run);
  }
  const changed = (run: Runtime): void => {
    if (owns(run) && run.ready) options.onState?.(run.ref, state(run.ref));
  };

  function drop(run: Runtime): void {
    if (!owns(run)) return;
    live.delete(refKey(run.ref));
    for (const listener of run.configListeners) listener();
    options.feed.grokDisconnect(run.ref, run.feedRun);
    if (run.ready && !owners.has(refKey(run.ref))) options.onState?.(run.ref, null);
  }

  function authFailure(error: unknown): void {
    // Do not turn billing refusal, transport failure, or an API-key configuration into a sign-out.
    if (error instanceof GrokAcpError && error.code === 'sign-in' && error.reason === 'auth-required') options.observeAuth?.(false);
  }

  function claimed(run: Runtime, id: string): boolean {
    return [...live.values()].some(other => other !== run && other.profile === run.profile
      && (other.id === id || other.reservedId === id));
  }

  async function open(ref: SessionRef, spec: OpenOptions): Promise<Opened> {
    const key = refKey(ref);
    if (stopped) throw new HostError('conflict', 'The host is stopping Grok sessions.');
    if (spec.leaderSocket !== undefined && (spec.savedId === null || spec.savedId === '')) {
      throw new HostError('bad_request', 'Grok leader attach requires the conversation ID.');
    }
    if (spec.replayHistory === true && options.feed.grokFinishHistory === undefined) {
      throw new HostError('conflict', 'Cannot safely reconcile native Grok Terminal history.');
    }
    const handoff = owners.get(key);
    if (handoff !== undefined && (handoff.owner !== 'switching' || handoff.generation !== spec.handoff)) {
      throw new HostError('conflict', 'Grok Terminal still owns this conversation.');
    }
    if (live.has(key)) throw new HostError('conflict', 'Grok already owns this session.');
    const run: Runtime = {
      ref, feedRun: randomUUID(), generation: ++nextGeneration, profile: spec.env.GROK_HOME ?? '', reservedId: spec.savedId,
      ready: false, busy: false, configuring: false, stopping: false, turn: 0,
      config: { configOptions: [] }, configListeners: new Set(), pending: new Set(), exitListeners: new Set(),
      ...(spec.firstContext === undefined ? {} : { firstContext: spec.firstContext }),
      ...(spec.handoff === undefined ? {} : { handoff: spec.handoff }),
    };
    if (spec.savedId !== null && claimed(run, spec.savedId)) throw new HostError('conflict', 'Another Parley session already owns this Grok conversation.');
    live.set(key, run);
    try {
      const { replayHistory } = await options.feed.grokStart(ref, run.feedRun, {
        ...(spec.replayHistory === true ? { mergeHistory: true } : {}),
        ...(spec.firstContext === undefined ? {} : { firstContext: spec.firstContext }),
      });
      if (!owns(run) || run.stopping) throw new HostError('conflict', 'Grok startup was stopped.');
      const replay = spec.replayHistory ?? replayHistory;
      // A dead subscriber is not session death: the TUI pid stays, and the next attach resumes or loads.
      function startSubscriber(replayHistoryOnOpen: boolean): Transport {
        const client = transport({
          command: spec.command, cwd: spec.cwd, env: spec.env, mcpServers: spec.mcpServers,
          ...(spec.leaderSocket === undefined ? {} : { leaderSocket: spec.leaderSocket }),
          ...(spec.alwaysApprove === true ? { alwaysApprove: true as const } : {}),
          ...(spec.savedId === null ? {} : { restore: { sessionId: spec.savedId, ...(replayHistoryOnOpen ? { replayHistory: true } : {}) } }),
          onUpdate(update) {
            if (!owns(run) || run.stopping) return;
            options.feed.grokUpdate(ref, run.feedRun, update);
          },
          onConfig(event) {
            if (!owns(run) || run.stopping) return;
            run.config = {
              ...run.config,
              ...(event.configOptions === undefined ? {} : { configOptions: event.configOptions }),
              ...(event.modes === undefined ? {} : { modes: event.modes }),
              ...(event.models === undefined ? {} : { models: event.models }),
              ...(event.currentModeId === undefined ? {} : { currentModeId: event.currentModeId }),
            };
            for (const listener of run.configListeners) listener();
            changed(run);
          },
          onRequest(request) {
            if (!owns(run) || run.stopping) return;
            const kind = request.method === '_x.ai/ask_user_question' ? 'question' : 'approval';
            if (options.refuseScheduledPrompt?.(ref, kind) === true) return;
            run.pending.add(request.requestId);
            options.feed.grokRequest(ref, run.feedRun, request);
            options.activity?.(ref, 'blocked');
          },
          onRequestClosed(request) {
            if (!owns(run)) return;
            run.pending.delete(request.requestId);
            options.feed.grokRequestClosed(ref, run.feedRun, request);
            if (run.pending.size === 0 && run.busy && !run.stopping) options.activity?.(ref, 'working');
          },
          onExit(event) {
            if (run.transport !== undefined && run.transport !== client) return;
            const restart = spec.leaderSocket !== undefined && !run.stopping && owns(run) && spec.tuiAlive?.() === true;
            if (restart) {
              delete run.transport;
              clearTimeout(run.restartTimer);
              run.restartTimer = setTimeout(() => {
                delete run.restartTimer;
                if (!owns(run) || run.stopping || spec.tuiAlive?.() !== true) return;
                const next = startSubscriber(false);
                if (!owns(run) || run.stopping || spec.tuiAlive?.() !== true) {
                  void next.close().catch(() => {});
                  return;
                }
                run.transport = next;
                void next.connect().catch(() => {});
              }, SUBSCRIBER_RESTART_MS);
              run.restartTimer.unref?.();
              return;
            }
            if (!owns(run)) return;
            const signal = event.signal === null ? null : constants.signals[event.signal] ?? null;
            run.exit = { exitCode: event.exitCode ?? (signal === null ? 1 : 128 + signal), signal };
            drop(run);
            for (const listener of run.exitListeners) listener(run.exit);
            run.exitListeners.clear();
          },
        });
        return client;
      }
      const client = startSubscriber(replay === true);
      run.transport = client;
      const connected = await client.connect();
      if (!owns(run) || run.stopping || client.pid === undefined) throw new HostError('conflict', 'Grok exited while opening the session.');
      if (spec.savedId !== null && connected.sessionId !== spec.savedId) throw new HostError('conflict', 'Grok returned another conversation ID.');
      if (claimed(run, connected.sessionId)) throw new HostError('conflict', 'Another Parley session already owns this Grok conversation.');
      run.id = connected.sessionId;
      if (spec.replayHistory === true && connected.method !== 'session/load') {
        throw new HostError('conflict', 'Grok did not replay the saved Terminal conversation.');
      }
      if (connected.method === 'session/load') {
        options.feed.grokFinishHistory?.(ref, run.feedRun, run.id, connected.turnCount);
      }
      options.observeAuth?.(true);
      return {
        generation: run.generation,
        sessionId: run.id,
        process: {
          pid: client.pid,
          // This adapter owns process lifecycle only. It has no terminal data path.
          write() {}, resize() {}, onData: () => () => {},
          kill: () => { void closeRun(run).catch(() => {}); },
          onExit(listener) {
            if (run.exit !== undefined) {
              const exit = run.exit;
              queueMicrotask(() => listener(exit));
              return () => {};
            }
            run.exitListeners.add(listener);
            return () => run.exitListeners.delete(listener);
          },
        },
      };
    } catch (error) {
      authFailure(error);
      await closeRun(run).catch(() => {});
      throw safeHostError(error, spec.savedId === null ? 'start' : 'restore');
    }
  }

  function closeRun(run: Runtime): Promise<void> {
    clearTimeout(run.restartTimer);
    delete run.restartTimer;
    if (!run.stopping) {
      run.stopping = true;
      for (const listener of run.configListeners) listener();
      changed(run);
    }
    run.closing ??= Promise.resolve().then(async () => {
      try { await run.transport?.close(); }
      finally { drop(run); }
    });
    return run.closing;
  }

  function activate(ref: SessionRef, generation: number, firstPrompt?: string): void {
    const run = live.get(refKey(ref));
    if (run === undefined || run.id === undefined || run.generation !== generation || run.stopping) {
      throw new HostError('conflict', 'Grok exited before its session became active.');
    }
    if (run.ready) return;
    if (run.handoff !== undefined && owners.get(refKey(ref))?.generation === run.handoff) owners.delete(refKey(ref));
    run.ready = true;
    if (firstPrompt !== undefined && firstPrompt !== '') submit(ref, firstPrompt);
    else {
      options.activity?.(ref, 'ready');
      changed(run);
    }
  }

  function submit(ref: SessionRef, text: string): 'submitted' | 'busy' | 'blocked' {
    const key = refKey(ref);
    if (owners.has(key)) return 'blocked';
    const run = live.get(key);
    const client = run?.transport;
    if (!run?.ready || run.stopping || client === undefined) return 'blocked';
    if (run.busy || run.configuring) return 'busy';

    run.busy = true;
    const turn = ++run.turn;
    const prompt = run.firstContext ? `${run.firstContext}\n\n${text}` : text;
    delete run.firstContext;
    options.feed.grokPrompt(ref, run.feedRun, text);
    options.activity?.(ref, 'working');
    changed(run);
    let failure: NativeFailure | undefined;
    void client.prompt(prompt).then(
      ({ stopReason }) => {
        if (owns(run) && run.turn === turn) options.feed.grokTurnEnd(ref, run.feedRun, { stopReason });
      },
      (error: unknown) => {
        if (!owns(run) || run.turn !== turn) return;
        authFailure(error);
        const message = safeHostError(error, 'turn').message;
        // An RPC answer comes from the provider; a closed connection or a local refusal does not.
        if (error instanceof GrokAcpError && error.rpcCode !== undefined) failure = { error: error.code, text: message };
        options.feed.grokTurnEnd(ref, run.feedRun, { stopReason: 'error', message });
      },
    ).finally(() => {
      if (!owns(run) || run.turn !== turn) return;
      run.busy = false;
      if (!run.stopping) options.activity?.(ref, 'ended', undefined, failure);
      changed(run);
    });
    return 'submitted';
  }

  function matching(ref: SessionRef, generation: number | undefined): Runtime & { transport: Transport } {
    const run = live.get(refKey(ref));
    if (owners.has(refKey(ref)) || !run?.ready || run.stopping || run.transport === undefined || (generation !== undefined && run.generation !== generation)) {
      throw new HostError('conflict', 'This Grok session generation is not active.');
    }
    return run as Runtime & { transport: Transport };
  }

  async function configure(ref: SessionRef, generation: number | undefined, apply: (run: Runtime & { transport: Transport }) => Promise<void>): Promise<GrokRuntimeState> {
    const run = matching(ref, generation);
    if (run.busy || run.configuring) throw new HostError('conflict', 'Grok is busy.');
    run.configuring = true;
    changed(run);
    try {
      await apply(run);
      matching(ref, run.generation);
    } catch (error) {
      throw safeHostError(error, 'configure');
    } finally {
      run.configuring = false;
      changed(run);
    }
    return stateOf(run)!;
  }

  async function waitForConfig(run: Runtime, confirmed: () => boolean): Promise<void> {
    if (confirmed()) return;
    const accepted = await new Promise<boolean>(resolve => {
      const done = (ok: boolean) => {
        clearTimeout(timer);
        run.configListeners.delete(check);
        resolve(ok);
      };
      const check = () => {
        if (!owns(run) || run.stopping) done(false);
        else if (confirmed()) done(true);
      };
      const timer = setTimeout(() => done(false), 1500);
      timer.unref();
      run.configListeners.add(check);
      check();
    });
    if (!accepted) throw new HostError('conflict', 'Grok did not confirm the requested setting.');
  }

  return {
    open, activate, submit,
    async shutdown(): Promise<void> {
      stopped = true;
      await Promise.allSettled([...live.values()].map(closeRun));
    },
    close: async (ref: SessionRef) => {
      const run = live.get(refKey(ref));
      if (run !== undefined) await closeRun(run);
    },
    state,
    handoff: {
      begin(ref: SessionRef, generation: number): number {
        const previous = state(ref);
        if (previous?.generation !== generation || previous.busy || previous.owner === 'switching' || previous.sessionId === null) {
          throw new HostError('conflict', 'Grok ownership changed or the conversation is busy.');
        }
        const switching: GrokRuntimeState = { ...previous, owner: 'switching', busy: true, generation: ++nextGeneration };
        owners.set(refKey(ref), switching);
        options.onState?.(ref, switching);
        return switching.generation;
      },
      terminal(ref: SessionRef, ticket: number): GrokRuntimeState {
        const owner = owners.get(refKey(ref));
        if (owner?.generation !== ticket || owner.owner !== 'switching' || live.has(refKey(ref))) {
          throw new HostError('conflict', 'Grok Terminal cannot claim this generation.');
        }
        const terminal: GrokRuntimeState = { ...owner, owner: 'terminal', busy: false, configOptions: [] };
        owners.set(refKey(ref), terminal);
        options.onState?.(ref, terminal);
        return terminal;
      },
      release(ref: SessionRef, ticket: number): void {
        const key = refKey(ref);
        if (owners.get(key)?.generation !== ticket) return;
        owners.delete(key);
        // A takeover may fail before Chat closes. Re-publish the surviving process under a new generation,
        // since the renderer and API already fenced the pre-takeover generation.
        const surviving = live.get(key);
        if (surviving?.ready) surviving.generation = ++nextGeneration;
        options.onState?.(ref, state(ref));
      },
    },
    interrupt: (ref: SessionRef, generation?: number) => matching(ref, generation).transport.cancel(),
    setMode: (ref: SessionRef, mode: string, generation?: number) => configure(ref, generation, async (run) => {
      await run.transport.setMode(mode);
      await waitForConfig(run, () => (run.config.currentModeId ?? run.config.modes?.currentModeId) === mode);
    }),
    setConfigOption: (ref: SessionRef, configId: string, value: string, generation?: number) =>
      configure(ref, generation, async (run) => {
        await run.transport.setConfigOption(configId, value);
        await waitForConfig(run, () => run.config.configOptions.some(option => option.id === configId && option.currentValue === value));
      }),
  };
}
export type GrokSessions = ReturnType<typeof createGrokSessions>;
