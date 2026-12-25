/**
 * Готовность провайдера к автономному запуску агента (план агентов, задача 3.4). Одна функция решает и допуск запуска
 * (`RunExecutorDeps.ready`, `agents.runNow`), и ответ `agentModes.reads` в `providers.list`: окно и исполнитель не могут
 * разойтись. Песочницу Codex, Kimi и Qwen сверх неё спрашивают `agent-modes.ts` и исполнитель (`admit`).
 *
 * Сначала `unsupported` и `custom-command` из `agentRunBlock` (ни готовности, ни пробы), затем обычная готовность
 * провайдера (ключ, вход, CLI на месте), её причина как есть. Версия CLI на решение не влияет (m-14808).
 * Тексты отказов — для человека: каждый говорит, что сделать.
 */

import { agentRunBlock } from '@parley/core';
import type { AgentRunBlock, ProviderEntry } from '@parley/core';

export interface AgentRunReadyDeps {
  /** Обычная готовность провайдера: причина отказа или `null` (то же, с чего начинается готовность помощника). */
  ready(entry: ProviderEntry): Promise<string | null>;
}

/** Текст отказа по коду причины `agentRunBlock`. */
export function agentRunBlockText(entry: ProviderEntry, block: AgentRunBlock): string {
  switch (block) {
    case 'unsupported':
      return `${entry.label} cannot run agents without a person yet. Choose another provider.`;
    case 'custom-command':
      return `${entry.label} runs a custom command instead of the built-in CLI, so Parley will not run it without a person. Use the built-in provider.`;
    case 'address':
      return `Parley cannot confine ${entry.label} at its address, so it will not run it without a person. Choose another provider.`;
  }
}

/**
 * Решение «может ли провайдер запускать агента без человека»: запись, затем причина обычной готовности (`notReady`).
 * Возвращает предложение для человека или `null`: запуск разрешён.
 */
export function agentRunReason(entry: ProviderEntry, notReady: string | null): string | null {
  const block = agentRunBlock(entry);
  return block === null ? notReady : agentRunBlockText(entry, block);
}

/** Причина отказа или `null`: запуск разрешён. Готовность спрашивается только у годной записи. */
export function createAgentRunReady(deps: AgentRunReadyDeps): (entry: ProviderEntry) => Promise<string | null> {
  return async (entry) => agentRunReason(entry, agentRunBlock(entry) === null ? await deps.ready(entry) : null);
}
