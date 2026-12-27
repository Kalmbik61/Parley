import { useEffect } from 'react';
import { useHostStore } from '../store/host.js';
import { hostMethods } from '../lib/capabilities.js';
import { resetParleyAgents, subscribeRunSessionChanges, useParleyAgentsStore } from './agents-store.js';
import type { AgentsBridge } from './agents-store.js';

/**
 * Держит список агентов свежим: читает при появлении `agents.list` у хоста и при каждом переподключении,
 * перечитывает по `agents.changed` с `what: 'agents'`; запуски — по `what: 'runs'`; расписания — по `what: 'schedules'` и по `what: 'runs'` (последний запуск и признак «идёт» живут в строке расписания). Старый хост без метода — ни одного вызова.
 * Метод `agents.list` в общий список обязательных не входит: у старого хоста вкладка просто пуста.
 */
export function AgentsSync({ bridge }: { bridge: AgentsBridge }): null {
  const status = useHostStore(s => s.status);
  const connections = useHostStore(s => s.connections);
  const methods = hostMethods(status);
  const supported = methods.has('agents.list');
  const runsSupported = supported && methods.has('agents.runs');
  const activitySupported = supported && methods.has('agents.activity');
  const schedulesSupported = supported && methods.has('agents.schedules');
  const proposalsSupported = supported && methods.has('agents.proposals');
  const changesSupported = supported && methods.has('agents.changes');

  useEffect(() => {
    useParleyAgentsStore.setState({ supported });
    if (!supported) { resetParleyAgents(); return; }
    void useParleyAgentsStore.getState().load(bridge);
  }, [bridge, supported, connections]);

  // Запуски читаются при подключении и по `agents.changed` с `runs`; таймеров опроса нет. Хост без `agents.runs` — ни одного вызова.
  useEffect(() => {
    if (!runsSupported) { useParleyAgentsStore.getState().clearRuns(); return; }
    void useParleyAgentsStore.getState().loadRuns(bridge);
  }, [bridge, runsSupported, connections]);

  // Активность объединяет запуски и записи диспетчера, в том числе вне открытой галереи.
  useEffect(() => {
    const { clearActivity, loadActivity } = useParleyAgentsStore.getState();
    if (!activitySupported) { clearActivity(); return; }
    const read = (): void => { void loadActivity(bridge); };
    const agents = bridge.on('agents.changed', event => { if (event.what !== 'run-steps') read(); });
    const dispatch = bridge.on('board.dispatch.changed', read);
    const cards = bridge.on('backlog.changed', read);
    const sessions = subscribeRunSessionChanges(bridge, read);
    window.addEventListener('focus', read);
    read();
    return () => {
      agents(); dispatch(); cards(); sessions();
      window.removeEventListener('focus', read);
      clearActivity();
    };
  }, [bridge, activitySupported, connections]);

  // Расписания — так же: при подключении и по событию, без опроса; хост без `agents.schedules` — ни одного вызова.
  useEffect(() => {
    if (!schedulesSupported) { useParleyAgentsStore.getState().clearSchedules(); return; }
    void useParleyAgentsStore.getState().loadSchedules(bridge);
  }, [bridge, schedulesSupported, connections]);

  // Предложения читаются там же, где список агентов: при подключении и по `agents.changed` с `agents`; таймера нет.
  useEffect(() => {
    if (!proposalsSupported) { useParleyAgentsStore.setState({ proposals: [] }); return; }
    void useParleyAgentsStore.getState().loadProposals(bridge);
  }, [bridge, proposalsSupported, connections]);

  useEffect(() => {
    if (!changesSupported) { useParleyAgentsStore.getState().clearChanges(); return; }
    void useParleyAgentsStore.getState().loadChanges(bridge);
  }, [bridge, changesSupported, connections]);

  useEffect(() => {
    if (!supported) return;
    return bridge.on('agents.changed', event => {
      if (event.what === 'agents') {
        void useParleyAgentsStore.getState().load(bridge);
        if (proposalsSupported) void useParleyAgentsStore.getState().loadProposals(bridge);
      }
      if (event.what === 'changes' && changesSupported) void useParleyAgentsStore.getState().loadChanges(bridge);
      if (event.what === 'runs' && runsSupported) void useParleyAgentsStore.getState().loadRuns(bridge);
      if ((event.what === 'schedules' || event.what === 'runs') && schedulesSupported) void useParleyAgentsStore.getState().loadSchedules(bridge);
    });
  }, [bridge, supported, runsSupported, schedulesSupported, proposalsSupported, changesSupported]);

  return null;
}
