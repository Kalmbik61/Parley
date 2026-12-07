import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { buildRoleCatalog } from '../roles/catalog.js';
import { agentRecipeView } from './agent-view.js';
import { listRecipeCatalog } from './catalog.js';

let root: string;
let project: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp('/private/tmp/parley-agent-view-'));
  project = path.join(root, 'checkout');
  await mkdir(path.join(project, '.parley', 'recipes'), { recursive: true });
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const catalog = (withProject = false) => listRecipeCatalog({ ...(withProject ? { projectPath: project } : {}), roles: buildRoleCatalog() });
const ids = (view: ReturnType<typeof agentRecipeView>) => view.recipes.map((row) => row.id);
const ALL = ['builtin:plan-build', 'builtin:review', 'builtin:debug'];

it('пустой запрос и синонимы без регистра дают все три встроенных рецепта', async () => {
  const cat = await catalog();
  for (const query of ['', 'Workflow', 'PIPELINE', 'parley workflow', '  recipes ']) {
    expect(ids(agentRecipeView(cat, query))).toEqual(ALL);
  }
});

it('review не запускается из-за режима free, plan-build и debug запускаются', async () => {
  const view = agentRecipeView(await catalog(), '');
  const by = (id: string) => view.recipes.find((row) => row.id === id);
  expect(by('builtin:review')).toMatchObject({ startable: false, ready: true });
  expect(by('builtin:plan-build')?.startable).toBe(true);
  expect(by('builtin:debug')?.startable).toBe(true);
});

it('запрос review даёт builtin:review и не даёт builtin:debug', async () => {
  const view = agentRecipeView(await catalog(), 'review');
  expect(ids(view)).toContain('builtin:review');
  expect(ids(view)).not.toContain('builtin:debug');
});

it('битый файл проекта попадает в invalid с кодом диагностики', async () => {
  await writeFile(path.join(project, '.parley', 'recipes', 'broken.md'), 'Broken body');
  const view = agentRecipeView(await catalog(true), '');
  expect(view.invalid).toEqual([{ id: 'project:broken', file: 'broken.md', reason: 'missing-frontmatter' }]);
});

it('в ответе нет плейбука; неизвестный запрос — пустой список и подсказка', async () => {
  const cat = await catalog();
  expect(JSON.stringify(agentRecipeView(cat, ''))).not.toContain('playbook');
  const none = agentRecipeView(cat, 'no-such-thing');
  expect(none.recipes).toEqual([]);
  expect(none.hint).toBe('No recipe matches; list_roles {recipes: ""} lists all.');
  expect(agentRecipeView(cat, '').hint).toBeUndefined();
});
