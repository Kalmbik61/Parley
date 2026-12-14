/**
 * Стор своих агентов Parley: список файлов агентов из дома и неверные файлы с причиной.
 * Подписками на хост управляет `AgentsSync`; здесь — чтение списка с защитой от запоздавших ответов.
 */
import { create } from 'zustand';
import { toast } from 'sonner';
import type { UseBoundStore, StoreApi } from 'zustand';
import { refKey, type SessionRef } from '@parley/protocol';
import type { AgentMode, AgentProposalView, AgentRunView, AgentSummary, ParleyAgentsMethodResults, ScheduleView } from '@parley/protocol';
import type { WindowWorkEntry, WorkSession } from '@parley/core';
import { PARLEY_AGENT_BUILDER_MODES, PARLEY_AGENT_BUILDER_TASK } from '@parley/core/parley-agent-templates';
import type { ParleyBridge } from '../../shared/bridge.js';
import { errorText, S } from '../../shared/strings.js';
import { useProvidersStore } from '../store/providers.js';
import { useUiStore } from '../store/ui.js';
import { useWorksStore } from '../store/works.js';
import { providerForMode } from './provider-for-mode.js';
import { hostSentence } from './run-text.js';

export type AgentsBridge = Pick<ParleyBridge, 'call' | 'on'>;
export type AgentsStatus = 'idle' | 'loading' | 'ready' | 'error';

/** Список Runs и счётчики зависят от очереди, согласий и вопросов, которые не меняют строку диспетчера. */
export function subscribeRunSessionChanges(bridge: AgentsBridge, refresh: () => void): () => void {
  const attention = new Map<string, boolean>();
  const offActivity = bridge.on('activity.changed', ({ ref, activity }) => {
    const key = refKey(ref);
    const waiting = activity.activity === 'blocked' || activity.need != null;
    if (attention.get(key) === waiting) return;
    attention.set(key, waiting);
    refresh();
  });
  const offWorks = useWorksStore.subscribe((next, previous) => {
    if (next.entries === previous.entries) return;
    if (next.entries.length !== previous.entries.length ||
        next.entries.some((entry, index) => entry.map.sessions !== previous.entries[index]?.map.sessions)) refresh();
  });
  const offConsents = bridge.on('consents.changed', refresh);
  return () => { offActivity(); offWorks(); offConsents(); };
}

/** Что человек отправил из Describe it. */
export interface BuilderInput {
  words: string;
  /** Режим будущего агента: `propose_agent` его не несёт. */
  mode: AgentMode;
  /** Провайдер сессии, которая пишет агента. */
  provider: string;
  /** Есть ли у этого провайдера терминал: без него сессия остаётся в сайдбаре. */
  terminal: boolean;
  projectPath: string;
  workId: string;
}

export interface BuilderState extends Omit<BuilderInput, 'projectPath' | 'workId'> {
  /** `null`, пока `sessions.create` не ответил или отказал. */
  ref: SessionRef | null;
  status: 'working' | 'creating' | 'closing' | 'failed';
  /** Только у `failed`: текст отказа хоста; без него — сессия не написала агента. */
  error?: string;
}

