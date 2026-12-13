/**
 * Готовность провайдера к автономному запуску агента (план агентов, задача 3.4). Одна функция решает и допуск запуска
 * (`RunExecutorDeps.ready`, `agents.runNow`), и ответ `agentModes.reads` в `providers.list`: окно и исполнитель не могут
 * разойтись. Песочницу Codex, Kimi и Qwen сверх неё спрашивают `agent-modes.ts` и исполнитель (`admit`).
 *
 * Порядок от дешёвого к дорогому (`agentRunReason` — чистое решение, им пользуются `createAgentRunReady` и `agent-modes.ts`):
 * 1) `unsupported` и `custom-command` из `agentRunBlock` — от версии не зависят, отвечают сразу: ни готовности, ни пробы;
 * 2) обычная готовность провайдера (ключ, вход, CLI на месте), её причина как есть;
 * 3) версия: из кэша, а пока кэш пуст — одна проба, как у `providers.list`; неизвестная или старая версия — отказ.
 * Тексты отказов — для человека: каждый говорит, что сделать.
 */

import { agentRunBlock, agentRunMinVersion } from '@parley/core';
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
      return `${entry.label} cannot run agents without a person yet. Choose another provider.`;
    case 'custom-command':
      return `${entry.label} runs a custom command instead of the built-in CLI, so Parley will not run it without a person. Use the built-in provider.`;
    case 'version-unknown':
      return `Parley could not read the ${entry.label} CLI version. Check that "${entry.runner.command}" runs in a terminal, then try again.`;
    case 'version-old':
      return `Update the ${entry.label} CLI to ${agentRunMinVersion(entry) ?? 'the latest version'} or newer to run agents without a person.`;
  }
}

/** Два отказа, которые не зависят ни от готовности, ни от версии (`unsupported`, `custom-command`), или `null`. */
function fixedReason(entry: ProviderEntry): string | null {
  // `agentRunBlock` проверяет семейство и команду раньше версии: с `null` эти два отказа не зависят от кэша.
  const fixed = agentRunBlock(entry, null);
  return fixed === 'unsupported' || fixed === 'custom-command' ? agentRunBlockText(entry, fixed) : null;
}

/**
 * Решение «может ли провайдер запускать агента без человека» по трём готовым входам, без ввода-вывода: причина обычной
 * готовности (`notReady`: предложение или `null`) и версия CLI (`null` — не узнали). Порядок один для всех: сначала два
 * отказа, не зависящие ни от чего (`unsupported`, `custom-command`), затем готовность как есть, затем версия
 * (неизвестная, старая). Возвращает предложение для человека или `null`: запуск разрешён.
 */
export function agentRunReason(entry: ProviderEntry, notReady: string | null, version: string | null): string | null {
  const fixed = fixedReason(entry);
  if (fixed !== null) return fixed;
  if (notReady !== null) return notReady;
  const block = agentRunBlock(entry, version);
  return block === null ? null : agentRunBlockText(entry, block);
}

/** Причина отказа или `null`: запуск разрешён. Входы `agentRunReason` спрашиваются лениво, по одному и только когда нужны. */
export function createAgentRunReady(deps: AgentRunReadyDeps): (entry: ProviderEntry) => Promise<string | null> {
  return async (entry) => {
    const fixed = fixedReason(entry);
    if (fixed !== null) return fixed;
    const notReady = await deps.ready(entry);
    if (notReady !== null) return notReady;
    const command = entry.runner.command;
    return agentRunReason(entry, null, deps.version(command) ?? (await deps.probe(command)));
  };
}
