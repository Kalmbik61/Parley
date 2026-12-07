import { expect, it } from 'vitest';
import { buildRoleCatalog } from '../roles/catalog.js';
import { BUILTIN_RECIPES } from './builtin.js';
import { expandRecipe, recipeCatalogView } from './catalog.js';
import { launchEffort, launchModel, recipeLaunchRows, type LaunchProviderInfo } from './launch-rows.js';
import { effortsFor, type ProviderEntry } from '../providers.js';
import type { RecipeAgentView } from './types.js';

const claude: LaunchProviderInfo = { id: 'claude', available: true };
const builtinView = (id: string): { agents: RecipeAgentView[] } => {
  const recipe = BUILTIN_RECIPES.find((item) => item.id === id)!;
  const view = recipeCatalogView({ entries: [{ status: 'valid', recipe, agents: expandRecipe(recipe, buildRoleCatalog()) }], partial: false, diagnostics: [] }).entries[0]!;
  if (view.status !== 'valid') throw new Error('fixture');
  return view;
};
const agent = (over: Partial<RecipeAgentView['choice']> = {}, view: Partial<RecipeAgentView> = {}): RecipeAgentView => ({
  choice: { role: 'builtin:executor', worktree: false, lead: false, ...over },
  status: 'ready',
  resolved: { provider: 'claude', model: null, effort: null, readOnly: false },
  ...view,
});

it('builtin:plan-build с доступным claude даёт четыре строки, ведущий — planner, worktree только у executor', () => {
  const entry = builtinView('builtin:plan-build');
  const rows = recipeLaunchRows(entry, { providers: [claude], fallbackProvider: null });
  expect(rows).toHaveLength(4);
  expect(rows.filter((row) => row.lead).map((row) => row.role)).toEqual(['builtin:planner']);
  expect(rows.filter((row) => row.worktree).map((row) => row.role)).toEqual(['builtin:executor']);
  // Провайдер строки — разрешённый провайдер роли, пока он доступен (иначе fallback, здесь `null`).
  expect(rows.map((row) => row.provider)).toEqual(entry.agents.map((a) => (a.resolved?.provider === 'claude' ? 'claude' : null)));
});

it('строка без своего провайдера при недоступном разрешённом получает fallbackProvider (или null)', () => {
  const entry = { agents: [agent()] };
  const down = [{ id: 'claude', available: false }];
  expect(recipeLaunchRows(entry, { providers: down, fallbackProvider: 'codex' })[0]!.provider).toBe('codex');
  expect(recipeLaunchRows(entry, { providers: down, fallbackProvider: null })[0]!.provider).toBeNull();
  expect(recipeLaunchRows(entry, { providers: null, fallbackProvider: null })[0]!.provider).toBe('claude');
});

it('явные провайдер, модель и усилие помечены Touched, незаданные — false и null', () => {
  const rows = recipeLaunchRows(
    { agents: [agent({ provider: 'codex', model: 'm', effort: 'high' }), agent()] },
    { providers: [claude, { id: 'codex', available: true }], fallbackProvider: null },
  );
  expect(rows[0]).toMatchObject({ provider: 'codex', providerTouched: true, model: 'm', modelTouched: true, effort: 'high', effortTouched: true });
  expect(rows[1]).toMatchObject({ providerTouched: false, model: null, modelTouched: false, effort: null, effortTouched: false });
});

it('launchModel и launchEffort — как chosenModel и chosenEffort окна', () => {
  const codex: LaunchProviderInfo = { id: 'codex', available: true, effort: true, models: [{ id: 'gpt', efforts: [{ id: 'low' }] }] };
  expect(launchModel('opus', codex)).toBeNull();
  expect(launchModel('gpt', codex)).toBe('gpt');
  expect(launchModel('anything', { id: 'qwen', available: true, family: 'qwen', models: [] })).toBe('anything');
  expect(launchEffort('gpt', 'high', codex)).toBeNull();
  expect(launchEffort('gpt', 'low', codex)).toBe('low');
  expect(launchEffort(null, 'low', { id: 'x', available: true })).toBeNull();
});

it('правило уровней совпадает с effortsFor core на одних данных', () => {
  const entry = {
    runner: { args: ['--effort', '{effort}', '--model', '{model}'] },
    models: [{ id: 'a', efforts: [{ id: 'low', label: 'L' }, { id: 'high', label: 'H' }] }, { id: 'b', efforts: [{ id: 'high', label: 'H' }] }, { id: 'c' }, { id: 'd', efforts: null }],
  } as unknown as ProviderEntry;
  const info: LaunchProviderInfo = { id: 'p', available: true, effort: true, models: entry.models ?? null };
  for (const model of ['a', 'b', 'c', 'd']) {
    const expected = effortsFor(entry, model)?.map((level) => level.id) ?? null;
    const actual = ['low', 'medium', 'high'].filter((level) => launchEffort(model, level, info) === level);
    expect(actual).toEqual((expected ?? []).filter((level) => ['low', 'medium', 'high'].includes(level)));
  }
});

it('роль parley:<имя> с провайдером рецепта даёт эту роль и провайдера', () => {
  const rows = recipeLaunchRows({ agents: [agent({ role: 'parley:scout', provider: 'codex' }, { resolved: { provider: 'codex', model: null, effort: null, readOnly: false } })] }, { providers: null, fallbackProvider: null });
  expect(rows[0]).toMatchObject({ role: 'parley:scout', provider: 'codex', status: 'ready' });
});

it('роль только для чтения на grok — read-only-on-grok', () => {
  const rows = recipeLaunchRows({ agents: [agent({}, { resolved: { provider: 'grok', model: null, effort: null, readOnly: true } })] }, { providers: null, fallbackProvider: null });
  expect(rows[0]!.status).toBe('read-only-on-grok');
});

it('role-missing даёт role null и roleMissing', () => {
  const rows = recipeLaunchRows({ agents: [agent({ role: 'codex:gone' }, { status: 'role-missing', resolved: null })] }, { providers: null, fallbackProvider: 'claude' });
  expect(rows[0]).toMatchObject({ role: null, roleMissing: 'codex:gone', status: 'role-missing', provider: 'claude' });
});

it('рецепт без ведущей строки делает ведущей первую', () => {
  const rows = recipeLaunchRows({ agents: [agent(), agent()] }, { providers: null, fallbackProvider: null });
  expect(rows.map((row) => row.lead)).toEqual([true, false]);
});