export interface ParleyAgentsState {
  supported: boolean;
  status: AgentsStatus;
  dir: string | null;
  agents: AgentSummary[];
  invalid: Array<{ file: string; code: string }>;
  /** Режимы, которые хост считает готовыми к созданию агента; старый хост не шлёт — fallback ['reads']. */
  modesReady: AgentMode[];
  /** Запуски, новые первыми — как их отдаёт `agents.runs`. */
  runs: AgentRunView[];
  /** Последнее чтение запусков не удалось: список может быть устаревшим. */
  runsFailed: boolean;
  /** Общая выдача активности в порядке хоста и независимые от её лимита счётчики. */
  activity: ParleyAgentsMethodResults['agents.activity'] | null;
  loadActivity(bridge: AgentsBridge): Promise<void>;
  clearActivity(): void;
  /** Расписания в порядке хоста и расход за сутки. `budget` остаётся `null` до первого успешного чтения. */
  schedules: ScheduleView[];
  budget: ParleyAgentsMethodResults['agents.schedules']['budget'] | null;
  /** Последнее чтение расписаний не удалось: список может быть устаревшим. */
  schedulesFailed: boolean;
  /** Предложения агентов, как их отдаёт `agents.proposals`; пусты, пока ответа не было или у хоста нет метода. */
  proposals: AgentProposalView[];
  /** Сессия, что пишет агента: живёт вне вкладки «Agents», уход с неё ничего не отменяет. */
  builder: BuilderState | null;
  startBuilder(bridge: AgentsBridge, input: BuilderInput): Promise<void>;
  /** Cancel: закрыть сессию и снять её предложение, если успело появиться. */
  cancelBuilder(bridge: AgentsBridge): Promise<void>;
  /** «Close session» после неудачи: предложение, если есть, остаётся в `Proposed by agents`. */
  closeBuilder(bridge: AgentsBridge): Promise<void>;
  /** Забыть состояние, сессию не трогая: она снова обычная. */
  clearBuilder(): void;
  load(bridge: AgentsBridge): Promise<void>;
  /** Чтение предложений: отказ — пустой список без ошибки на экране (хост старше окна). */
  loadProposals(bridge: AgentsBridge): Promise<void>;
  /** Предложение принято или отклонено: карточка уходит сразу, не дожидаясь перечтения. */
  removeProposal(id: string): void;
  loadSchedules(bridge: AgentsBridge): Promise<void>;
  /** Расписаний больше нет (у хоста нет метода): список пуст, ответ уже в пути отбрасывается. */
  clearSchedules(): void;
  loadRuns(bridge: AgentsBridge): Promise<void>;
  /** Запусков больше нет (у хоста нет метода): список пуст, ответ уже в пути отбрасывается. */
  clearRuns(): void;
}

/** Номер последнего запроса: ответ с другим номером запоздал и отбрасывается. */
let lastRequest = 0;
let lastRunsRequest = 0;
let lastActivityRequest = 0;
let lastSchedulesRequest = 0;
let lastProposalsRequest = 0;
let builderWatch: AbortController | null = null;

