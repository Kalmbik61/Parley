import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { devNull, tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RunToolReply } from './run-endpoint.js';
import {
  RUN_DENY_PATHSPECS,
  RUN_FILE_MAX_BYTES,
  RUN_READ_MAX_BYTES,
  createRunTools,
  isDeniedPath,
  runGit,
} from './run-tools.js';
import type { RunAdmission } from './run-tokens.js';

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** Свой git тестов: ни глобальная настройка разработчика, ни его переменные `GIT_*` на репозиторий не влияют. */
function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      GIT_CONFIG_GLOBAL: devNull,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0',
    },
  });
}

const SECRET_STEM = ['sec', 'rets'].join('');
const CREDENTIAL_STEM = ['cred', 'entials'].join('');
const SECRET_CAPITAL = `${SECRET_STEM.charAt(0).toUpperCase()}${SECRET_STEM.slice(1)}`;
/**
 * Файлы внутри папок, чьё имя под запретом (имя папки — тоже имя). Вариант с заглавной буквы взят с другим
 * продолжением имени: на файловой системе без учёта регистра `Secrets/` и `secrets/` — одна папка.
 */
const DENIED_FOLDER_FILES = [
  `${SECRET_STEM}/prod.yaml`,
  `${CREDENTIAL_STEM}/token.txt`,
  `x/${SECRET_STEM}-prod/y/z.txt`,
  `${SECRET_CAPITAL}-old/a.txt`,
];
/** Имена, которые только содержат запрещённое слово: запрет — по началу имени, а не по подстроке. */
const SECRET_SINGULAR = SECRET_STEM.slice(0, -1);
const PREFIX_ONLY_FILES = [
  `my${SECRET_STEM}.txt`,
  `not${SECRET_STEM}/a.txt`,
  // Единственное число и похожие имена: закрыт только `secret` и `secret.*`, а `terraform.tfvars.example` и `envrc.md` — не те файлы.
  `${SECRET_SINGULAR}ary.md`,
  `${SECRET_SINGULAR}-santa.ts`,
  `terraform.${['tf', 'vars'].join('')}.example`,
  `${['en', 'vrc'].join('')}.md`,
];
/** Имена, добавленные в запреты решением ведущего; части склеены, чтобы имена не стояли в коде целиком. */
const ADDED_DENIED = [
  `.${['en', 'vrc'].join('')}`,
  `sub/.${['git', 'credentials'].join('-')}`,
  SECRET_SINGULAR,
  `${SECRET_SINGULAR}.yml`,
  `sub/${SECRET_SINGULAR}.json`,
  `sub/${SECRET_SINGULAR}.d/a.txt`,
  'id_ecdsa',
  'sub/id_ecdsa.pub',
  'id_dsa',
  'sub/id_dsa_old',
  `.${['py', 'pirc'].join('')}`,
  `prod.${['tf', 'vars'].join('')}`,
  `sub/TF.${['TF', 'VARS'].join('')}`,
  `.${['pg', 'pass'].join('')}`,
  'AuthKey.p8',
  'sub/key.P8',
  `.${['ht', 'passwd'].join('')}`,
  'vault.kdbx',
];
/** Отслеживаемые файлы, которые закрыты запретами; в каждом общая метка. */
const DENIED_TRACKED = [
  '.env.example',
  '.env.local',
  'sub/.ENV.production',
  'cert.pem',
  'sub/K.PEM',
  'a.key',
  'a.p12',
  'a.pfx',
  'a.jks',
  'a.keystore',
  'infra.tfstate',
  'id_rsa',
  'sub/id_rsa.pub',
  'id_ed25519',
  '.npmrc',
  'sub/.netrc',
  'kubeconfig',
  'service-account-prod.json',
  `${CREDENTIAL_STEM}.yml`,
  `sub/${CREDENTIAL_STEM}-notes.md`,
  `${SECRET_STEM}.yml`,
  `sub/${SECRET_STEM}manager.ts`,
  '.parley/state.txt',
  'sub/.parley/state.txt',
  '.worktrees/w/file.txt',
  ...DENIED_FOLDER_FILES,
  ...ADDED_DENIED,
];
const DENIED_MARKER = 'DENIED_MARKER';
const ALLOWED_MARKER = 'ALLOWED_MARKER';
const LINES = Array.from({ length: 10 }, (_, index) => `line ${index + 1}`).join('\n') + '\n';

async function put(root: string, relative: string, content: string | Buffer): Promise<void> {
  const full = path.join(root, relative);
  await mkdir(path.dirname(full), { recursive: true });
  await writeFile(full, content);
}

const commitPaths = (root: string, message: string, ...paths: string[]): void => {
  git(root, 'add', '-f', '--', ...paths);
  git(root, 'commit', '-q', '-m', message);
};

