/**
 * Читатель MCP-серверов из конфигов Claude-семейства (план 2026-12-04, §4.6, этап 3, задача T3.1).
 *
 * sources:
 * - `<дом>/.claude.json` — `mcpServers` верхнего уровня (scope `user`) и
 *   `projects[<путь проекта>].mcpServers` (scope `project`);
 * - `<проект>/.mcp.json` — `mcpServers` (scope `project`);
 * - для своих провайдеров — тот же разбор `<дом>/.parley/providers/<id>/.claude.json`
 *   (provider `custom:<id>`).
 *
 * Разбор JSON и безопасное чтение файла переиспользуются из `capabilities/redact.ts`
 * (`readJsonFile`, `object`); формат сервера (`type`, `command`, `args`, `env`, `url`, `headers`)
 * тот же, что читает `capabilities/claude.ts`.
 *
 * Значения `env` и `headers` наружу не выходят: в `transport` остаются пустые карты, имена ключей
 * уходят в `envKeys` и `headerKeys`. Сервер `parley` пропускается. Отсутствующий файл — не ошибка;
 * битый файл — диагностика с путём, без исключения.
 */

import {
  customProviderDir,
  fingerprint,
  isCustomProviderId,
  isValidCustomProviderId,
  parleyHome,
} from '@parley/core';
import type { DiscoveredScope, DiscoveredServer, McpAuth, McpTransport } from '@parley/core';
import { readdir, realpath } from 'node:fs/promises';
import type { Dirent } from 'node:fs';
import path from 'node:path';
import { object, readJsonFile } from '../capabilities/redact.js';
import type {
  DiscoveryDiagnostic,
  DiscoveryOptions,
  DiscoveryReader,
  DiscoveryResult,
} from './types.js';

/** Имя собственного сервера Parley: такой сервер у провайдера не показывается (§4.6). */
const PARLEY_SERVER = 'parley';

/** `type` из конфига: `stdio` | `http` | `sse`. Без него `stdio`, если есть `command`, иначе `http` при `url`. */
function transportKind(data: Record<string, unknown>): McpTransport['kind'] | null {
  const type = typeof data.type === 'string' ? data.type.toLowerCase() : undefined;
  if (type === 'stdio' || type === 'http' || type === 'sse') return type;
  if (typeof data.command === 'string' && data.command !== '') return 'stdio';
  if (typeof data.url === 'string' && data.url !== '') return 'http';
  return null;
}

/** Имена ключей из карты `env`/`headers`; значения не читаются и наружу не идут. */
function keysOf(value: unknown): string[] {
  const map = object(value);
  return map ? Object.keys(map) : [];
}

/**
 * Одна запись `mcpServers` → `DiscoveredServer` (или диагностика, если форма не та).
 * `provider`, `file` и `scope` задаёт вызывающий: один и тот же разбор для конфига пользователя,
 * проектной записи и конфига своего провайдера.
 */
function toServer(
  name: string,
  raw: unknown,
  ctx: { provider: string; file: string; scope: DiscoveredScope; userHome: string },
): DiscoveredServer | DiscoveryDiagnostic {
  const data = object(raw);
  if (!data) return { file: ctx.file, message: `Сервер «${name}»: запись не объект` };
  const kind = transportKind(data);
  let transport: McpTransport;
  if (kind === 'stdio') {
    const command = typeof data.command === 'string' ? data.command : '';
    if (command === '') return { file: ctx.file, message: `Сервер «${name}»: stdio без command` };
    const args = Array.isArray(data.args)
      ? data.args.filter((arg): arg is string => typeof arg === 'string')
      : [];
    transport = {
      kind: 'stdio',
      command,
      args,
      env: {},
      ...(typeof data.cwd === 'string' && data.cwd !== '' ? { cwd: data.cwd } : {}),
    };
  } else if (kind === 'http' || kind === 'sse') {
    const url = typeof data.url === 'string' ? data.url : '';
    if (url === '') return { file: ctx.file, message: `Сервер «${name}»: ${kind} без url` };
    transport = { kind, url, headers: {} };
  } else {
    return { file: ctx.file, message: `Сервер «${name}»: ни command, ни url` };
  }
  const envKeys = kind === 'stdio' ? keysOf(data.env) : [];
  const headerKeys = kind === 'stdio' ? [] : keysOf(data.headers);
  const auth: McpAuth = kind === 'stdio' ? 'none' : headerKeys.length > 0 ? 'headers' : 'none';
  return {
    provider: ctx.provider,
    file: ctx.file,
    scope: ctx.scope,
    name,
    transport,
    envKeys,
    headerKeys,
    auth,
    fingerprint: fingerprint(transport, { userHome: ctx.userHome }),
  };
}