export const useParleyAgentsStore: UseBoundStore<StoreApi<ParleyAgentsState>> = create<ParleyAgentsState>((set, get) => ({
  supported: false,
  status: 'idle',
  dir: null,
  agents: [],
  invalid: [],
  modesReady: ['reads'],
  runs: [],
  runsFailed: false,
  activity: null,
  schedules: [],
  budget: null,
  schedulesFailed: false,
  proposals: [],
  builder: null,
  startBuilder: async (bridge, { projectPath, workId, ...input }) => {
    const current = get().builder;
    if (current !== null && current.status !== 'failed') return;
    builderWatch?.abort();
    const mine: BuilderState = { ...input, ref: null, status: 'working' };
    set({ builder: mine });
    try {
      const { ref } = await bridge.call('sessions.create', {
        projectPath,
        workId,
        provider: input.provider,
        label: 'Agent builder',
        task: `${PARLEY_AGENT_BUILDER_TASK}\n\n${PARLEY_AGENT_BUILDER_MODES[input.mode]}\n\nHuman's description:\n${input.words}`,
        parent: null,
      });
      if (get().builder !== mine) return;
      set({ builder: { ...mine, ref } });
      watchBuilder(bridge, ref);
    } catch (err: unknown) {
      if (get().builder !== mine) return;
      set({ builder: { ...mine, status: 'failed', error: hostSentence(err, S.parleyAgents.agentStart.startFailed) } });
    }
  },
  cancelBuilder: async (bridge) => {
    const builder = get().builder;
    if (builder === null || builder.ref === null || builder.status !== 'working') return;
    const { ref } = builder;
    // Наблюдение снимается первым: иначе закрытие сессии с предложением приняло бы агента.
    builderWatch?.abort();
    setBuilder(ref, { status: 'closing' });
    if (!await closeSession(bridge, ref)) {
      setBuilder(ref, { status: 'working' });
      watchBuilder(bridge, ref);
      return;
    }
    try {
      const { proposals } = await bridge.call('agents.proposals', {});
      for (const proposal of proposals.filter(row => isBy(row, ref))) {
        await bridge.call('agents.dismissProposal', { id: proposal.id });
        get().removeProposal(proposal.id);
      }
    } catch (err: unknown) {
      toast(hostSentence(err, S.parleyAgents.proposals.dismissFailed));
    }
    await dropWhenClosed(ref);
  },
  closeBuilder: async (bridge) => {
    const builder = get().builder;
    if (builder === null || builder.status !== 'failed') return;
    const { ref } = builder;
    if (ref === null || sessionOf(ref)?.lifecycle === 'closed') { set({ builder: null }); return; }
    setBuilder(ref, { status: 'closing' });
    if (!await closeSession(bridge, ref)) { setBuilder(ref, { status: 'failed' }); return; }
    await dropWhenClosed(ref);
  },
  clearBuilder: () => {
    builderWatch?.abort();
    builderWatch = null;
    set({ builder: null });
  },
  load: async (bridge) => {
    const id = ++lastRequest;
    // Прежний список остаётся на экране, пока читается новый: «loading» только у первого чтения.
    if (get().status !== 'ready') set({ status: 'loading' });
    try {
      const result = await bridge.call('agents.list', {});
      if (id !== lastRequest) return;
      set({ status: 'ready', dir: result.dir, agents: result.agents, invalid: result.invalid, modesReady: result.modesReady ?? ['reads'] });
    } catch {
      if (id !== lastRequest) return;
      set({ status: 'error' });
    }
  },
  loadProposals: async (bridge) => {
    const id = ++lastProposalsRequest;
    try {
      const result = await bridge.call('agents.proposals', {});
      if (id !== lastProposalsRequest) return;
      set({ proposals: result.proposals });
    } catch {
      if (id !== lastProposalsRequest) return;
      set({ proposals: [] });
    }
  },
  removeProposal: (id) => {
    // Ответ чтения, уже летящий в пути, мог ещё содержать эту карточку: отбрасываем его.
    lastProposalsRequest += 1;
    set({ proposals: get().proposals.filter(row => row.id !== id) });
  },
  loadRuns: async (bridge) => {
    const id = ++lastRunsRequest;
    try {
      const result = await bridge.call('agents.runs', {});
      if (id !== lastRunsRequest) return;
      set({ runs: result.runs, runsFailed: false });
    } catch {
      // Прежний список остаётся и помечен: следующее чтение, событие или Refresh перечитает его.
      if (id !== lastRunsRequest) return;
      set({ runsFailed: true });
    }
  },
  loadActivity: async (bridge) => {
    const id = ++lastActivityRequest;
    try {
      const activity = await bridge.call('agents.activity', { limit: 200 });
      if (id === lastActivityRequest) set({ activity });
    } catch {
      // Сохраняем последний ответ до следующего обновления.
    }
  },
  clearActivity: () => {
    lastActivityRequest += 1;
    set({ activity: null });
  },
  loadSchedules: async (bridge) => {
    const id = ++lastSchedulesRequest;
    try {
      const result = await bridge.call('agents.schedules', {});
      if (id !== lastSchedulesRequest) return;
      set({ schedules: result.schedules, budget: result.budget, schedulesFailed: false });
    } catch {
      // Прежний список остаётся и помечен: следующее чтение, событие или Refresh перечитает его.
      if (id !== lastSchedulesRequest) return;
      set({ schedulesFailed: true });
    }
  },
  clearSchedules: () => {
    lastSchedulesRequest += 1;
    set({ schedules: [], budget: null, schedulesFailed: false });
  },
  clearRuns: () => {
    lastRunsRequest += 1;
    set({ runs: [], runsFailed: false });
  },
}));