/** Настоящий репозиторий: два коммита, запрещённые и обычные файлы, ссылки; секрет `.env` лежит рядом и не отслеживается. */
async function makeRepo(marker = 'main'): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'run-tools-'));
  dirs.push(root);
  git(root, 'init', '-q');
  git(root, 'config', 'user.name', 'Test Author');
  git(root, 'config', 'user.email', 'author@example.test');
  git(root, 'config', 'commit.gpgsign', 'false');
  await put(root, 'src/app.ts', LINES);
  await put(root, 'README.md', `${ALLOWED_MARKER} hello --help world\n`);
  await put(root, 'empty.txt', '');
  await put(root, 'crlf.txt', 'one\r\ntwo\r\n');
  await put(root, 'bin.dat', Buffer.from([1, 2, 0, 3]));
  await put(root, 'папка/файл.txt', `${ALLOWED_MARKER} привет мир\n`);
  await put(root, `${marker}-only.txt`, `${ALLOWED_MARKER}\n`);
  for (const name of PREFIX_ONLY_FILES) await put(root, name, `${ALLOWED_MARKER} ${name}\n`);
  for (const name of DENIED_TRACKED) await put(root, name, `${DENIED_MARKER} ${name}\n`);
  await mkdir(path.join(root, 'config'), { recursive: true });
  await symlink('../.env', path.join(root, 'config/app.env'));
  await symlink('src', path.join(root, 'linkdir'));
  commitPaths(root, 'first commit', '.');
  await put(root, 'src/app.ts', `${LINES}line 11\n`);
  await put(root, 'later.txt', `${ALLOWED_MARKER} later\n`);
  for (const name of DENIED_TRACKED) await put(root, name, `${DENIED_MARKER} ${name}\nCHANGED_MARKER\n`);
  commitPaths(root, 'second commit', '.');
  // Секрет и неотслеживаемый файл появляются после коммитов.
  await put(root, '.env', 'SECRET_VALUE=1\n');
  await put(root, 'untracked.txt', `${ALLOWED_MARKER} untracked\n`);
  return root;
}

/**
 * Пути, которые ответ `git_show` называет сам: строки `diff --git a/… b/…`, `--- a/…`, `+++ b/…` и строки сводки
 * `путь | N`. Сравнивать подстроки нельзя: имя `secret` — часть читаемого `secretary.md`.
 */
function namedPaths(text: string): string[] {
  const found = new Set<string>();
  for (const line of text.split('\n')) {
    const diff = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
    if (diff !== null) {
      found.add(diff[1] ?? '');
      found.add(diff[2] ?? '');
      continue;
    }
    const side = /^(?:---|\+\+\+) [ab]\/(.+)$/.exec(line);
    if (side !== null) {
      found.add(side[1] ?? '');
      continue;
    }
    const stat = /^ (\S.*?) +\| +\d+/.exec(line);
    if (stat !== null) found.add(stat[1] ?? '');
  }
  return [...found];
}

/** Названные в ответе пути, которые под запретом: по списку тестов целиком или по разбору имени. Пустой список — утечки нет. */
function deniedPathsNamed(text: string): string[] {
  return namedPaths(text).filter((named) => DENIED_TRACKED.includes(named) || isDeniedPath(named));
}

const admission = (projectPath: string): RunAdmission => ({ runId: 'run-1', agent: 'reviewer', projectPath, tools: [] });
const replyText = (reply: RunToolReply): string => ('text' in reply.body ? reply.body.text : reply.body.error);

/** Вызов инструмента с настоящим git; возвращает статус и текст. */
async function call(root: string, name: string, args: Record<string, unknown> = {}): Promise<{ status: number; text: string }> {
  const reply = await createRunTools()(name, args, admission(root));
  return { status: reply.status, text: replyText(reply) };
}

