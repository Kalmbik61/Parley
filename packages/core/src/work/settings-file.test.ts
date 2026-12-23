/**
 * Чек-лист приёмки TUI v2, пункты 12 и 13: файл настроек содержит все хуки
 * таблицы 4.2 с одной и той же командой, а на диске это валидный JSON нужной
 * формы — мерж с настройками пользователя делает сам Claude Code.
 */

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmod, link, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BROWSER_TOOLS } from '../mcp/browser-tools.js';
import { TOOLS } from '../mcp/tools.js';
import { MCP_SERVER_NAME } from '../names.js';
import {
  BROWSER_PERMISSIONS,
  CLOSE_SESSION_PERMISSION,
  FEED_HOOK_EVENTS,
  HOOK_COMMAND,
  HOOK_EVENTS,
  JOURNAL_HOOK_EVENTS,
  PACKET_BRIDGE_TIMEOUT_SEC,
  feedHook,
  packetBridgeCommand,
  workSettings,
  workSettingsJson,
  writeWorkSettings,
  type HookHttp,
} from './settings-file.js';
import { STATUSLINE_BIN, STATUSLINE_ENTRY, statusLineCommand } from './statusline.js';
import { createWork, workPaths } from './store.js';

describe('workSettings', () => {
  it('содержит ровно хуки таблицы 4.2', () => {
    expect(Object.keys(workSettings().hooks)).toEqual([
      'UserPromptSubmit',
      'Notification',
      'PermissionRequest',
      'Stop',
      'SubagentStart',
      'SubagentStop',
      'SessionStart',
      'SessionEnd',
    ]);
    expect(HOOK_EVENTS).toHaveLength(8);
  });

  it('routes scheduled permission and notification events through the host before journaling', () => {
    const hookUrl = 'http://127.0.0.1:12345/hooks';
    const unattended = workSettings({ hookUrl, scheduled: { readOnly: true } }).hooks;
    const manual = workSettings({ hookUrl }).hooks;
    for (const event of ['PermissionRequest', 'Notification']) {
      expect(unattended[event]?.[0]?.hooks.map(hook => hook.type)).toEqual(['http']);
      expect(manual[event]?.[0]?.hooks.map(hook => hook.type)).toEqual(['command', 'http']);
    }
    expect(unattended['Stop']?.[0]?.hooks.map(hook => hook.type)).toEqual(['command', 'http']);
  });

  it('команда у всех хуков одна: дописать stdin в журнал сессии', () => {
    const { hooks } = workSettings();

    for (const event of HOOK_EVENTS) {
      const commands = hooks[event]?.[0]?.hooks;
      expect(commands).toHaveLength(1);
      expect(commands?.[0]?.type).toBe('command');
      const hook = commands?.[0];
      expect(hook?.type === 'command' ? hook.command : undefined).toBe(HOOK_COMMAND);
    }
    // Новое имя главнее, а нет его — прежнее (R3): у старой сессии в окружении только `HARNAS_*`.
    expect(HOOK_COMMAND).toBe(
      'cat >> "${PARLEY_WORK_DIR:-$HARNAS_WORK_DIR}/events/${PARLEY_SESSION_ID:-$HARNAS_SESSION_ID}.jsonl" || true',
    );
  });

  it('предел ожидания есть только у SessionEnd и равен пяти секундам', () => {
    const { hooks } = workSettings();

    expect(hooks['SessionEnd']?.[0]?.hooks[0]?.timeout).toBe(5);
    for (const event of HOOK_EVENTS.filter((name) => name !== 'SessionEnd')) {
      expect(hooks[event]?.[0]?.hooks[0]?.timeout).toBeUndefined();
    }
  });
});

