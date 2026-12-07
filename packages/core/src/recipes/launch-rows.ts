import type { ExpandedRecipeAgent, RecipeAgentView } from './types.js';

/** Строка `providers.list`, нужная для запуска: то же, что окну (`EffortSource` и доступность). */
export interface LaunchProviderInfo {
  id: string;
  available: boolean;
  family?: string | null;
  models?: ReadonlyArray<{ id: string; efforts?: ReadonlyArray<{ id: string }> | null }> | null;
  effort?: boolean;
}

export interface RecipeLaunchRow {
  /** `null` — роли нет (статус `role-missing`). */
  role: string | null;
  roleMissing: string | null;
  /** `null` — «по умолчанию»: решает вызывающий. */
  provider: string | null;
  providerTouched: boolean;
  model: string | null;
  modelTouched: boolean;
  effort: string | null;
  effortTouched: boolean;
  worktree: boolean;
  lead: boolean;
  status: ExpandedRecipeAgent['status'] | 'read-only-on-grok';
}

/** Прежние три уровня — `LEGACY_EFFORTS` core: провайдер без списка, модель вне списка или без поля `efforts`. */
const LEGACY_LEVELS: ReadonlyArray<{ id: string }> = [{ id: 'low' }, { id: 'medium' }, { id: 'high' }];

/** Модель, если она есть в списке провайдера; иначе `null` — `Default` (как `chosenModel` окна). */
export function launchModel(model: string | null, info: LaunchProviderInfo | undefined): string | null {
  // У Qwen Code нет каталога моделей: набранный id уходит как есть, синтаксис проверит хост.
  if (info?.family === 'qwen' && (info.models ?? []).length === 0) return model;
  return model !== null && (info?.models ?? []).some((option) => option.id === model) ? model : null;
}

/** Уровни выбора для модели (`null` — «Default»): правило `effortChoices` окна и `effortsFor` core, по строке провайдера. */
function effortLevels(info: LaunchProviderInfo | undefined, model: string | null): ReadonlyArray<{ id: string }> | null {
  if (info?.effort !== true) return null;
  const list = info.models ?? [];
  if (list.length === 0) return LEGACY_LEVELS;
  const levelsOf = (option: (typeof list)[number] | undefined): ReadonlyArray<{ id: string }> | null =>
    option?.efforts === undefined ? LEGACY_LEVELS : option.efforts;
  if (model !== null) {
    const levels = levelsOf(list.find((option) => option.id === model));
    return levels === null || levels.length === 0 ? null : levels;
  }
  const sets = list
    .map((option) => levelsOf(option))
    .filter((levels): levels is ReadonlyArray<{ id: string }> => levels !== null && levels.length > 0);
  const [first, ...rest] = sets;
  if (first === undefined) return null;
  const shared = first.filter((level) => rest.every((levels) => levels.some((other) => other.id === level.id)));
  return shared.length === 0 ? null : shared;
}

/** Уровень, если он есть среди уровней модели; иначе `null` (как `chosenEffort` окна). */
export function launchEffort(model: string | null, effort: string | null, info: LaunchProviderInfo | undefined): string | null {
  if (effort === null) return null;
  return effortLevels(info, launchModel(model, info))?.some((level) => level.id === effort) === true ? effort : null;
}

/**
 * Строки запуска рецепта — правила `applyRecipe` диалога и фильтры `startAgents`, в одном месте.
 * `providers: null` — доступность неизвестна, разрешённый провайдер берётся.
 */
export function recipeLaunchRows(
  entry: { agents: readonly RecipeAgentView[] },
  options: { providers: readonly LaunchProviderInfo[] | null; fallbackProvider: string | null },
): RecipeLaunchRow[] {
  const { providers, fallbackProvider } = options;
  const available = (id: string): boolean => providers === null || providers.find((provider) => provider.id === id)?.available === true;
  const rows = entry.agents.map((agent): RecipeLaunchRow => {
    const choice = agent.choice;
    const resolvedProvider = agent.resolved?.provider ?? null;
    const missing = agent.status === 'role-missing';
    const provider = choice.provider ?? (resolvedProvider !== null && available(resolvedProvider) ? resolvedProvider : fallbackProvider);
    return {
      role: missing ? null : choice.role,
      roleMissing: missing ? choice.role : null,
      provider,
      providerTouched: choice.provider !== undefined,
      model: choice.model ?? null,
      modelTouched: choice.model !== undefined,
      effort: choice.effort ?? null,
      effortTouched: choice.effort !== undefined,
      worktree: choice.worktree,
      lead: choice.lead,
      status: provider === 'grok' && agent.resolved?.readOnly === true ? 'read-only-on-grok' : agent.status,
    };
  });
  // Ни одной ведущей строки — ведущая первая (`applyRecipe`).
  if (rows.length > 0 && !rows.some((row) => row.lead)) rows[0] = { ...rows[0]!, lead: true };
  return rows;
}
