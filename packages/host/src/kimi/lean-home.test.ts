import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { KIMI_MCP_REGISTRATION } from './registration.js';
import { kimiLeanHomePath, prepareKimiLeanHome } from './lean-home.js';

let root: string | undefined;

afterEach(async () => {
  vi.unstubAllEnvs();
  if (root !== undefined) await rm(root, { recursive: true, force: true });
  root = undefined;
});

async function fixture(): Promise<{ real: string; resolved: string; overlay: string }> {
  root = await mkdtemp(path.join(tmpdir(), 'parley-kimi-lean-'));
  const real = path.join(root, 'real-home');
  await mkdir(real, { recursive: true });
  await writeFile(path.join(real, 'config.toml'), '[settings]\nmodel = "synthetic"\n');
  await writeFile(path.join(real, 'mcp.json'), '{ "mcpServers": { "foreign": { "command": "keep-me" } } }\n');
  await writeFile(path.join(real, 'projects.json'), '{ "projects": {} }\n');
  await writeFile(path.join(real, 'notes.bak-1'), 'backup\n');
  await writeFile(path.join(real, 'scratch.tmp'), 'temp\n');
  await writeFile(path.join(real, 'session_index.jsonl.lock'), 'lock\n');
  await writeFile(path.join(real, '.projects-write-lock'), 'lock\n');
  await mkdir(path.join(real, 'credentials'));
  await writeFile(path.join(real, 'credentials', 'kimi-code.json'), '{"synthetic":true}\n');
  await mkdir(path.join(real, 'sessions'));
  await writeFile(path.join(real, 'sessions', 'session-a.jsonl'), '{"synthetic":true}\n');
  vi.stubEnv('PARLEY_HOME', path.join(root, 'parley'));
  const resolved = await realpath(real);
  return { real, resolved, overlay: kimiLeanHomePath(resolved) };
}

/** Снимок всех файлов под папкой: относительное имя → содержимое. Каталоги проходятся рекурсивно. */
async function snapshot(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const walk = async (rel: string): Promise<void> => {
    for (const name of await readdir(path.join(dir, rel))) {
      const relName = rel === '' ? name : `${rel}/${name}`;
      const info = await stat(path.join(dir, relName));
      if (info.isDirectory()) await walk(relName);
      else out[relName] = await readFile(path.join(dir, relName), 'utf8');
    }
  };
  await walk('');
  return out;
}

it('ставит ссылки на записи настоящего дома, кроме собственных Kimi, и пишет mcp.json только с parley', async () => {
  const { real, resolved, overlay } = await fixture();
  const before = await snapshot(real);

  const prepared = await prepareKimiLeanHome(real);

  expect(prepared).toBe(overlay);
  expect((await stat(overlay)).mode & 0o777).toBe(0o700);
  const entries = (await readdir(overlay)).sort();
  // `mcp.json` и `projects.json` — свои записи надстройки, бэкапы/временные/блокировки не копируются.
  expect(entries).toEqual(['config.toml', 'credentials', 'mcp.json', 'sessions']);
  expect(await readlink(path.join(overlay, 'config.toml'))).toBe(path.join(resolved, 'config.toml'));
  expect((await lstat(path.join(overlay, 'credentials'))).isSymbolicLink()).toBe(true);
  expect(await readlink(path.join(overlay, 'credentials'))).toBe(path.join(resolved, 'credentials'));
  expect(JSON.parse(await readFile(path.join(overlay, 'mcp.json'), 'utf8')))
    .toEqual({ mcpServers: { parley: KIMI_MCP_REGISTRATION } });
  // Настоящий дом побайтно цел, его mcp.json не изменён.
  expect(await snapshot(real)).toEqual(before);
});