describe('мост пакета состояния комнаты на SessionStart (спека 2026-11-16, 3.5)', () => {
  const url = 'http://127.0.0.1:4242/hooks';
  const bridge = packetBridgeCommand('/home/me/.parley/bin/parley-packet-hook', 'http://127.0.0.1:4242/hooks/packet', 'PARLEY_HOOK_TOKEN');

  it('без моста файл побайтно прежний: поле packetBridge ничего не меняет, когда его нет', () => {
    const before = workSettingsJson({ hookUrl: url });
    expect(workSettingsJson({ hookUrl: url, packetBridge: undefined })).toBe(before);
    expect(workSettingsJson()).toBe(workSettingsJson({ packetBridge: undefined }));
    const group = workSettings({ hookUrl: url }).hooks['SessionStart']?.[0]?.hooks ?? [];
    expect(group.map((hook) => hook.type)).toEqual(['command', 'http']);
  });

  it('с мостом в группе SessionStart два командных хука, второй с пределом 2 секунды; остальные события и группы не тронуты', () => {
    const plain = workSettings({ hookUrl: url });
    const withBridge = workSettings({ hookUrl: url, packetBridge: bridge });
    const hooks = withBridge.hooks['SessionStart']?.[0]?.hooks ?? [];
    expect(hooks.filter((hook) => hook.type === 'command')).toEqual([
      { type: 'command', command: HOOK_COMMAND },
      { type: 'command', command: bridge, timeout: PACKET_BRIDGE_TIMEOUT_SEC },
    ]);
    expect(PACKET_BRIDGE_TIMEOUT_SEC).toBe(2);
    expect(hooks).toHaveLength(3);
    expect(withBridge.hooks['SessionStart']).toHaveLength(1);
    // Всё, кроме этой одной записи, совпадает с файлом без моста.
    const stripped = structuredClone(withBridge);
    stripped.hooks['SessionStart']?.[0]?.hooks.splice(1, 1);
    expect(stripped).toEqual(plain);
  });

  it('без регистрации хуков (нет hookUrl) моста в файле нет', () => {
    expect(workSettingsJson({ packetBridge: bridge })).toBe(workSettingsJson());
    expect(workSettings({ packetBridge: bridge }).hooks['SessionStart']?.[0]?.hooks).toHaveLength(1);
  });

  it('команда: запускатель, адрес и имя переменной с токеном; путь с кавычкой и долларом экранируется', () => {
    expect(bridge).toBe('"/home/me/.parley/bin/parley-packet-hook" "http://127.0.0.1:4242/hooks/packet" PARLEY_HOOK_TOKEN');
    expect(packetBridgeCommand('/a "b"/$x/hook', 'http://h/p', 'PARLEY_HOOK_CAPABILITY')).toBe('"/a \\"b\\"/\\$x/hook" "http://h/p" PARLEY_HOOK_CAPABILITY');
  });
});

describe('выключение плагинов в сессии (сокращение списка скиллов)', () => {
  it('без disablePlugins файл побайтно прежний, поля enabledPlugins нет', () => {
    expect(workSettingsJson({ disablePlugins: [] })).toBe(workSettingsJson());
    expect(workSettings()).not.toHaveProperty('enabledPlugins');
    expect(workSettingsJson()).not.toContain('enabledPlugins');
  });

  it('точные id уходят значением false, хуки и statusLine сохраняются', () => {
    const plain = workSettings({ hookUrl: 'http://127.0.0.1:40001/hooks' });
    const off = workSettings({ hookUrl: 'http://127.0.0.1:40001/hooks', disablePlugins: ['jev-skill-suggestion@skills-dir'] });
    expect(off.enabledPlugins).toEqual({ 'jev-skill-suggestion@skills-dir': false });
    expect({ ...off, enabledPlugins: undefined }).toEqual({ ...plain, enabledPlugins: undefined });
    expect(Object.keys(off.hooks)).toEqual(Object.keys(plain.hooks));
  });

  it('lean: весь список плагинов пользователя — false, ни disableAllHooks, ни permissions в файле не появляется', () => {
    const ids = ['superpowers@official', 'omc@market', 'figma@official'];
    const off = workSettings({ disablePlugins: ids });
    expect(off.enabledPlugins).toEqual({ 'superpowers@official': false, 'omc@market': false, 'figma@official': false });
    expect(Object.keys(off).sort()).toEqual(['enabledPlugins', 'hooks', 'statusLine']);
    expect(workSettingsJson({ disablePlugins: ids })).not.toMatch(/disableAllHooks|permissions/);
  });
});

describe('решения о серверах MCP проекта (спека 2026-11-02, 7)', () => {
  it('без projectMcp или с пустыми списками файл побайтно прежний', () => {
    const plain = workSettingsJson({});
    expect(workSettingsJson({ projectMcp: { enabled: [], disabled: [] } })).toBe(plain);
    expect(workSettings({}) as unknown as Record<string, unknown>).not.toHaveProperty('enabledMcpjsonServers');
  });

  it('enabledMcpjsonServers и disabledMcpjsonServers — только эти два ключа добавляются, хуки и statusLine на месте', () => {
    const base = workSettings({ model: 'sonnet' });
    const withMcp = workSettings({ model: 'sonnet', projectMcp: { enabled: ['a', 'a'], disabled: ['b'] } });
    expect(withMcp).toEqual({ ...base, enabledMcpjsonServers: ['a'], disabledMcpjsonServers: ['b'] });
  });

  it('только выключенные: enabledMcpjsonServers — пустой список, а не отсутствие ключа', () => {
    expect(workSettings({ projectMcp: { enabled: [], disabled: ['a', 'b'] } })).toMatchObject({ enabledMcpjsonServers: [], disabledMcpjsonServers: ['a', 'b'] });
  });
});