/**
 * Карта `mcpServers` из одного места → серверы + диагностики. `parley` пропускается.
 * Записей больше 2000 — не читаем хвост (потолок, как в `capabilities/claude.ts`), с диагностикой.
 */
function collectServers(
  value: unknown,
  ctx: { provider: string; file: string; scope: DiscoveredScope; userHome: string },
): { servers: DiscoveredServer[]; diagnostics: DiscoveryDiagnostic[] } {
  const servers: DiscoveredServer[] = [];
  const diagnostics: DiscoveryDiagnostic[] = [];
  if (value === undefined) return { servers, diagnostics };
  const map = object(value);
  if (!map) {
    diagnostics.push({ file: ctx.file, message: 'Блок mcpServers не объект' });
    return { servers, diagnostics };
  }
  const entries = Object.entries(map);
  if (entries.length > 2000)
    diagnostics.push({
      file: ctx.file,
      message: `Слишком много серверов (${entries.length}), часть пропущена`,
    });
  for (const [name, raw] of entries.slice(0, 2000)) {
    if (name === PARLEY_SERVER) continue;
    const result = toServer(name, raw, ctx);
    if ('transport' in result) servers.push(result);
    else diagnostics.push(result);
  }
  return { servers, diagnostics };
}

/** Запись `projects[<путь>]` для данного проекта: сначала realpath, потом как задано. */
function projectRecord(
  projects: Record<string, unknown> | null,
  project: string,
  real: string,
): Record<string, unknown> | null {
  if (!projects) return null;
  for (const key of [real, project, path.resolve(project)]) {
    const rec = object(projects[key]);
    if (rec) return rec;
  }
  return null;
}

/**
 * Один `.claude.json` (пользователя или своего провайдера): `mcpServers` → scope `user`,
 * `projects[<проект>].mcpServers` → scope `project`. Отсутствующий файл — пусто; битый — диагностика.
 */
async function readClaudeConfig(
  file: string,
  provider: string,
  options: DiscoveryOptions,
): Promise<DiscoveryResult> {
  const read = await readJsonFile(file);
  if (read.status === 'missing') return { servers: [], diagnostics: [] };
  if (read.status === 'invalid')
    return {
      servers: [],
      diagnostics: [{ file, message: `Не удалось разобрать JSON (${read.code})` }],
    };
  const data = object(read.data);
  if (!data) return { servers: [], diagnostics: [{ file, message: 'Корень конфига не объект' }] };
  const ctx = { provider, file, userHome: options.userHome };
  const user = collectServers(data.mcpServers, { ...ctx, scope: 'user' });
  const project = { servers: [] as DiscoveredServer[], diagnostics: [] as DiscoveryDiagnostic[] };
  if (options.project) {
    const target = options.project;
    const real = await realpath(target).catch(() => target);
    const record = projectRecord(object(data.projects), target, real);
    if (record)
      Object.assign(project, collectServers(record.mcpServers, { ...ctx, scope: 'project' }));
  }
  return {
    servers: [...user.servers, ...project.servers],
    diagnostics: [...user.diagnostics, ...project.diagnostics],
  };
}

