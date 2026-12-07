import { RECIPE_STARTABLE_MODES } from './start-rules.js';
import type { ExpandedRecipeAgent, RecipeCatalog, RecipeDefinition } from './types.js';

/** Слова запроса, которые значат «все рецепты» (спека 4.2). */
export const RECIPE_SEARCH_ALIASES: readonly string[] = ['workflow', 'pipeline', 'recipe', 'recipes', 'parley workflow'];

export interface AgentRecipeRow {
  id: string;
  name: string;
  description: string;
  mode: RecipeDefinition['mode'];
  agents: Array<{ role: string; lead: boolean; worktree: boolean; status: ExpandedRecipeAgent['status'] }>;
  ready: boolean;
  startable: boolean;
}

const NO_MATCH_HINT = 'No recipe matches; list_roles {recipes: ""} lists all.';

/** Выжимка каталога для агента: без плейбука, с готовностью и допустимостью запуска. */
export function agentRecipeView(
  catalog: RecipeCatalog,
  query: string,
): { recipes: AgentRecipeRow[]; invalid: Array<{ id: string; file: string; reason: string }>; partial: boolean; hint?: string } {
  const text = query.trim().toLowerCase();
  const words = text === '' || RECIPE_SEARCH_ALIASES.includes(text) ? [] : text.split(/\s+/);
  const recipes: AgentRecipeRow[] = [];
  const invalid: Array<{ id: string; file: string; reason: string }> = [];
  for (const entry of catalog.entries) {
    if (entry.status === 'invalid') {
      invalid.push({ id: entry.id, file: entry.file, reason: entry.diagnostic.code });
      continue;
    }
    const { recipe } = entry;
    const haystack = `${recipe.id}\n${recipe.name}\n${recipe.description}`.toLowerCase();
    if (!words.every((word) => haystack.includes(word))) continue;
    const ready = entry.agents.every((agent) => agent.status === 'ready');
    recipes.push({
      id: recipe.id,
      name: recipe.name,
      description: recipe.description,
      mode: recipe.mode,
      agents: entry.agents.map(({ choice, status }) => ({ role: choice.role, lead: choice.lead, worktree: choice.worktree, status })),
      ready,
      startable: ready && RECIPE_STARTABLE_MODES.includes(recipe.mode),
    });
  }
  return {
    recipes,
    invalid,
    partial: catalog.partial,
    ...(recipes.length === 0 && text !== '' ? { hint: NO_MATCH_HINT } : {}),
  };
}