describe('HTTP-хуки ленты вида «Chat» (план 2026-10-01, решение 1)', () => {
  const URL = 'http://127.0.0.1:53123/hooks';

  /** Файл до ленты, собранный руками: восемь хуков `cat >>`, предел у `SessionEnd`, строка статуса. */
  const legacyJson = (): string => {
    const hooks: Record<string, unknown> = {};
    for (const event of HOOK_EVENTS) {
      const command: Record<string, unknown> = { type: 'command', command: HOOK_COMMAND };
      if (event === 'SessionEnd') command['timeout'] = 5;
      hooks[event] = [{ hooks: [command] }];
    }
    return `${JSON.stringify({ hooks, statusLine: { type: 'command', command: statusLineCommand() } }, null, 2)}\n`;
  };

  const httpOf = (event: string): HookHttp[] =>
    (workSettings({ hookUrl: URL }).hooks[event] ?? []).flatMap((group) =>
      group.hooks.filter((hook): hook is HookHttp => hook.type === 'http'),
    );

  it('без hookUrl файл побайтно прежний', () => {
    expect(workSettingsJson()).toBe(legacyJson());
    expect(workSettingsJson({})).toBe(legacyJson());
    expect(workSettingsJson({ hookEvents: ['Stop'] })).toBe(legacyJson());
  });

  it('с hookUrl: HTTP-хук на каждое событие решения 1, с токеном и сессией из окружения', () => {
    const settings = workSettings({ hookUrl: URL });

    expect(Object.keys(settings.hooks)).toEqual([
      ...new Set([...HOOK_EVENTS, ...FEED_HOOK_EVENTS]),
    ]);
    for (const event of FEED_HOOK_EVENTS) {
      const http = httpOf(event);
      expect(http, event).toHaveLength(1);
      expect(http[0]).toMatchObject({
        type: 'http',
        url: URL,
        headers: {
          Authorization: 'Bearer $PARLEY_HOOK_TOKEN',
          'X-Parley-Session': '$PARLEY_SESSION_ID',
        },
        allowedEnvVars: ['PARLEY_HOOK_TOKEN', 'PARLEY_SESSION_ID'],
      });
    }
    expect(FEED_HOOK_EVENTS).toEqual([
      'SessionStart',
      'SessionEnd',
      'UserPromptSubmit',
      'MessageDisplay',
      'PreToolUse',
      'PermissionRequest',
      'PostToolUse',
      'PostToolUseFailure',
      'PostToolBatch',
      'Stop',
      'StopFailure',
      'Notification',
      'SubagentStart',
      'SubagentStop',
      'PreCompact',
      'PostCompact',
      'PostModelSwitch',
    ]);
  });

  it('таймауты: час у PermissionRequest и PreToolUse, у остальных — умолчание Claude Code', () => {
    expect(httpOf('PermissionRequest')[0]?.timeout).toBe(3600);
    expect(httpOf('PreToolUse')[0]?.timeout).toBe(3600);
    for (const event of FEED_HOOK_EVENTS.filter(
      (name) => name !== 'PermissionRequest' && name !== 'PreToolUse',
    )) {
      expect(httpOf(event)[0]?.timeout, event).toBeUndefined();
    }
  });

  it('матчеров нет: PreToolUse идёт для всех инструментов', () => {
    const { hooks } = workSettings({ hookUrl: URL });

    expect(hooks['PreToolUse']).toEqual([{ hooks: httpOf('PreToolUse') }]);
    for (const [event, groups] of Object.entries(hooks)) {
      expect(
        groups.every((group) => group.matcher === undefined),
        event,
      ).toBe(true);
    }
  });

  it('прежние хуки cat >> на месте и идут первыми в своей группе', () => {
    const { hooks } = workSettings({ hookUrl: URL });

    for (const event of HOOK_EVENTS) {
      const group = hooks[event];
      expect(group, event).toHaveLength(1);
      expect(group?.[0]?.hooks[0]).toMatchObject({ type: 'command', command: HOOK_COMMAND });
      expect(group?.[0]?.hooks[1]?.type, event).toBe('http');
    }
    expect(hooks['SessionEnd']?.[0]?.hooks[0]).toEqual({
      type: 'command',
      command: HOOK_COMMAND,
      timeout: 5,
    });
    expect(workSettings({ hookUrl: URL }).statusLine).toEqual({
      type: 'command',
      command: statusLineCommand(),
    });
  });

  it('hookEvents сужает список HTTP-событий', () => {
    const { hooks } = workSettings({ hookUrl: URL, hookEvents: ['Stop', 'MessageDisplay'] });

    expect(Object.keys(hooks)).toEqual([...HOOK_EVENTS, 'MessageDisplay']);
    expect(hooks['Stop']?.[0]?.hooks.map((hook) => hook.type)).toEqual(['command', 'http']);
    expect(hooks['UserPromptSubmit']?.[0]?.hooks.map((hook) => hook.type)).toEqual(['command']);
  });

  // `StopFailure` — событие, которого нет в старом Claude Code и которое он мог бы отвергнуть в `--settings`.
  // Журнальный `cat >>` ему ставится только там, где хост уже решил, что `claude` новый (`hookUrl`), — как и
  // HTTP-хук ленты. Ниже порога ленты ошибку лимита находит запасной путь по журналу сессии.
  it('StopFailure с hookUrl: в группе cat >> в журнал первым, HTTP-хук ленты вторым', () => {
    const byDefault = workSettings({ hookUrl: URL }).hooks;
    const alone = workSettings({ hookUrl: URL, hookEvents: ['StopFailure'] }).hooks;

    for (const hooks of [byDefault, alone]) {
      const group = hooks['StopFailure'];
      expect(group).toHaveLength(1);
      expect(group?.[0]?.hooks.map((hook) => hook.type)).toEqual(['command', 'http']);
      expect(group?.[0]?.hooks[0]).toEqual({ type: 'command', command: HOOK_COMMAND });
    }
    // Место ключа среди событий ленты прежнее: меняется только содержимое его группы.
    expect(Object.keys(alone)).toEqual([...HOOK_EVENTS, 'StopFailure']);
  });

  it('StopFailure без hookUrl или вне hookEvents: ключа в файле нет вовсе', () => {
    expect(workSettings().hooks).not.toHaveProperty('StopFailure');
    expect(workSettings({ hookEvents: ['StopFailure'] }).hooks).not.toHaveProperty('StopFailure');
    expect(
      workSettings({ hookUrl: URL, hookEvents: ['Stop', 'MessageDisplay'] }).hooks,
    ).not.toHaveProperty('StopFailure');
    expect(workSettingsJson()).not.toContain('StopFailure');
    expect(workSettingsJson({ hookEvents: ['StopFailure'] })).toBe(legacyJson());
  });

  it('в файле только хуки и строка статуса — рамка (Review Focus 5)', () => {
    expect(Object.keys(workSettings({ hookUrl: URL }))).toEqual(['hooks', 'statusLine']);
  });
});