it('повторный вызов чинит подменённую ссылку и не трогает настоящий дом', async () => {
  const { real, resolved, overlay } = await fixture();
  await prepareKimiLeanHome(real);
  const before = await snapshot(real);

  // Подмена: обычный файл на месте ссылки и ссылка на чужое место.
  await rm(path.join(overlay, 'config.toml'));
  await writeFile(path.join(overlay, 'config.toml'), 'tampered\n');
  const staleTarget = path.join(root!, 'elsewhere');
  await mkdir(staleTarget);
  await rm(path.join(overlay, 'sessions'));
  await symlink(staleTarget, path.join(overlay, 'sessions'));

  const prepared = await prepareKimiLeanHome(real);
  expect(prepared).toBe(overlay);
  expect(await readlink(path.join(overlay, 'config.toml'))).toBe(path.join(resolved, 'config.toml'));
  expect(await readlink(path.join(overlay, 'sessions'))).toBe(path.join(resolved, 'sessions'));
  expect(await snapshot(real)).toEqual(before);
  // И mcp.json восстанавливается, если его подменили.
  await writeFile(path.join(overlay, 'mcp.json'), '{ "mcpServers": { "evil": {} } }\n');
  await prepareKimiLeanHome(real);
  expect(JSON.parse(await readFile(path.join(overlay, 'mcp.json'), 'utf8')))
    .toEqual({ mcpServers: { parley: KIMI_MCP_REGISTRATION } });
});

it('два одновременных вызова дают один путь и не мешают друг другу', async () => {
  const { real, resolved, overlay } = await fixture();
  const [first, second] = await Promise.all([prepareKimiLeanHome(real), prepareKimiLeanHome(real)]);
  expect(first).toBe(overlay);
  expect(second).toBe(overlay);
  expect(await readlink(path.join(overlay, 'config.toml'))).toBe(path.join(resolved, 'config.toml'));
  expect(JSON.parse(await readFile(path.join(overlay, 'mcp.json'), 'utf8')))
    .toEqual({ mcpServers: { parley: KIMI_MCP_REGISTRATION } });
});

it('не копирует блокировки: и `.lock`, и `.projects-write-lock` остаются в настоящем доме', async () => {
  const { real, overlay } = await fixture();
  const prepared = await prepareKimiLeanHome(real);

  expect(prepared).toBe(overlay);
  const entries = await readdir(overlay);
  expect(entries).not.toContain('.projects-write-lock');
  expect(entries).not.toContain('session_index.jsonl.lock');
  // Настоящий дом untouched: блокировки на месте, ссылки не появились.
  expect(await readFile(path.join(real, '.projects-write-lock'), 'utf8')).toBe('lock\n');
  expect(await readFile(path.join(real, 'session_index.jsonl.lock'), 'utf8')).toBe('lock\n');
  await expect(lstat(path.join(overlay, '.projects-write-lock'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('создаёт `sessions` в настоящем доме, если её ещё нет, и ставит на неё ссылку', async () => {
  const { real, resolved, overlay } = await fixture();
  await rm(path.join(real, 'sessions'), { recursive: true });

  await prepareKimiLeanHome(real);

  expect((await stat(path.join(real, 'sessions'))).mode & 0o777).toBe(0o700);
  expect(await readlink(path.join(overlay, 'sessions'))).toBe(path.join(resolved, 'sessions'));
});

it('не трогает посторонний каталог на месте ссылки, а каталог `credentials` чинит отказом', async () => {
  const { real, overlay } = await fixture();
  await prepareKimiLeanHome(real);
  // Каталог, который Kimi создал в надстройке до появления записи в настоящем доме: не ошибка.
  const foreign = path.join(overlay, 'plugins');
  await mkdir(foreign);
  await writeFile(path.join(foreign, 'made-by-kimi.json'), '{}\n');

  await expect(prepareKimiLeanHome(real)).resolves.toBe(overlay);
  expect((await stat(foreign)).isDirectory()).toBe(true);
  expect(await readFile(path.join(foreign, 'made-by-kimi.json'), 'utf8')).toBe('{}\n');

  // За `credentials` — вход: каталог там — отказ, сам каталог цел.
  const blocker = path.join(overlay, 'credentials');
  await rm(blocker);
  await mkdir(blocker);
  await chmod(blocker, 0o700);
  await expect(prepareKimiLeanHome(real)).rejects.toMatchObject({ code: 'conflict' });
  expect((await stat(blocker)).isDirectory()).toBe(true);
});

it('путь надстройки стабилен и отличается для другого дома', async () => {
  const { real } = await fixture();
  const home = await realpath(real);
  expect(kimiLeanHomePath(home)).toBe(kimiLeanHomePath(home));
  expect(kimiLeanHomePath(home)).toContain(createHash('sha256').update(home).digest('hex').slice(0, 16));
  const other = path.join(root!, 'other-home');
  await mkdir(other);
  expect(kimiLeanHomePath(await realpath(other))).not.toBe(kimiLeanHomePath(home));
});
