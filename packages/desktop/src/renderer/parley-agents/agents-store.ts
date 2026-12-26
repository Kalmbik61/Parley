/**
 * Стор своих агентов Parley: список файлов агентов из дома и неверные файлы с причиной.
 * Подписками на хост управляет `AgentsSync`; здесь — чтение списка с защитой от запоздавших ответов.
 */
import { create } from 'zustand';
import type { UseBoundStore, StoreApi } from 'zustand';
import type { AgentChangeView, AgentMode, AgentProposalView, AgentRunView, AgentSummary, ParleyAgentsMethodResults, ScheduleView } from '@parley/protocol';
import { refKey } from '@parley/protocol';
import type { ParleyBridge } from '../../shared/bridge.js';
import { useWorksStore } from '../store/works.js';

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
  /** Изменения агентов, как их отдаёт `agents.changes`. */
  changes: AgentChangeView[];
  /** Отказ чтения — прежний список: строки с Undo не должны пропадать из-за одного сбоя. */
  loadChanges(bridge: AgentsBridge): Promise<void>;
  clearChanges(): void;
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
let lastChangesRequest = 0;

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
  changes: [],
  loadChanges: async (bridge) => {
    const id = ++lastChangesRequest;
    try {
      const result = await bridge.call('agents.changes', {});
      if (id === lastChangesRequest) set({ changes: result.changes });
    } catch {
      // Следующее событие, открытие вкладки или Refresh перечитает список.
    }
  },
  clearChanges: () => {
    lastChangesRequest += 1;
    set({ changes: [] });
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
  useParleyAgentsStore.getState().clearActivity();
  useParleyAgentsStore.getState().clearChanges();
  lastRequest += 1;
  lastRunsRequest += 1;
  lastSchedulesRequest += 1;
  lastProposalsRequest += 1;
  useParleyAgentsStore.setState({ status: 'idle', dir: null, agents: [], invalid: [], modesReady: ['reads'], proposals: [], runs: [], runsFailed: false, schedules: [], budget: null, schedulesFailed: false });
}