describe('команда хука в оболочке: адрес сессии под обоими именами (R3)', () => {
  let dir = '';

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'parley-hook-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  /** Запускает хук как Claude Code: оболочка, stdin-JSON и только переданное окружение. */
  const fire = (env: Record<string, string>, json: string): number | null =>
    spawnSync('/bin/sh', ['-c', HOOK_COMMAND], { input: json, env: { PATH: process.env['PATH'] ?? '', ...env } })
      .status;

  it('только PARLEY_*: строка ложится в журнал сессии', async () => {
    await mkdir(path.join(dir, 'new', 'events'), { recursive: true });
    expect(fire({ PARLEY_WORK_DIR: path.join(dir, 'new'), PARLEY_SESSION_ID: 's-01' }, '{"a":1}\n')).toBe(0);
    expect(await readFile(path.join(dir, 'new', 'events', 's-01.jsonl'), 'utf8')).toBe('{"a":1}\n');
  });

  it('только HARNAS_* (сессия, поднятая прежней сборкой): строка ложится в тот же журнал', async () => {
    await mkdir(path.join(dir, 'old', 'events'), { recursive: true });
    expect(fire({ HARNAS_WORK_DIR: path.join(dir, 'old'), HARNAS_SESSION_ID: 's-02' }, '{"b":2}\n')).toBe(0);
    expect(await readFile(path.join(dir, 'old', 'events', 's-02.jsonl'), 'utf8')).toBe('{"b":2}\n');
  });

  it('оба набора: главнее PARLEY_*', async () => {
    await mkdir(path.join(dir, 'new', 'events'), { recursive: true });
    await mkdir(path.join(dir, 'old', 'events'), { recursive: true });
    const env = {
      PARLEY_WORK_DIR: path.join(dir, 'new'),
      PARLEY_SESSION_ID: 's-03',
      HARNAS_WORK_DIR: path.join(dir, 'old'),
      HARNAS_SESSION_ID: 's-04',
    };
    expect(fire(env, '{"c":3}\n')).toBe(0);
    expect(await readFile(path.join(dir, 'new', 'events', 's-03.jsonl'), 'utf8')).toBe('{"c":3}\n');
    await expect(stat(path.join(dir, 'old', 'events', 's-04.jsonl'))).rejects.toThrow();
  });

  it('пробелы и кириллица в пути каталога работы: адрес в кавычках, строка всё равно ложится в журнал', async () => {
    const work = path.join(dir, 'Мой проект with space', 'works', 'w 1');
    await mkdir(path.join(work, 'events'), { recursive: true });
    expect(fire({ PARLEY_WORK_DIR: work, PARLEY_SESSION_ID: 's-06' }, '{"d":4}\n')).toBe(0);
    expect(await readFile(path.join(work, 'events', 's-06.jsonl'), 'utf8')).toBe('{"d":4}\n');
  });

  it('недоступный каталог журнала код выхода не ломает (`|| true`)', () => {
    expect(fire({ PARLEY_WORK_DIR: path.join(dir, 'нет', 'такого'), PARLEY_SESSION_ID: 's-05' }, '{}\n')).toBe(0);
  });
});

