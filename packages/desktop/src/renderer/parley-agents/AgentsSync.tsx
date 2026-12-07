import { useEffect } from 'react';
import { useHostStore } from '../store/host.js';
import { hostMethods } from '../lib/capabilities.js';
import { resetParleyAgents, useParleyAgentsStore } from './agents-store.js';
import type { AgentsBridge } from './agents-store.js';

/**
 * Держит список агентов свежим: читает при появлении `agents.list` у хоста и при каждом переподключении,
 * перечитывает по `agents.changed` с `what: 'agents'`. Старый хост без метода — ни одного вызова.
 * Метод `agents.list` в общий список обязательных не входит: у старого хоста вкладка просто пуста.
 */
export function AgentsSync({ bridge }: { bridge: AgentsBridge }): null {
  const status = useHostStore(s => s.status);
  const connections = useHostStore(s => s.connections);
  const supported = hostMethods(status).has('agents.list');

  useEffect(() => {
    useParleyAgentsStore.setState({ supported });
    if (!supported) { resetParleyAgents(); return; }
    void useParleyAgentsStore.getState().load(bridge);
  }, [bridge, supported, connections]);

  useEffect(() => {
    if (!supported) return;
    return bridge.on('agents.changed', event => {
      if (event.what === 'agents') void useParleyAgentsStore.getState().load(bridge);
    });
  }, [bridge, supported]);

  return null;
}