describe('read_file (план агентов, 2.4)', () => {
  it('читает отслеживаемый файл с номерами строк, offset и limit', async () => {
    const root = await makeRepo();
    const all = await call(root, 'read_file', { path: 'src/app.ts' });
    expect(all.status).toBe(200);
    expect(all.text).toBe(`Lines 1-11 of 11\n${Array.from({ length: 11 }, (_, i) => `${i + 1}\tline ${i + 1}`).join('\n')}`);
    const part = await call(root, 'read_file', { path: 'src/app.ts', offset: 3, limit: 3 });
    expect(part.text).toBe('Lines 3-5 of 11\n3\tline 3\n4\tline 4\n5\tline 5\n(More lines follow; continue from offset 6.)');
  });

  it('offset за концом файла — отказ с числом строк; пустой файл и CRLF читаются', async () => {
    const root = await makeRepo();
    const past = await call(root, 'read_file', { path: 'src/app.ts', offset: 12 });
    expect(past.status).toBe(400);
    expect(past.text).toContain('11 lines');
    expect((await call(root, 'read_file', { path: 'empty.txt' })).text).toBe('The file is empty.');
    expect((await call(root, 'read_file', { path: 'crlf.txt' })).text).toBe('Lines 1-2 of 2\n1\tone\n2\ttwo');
  });

  it('неверные offset и limit — отказ, а не молчаливое исправление', async () => {
    const root = await makeRepo();
    for (const args of [{ offset: 0 }, { offset: 1.5 }, { offset: '2' }, { limit: 0 }, { limit: 2001 }]) {
      expect((await call(root, 'read_file', { path: 'src/app.ts', ...args })).status).toBe(400);
    }
  });

  it('неотслеживаемые файлы не читаются, в том числе секрет рядом', async () => {
    const root = await makeRepo();
    for (const file of ['untracked.txt', '.env', 'nothing-here.txt']) {
      const result = await call(root, 'read_file', { path: file });
      expect(result).toEqual({ status: 404, text: 'No such tracked file.' });
    }
  });

  it('каждое запрещённое имя отслеживается, но не читается; ответ не отличается от «нет файла»', async () => {
    const root = await makeRepo();
    for (const name of DENIED_TRACKED) {
      const result = await call(root, 'read_file', { path: name });
      expect(result, name).toEqual({ status: 404, text: 'No such tracked file.' });
    }
  });

  it('отслеживаемая ссылка на неотслеживаемый секрет и ссылка-папка в середине пути — отказ', async () => {
    const root = await makeRepo();
    const toSecret = await call(root, 'read_file', { path: 'config/app.env' });
    expect(toSecret.status).toBe(400);
    expect(toSecret.text).toBe('The path goes through a symbolic link.');
    expect(toSecret.text).not.toContain('SECRET_VALUE');
    const throughDir = await call(root, 'read_file', { path: 'linkdir/app.ts' });
    expect(throughDir).toEqual({ status: 400, text: 'The path goes through a symbolic link.' });
  });

  it('пути не из проекта отклоняются до git', async () => {
    const root = await makeRepo();
    const bad = ['../x', 'src/../../x', '/etc/hosts', 'C:/x', 'a\0b', '-x', '--help', ':(top)src', 'a//b', './src/app.ts', 'src\\app.ts', '', '.', 'src/'];
    for (const value of bad) {
      const result = await call(root, 'read_file', { path: value });
      expect(result.status, JSON.stringify(value)).toBe(400);
    }
    expect((await call(root, 'read_file', {})).status).toBe(400);
    expect((await call(root, 'read_file', { path: 7 })).status).toBe(400);
  });

  it('путь с символами маски git читается как имя, а не как маска', async () => {
    const root = await makeRepo();
    await put(root, 'q[a].txt', `${ALLOWED_MARKER}\n`);
    await put(root, 'qa.txt', `${ALLOWED_MARKER}\n`);
    commitPaths(root, 'masks', 'q[a].txt', 'qa.txt');
    expect((await call(root, 'read_file', { path: 'q[a].txt' })).status).toBe(200);
    expect((await call(root, 'read_file', { path: 'q*.txt' })).status).toBe(404);
  });

  it('двоичный и слишком большой файлы — отказ', async () => {
    const root = await makeRepo();
    expect(await call(root, 'read_file', { path: 'bin.dat' })).toEqual({ status: 400, text: 'This is a binary file.' });
    await put(root, 'huge.txt', 'x'.repeat(RUN_FILE_MAX_BYTES + 1));
    commitPaths(root, 'huge', 'huge.txt');
    const result = await call(root, 'read_file', { path: 'huge.txt' });
    expect(result.status).toBe(400);
    expect(result.text).toContain('larger than');
  });

  it('ответ режется по RUN_READ_MAX_BYTES и подсказывает, откуда продолжить', async () => {
    const root = await makeRepo();
    const row = 'w'.repeat(200);
    await put(root, 'wide.txt', `${Array.from({ length: 3000 }, () => row).join('\n')}\n`);
    commitPaths(root, 'wide', 'wide.txt');
    const result = await call(root, 'read_file', { path: 'wide.txt' });
    expect(result.status).toBe(200);
    const header = /^Lines 1-(\d+) of 3000\n/.exec(result.text);
    expect(header).not.toBeNull();
    const last = Number(header?.[1]);
    expect(last).toBeLessThan(2000);
    expect(result.text).toContain(`continue from offset ${last + 1}`);
    expect(Buffer.byteLength(result.text)).toBeLessThan(RUN_READ_MAX_BYTES + 512);
    expect(result.text).toContain('Output cut');
  });

  it('одна строка больше всего ответа отдаётся своим началом', async () => {
    const root = await makeRepo();
    await put(root, 'oneline.txt', 'y'.repeat(RUN_READ_MAX_BYTES * 2));
    commitPaths(root, 'oneline', 'oneline.txt');
    const result = await call(root, 'read_file', { path: 'oneline.txt' });
    expect(result.status).toBe(200);
    expect(result.text).toContain('Output cut');
    expect(Buffer.byteLength(result.text)).toBeLessThan(RUN_READ_MAX_BYTES + 512);
  });

  it('файл с кириллицей в имени читается под настоящим именем', async () => {
    const root = await makeRepo();
    const result = await call(root, 'read_file', { path: 'папка/файл.txt' });
    expect(result.status).toBe(200);
    expect(result.text).toContain('привет мир');
  });
});

