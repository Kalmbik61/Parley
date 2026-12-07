/**
 * Готовность провайдера к автономному запуску агента (план агентов, задача 3.4). Одна функция решает и допуск запуска
 * (`RunExecutorDeps.ready`, `agents.runNow`), и флаг `agentRuns` в `providers.list`: окно и исполнитель не могут разойтись.
 *
 * Порядок от дешёвого к дорогому (`providers.list` спрашивает у каждого провайдера при каждом вызове):
 * 1) `unsupported` и `custom-command` из `agentRunBlock` — от версии не зависят, отвечают сразу: ни готовности, ни пробы;
 * 2) обычная готовность провайдера (ключ, вход, CLI на месте), её причина как есть;
 * 3) версия: из кэша, а пока кэш пуст — одна проба, как у `providers.list`; неизвестная или старая версия — отказ.
 * Тексты отказов — для человека: каждый говорит, что сделать.
 */

import { AGENT_RUN_MIN_VERSIONS, agentRunBlock } from '@parley/core';
import type { AgentRunBlock, ProviderEntry } from '@parley/core';

export interface AgentRunReadyDeps {
  /** Обычная готовность провайдера: причина отказа или `null` (то же, с чего начинается готовность помощника). */
  ready(entry: ProviderEntry): Promise<string | null>;
  /** Версия CLI из кэша хоста; `null` — не узнали. */
  version(command: string): string | null;
  /** Свежая проба версии; `null` — не удалось. */
  probe(command: string): Promise<string | null>;
}

/** Текст отказа по коду причины `agentRunBlock`. */
export function agentRunBlockText(entry: ProviderEntry, block: AgentRunBlock): string {
  switch (block) {
    case 'unsupported':
      return `${entry.label} cannot run agents without a person yet. Choose a Claude provider.`;
    case 'custom-command':
      return `${entry.label} runs a custom command instead of the built-in CLI, so Parley will not run it without a person. Use the built-in provider.`;
    case 'version-unknown':
      return `Parley could not read the ${entry.label} CLI version. Check that "${entry.runner.command}" runs in a terminal, then try again.`;
    case 'version-old':
      return `Update the ${entry.label} CLI to ${AGENT_RUN_MIN_VERSIONS[entry.runner.command] ?? 'the latest version'} or newer to run agents without a person.`;
  }
}

/** Причина отказа или `null`: запуск разрешён. */
export function createAgentRunReady(deps: AgentRunReadyDeps): (entry: ProviderEntry) => Promise<string | null> {
  return async (entry) => {
    // `agentRunBlock` проверяет семейство и команду раньше версии: с `null` эти два отказа не зависят от кэша.
    const fixed = agentRunBlock(entry, null);
    if (fixed === 'unsupported' || fixed === 'custom-command') return agentRunBlockText(entry, fixed);
    const notReady = await deps.ready(entry);
    if (notReady !== null) return notReady;
    const command = entry.runner.command;
    const version = deps.version(command) ?? (await deps.probe(command));
    const block = agentRunBlock(entry, version);
    return block === null ? null : agentRunBlockText(entry, block);
  };
}