/** Сброс к пустому состоянию; запросы в полёте после него отбрасываются. */
export function resetParleyAgents(): void {
  useParleyAgentsStore.getState().clearBuilder();
  useParleyAgentsStore.getState().clearActivity();
  lastRequest += 1;
  lastRunsRequest += 1;
  lastSchedulesRequest += 1;
  lastProposalsRequest += 1;
  useParleyAgentsStore.setState({ status: 'idle', dir: null, agents: [], invalid: [], modesReady: ['reads'], proposals: [], runs: [], runsFailed: false, schedules: [], budget: null, schedulesFailed: false });
}

/** Ключ сессии, которую сайдбар прячет, пока она пишет агента; `null` — прятать некого. */
export function builderHiddenKey(state: ParleyAgentsState): string | null {
  return state.builder?.terminal === true && state.builder.ref !== null ? refKey(state.builder.ref) : null;
}

/** Предложение именно этой сессии. */
export function isBy(proposal: AgentProposalView, ref: SessionRef): boolean {
  return proposal.by?.workId === ref.workId && proposal.by.sessionId === ref.sessionId;
}

/** Сессия из снимка работ; `undefined` — её там нет. */
export function sessionIn(entries: WindowWorkEntry[], ref: SessionRef): WorkSession | undefined {
  const entry = entries.find(row => row.projectPath === ref.projectPath && row.map.work.id === ref.workId);
  return entry?.map.sessions.find(session => session.id === ref.sessionId);
}

const sessionOf = (ref: SessionRef): WorkSession | undefined => sessionIn(useWorksStore.getState().entries, ref);

/** Меняет состояние только своей сессии: пока шёл запрос, его могли сбросить или начать заново. */
function setBuilder(ref: SessionRef, patch: Partial<BuilderState>): void {
  const { builder } = useParleyAgentsStore.getState();
  if (builder?.ref === ref) useParleyAgentsStore.setState({ builder: { ...builder, ...patch } });
}

async function closeSession(bridge: AgentsBridge, ref: SessionRef): Promise<boolean> {
  try {
    await bridge.call('sessions.close', { ref });
    return true;
  } catch (err: unknown) {
    toast(hostSentence(err, S.parleyAgents.agentStart.closeFailed));
    return false;
  }
}

/** Снимок работ приходит позже ответа хоста: состояние снимаем с ним, иначе строка сессии мигнула бы в сайдбаре. */
async function dropWhenClosed(ref: SessionRef): Promise<void> {
  const closed = (): boolean => (sessionOf(ref)?.lifecycle ?? 'closed') === 'closed';
  if (!closed()) {
    await new Promise<void>(resolve => {
      const done = (): void => { off(); clearTimeout(timer); resolve(); };
      const off = useWorksStore.subscribe(() => { if (closed()) done(); });
      const timer = setTimeout(done, SNAPSHOT_WAIT_MS);
    });
  }
  if (useParleyAgentsStore.getState().builder?.ref === ref) useParleyAgentsStore.setState({ builder: null });
}

function watchBuilder(bridge: AgentsBridge, ref: SessionRef): void {
  builderWatch?.abort();
  const watch = new AbortController();
  builderWatch = watch;
  void waitForBuilderProposal(bridge, ref, watch.signal).then(proposal => {
    if (watch.signal.aborted) return;
    if (proposal === null) setBuilder(ref, { status: 'failed' });
    else void acceptBuilderProposal(bridge, ref, proposal);
  });
}

/** Зовётся только из `watchBuilder`, а тот разрешается один раз: двойного принятия нет. */
async function acceptBuilderProposal(bridge: AgentsBridge, ref: SessionRef, proposal: AgentProposalView): Promise<void> {
  const { builder, removeProposal, load } = useParleyAgentsStore.getState();
  if (builder?.ref !== ref) return;
  setBuilder(ref, { status: 'creating' });
  const provider = providerForMode(useProvidersStore.getState().providers, builder.mode, undefined, useUiStore.getState().ui.lastProvider);
  const failed = errorText('failed', S.errors.actions.saveAgent);
  try {
    const answer = await bridge.call('agents.acceptProposal', {
      id: proposal.id,
      edit: { mode: builder.mode, ...(provider === undefined ? {} : { provider }) },
    });
    if (answer.status === 'exists') { setBuilder(ref, { status: 'failed', error: failed }); return; }
  } catch (err: unknown) {
    console.warn('[parley] agents.acceptProposal', err);
    setBuilder(ref, { status: 'failed', error: hostSentence(err, failed) });
    return;
  }
  removeProposal(proposal.id);
  const closed = await closeSession(bridge, ref);
  await load(bridge);
  toast(S.parleyAgents.agentStart.created(proposal.name));
  if (closed) await dropWhenClosed(ref);
  else if (useParleyAgentsStore.getState().builder?.ref === ref) useParleyAgentsStore.setState({ builder: null });
}

