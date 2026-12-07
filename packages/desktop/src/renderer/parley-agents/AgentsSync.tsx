import { useEffect } from 'react';
import { useHostStore } from '../store/host.js';
import { hostMethods } from '../lib/capabilities.js';
import { resetParleyAgents, useParleyAgentsStore } from './agents-store.js';
import type { AgentsBridge } from './agents-store.js';

/**
 * Держит список агентов свежим: читает при появлении `agents.list` у хоста и при каждом переподключении,
 * перечитывает по `agents.changed` с `what: 'agents'`; запуски — по `what: 'runs'`. Старый хост без метода — ни одного вызова.
 * Метод `agents.list` в общий список обязательных не входит: у старого хоста вкладка просто пуста.
 */
export function AgentsSync({ bridge }: { bridge: AgentsBridge }): null {
  const status = useHostStore(s => s.status);
  const connections = useHostStore(s => s.connections);
  const methods = hostMethods(status);
  const supported = methods.has('agents.list');
  const runsSupported = supported && methods.has('agents.runs');

  useEffect(() => {
    useParleyAgentsStore.setState({ supported });
    if (!supported) { resetParleyAgents(); return; }
    void useParleyAgentsStore.getState().load(bridge);
  }, [bridge, supported, connections]);

  // Запуски читаются при подключении и по `agents.changed` с `runs`; таймеров опроса нет. Хост без `agents.runs` — ни одного вызова.
  useEffect(() => {
    if (!runsSupported) { useParleyAgentsStore.setState({ runs: [] }); return; }
    void useParleyAgentsStore.getState().loadRuns(bridge);
  }, [bridge, runsSupported, connections]);

  useEffect(() => {
    if (!supported) return;
    return bridge.on('agents.changed', event => {
      if (event.what === 'agents') void useParleyAgentsStore.getState().load(bridge);
      if (event.what === 'runs' && runsSupported) void useParleyAgentsStore.getState().loadRuns(bridge);
    });
  }, [bridge, supported, runsSupported]);

  return null;
}
