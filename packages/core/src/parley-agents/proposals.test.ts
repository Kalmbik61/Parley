import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { agentsDir } from './catalog.js';
import { agentFileText } from './file.js';
import { AGENT_PROPOSALS_MAX, listAgentProposals, proposeAgent, takeAgentProposal } from './proposals.js';

let home: string;
beforeEach(async () => { home = await mkdtemp(path.join(tmpdir(), 'parley-proposals-')); });
afterEach(async () => { await rm(home, { recursive: true, force: true }); });

const input = (stem = 'reviewer') => ({ stem, name: 'Reviewer', description: 'Reviews.', tools: ['files' as const], instructions: 'Do it.\n', why: 'Often', by: null });
const file = () => path.join(agentsDir(home), 'proposals.json');

it('предложение сохраняется и читается; файл с режимом 0600', async () => {
  expect(await proposeAgent({ ...input(), by: { workId: 'w-1', sessionId: 's-1' } }, home)).toEqual({ status: 'pending', id: 'ap-01' });
  const [saved] = await listAgentProposals(home);
  expect(saved).toMatchObject({ id: 'ap-01', stem: 'reviewer', by: { workId: 'w-1', sessionId: 's-1' } });
  expect(Number.isNaN(Date.parse(saved!.createdAt))).toBe(false);
  expect((await stat(file())).mode & 0o777).toBe(0o600);
});

it('дубль по имени файла даёт duplicate с номером и ничего не пишет', async () => {
  await proposeAgent(input(), home);
  expect(await proposeAgent(input(), home)).toEqual({ status: 'duplicate', id: 'ap-01' });
  expect(await listAgentProposals(home)).toHaveLength(1);
});

it('существующий агент даёт exists и ничего не пишет', async () => {
  await mkdir(agentsDir(home), { recursive: true });
  await writeFile(path.join(agentsDir(home), 'reviewer.md'), agentFileText({ name: 'R', description: 'D', tools: [], instructions: 'x\n' }));
  expect(await proposeAgent(input(), home)).toEqual({ status: 'exists' });
  expect(await listAgentProposals(home)).toEqual([]);
});

it('двадцать предложений — следующее full', async () => {
  for (let index = 0; index < AGENT_PROPOSALS_MAX; index += 1) await proposeAgent(input(`a${index}`), home);
  expect(await proposeAgent(input('more'), home)).toEqual({ status: 'full' });
  expect(await listAgentProposals(home)).toHaveLength(AGENT_PROPOSALS_MAX);
});

it('параллельные предложения не теряются, номера разные', async () => {
  const results = await Promise.all([1, 2, 3, 4].map(n => proposeAgent(input(`p${n}`), home)));
  expect(new Set(results.map(row => (row as { id: string }).id)).size).toBe(4);
  expect(await listAgentProposals(home)).toHaveLength(4);
});

it('take удаляет и возвращает; неизвестный номер — null; номер не повторяется', async () => {
  await proposeAgent(input('a'), home);
  await proposeAgent(input('b'), home);
  expect((await takeAgentProposal('ap-02', home))?.stem).toBe('b');
  expect(await takeAgentProposal('ap-02', home)).toBeNull();
  expect(await takeAgentProposal('ap-99', home)).toBeNull();
  expect((await listAgentProposals(home)).map(row => row.id)).toEqual(['ap-01']);
  expect(await proposeAgent(input('c'), home)).toEqual({ status: 'pending', id: 'ap-03' });
});

it('битый и чужой файл читается как пустой, следующее предложение его перезаписывает', async () => {
  await mkdir(agentsDir(home), { recursive: true });
  for (const text of ['{ not json', '[]', '{"version":2,"counter":1,"proposals":[]}']) {
    await writeFile(file(), text);
    expect(await listAgentProposals(home)).toEqual([]);
  }
  expect(await proposeAgent(input(), home)).toEqual({ status: 'pending', id: 'ap-01' });
  expect(await listAgentProposals(home)).toHaveLength(1);
});
