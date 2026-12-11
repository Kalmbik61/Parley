/**
 * Стор своих агентов Parley: список файлов агентов из дома и неверные файлы с причиной.
 * Подписками на хост управляет `AgentsSync`; здесь — чтение списка с защитой от запоздавших ответов.
 */
import { create } from 'zustand';
import type { UseBoundStore, StoreApi } from 'zustand';
import { refKey, type SessionRef } from '@parley/protocol';
import type { AgentMode, AgentProposalView, AgentRunView, AgentSummary, ParleyAgentsMethodResults, ScheduleView } from '@parley/protocol';
import type { ParleyBridge } from '../../shared/bridge.js';
import { useWorksStore } from '../store/works.js';

export type AgentsBridge = Pick<ParleyBridge, 'call' | 'on'>;
export type AgentsStatus = 'idle' | 'loading' | 'ready' | 'error';

type BuilderState =
  | { status: 'waiting' | 'missing'; ref: SessionRef }
  | { status: 'found'; ref: SessionRef; proposal: AgentProposalView };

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
  /** Общая выдача активности, новые первыми, и независимые от её лимита счётчики. */
  activity: ParleyAgentsMethodResults['agents.activity'] | null;
  loadActivity(bridge: AgentsBridge): Promise<void>;
  clearActivity(): void;
  /** Расписания в порядке хоста и расход автономного времени за сутки; `budget` — `null`, пока ответа не было. */
  schedules: ScheduleView[];
  budget: ParleyAgentsMethodResults['agents.schedules']['budget'] | null;
  /** Последнее чтение расписаний не удалось: список может быть устаревшим. */
  schedulesFailed: boolean;
  /** Предложения агентов, как их отдаёт `agents.proposals`; пусты, пока ответа не было или у хоста нет метода. */
  proposals: AgentProposalView[];
  /** Ожидание переживает переход во вкладку сессии, если builder задал вопрос. */
  builder: BuilderState | null;
  watchBuilder(bridge: AgentsBridge, ref: SessionRef): void;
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
  watchBuilder: (bridge, ref) => {
    builderWatch?.abort();
    const watch = new AbortController();
    builderWatch = watch;
    set({ builder: { status: 'waiting', ref } });
    void waitForBuilderProposal(bridge, ref, watch.signal).then(proposal => {
      if (watch.signal.aborted) return;
      builderWatch = null;
      set({ builder: proposal === null ? { status: 'missing', ref } : { status: 'found', ref, proposal } });
    });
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

const BUILDER_POLL_MS = 10_000;
const BUILDER_TIMEOUT_MS = 600_000;

/** Ждём только автора этой сессии. Чтение для builder не зависит от обновлений списка галереи. */
export function waitForBuilderProposal(bridge: AgentsBridge, ref: SessionRef, signal: AbortSignal): Promise<AgentProposalView | null> {
  if (signal.aborted) return Promise.resolve(null);
  const key = refKey(ref);
  const deadline = Date.now() + BUILDER_TIMEOUT_MS;
  const isClosed = (): boolean => {
    const entry = useWorksStore.getState().entries.find(row => row.projectPath === ref.projectPath && row.map.work.id === ref.workId);
    return entry?.map.sessions.some(session => session.id === ref.sessionId && session.lifecycle === 'closed') === true;
  };

  return new Promise(resolve => {
    let finished = false;
    let readsInFlight = 0;
    let queued = false;
    let closing = false;

    const finish = (proposal: AgentProposalView | null): void => {
      if (finished) return;
      finished = true;
      clearInterval(poll);
      clearTimeout(timeout);
      offActivity();
      offWorks();
      signal.removeEventListener('abort', abort);
      resolve(proposal);
    };
    const abort = (): void => finish(null);

    const refresh = async (final = false, scheduled = false): Promise<void> => {
      if (finished || closing) return;
      if (Date.now() >= deadline) { finish(null); return; }
      if (readsInFlight > 0 && !final && !scheduled) { queued = true; return; }
      // При закрытии делаем отдельное финальное чтение, даже если прежнее застряло.
      closing = final;
      queued = false;
      readsInFlight += 1;
      try {
        const { proposals } = await bridge.call('agents.proposals', {});
        if (finished || (closing && !final)) return;
        const proposal = proposals.find(row => row.by?.workId === ref.workId && row.by.sessionId === ref.sessionId);
        if (Date.now() >= deadline) finish(null);
        else if (proposal !== undefined) finish(proposal);
      } catch {
        // Пока сессия жива, следующая активность или таймер повторит чтение.
      } finally {
        readsInFlight -= 1;
        if (final) finish(null);
        else if (queued && readsInFlight === 0 && !finished && !closing) void refresh();
      }
    };

    const poll = setInterval(() => { void refresh(false, true); }, BUILDER_POLL_MS);
    const timeout = setTimeout(abort, BUILDER_TIMEOUT_MS);
    const offActivity = bridge.on('activity.changed', event => {
      if (refKey(event.ref) === key) void refresh();
    });
    const offWorks = useWorksStore.subscribe(() => {
      if (isClosed()) void refresh(true);
    });
    signal.addEventListener('abort', abort, { once: true });
    void refresh(isClosed());
  });
}