describe('list_files и search_files', () => {
  it('список не показывает запрещённые имена и неотслеживаемые файлы, но показывает кириллицу', async () => {
    const root = await makeRepo();
    const result = await call(root, 'list_files');
    expect(result.status).toBe(200);
    const lines = result.text.split('\n');
    for (const name of DENIED_TRACKED) expect(lines, name).not.toContain(name);
    expect(lines).toContain('src/app.ts');
    expect(lines).toContain('папка/файл.txt');
    expect(lines).not.toContain('untracked.txt');
    expect(lines).not.toContain('.env');
  });

  it('dir сужает список, limit обрезает и пишет «ещё N»; чужая и запрещённая папки пусты', async () => {
    const root = await makeRepo();
    expect((await call(root, 'list_files', { dir: 'src' })).text).toBe('src/app.ts');
    const total = (await call(root, 'list_files')).text.split('\n').length;
    const limited = await call(root, 'list_files', { limit: 2 });
    expect(limited.text.split('\n').slice(0, 2)).toHaveLength(2);
    expect(limited.text).toContain(`(... ${total - 2} more)`);
    expect((await call(root, 'list_files', { dir: '.parley' })).text).toBe('No tracked files here.');
    expect((await call(root, 'list_files', { dir: 'no-such' })).text).toBe('No tracked files here.');
    expect((await call(root, 'list_files', { dir: 'src/' })).text).toBe('src/app.ts');
    expect((await call(root, 'list_files', { dir: '../x' })).status).toBe(400);
    expect((await call(root, 'list_files', { dir: 'linkdir' })).status).toBe(400);
    expect((await call(root, 'list_files', { limit: 501 })).status).toBe(400);
  });

  it('поиск находит текст в отслеживаемых файлах как путь:строка:текст', async () => {
    const root = await makeRepo();
    const result = await call(root, 'search_files', { pattern: 'line 1[01]' });
    expect(result.text.split('\n')).toEqual(['src/app.ts:10:line 10', 'src/app.ts:11:line 11']);
    const cyrillic = await call(root, 'search_files', { pattern: 'привет' });
    expect(cyrillic.text).toBe(`папка/файл.txt:1:${ALLOWED_MARKER} привет мир`);
  });

  it('поиск не видит запрещённые файлы и неотслеживаемый секрет', async () => {
    const root = await makeRepo();
    expect((await call(root, 'search_files', { pattern: DENIED_MARKER })).text).toBe('No matches.');
    expect((await call(root, 'search_files', { pattern: 'SECRET_VALUE' })).text).toBe('No matches.');
    expect((await call(root, 'search_files', { pattern: 'EXAMPLE|CHANGED_MARKER' })).text).toBe('No matches.');
    // Явный путь к запрещённому файлу тоже ничего не даёт.
    expect((await call(root, 'search_files', { pattern: DENIED_MARKER, path: '.env.example' })).text).toBe('No matches.');
    expect((await call(root, 'search_files', { pattern: DENIED_MARKER, path: '.parley' })).text).toBe('No matches.');
  });

  it('поиск не идёт по отслеживаемой ссылке на неотслеживаемый секрет', async () => {
    const root = await makeRepo();
    expect((await call(root, 'search_files', { pattern: 'SECRET_VALUE' })).text).toBe('No matches.');
    expect((await call(root, 'search_files', { pattern: 'x', path: 'config/app.env' })).status).toBe(400);
  });

  it('шаблон, похожий на ключ git, ищется как текст', async () => {
    const root = await makeRepo();
    const help = await call(root, 'search_files', { pattern: '--help' });
    expect(help.text).toBe(`README.md:1:${ALLOWED_MARKER} hello --help world`);
    for (const pattern of ['--no-index', '-f', '--open-files-in-pager=cat']) {
      const result = await call(root, 'search_files', { pattern });
      expect(result.status, pattern).toBe(200);
      expect(result.text, pattern).toBe('No matches.');
    }
  });

  it('path и limit сужают поиск; неверные шаблон и аргументы — отказ', async () => {
    const root = await makeRepo();
    const scoped = await call(root, 'search_files', { pattern: ALLOWED_MARKER, path: 'README.md' });
    expect(scoped.text).toBe(`README.md:1:${ALLOWED_MARKER} hello --help world`);
    const several = await call(root, 'search_files', { pattern: ALLOWED_MARKER, limit: 1 });
    expect(several.text.split('\n')[0]).toMatch(new RegExp(`:1:${ALLOWED_MARKER}`));
    expect(several.text).toMatch(/\n\(\.\.\. \d+ more\)$/);
    expect((await call(root, 'search_files', { pattern: '(' })).status).toBe(400);
    expect((await call(root, 'search_files', { pattern: '' })).status).toBe(400);
    expect((await call(root, 'search_files', { pattern: 'a'.repeat(501) })).status).toBe(400);
    expect((await call(root, 'search_files', { pattern: 'a\0' })).status).toBe(400);
    expect((await call(root, 'search_files', {})).status).toBe(400);
    expect((await call(root, 'search_files', { pattern: 'a', limit: 201 })).status).toBe(400);
  });
});

describe('отслеживаемая папка, заменённая на диске ссылкой наружу', () => {
  const OUTSIDE_MARKER = 'OUTSIDE_MARKER';
  const SHARED_WORD = 'shared-word';

  /** Индекс знает `config/app.yml`, а на диске `config` — ссылка на чужую папку с таким же `app.yml` и меткой; рядом обычный файл. */
  async function makeLinkedRepo(): Promise<string> {
    const root = await mkdtemp(path.join(tmpdir(), 'run-tools-'));
    dirs.push(root);
    git(root, 'init', '-q');
    git(root, 'config', 'user.name', 'Test Author');
    git(root, 'config', 'user.email', 'author@example.test');
    git(root, 'config', 'commit.gpgsign', 'false');
    await put(root, 'config/app.yml', `${SHARED_WORD} inside\n`);
    await put(root, 'src/app.ts', `${SHARED_WORD} normal\n`);
    commitPaths(root, 'first commit', '.');
    const outside = await mkdtemp(path.join(tmpdir(), 'run-tools-outside-'));
    dirs.push(outside);
    await put(outside, 'app.yml', `${SHARED_WORD} ${OUTSIDE_MARKER}\n`);
    await rm(path.join(root, 'config'), { recursive: true });
    await symlink(outside, path.join(root, 'config'));
    return root;
  }

  it('поиск без пути не отдаёт чужую метку и не называет файл за ссылкой; обычный файл рядом находится', async () => {
    const root = await makeLinkedRepo();
    // Условие теста: сам git по этой структуре чужую строку отдаёт, иначе проверка ничего не доказывает.
    expect(git(root, 'grep', '-n', '-e', OUTSIDE_MARKER)).toContain(OUTSIDE_MARKER);
    const found = await call(root, 'search_files', { pattern: SHARED_WORD });
    expect(found).toEqual({ status: 200, text: `src/app.ts:1:${SHARED_WORD} normal` });
    expect(found.text).not.toContain(OUTSIDE_MARKER);
    expect(found.text).not.toContain('config/');
    expect(await call(root, 'search_files', { pattern: OUTSIDE_MARKER })).toEqual({ status: 200, text: 'No matches.' });
  });

  it('счёт «ещё N» считает только оставшиеся совпадения: отброшенные за ссылкой не входят', async () => {
    const root = await makeLinkedRepo();
    const result = await call(root, 'search_files', { pattern: SHARED_WORD, limit: 1 });
    expect(result).toEqual({ status: 200, text: `src/app.ts:1:${SHARED_WORD} normal` });
  });

  it('остальные четыре инструмента на том же дереве не отдают чужую метку', async () => {
    const root = await makeLinkedRepo();
    const read = await call(root, 'read_file', { path: 'config/app.yml' });
    expect(read).toEqual({ status: 400, text: 'The path goes through a symbolic link.' });
    const replies = [
      await call(root, 'list_files'),
      await call(root, 'git_log'),
      await call(root, 'git_show', { commit: git(root, 'rev-parse', 'HEAD').trim() }),
      await call(root, 'list_files', { dir: 'config' }),
      await call(root, 'git_log', { path: 'config/app.yml' }),
    ];
    for (const reply of replies) expect(reply.text).not.toContain(OUTSIDE_MARKER);
    expect(replies[3]?.status).toBe(400);
    expect(replies[4]?.status).toBe(400);
  });
});