/** Подпапки `<дом>/providers` со своим провайдером Claude-семейства (`custom-*`). */
async function customProviderIds(home: string): Promise<string[]> {
  let entries: Dirent[];
  try {
    entries = await readdir(path.join(home, 'providers'), { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter(
      (entry) =>
        entry.isDirectory() &&
        isCustomProviderId(entry.name) &&
        isValidCustomProviderId(entry.name),
    )
    .map((entry) => entry.name)
    .sort();
}

/**
 * Читатель MCP-серверов Claude-семейства (T3.1). Возвращает серверы из `~/.claude.json`
 * (обе области), `<проект>/.mcp.json` и конфигов своих провайдеров `custom:*`.
 * CLI не запускается: серверы включённых плагинов отдаёт отдельная функция `claudePluginServers`.
 */
export const readClaude: DiscoveryReader = async (options) => {
  const servers: DiscoveredServer[] = [];
  const diagnostics: DiscoveryDiagnostic[] = [];

  const userFile = path.join(options.userHome, '.claude.json');
  const user = await readClaudeConfig(userFile, 'claude', options);
  servers.push(...user.servers);
  diagnostics.push(...user.diagnostics);

  if (options.project) {
    const projectFile = path.join(options.project, '.mcp.json');
    const read = await readJsonFile(projectFile);
    if (read.status === 'valid') {
      const data = object(read.data);
      if (data) {
        const collected = collectServers(data.mcpServers, {
          provider: 'claude',
          file: projectFile,
          scope: 'project',
          userHome: options.userHome,
        });
        servers.push(...collected.servers);
        diagnostics.push(...collected.diagnostics);
      } else diagnostics.push({ file: projectFile, message: 'Корень конфига не объект' });
    } else if (read.status === 'invalid') {
      diagnostics.push({ file: projectFile, message: `Не удалось разобрать JSON (${read.code})` });
    }
  }

  const home = parleyHome(options.env ?? process.env, options.userHome);
  for (const id of await customProviderIds(home)) {
    const providerFile = path.join(customProviderDir(id, home), '.claude.json');
    const result = await readClaudeConfig(providerFile, `custom:${id}`, options);
    servers.push(...result.servers);
    diagnostics.push(...result.diagnostics);
  }

  return { servers, diagnostics };
};

/**
 * Серверы MCP из уже полученного вывода `claude plugin list --json` (T3.1).
 * Отдельная функция: запуск CLI здесь не нужен — вызывающий получает JSON сам (в тестах — фикстуру).
 * Принимает массив записей плагинов либо объект `{ installed: [...] }`. Разбирает только
 * включённые плагины, у которых есть своя карта `mcpServers`; `parley` и записи не-объекты пропускаются.
 */
export function claudePluginServers(
  json: unknown,
  options: { userHome: string },
): DiscoveredServer[] {
  const root = object(json);
  const rawList = Array.isArray(json)
    ? json
    : root && Array.isArray(root.installed)
      ? root.installed
      : [];
  const servers: DiscoveredServer[] = [];
  for (const rawPlugin of rawList.slice(0, 2000)) {
    const plugin = object(rawPlugin);
    if (!plugin || plugin.enabled === false) continue;
    const id = typeof plugin.id === 'string' ? plugin.id : null;
    if (!id) continue;
    const scope: DiscoveredScope = plugin.scope === 'user' ? 'user' : 'project';
    const file = pluginFile(plugin, id);
    const collected = collectServers(plugin.mcpServers, {
      provider: 'claude',
      file,
      scope,
      userHome: options.userHome,
    });
    servers.push(...collected.servers);
  }
  return servers;
}

/** Файл, откуда плагин берёт серверы: его `.mcp.json`, если путь известен, иначе метка плагина. */
function pluginFile(plugin: Record<string, unknown>, id: string): string {
  const dir = [plugin.installPath, plugin.installedPath, plugin.path].find(
    (value): value is string => typeof value === 'string' && value !== '',
  );
  return dir ? path.join(dir, '.mcp.json') : `claude-plugin:${id}`;
}