describe('statusLine: скрипт строки статуса лимитов (спека комнат, 3.5)', () => {
  it('ключ statusLine — команда, а хуки остались прежними', () => {
    const settings = workSettings();

    expect(settings.statusLine).toEqual({ type: 'command', command: statusLineCommand() });
    expect(Object.keys(settings.hooks)).toEqual([...HOOK_EVENTS]);
    const hook = settings.hooks['Stop']?.[0]?.hooks[0];
    expect(hook?.type === 'command' ? hook.command : undefined).toBe(HOOK_COMMAND);
  });

  it('команда — node процесса и скрипт по абсолютному пути, без надежды на PATH', () => {
    const [node, entry] = statusLineCommand().match(/'[^']*'/g) ?? [];

    expect(node).toBe(`'${process.execPath}'`);
    expect(entry).toBe(`'${STATUSLINE_ENTRY}'`);
    expect(path.isAbsolute(process.execPath)).toBe(true);
    expect(path.isAbsolute(STATUSLINE_ENTRY)).toBe(true);
    expect(path.basename(STATUSLINE_ENTRY)).toBe(`${STATUSLINE_BIN}.js`);
    // Скрипт лежит рядом с этим модулем: так же, как сервер MCP рядом со своим.
    expect(path.basename(path.dirname(STATUSLINE_ENTRY))).toBe('work');
  });

  it('пути с пробелом и кавычкой оболочка читает обратно теми же двумя словами', () => {
    const original = process.execPath;
    process.execPath = "/tmp/it's a dir/node";
    try {
      const script = `set -- ${statusLineCommand()}\nprintf '%s\\n' "$1" "$2"`;
      const words = execFileSync('/bin/sh', ['-c', script], { encoding: 'utf8' }).split('\n');
      expect(words.slice(0, 2)).toEqual(["/tmp/it's a dir/node", STATUSLINE_ENTRY]);
    } finally {
      process.execPath = original;
    }
  });

  // Собранное окно запускает хост своим node из `Parley.app/Contents/Resources/node/bin/node`, и этот
  // путь — `process.execPath` хоста, то есть первое слово команды. Приложение лежит там, куда его положил
  // человек, — в том числе в каталоге с пробелом: оболочка Claude Code должна запустить команду целиком.
  it('node приложения в каталоге с пробелом: оболочка запускает команду, скрипт приходит одним аргументом', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'parley-sl-'));
    const node = path.join(dir, 'My Apps', 'Parley.app', 'Contents', 'Resources', 'node', 'bin', 'node');
    await mkdir(path.dirname(node), { recursive: true });
    await writeFile(node, '#!/bin/sh\nprintf \'%s\\n\' "$@"\n', 'utf8');
    await chmod(node, 0o755);
    const original = process.execPath;
    process.execPath = node;
    try {
      const out = execFileSync('/bin/sh', ['-c', statusLineCommand()], { encoding: 'utf8' });
      expect(out).toBe(`${STATUSLINE_ENTRY}\n`);
    } finally {
      process.execPath = original;
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('writeWorkSettings', () => {
  let home = '';
  let project = '';

  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), 'parley-home-'));
    project = await mkdtemp(path.join(tmpdir(), 'parley-project-'));
    process.env.PARLEY_HOME = home;
  });

  afterEach(async () => {
    delete process.env.PARLEY_HOME;
    await rm(home, { recursive: true, force: true });
    await rm(project, { recursive: true, force: true });
  });

  it('кладёт один файл на работу и заводит каталог событий', async () => {
    const { work } = await createWork(project, { title: 'Авторизация' });
    const paths = workPaths(project, work.id);

    const file = await writeWorkSettings(project, work.id);
    expect(file).toBe(paths.settings);
    expect((await stat(paths.events)).isDirectory()).toBe(true);

    // Пункт 13: на диске валидный JSON нужной формы.
    const parsed = JSON.parse(await readFile(file, 'utf8')) as {
      hooks: Record<string, { hooks: { type: string; command: string }[] }[]>;
    };
    expect(Object.keys(parsed.hooks)).toEqual([...HOOK_EVENTS]);
    expect(parsed.hooks['Stop']?.[0]?.hooks[0]).toEqual({
      type: 'command',
      command: HOOK_COMMAND,
    });
    // Строка статуса лежит в том же файле, что и хуки, — `--settings` у сессии один.
    expect((parsed as unknown as { statusLine: unknown }).statusLine).toEqual({
      type: 'command',
      command: statusLineCommand(),
    });

    // Повторный запуск сессии переписывает тот же файл: он один на работу.
    expect(await writeWorkSettings(project, work.id)).toBe(file);
  });

  it.each([[false, false], [false, true], [true, false], [true, true]])('writes Parley permissions only for autonomous settings and preserves browser rules (autonomous=%s, allowBrowser=%s)', async (autonomous, allowBrowser) => {
    const { work } = await createWork(project, { title: 'Autonomous permissions' });
    const file = await writeWorkSettings(project, work.id, { sessionId: 's-01', autonomous, allowBrowser });
    const settings = JSON.parse(await readFile(file, 'utf8'));
    const allow = [
      ...(autonomous ? [`mcp__${MCP_SERVER_NAME}`] : []),
      ...(allowBrowser ? [...BROWSER_PERMISSIONS, CLOSE_SESSION_PERMISSION] : []),
    ];
    expect(settings.permissions).toEqual(allow.length ? { allow } : undefined);
    expect(settings.sandbox).toEqual(autonomous
      ? { enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, autoAllowBashIfSandboxed: true }
      : undefined);
  });

  it('с hookUrl пишет HTTP-хуки, без него — снова прежний файл', async () => {
    const { work } = await createWork(project, { title: 'Лента' });
    const url = 'http://127.0.0.1:40001/hooks';

    const file = await writeWorkSettings(project, work.id, { hookUrl: url });
    expect(await readFile(file, 'utf8')).toBe(workSettingsJson({ hookUrl: url }));
    expect(await readFile(file, 'utf8')).toContain(url);

    await writeWorkSettings(project, work.id);
    expect(await readFile(file, 'utf8')).toBe(workSettingsJson());
  });
  it('session-local files preserve command/HTTP hooks and statusLine without touching the off-path file', async () => {
    const { work } = await createWork(project, { title: 'Navigator' });
    const legacy = await writeWorkSettings(project, work.id);
    const baseline = await readFile(legacy, 'utf8');
    const options = { sessionId: 's-01', hookUrl: 'http://127.0.0.1:40001/hooks' };
    const file = await writeWorkSettings(project, work.id, options);
    expect(file).toBe(path.join(workPaths(project, work.id).dir, 'settings', 's-01.json'));
    expect(await readFile(file, 'utf8')).toBe(workSettingsJson(options));
    expect(await readFile(legacy, 'utf8')).toBe(baseline);
    expect(await writeWorkSettings(project, work.id, options)).toBe(file);
    const parsed = JSON.parse(await readFile(file, 'utf8'));
    expect(parsed.statusLine).toEqual({ type: 'command', command: statusLineCommand() });
    expect(parsed.hooks.Stop[0].hooks[0]).toEqual({ type: 'command', command: HOOK_COMMAND });
    expect(parsed.hooks.Stop[0].hooks[1].type).toBe('http');
    expect(Object.keys(parsed).sort()).toEqual(['hooks', 'statusLine']);
  });

  it('parallel sessions keep separate HTTP destinations and never share a settings file', async () => {
    const { work } = await createWork(project, { title: 'Parallel' });
    const options = [
      { sessionId: 's-01', hookUrl: 'http://127.0.0.1:40001/hooks' },
      { sessionId: 's-02', hookUrl: 'http://127.0.0.1:40002/hooks' },
    ];
    const files = await Promise.all(options.map(option => writeWorkSettings(project, work.id, option)));
    expect(new Set(files).size).toBe(2);
    for (const [index, file] of files.entries()) expect(await readFile(file, 'utf8')).toBe(workSettingsJson(options[index]));
  });

  it.each(['../outside', 's-01/../../outside', '', 's-01\\outside'])('rejects unsafe session file identity %s', async sessionId => {
    const { work } = await createWork(project, { title: 'Bounds' });
    await expect(writeWorkSettings(project, work.id, { sessionId })).rejects.toThrow('invalid-session-id');
  });

  it.each(['settings-directory', 'session-file', 'works-directory'])('rejects a redirected %s without touching foreign settings', async kind => {
    const { work } = await createWork(project, { title: 'No-follow' });
    const paths = workPaths(project, work.id);
    const foreign = path.join(home, 'foreign');
    await mkdir(foreign);
    const target = path.join(foreign, 's-01.json');
    const original = '{"humanNativeSetting":true}\n';
    await writeFile(target, original);
    if (kind === 'settings-directory') await symlink(foreign, path.join(paths.dir, 'settings'));
    else if (kind === 'session-file') {
      await mkdir(path.join(paths.dir, 'settings'));
      await symlink(target, path.join(paths.dir, 'settings', 's-01.json'));
    } else {
      const foreignWork = path.join(foreign, work.id, 'settings');
      await mkdir(foreignWork, { recursive: true });
      await writeFile(path.join(foreignWork, 's-01.json'), original);
      await rm(path.dirname(paths.dir), { recursive: true });
      await symlink(foreign, path.dirname(paths.dir));
    }
    await expect(writeWorkSettings(project, work.id, { sessionId: 's-01' })).rejects.toThrow();
    expect(await readFile(target, 'utf8')).toBe(original);
    if (kind === 'works-directory') expect(await readFile(path.join(foreign, work.id, 'settings', 's-01.json'), 'utf8')).toBe(original);
  });

  it.each(['directory', 'fifo'])('rejects a special session leaf (%s) without opening it for writing', async kind => {
    const { work } = await createWork(project, { title: 'Special' });
    const parent = path.join(workPaths(project, work.id).dir, 'settings');
    await mkdir(parent);
    const leaf = path.join(parent, 's-01.json');
    if (kind === 'directory') await mkdir(leaf);
    else execFileSync('mkfifo', [leaf]);
    await expect(writeWorkSettings(project, work.id, { sessionId: 's-01' })).rejects.toThrow();
  });

  it('atomically replaces a regular hard-linked session file without truncating its foreign link', async () => {
    const { work } = await createWork(project, { title: 'Hard link' });
    const parent = path.join(workPaths(project, work.id).dir, 'settings');
    await mkdir(parent);
    const foreign = path.join(home, 'human.json');
    const original = '{"humanNativeSetting":true}\n';
    await writeFile(foreign, original);
    await link(foreign, path.join(parent, 's-01.json'));
    const options = { sessionId: 's-01', hookUrl: 'http://127.0.0.1:40001/hooks' };
    const file = await writeWorkSettings(project, work.id, options);
    expect(await readFile(foreign, 'utf8')).toBe(original);
    expect(await readFile(file, 'utf8')).toBe(workSettingsJson(options));
    expect((await stat(file)).mode & 0o777).toBe(0o600);
  });

});