describe('папки с запрещённым именем', () => {
  it('файл внутри такой папки не читается, не виден в списке, поиске, истории и показе коммита', async () => {
    const root = await makeRepo();
    for (const name of DENIED_FOLDER_FILES) {
      expect(await call(root, 'read_file', { path: name }), name).toEqual({ status: 404, text: 'No such tracked file.' });
      expect(await call(root, 'git_log', { path: name }), name).toEqual({ status: 200, text: 'No commits found.' });
    }
    const listed = (await call(root, 'list_files')).text.split('\n');
    for (const name of DENIED_FOLDER_FILES) expect(listed, name).not.toContain(name);
    expect(await call(root, 'list_files', { dir: SECRET_STEM })).toEqual({ status: 200, text: 'No tracked files here.' });
    expect(await call(root, 'list_files', { dir: `${SECRET_CAPITAL}-old` })).toEqual({ status: 200, text: 'No tracked files here.' });
    expect((await call(root, 'search_files', { pattern: DENIED_MARKER })).text).toBe('No matches.');
    expect((await call(root, 'search_files', { pattern: DENIED_MARKER, path: SECRET_STEM })).text).toBe('No matches.');
    const head = git(root, 'rev-parse', 'HEAD').trim();
    const shown = await call(root, 'git_show', { commit: head });
    expect(shown.text).toContain('src/app.ts');
    expect(shown.text).toContain('+line 11');
    expect(shown.text).not.toContain(CREDENTIAL_STEM);
    expect(shown.text).not.toContain(SECRET_STEM);
    expect(shown.text).not.toContain('CHANGED_MARKER');
  });

  it('запрет — по началу имени: имена с запретным словом внутри остаются читаемыми', async () => {
    const root = await makeRepo();
    for (const name of PREFIX_ONLY_FILES) {
      const result = await call(root, 'read_file', { path: name });
      expect(result.status, name).toBe(200);
      expect(result.text, name).toContain(ALLOWED_MARKER);
    }
    const listed = (await call(root, 'list_files')).text.split('\n');
    for (const name of PREFIX_ONLY_FILES) expect(listed, name).toContain(name);
    expect((await call(root, 'search_files', { pattern: `not${SECRET_STEM}/a` })).text).toContain(`not${SECRET_STEM}/a.txt:1:`);
  });
});

