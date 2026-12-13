/** Лента из `state` общей песочницы (12.5): хост не идёт по ссылкам, которые мог оставить агент. */
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { carryOwnFeed, openOwnFeed, OWN_FEED_FILE_MAX, ownLiveFeedRoot } from './feed-root.js';
import { createOwnFeedReader, ownFeedChunks } from './feed-reader.js';

/** Подмена в точный миг: тест меняет папку перед каждым шагом хоста над файлом, как это сделал бы агент. */
const step = vi.hoisted(() => ({ before: undefined as ((call: 'open' | 'realpath' | 'lstat', file: string) => Promise<void>) | undefined }));
vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => { await step.before?.('open', String(args[0])); return actual.open(...args); },
    realpath: async (file: string) => { await step.before?.('realpath', file); return actual.realpath(file); },
    lstat: async (file: string) => { await step.before?.('lstat', file); return actual.lstat(file); },
  };
});

let dir = '';
let root = '';
beforeEach(async () => {
  dir = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'own-feed-')));
  root = path.join(dir, 'state', 'projects');
  await fs.mkdir(path.join(root, '-copy'), { recursive: true });
  await fs.writeFile(path.join(dir, 'outside.jsonl'), '{}\n');
});
afterEach(() => { step.before = undefined; return fs.rm(dir, { recursive: true, force: true }); });

/** Папка ленты — ссылка на чужую к `open` и `lstat` и настоящая к `realpath`: прежние проверки сходятся на чужом файле. */
async function doubleSwap(): Promise<string> {
  const human = path.join(dir, 'human');
  await fs.mkdir(human);
  await fs.writeFile(path.join(human, 'a.jsonl'), 'human\n');
  const folder = path.join(root, '-copy');
  const file = path.join(folder, 'a.jsonl');
  await fs.writeFile(file, 'agent\n');
  const aside = path.join(dir, 'aside');
  let linked = false;
  step.before = async (call, at) => {
    if (at !== file || linked === (call !== 'realpath')) return;
    linked = !linked;
    if (linked) { await fs.rename(folder, aside); await fs.symlink(human, folder); }
    else { await fs.rm(folder); await fs.rename(aside, folder); }
  };
  return file;
}

async function ownFeedFile(from: string, file: string): Promise<boolean> {
  const handle = await openOwnFeed(from, file);
  await handle?.close();
  return handle !== null;
}

it('обычный файл внутри корня — читается', async () => {
  const file = path.join(root, '-copy', 'a.jsonl');
  await fs.writeFile(file, '{}\n');
  expect(await ownFeedFile(root, file)).toBe(true);
});

it('ссылка на файл, ссылка в папке пути, второе имя файла, выход из корня, нет файла, слишком большой — нет', async () => {
  const outside = path.join(dir, 'outside.jsonl');
  await fs.symlink(outside, path.join(root, '-copy', 'link.jsonl'));
  await fs.symlink(dir, path.join(root, 'folder'));
  await fs.link(outside, path.join(root, '-copy', 'hard.jsonl'));
  const big = await fs.open(path.join(root, '-copy', 'big.jsonl'), 'w');
  await big.truncate(OWN_FEED_FILE_MAX + 1);
  await big.close();
  for (const file of ['-copy/link.jsonl', 'folder/outside.jsonl', '-copy/hard.jsonl', '../../outside.jsonl', '-copy/none.jsonl', '-copy/big.jsonl', '']) {
    expect(await ownFeedFile(root, path.join(root, file)), file).toBe(false);
  }
});

it('папка над корнем заменена ссылкой — не читается: корень ведёт наружу', async () => {
  const outside = path.join(dir, 'human', 'projects', '-p');
  await fs.mkdir(outside, { recursive: true });
  await fs.writeFile(path.join(outside, 'a.jsonl'), 'human\n');
  await fs.rm(path.join(dir, 'state'), { recursive: true });
  await fs.symlink(path.join(dir, 'human'), path.join(dir, 'state'));
  expect(await ownFeedFile(root, path.join(root, '-p', 'a.jsonl'))).toBe(false);
  expect(await carryOwnFeed(root, path.join(dir, 'kept'))).toEqual({ files: 0, skipped: 1 });
  await expect(fs.stat(path.join(dir, 'kept'))).rejects.toMatchObject({ code: 'ENOENT' });
});