describe('GLM settings', () => {
  it('keeps model and hooks without endpoint, env or key', () => {
    const settings = workSettings({
      provider: 'glm',
      model: 'glm-5.3-flash[1m]',
      hookUrl: 'http://127.0.0.1:53123/hooks',
    });
    expect(settings.model).toBe('glm-5.3-flash[1m]');
    expect(Object.keys(settings).sort()).toEqual(['hooks', 'model', 'statusLine']);
    const http = settings.hooks['Stop']?.[0]?.hooks.find((hook) => hook.type === 'http');
    expect(http).toMatchObject({
      headers: { Authorization: 'Bearer $PARLEY_HOOK_CAPABILITY' },
      allowedEnvVars: ['PARLEY_HOOK_CAPABILITY', 'PARLEY_SESSION_ID'],
    });
    expect(JSON.stringify(settings)).not.toContain('ANTHROPIC');
  });
});

describe('токен хуков, заданный явно (спека подписок 5.3, К13)', () => {
  const hookUrl = 'http://127.0.0.1:53123/hooks';
  const httpOf = (settings: ReturnType<typeof workSettings>) => settings.hooks['Stop']?.[0]?.hooks.find((hook) => hook.type === 'http');

  it('hookTokenEnv главнее умолчания по provider: аккаунт и свой провайдер получают PARLEY_HOOK_CAPABILITY, не будучи glm', () => {
    expect(httpOf(workSettings({ hookTokenEnv: 'PARLEY_HOOK_CAPABILITY', hookUrl }))).toMatchObject({
      headers: { Authorization: 'Bearer $PARLEY_HOOK_CAPABILITY' },
      allowedEnvVars: ['PARLEY_HOOK_CAPABILITY', 'PARLEY_SESSION_ID'],
    });
  });

  it('без hookTokenEnv умолчание прежнее: у glm PARLEY_HOOK_CAPABILITY, у остальных PARLEY_HOOK_TOKEN', () => {
    expect(httpOf(workSettings({ provider: 'glm', hookUrl }))).toMatchObject({ headers: { Authorization: 'Bearer $PARLEY_HOOK_CAPABILITY' } });
    expect(httpOf(workSettings({ hookUrl }))).toMatchObject({ headers: { Authorization: 'Bearer $PARLEY_HOOK_TOKEN' } });
  });
});