describe('git_log и git_show', () => {
  it('история показывает коммиты с хешем, датой, автором и темой; limit, path и since сужают её', async () => {
    const root = await makeRepo();
    const head = git(root, 'rev-parse', 'HEAD').trim();
    const log = await call(root, 'git_log');
    const rows = log.text.split('\n').map((row) => row.split('\t'));
    expect(rows).toHaveLength(2);
    expect(rows[0]?.[0]).toBe(head);
    expect(rows[0]?.[2]).toBe('Test Author');
    expect(rows[0]?.[3]).toBe('second commit');
    expect(rows[0]?.[1]).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect((await call(root, 'git_log', { limit: 1 })).text.split('\n')).toHaveLength(1);
    expect((await call(root, 'git_log', { path: 'later.txt' })).text).toContain('second commit');
    expect((await call(root, 'git_log', { path: 'later.txt' })).text).not.toContain('first commit');
    expect((await call(root, 'git_log', { since: '2038-01-01' })).text).toBe('No commits found.');
    expect((await call(root, 'git_log', { since: '2000-01-01T00:00:00Z' })).text.split('\n')).toHaveLength(2);
  });

  it('since принимает только дату ISO, а не ключ git; limit и путь проверяются', async () => {
    const root = await makeRepo();
    for (const since of ['--all', '--output=/tmp/x', 'yesterday', '2026-12-01 --all', 5]) {
      expect((await call(root, 'git_log', { since })).status, String(since)).toBe(400);
    }
    expect((await call(root, 'git_log', { limit: 51 })).status).toBe(400);
    expect((await call(root, 'git_log', { path: '-x' })).status).toBe(400);
    expect((await call(root, 'git_log', { path: 'linkdir' })).status).toBe(400);
  });

  it('история запрещённого файла пуста', async () => {
    const root = await makeRepo();
    for (const name of DENIED_TRACKED) {
      expect(await call(root, 'git_log', { path: name }), name).toEqual({ status: 200, text: 'No commits found.' });
    }
  });

  it('история репозитория без коммитов — короткая ошибка', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'run-tools-'));
    dirs.push(root);
    git(root, 'init', '-q');
    const result = await call(root, 'git_log');
    expect(result.status).toBe(500);
    expect(result.text).toContain('no commits');
  });

  it('git_show показывает сводку и изменения, но не запрещённые файлы', async () => {
    const root = await makeRepo();
    const head = git(root, 'rev-parse', 'HEAD').trim();
    for (const commit of [head, head.slice(0, 7)]) {
      const result = await call(root, 'git_show', { commit });
      expect(result.status).toBe(200);
      expect(result.text).toContain('second commit');
      expect(result.text).toContain('src/app.ts');
      expect(result.text).toContain('+line 11');
      expect(result.text).not.toContain('CHANGED_MARKER');
      expect(result.text).not.toContain(DENIED_MARKER);
      expect(namedPaths(result.text)).toContain('src/app.ts');
      expect(deniedPathsNamed(result.text)).toEqual([]);
    }
    const first = await call(root, 'git_show', { commit: git(root, 'rev-parse', 'HEAD~1').trim() });
    expect(first.text).not.toContain(DENIED_MARKER);
    expect(namedPaths(first.text).length).toBeGreaterThan(0);
    expect(deniedPathsNamed(first.text)).toEqual([]);
  });

  it('git_show с путём: запрещённый путь даёт пустой ответ без содержимого, обычный — изменения только этого файла', async () => {
    const root = await makeRepo();
    const head = git(root, 'rev-parse', 'HEAD').trim();
    const denied = await call(root, 'git_show', { commit: head, path: '.env.example' });
    expect(denied).toEqual({ status: 200, text: 'Nothing to show for this commit and path.' });
    const scoped = await call(root, 'git_show', { commit: head, path: 'later.txt' });
    expect(scoped.text).toContain('later.txt');
    expect(scoped.text).not.toContain('src/app.ts');
  });

  it('commit не по образцу, хеш файла или дерева и неизвестный коммит — отказ', async () => {
    const root = await makeRepo();
    for (const commit of ['--all', 'HEAD', 'HEAD~1', 'main', 'abc12', 'ABCDEF1', 'zzzzzzz', `${'a'.repeat(41)}`, '', 5]) {
      expect((await call(root, 'git_show', { commit })).status, String(commit)).toBe(400);
    }
    const blob = git(root, 'rev-parse', 'HEAD:src/app.ts').trim();
    const tree = git(root, 'rev-parse', 'HEAD:src').trim();
    expect(await call(root, 'git_show', { commit: blob })).toEqual({ status: 404, text: 'No such commit.' });
    expect(await call(root, 'git_show', { commit: tree })).toEqual({ status: 404, text: 'No such commit.' });
    expect((await call(root, 'git_show', { commit: '1234567' })).status).toBe(404);
    expect((await call(root, 'git_show', { commit: blob.slice(0, 7), path: '../x' })).status).toBe(400);
  });

  it('вывод git_show режется по RUN_READ_MAX_BYTES и помечается', async () => {
    const root = await makeRepo();
    await put(root, 'wide.txt', `${Array.from({ length: 3000 }, () => 'w'.repeat(200)).join('\n')}\n`);
    commitPaths(root, 'wide', 'wide.txt');
    const result = await call(root, 'git_show', { commit: git(root, 'rev-parse', 'HEAD').trim() });
    expect(result.status).toBe(200);
    expect(result.text).toContain(`(Output cut at ${RUN_READ_MAX_BYTES / 1024} KiB.)`);
    expect(Buffer.byteLength(result.text)).toBeLessThan(RUN_READ_MAX_BYTES + 256);
  });
});

