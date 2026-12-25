/**
 * Матрица вендоров (спецификация движка 2026-12-25, §8; задача 7.3ж). Каждая запись реестра на каждом виде этапа и в
 * обоих режимах либо получает план запуска с заданием, либо причину до старта. Новая запись без строки здесь роняет тест.
 */
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPendingSession, createWork, loadProviders, planLaunch, PROVIDERS, readMap, type FlowRunnerProblem } from '@parley/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hostText } from '../host-text.js';
import { createFlowReady } from './ready.js';

const MODES = ['ask', 'auto'] as const;
const STAGES = ['parse', 'develop', 'test', 'review'] as const;
/** Форма `provider/model` — та, что принимают все: OpenCode другой не берёт. */
const MODELS = [null, 'vendor/model'] as const;
type Outcome = 'starts' | FlowRunnerProblem;
/** Что бывает без модели в `ask` и `auto`, затем — с моделью. */
type Row = [Outcome, Outcome, Outcome, Outcome];

const all: Row = ['starts', 'starts', 'starts', 'starts'];
/** В Windows режим Grok берётся из его настроек: `ask` там не подтвердить. */
const grok: Row = process.platform === 'win32' ? ['mode', 'starts', 'mode', 'starts'] : all;
const MATRIX: Record<string, Row> = {
  claude: all, codex: all, glm: all, qwen: all, opencode: all, grok, kimi: all,
  // Своё подключение по адресу и дополнительный аккаунт подписки.
  'custom-mine': all, 'custom-claude-2': all,
  // Записи из providers.json: что в шаблоне есть, то и можно.
  'no-prompt': ['prompt', 'prompt', 'prompt', 'prompt'],
  'no-mcp': ['mcp', 'mcp', 'mcp', 'mcp'],
  'no-model': ['mode', 'starts', 'model', 'model'],
  complete: ['mode', 'starts', 'mode', 'starts'],
};
const REASONS = {
  prompt: (provider: string) => hostText('flowRunnerPrompt', { provider, slot: '{prompt}' }),
  mcp: (provider: string) => hostText('flowRunnerMcp', { provider, slot: '{mcpConfig}' }),
  model: (provider: string) => hostText('flowRunnerModel', { provider }),
  'model-name': (provider: string, model: string) => hostText('flowRunnerModelName', { provider, model }),
  mode: (provider: string) => hostText('flowRunnerMode', { provider }),
  settings: (provider: string) => hostText('flowRunnerSettings', { provider }),
};

const own = (badge: string, args: string[], extra: object = { mcpConfig: 'json-file' }): object => ({ badge, command: 'made-up', args, resumeArgs: args, ...extra });
const git = (...args: string[]): unknown => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-C', project, ...args], { stdio: 'ignore' });
const BRIEF = '## Your role\nDo it.\n\n## Task\nMake the button blue.\n';
let root = '';
let project = '';
let copies = 0;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'parley-flow-matrix-'));
  project = path.join(root, 'project');
  const home = path.join(root, 'home');
  await Promise.all([mkdir(project), mkdir(home)]);
  git('init', '-q');
  git('commit', '-q', '--allow-empty', '-m', 'base');
  // Настройки человека не читаются из настоящего дома.
  for (const [name, value] of Object.entries({ HOME: home, PARLEY_HOME: home, CODEX_HOME: path.join(home, '.codex'), KIMI_CODE_HOME: '', QWEN_HOME: '', PARLEY_SKILL_NAVIGATOR: '0' })) vi.stubEnv(name, value);
  vi.stubEnv('CLAUDE_CONFIG_DIR', undefined);
  await writeFile(path.join(home, 'providers.json'), JSON.stringify({
    'no-prompt': own('No prompt', ['{mcpConfig}']),
    'no-mcp': own('No MCP', ['{prompt}'], {}),
    'no-model': own('No model', ['{prompt}', '{mcpConfig}']),
    complete: own('Complete', ['{prompt}', '{mcpConfig}', '--model={model}']),
  }));
  await writeFile(path.join(home, 'custom-providers.json'), JSON.stringify({ version: 1, providers: [
    { id: 'custom-mine', label: 'Mine', preset: null, baseUrl: 'https://models.example.com', auth: 'bearer', models: { opus: 'a', sonnet: 'b', haiku: 'c', subagent: 'c' }, contextWindow: null, linkClaude: false },
    { kind: 'claude-account', id: 'custom-claude-2', label: '', link: false },
  ] }));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