describe('все инструменты браузера разрешены заранее, browser_evaluate, browser_cookies и browser_storage тоже (решение владельца 2026-10-21, 5.4)', () => {
  const ALLOWED = ['tabs', 'console', 'network', 'screenshot', 'open', 'navigate', 'auth', 'snapshot', 'action', 'wait_for', 'resize', 'evaluate', 'cookies', 'storage', 'downloads', 'close'].map((op) => `mcp__parley__browser_${op}`);

  it('без канала агента правил нет', () => {
    expect(workSettings()).not.toHaveProperty('permissions');
  });

  it('с каналом — четырнадцать правил браузера и close_session в allow и никакого ask (правило ask сильнее allow и спрашивало бы при каждом вызове); без канала — поля нет', () => {
    expect(workSettings({ allowBrowser: true }).permissions).toEqual({ allow: [...ALLOWED, 'mcp__parley__close_session'] });
    for (const op of ['evaluate', 'cookies', 'storage']) expect(workSettings({ allowBrowser: true }).permissions?.allow).toContain(`mcp__parley__browser_${op}`);
    expect(workSettingsJson({ allowBrowser: true })).not.toContain('"ask"');
    expect(workSettings({ allowBrowser: false })).not.toHaveProperty('permissions');
  });

  it('имена правил собраны из настоящих имён сервера и инструментов', () => {
    expect(BROWSER_PERMISSIONS).toEqual(BROWSER_TOOLS.map((tool) => `mcp__${MCP_SERVER_NAME}__${tool.name}`));
    const close = TOOLS.find((tool) => tool.name === 'close_session');
    expect(close).toBeDefined();
    expect(CLOSE_SESSION_PERMISSION).toBe(`mcp__${MCP_SERVER_NAME}__${close?.name}`);
  });

  it('close_session разрешён сессии с каналом без вопроса; у сессии без канала правила нет', () => {
    expect(workSettings({ allowBrowser: true }).permissions?.allow).toContain(CLOSE_SESSION_PERMISSION);
    expect(workSettings({ allowBrowser: false })).not.toHaveProperty('permissions');
  });
});


