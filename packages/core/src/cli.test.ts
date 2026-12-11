import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { writeClaudeSessions } from '../test/claude-sessions.js';
import type { SchemaReportResult } from './schema-report.js';

const run = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(here, 'cli.ts');
/** Загрузчик tsx для `node --import`: тот же приём, что в `work/store.test.ts`. */
const tsxLoader = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
/** Три выдуманные сессии Claude во временном каталоге (`test/claude-sessions.ts`). */
let FIXTURES = '';

beforeAll(async () => {
  FIXTURES = await mkdtemp(path.join(tmpdir(), 'parley-cli-sessions-'));
  await writeClaudeSessions(FIXTURES);
});

afterAll(async () => {
  await rm(FIXTURES, { recursive: true, force: true });
});

/**
 * Запускаем исходник через tsx: тест проверяет контракт, а не артефакт сборки. Напрямую через node, а не
 * `pnpm exec tsx`: дом теста подменён (`test/sandbox-home.ts`), и pnpm, поставленный через corepack, при каждом
 * запуске заново скачивал бы себя (около 20 МБ) в этот временный дом.
 */
async function runCli(args: string[], env = process.env): Promise<{ stdout: string; stderr: string; code: number }> {
  try {
    const { stdout, stderr } = await run(process.execPath, ['--import', tsxLoader, CLI, ...args], {
      cwd: path.join(here, '..', '..', '..'),
      env,
      maxBuffer: 32 * 1024 * 1024,
      timeout: 15_000,
    });
    return { stdout, stderr, code: 0 };
  } catch (error) {
    const failure = error as { stdout?: string; stderr?: string; code?: number };
    return { stdout: failure.stdout ?? '', stderr: failure.stderr ?? '', code: failure.code ?? 1 };
  }
}

const cli = (...args: string[]) => runCli(args);

describe('parley-core CLI', () => {
  it('читает локаль Parley для справки и ошибок, сохраняет команды и stdout JSON', async () => {
    const home = await mkdtemp(path.join(tmpdir(), 'parley-cli-locale-'));
    const env = { ...process.env, PARLEY_HOME: home };
    try {
      await mkdir(path.join(home, 'desktop'));
      await writeFile(path.join(home, 'desktop', 'ui.json'), JSON.stringify({ locale: 'ru' }));
      const help = await runCli(['--help'], env);
      expect(help).toMatchObject({ stdout: '', code: 0 });
      expect(help.stderr).toContain('список сессий, новые сначала');
      expect(help.stderr).toContain('parley-core work map --work <id> [--cwd <path>]');
      expect(help.stderr).toContain('--role <source:name> | --agent <name>');
      const invalid = await runCli(['work', 'new'], env);
      expect(invalid).toMatchObject({ stdout: '', code: 1 });
      expect(invalid.stderr).toContain('Укажите --title <value>');

      const args = ['index', '--root', FIXTURES];
      const russian = await runCli(args, env);
      const english = await cli(...args);
      expect(russian.code).toBe(0);
      expect(english.code).toBe(0);
      expect(russian.stdout).toBe(english.stdout);
      expect(JSON.parse(russian.stdout)).toHaveLength(3);
      expect((await cli('--help')).stderr).toContain('list of sessions, newest first');
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }, 60_000);

  it('index печатает в stdout только JSON', async () => {
    const { stdout, code } = await cli('index', '--root', FIXTURES);
    expect(code).toBe(0);

    const index = JSON.parse(stdout);
    expect(index).toHaveLength(3);
    expect(index[0]).toHaveProperty('primaryModel');
    expect(index[0]).toHaveProperty('subsessionCount');
    expect(Object.keys(index[0].tokens)).toEqual(['input', 'output', 'cacheRead', 'cacheWrite']);
  }, 60_000);

  it('session отдаёт сессию с подсессиями', async () => {
    const { stdout, code } = await cli('session', 'session-1', '--root', FIXTURES);
    expect(code).toBe(0);

    const tree = JSON.parse(stdout);
    expect(tree.session.id).toBe('session-1');
    expect(tree.subsessions).toHaveLength(1);
  }, 60_000);

  it('неизвестная сессия — ошибка в stderr и ненулевой код', async () => {
    const { stdout, stderr, code } = await cli('session', 'нет-такой', '--root', FIXTURES);
    expect(code).toBe(1);
    expect(stdout).toBe('');
    expect(stderr).toContain('was not found');
  }, 60_000);

  it('неизвестная команда не печатает JSON', async () => {
    const { stdout, code } = await cli('чепуха');
    expect(code).toBe(1);
    expect(stdout).toBe('');
  }, 60_000);
});

describe('parley-core schema', () => {
  it('отчёт по схеме печатается в stdout как JSON', async () => {
    const { stdout, code } = await cli('schema', '--root', FIXTURES);
    expect(code).toBe(0);

    const result = JSON.parse(stdout) as SchemaReportResult;
    // Три файла сессий и пять файлов подсессий (один подагент и четыре агента workflow); journal.jsonl не в счёте.
    expect(result.files).toBe(8);
    expect(result.records).toBeGreaterThan(100);
    expect(result.report['user']?.count).toBeGreaterThan(0);
    // Мапы с путями схлопнуты: в именах полей путей быть не должно.
    const names = Object.values(result.report).flatMap((type) => Object.keys(type.fields));
    expect(names.some((name) => name.includes('/'))).toBe(false);
  }, 60_000);

  it('неизвестный провайдер отвергается', async () => {
    const { stdout, stderr, code } = await cli('schema', '--provider', 'выдумка');
    expect(code).toBe(1);
    expect(stdout).toBe('');
    expect(stderr).toContain('Unknown provider');
  }, 60_000);
});
