import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { agentsDir, listParleyAgents, readParleyAgent } from './catalog.js';
import { AGENT_DOCUMENT_MAX_BYTES, AGENTS_MAX, agentColor, agentFileText } from './file.js';

let home: string, dir: string;
beforeEach(async () => {
  home = await realpath(await mkdtemp('/private/tmp/parley-agents-'));
  dir = agentsDir(home);
});
afterEach(async () => { await rm(home, { recursive: true, force: true }); });
const text = (name = 'Agent', instructions = 'Do it.\n') => agentFileText({ name, description: 'Desc', tools: ['files'], instructions });

it('agentsDir — папка agents внутри дома', () => {
  expect(dir).toBe(path.join(home, 'agents'));
});

it('папки нет — пусто', async () => {
  expect(await listParleyAgents(home)).toEqual({ agents: [], invalid: [] });
  expect(await readParleyAgent('x', home)).toBeNull();
});

it('читает только .md в папке, порядок по имени; подпапки и прочие файлы пропускаются', async () => {
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'b.md'), text('B'));
  await writeFile(path.join(dir, 'a.md'), text('A'));
  await writeFile(path.join(dir, 'notes.txt'), text('T'));
  await mkdir(path.join(dir, 'sub'));
  await writeFile(path.join(dir, 'sub', 'c.md'), text('C'));
  const result = await listParleyAgents(home);
  expect(result.agents.map(a => a.id)).toEqual(['parley:a', 'parley:b']);
  expect(result.invalid).toEqual([]);
});

it('неверный файл попадает в invalid с кодом, верные остаются', async () => {
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'ok.md'), text());
  await writeFile(path.join(dir, 'broken.md'), 'no header');
  await writeFile(path.join(dir, 'bad name.md'), text());
  const result = await listParleyAgents(home);
  expect(result.agents.map(a => a.stem)).toEqual(['ok']);
  expect(result.invalid).toEqual([{ file: 'bad name.md', code: 'invalid-id' }, { file: 'broken.md', code: 'missing-frontmatter' }]);
});

it('символическая ссылка не читается', async () => {
  await mkdir(dir, { recursive: true });
  const foreign = path.join(home, 'foreign.md');
  await writeFile(foreign, text());
  await symlink(foreign, path.join(dir, 'alias.md'));
  const result = await listParleyAgents(home);
  expect(result.agents).toEqual([]);
  expect(result.invalid).toEqual([{ file: 'alias.md', code: 'unreadable' }]);
  expect(await readParleyAgent('alias', home)).toMatchObject({ status: 'invalid', code: 'unreadable' });
});

it('файл больше предела — file-too-large', async () => {
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'huge.md'), 'x'.repeat(AGENT_DOCUMENT_MAX_BYTES + 1));
  expect((await listParleyAgents(home)).invalid).toEqual([{ file: 'huge.md', code: 'file-too-large' }]);
});

it('больше AGENTS_MAX файлов — discovery-limit и первые по имени', async () => {
  await mkdir(dir, { recursive: true });
  const names = Array.from({ length: AGENTS_MAX + 5 }, (_, i) => `a${String(i).padStart(3, '0')}`);
  for (const name of names) await writeFile(path.join(dir, `${name}.md`), text(name));
  const result = await listParleyAgents(home);
  expect(result.agents).toHaveLength(AGENTS_MAX);
  expect(result.agents.map(a => a.stem)).toEqual(names.slice(0, AGENTS_MAX));
  expect(result.invalid).toEqual([{ file: '', code: 'discovery-limit' }]);
});

it('hash меняется при изменении байта', async () => {
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, 'h.md');
  await writeFile(file, text('A'));
  const first = await readParleyAgent('h', home);
  await writeFile(file, text('B'));
  const second = await readParleyAgent('h', home);
  expect(first?.status === 'valid' && second?.status === 'valid' && first.agent.hash !== second.agent.hash).toBe(true);
});

it('readParleyAgent: имя не по образцу не доходит до диска', async () => {
  expect(await readParleyAgent('../x', home)).toMatchObject({ status: 'invalid', stem: null, code: 'invalid-id' });
});

it('proposals.json рядом с файлами агентов не агент и не нечитаемый файл', async () => {
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'ok.md'), text());
  await writeFile(path.join(dir, 'proposals.json'), '{"version":1,"counter":0,"proposals":[]}');
  const result = await listParleyAgents(home);
  expect(result.agents.map(a => a.id)).toEqual(['parley:ok']);
  expect(result.invalid).toEqual([]);
});

it('агент session с tools читается; режим, цвет и провайдер на месте', async () => {
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'session.md'), agentFileText({
    name: 'Session agent', description: 'Works in a session', tools: ['files', 'git'], instructions: 'Do it.\n',
    mode: 'session', color: 'slate', provider: 'qwen',
  }));
  const result = await listParleyAgents(home);
  expect(result.agents).toHaveLength(1);
  expect(result.agents[0]).toMatchObject({
    stem: 'session', id: 'parley:session', mode: 'session', color: 'slate', provider: 'qwen', tools: ['files', 'git'],
  });
});

it('агент без режима и цвета читается с умолчаниями', async () => {
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'legacy.md'), text());
  const result = await listParleyAgents(home);
  expect(result.agents[0]).toMatchObject({ mode: 'reads', color: agentColor('legacy') });
  expect(result.agents[0]).not.toHaveProperty('provider');
});
