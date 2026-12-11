import { listParleyAgents } from '@parley/core';
import type { DispatchView } from '@parley/protocol';

type AgentMetadata = NonNullable<DispatchView['agent']>;

/** Синхронный снимок только полей, которые видны в записях диспетчера. */
export async function loadAgentCatalogCache(home: string) {
  const read = async () => new Map<string, AgentMetadata>(
    (await listParleyAgents(home)).agents.map(({ stem, name, color, mode }) => [stem, { stem, name, color, mode }]),
  );
  let snapshot = await read();
  let pending = Promise.resolve();

  return {
    lookup: (stem: string): AgentMetadata | null => snapshot.get(stem) ?? null,
    refresh() {
      const refreshed = pending.then(async () => { snapshot = await read(); });
      pending = refreshed.catch(() => {});
      return refreshed;
    },
  };
}
