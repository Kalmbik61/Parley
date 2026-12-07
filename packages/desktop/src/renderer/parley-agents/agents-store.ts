/**
 * Стор своих агентов Parley: список файлов агентов из дома и неверные файлы с причиной.
 * Подписками на хост управляет `AgentsSync`; здесь — чтение списка с защитой от запоздавших ответов.
 */
import { create } from 'zustand';
import type { UseBoundStore, StoreApi } from 'zustand';
import type { AgentRunView, AgentSummary, ParleyAgentsMethodResults, ScheduleView } from '@parley/protocol';
import type { ParleyBridge } from '../../shared/bridge.js';

export type AgentsBridge = Pick<ParleyBridge, 'call' | 'on'>;
export type AgentsStatus = 'idle' | 'loading' | 'ready' | 'error';

export interface ParleyAgentsState {
  supported: boolean;
  status: AgentsStatus;
  dir: string | null;
  agents: AgentSummary[];
  invalid: Array<{ file: string; code: string }>;
  /** Запуски, новые первыми — как их отдаёт `agents.runs`. */
  runs: AgentRunView[];
  /** Последнее чтение запусков не удалось: список может быть устаревшим. */
  runsFailed: boolean;
  /** Расписания в порядке хоста и расход автономного времени за сутки; `budget` — `null`, пока ответа не было. */
  schedules: ScheduleView[];
  budget: ParleyAgentsMethodResults['agents.schedules']['budget'] | null;
  /** Последнее чтение расписаний не удалось: список может быть устаревшим. */
  schedulesFailed: boolean;
  load(bridge: AgentsBridge): Promise<void>;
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
let lastSchedulesRequest = 0;

export const useParleyAgentsStore: UseBoundStore<StoreApi<ParleyAgentsState>> = create<ParleyAgentsState>((set, get) => ({
  supported: false,
  status: 'idle',
  dir: null,
  agents: [],
  invalid: [],
  runs: [],
  runsFailed: false,
  schedules: [],
  budget: null,
  schedulesFailed: false,
  load: async (bridge) => {
    const id = ++lastRequest;
    // Прежний список остаётся на экране, пока читается новый: «loading» только у первого чтения.
    if (get().status !== 'ready') set({ status: 'loading' });
    try {
      const result = await bridge.call('agents.list', {});
      if (id !== lastRequest) return;
      set({ status: 'ready', dir: result.dir, agents: result.agents, invalid: result.invalid });
    } catch {
      if (id !== lastRequest) return;
      set({ status: 'error' });
    }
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
  lastRequest += 1;
  lastRunsRequest += 1;
  lastSchedulesRequest += 1;
  useParleyAgentsStore.setState({ status: 'idle', dir: null, agents: [], invalid: [], runs: [], runsFailed: false, schedules: [], budget: null, schedulesFailed: false });
}