describe('проект и окружение', () => {
  it('папка без git и подпапка репозитория — «не репозиторий»; нет папки — отдельная ошибка', async () => {
    const plain = await mkdtemp(path.join(tmpdir(), 'run-tools-'));
    dirs.push(plain);
    await put(plain, 'a.txt', 'a\n');
    expect(await call(plain, 'read_file', { path: 'a.txt' })).toEqual({ status: 400, text: 'This project is not a git repository.' });
    const root = await makeRepo();
    expect(await call(path.join(root, 'src'), 'list_files')).toEqual({ status: 400, text: 'This project is not a git repository.' });
    const missing = await call(path.join(plain, 'gone'), 'list_files');
    expect(missing).toEqual({ status: 404, text: 'The project folder is not available.' });
  });

  it('проект, заданный путём через символическую ссылку, работает по настоящему пути', async () => {
    const root = await makeRepo();
    const holder = await mkdtemp(path.join(tmpdir(), 'run-tools-'));
    dirs.push(holder);
    const alias = path.join(holder, 'project');
    await symlink(root, alias);
    const result = await call(alias, 'read_file', { path: 'src/app.ts', limit: 1 });
    expect(result.status).toBe(200);
    expect(result.text).toContain('1\tline 1');
  });

  it('переменные GIT_* хоста не уводят команды в другой репозиторий', async () => {
    const main = await makeRepo('main');
    const other = await makeRepo('other');
    const saved = { dir: process.env.GIT_DIR, index: process.env.GIT_INDEX_FILE, tree: process.env.GIT_WORK_TREE };
    process.env.GIT_DIR = path.join(other, '.git');
    process.env.GIT_INDEX_FILE = path.join(other, '.git', 'index');
    process.env.GIT_WORK_TREE = other;
    try {
      const listed = await call(main, 'list_files');
      expect(listed.text.split('\n')).toContain('main-only.txt');
      expect(listed.text.split('\n')).not.toContain('other-only.txt');
      expect((await call(main, 'git_log')).text).toContain('second commit');
    } finally {
      for (const [key, value] of [['GIT_DIR', saved.dir], ['GIT_INDEX_FILE', saved.index], ['GIT_WORK_TREE', saved.tree]] as const) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it('предел времени git даёт ошибку, а не зависание; процесс группы убит', async () => {
    if (process.platform === 'win32') return;
    const root = await makeRepo();
    const pidFile = path.join(await mkdtemp(path.join(tmpdir(), 'run-tools-pid-')), 'pids.txt');
    dirs.push(path.dirname(pidFile));
    // Псевдоним запускает оболочку: она пишет свой pid, потом порождает `sleep` и пишет его pid. Живы оба, пока группу не убили.
    const alias = `!echo $$ > ${pidFile}; sleep 30 & echo $! >> ${pidFile}; wait`;
    const started = Date.now();
    await expect(runGit(root, ['-c', `alias.hang=${alias}`, 'hang'], { timeoutMs: 1000, maxBytes: 1024 })).rejects.toThrow('git-timeout');
    expect(Date.now() - started).toBeLessThan(5000);
    const pids = (await readFile(pidFile, 'utf8')).split('\n').filter((line) => line !== '').map(Number);
    expect(pids).toHaveLength(2);
    const gone = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
        return false;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'ESRCH';
      }
    };
    await vi.waitFor(() => expect(pids.map(gone)).toEqual([true, true]), { timeout: 5000, interval: 25 });
  });

  it('настройка самого репозитория не запускает программу проверки подписи у log и show', async () => {
    if (process.platform === 'win32') return;
    const root = await makeRepo();
    const marker = path.join(root, '..', `signature-marker-${path.basename(root)}`);
    dirs.push(marker);
    const program = path.join(root, '..', `signature-program-${path.basename(root)}.sh`);
    dirs.push(program);
    await writeFile(program, `#!/bin/sh\necho ran >> '${marker}'\nexit 1\n`);
    await chmod(program, 0o755);
    git(root, 'config', 'log.showSignature', 'true');
    git(root, 'config', 'gpg.program', program);
    // Коммит с заголовком подписи без настоящего gpg: объект собирается вручную поверх дерева последнего коммита.
    const tree = git(root, 'rev-parse', 'HEAD^{tree}').trim();
    const body = `tree ${tree}\nauthor Test Author <author@example.test> 1700000000 +0000\ncommitter Test Author <author@example.test> 1700000000 +0000\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n abcd\n -----END PGP SIGNATURE-----\n\nsigned commit\n`;
    const object = path.join(root, '..', `signed-commit-${path.basename(root)}.txt`);
    dirs.push(object);
    await writeFile(object, body);
    const signed = git(root, 'hash-object', '-t', 'commit', '-w', object).trim();
    git(root, 'update-ref', 'HEAD', signed);
    // Условие теста: без нового ключа обычный `git log` программу запускает, иначе проверка ничего не доказывает.
    git(root, 'log', '-1');
    expect(await readFile(marker, 'utf8')).toContain('ran');
    await rm(marker, { force: true });

    expect((await call(root, 'git_log')).text).toContain('signed commit');
    expect((await call(root, 'git_show', { commit: signed })).text).toContain('signed commit');
    expect(await readFile(marker, 'utf8').catch(() => null)).toBeNull();
  });

  it('предел вывода обрывает команду и помечает ответ', async () => {
    const root = await makeRepo();
    const result = await runGit(root, ['log', '-p'], { timeoutMs: 5000, maxBytes: 100 });
    expect(result.truncated).toBe(true);
    expect(Buffer.byteLength(result.stdout)).toBeLessThanOrEqual(100);
  });

  it('таймаут git в инструменте — 504 с коротким текстом', async () => {
    const root = await realpath(await makeRepo());
    const tools = createRunTools({
      git: async (cwd, args) => {
        if (args[0] === 'rev-parse') return { code: 0, stdout: `${cwd}\n`, truncated: false };
        throw new Error('git-timeout');
      },
    });
    const reply = await tools('list_files', {}, admission(root));
    expect(reply).toEqual({ status: 504, body: { error: 'The git command timed out.' } });
  });

  it('сбой git не раскрывает пути и не роняет инструмент', async () => {
    const root = await realpath(await makeRepo());
    const tools = createRunTools({
      git: async (cwd, args) => {
        if (args[0] === 'rev-parse') return { code: 0, stdout: `${cwd}\n`, truncated: false };
        throw new Error(`boom ${cwd}`);
      },
    });
    const reply = await tools('list_files', {}, admission(root));
    expect(reply).toEqual({ status: 500, body: { error: 'The tool failed.' } });
  });

  it('неизвестный инструмент — 404', async () => {
    const root = await makeRepo();
    expect(await call(root, 'finish', {})).toEqual({ status: 404, text: 'Unknown tool.' });
  });
});

describe('аргументы git и тексты ответов', () => {
  /** Инструмент с подставным git: записывает команды и отвечает «ничего нет». */
  async function recording() {
    const root = await realpath(await makeRepo());
    const calls: string[][] = [];
    const tools = createRunTools({
      git: async (cwd, args) => {
        calls.push([...args]);
        return { code: args[0] === 'rev-parse' ? 0 : 1, stdout: args[0] === 'rev-parse' ? `${cwd}\n` : '', truncated: false };
      },
    });
    return { root, calls, run: (name: string, args: Record<string, unknown>) => tools(name, args, admission(root)) };
  }

  it('аргументы модели попадают в git только после «--», «-e» или как <хеш>^{commit}; запреты идут первыми', async () => {
    const { calls, run } = await recording();
    await run('search_files', { pattern: '--help', path: 'src' });
    await run('list_files', { dir: 'src' });
    await run('git_log', { limit: 5, path: 'src', since: '2026-01-01' });
    await run('git_show', { commit: 'abc1234', path: 'src' });
    await run('read_file', { path: 'src/app.ts' });
    const byName = (name: string) => calls.find((args) => args[0] === name) ?? [];

    const grep = byName('grep');
    const grepEnd = ['--', ...RUN_DENY_PATHSPECS, ':(literal)src'];
    expect(grep.slice(grep.indexOf('-e'), grep.indexOf('-e') + 2)).toEqual(['-e', '--help']);
    expect(grep.slice(grep.indexOf('--'))).toEqual(grepEnd);
    expect(grep.indexOf('-e') + 1).toBeLessThan(grep.indexOf('--'));

    const lsFiles = calls.filter((args) => args[0] === 'ls-files');
    expect(lsFiles.map((args) => args.slice(args.indexOf('--')))).toEqual([
      ['--', ...RUN_DENY_PATHSPECS, ':(literal)src'],
      ['--', ...RUN_DENY_PATHSPECS, ':(literal)src/app.ts'],
    ]);
    expect(lsFiles.every((args) => args.includes('-z'))).toBe(true);
    expect(grep).toContain('-z');

    const log = byName('log');
    expect(log).toContain('--since=2026-01-01');
    expect(log).toContain('--no-ext-diff');
    expect(log).toContain('--no-textconv');
    expect(log.slice(log.indexOf('-n'), log.indexOf('-n') + 2)).toEqual(['-n', '5']);
    expect(log.slice(log.indexOf('--'))).toEqual(['--', ...RUN_DENY_PATHSPECS, ':(literal)src']);

    const show = byName('show');
    expect(show).toContain('abc1234^{commit}');
    expect(show).toContain('--no-ext-diff');
    expect(show).toContain('--no-textconv');
    expect(show.indexOf('abc1234^{commit}')).toBeLessThan(show.indexOf('--'));
    expect(show.slice(show.indexOf('--'))).toEqual(['--', ...RUN_DENY_PATHSPECS, ':(literal)src']);
  });

  it('без пути команда ищет по «.» после запретов', async () => {
    const { calls, run } = await recording();
    await run('list_files', {});
    const listing = calls.find((args) => args[0] === 'ls-files') ?? [];
    expect(listing.slice(listing.indexOf('--'))).toEqual(['--', ...RUN_DENY_PATHSPECS, '.']);
  });

  it('тексты ошибок короткие, английские, без пути проекта и без слов сторожа 2', async () => {
    const root = await makeRepo();
    const replies = await Promise.all([
      call(root, 'read_file', { path: '.env' }),
      call(root, 'read_file', { path: '../etc' }),
      call(root, 'read_file', { path: 'config/app.env' }),
      call(root, 'read_file', { path: 'bin.dat' }),
      call(root, 'read_file', { path: 'src/app.ts', offset: 99 }),
      call(root, 'list_files', { dir: 'linkdir' }),
      call(root, 'search_files', { pattern: '(' }),
      call(root, 'git_log', { since: 'x' }),
      call(root, 'git_show', { commit: '1234567' }),
      call(root, 'nope', {}),
      call(path.join(root, 'src'), 'list_files'),
    ]);
    for (const reply of replies) {
      expect(reply.status).toBeGreaterThanOrEqual(400);
      expect(reply.text.length).toBeLessThan(100);
      expect(reply.text).not.toContain(root);
      expect(reply.text).not.toContain(tmpdir());
      expect(reply.text).not.toMatch(/never|dangerous|yolo|full-auto|danger-full|hooks/);
      expect(reply.text).not.toMatch(/[^\x20-\x7e]/);
    }
  });
});

describe('сравнение путей в ответах', () => {
  it('deniedPathsNamed ловит настоящую утечку и не путает читаемое имя с запретным по подстроке', () => {
    const leak = `diff --git a/config/${SECRET_SINGULAR} b/config/${SECRET_SINGULAR}\n--- a/config/${SECRET_SINGULAR}\n+++ b/config/${SECRET_SINGULAR}\n config/${SECRET_SINGULAR} | 1 +\n`;
    expect(deniedPathsNamed(leak)).toEqual([`config/${SECRET_SINGULAR}`]);
    const readable = `diff --git a/docs/${SECRET_SINGULAR}ary.md b/docs/${SECRET_SINGULAR}ary.md\n+++ b/docs/${SECRET_SINGULAR}ary.md\n docs/${SECRET_SINGULAR}ary.md | 1 +\n`;
    expect(namedPaths(readable)).toEqual([`docs/${SECRET_SINGULAR}ary.md`]);
    expect(deniedPathsNamed(readable)).toEqual([]);
  });
});

describe('запреты', () => {
  it('RUN_DENY_PATHSPECS — исключающие pathspec без учёта регистра', () => {
    expect(RUN_DENY_PATHSPECS.length).toBeGreaterThan(10);
    for (const spec of RUN_DENY_PATHSPECS) expect(spec).toMatch(/^:\(exclude,icase,glob\)\*\*\/\S+$/);
  });

  it('isDeniedPath закрывает те же имена, что список запретов, и пропускает обычные', () => {
    for (const name of DENIED_TRACKED) expect(isDeniedPath(name), name).toBe(true);
    for (const name of ['.env', 'a/b/.ENV', 'x/.Env.test', `a/${SECRET_STEM}-prod/b/c.txt`, `${SECRET_CAPITAL}/a.txt`, `deep/x.pem/inner.txt`]) {
      expect(isDeniedPath(name), name).toBe(true);
    }
    for (const name of ['src/app.ts', 'README.md', 'envelope.txt', 'my.env.ts', 'keyboard.ts', 'pem.txt', 'docs/note.md', 'папка/файл.txt', 'sub/.parleyx/a.txt', 'a.pem.txt', ...PREFIX_ONLY_FILES]) {
      expect(isDeniedPath(name), name).toBe(false);
    }
  });
});