const BUILDER_POLL_MS = 10_000;
/** Отчёт после предложения ждём не дольше: дальше принимаем без него. */
const REPORT_GRACE_MS = 30_000;
/** Сколько ждать снимок с закрытой сессией. */
const SNAPSHOT_WAIT_MS = 5_000;

/**
 * Готовое предложение этой сессии или `null` — она агента не написала. Готово: предложение есть и отчёт `done` (или
 * отчёта нет 30 с, или процесса больше нет). Неудача: `failed`, либо `done`, выход или закрытие без предложения.
 * Предела по времени нет: сессия видна, и вопрос к человеку не должен кончаться отказом.
 */
export function waitForBuilderProposal(bridge: AgentsBridge, ref: SessionRef, signal: AbortSignal): Promise<AgentProposalView | null> {
  if (signal.aborted) return Promise.resolve(null);
  const key = refKey(ref);

  return new Promise(resolve => {
    let finished = false;
    let listed = false;
    let proposal: AgentProposalView | null = null;
    let grace: ReturnType<typeof setTimeout> | null = null;
    let reading = false;
    let queued = false;

    const sessionState = (): 'running' | 'done' | 'over' | 'failed' => {
      const session = sessionOf(ref);
      // Только что созданной сессии в снимке может ещё не быть; пропавшая из него — кончена.
      if (session === undefined) return listed ? 'over' : 'running';
      listed = true;
      if (session.result === 'failed') return 'failed';
      if (session.result === 'done') return 'done';
      return session.lifecycle === 'closed' || session.lifecycle === 'sleeping' ? 'over' : 'running';
    };

    const finish = (result: AgentProposalView | null): void => {
      if (finished) return;
      finished = true;
      clearInterval(poll);
      if (grace !== null) clearTimeout(grace);
      offActivity();
      offWorks();
      signal.removeEventListener('abort', abort);
      resolve(result);
    };
    const abort = (): void => finish(null);

    /** `force` — не ждать прежнее чтение, даже если оно застряло. */
    const refresh = async (force = false): Promise<void> => {
      if (finished) return;
      const before = sessionState();
      if (before === 'failed') { finish(null); return; }
      if (reading && !force) { queued = true; return; }
      reading = true;
      queued = false;
      try {
        const { proposals } = await bridge.call('agents.proposals', {});
        if (finished) return;
        proposal = proposals.find(row => isBy(row, ref)) ?? null;
        const now = sessionState();
        if (now === 'failed') finish(null);
        else if (proposal !== null) {
          if (now === 'running') grace ??= setTimeout(() => finish(proposal), REPORT_GRACE_MS);
          else finish(proposal);
        } else if (before !== 'running') finish(null);
      } catch {
        // Следующая активность или таймер повторит чтение.
      } finally {
        reading = false;
        if (queued && !finished) void refresh();
      }
    };

    const poll = setInterval(() => { void refresh(true); }, BUILDER_POLL_MS);
    const offActivity = bridge.on('activity.changed', event => {
      if (refKey(event.ref) === key) void refresh();
    });
    let last = sessionState();
    const offWorks = useWorksStore.subscribe(() => {
      const next = sessionState();
      if (next === last) return;
      last = next;
      void refresh(true);
    });
    signal.addEventListener('abort', abort, { once: true });
    void refresh();
  });
}