describe('перенос ленты до удаления state (12.5б)', () => {
  const target = () => path.join(dir, 'works', 'own-feed', 's-01');
  const kept = async () => (await fs.readdir(target(), { recursive: true }).catch(() => [])).filter(name => name.endsWith('.jsonl')).sort();

  it('обычные файлы с папками, 0600; прежняя папка назначения заменяется', async () => {
    await fs.mkdir(target(), { recursive: true });
    await fs.writeFile(path.join(target(), 'old.jsonl'), 'old');
    await fs.writeFile(path.join(root, '-copy', 'a.jsonl'), 'feed\n');
    expect(await carryOwnFeed(root, target())).toEqual({ files: 1, skipped: 0 });
    expect(await kept()).toEqual(['-copy/a.jsonl']);
    expect(await fs.readFile(path.join(target(), '-copy', 'a.jsonl'), 'utf8')).toBe('feed\n');
    expect((await fs.stat(path.join(target(), '-copy', 'a.jsonl'))).mode & 0o777).toBe(0o600);
  });

  it('ссылка, второе имя, канал, файл больше предела — не перенесены, соседний обычный файл перенесён', async () => {
    const outside = path.join(dir, 'outside.jsonl');
    const at = (name: string) => path.join(root, '-copy', name);
    await fs.symlink(outside, at('link.jsonl'));
    await fs.link(outside, at('hard.jsonl'));
    execFileSync('/usr/bin/mkfifo', [at('pipe.jsonl')]);
    await fs.symlink(dir, path.join(root, 'folder'));
    await fs.writeFile(at('big.jsonl'), '');
    await fs.truncate(at('big.jsonl'), OWN_FEED_FILE_MAX + 1);
    await fs.writeFile(at('good.jsonl'), 'good\n');
    expect(await carryOwnFeed(root, target())).toEqual({ files: 1, skipped: 4 });
    expect(await kept()).toEqual(['-copy/good.jsonl']);
  });

  it.each(['файл', 'папка'])('подмена между открытием и проверкой (%s) — не перенесён', async (what) => {
    const human = path.join(dir, 'human');
    await fs.mkdir(human);
    await fs.writeFile(path.join(human, 'a.jsonl'), 'human\n');
    const folder = path.join(root, '-copy');
    const file = path.join(folder, 'a.jsonl');
    if (what === 'папка') {
      // Папку подменили ссылкой наружу уже после открытия: путь больше не настоящий.
      await fs.writeFile(file, 'agent\n');
      let swapped = false;
      const original = `${folder}-real`;
      const result = await carryOwnFeed(root, target(), {
        opened: async () => {
          if (swapped) return;
          swapped = true;
          await fs.rename(folder, original);
          await fs.symlink(human, folder);
        },
      });
      expect(result).toEqual({ files: 0, skipped: 1 });
    } else {
      await fs.writeFile(file, 'agent\n');
      const result = await carryOwnFeed(root, target(), {
        opened: async () => { await fs.rm(file); await fs.writeFile(file, 'other\n'); },
      });
      expect(result).toEqual({ files: 0, skipped: 1 });
    }
    expect(await kept()).toEqual([]);
  });

  it.skipIf(process.platform !== 'darwin')('папка — ссылка к открытию, настоящая к realpath, снова ссылка к lstat — не перенесён', async () => {
    await doubleSwap();
    expect(await carryOwnFeed(root, target())).toEqual({ files: 0, skipped: 1 });
    expect(await kept()).toEqual([]);
  });

  it('пределы: число файлов, общий размер, просмотренные имена', async () => {
    for (const name of ['a', 'b', 'c']) await fs.writeFile(path.join(root, '-copy', `${name}.jsonl`), '12345');
    const limits = { files: 10, bytes: 100, entries: 100 };
    expect((await carryOwnFeed(root, target(), { limits: { ...limits, files: 2 } })).files).toBe(2);
    expect(await carryOwnFeed(root, target(), { limits: { ...limits, bytes: 10 } })).toEqual({ files: 2, skipped: 1 });
    expect((await carryOwnFeed(root, target(), { limits: { ...limits, entries: 2 } })).files).toBeLessThan(3);
  });

  it('ленты нет — папка назначения не создаётся', async () => {
    expect(await carryOwnFeed(path.join(dir, 'state', 'none'), target())).toEqual({ files: 0, skipped: 0 });
    await expect(fs.stat(target())).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('живая лента Codex (12.7)', () => {
  it('корень узнаётся по пути попытки; лента человека и перенесённая лента — нет', () => {
    const live = '/p/.parley/works/w-1/agent-copies/bd1/2/state/codex/sessions';
    expect(ownLiveFeedRoot(`${live}/2026/12/12/rollout-a.jsonl`)).toBe(live);
    const qwen = '/p/.parley/works/w-1/agent-copies/bd1/2/state/qwen/projects';
    expect(ownLiveFeedRoot(`${qwen}/-copy/chats/a.jsonl`)).toBe(qwen);
    for (const file of ['/u/.codex/sessions/2026/12/12/rollout-a.jsonl', '/p/.parley/works/w-1/own-feed/s-01/rollout-a.jsonl', live]) expect(ownLiveFeedRoot(file), file).toBeNull();
  });

  it('открывается обычный файл; ссылка, второе имя и канал — нет, канал не держит', async () => {
    const at = (name: string) => path.join(root, '-copy', name);
    await fs.writeFile(at('a.jsonl'), 'feed\n');
    const handle = await openOwnFeed(root, at('a.jsonl'));
    expect(await handle!.readFile('utf8')).toBe('feed\n');
    await handle!.close();
    await fs.symlink(path.join(dir, 'outside.jsonl'), at('link.jsonl'));
    await fs.link(path.join(dir, 'outside.jsonl'), at('hard.jsonl'));
    execFileSync('mkfifo', [at('pipe.jsonl')]);
    for (const name of ['link.jsonl', 'hard.jsonl', 'pipe.jsonl', 'none.jsonl']) expect(await openOwnFeed(root, at(name)), name).toBeNull();
  });

  it.each(['файл', 'папка'])('подмена между открытием и проверкой (%s) — отказ', async (what) => {
    const human = path.join(dir, 'human');
    await fs.mkdir(human);
    await fs.writeFile(path.join(human, 'a.jsonl'), 'human\n');
    const folder = path.join(root, '-copy');
    const file = path.join(folder, 'a.jsonl');
    await fs.writeFile(file, 'agent\n');
    const opened = async () => {
      await fs.rename(what === 'файл' ? file : folder, path.join(dir, 'moved'));
      await fs.symlink(what === 'файл' ? path.join(human, 'a.jsonl') : human, what === 'файл' ? file : folder);
    };
    expect(await openOwnFeed(root, file, { opened })).toBeNull();
  });

  it.skipIf(process.platform !== 'darwin')('папка — ссылка к открытию, настоящая к realpath, снова ссылка к lstat — отказ', async () => {
    const file = await doubleSwap();
    const handle = await openOwnFeed(root, file);
    const read = await handle?.readFile('utf8');
    await handle?.close();
    expect(read).toBeUndefined();
  });

  it('читатель индекса: подмена после проверки не меняет прочитанного, дальше файла нет; дописанное без конца не читается', async () => {
    const file = path.join(root, '-copy', 'a.jsonl');
    await fs.writeFile(file, 'agent\n');
    const handle = await openOwnFeed(root, file);
    await fs.rm(file);
    await fs.symlink(path.join(dir, 'outside.jsonl'), file);
    const read: string[] = [];
    for await (const chunk of ownFeedChunks(handle!, 0)) read.push(String(chunk));
    await handle!.close();
    expect(read).toEqual(['agent\n']);
    const reader = createOwnFeedReader(() => root);
    await expect(reader.stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect((async () => { for await (const chunk of reader.open(file, 0)) read.push(String(chunk)); })()).rejects.toMatchObject({ code: 'ENOENT' });
    await fs.rm(file);
    await fs.writeFile(file, 'first\n');
    const live: string[] = [];
    for await (const chunk of reader.open(file, 0)) { live.push(String(chunk)); await fs.appendFile(file, 'more\n'); }
    expect(live).toEqual(['first\n']);
  });
});