it('таблица описывает каждую запись реестра', async () => {
  expect(Object.keys(await loadProviders()).sort()).toEqual(Object.keys(MATRIX).sort());
});

it.each(Object.keys(MATRIX))('%s на каждом этапе в обоих режимах стартует или называет причину до старта', async (provider) => {
  const entry = (await loadProviders())[provider]!;
  const ready = createFlowReady({ ready: async () => null, limits: () => null, trust: async () => null });
  for (const [at, model] of MODELS.entries()) {
    for (const [offset, permissionMode] of MODES.entries()) {
      const expected = MATRIX[entry.id]![at * 2 + offset]!;
      const problem = await ready(project, { provider: entry.id, model, permissionMode });
      const { work } = await createWork(project, { title: 'Blue button', flowTask: `${entry.id}-${at}-${offset}` });
      for (const stage of STAGES) {
        const where = `${entry.id} ${stage} ${permissionMode} ${model}`;
        const task = `${BRIEF}Stage: ${stage}.\n`;
        const id = await createPendingSession(project, work.id, { provider: entry.id, label: stage, task, origin: 'flow', flowAttempt: stage, ...(model === null ? {} : { model }) }, (map, sessionId) => {
          // Настоящая копия на своей ветке: часть адаптеров сверяет её до запуска.
          const [copy, branch] = [path.join(root, `copy-${copies++}`), `parley/${work.id}/${sessionId}`];
          git('worktree', 'add', '-q', '-b', branch, copy);
          map.sessions.find((session) => session.id === sessionId)!.worktree = { path: copy, branch, base: 'a'.repeat(40), createdAt: 'now' };
        });
        const session = (await readMap(project, work.id)).sessions.find((candidate) => candidate.id === id)!;
        const plan = planLaunch(project, work.id, session, { flow: { permissionMode }, ...(entry.family === 'grok' ? { grokAcp: true as const } : {}) });
        if (expected === 'starts') {
          expect(problem, where).toBeNull();
          const started = await plan;
          expect(started.deferredPrompt ?? started.args.find((arg) => arg === task), where).toBe(task);
        } else {
          expect(problem, where).toEqual({ reason: 'setup', text: expect.objectContaining({ english: REASONS[expected](entry.label, model ?? '').english }) as unknown });
          await expect(plan, where).rejects.toThrow();
        }
      }
    }
  }
}, 60_000);

it('имя модели, с которым запуск падает, названо до старта', async () => {
  const ready = createFlowReady({ ready: async () => null, limits: () => null, trust: async () => null });
  for (const [id, entry] of Object.entries(await loadProviders())) {
    for (const model of ['opus', 'two words']) {
      const problem = await ready(project, { provider: id, model, permissionMode: 'ask' });
      const refused = model === 'two words' || id === 'opencode';
      const text = hostText('flowRunnerModelName', { provider: entry.label, model }).english;
      if (MATRIX[id]![2] === 'starts') expect(problem, `${id} ${model}`).toEqual(refused ? { reason: 'setup', text: expect.objectContaining({ english: text }) as unknown } : null);
    }
  }
});

describe('Flow не знает имён вендоров', () => {
  /** Адаптер режима разрешений (7.3б): он и есть то место в Flow, где вендоры различаются. */
  const ADAPTER = 'flow-policy.ts';

  it('в flow-*.ts и host/src/flow/ нет ID вендоров строкой', async () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const work = path.resolve(here, '../../../core/src/work');
    const files = [
      ...(await readdir(here)).map((name) => path.join(here, name)),
      ...(await readdir(work)).filter((name) => name.startsWith('flow-') && name !== ADAPTER).map((name) => path.join(work, name)),
    ].filter((file) => file.endsWith('.ts') && !file.endsWith('.test.ts'));
    const literal = new RegExp(`['"\`](${Object.keys(PROVIDERS).join('|')})['"\`-]`);
    const found = await Promise.all(files.map(async (file) => (literal.test(await readFile(file, 'utf8')) ? path.basename(file) : null)));
    expect(files.length).toBeGreaterThan(8);
    expect(found.filter((name) => name !== null)).toEqual([]);
  });
});