it('writes the audited sandbox block only for autonomous settings', () => {
  expect(workSettings().sandbox).toBeUndefined();
  expect(workSettings({ autonomous: true }).sandbox).toEqual({ enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, autoAllowBashIfSandboxed: true });
});

it.each([200, 403])('передаёт гостевой SessionStart в аутентифицированный приёмник и учитывает HTTP %s', async status => {
  const received: Array<{ headers: object; body: string }> = [];
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => { received.push({ headers: request.headers, body }); response.writeHead(status); response.end('{}'); });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address() as { port: number };
    const settings = workSettings({ hookUrl: `http://127.0.0.1:${address.port}/hooks`, guest: { readOnly: false } });
    const hook = settings.hooks.SessionStart![0]!.hooks[0]!;
    expect(hook.type).toBe('command');
    if (hook.type !== 'command') throw new Error('SessionStart needs a command hook in Claude Code 2.1.347');
    const child = spawn('/bin/sh', ['-c', hook.command], { env: { ...process.env, PARLEY_HOOK_TOKEN: 'synthetic-hook-token', PARLEY_SESSION_ID: 'synthetic-session' } });
    expect(child.spawnargs.join(' ')).not.toContain('synthetic-hook-token');
    const closed = once(child, 'close');
    const body = JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'synthetic-provider-session' });
    child.stdin.end(body);
    expect((await closed)[0]).toBe(status === 200 ? 0 : 22);
    expect(received).toEqual([{ headers: expect.objectContaining({ authorization: 'Bearer synthetic-hook-token', 'x-parley-session': 'synthetic-session', 'content-type': 'application/json' }), body }]);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});

describe('запуск общей песочницы: без командных хуков и строки статуса (Р8, задача 12.4)', () => {
  const url = 'http://127.0.0.1:4321/hooks';
  const shared = workSettings({ hookUrl: url, sharedSandbox: true, packetBridge: '"/x/bridge" "http://127.0.0.1:4321/packet" PARLEY_HOOK_TOKEN', own: { deny: ['Edit(//tmp/**)'] } });

  it('ни одного командного хука и строки статуса; родная песочница CLI выключена — вложенная под общей не стартует', () => {
    const commands = Object.values(shared.hooks).flatMap(groups => groups.flatMap(group => group.hooks)).filter(hook => hook.type === 'command');
    expect(commands).toEqual([]);
    expect(shared).not.toHaveProperty('statusLine');
    expect(shared.sandbox).toEqual({ enabled: false });
    expect(JSON.stringify(shared)).not.toContain('cat >>');
  });

  it('HTTP-хук на каждое событие ленты, в том числе все события журнала (вопрос, разрешение, конец хода, StopFailure)', () => {
    expect(Object.keys(shared.hooks).sort()).toEqual([...FEED_HOOK_EVENTS].sort());
    for (const event of JOURNAL_HOOK_EVENTS) {
      expect(shared.hooks[event], event).toEqual([{ hooks: [feedHook(url, event, 'PARLEY_HOOK_TOKEN')] }]);
    }
  });

  // Режим `dontAsk` (12.5): что не в `allow`, отклоняется, поэтому список закрыт и сверяется целиком.
  it('правила own — второй рубеж: allow — ровно шесть инструментов own и три инструмента Parley, deny на месте', () => {
    expect(shared.permissions).toEqual({
      blockWritesOutsideWorkingDirectories: true,
      allow: ['Read', 'Write', 'Edit', 'NotebookEdit', 'Bash', 'ToolSearch', 'mcp__parley__report', 'mcp__parley__check_inbox', 'mcp__parley__wait_for'],
      deny: ['Edit(//tmp/**)'],
    });
  });

  it('без адреса приёмника хуков — отказ: хост не узнал бы ни о вопросе, ни о конце хода', () => {
    expect(() => workSettings({ sharedSandbox: true })).toThrow('shared-sandbox-needs-hook-url');
  });

  it('без признака файл прежний (строка статуса и журнальные хуки на месте)', () => {
    const plain = workSettings({ hookUrl: url });
    expect(plain.statusLine).toBeDefined();
    expect(JSON.stringify(plain)).toContain('cat >>');
  });
});
