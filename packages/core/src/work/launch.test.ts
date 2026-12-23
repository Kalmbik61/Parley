import { readNativeContext, readNativeSkillCatalog } from './native-context.js';
import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseTomlAssignment, type TomlValue } from '../../test/toml-mini.js';
import type { SkillCatalog } from '../skills/catalog.js';
import { claudeSkillRoute, codexSkillRoute } from './skill-reduction.js';
import {
  applyAutoTitle,
  autoTitleOf,
  createNewSession,
  createPendingSession,
  finishExited,
  isNewLabel,
  isUntitledWork,
  linkSession,
  NEW_LABEL,
  planLaunch,
  planNew,
  planResume,
  readBrief,
  recordCodexProcessThread,
  resetPointerLabel,
  startSession,
  UNTITLED_WORK,
  type LaunchOptions,
  type LaunchPlan,
} from './launch.js';
import { QWEN_SYSTEM_SETTINGS_ENV } from './qwen-settings-file.js';
import { OPENCODE_CONFIG_ENV } from './opencode-config.js';
import { buildBrief, writeBrief } from './brief.js';
import { claudeTrustMarksFile } from './claude-trust.js';
import { applyAgentSwitch } from './agent-switch.js';
import { BROWSER_PRIORITY_RULE, stableGuidance } from './guidance.js';
import { contextFromEnv } from '../mcp/context.js';
import { createToolRunner } from '../mcp/tools.js';
import { customProvidersFile, writeCustomProviders, type CustomProviderRecord } from '../custom-providers.js';
import { PROVIDERS } from '../providers.js';
import { agentFileText } from '../parley-agents/file.js';
import { agentsDir } from '../parley-agents/catalog.js';
import { setResult } from './map.js';
import { defaultSessionName } from './names.js';
import { submitPlanItem } from './plans.js';
import { resolveProposal, setProposal } from './proposals.js';
import { addRoom } from './rooms.js';
import { CLOSE_SESSION_PERMISSION, packetBridgeCommand, workSettingsJson } from './settings-file.js';
import { createWork, readMap, updateMap, workPaths, workVersion } from './store.js';
import { createWorktree } from './worktree.js';
import { grantTrust, revokeTrust } from './trust.js';
import { scheduledClaudeProjectTrusted } from './scheduled-session.js';
import { BRANCH_PREFIX } from '../names.js';

const runGit = promisify(execFile);
async function sessionWorktree(workId: string, sessionId: string, cwd = path.join(project, 'session-worktree')) {
  await runGit('git', ['init', '-b', 'main', project]);
  await runGit('git', ['-C', project, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', 'commit', '--allow-empty', '-m', 'Initialize launch fixture']);
  const info = { path: cwd, branch: `${BRANCH_PREFIX}${workId}/${sessionId}`, base: 'main', createdAt: null };
  await createWorktree(project, info);
  return info;
}

/** Historical parent links remain readable, but are never created by production APIs. */
async function historicalChild(projectPath: string, workId: string, parentId: string) {
  const created = await createNewSession(projectPath, workId);
  const map = await updateMap(projectPath, workId, (current) => {
    const child = current.sessions.find((row) => row.id === created.session.id)!;
    child.parent = parentId;
    child.contextFrom = [parentId];
  });
  const session = map.sessions.find((row) => row.id === created.session.id)!;
  await writeBrief(projectPath, map, session.id);
  return { workId, session };
}

/** Пути к бинарям подменяются на заглушку: настоящий агент здесь не запускается. */
const STUB = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'test',
  'stub-agent.mjs',
);

let home = '';
let project = '';
let logs = '';
const saved: Record<string, string | undefined> = {};

const setEnv = (name: string, value: string | undefined): void => {
  // Исходное значение — при первой подмене: повторная подмена в том же тесте не должна сохранить подменённое.
  if (!(name in saved)) saved[name] = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
};

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), 'parley-home-'));
  project = await mkdtemp(path.join(tmpdir(), 'parley-project-'));
  // Пустой корень истории: метрики читаются отсюда, а не из настоящего ~/.claude.
  logs = await mkdtemp(path.join(tmpdir(), 'parley-logs-'));
  process.env['PARLEY_HOME'] = home;
  setEnv('PARLEY_CLAUDE_BIN', STUB);
  setEnv('PARLEY_CODEX_BIN', STUB);
  setEnv('PARLEY_GLM_BIN', '');
  // Навигатор включён по умолчанию (с 2026-10-06): тесты вне блоков про навигатор проверяют запуск без него и
  // потому выключают его явно, а блоки про навигатор включают его сами (`setEnv('PARLEY_SKILL_NAVIGATOR', '1')`
  // или `undefined` для значения по умолчанию).
  setEnv('PARLEY_SKILL_NAVIGATOR', '0');
  setEnv('HARNAS_SKILL_NAVIGATOR', undefined);
  // План возобновления Claude ищет транскрипт сессии в корне истории — здесь, а не в настоящем ~/.claude.
  setEnv('PARLEY_CLAUDE_PROJECTS_DIR', logs);
});

const defaultCatalog = codexSkillRoute.catalog;
afterEach(async () => {
  claudeSkillRoute.catalogReady = true;
  codexSkillRoute.catalog = defaultCatalog;
  delete process.env['PARLEY_HOME'];
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
    delete saved[name];
  }
  await Promise.all([home, project, logs].map((dir) => rm(dir, { recursive: true, force: true })));
});

/** Работа с одной `pending` сессией — исходная точка всех запусков. */
async function pending(provider: string): Promise<{ workId: string; sessionId: string }> {
  const created = await createWork(project, { title: 'Авторизация', goal: 'логин по e-mail' });
  const workId = created.work.id;
  const sessionId = await createPendingSession(project, workId, {
    provider,
    label: 'тесты',
    task: 'прогнать e2e после шагов 1–3',
  });
  return { workId, sessionId };
}

const sessionOf = async (workId: string, sessionId: string) => {
  const session = (await readMap(project, workId)).sessions.find((item) => item.id === sessionId);
  if (session === undefined) throw new Error(`нет сессии ${sessionId}`);
  return session;
};

/**
 * Транскрипт Claude Code с этим id в корне истории (`logs`): он появляется после первого сообщения
 * сессии, и только тогда её есть что продолжать по `--resume`.
 */
async function claudeTranscript(id: string): Promise<void> {
  const dir = path.join(logs, '-private-tmp-parley-project');
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, `${id}.jsonl`), '{"type":"user"}\n');
}

/**
 * Конфигурация Claude Code этого теста: пустая папка вместо настоящего `~/.claude`, где у разработчика может стоять мод jev.
 * Лежит внутри `home` и уходит вместе с ним.
 */
async function claudeConfig(plugins: Array<{ name?: string; folder?: string }> = []): Promise<string> {
  const dir = path.join(home, 'claude-config');
  await mkdir(dir, { recursive: true });
  setEnv('CLAUDE_CONFIG_DIR', dir);
  for (const plugin of plugins) {
    const manifest = path.join(dir, 'skills', plugin.folder ?? 'jev-skill-suggestion', '.claude-plugin');
    await mkdir(manifest, { recursive: true });
    await writeFile(path.join(manifest, 'plugin.json'), JSON.stringify({ name: plugin.name ?? 'jev-skill-suggestion', version: '0.1.0' }));
  }
  return dir;
}

describe('создание pending сессии', () => {
  it('кладёт запись в карту и пишет бриф на диск', async () => {
    const { workId, sessionId } = await pending('claude');
    const session = await sessionOf(workId, sessionId);

    expect(session.lifecycle).toBe('pending');
    expect(session.parent).toBeNull();
    const brief = await readFile(
      path.join(workPaths(project, workId).briefs, `${sessionId}.md`),
      'utf8',
    );
    expect(brief).toContain('Авторизация');
    expect(brief).toContain('прогнать e2e');
    expect(brief).toContain('report');
  });

  it('историческая дочерняя сессия: родитель, контекст и бриф с его резюме', async () => {
    const { workId, sessionId } = await pending('claude');
    await updateMap(project, workId, (map) => {
      const parent = map.sessions.find((item) => item.id === sessionId);
      if (parent !== undefined) parent.summary = 'миграции готовы';
    });

    const { session: child } = await historicalChild(project, workId, sessionId);
    expect(child.parent).toBe(sessionId);
    expect(child.contextFrom).toEqual([sessionId]);
    const brief = await readFile(
      path.join(workPaths(project, workId).briefs, `${child.id}.md`),
      'utf8',
    );
    expect(brief).toContain('тесты');
    expect(brief).toContain('миграции готовы');
  });

  it('rejects new child sessions before changing the map or writing a brief', async () => {
    const { workId, sessionId } = await pending('claude');
    const before = await readMap(project, workId);
    await expect(createPendingSession(project, workId, {
      provider: 'claude', label: 'child', task: 'task', parent: sessionId,
    })).rejects.toThrow(/child|parent/i);
    expect(await readMap(project, workId)).toEqual(before);
  });

  it('пропавший бриф собирается заново — запускать сессию всё равно нужно', async () => {
    const { workId, sessionId } = await pending('claude');
    await rm(path.join(workPaths(project, workId).briefs, `${sessionId}.md`));

    expect(await readBrief(project, workId, sessionId)).toContain('прогнать e2e');
  });
});

/** Окружение сессии работы: два имени на одно значение (R3) — новое читают все, прежнее — старые скрипты. */
const sessionEnv = (workDir: string, sessionId: string): Record<string, string> => ({
  PARLEY_WORK_DIR: workDir,
  PARLEY_SESSION_ID: sessionId,
  HARNAS_WORK_DIR: workDir,
  HARNAS_SESSION_ID: sessionId,
  PARLEY_SKILL_NAVIGATOR: '0',
  HARNAS_SKILL_NAVIGATOR: '0',
  PARLEY_NATIVE_CONTEXT_REVISION: expect.any(String),
  HARNAS_NATIVE_CONTEXT_REVISION: expect.any(String),
});

describe('createNewSession: назначение плеча опыта пишется той же записью (Э-1, уточнение 9)', () => {
  it('назначение ложится в запись сессии при создании, на обоих путях (проект без работ и выбранная работа); без него поля нет', async () => {
    const trial = { name: 'exp-a', arm: 'control' as const, at: '2026-11-17T10:00:00.000Z', tag: '0123456789abcdef0123456789abcdef' };
    const fresh = await createNewSession(project, null, trial);
    expect((await readMap(project, fresh.workId)).sessions[0]?.trial).toEqual(trial);
    expect(fresh.session.trial).toEqual(trial);

    const { workId } = await pending('claude');
    const chosen = await createNewSession(project, workId, { ...trial, arm: 'packet' });
    const plain = await createNewSession(project, workId);
    const map = await readMap(project, workId);
    expect(map.sessions.find((session) => session.id === chosen.session.id)?.trial).toEqual({ ...trial, arm: 'packet' });
    expect(map.sessions.find((session) => session.id === plain.session.id)).not.toHaveProperty('trial');
  });
});

describe('метки быстрой сессии и автозаголовок', () => {
  it('быстрая сессия в проекте без работ: работа — английская метка, сессия — имя по номеру', async () => {
    const created = await createNewSession(project, null);
    const map = await readMap(project, created.workId);

    expect(map.work.title).toBe(UNTITLED_WORK);
    expect(created.session.label).toBe(defaultSessionName(created.session.id));
    expect(map.sessions[0]?.label).toBe('Ralph');
    expect(`${UNTITLED_WORK} ${NEW_LABEL} ${created.session.label}`).not.toMatch(/[А-Яа-яЁё]/);
  });

  it('дочерняя и быстрая сессия работы получают имена своих номеров, а не метку новой сессии', async () => {
    const { workId, sessionId } = await pending('claude');
    const quick = await createNewSession(project, workId);
    const { session: child } = await historicalChild(project, workId, sessionId);

    expect([quick.session.label, child.label]).toEqual([
      defaultSessionName(quick.session.id),
      defaultSessionName(child.id),
    ]);
    const map = await readMap(project, workId);
    expect(map.sessions.map((item) => item.label)).not.toContain(NEW_LABEL);
    expect(new Set(map.sessions.map((item) => item.label)).size).toBe(map.sessions.length);
  });

  it('бриф дочерней сессии не несёт русской метки: агент читает её в «Your session»', async () => {
    const { workId, sessionId } = await pending('claude');
    const { session: child } = await historicalChild(project, workId, sessionId);
    const brief = await readFile(
      path.join(workPaths(project, workId).briefs, `${child.id}.md`),
      'utf8',
    );

    expect(brief).toContain(`## Your session: ${child.id} — ${defaultSessionName(child.id)}`);
  });

  it('метки узнаются и в прежней русской записи: карты старых сборок', () => {
    expect(isNewLabel(NEW_LABEL)).toBe(true);
    expect(isNewLabel('новая сессия')).toBe(true);
    expect(isNewLabel('бэкенд')).toBe(false);
    expect(isNewLabel('')).toBe(false);
    expect(isUntitledWork(UNTITLED_WORK)).toBe(true);
    expect(isUntitledWork('без названия')).toBe(true);
    expect(isUntitledWork('Авторизация')).toBe(false);
  });

  it('служебный текст вместо ярлыка (автозаголовок сборок до 0.2.0) — ярлыка нет, автозаголовок переименует', async () => {
    const polluted =
      '<local-command-caveat>The command below was run directly in Claude Code, not sent to you as a request, and its output goes straight to the user.</loca…';
    expect(isNewLabel(polluted)).toBe(true);
    expect(isNewLabel('<command-name>/model</command-name>')).toBe(true);
    expect(isNewLabel('<b>бэкенд</b>')).toBe(false);

    const created = await createNewSession(project, null);
    await updateMap(project, created.workId, (map) => {
      map.sessions[0]!.label = polluted;
      // Заголовок безымянной работы тот же автозаголовок портил вместе с ярлыком.
      map.work.title = polluted;
    });
    expect(isUntitledWork(polluted)).toBe(true);
    await applyAutoTitle(project, created.workId, created.session.id, 'Приложение для заметок');
    const healed = await readMap(project, created.workId);
    expect(healed.sessions[0]?.label).toBe('Приложение для заметок');
    expect(healed.work.title).toBe('Приложение для заметок');
  });

  // Ярлык агента комнаты, какой писали сборки до 0.7.0 включительно: автозаголовок взял указатель на письма.
  const POINTER = 'New messages (1) in r-01 "Second". Call check_inbox.';

  it('указатель на письма вместо ярлыка и заголовка работы — не имя (сборки до 0.7.0 включительно)', () => {
    expect(isNewLabel(POINTER)).toBe(true);
    expect(isNewLabel('New messages (2). Call check_inbox.')).toBe(true);
    expect(isUntitledWork(POINTER)).toBe(true);
    // Похожее, но своё имя — имя.
    expect(isNewLabel('New messages handling')).toBe(false);
  });

  it('applyAutoTitle указатель именем не ставит, карту не переписывает', async () => {
    const created = await createNewSession(project, null);
    const before = workVersion(project, created.workId);

    await applyAutoTitle(project, created.workId, created.session.id, POINTER);

    // Запись поднимает версию строки работы всегда, так что та же версия — карту не писали.
    expect(workVersion(project, created.workId)).toBe(before);
    const map = await readMap(project, created.workId);
    expect(map.sessions[0]?.label).toBe(created.session.label);
    expect(map.work.title).toBe(UNTITLED_WORK);
  });

  it('autoTitleOf: разговор, начатый указателем, имени из лога не получает — кроме /rename человека', () => {
    const fromPointer = { firstPromptPointer: true as const };
    // `ai-title`, сгенерированный по указателю, и сам указатель из реплики — не имя.
    expect(autoTitleOf({ title: 'Проверка входящих сообщений', titleSource: 'ai', ...fromPointer })).toBeNull();
    expect(autoTitleOf({ title: POINTER, titleSource: 'last-prompt', ...fromPointer })).toBeNull();
    expect(autoTitleOf({ title: POINTER, titleSource: 'first-text', ...fromPointer })).toBeNull();
    // `custom-title` пишет только `/rename` человека — явный выбор имени.
    expect(autoTitleOf({ title: 'ревьюер', titleSource: 'custom', ...fromPointer })).toBe('ревьюер');
    // Обычное начало: указатель, пришедший последним, — не имя (ждём ai-title), прочее — как было.
    expect(autoTitleOf({ title: POINTER, titleSource: 'last-prompt' })).toBeNull();
    expect(autoTitleOf({ title: 'Починить сборку', titleSource: 'ai' })).toBe('Починить сборку');
    expect(autoTitleOf({ title: 'почини парсер', titleSource: 'last-prompt' })).toBe('почини парсер');
    expect(autoTitleOf({ title: null, titleSource: null })).toBeNull();
    expect(autoTitleOf(undefined)).toBeNull();
  });

  it('resetPointerLabel: ярлык-указатель и такой же заголовок работы — снова метки; updatedAt не сдвигается', async () => {
    const created = await createNewSession(project, null);
    const other = await createNewSession(project, created.workId);
    await updateMap(project, created.workId, (map) => {
      map.sessions[0]!.label = POINTER;
      map.work.title = POINTER;
      map.sessions[1]!.label = POINTER;
    });
    const before = (await readMap(project, created.workId)).work.updatedAt;

    await resetPointerLabel(project, created.workId, created.session.id);

    const map = await readMap(project, created.workId);
    expect(map.sessions[0]?.label).toBe(NEW_LABEL);
    expect(map.work.title).toBe(UNTITLED_WORK);
    // Чинится только названная сессия: соседнюю хост вернёт своим вызовом.
    expect(map.sessions.find((item) => item.id === other.session.id)?.label).toBe(POINTER);
    expect(map.work.updatedAt).toBe(before);
  });

  it('resetPointerLabel: настоящее имя и название не трогает', async () => {
    const { workId } = await pending('claude');
    const quick = await createNewSession(project, workId);
    await updateMap(project, workId, (map) => {
      map.sessions.find((item) => item.id === quick.session.id)!.label = 'бэкенд';
    });

    await resetPointerLabel(project, workId, quick.session.id);

    const map = await readMap(project, workId);
    expect(map.sessions.find((item) => item.id === quick.session.id)?.label).toBe('бэкенд');
    expect(map.work.title).toBe('Авторизация');
  });

  it('автозаголовок переименует сессию с меткой старой сборки и безымянную работу один раз', async () => {
    const created = await createNewSession(project, null);
    // Новые сессии имя уже имеют: метка `NEW_LABEL` осталась только в картах старых сборок.
    await updateMap(project, created.workId, (map) => {
      map.sessions[0]!.label = NEW_LABEL;
    });

    await applyAutoTitle(project, created.workId, created.session.id, 'Починить сборку');
    const map = await readMap(project, created.workId);
    expect(map.sessions[0]?.label).toBe('Починить сборку');
    expect(map.work.title).toBe('Починить сборку');

    // Ярлык уже не метка: второй заголовок ничего не меняет.
    await applyAutoTitle(project, created.workId, created.session.id, 'Другой заголовок');
    const again = await readMap(project, created.workId);
    expect(again.sessions[0]?.label).toBe('Починить сборку');
    expect(again.work.title).toBe('Починить сборку');
  });

  it('карта старой сборки: русские метки тоже переименуются автозаголовком', async () => {
    const created = await createNewSession(project, null);
    await updateMap(project, created.workId, (map) => {
      map.work.title = 'без названия';
      const session = map.sessions[0];
      if (session !== undefined) session.label = 'новая сессия';
    });

    await applyAutoTitle(project, created.workId, created.session.id, 'Починить сборку');
    const map = await readMap(project, created.workId);
    expect(map.sessions[0]?.label).toBe('Починить сборку');
    expect(map.work.title).toBe('Починить сборку');
  });

  it('названную человеком работу автозаголовок не трогает, а метку старой сборки у сессии меняет', async () => {
    const { workId } = await pending('claude');
    const quick = await createNewSession(project, workId);
    await updateMap(project, workId, (map) => {
      map.sessions.find((item) => item.id === quick.session.id)!.label = NEW_LABEL;
    });

    await applyAutoTitle(project, workId, quick.session.id, 'Починить сборку');
    const map = await readMap(project, workId);
    expect(map.work.title).toBe('Авторизация');
    expect(map.sessions.find((item) => item.id === quick.session.id)?.label).toBe(
      'Починить сборку',
    );
  });

  it('переименованную руками сессию автозаголовок не трогает, а безымянную работу называет', async () => {
    const created = await createNewSession(project, null);
    await updateMap(project, created.workId, (map) => {
      const session = map.sessions[0];
      if (session !== undefined) session.label = 'бэкенд';
    });

    await applyAutoTitle(project, created.workId, created.session.id, 'Починить сборку');
    const map = await readMap(project, created.workId);
    expect(map.sessions[0]?.label).toBe('бэкенд');
    expect(map.work.title).toBe('Починить сборку');
  });

  it('сессия с именем по умолчанию ярлык не меняет, безымянную работу называет — один раз', async () => {
    const created = await createNewSession(project, null);

    await applyAutoTitle(project, created.workId, created.session.id, 'Починить сборку');
    const map = await readMap(project, created.workId);
    expect(map.sessions[0]?.label).toBe(created.session.label);
    expect(map.sessions[0]?.label).toBe(defaultSessionName(created.session.id));
    expect(map.work.title).toBe('Починить сборку');

    // Работа уже названа: второй заголовок не меняет ни ярлык, ни название.
    await applyAutoTitle(project, created.workId, created.session.id, 'Другой заголовок');
    const again = await readMap(project, created.workId);
    expect(again.sessions[0]?.label).toBe(created.session.label);
    expect(again.work.title).toBe('Починить сборку');
  });

  it('сессия с именем в названной работе: автозаголовок ничего не меняет', async () => {
    const { workId } = await pending('claude');
    const quick = await createNewSession(project, workId);

    await applyAutoTitle(project, workId, quick.session.id, 'Починить сборку');

    const map = await readMap(project, workId);
    expect(map.sessions.find((item) => item.id === quick.session.id)?.label).toBe(quick.session.label);
    expect(map.work.title).toBe('Авторизация');
  });
});

describe('план запуска', () => {
  it('claude получает id сессии, конфиг MCP файлом и бриф промптом', async () => {
    const { workId, sessionId } = await pending('claude');
    const plan = await planLaunch(project, workId, await sessionOf(workId, sessionId));
    const paths = workPaths(project, workId);

    expect(plan.command).toBe('claude');
    expect(plan.cwd).toBe(project);
    expect(plan.env).toEqual({ ...sessionEnv(paths.dir, sessionId), CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS: '1860000' });
    expect(plan.providerSessionId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-/);
    expect(plan.args.slice(0, 2)).toEqual(['--session-id', plan.providerSessionId]);

    const configFile = plan.args[plan.args.indexOf('--mcp-config') + 1];
    expect(configFile).toBe(path.join(paths.mcp, `${sessionId}.json`));
    const config = JSON.parse(await readFile(configFile as string, 'utf8'));
    expect(config.mcpServers.parley.env).toEqual(sessionEnv(paths.dir, sessionId));

    expect(plan.args.at(-1)).toContain('прогнать e2e');
  });

  it('codex получает сервер значением -c, файла конфига ему не пишется', async () => {
    const { workId, sessionId } = await pending('codex');
    const plan = await planLaunch(project, workId, await sessionOf(workId, sessionId));

    expect(plan.command).toBe('codex');
    const mcp = plan.args.find((arg) => arg.startsWith('mcp_servers.parley='));
    expect(mcp).toContain(workPaths(project, workId).dir);
    expect(plan.args[plan.args.indexOf(mcp as string) - 1]).toBe('-c');
    // Id снаружи codex не принимает — гадать за него нечего.
    expect(plan.providerSessionId).toBeNull();
    expect(plan.args).not.toContain('--session-id');
    await expect(
      readFile(path.join(workPaths(project, workId).mcp, `${sessionId}.json`), 'utf8'),
    ).rejects.toThrow();
  });

  it('codex: серверу, которому Codex режет окружение, уходит PARLEY_HOME запускающего', async () => {
    const { workId, sessionId } = await pending('codex');
    const plan = await planLaunch(project, workId, await sessionOf(workId, sessionId));

    const mcp = plan.args.find((arg) => arg.startsWith('mcp_servers.parley=')) as string;
    const { value } = parseTomlAssignment(mcp);
    expect((value as Record<string, TomlValue>)['env']).toMatchObject({
      ...sessionEnv(workPaths(project, workId).dir, sessionId),
      PARLEY_HOME: home,
      PARLEY_CODEX_BIN: STUB,
    });
  });

  it('codex: notify человека не подменяется, каталог events/ запуск не заводит', async () => {
    const { workId, sessionId } = await pending('codex');
    const plan = await planLaunch(project, workId, await sessionOf(workId, sessionId));

    expect(plan.args.some((arg) => arg.startsWith('notify='))).toBe(false);
    expect(plan.args).not.toContain('{notify}');
    await expect(stat(workPaths(project, workId).events)).rejects.toThrow();
    // Как и у Claude Code, сессия живёт под теми же переменными (оба имени).
    expect(plan.env).toEqual(sessionEnv(workPaths(project, workId).dir, sessionId));
  });

  it('codex: хуки (-c hooks.…) только в режиме parley настройки codexWriteApprovals, при hookUrl и команде — и при запуске, и при resume', async () => {
    const { workId, sessionId } = await pending('codex');
    const session = await sessionOf(workId, sessionId);
    const options = { hookUrl: 'http://127.0.0.1:41234/hooks', codexHookCommand: '/home/me/.parley/bin/parley-codex-hook' };
    const hookArgs = (args: string[]): string[] => args.filter((arg) => arg.startsWith('hooks.'));

    // Режим по умолчанию (auto): ни одного hooks.* даже с адресом и командой.
    expect(hookArgs((await planLaunch(project, workId, session, options)).args)).toEqual([]);

    setEnv('PARLEY_CODEX_WRITE_APPROVALS', 'parley');
    const launched = await planLaunch(project, workId, session, options);
    expect(hookArgs(launched.args)).toHaveLength(7);
    for (const arg of hookArgs(launched.args)) expect(launched.args[launched.args.indexOf(arg) - 1]).toBe('-c');
    // Без адреса или без команды — снова ни одного.
    expect(hookArgs((await planLaunch(project, workId, session, { codexHookCommand: options.codexHookCommand })).args)).toEqual([]);
    expect(hookArgs((await planLaunch(project, workId, session, { hookUrl: options.hookUrl })).args)).toEqual([]);

    const resumed = await planResume(project, workId, { ...session, providerSessionId: '7fa0e1ee-cc7b-4a1e-9d4e-000000000001' }, options);
    expect(hookArgs(resumed.args)).toEqual(hookArgs(launched.args));
  });

  it('codex: текст хуков побайтно одинаков между запусками', async () => {
    const { workId, sessionId } = await pending('codex');
    const session = await sessionOf(workId, sessionId);
    setEnv('PARLEY_CODEX_WRITE_APPROVALS', 'parley');
    const options = { hookUrl: 'http://127.0.0.1:1/hooks', codexHookCommand: '/h/bin/parley-codex-hook' };
    const first = (await planLaunch(project, workId, session, options)).args.filter((arg) => arg.startsWith('hooks.'));
    const second = (await planLaunch(project, workId, session, { ...options, hookUrl: 'http://127.0.0.1:2/hooks' })).args.filter((arg) => arg.startsWith('hooks.'));
    expect(second).toEqual(first);
  });

  it('hookUrl доезжает до файла --settings: HTTP-хуки ленты; без него файл прежний (вид «Chat»)', async () => {
    const { workId, sessionId } = await pending('claude');
    const url = 'http://127.0.0.1:41234/hooks';

    const withFeed = await planLaunch(project, workId, await sessionOf(workId, sessionId), {
      hookUrl: url,
    });
    const file = withFeed.args[withFeed.args.indexOf('--settings') + 1] as string;
    expect(await readFile(file, 'utf8')).toBe(workSettingsJson({ hookUrl: url }));

    const resumed = await planResume(project, workId, await sessionOf(workId, sessionId));
    expect(resumed.args[resumed.args.indexOf('--settings') + 1]).toBe(file);
    expect(await readFile(file, 'utf8')).toBe(workSettingsJson());
  });

  it('packetBridge: мост пакета комнаты только у claude и только с hookUrl; файл — свой у сессии; без него файл прежний', async () => {
    const url = 'http://127.0.0.1:41234/hooks';
    const packetBridge = { launcher: '/h/bin/parley-packet-hook', url: 'http://127.0.0.1:41234/hooks/packet' };
    const bridge = packetBridgeCommand(packetBridge.launcher, packetBridge.url, 'PARLEY_HOOK_TOKEN');
    const settingsOf = async (plan: { args: string[] }): Promise<string> => readFile(plan.args[plan.args.indexOf('--settings') + 1] as string, 'utf8');

    const claude = await pending('claude');
    const withBridge = await planLaunch(project, claude.workId, await sessionOf(claude.workId, claude.sessionId), { hookUrl: url, packetBridge });
    expect(withBridge.args[withBridge.args.indexOf('--settings') + 1]).toBe(path.join(workPaths(project, claude.workId).dir, 'settings', `${claude.sessionId}.json`));
    expect(await settingsOf(withBridge)).toBe(workSettingsJson({ hookUrl: url, packetBridge: bridge }));
    expect(await settingsOf(withBridge)).toContain('"timeout": 2');

    // Без hookUrl регистрации нет — моста нет; без packetBridge файл общий и прежний.
    const noUrl = await planLaunch(project, claude.workId, await sessionOf(claude.workId, claude.sessionId), { packetBridge });
    expect(await settingsOf(noUrl)).toBe(workSettingsJson());
    const plain = await planLaunch(project, claude.workId, await sessionOf(claude.workId, claude.sessionId), { hookUrl: url });
    expect(await settingsOf(plain)).toBe(workSettingsJson({ hookUrl: url }));

    // GLM — тот же CLI, но срез его не затрагивает.
    const glm = await pending('glm');
    const glmPlan = await planLaunch(project, glm.workId, await sessionOf(glm.workId, glm.sessionId), { hookUrl: url, packetBridge });
    expect(await settingsOf(glmPlan)).not.toContain('parley-packet-hook');
  });

  it('у claude ни notify, ни каталога codex-журнала запуск не добавляет', async () => {
    const { workId, sessionId } = await pending('claude');
    const plan = await planLaunch(project, workId, await sessionOf(workId, sessionId));
    expect(plan.args.join(' ')).not.toContain('notify=');
  });

  it('бриф перечитывается с диска: правку до запуска агент видит', async () => {
    const { workId, sessionId } = await pending('claude');
    const brief = path.join(workPaths(project, workId).briefs, `${sessionId}.md`);
    await writeFile(brief, 'правленый бриф\n', 'utf8');

    const plan = await planLaunch(project, workId, await sessionOf(workId, sessionId));
    expect(plan.args.at(-1)).toBe('правленый бриф\n');
  });

  it('с push в команде появляется флаг канала, а в конфиге MCP — PARLEY_CHANNEL', async () => {
    const { workId, sessionId } = await pending('claude');
    const plan = await planLaunch(project, workId, await sessionOf(workId, sessionId), {
      channel: true,
    });

    const at = plan.args.indexOf('--dangerously-load-development-channels');
    expect(at).toBeGreaterThan(-1);
    expect(plan.args[at + 1]).toBe('server:parley');
    expect(plan.warnings).toEqual([]);

    const configFile = plan.args[plan.args.indexOf('--mcp-config') + 1] as string;
    const config = JSON.parse(await readFile(configFile, 'utf8'));
    expect(config.mcpServers.parley.env.PARLEY_CHANNEL).toBe('1');
    expect(config.mcpServers.parley.env.HARNAS_CHANNEL).toBe('1');
  });

  it('без push ни флага, ни переменной: сессия живёт по pull', async () => {
    const { workId, sessionId } = await pending('claude');
    const plan = await planLaunch(project, workId, await sessionOf(workId, sessionId));

    expect(plan.args).not.toContain('--dangerously-load-development-channels');
    const configFile = plan.args[plan.args.indexOf('--mcp-config') + 1] as string;
    const config = JSON.parse(await readFile(configFile, 'utf8'));
    expect(config.mcpServers.parley.env).not.toHaveProperty('PARLEY_CHANNEL');
    expect(config.mcpServers.parley.env).not.toHaveProperty('HARNAS_CHANNEL');
  });

  it('оверрайд providers.json без {channel} выключает push, но не молча', async () => {
    // Оверрайд заменяет `args` целиком — это законно, и всё же push пропал бы
    // без следа: харнесс говорит об этом строкой статуса (4.4).
    await writeFile(
      path.join(home, 'providers.json'),
      JSON.stringify({ claude: { args: ['--session-id', '{sessionUuid}', '{prompt}'] } }),
      'utf8',
    );
    const { workId, sessionId } = await pending('claude');
    const plan = await planLaunch(project, workId, await sessionOf(workId, sessionId), {
      channel: true,
    });

    expect(plan.args).not.toContain('--dangerously-load-development-channels');
    expect(plan.warnings).toEqual(['providers.json has no {channel}: push is off']);
  });

  it('роль сессии уезжает флагом --agent; без роли пара выпадает целиком', async () => {
    // Пикера агентов при запуске нет: роль выбрана при создании записи, и запуск
    // обязан её донести — иначе сессия стартует обычным claude (5.1).
    const created = await createWork(project, { title: 'Авторизация', goal: '' });
    const workId = created.work.id;
    const roled = await createPendingSession(project, workId, {
      provider: 'claude',
      label: 'ревью',
      task: 'посмотреть шаги 1–3',
      agent: 'reviewer',
    });
    await mkdir(path.join(project, '.claude', 'agents'), { recursive: true });
    await writeFile(path.join(project, '.claude', 'agents', 'different-file.md'), '---\nname: reviewer\ndescription: Review\n---\nNative role.');
    const plan = await planLaunch(project, workId, await sessionOf(workId, roled));

    const at = plan.args.indexOf('--agent');
    expect(at).toBeGreaterThan(-1);
    expect(plan.args[at + 1]).toBe('reviewer');

    const plain = await createPendingSession(project, workId, {
      provider: 'claude',
      label: 'тесты',
      task: 'прогнать e2e',
    });
    const without = await planLaunch(project, workId, await sessionOf(workId, plain));
    expect(without.args).not.toContain('--agent');
  });

  it('createPendingSession пишет origin и recipeStart в карту; без них ключей нет', async () => {
    const created = await createWork(project, { title: 'Авторизация', goal: '' });
    const workId = created.work.id;
    const recipeStart = { key: 'k', row: 2, at: '2026-12-07T10:00:00.000Z' };
    const withOrigin = await createPendingSession(project, workId, { provider: 'claude', label: 'a', task: 't', origin: 'agent', recipeStart });
    const plain = await createPendingSession(project, workId, { provider: 'claude', label: 'b', task: 't' });
    const first = await sessionOf(workId, withOrigin);
    expect(first.origin).toBe('agent');
    expect(first.recipeStart).toEqual(recipeStart);
    const second = await sessionOf(workId, plain);
    expect(Object.hasOwn(second, 'origin')).toBe(false);
    expect(Object.hasOwn(second, 'recipeStart')).toBe(false);
  });

  it('неизвестный провайдер — ошибка, а не запуск наугад', async () => {
    const { workId, sessionId } = await pending('выдуманный');
    await expect(planLaunch(project, workId, await sessionOf(workId, sessionId))).rejects.toThrow(
      /выдуманный/,
    );
  });
});

describe('модель и усилие в плане запуска (дизайн комнат, 3.2)', () => {
  it('claude: выбор из диалога уезжает флагами --model и --effort', async () => {
    const { workId, sessionId } = await pending('claude');
    const plan = await planLaunch(project, workId, await sessionOf(workId, sessionId), {
      model: 'opus',
      effort: 'high',
    });

    expect(plan.args[plan.args.indexOf('--model') + 1]).toBe('opus');
    expect(plan.args[plan.args.indexOf('--effort') + 1]).toBe('high');
    // Бриф по-прежнему последним аргументом: позиционный промпт флагами не сдвигается.
    expect(plan.args.at(-1)).toContain('прогнать e2e');
  });

  it('быстрая сессия new несёт выбор так же', async () => {
    const created = await createNewSession(project, null);
    const plan = await planNew(project, created.workId, created.session, { effort: 'low' });

    expect(plan.args[plan.args.indexOf('--effort') + 1]).toBe('low');
    expect(plan.args).not.toContain('--model');
  });

  it('codex: --model и -c model_reasoning_effort рядом с MCP-переопределением', async () => {
    const { workId, sessionId } = await pending('codex');
    const plan = await planLaunch(project, workId, await sessionOf(workId, sessionId), {
      model: 'gpt-5.5',
      effort: 'medium',
    });

    expect(plan.args.some((arg) => arg.startsWith('mcp_servers.parley='))).toBe(true);
    expect(plan.args[plan.args.indexOf('--model') + 1]).toBe('gpt-5.5');
    expect(plan.args).toContain('model_reasoning_effort="medium"');
  });

  it('без выбора флагов нет: сессия живёт на модели и усилии по умолчанию', async () => {
    for (const provider of ['claude', 'codex']) {
      const { workId, sessionId } = await pending(provider);
      const plan = await planLaunch(project, workId, await sessionOf(workId, sessionId));
      expect(plan.args).not.toContain('--model');
      expect(plan.args).not.toContain('--effort');
      expect(plan.args.join(' ')).not.toContain('model_reasoning_effort');
    }
  });

  it('провайдер без флага в шаблоне выбор не получает — ни отказа, ни висячего значения', async () => {
    await writeFile(
      path.join(home, 'providers.json'),
      JSON.stringify({ claude: { args: ['--session-id', '{sessionUuid}', '{prompt}'] } }),
      'utf8',
    );
    const { workId, sessionId } = await pending('claude');
    const plan = await planLaunch(project, workId, await sessionOf(workId, sessionId), {
      model: 'opus',
      effort: 'high',
    });

    expect(plan.args).toEqual(['--session-id', plan.providerSessionId, plan.args.at(-1)]);
  });

  it('выбор, записанный spawn_session, уезжает флагами: хост поднимает pending без диалога', async () => {
    const created = await createWork(project, { title: 'Авторизация', goal: 'логин по e-mail' });
    const workId = created.work.id;
    const sessionId = await createPendingSession(project, workId, {
      provider: 'claude',
      label: 'тесты',
      task: 'прогнать e2e',
      model: 'opus',
      effort: 'high',
    });
    const stored = await sessionOf(workId, sessionId);
    expect(stored).toMatchObject({ model: 'opus', effort: 'high' });

    const plan = await planLaunch(project, workId, stored);

    expect(plan.args[plan.args.indexOf('--model') + 1]).toBe('opus');
    expect(plan.args[plan.args.indexOf('--effort') + 1]).toBe('high');
    // Бриф по-прежнему последним аргументом: позиционный промпт флагами не сдвигается.
    expect(plan.args.at(-1)).toContain('прогнать e2e');
  });

  it('codex: записанный выбор — --model и -c model_reasoning_effort', async () => {
    const created = await createWork(project, { title: 'Авторизация', goal: '' });
    const sessionId = await createPendingSession(project, created.work.id, {
      provider: 'codex',
      label: 'тесты',
      task: 'прогнать e2e',
      model: 'gpt-6-sol',
      effort: 'low',
    });
    const plan = await planLaunch(project, created.work.id, await sessionOf(created.work.id, sessionId));

    expect(plan.args[plan.args.indexOf('--model') + 1]).toBe('gpt-6-sol');
    expect(plan.args).toContain('model_reasoning_effort="low"');
  });

  it('выбор из диалога окна главнее записанного; невыбранное поле берётся из записи', async () => {
    const created = await createWork(project, { title: 'Авторизация', goal: '' });
    const workId = created.work.id;
    const sessionId = await createPendingSession(project, workId, {
      provider: 'claude',
      label: 'тесты',
      task: 'прогнать e2e',
      model: 'opus',
      effort: 'high',
    });
    const plan = await planLaunch(project, workId, await sessionOf(workId, sessionId), {
      model: 'sonnet',
    });

    expect(plan.args[plan.args.indexOf('--model') + 1]).toBe('sonnet');
    expect(plan.args[plan.args.indexOf('--effort') + 1]).toBe('high');
  });

  it('пустая запись без выбора: флагов нет, а поля model и effort в карте не появляются', async () => {
    const { workId, sessionId } = await pending('claude');
    const stored = await sessionOf(workId, sessionId);

    expect('model' in stored).toBe(false);
    expect('effort' in stored).toBe(false);
  });

  /** Сессия с записанным выбором, которую есть что продолжать: id у провайдера, у Claude — и транскрипт. */
  async function resumable(
    provider: string,
    choice: { model?: string; effort?: string },
    providerSessionId: string,
  ): Promise<{ workId: string; sessionId: string }> {
    const created = await createWork(project, { title: 'Авторизация', goal: '' });
    const sessionId = await createPendingSession(project, created.work.id, {
      provider,
      label: 'тесты',
      task: 'прогнать e2e',
      ...choice,
    });
    await updateMap(project, created.work.id, (map) => {
      const session = map.sessions.find((item) => item.id === sessionId);
      if (session !== undefined) session.providerSessionId = providerSessionId;
    });
    if (provider === 'claude') await claudeTranscript(providerSessionId);
    return { workId: created.work.id, sessionId };
  }

  it('возобновление Claude несёт записанные модель и усилие: effort при --resume Claude Code сам не вернёт', async () => {
    const id = 'c0ffee00-1111-2222-3333-444455556666';
    const { workId, sessionId } = await resumable('claude', { model: 'opus', effort: 'low' }, id);
    const plan = await planResume(project, workId, await sessionOf(workId, sessionId));

    expect(plan.args.slice(0, 2)).toEqual(['--resume', id]);
    expect(plan.args[plan.args.indexOf('--model') + 1]).toBe('opus');
    expect(plan.args[plan.args.indexOf('--effort') + 1]).toBe('low');
    expect(plan.args.filter((arg) => arg === '--effort')).toHaveLength(1);
  });

  it('при возобновлении выбор запуска главнее записанного; невыбранное поле берётся из карты', async () => {
    const { workId, sessionId } = await resumable(
      'claude',
      { model: 'opus', effort: 'low' },
      'c0ffee00-1111-2222-3333-444455556666',
    );
    const plan = await planResume(project, workId, await sessionOf(workId, sessionId), { model: 'sonnet' });

    expect(plan.args[plan.args.indexOf('--model') + 1]).toBe('sonnet');
    expect(plan.args[plan.args.indexOf('--effort') + 1]).toBe('low');
  });

  it('возобновление без записанного выбора — без флагов: модель Claude Code восстанавливает сам', async () => {
    const id = 'c0ffee00-1111-2222-3333-444455556666';
    const { workId, sessionId } = await resumable('claude', {}, id);
    const plan = await planResume(project, workId, await sessionOf(workId, sessionId));

    expect(plan.args.slice(0, 2)).toEqual(['--resume', id]);
    expect(plan.args).not.toContain('--model');
    expect(plan.args).not.toContain('--effort');
  });

  it('codex при возобновлении ни модели, ни усилия не несёт, даже записанных: тред помнит их сам', async () => {
    const { workId, sessionId } = await resumable(
      'codex',
      { model: 'gpt-6-sol', effort: 'ultra' },
      '7fa0e1ee-cc7b-4a1e-9d4e-000000000001',
    );
    const plan = await planResume(project, workId, await sessionOf(workId, sessionId));

    expect(plan.args[0]).toBe('resume');
    expect(plan.args).not.toContain('--model');
    expect(plan.args.join(' ')).not.toContain('model_reasoning_effort');
  });
});

describe('план возобновления', () => {
  it('идёт resumeArgs с id сессии у провайдера', async () => {
    const { workId, sessionId } = await pending('codex');
    await startSession(project, workId, sessionId, null);
    await finishExited(
      project,
      workId,
      sessionId,
      { exitCode: 0, signal: undefined },
      {
        claudeRoot: logs,
        codexRoot: logs,
      },
    );
    const map = await readMap(project, workId);
    map.sessions[0]!.providerSessionId = '7fa0e1ee-cc7b-4a1e-9d4e-000000000001';

    const plan = await planResume(project, workId, map.sessions[0]!);
    expect(plan.command).toBe('codex');
    expect(plan.args.slice(0, 3)).toEqual([
      'resume',
      '7fa0e1ee-cc7b-4a1e-9d4e-000000000001',
      '-c',
    ]);
    // Только `-c`: `--no-daemon` и `-a` после `resume <id>` не проверены на живом Codex (спека 3.6: «те же `-c`»).
    expect(plan.args).not.toContain('--no-daemon');
    expect(plan.args).not.toContain('-a');
    // Те же `-c`, что у запуска: MCP в тред Codex не сохраняется; notify человека не подменяется.
    expect(plan.args.some((arg) => arg.startsWith('mcp_servers.parley='))).toBe(true);
    expect(plan.args.some((arg) => arg.startsWith('notify='))).toBe(false);
    // Бриф второй раз не подставляется: сессия продолжается, а не начинается.
    expect(plan.args.join(' ')).not.toContain('прогнать e2e');
    // Указателя нет (ручной подъём) — промпта в конце нет, последним идёт значение `-c`.
    expect(plan.args.at(-2)).toBe('-c');
  });

  it('codex: указатель на письма при подъёме — последним аргументом resume', async () => {
    const { workId, sessionId } = await pending('codex');
    await updateMap(project, workId, (map) => {
      const session = map.sessions.find((item) => item.id === sessionId);
      if (session !== undefined) session.providerSessionId = '7fa0e1ee-cc7b-4a1e-9d4e-000000000001';
    });
    const plan = await planResume(project, workId, await sessionOf(workId, sessionId), {
      prompt: 'New messages (1). Call check_inbox.',
    });
    expect(plan.args.at(-1)).toBe('New messages (1). Call check_inbox.');
    // Модель и усилие Codex восстанавливает из треда, флагами их не передаём.
    expect(plan.args).not.toContain('--model');
  });

  it('возобновление с push тоже несёт флаг канала: сессия просыпается и после resume', async () => {
    const { workId, sessionId } = await pending('claude');
    await updateMap(project, workId, (map) => {
      const session = map.sessions.find((item) => item.id === sessionId);
      if (session !== undefined) session.providerSessionId = 'c0ffee00-1111-2222-3333-444455556666';
    });
    await claudeTranscript('c0ffee00-1111-2222-3333-444455556666');
    const plan = await planResume(project, workId, await sessionOf(workId, sessionId), {
      channel: true,
    });

    const at = plan.args.indexOf('--dangerously-load-development-channels');
    expect(plan.args[at + 1]).toBe('server:parley');
  });

  it('возобновление идёт под той же ролью: агент живёт в процессе, а не в транскрипте', async () => {
    const created = await createWork(project, { title: 'Авторизация', goal: '' });
    const workId = created.work.id;
    const sessionId = await createPendingSession(project, workId, {
      provider: 'claude',
      label: 'ревью',
      task: 'посмотреть шаги 1–3',
      agent: 'reviewer',
    });
    await updateMap(project, workId, (map) => {
      const session = map.sessions.find((item) => item.id === sessionId);
      if (session !== undefined) session.providerSessionId = 'c0ffee00-1111-2222-3333-444455556666';
    });
    await claudeTranscript('c0ffee00-1111-2222-3333-444455556666');

    await mkdir(path.join(project, '.claude', 'agents'), { recursive: true });
    await writeFile(path.join(project, '.claude', 'agents', 'filename.md'), '---\nname: reviewer\ndescription: Review\n---\nNative prompt only.');
    const plan = await planResume(project, workId, await sessionOf(workId, sessionId));
    expect(plan.args[plan.args.indexOf('--agent') + 1]).toBe('reviewer');
    expect(plan.args[plan.args.indexOf('--append-system-prompt') + 1]).not.toContain('Native prompt only.');
  });

  it('без id у провайдера запускает новый процесс по брифу', async () => {
    const { workId, sessionId } = await pending('codex');
    const plan = await planResume(project, workId, await sessionOf(workId, sessionId));

    expect(plan.args).not.toContain('resume');
    expect(plan.args.at(-1)).toContain('прогнать e2e');
  });

  describe('claude: --resume только при разговоре (транскрипт пишется с первого сообщения)', () => {
    const id = 'c0ffee00-aaaa-bbbb-cccc-000000000001';
    const pointer = 'New messages (1). Call check_inbox.';

    /** Сессия Claude, которой харнесс уже выдал id (`--session-id` первого запуска). */
    async function withId(workId: string, sessionId: string): Promise<void> {
      await updateMap(project, workId, (map) => {
        const session = map.sessions.find((item) => item.id === sessionId);
        if (session !== undefined) session.providerSessionId = id;
      });
    }

    it('транскрипта нет — новый процесс с тем же --session-id, бриф снова первым сообщением', async () => {
      const { workId, sessionId } = await pending('claude');
      await withId(workId, sessionId);

      const plan = await planResume(project, workId, await sessionOf(workId, sessionId));
      expect(plan.args).not.toContain('--resume');
      expect(plan.args[plan.args.indexOf('--session-id') + 1]).toBe(id);
      expect(plan.providerSessionId).toBe(id);
      expect(plan.args.at(-1)).toContain('прогнать e2e');
    });

    it('транскрипт есть — --resume с этим id', async () => {
      const { workId, sessionId } = await pending('claude');
      await withId(workId, sessionId);
      await claudeTranscript(id);

      const plan = await planResume(project, workId, await sessionOf(workId, sessionId));
      expect(plan.args.slice(0, 2)).toEqual(['--resume', id]);
      expect(plan.args).not.toContain('--session-id');
    });

    it('CLAUDE_CONFIG_DIR: транскрипт в его projects — --resume, а не новый процесс с занятым id', async () => {
      const home = await mkdtemp(path.join(tmpdir(), 'parley-claude-home-'));
      const config = await mkdtemp(path.join(tmpdir(), 'parley-claude-config-'));
      try {
        setEnv('PARLEY_CLAUDE_PROJECTS_DIR', undefined);
        setEnv('HOME', home);
        setEnv('CLAUDE_CONFIG_DIR', config);
        await mkdir(path.join(config, 'projects', '-p'), { recursive: true });
        await writeFile(path.join(config, 'projects', '-p', `${id}.jsonl`), '{"type":"user"}\n');
        const { workId, sessionId } = await pending('claude');
        await withId(workId, sessionId);

        const plan = await planResume(project, workId, await sessionOf(workId, sessionId));
        expect(plan.args.slice(0, 2)).toEqual(['--resume', id]);
      } finally {
        await Promise.all([home, config].map((dir) => rm(dir, { recursive: true, force: true })));
      }
    });

    it('custom-*: транскрипт в папке провайдера → --resume, а не новый запуск (спека своих провайдеров 5.6)', async () => {
      await writeCustomProviders(
        [{ id: 'custom-local', label: 'Local', preset: 'other', baseUrl: 'http://127.0.0.1:9/anthropic', auth: 'bearer',
          models: { opus: 'a', sonnet: 'b', haiku: 'c', subagent: 'b' }, contextWindow: null, linkClaude: false }],
        customProvidersFile(),
      );
      setEnv('PARLEY_CLAUDE_PROJECTS_DIR', undefined);
      const fakeHome = await mkdtemp(path.join(tmpdir(), 'parley-claude-home-'));
      try {
        setEnv('HOME', fakeHome);
        setEnv('CLAUDE_CONFIG_DIR', undefined);
        const { workId, sessionId } = await pending('custom-local');
        await withId(workId, sessionId);
        // Корень истории провайдера прочитан, но транскрипта в нём нет — «нет» точное.
        const dir = path.join(home, 'providers', 'custom-local', 'projects', '-p');
        await mkdir(dir, { recursive: true });
        const noTranscript = await planResume(project, workId, await sessionOf(workId, sessionId));
        expect(noTranscript.args).not.toContain('--resume');
        await writeFile(path.join(dir, `${id}.jsonl`), '{"type":"user"}\n');
        const plan = await planResume(project, workId, await sessionOf(workId, sessionId));
        expect(plan.args.slice(0, 2)).toEqual(['--resume', id]);
      } finally {
        await rm(fakeHome, { recursive: true, force: true });
      }
    });

    it('корень цели: транскрипт только в чужом корне — для custom-* разговора нет', async () => {
      await writeCustomProviders(
        [{ id: 'custom-local', label: 'Local', preset: 'other', baseUrl: 'http://127.0.0.1:9/anthropic', auth: 'bearer',
          models: { opus: 'a', sonnet: 'b', haiku: 'c', subagent: 'b' }, contextWindow: null, linkClaude: false }],
        customProvidersFile(),
      );
      setEnv('PARLEY_CLAUDE_PROJECTS_DIR', undefined);
      const fakeHome = await mkdtemp(path.join(tmpdir(), 'parley-claude-home-'));
      try {
        setEnv('HOME', fakeHome);
        setEnv('CLAUDE_CONFIG_DIR', undefined);
        // Свой корень провайдера прочитан и пуст; транскрипт лежит в корне `~/.claude`.
        await mkdir(path.join(home, 'providers', 'custom-local', 'projects', '-p'), { recursive: true });
        await mkdir(path.join(fakeHome, '.claude', 'projects', '-p'), { recursive: true });
        await writeFile(path.join(fakeHome, '.claude', 'projects', '-p', `${id}.jsonl`), '{"type":"user"}\n');
        const { workId, sessionId } = await pending('custom-local');
        await withId(workId, sessionId);
        const plan = await planResume(project, workId, await sessionOf(workId, sessionId));
        expect(plan.args).not.toContain('--resume');
      } finally {
        await rm(fakeHome, { recursive: true, force: true });
      }
    });

    it('ни один корень истории не прочитать — ответа нет, остаётся --resume', async () => {
      setEnv('PARLEY_CLAUDE_PROJECTS_DIR', path.join(logs, 'нет-такого-каталога'));
      const { workId, sessionId } = await pending('claude');
      await withId(workId, sessionId);

      const plan = await planResume(project, workId, await sessionOf(workId, sessionId));
      expect(plan.args.slice(0, 2)).toEqual(['--resume', id]);
    });

    it('тихую сессию без разговора будит письмо — указатель её первым сообщением', async () => {
      const { workId, session } = await createNewSession(project, null);
      await withId(workId, session.id);

      const plan = await planResume(project, workId, await sessionOf(workId, session.id), {
        prompt: pointer,
      });
      expect(plan.args).not.toContain('--resume');
      expect(plan.args[plan.args.indexOf('--session-id') + 1]).toBe(id);
      expect(plan.args.at(-1)).toBe(pointer);
    });

    it('сессию с задачей без разговора будит письмо — бриф и указатель одним первым сообщением', async () => {
      const { workId, sessionId } = await pending('claude');
      await withId(workId, sessionId);

      const plan = await planResume(project, workId, await sessionOf(workId, sessionId), {
        prompt: pointer,
      });
      expect(plan.args).not.toContain('--resume');
      expect(plan.args.at(-1)).toContain('прогнать e2e');
      expect(plan.args.at(-1)).toContain(pointer);
    });
  });
});

describe('системная вставка гида', () => {
  it('custom GLM command is refused before plan settings are generated', async () => {
    const { workId, sessionId } = await pending('glm');
    const session = await sessionOf(workId, sessionId);
    await writeFile(path.join(home, 'providers.json'), JSON.stringify({ glm: { command: 'wrapper' } }));
    for (const makePlan of [planLaunch, planNew, planResume]) {
      await expect(makePlan(project, workId, session)).rejects.toThrow(/official claude/);
    }
    await expect(stat(path.join(workPaths(project, workId).dir, 'settings-glm.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
  /** Значение `--append-system-prompt` в плане запуска; '' — флага нет. */
  const guidanceOf = (args: string[]): string =>
    args[args.indexOf('--append-system-prompt') + 1] ?? '';

  it('доезжает во всех трёх режимах: launch, new и resume', async () => {
    const { workId, sessionId } = await pending('claude');
    const session = await sessionOf(workId, sessionId);

    for (const plan of [
      await planLaunch(project, workId, session),
      await planNew(project, workId, session),
    ]) {
      expect(plan.args).toContain('--append-system-prompt');
      expect(guidanceOf(plan.args)).toContain(sessionId);
      expect(guidanceOf(plan.args)).toContain(workId);
    }

    // Системный промпт живёт в процессе, а не в транскрипте: при `--resume` он
    // собирается заново, иначе агент поднялся бы, не зная про харнесс.
    const map = await readMap(project, workId);
    map.sessions[0]!.providerSessionId = '7fa0e1ee-cc7b-4a1e-9d4e-000000000002';
    await claudeTranscript('7fa0e1ee-cc7b-4a1e-9d4e-000000000002');
    const resumed = await planResume(project, workId, map.sessions[0]!);
    expect(resumed.args).toContain('--resume');
    expect(guidanceOf(resumed.args)).toContain(sessionId);
  });

  it('тихий ребёнок: бриф в системной вставке, промптом его нет', async () => {
    const { workId, sessionId } = await pending('claude');
    await updateMap(project, workId, (map) => {
      const parent = map.sessions.find((item) => item.id === sessionId);
      if (parent !== undefined) parent.summary = 'миграции готовы';
    });
    const { session: child } = await historicalChild(project, workId, sessionId);
    expect(child.task).toBe('');

    const plan = await planLaunch(project, workId, child);
    const guidance = guidanceOf(plan.args);
    expect(guidance).toContain(child.id);
    expect(guidance).toContain('миграции готовы');
    // Первым сообщением бриф не идёт: агент ждёт запроса пользователя.
    expect(plan.args.at(-1)).toBe(guidance);
    expect(plan.args.filter((item) => item.includes('миграции готовы'))).toHaveLength(1);
  });

  it('ребёнок с задачей стартует по брифу: бриф промптом, вставка без него', async () => {
    const { workId } = await pending('claude');
    const spawned = await createPendingSession(project, workId, {
      provider: 'claude',
      label: 'бэкенд',
      task: 'реализовать шаги 1–3',
    });

    const plan = await planLaunch(project, workId, await sessionOf(workId, spawned));
    expect(plan.args.at(-1)).toContain('реализовать шаги 1–3');
    expect(guidanceOf(plan.args)).not.toContain('реализовать шаги 1–3');
  });

  it('resume тихого ребёнка снова несёт бриф: транскрипт родительского контекста не хранит', async () => {
    const { workId, sessionId } = await pending('claude');
    await updateMap(project, workId, (map) => {
      const parent = map.sessions.find((item) => item.id === sessionId);
      if (parent !== undefined) parent.summary = 'миграции готовы';
    });
    const { session: child } = await historicalChild(project, workId, sessionId);
    await updateMap(project, workId, (map) => {
      const target = map.sessions.find((item) => item.id === child.id);
      if (target !== undefined) target.providerSessionId = '7fa0e1ee-cc7b-4a1e-9d4e-000000000003';
    });
    await claudeTranscript('7fa0e1ee-cc7b-4a1e-9d4e-000000000003');

    const plan = await planResume(project, workId, await sessionOf(workId, child.id));
    expect(plan.args).toContain('--resume');
    expect(guidanceOf(plan.args)).toContain('миграции готовы');
  });

  it('resume сессии с задачей брифа в системной вставке не несёт', async () => {
    const { workId, sessionId } = await pending('claude');
    await updateMap(project, workId, (map) => {
      const target = map.sessions.find((item) => item.id === sessionId);
      if (target !== undefined) target.providerSessionId = '7fa0e1ee-cc7b-4a1e-9d4e-000000000004';
    });
    await claudeTranscript('7fa0e1ee-cc7b-4a1e-9d4e-000000000004');

    const plan = await planResume(project, workId, await sessionOf(workId, sessionId));
    expect(plan.args).toContain('--resume');
    expect(guidanceOf(plan.args)).not.toContain('прогнать e2e');
  });

  it('быстрой сессии new брифа не пишется: вставка остаётся одной вставкой', async () => {
    const { workId } = await pending('claude');
    const quick = await createNewSession(project, workId);

    const plan = await planNew(project, workId, quick.session);
    expect(guidanceOf(plan.args)).not.toContain('# Workspace');
    await expect(
      readFile(path.join(workPaths(project, workId).briefs, `${quick.session.id}.md`), 'utf8'),
    ).rejects.toThrow();
  });

  it('провайдеру без такой возможности вставка не достаётся', async () => {
    const { workId, sessionId } = await pending('codex');
    const plan = await planLaunch(project, workId, await sessionOf(workId, sessionId));

    expect(plan.args).not.toContain('--append-system-prompt');
  });
});

describe('правило приоритета браузера Parley в запуске (спека браузера 5.1; этап B2)', () => {
  const agent = { url: 'http://127.0.0.1:4321/agent/browser', token: 'ab'.repeat(32) };
  /** Значение `--append-system-prompt` (Claude и GLM); '' — флага нет. */
  const claudeLayer = (args: string[]): string => args[args.indexOf('--append-system-prompt') + 1] ?? '';
  const codexLayer = (args: string[]): string => {
    const arg = args.find((value) => value.startsWith('developer_instructions='));
    if (arg === undefined) throw new Error('developer layer missing');
    return JSON.parse(arg.slice('developer_instructions='.length)) as string;
  };

  it('без канала правила нет — у claude и codex (Фокус ревью, п. 5)', async () => {
    const claude = await pending('claude');
    const plan = await planLaunch(project, claude.workId, await sessionOf(claude.workId, claude.sessionId));
    expect(claudeLayer(plan.args)).not.toContain('browser_open');

    const codex = await pending('codex');
    const codexPlan = await planLaunch(project, codex.workId, await sessionOf(codex.workId, codex.sessionId));
    expect(codexLayer(codexPlan.args)).not.toContain('browser_open');
  });

  it('Claude с каналом: правило приоритета в слое при launch, new и resume (Фокус ревью, п. 5)', async () => {
    const { workId, sessionId } = await pending('claude');
    const session = await sessionOf(workId, sessionId);
    const id = '7fa0e1ee-cc7b-4a1e-9d4e-0000000000a1';
    await claudeTranscript(id);
    for (const plan of [
      await planLaunch(project, workId, session, { agent }),
      await planNew(project, workId, session, { agent }),
      await planResume(project, workId, { ...session, providerSessionId: id }, { agent }),
    ]) {
      expect(claudeLayer(plan.args)).toContain(BROWSER_PRIORITY_RULE);
    }
    // Слой тот же, что и без канала, плюс один блок после гида: остальное не сдвинулось.
    const without = claudeLayer((await planLaunch(project, workId, session)).args);
    const withRule = claudeLayer((await planLaunch(project, workId, session, { agent })).args);
    expect(withRule.replace(`\n\n${BROWSER_PRIORITY_RULE}`, '')).toBe(without);
  });

  it('Claude и GLM с каналом: в файле --settings заранее разрешены все четырнадцать browser_*, спрашивать нечего; без канала правил нет', async () => {
    const allowed = ['tabs', 'console', 'network', 'screenshot', 'open', 'navigate', 'auth', 'snapshot', 'action', 'wait_for', 'resize', 'evaluate', 'cookies', 'storage', 'downloads', 'close'].map((op) => `mcp__parley__browser_${op}`);
    allowed.push(CLOSE_SESSION_PERMISSION);
    for (const provider of ['claude', 'glm']) {
      const { workId, sessionId } = await pending('claude');
      const session = { ...(await sessionOf(workId, sessionId)), provider };
      const withChannel = await planLaunch(project, workId, session, { agent });
      const file = withChannel.args[withChannel.args.indexOf('--settings') + 1] as string;
      expect(JSON.parse(await readFile(file, 'utf8')).permissions, provider).toEqual({ allow: allowed });
      const without = await planLaunch(project, workId, session);
      const plain = without.args[without.args.indexOf('--settings') + 1];
      if (plain !== undefined) expect(JSON.parse(await readFile(plain, 'utf8')), provider).not.toHaveProperty('permissions');
    }
  });

  it('GLM — тот же Claude Code: правило в слое и канал в файле конфига', async () => {
    const { workId, sessionId } = await pending('codex');
    const session = { ...(await sessionOf(workId, sessionId)), provider: 'glm' };
    const plan = await planLaunch(project, workId, session, { agent });
    expect(claudeLayer(plan.args)).toContain(BROWSER_PRIORITY_RULE);
    const file = plan.args[plan.args.indexOf('--mcp-config') + 1] as string;
    expect(JSON.parse(await readFile(file, 'utf8')).mcpServers.parley.env).toMatchObject({ PARLEY_AGENT_TOKEN: agent.token });
  });

  it('Codex с каналом: правило приоритета в developer_instructions при launch, new и resume (Фокус ревью, п. 5)', async () => {
    const { workId, sessionId } = await pending('codex');
    const session = await sessionOf(workId, sessionId);
    for (const plan of [
      await planLaunch(project, workId, session, { agent }),
      await planNew(project, workId, session, { agent }),
      await planResume(project, workId, { ...session, providerSessionId: 'codex-thread' }, { agent, prompt: 'INBOX POINTER' }),
    ]) {
      expect(codexLayer(plan.args)).toContain(BROWSER_PRIORITY_RULE);
    }
  });

  it('канал есть, а сервера MCP у запуска нет (свой шаблон без {mcpConfig}) — правила нет: велеть звать нечего', async () => {
    const { workId, sessionId } = await pending('claude');
    await writeFile(path.join(home, 'providers.json'), JSON.stringify({ claude: { args: ['--append-system-prompt', '{systemPrompt}', '{prompt}'] } }));
    const plan = await planLaunch(project, workId, await sessionOf(workId, sessionId), { agent });
    expect(plan.args).toContain('--append-system-prompt');
    expect(plan.args).not.toContain('--mcp-config');
    expect(claudeLayer(plan.args)).not.toContain('browser_open');
  });
});

describe('переходы статусов', () => {
  it('startSession переводит pending → active и записывает providerSessionId', async () => {
    const { workId, sessionId } = await pending('claude');
    await startSession(project, workId, sessionId, 'uuid-1');

    const session = await sessionOf(workId, sessionId);
    expect(session.lifecycle).toBe('active');
    expect(session.providerSessionId).toBe('uuid-1');
    expect(session.startedAt).not.toBeNull();
    expect(session.history.map((entry) => entry.event)).toEqual(['pending', 'active']);
  });

  it('startSession с приметами процесса пишет в карту launchedBy: host', async () => {
    const { workId, sessionId } = await pending('claude');
    await startSession(project, workId, sessionId, 'uuid-host', {
      pid: 4242,
      startedAtProcess: null,
      launchedBy: 'host',
    });

    const session = await sessionOf(workId, sessionId);
    expect(session.pid).toBe(4242);
    expect(session.startedAtProcess).toBeNull();
    expect(session.launchedBy).toBe('host');
  });

  it('выход процесса переводит active → sleeping и пишет код выхода в history', async () => {
    const { workId, sessionId } = await pending('claude');
    await startSession(project, workId, sessionId, null);
    await finishExited(
      project,
      workId,
      sessionId,
      { exitCode: 3, signal: undefined },
      {
        claudeRoot: logs,
        codexRoot: logs,
      },
    );

    const session = await sessionOf(workId, sessionId);
    expect(session.lifecycle).toBe('sleeping');
    expect(session.history.at(-1)).toMatchObject({ event: 'sleeping', exitCode: 3 });
    expect(session.endedAt).not.toBeNull();
  });

  it('сигнал пишется рядом с кодом выхода', async () => {
    const { workId, sessionId } = await pending('claude');
    await startSession(project, workId, sessionId, null);
    await finishExited(
      project,
      workId,
      sessionId,
      { exitCode: 0, signal: 9 },
      {
        claudeRoot: logs,
        codexRoot: logs,
      },
    );

    expect((await sessionOf(workId, sessionId)).history.at(-1)).toMatchObject({ signal: 9 });
  });

  it('выход процесса итог отчёта не трогает: done остаётся, сессия спит', async () => {
    const { workId, sessionId } = await pending('claude');
    await startSession(project, workId, sessionId, null);
    await updateMap(project, workId, (map) => {
      const session = setResult(map, sessionId, 'done');
      session.summary = 'готово';
    });

    await finishExited(
      project,
      workId,
      sessionId,
      { exitCode: 0, signal: undefined },
      {
        claudeRoot: logs,
        codexRoot: logs,
      },
    );

    const session = await sessionOf(workId, sessionId);
    expect(session.result).toBe('done');
    expect(session.lifecycle).toBe('sleeping');
    expect(session.summary).toBe('готово');
  });
});

describe('private Codex launch proof lifecycle', () => {
  const revision = '12345678-1234-1234-1234-123456789abc';
  const nextRevision = '22345678-1234-1234-1234-123456789abc';
  const threadId = '019ce3d5-584a-7be2-922e-b8185a8d7c19';
  const process = { pid: 42, startedAtProcess: 'exact-process-A', launchedBy: 'host' as const };

  async function proven() {
    const ids = await pending('codex');
    await startSession(project, ids.workId, ids.sessionId, threadId, process, revision);
    await updateMap(project, ids.workId, (map) => {
      Object.assign(map.sessions[0]!, { codexThreadBinding: { launchRevision: revision, pid: process.pid, startedAtProcess: process.startedAtProcess, threadId } });
    });
    return ids;
  }

  it('archives the confirmed outgoing root on /new after handoff, not on resume or retry', async () => {
    const { workId, sessionId } = await proven();
    const rootB = '019ce3d5-584a-7be2-922e-b8185a8d7c20';
    const rootC = '019ce3d5-584a-7be2-922e-b8185a8d7c21';
    const at = '2026-12-02T12:00:00.000Z';
    const bind = (id: string, current = () => true) =>
      recordCodexProcessThread(project, workId, sessionId, { ...process, threadId: id }, current);
    await updateMap(project, workId, (map) => {
      const initial = map.sessions[0]!;
      Object.assign(initial, { provider: 'claude', providerSessionId: 'old-claude', model: 'opus' });
      map.sessions = applyAgentSwitch(map, sessionId, { provider: 'codex' }, {
        provider: 'claude', providerSessionId: 'old-claude', model: 'opus', effort: null, startedAt: null,
        endedAt: at, reason: 'manual', requestedBy: 'human', carried: 'handover',
      }, 'rev-switch').sessions;
    });
    await startSession(project, workId, sessionId, null, process, revision);
    await expect(bind(threadId)).resolves.toBe('recorded');
    await startSession(project, workId, sessionId, threadId, process, nextRevision);
    await expect(bind(threadId)).resolves.toBe('recorded');
    await expect(bind(rootB, () => false)).resolves.toBe('rejected');
    expect((await sessionOf(workId, sessionId)).previousConversations?.map(c => c.providerSessionId)).toEqual(['old-claude']);
    await expect(bind(rootB)).resolves.toBe('recorded');
    await expect(bind(rootB)).resolves.toBe('unchanged');
    await expect(bind(rootC)).resolves.toBe('recorded');
    const reopened = await sessionOf(workId, sessionId);
    expect(reopened.providerSessionId).toBe(rootC);
    expect(reopened.previousConversations).toMatchObject([
      { provider: 'claude', providerSessionId: 'old-claude', model: 'opus' },
      { provider: 'codex', providerSessionId: threadId, model: null, codexThreadBinding: { threadId } },
      { provider: 'codex', providerSessionId: rootB, model: null, codexThreadBinding: { threadId: rootB } },
    ]);
    expect(reopened.previousAgents).toHaveLength(1);
  });

  it('retains a confirmed root across launch proof reset, but never archives a raw guessed id', async () => {
    const rootB = '019ce3d5-584a-7be2-922e-b8185a8d7c20';
    const confirmed = await proven();
    await startSession(project, confirmed.workId, confirmed.sessionId, threadId, process, nextRevision);
    await recordCodexProcessThread(project, confirmed.workId, confirmed.sessionId, { ...process, threadId: rootB }, () => true);
    expect((await sessionOf(confirmed.workId, confirmed.sessionId)).previousConversations)
      .toMatchObject([{ provider: 'codex', providerSessionId: threadId }]);

    const raw = await pending('codex');
    await startSession(project, raw.workId, raw.sessionId, threadId, process, revision);
    await recordCodexProcessThread(project, raw.workId, raw.sessionId, { ...process, threadId: rootB }, () => true);
    expect((await sessionOf(raw.workId, raw.sessionId)).previousConversations).toBeUndefined();
  });

  it('creates unverified identity from the real launch env while the skill navigator is disabled', async () => {
    const { workId, sessionId } = await pending('codex');
    const plan = await planLaunch(project, workId, await sessionOf(workId, sessionId));
    expect(plan.env.PARLEY_SKILL_NAVIGATOR).toBe('0');
    const launchRevision = plan.env.PARLEY_NATIVE_CONTEXT_REVISION;
    expect(launchRevision).toMatch(/^[a-f0-9-]{36}$/);
    await startSession(project, workId, sessionId, null, process, launchRevision);
    expect((await sessionOf(workId, sessionId)).codexThreadBinding).toEqual({
      launchRevision, pid: 42, startedAtProcess: process.startedAtProcess, threadId: null,
    });
  });

  it('preserves exact same-launch retries and same-process repairs without inventing trust', async () => {
    const { workId, sessionId } = await proven();
    const before = (await sessionOf(workId, sessionId)).codexThreadBinding;
    await startSession(project, workId, sessionId, null, process, revision);
    expect((await sessionOf(workId, sessionId)).codexThreadBinding).toEqual(before);
    await startSession(project, workId, sessionId, null, process);
    expect((await sessionOf(workId, sessionId)).codexThreadBinding).toEqual(before);
  });

  it('resets proof for a new launch UUID even when thread and process values match', async () => {
    const { workId, sessionId } = await proven();
    await startSession(project, workId, sessionId, null, process, nextRevision);
    expect((await sessionOf(workId, sessionId)).codexThreadBinding).toEqual({
      launchRevision: nextRevision, pid: 42, startedAtProcess: process.startedAtProcess, threadId: null,
    });
  });

  it.each([
    { revision, process: { ...process, pid: 43 } },
    { revision, process: { ...process, startedAtProcess: 'process-B' } },
  ])('retains the original record across repeated same-UUID process changes: %j', async (input) => {
    const { workId, sessionId } = await proven();
    const before = (await sessionOf(workId, sessionId)).codexThreadBinding;
    for (let attempt = 0; attempt < 2; attempt++) {
      await startSession(project, workId, sessionId, null, input.process, input.revision);
      expect(await sessionOf(workId, sessionId)).toMatchObject({
        pid: input.process.pid, startedAtProcess: input.process.startedAtProcess, codexThreadBinding: before,
      });
    }
    await startSession(project, workId, sessionId, null, input.process, nextRevision);
    expect((await sessionOf(workId, sessionId)).codexThreadBinding).toEqual({
      launchRevision: nextRevision, pid: input.process.pid, startedAtProcess: input.process.startedAtProcess, threadId: null,
    });
  });

  it.each([
    { revision: undefined, process: { ...process, pid: 43 } },
    { revision: undefined, process: { ...process, startedAtProcess: 'process-B' } },
  ])('drops evidence on a different process without a launch UUID: %j', async (input) => {
    const { workId, sessionId } = await proven();
    await startSession(project, workId, sessionId, null, input.process, input.revision);
    expect(await sessionOf(workId, sessionId)).not.toHaveProperty('codexThreadBinding');
  });

  it('does not retain old proof when a launch supplies an invalid UUID or incomplete process', async () => {
    const { workId, sessionId } = await proven();
    await startSession(project, workId, sessionId, null, process, 'invalid');
    expect(await sessionOf(workId, sessionId)).not.toHaveProperty('codexThreadBinding');
    const second = await proven();
    await startSession(project, second.workId, second.sessionId, null, { ...process, startedAtProcess: null });
    expect(await sessionOf(second.workId, second.sessionId)).not.toHaveProperty('codexThreadBinding');
  });

  it.each([
    { revision: undefined, process }, { revision: 'invalid', process },
    { revision, process: { ...process, startedAtProcess: null } },
    { revision, process: { ...process, pid: 0 } },
  ])('does not create evidence without a valid launch UUID and complete process', async (input) => {
    const { workId, sessionId } = await pending('codex');
    await startSession(project, workId, sessionId, null, input.process, input.revision);
    expect(await sessionOf(workId, sessionId)).not.toHaveProperty('codexThreadBinding');
  });

  it('does not create Codex proof for Claude', async () => {
    const { workId, sessionId } = await pending('claude');
    await startSession(project, workId, sessionId, null, process, revision);
    expect(await sessionOf(workId, sessionId)).not.toHaveProperty('codexThreadBinding');
  });
});

describe('привязка к логу провайдера без внешнего id', () => {
  /** Rollout-лог Codex: тот же формат, что читает адаптер core. */
  const writeRollout = async (id: string, cwd: string, at: string): Promise<void> => {
    const dir = path.join(logs, '2026', '09', '02');
    await mkdir(dir, { recursive: true });
    const lines = [
      { timestamp: at, type: 'session_meta', payload: { id, timestamp: at, cwd } },
      { timestamp: at, type: 'turn_context', payload: { type: 'turn_context', cwd } },
    ]
      .map((record) => `${JSON.stringify(record)}\n`)
      .join('');
    await writeFile(path.join(dir, `rollout-2026-09-02T10-00-00-${id}.jsonl`), lines);
  };

  it('fallback Codex link demotes proof while preserving launch/process identity', async () => {
    const { workId, sessionId } = await pending('codex');
    const proof = { launchRevision: '12345678-1234-1234-1234-123456789abc', pid: 42,
      startedAtProcess: 'exact-process', threadId: '019ce3d5-584a-7be2-922e-b8185a8d7c19' };
    await startSession(project, workId, sessionId, null);
    await updateMap(project, workId, (map) => { Object.assign(map.sessions[0]!, { codexThreadBinding: proof }); });
    const session = await sessionOf(workId, sessionId);
    await writeRollout(proof.threadId, project, session.startedAt!);
    expect(await linkSession(project, workId, session, { codexRoot: logs })).toBe(proof.threadId);
    expect((await sessionOf(workId, sessionId)).codexThreadBinding).toEqual({ ...proof, threadId: null });
  });

  it('codex-сессия получает providerSessionId по cwd и времени запуска', async () => {
    const { workId, sessionId } = await pending('codex');
    await startSession(project, workId, sessionId, null);
    const started = (await sessionOf(workId, sessionId)).startedAt as string;

    await writeRollout('чужая', '/другой/проект', started);
    await writeRollout('наша', project, new Date(Date.parse(started) + 1000).toISOString());

    const found = await linkSession(project, workId, await sessionOf(workId, sessionId), {
      codexRoot: logs,
    });

    expect(found).toBe('наша');
    expect((await sessionOf(workId, sessionId)).providerSessionId).toBe('наша');
  });

  describe('две сессии codex в одном каталоге', () => {
    const FIRST_START = '2026-09-02T10:00:00.000Z';
    const SECOND_START = '2026-09-02T10:00:03.000Z';

    /** Работа с двумя запущенными сессиями codex, чьи старты записаны в карту вручную — время задаёт тест. */
    async function twoSessions(): Promise<{ workId: string; first: string; second: string }> {
      const created = await createWork(project, { title: 'Комната', goal: '' });
      const workId = created.work.id;
      const first = await createPendingSession(project, workId, { provider: 'codex', label: 'а', task: 'x' });
      const second = await createPendingSession(project, workId, { provider: 'codex', label: 'б', task: 'x' });
      await startSession(project, workId, first, null);
      await startSession(project, workId, second, null);
      await updateMap(project, workId, (map) => {
        for (const session of map.sessions) {
          session.startedAt = session.id === first ? FIRST_START : SECOND_START;
        }
      });
      return { workId, first, second };
    }

    it('лог первой сессии, уже привязанный, второй не достаётся: она берёт свой', async () => {
      const { workId, first, second } = await twoSessions();
      // Лог первой лежит в допуске второй и раньше её собственного.
      await writeRollout('лог-первой', project, '2026-09-02T10:00:01.000Z');
      await writeRollout('лог-второй', project, '2026-09-02T10:00:04.000Z');
      await updateMap(project, workId, (map) => {
        const target = map.sessions.find((session) => session.id === first);
        if (target !== undefined) target.providerSessionId = 'лог-первой';
      });

      const found = await linkSession(project, workId, await sessionOf(workId, second), { codexRoot: logs });

      expect(found).toBe('лог-второй');
      expect((await sessionOf(workId, second)).providerSessionId).toBe('лог-второй');
      expect((await sessionOf(workId, first)).providerSessionId).toBe('лог-первой');
    });

    it('обе ещё без привязки и ищут одновременно: догадки по папке нет, логу назначит себя доказательство MCP', async () => {
      const { workId, first, second } = await twoSessions();
      await writeRollout('единственный-лог', project, '2026-09-02T10:00:01.000Z');

      const results = await Promise.all([
        linkSession(project, workId, await sessionOf(workId, first), { codexRoot: logs }),
        linkSession(project, workId, await sessionOf(workId, second), { codexRoot: logs }),
      ]);

      // Каждая видит рядом непривязанную соседку и чужого лога не берёт.
      expect(results).toEqual([null, null]);
      const holders = (await readMap(project, workId)).sessions.filter(
        (session) => session.providerSessionId !== null,
      );
      expect(holders).toHaveLength(0);
    });

    it('рядом непривязанная соседка: лог второй сессии первой не достаётся, даже если её собственного ещё нет', async () => {
      const { workId, first } = await twoSessions();
      // Лог второй лежит в допуске первой, а собственного лога у первой пока нет.
      await writeRollout('лог-второй', project, '2026-09-02T10:00:04.000Z');

      const found = await linkSession(project, workId, await sessionOf(workId, first), { codexRoot: logs });

      expect(found).toBeNull();
      expect((await sessionOf(workId, first)).providerSessionId).toBeNull();
    });

    it('непривязанная соседка стартовала больше минуты назад или позже: окно кончилось, догадка работает как раньше', async () => {
      const { workId, first, second } = await twoSessions();
      await updateMap(project, workId, (map) => {
        const other = map.sessions.find((session) => session.id === second);
        if (other !== undefined) other.startedAt = '2026-09-02T10:05:00.000Z';
      });
      await writeRollout('лог-первой', project, '2026-09-02T10:00:01.000Z');

      const found = await linkSession(project, workId, await sessionOf(workId, first), { codexRoot: logs });

      expect(found).toBe('лог-первой');
      expect((await sessionOf(workId, first)).providerSessionId).toBe('лог-первой');
    });

    it('соседка уже привязана (или спит): догадка по папке работает как раньше', async () => {
      const { workId, first, second } = await twoSessions();
      await writeRollout('лог-первой', project, '2026-09-02T10:00:01.000Z');
      await updateMap(project, workId, (map) => {
        const other = map.sessions.find((session) => session.id === second);
        if (other !== undefined) other.providerSessionId = 'лог-второй';
      });

      const found = await linkSession(project, workId, await sessionOf(workId, first), { codexRoot: logs });

      expect(found).toBe('лог-первой');
    });
  });

  it('лога ещё нет — карта не трогается, попробуем на следующем событии', async () => {
    const { workId, sessionId } = await pending('codex');
    await startSession(project, workId, sessionId, null);

    expect(
      await linkSession(project, workId, await sessionOf(workId, sessionId), { codexRoot: logs }),
    ).toBeNull();
    expect((await sessionOf(workId, sessionId)).providerSessionId).toBeNull();
  });

  it('claude привязку по времени не ищет: его id харнесс знает заранее', async () => {
    const { workId, sessionId } = await pending('claude');
    await startSession(project, workId, sessionId, null);

    expect(
      await linkSession(project, workId, await sessionOf(workId, sessionId), { claudeRoot: logs }),
    ).toBeNull();
  });
});

describe('common session layer delivery', () => {
  const codexLayer = (args: string[]): string => {
    const arg = args.find((value) => value.startsWith('developer_instructions='));
    if (arg === undefined) throw new Error('developer layer missing');
    return JSON.parse(arg.slice('developer_instructions='.length)) as string;
  };

  it('Codex carries project rules in launch/new/resume and keeps the resume pointer last', async () => {
    const { workId, sessionId } = await pending('codex');
    await writeFile(path.join(project, 'PARLEY.md'), '# Team\n<!-- template -->\nUse fixtures.');
    const globalFile = path.join(home, 'PARLEY.md');
    await writeFile(globalFile, '<!-- hidden global comment -->\nOriginal global rule.');
    const session = await sessionOf(workId, sessionId);
    const plans = [await planLaunch(project, workId, session), await planNew(project, workId, session)];
    await writeFile(globalFile, 'Updated global rule.');
    plans.push(await planResume(project, workId, { ...session, providerSessionId: 'codex-thread' }, { prompt: 'INBOX POINTER' }));
    for (const plan of plans) {
      const layer = codexLayer(plan.args);
      const globalRule = plan.args[0] === 'resume' ? 'Updated global rule.' : 'Original global rule.';
      expect(layer).toContain(`your session is ${sessionId}`);
      expect(layer).toContain(`Global user rules (PARLEY.md):\n${globalRule}\n\nTeam rules of this project (PARLEY.md):\n# Team\n\nUse fixtures.`);
      expect(layer).not.toContain('hidden global comment');
      expect(layer).not.toContain('template');
      expect(layer).not.toContain('прогнать e2e');
      expect(plan.args).toContain('project_doc_fallback_filenames=["CLAUDE.md"]');
      expect(layer).toContain('Codex approval recovery:');
      expect(layer).toContain('verify its effects before retrying');
      if (plan.args[0] === 'resume') expect(plan.args.at(-1)).toBe('INBOX POINTER');
    }
  });

  it.each(['claude', 'glm', 'qwen'])('%s gets global rules in a project without PARLEY.md', async (provider) => {
    const { workId, sessionId } = await pending(provider);
    const session = await sessionOf(workId, sessionId);
    await writeFile(path.join(home, 'PARLEY.md'), 'Use global fixtures.');
    const plan = await planLaunch(project, workId, session);
    const layer = plan.args[plan.args.indexOf('--append-system-prompt') + 1];
    expect(layer).toContain('Global user rules (PARLEY.md):\nUse global fixtures.');
    expect(layer).not.toContain('Team rules of this project');
  });

  it('writes the OpenCode session instructions with global Parley rules', async () => {
    const { workId, sessionId } = await pending('opencode');
    const session = await sessionOf(workId, sessionId);
    await writeFile(path.join(home, 'PARLEY.md'), 'Use global fixtures.');
    const plan = await planLaunch(project, workId, session);
    const config = JSON.parse(plan.opencodeServer!.env['OPENCODE_CONFIG_CONTENT']!) as { instructions: string[] };
    expect(await readFile(config.instructions[0]!, 'utf8')).toContain('Global user rules (PARLEY.md):\nUse global fixtures.');
  });

  it('loads both rule files for Kimi and refreshes them on resume', async () => {
    const { workId, sessionId } = await pending('kimi');
    const session = await sessionOf(workId, sessionId);
    const file = path.join(home, 'PARLEY.md');
    await writeFile(file, 'Original global rule.');
    await writeFile(path.join(project, 'PARLEY.md'), 'Project rule.');
    const fresh = await planNew(project, workId, session);
    expect(fresh.args).toEqual([]);
    expect(fresh.kimiNative).toMatchObject({
      instructions: 'Global user rules (PARLEY.md):\nOriginal global rule.\n\nTeam rules of this project (PARLEY.md):\nProject rule.',
    });
    expect(fresh.deferredPrompt).toBeUndefined();
    await writeFile(file, 'Updated global rule.');
    const resumed = await planResume(project, workId, { ...session, providerSessionId: 'kimi-session' });
    expect(resumed.args).toEqual(['--session', 'kimi-session']);
    expect(resumed.providerSessionId).toBe('kimi-session');
    expect(resumed.kimiNative).toMatchObject({ instructions: expect.stringContaining('Updated global rule.') });
  });

  it.each([['manual', []], ['yolo', ['--yolo']], ['auto', ['--auto']]] as const)('launches Kimi %s as a native PTY and defers its first prompt', async (kimiPermissionMode, flags) => {
    const { workId, sessionId } = await pending('kimi');
    const session = await sessionOf(workId, sessionId);
    const plan = await planLaunch(project, workId, { ...session, kimiPermissionMode }, { handover: 'HANDOVER' });
    expect(plan.args).toEqual(flags);
    expect(plan.providerSessionId).toBeNull();
    expect(plan.kimiNative?.permissionMode).toBe(kimiPermissionMode);
    expect(plan.deferredPrompt).toContain('HANDOVER');
  });

  it('reports global rule read failures without dropping project rules', async () => {
    const { workId, sessionId } = await pending('codex');
    const session = await sessionOf(workId, sessionId);
    await mkdir(path.join(home, 'PARLEY.md'));
    await writeFile(path.join(project, 'PARLEY.md'), 'PROJECT RULES');
    const plan = await planLaunch(project, workId, session);
    expect(plan.diagnostics?.map((warning) => warning.code)).toContain('global-parley-md-unreadable');
    expect(codexLayer(plan.args)).toContain('PROJECT RULES');
  });

  it('reports truncation of global rules independently of project rules', async () => {
    const { workId, sessionId } = await pending('codex');
    const session = await sessionOf(workId, sessionId);
    await writeFile(path.join(home, 'PARLEY.md'), 'FIRST GLOBAL RULE\n' + 'x'.repeat(40000));
    await writeFile(path.join(project, 'PARLEY.md'), 'PROJECT RULES');
    const plan = await planLaunch(project, workId, session);
    expect(plan.diagnostics?.map((warning) => warning.code)).toContain('global-parley-md-truncated');
    expect(codexLayer(plan.args)).toContain('FIRST GLOBAL RULE\n[PARLEY.md is cut at 32 KB by Parley]');
    expect(codexLayer(plan.args)).toContain('PROJECT RULES');
  });

  it('quiet Codex gets the existing brief as context, never as a first prompt', async () => {
    const { workId, sessionId } = await pending('codex');
    await updateMap(project, workId, (map) => { map.sessions[0]!.summary = 'QUIET PARENT CONTEXT'; });
    const { session: child } = await historicalChild(project, workId, sessionId);
    child.provider = 'codex';
    for (const plan of [await planLaunch(project, workId, child),
      await planResume(project, workId, { ...child, providerSessionId: 'codex-thread' })]) {
      expect(codexLayer(plan.args)).toContain('QUIET PARENT CONTEXT');
      expect(plan.args.filter((arg) => arg.includes('QUIET PARENT CONTEXT'))).toHaveLength(1);
      expect(plan.args.at(-1)).not.toContain('QUIET PARENT CONTEXT');
    }
  });

  it('uses main-project PARLEY.md with the native bridge condition from worktree cwd', async () => {
    const { workId, sessionId } = await pending('codex');
    const cwd = path.join(project, 'branch');
    const worktree = await sessionWorktree(workId, sessionId, cwd);
    await writeFile(path.join(project, 'PARLEY.md'), 'MAIN SHARED RULES');
    await writeFile(path.join(cwd, 'PARLEY.md'), 'BRANCH RULES IGNORED');
    await writeFile(path.join(cwd, 'CLAUDE.md'), 'native rules');
    const session = await sessionOf(workId, sessionId);
    session.worktree = worktree;
    const bridged = await planLaunch(project, workId, session);
    expect(bridged.cwd).toBe(cwd);
    expect(codexLayer(bridged.args)).toContain('MAIN SHARED RULES');
    expect(codexLayer(bridged.args)).not.toContain('BRANCH RULES IGNORED');
    expect(codexLayer(bridged.args)).toContain('Project instructions here were written for Claude Code');
    await writeFile(path.join(cwd, 'AGENTS.override.md'), 'native override');
    expect(codexLayer((await planLaunch(project, workId, session)).args)).not.toContain('Project instructions here were written for Claude Code');
  });

  it('custom Codex without a channel warns and launches without rewriting its arrays', async () => {
    const { workId, sessionId } = await pending('codex');
    await writeFile(path.join(home, 'providers.json'), JSON.stringify({ codex: { args: ['CUSTOM', '{prompt}'], resumeArgs: ['AGAIN', '{providerSessionId}', '{prompt}'] } }));
    const session = await sessionOf(workId, sessionId);
    const launch = await planLaunch(project, workId, session);
    expect(launch.args[0]).toBe('CUSTOM');
    expect(launch.args).toHaveLength(2);
    // Два пробела шаблона: слоя нет ({developerInstructions}) и политике с доверием передаться нечем ({approvals}, {trust}).
    expect(launch.diagnostics?.map((warning) => warning.code)).toEqual(['provider-override-gap', 'provider-override-gap']);
    expect(launch.diagnostics?.[1]?.message).toContain('{trust}/{approvals}');
    const resume = await planResume(project, workId, { ...session, providerSessionId: 'id' }, { prompt: 'POINTER' });
    expect(resume.args).toEqual(['AGAIN', 'id', 'POINTER']);
    expect(resume.warnings).toHaveLength(2);
    await expect(planLaunch(project, workId, session, { layer: { role: 'MANDATORY ROLE' } }))
      .rejects.toThrow('role-delivery-unavailable');
  });

  it('GLM, a claude-family runner, receives the layer both built-in and through a custom template', async () => {
    const { workId, sessionId } = await pending('codex');
    const session = { ...await sessionOf(workId, sessionId), provider: 'glm' };
    const builtIn = await planLaunch(project, workId, session);
    expect(builtIn.args[builtIn.args.indexOf('--append-system-prompt') + 1]).toContain('Your workspace is');
    await writeFile(path.join(home, 'providers.json'), JSON.stringify({ glm: { args: ['--append-system-prompt', '{systemPrompt}', '{prompt}'] } }));
    await writeFile(path.join(project, 'PARLEY.md'), 'CUSTOM GLM RULES');
    const plan = await planLaunch(project, workId, session);
    expect(plan.args[1]).toContain('CUSTOM GLM RULES');
  });

  it('preprocesses all bounded blocks, but refuses an escaped full mandatory layer overflow', async () => {
    const { workId, sessionId } = await pending('codex');
    const session = await sessionOf(workId, sessionId);
    await writeFile(path.join(project, 'PARLEY.md'), 'first\n' + 'x'.repeat(40000));
    await updateMap(project, workId, (map) => {
      addRoom(map, { title: 'R', creator: 'human', members: [sessionId], lead: sessionId, recipe: { id: 'project:long', name: 'Long', playbook: 'first\n' + 'x'.repeat(40000) } });
    });
    const trimmed = await planLaunch(project, workId, session, { layer: { role: 'first\n' + 'x'.repeat(40000) } });
    expect(trimmed.diagnostics?.map((warning) => warning.code)).toEqual(['parley-md-truncated', 'role-truncated', 'recipe-playbook-truncated']);
    await writeFile(path.join(project, 'PARLEY.md'), '\u0001'.repeat(17000));
    await expect(planLaunch(project, workId, session)).rejects.toThrow('session-layer-too-large');
    await expect(planNew(project, workId, session)).rejects.toThrow('session-layer-too-large');
    await expect(planResume(project, workId, { ...session, providerSessionId: 'id' })).rejects.toThrow('session-layer-too-large');
  });
});

describe('плейбук рецепта в слое ведущего', () => {
  const codexLayer = (args: string[]): string => {
    const arg = args.find((value) => value.startsWith('developer_instructions='));
    if (arg === undefined) throw new Error('developer layer missing');
    return JSON.parse(arg.slice('developer_instructions='.length)) as string;
  };
  const snapshot = { id: 'project:pay', name: 'Payments', playbook: 'SECRET LEAD PLAYBOOK' };

  it('ведущий получает строку рецепта и плейбук на launch/new/resume, участник и сессия вне комнаты — нет', async () => {
    const { workId, sessionId } = await pending('codex');
    const member = await createPendingSession(project, workId, { provider: 'codex', label: 'второй', task: 'x' });
    const outsider = await createPendingSession(project, workId, { provider: 'codex', label: 'третий', task: 'x' });
    await updateMap(project, workId, (map) => {
      addRoom(map, { title: 'R', creator: 'human', members: [sessionId, member], lead: sessionId, recipe: snapshot });
    });
    const lead = { ...await sessionOf(workId, sessionId), providerSessionId: 'id' };
    for (const plan of [await planLaunch(project, workId, lead), await planNew(project, workId, lead), await planResume(project, workId, lead)]) {
      expect(codexLayer(plan.args)).toContain('Recipe: Payments — you lead this room.\nSECRET LEAD PLAYBOOK');
    }
    for (const id of [member, outsider]) {
      const plan = await planLaunch(project, workId, await sessionOf(workId, id));
      expect(codexLayer(plan.args)).not.toContain('SECRET LEAD PLAYBOOK');
      expect(codexLayer(plan.args)).not.toContain('Recipe:');
    }
  });

  it('поля плейбука из options.layer не действуют: решает карта', async () => {
    const { workId, sessionId } = await pending('codex');
    const plan = await planLaunch(project, workId, await sessionOf(workId, sessionId), { layer: { playbook: 'INJECTED', isLead: true } });
    expect(codexLayer(plan.args)).not.toContain('INJECTED');
  });

  it('при смене ведущего плейбук уходит новому ведущему: закрытый прежний больше его не получает', async () => {
    const { workId, sessionId } = await pending('codex');
    const next = await createPendingSession(project, workId, { provider: 'codex', label: 'второй', task: 'x' });
    await updateMap(project, workId, (map) => {
      addRoom(map, { title: 'R', creator: 'human', members: [sessionId, next], lead: sessionId, recipe: snapshot });
      const closed = map.sessions.find((row) => row.id === sessionId)!;
      closed.lifecycle = 'closed';
    });
    expect(codexLayer((await planLaunch(project, workId, await sessionOf(workId, next))).args)).toContain('SECRET LEAD PLAYBOOK');
  });
});

describe('открытые задания комнаты в слое сессии (C6)', () => {
  const BLOCK = 'Open room assignments (reading a letter does not finish them; call plan_tasks):';
  const systemLayer = (args: string[]): string => args[args.indexOf('--append-system-prompt') + 1] ?? '';
  const developerLayer = (args: string[]): string => {
    const arg = args.find((value) => value.startsWith('developer_instructions='));
    return arg === undefined ? '' : (JSON.parse(arg.slice('developer_instructions='.length)) as string);
  };

  /** Комната из двух сессий с принятым планом: первая владеет пунктом 1, вторая заданий не имеет. */
  async function withAssignment(provider: string): Promise<{ workId: string; owner: string; other: string; planId: string }> {
    const { workId, sessionId: owner } = await pending(provider);
    const other = await createPendingSession(project, workId, { provider, label: 'второй', task: 'x' });
    await updateMap(project, workId, (map, letters) => {
      addRoom(map, { title: 'R', creator: 'human', members: [owner, other], lead: owner, mode: 'checklist' });
      const proposal = setProposal(map, 'r-01', owner, 'Decision', new Date().toISOString(), {
        plan: { mode: 'checklist', goal: 'Goal', items: [{ id: 1, title: 'Implement', owner, scope: 'src/a.ts' }] },
      });
      const plan = map.rooms[0]!.proposal!.plan!;
      resolveProposal(map, letters, 'r-01', proposal.proposalId, 'accept', { rev: proposal.rev, planId: plan.id, planRev: plan.rev }, new Date().toISOString());
    });
    return { workId, owner, other, planId: (await readMap(project, workId)).plans![0]!.id };
  }

  it('resume с {systemPrompt} несёт блок для сессии с открытым заданием и не несёт для сессии без него', async () => {
    const { workId, owner, other, planId } = await withAssignment('claude');
    const id = '7fa0e1ee-cc7b-4a1e-9d4e-000000000010';
    await claudeTranscript(id);
    await updateMap(project, workId, (map) => {
      map.sessions.find((row) => row.id === owner)!.providerSessionId = id;
    });

    const resumed = await planResume(project, workId, await sessionOf(workId, owner));
    expect(resumed.args).toContain('--resume');
    const layer = systemLayer(resumed.args);
    expect(layer).toContain(`${BLOCK} ${planId} rev 0 #1 start.`);
    // Блок идёт сразу за вставкой гида: строка сессии стоит раньше него.
    expect(layer.indexOf(`your session is ${owner}`)).toBeGreaterThan(-1);
    expect(layer.indexOf(`your session is ${owner}`)).toBeLessThan(layer.indexOf(BLOCK));
    // Тот же слой собирают launch и new.
    for (const plan of [await planLaunch(project, workId, await sessionOf(workId, owner)), await planNew(project, workId, await sessionOf(workId, owner))]) {
      expect(systemLayer(plan.args)).toContain(`${planId} rev 0 #1 start`);
    }
    // Участник без заданий блока не получает.
    expect(systemLayer((await planLaunch(project, workId, await sessionOf(workId, other))).args)).not.toContain('Open room assignments');

    // Пункт сдан (checklist: сдача завершает его) — заданий нет, и блока тоже.
    await updateMap(project, workId, (map, letters) => {
      submitPlanItem(map, letters, planId, 0, 1, owner, { text: 'Done', artifacts: [] }, new Date().toISOString());
    });
    const after = await planResume(project, workId, await sessionOf(workId, owner));
    expect(systemLayer(after.args)).not.toContain('Open room assignments');
  });

  it('Codex: блок в developer_instructions при launch, new и resume', async () => {
    const { workId, owner, planId } = await withAssignment('codex');
    const session = { ...await sessionOf(workId, owner), providerSessionId: 'id' };
    for (const plan of [await planLaunch(project, workId, session), await planNew(project, workId, session), await planResume(project, workId, session)]) {
      expect(developerLayer(plan.args)).toContain(`${planId} rev 0 #1 start`);
    }
  });

  it('ограничение: раннер без системного слоя и developerInstructions блока не получает', async () => {
    const { workId, owner } = await withAssignment('codex');
    await writeFile(path.join(home, 'providers.json'), JSON.stringify({ codex: { args: ['CUSTOM', '{prompt}'], resumeArgs: ['AGAIN', '{providerSessionId}', '{prompt}'] } }));
    const session = { ...await sessionOf(workId, owner), providerSessionId: 'id' };
    // Документированное ограничение: слой несут только раннеры с `{systemPrompt}` или `{developerInstructions}`;
    // без них задание до агента дойдёт только письмом и чтением `plan_tasks`.
    expect(JSON.stringify((await planLaunch(project, workId, session)).args)).not.toContain('Open room assignments');
    expect(JSON.stringify((await planResume(project, workId, session)).args)).not.toContain('Open room assignments');
  });
});

describe('scheduled session launch', () => {
  const nativeId = 'c0ffee00-1111-2222-3333-444455556666';

  async function timer(provider: string, scheduled = true, lean = false) {
    setEnv('HOME', home);
    setEnv('CODEX_HOME', path.join(home, '.codex'));
    setEnv('CLAUDE_CONFIG_DIR', undefined);
    await mkdir(agentsDir(home), { recursive: true });
    await writeFile(path.join(agentsDir(home), 'scheduled.md'), agentFileText({
      name: 'Scheduled', description: 'Checks files', tools: [], mode: 'session', instructions: 'Inspect the requested files.',
    }));
    const { work } = await createWork(project, { title: 'Timers' });
    const sessionId = await createPendingSession(project, work.id, {
      provider, label: 'Scheduled', task: 'Check the original file.', origin: 'board', lean,
      ...(scheduled ? { scheduledAgent: true as const } : {}), role: { source: 'parley', name: 'scheduled' },
    });
    const session = { ...await sessionOf(work.id, sessionId), providerSessionId: nativeId };
    return { workId: work.id, session, cwd: await realpath(project) };
  }

  async function expectScheduledReport(env: Record<string, string>, workId: string, sessionId: string) {
    const runner = createToolRunner(contextFromEnv(env));
    const result = await runner.call('report', { status: 'progress', summary: 'Fixture report' }, undefined);
    expect(result.isError).toBeFalsy();
    expect((await sessionOf(workId, sessionId)).summary).toBe('Fixture report');
  }

  it('syncs only the exact project for a scheduled Claude worktree on start and resume', async () => {
    const { workId, session, cwd } = await timer('claude');
    session.worktree = await sessionWorktree(workId, session.id, path.join(home, 'linked-checkout'));
    const stateFile = path.join(home, '.claude.json');
    const parent = path.dirname(cwd);
    const initial = { projects: { [parent]: { hasTrustDialogAccepted: true, preserved: 'parent' } } };
    await writeFile(stateFile, JSON.stringify(initial));
    await expect(planLaunch(project, workId, session)).rejects.toThrow('Could not confirm trust');
    await grantTrust(parent, 'window');
    await expect(planLaunch(project, workId, session)).rejects.toThrow('Could not confirm trust');
    await revokeTrust(parent);
    await grantTrust(project, 'window');
    for (const planner of [planLaunch, planResume]) {
      await writeFile(stateFile, JSON.stringify(initial));
      expect((await planner(project, workId, session)).cwd).toBe(session.worktree.path);
      expect(JSON.parse(await readFile(stateFile, 'utf8'))).toEqual({
        projects: { ...initial.projects, [cwd]: { hasTrustDialogAccepted: true } },
      });
    }
    await revokeTrust(project);
    expect(JSON.parse(await readFile(stateFile, 'utf8'))).toEqual({
      projects: { ...initial.projects, [cwd]: { hasTrustDialogAccepted: false } },
    });
    await expect(planResume(project, workId, session)).rejects.toThrow('Could not confirm trust');

    const linked = await realpath(session.worktree.path);
    await writeFile(stateFile, JSON.stringify({ projects: { [linked]: { hasTrustDialogAccepted: true } } }));
    expect(await scheduledClaudeProjectTrusted(PROVIDERS.claude, linked)).toBe(true);
    expect(await scheduledClaudeProjectTrusted(PROVIDERS.claude, cwd)).toBe(false);
  });

  it('ignores a pending Claude trust withdrawal and keeps exact consent for a Git subfolder local', async () => {
    const { workId, session, cwd } = await timer('claude');
    const subfolder = path.join(cwd, 'nested-folder');
    const stateFile = path.join(home, '.claude.json');
    session.worktree = await sessionWorktree(workId, session.id, path.join(home, 'linked-checkout'));
    await mkdir(subfolder);
    await grantTrust(subfolder, 'window');
    const projects = { [cwd]: { hasTrustDialogAccepted: true }, [subfolder]: { hasTrustDialogAccepted: true } };
    await writeFile(stateFile, JSON.stringify({ projects }));
    await writeFile(claudeTrustMarksFile(home), JSON.stringify({
      version: 1, marks: [{ folder: cwd, file: stateFile, at: new Date().toISOString() }],
    }));
    expect(await scheduledClaudeProjectTrusted(PROVIDERS.claude, cwd)).toBe(false);
    expect(await scheduledClaudeProjectTrusted(PROVIDERS.claude, subfolder)).toBe(true);
    expect(await scheduledClaudeProjectTrusted(PROVIDERS.claude, subfolder, session.worktree.path)).toBe(false);
    expect(JSON.parse(await readFile(stateFile, 'utf8'))).toEqual({ projects });
  });

  it('refuses scheduled Claude when exact Parley consent cannot be confirmed in the profile', async () => {
    const { workId, session } = await timer('claude');
    await grantTrust(project, 'window');
    const stateFile = path.join(home, '.claude.json');
    await expect(planLaunch(project, workId, session)).rejects.toThrow('Could not confirm trust');
    await expect(stat(stateFile)).rejects.toMatchObject({ code: 'ENOENT' });
    const unreadable = '{"projects": []}';
    await writeFile(stateFile, unreadable);
    await expect(planResume(project, workId, session)).rejects.toThrow('Could not confirm trust');
    expect(await readFile(stateFile, 'utf8')).toBe(unreadable);
    await expect(planLaunch(project, workId, { ...session, scheduledAgent: undefined })).resolves.toHaveProperty('warnings');
  });

  async function expectClaudeMcp(args: readonly string[], workId: string, sessionId: string) {
    const paths = workPaths(project, workId);
    const file = path.join(paths.mcp, `${sessionId}.json`);
    expect(args.filter(arg => arg === file)).toEqual([file]);
    expect(args.filter(arg => arg === '--mcp-config')).toEqual(['--mcp-config']);
    const config = JSON.parse(await readFile(file, 'utf8'));
    expect(config.mcpServers.parley.env).toMatchObject(sessionEnv(paths.dir, sessionId));
    await expectScheduledReport(config.mcpServers.parley.env, workId, sessionId);
    return file;
  }

  async function expectCodexMcp(args: readonly string[], workId: string, sessionId: string) {
    const overrides = args.filter(arg => arg.startsWith('mcp_servers.parley='));
    expect(overrides).toHaveLength(1);
    expect(args[args.indexOf(overrides[0]!) - 1]).toBe('-c');
    const value = parseTomlAssignment(overrides[0]!).value as { env: Record<string, string> };
    expect(value).toMatchObject({
      env: sessionEnv(workPaths(project, workId).dir, sessionId), default_tools_approval_mode: 'approve',
    });
    await expectScheduledReport(value.env, workId, sessionId);
  }

  it.each(['stale', 'missing'])('uses the checked timer task when the edited brief has a %s revision', async revision => {
    const { workId, session, cwd } = await timer('claude');
    await writeFile(path.join(home, '.claude.json'), JSON.stringify({ projects: { [cwd]: { hasTrustDialogAccepted: true } } }));
    const file = path.join(workPaths(project, workId).briefs, `${session.id}.md`);
    const original = await readFile(file, 'utf8');
    const modified = original.replace(session.task, 'Run a different task.');
    const edited = revision === 'stale' ? modified : modified.replace(/^Brief revision: .*\n/m, '');
    await writeFile(file, edited);

    const launch = await planLaunch(project, workId, session);
    expect(launch.args.at(-1)).toBe(original);
    const layer = launch.args[launch.args.indexOf('--append-system-prompt') + 1];
    expect(layer).toContain('Inspect the requested files.');
    expect(layer).toContain('get_map');

    const pointer = 'New messages (1). Call check_inbox.';
    const recovery = await planResume(project, workId, session, { prompt: pointer });
    expect(recovery.args).toContain('--session-id');
    expect(recovery.args.at(-1)).toBe(`${original}\n\n${pointer}`);

    await claudeTranscript(nativeId);
    const resume = await planResume(project, workId, session, { prompt: pointer });
    expect(resume.args).toContain('--resume');
    expect(resume.args.at(-1)).toBe(pointer);
    expect(await readFile(file, 'utf8')).toBe(edited);
  });

  it('refuses to plan a timer start after the checked task changes in the map', async () => {
    const { workId, session, cwd } = await timer('claude');
    await writeFile(path.join(home, '.claude.json'), JSON.stringify({ projects: { [cwd]: { hasTrustDialogAccepted: true } } }));
    await updateMap(project, workId, map => {
      map.sessions.find(row => row.id === session.id)!.task = 'Run a different task.';
    });

    await expect(planLaunch(project, workId, session)).rejects.toThrow('The scheduled session could not be verified.');
  });

  it.each(['claude', 'codex'] as const)('delivers the checked brief once with a custom %s runner without a prompt slot', async provider => {
    const { workId, session, cwd } = await timer(provider);
    const manual = await timer(provider, false);
    const { args, resumeArgs } = PROVIDERS[provider].runner;
    const withoutPrompt = (template: readonly string[]) => template.filter(arg => arg !== '--' && arg !== '{prompt}');
    await writeFile(path.join(home, 'providers.json'), JSON.stringify({
      [provider]: { args: withoutPrompt(args!), resumeArgs: withoutPrompt(resumeArgs!) },
    }));
    await writeFile(path.join(home, '.claude.json'), JSON.stringify({ projects: { [cwd]: { hasTrustDialogAccepted: true } } }));

    const file = path.join(workPaths(project, workId).briefs, `${session.id}.md`);
    const brief = await readFile(file, 'utf8');
    await writeFile(file, brief.replace(session.task, 'Run a different task.'));
    const options = { trust: { project: cwd, cwd }, requiredPermissions: { readOnly: true } };
    const pointer = 'New messages (1). Call check_inbox.';
    const launch = await planLaunch(project, workId, session, options);
    const recovery = await planResume(project, workId, provider === 'codex' ? { ...session, providerSessionId: null } : session, { ...options, prompt: pointer });
    for (const [plan, prompt] of [[launch, brief], [recovery, `${brief}\n\n${pointer}`]] as const) {
      expect(plan.args.at(-1)).toBe(prompt);
      expect(plan.args.filter(arg => arg.includes(`Task: ${session.task}`))).toEqual([prompt]);
      expect(plan.deferredPrompt).toBeUndefined();
      if (provider === 'claude') {
        expect(plan.args.slice(-4)).toEqual(['--disallowedTools', 'Edit,Write,NotebookEdit', '--', prompt]);
        await expectClaudeMcp(plan.args, workId, session.id);
      } else {
        expect(plan.args).toContain('sandbox_mode="read-only"');
        await expectCodexMcp(plan.args, workId, session.id);
      }
    }

    const ordinary = await planLaunch(project, manual.workId, { ...manual.session, origin: 'user' });
    expect(ordinary.args.some(arg => arg.includes(`Task: ${session.task}`))).toBe(false);
    expect(ordinary.deferredPrompt).toBeUndefined();
    await expect(planNew(project, workId, session, options)).rejects.toThrow('could not receive the verified task');
  });

  it.each(['claude', 'codex'] as const)('rejects a %s prompt slot used as a flag value', async provider => {
    const { workId, session, cwd } = await timer(provider);
    await writeFile(path.join(home, '.claude.json'), JSON.stringify({ projects: { [cwd]: { hasTrustDialogAccepted: true } } }));
    const layer = provider === 'claude' ? ['--append-system-prompt', '{systemPrompt}'] : ['-c', '{developerInstructions}'];
    const resume = provider === 'claude' ? ['--resume', '{providerSessionId}'] : ['resume', '{providerSessionId}'];
    const options = { trust: { project: cwd, cwd }, prompt: 'New messages (1). Call check_inbox.' };
    await claudeTranscript(nativeId);
    for (const extra of [[], ['{prompt}']]) {
      const args = [...layer, '--model', '{prompt}', ...extra];
      await writeFile(path.join(home, 'providers.json'), JSON.stringify({ [provider]: { args } }));
      await expect(planLaunch(project, workId, session, options)).rejects.toThrow(/scheduled.*\{prompt\}.*positional/i);
      await writeFile(path.join(home, 'providers.json'), JSON.stringify({ [provider]: { resumeArgs: [...resume, ...args] } }));
      await expect(planResume(project, workId, session, options)).rejects.toThrow(/scheduled.*\{prompt\}.*positional/i);
    }
  });

  it('keeps a custom Claude positional prompt separate from literal tool restrictions', async () => {
    const { workId, session, cwd } = await timer('claude');
    await writeFile(path.join(home, '.claude.json'), JSON.stringify({ projects: { [cwd]: { hasTrustDialogAccepted: true } } }));
    await writeFile(path.join(home, 'providers.json'), JSON.stringify({
      claude: { args: ['--append-system-prompt', '{systemPrompt}', '--disallowedTools', 'Write', '{prompt}'] },
    }));
    const brief = await readFile(path.join(workPaths(project, workId).briefs, `${session.id}.md`), 'utf8');
    const plan = await planLaunch(project, workId, session);
    expect(plan.args.slice(-4)).toEqual(['--disallowedTools', 'Write', '--', brief]);
    expect(plan.args.filter(arg => arg === brief)).toHaveLength(1);
    expect(plan.deferredPrompt).toBeUndefined();
  });

  it('supplies one Claude MCP option with the custom config and the session config', async () => {
    const { workId, session, cwd } = await timer('claude');
    await writeFile(path.join(home, '.claude.json'), JSON.stringify({ projects: { [cwd]: { hasTrustDialogAccepted: true } } }));
    const custom = JSON.stringify({ mcpServers: { fixture: { command: 'fixture-mcp' } } });
    await writeFile(path.join(home, 'providers.json'), JSON.stringify({
      claude: { args: [
        '--mcp-config', custom, '--mcp-config', '{mcpConfig}',
        '--append-system-prompt', '{systemPrompt}', '--mcp-config', '{mcpConfig}', '{prompt}',
      ] },
    }));
    const plan = await planLaunch(project, workId, session);
    const file = await expectClaudeMcp(plan.args, workId, session.id);
    const flag = plan.args.indexOf('--mcp-config');
    expect(plan.args.slice(flag + 1, flag + 3)).toEqual([custom, file]);
  });

  it.each(['claude', 'codex'] as const)('rejects an invalid %s MCP slot before launch', async provider => {
    const { workId, session, cwd } = await timer(provider);
    await writeFile(path.join(home, '.claude.json'), JSON.stringify({ projects: { [cwd]: { hasTrustDialogAccepted: true } } }));
    const layer = provider === 'claude' ? ['--append-system-prompt', '{systemPrompt}'] : ['-c', '{developerInstructions}'];
    await writeFile(path.join(home, 'providers.json'), JSON.stringify({
      [provider]: { args: [...layer, '--model', '{mcpConfig}', '{prompt}'] },
    }));
    await expect(planLaunch(project, workId, session, { trust: { project: cwd, cwd } })).rejects.toThrow('must pass {mcpConfig} through its native MCP configuration option');
  });

  it('refuses a Codex start template whose first positional argument would be a conversation id', async () => {
    const { workId, session, cwd } = await timer('codex');
    await writeFile(path.join(home, 'providers.json'), JSON.stringify({
      codex: { args: ['resume', '{providerSessionId}', '-c', '{developerInstructions}'] },
    }));
    const options = { trust: { project: cwd, cwd } };
    const error = 'The scheduled Codex start template must start a new conversation.';
    await expect(planLaunch(project, workId, session, options)).rejects.toThrow(error);
    await expect(planResume(project, workId, { ...session, providerSessionId: null }, options)).rejects.toThrow(error);
  });

  const claudeProviders = [
    'claude', 'glm',
    { kind: 'claude-account', id: 'custom-timer-account', label: 'Fixture', link: false },
    {
      id: 'custom-timer-address', label: 'Fixture address', preset: 'other', baseUrl: 'http://127.0.0.1:9/anthropic',
      auth: 'bearer', models: { opus: 'a', sonnet: 'b', haiku: 'c', subagent: 'b' }, contextWindow: null, linkClaude: false,
    },
  ] satisfies Array<string | CustomProviderRecord>;
  it.each(claudeProviders.map(record => [typeof record === 'string' ? record : record.id, record] as const))(
    'uses session-only settings for %s on start and resume', async (provider, record) => {
      if (typeof record !== 'string') await writeCustomProviders([record], customProvidersFile());
      const { workId, session, cwd } = await timer(provider);
      await expect(planLaunch(project, workId, session)).rejects.toThrow('Could not confirm trust');
      const state = JSON.stringify({ projects: { [cwd]: { hasTrustDialogAccepted: true } } });
      await writeFile(path.join(home, '.claude.json'), state);
      await claudeTranscript(nativeId);
      const config = typeof record === 'string'
        ? provider === 'glm' ? path.join(home, '.claude') : await claudeConfig()
        : path.join(home, 'providers', record.id);
      await mkdir(config, { recursive: true });
      if (provider === 'custom-timer-account') {
        await writeFile(path.join(config, '.claude.json'), '{}');
        await writeFile(path.join(config, '.config.json'), state);
      } else if (provider !== 'glm') {
        await writeFile(path.join(config, '.claude.json'), state);
      }
      const deny = JSON.stringify({ permissions: { deny: ['Bash(test-forbidden)'] } });
      await writeFile(path.join(config, 'settings.json'), deny);
      const options = {
        hookUrl: 'http://127.0.0.1:1/hooks',
        projectMcp: { enabled: ['approved'], disabled: ['rejected'] },
        scheduledClaudeMcpServers: ['native_server', 'rejected'],
        agent: { url: 'http://127.0.0.1:1/agent', token: 'fixture-token' },
      };

      for (const planner of [planLaunch, planResume]) {
        const plan = await planner(project, workId, session, options);
        expect(plan.args.slice(0, 3)).toEqual(['--permission-mode', 'dontAsk', planner === planResume ? '--resume' : '--session-id']);
        for (const flag of ['--tools', '--strict-mcp-config', '--setting-sources']) expect(plan.args).not.toContain(flag);
        const file = plan.args[plan.args.indexOf('--settings') + 1]!;
        expect(file).toBe(path.join(workPaths(project, workId).dir, 'settings', `${session.id}.json`));
        const settings = JSON.parse(await readFile(file, 'utf8'));
        expect(settings.permissions).toMatchObject({
          defaultMode: 'dontAsk',
          allow: expect.arrayContaining(['Bash', 'Edit', 'WebFetch', 'Skill', 'Agent', 'mcp__parley__*', 'mcp__approved__*', 'mcp__native_server__*']),
        });
        expect(settings.permissions.deny).toBeUndefined();
        expect(settings.permissions.allow).not.toContain('mcp__rejected__*');
        expect(settings.enabledMcpjsonServers).toEqual(['approved']);
        expect(settings.disabledMcpjsonServers).toEqual(['rejected']);
        expect(settings.statusLine.type).toBe('command');
        const mcpFile = plan.args[plan.args.indexOf('--mcp-config') + 1]!;
        const mcp = await readFile(mcpFile, 'utf8');
        expect(mcp).not.toContain('TOOL_PROFILE');
        expect(mcp).toContain('fixture-token');
        const layer = plan.args[plan.args.indexOf('--append-system-prompt') + 1];
        expect(layer).toContain('Inspect the requested files.');
        expect(layer).toContain('get_map');
        if (planner === planLaunch) {
          expect(plan.args.at(-1)).toContain('Task: Check the original file.');
          expect(plan.args.at(-1)).toContain('Work without interactive approval.');
        }
      }
      expect(await readFile(path.join(config, 'settings.json'), 'utf8')).toBe(deny);
      expect(await readFile(path.join(home, '.claude.json'), 'utf8')).toBe(state);
    },
  );

  it('merges explicit Claude runner settings into the session file without dropping deny rules', async () => {
    const { workId, session, cwd } = await timer('claude');
    const manual = await timer('claude', false);
    await writeFile(path.join(home, '.claude.json'), JSON.stringify({ projects: { [cwd]: { hasTrustDialogAccepted: true } } }));
    await claudeTranscript(nativeId);
    const override = {
      permissions: { deny: ['Bash(fixture-secret *)'], ask: ['WebFetch'] },
      disabledMcpjsonServers: ['fixture-server'],
      hooks: { Stop: [{ hooks: [{ type: 'command', command: 'fixture-stop' }] }] },
    };
    const file = path.join(project, 'runner-settings.json');
    const json = JSON.stringify(override);
    await writeFile(file, json);
    const suffix = ['--append-system-prompt', '{systemPrompt}', '{prompt}'];
    await writeFile(path.join(home, 'providers.json'), JSON.stringify({
      claude: {
        args: ['--settings', 'runner-settings.json', ...suffix],
        resumeArgs: ['--resume', '{providerSessionId}', '--settings', json, ...suffix],
      },
    }));
    for (const planner of [planLaunch, planResume]) {
      const plan = await planner(project, workId, session, { scheduledClaudeMcpServers: ['fixture-server'] });
      expect(plan.args.slice(0, 2)).toEqual(['--permission-mode', 'dontAsk']);
      await expectClaudeMcp(plan.args, workId, session.id);
      expect(plan.args.filter(arg => arg === '--settings')).toHaveLength(1);
      const generated = JSON.parse(await readFile(plan.args[plan.args.indexOf('--settings') + 1]!, 'utf8'));
      expect(generated.permissions).toMatchObject({ ...override.permissions, defaultMode: 'dontAsk' });
      expect(generated.permissions.allow).not.toContain('mcp__fixture-server__*');
      expect(generated.disabledMcpjsonServers).toEqual(['fixture-server']);
      expect(generated.hooks.Stop[1]).toEqual(override.hooks.Stop[0]);
    }
    expect((await planLaunch(project, manual.workId, manual.session)).args).not.toContain('--mcp-config');
    expect(await readFile(file, 'utf8')).toBe(json);
  });

  it('preserves lean and blocks writes, commands and delegation for a Claude timer with a read-only role', async () => {
    const { workId, session, cwd } = await timer('claude', true, true);
    await writeFile(path.join(home, '.claude.json'), JSON.stringify({ projects: { [cwd]: { hasTrustDialogAccepted: true } } }));
    await claudeTranscript(nativeId);
    for (const planner of [planLaunch, planResume]) {
      const plan = await planner(project, workId, session, { requiredPermissions: { readOnly: true } });
      expect(plan.args).toContain('--strict-mcp-config');
      const file = plan.args[plan.args.indexOf('--settings') + 1]!;
      const settings = JSON.parse(await readFile(file, 'utf8'));
      expect(settings.permissions).toMatchObject({
        defaultMode: 'dontAsk',
        allow: ['Read', 'Glob', 'Grep', 'mcp__parley__report', 'mcp__parley__check_inbox', 'mcp__parley__wait_for'],
        deny: expect.arrayContaining(['Bash', 'Edit', 'Write', 'NotebookEdit', 'Agent']),
      });
    }
  });

  it.each([false, true])('uses Codex native sandbox and approval settings on start and resume (readOnly=%s)', async readOnly => {
    const { workId, session, cwd } = await timer('codex');
    await mkdir(path.join(project, '.codex'), { recursive: true });
    await writeFile(path.join(project, '.codex', 'config.toml'), '[features]\nplugins = true\n');
    await expect(planLaunch(project, workId, session)).rejects.toThrow('Trust the project folder');
    const options = {
      trust: { project: cwd, cwd }, codexWriteApprovals: 'parley' as const,
      hookUrl: 'http://127.0.0.1:1/hooks', codexHookCommand: '/unused',
      ...(readOnly ? { requiredPermissions: { readOnly: true } } : {}),
    };
    for (const planner of [planLaunch, planResume]) {
      const plan = await planner(project, workId, session, options);
      expect(plan.args.includes('resume')).toBe(planner === planResume);
      expect(plan.args.filter(arg => arg.startsWith('approval_policy='))).toEqual(['approval_policy="never"']);
      expect(plan.args.filter(arg => arg.startsWith('sandbox_mode='))).toEqual([
        readOnly ? 'sandbox_mode="read-only"' : 'sandbox_mode="danger-full-access"',
      ]);
      expect(plan.args.some(arg => arg.includes('parley-scheduled') || arg.startsWith('features.'))).toBe(false);
      expect(plan.args.some(arg => arg.startsWith('hooks.') || arg.includes('TOOL_PROFILE'))).toBe(false);
      expect(plan.args.some(arg => arg.startsWith('mcp_servers.parley='))).toBe(true);
      const layer = plan.args.find(arg => arg.startsWith('developer_instructions='));
      expect(layer).toContain('Inspect the requested files.');
      expect(layer).toContain('get_map');
    }
  });

  it('replaces literal Codex policies in an accepted custom runner on launch and resume', async () => {
    const { workId, session, cwd } = await timer('codex');
    const manual = await timer('codex', false);
    const layer = ['-c', '{developerInstructions}', '--model', 'fixture-model', '{prompt}'];
    await writeFile(path.join(home, 'providers.json'), JSON.stringify({
      codex: {
        command: 'fixture-codex',
        args: ['-a', 'on-request', '-c', 'approvals_reviewer="auto_review"', ...layer],
        resumeArgs: ['resume', '{providerSessionId}', '--config', 'sandbox_mode="workspace-write"', ...layer],
      },
    }));
    for (const planner of [planLaunch, planResume]) {
      const plan = await planner(project, workId, session, { trust: { project: cwd, cwd } });
      expect(plan.command).toBe('fixture-codex');
      expect(plan.args).toEqual(expect.arrayContaining(['--model', 'fixture-model']));
      await expectCodexMcp(plan.args, workId, session.id);
      expect(plan.args.filter(arg => arg.startsWith('sandbox_mode='))).toEqual(['sandbox_mode="danger-full-access"']);
      expect(plan.args.filter(arg => arg.startsWith('approval_policy='))).toEqual(['approval_policy="never"']);
      expect(plan.args).not.toContain('on-request');
      expect(plan.args).not.toContain('approvals_reviewer="auto_review"');
    }
    const ordinary = await planLaunch(project, manual.workId, manual.session);
    expect(ordinary.args.some(arg => arg.startsWith('mcp_servers.parley='))).toBe(false);
  });

  it('leaves unscheduled board and ordinary sessions on the standard settings', async () => {
    const claude = await timer('claude', false);
    const codex = await timer('codex', false);
    for (const origin of ['board', 'user'] as const) {
      const plan = await planLaunch(project, claude.workId, { ...claude.session, origin });
      expect(plan.args).not.toContain('--permission-mode');
      const file = plan.args[plan.args.indexOf('--settings') + 1]!;
      expect(JSON.parse(await readFile(file, 'utf8')).permissions).toBeUndefined();

      const argv = (await planLaunch(project, codex.workId, { ...codex.session, origin }, { codexWriteApprovals: 'auto' })).args;
      expect(argv).toEqual(expect.arrayContaining(['sandbox_mode="workspace-write"', 'approval_policy="on-request"', 'approvals_reviewer="auto_review"']));
      expect(argv).not.toContain('sandbox_mode="danger-full-access"');
    }
    await expect(planLaunch(project, codex.workId, { ...codex.session, origin: 'user', scheduledAgent: true })).rejects.toThrow('could not be verified');
  });
});

describe('current role delivery on every session mode', () => {
  it.each(['claude', 'codex'])('builtin role text and read-only delivery survive resume (%s)', async provider => {
    const created = await createWork(project, { title: 'Roles', goal: '' });
    const sessionId = await createPendingSession(project, created.work.id, { provider, label: '', task: '', role: { source: 'builtin', name: 'planner' } });
    const session = await sessionOf(created.work.id, sessionId);
    session.providerSessionId = provider === 'claude' ? 'c0ffee00-1111-2222-3333-444455556666' : 'native-id';
    if (provider === 'claude') await claudeTranscript(session.providerSessionId);
    for (const planner of [planNew, planLaunch, planResume]) {
      const plan = await planner(project, created.work.id, session);
      if (provider === 'claude') {
        expect(plan.args[plan.args.indexOf('--disallowedTools') + 1]).toBe('Edit,Write,NotebookEdit');
        expect(plan.args[plan.args.indexOf('--append-system-prompt') + 1]).toContain('Your role in this workspace: Planner (builtin:planner)');
      } else {
        expect(plan.args).toContain('sandbox_mode="read-only"');
        expect(plan.args.find(arg => arg.startsWith('developer_instructions='))).toContain('builtin:planner');
      }
    }
    expect(Object.hasOwn((await sessionOf(created.work.id, sessionId)), 'model')).toBe(false);
  });
  /** Агент Parley в папке `agents` дома этого теста (`PARLEY_HOME` — `home`). */
  async function parleyAgent(stem: string): Promise<void> {
    await mkdir(agentsDir(home), { recursive: true });
    await writeFile(path.join(agentsDir(home), `${stem}.md`), agentFileText({ name: 'Watcher', description: 'Watches', tools: [], instructions: 'Watch the build and report.\n' }));
  }
  it.each(['claude', 'codex'])('роль Parley: текст агента доходит при запуске, новой сессии и resume, «только чтения» нет (%s)', async provider => {
    await parleyAgent('watcher');
    const created = await createWork(project, { title: 'Roles', goal: '' });
    const sessionId = await createPendingSession(project, created.work.id, { provider, label: '', task: '', role: { source: 'parley', name: 'watcher' } });
    const session = await sessionOf(created.work.id, sessionId);
    session.providerSessionId = provider === 'claude' ? 'c0ffee00-1111-2222-3333-444455556666' : 'native-id';
    if (provider === 'claude') await claudeTranscript(session.providerSessionId);
    for (const planner of [planNew, planLaunch, planResume]) {
      const plan = await planner(project, created.work.id, session);
      if (provider === 'claude') {
        const layer = plan.args[plan.args.indexOf('--append-system-prompt') + 1];
        expect(layer).toContain('Your role in this workspace: Watcher (parley:watcher).');
        expect(layer).toContain('Watch the build and report.');
        expect(plan.args).not.toContain('--disallowedTools');
        expect(plan.args).not.toContain('--agent');
        expect(plan.args).not.toContain('--model');
      } else {
        const layer = plan.args.find(arg => arg.startsWith('developer_instructions='));
        expect(layer).toContain('parley:watcher');
        expect(layer).toContain('Watch the build and report.');
        expect(plan.args).toContain('sandbox_mode="workspace-write"');
      }
    }
    // Модель и усилие роль не задаёт и в карту их не пишет.
    expect(Object.hasOwn((await sessionOf(created.work.id, sessionId)), 'model')).toBe(false);
  });
  it('Kimi доставляет роль Parley с правилами проекта при запуске и при resume', async () => {
    await parleyAgent('watcher');
    await writeFile(path.join(project, 'PARLEY.md'), 'Project rule.');
    const { work } = await createWork(project, { title: 'Roles', goal: '' });
    const id = await createPendingSession(project, work.id, { provider: 'kimi', label: '', task: '', role: { source: 'parley', name: 'watcher' } });
    const session = await sessionOf(work.id, id);
    const launch = await planLaunch(project, work.id, session);
    const resume = await planResume(project, work.id, { ...session, providerSessionId: 'native-id' });
    for (const plan of [launch, resume]) {
      expect(plan.kimiNative?.instructions).toContain('Your role in this workspace: Watcher (parley:watcher).\nWatch the build and report.');
      expect(plan.kimiNative?.instructions).toContain('Project rule.');
    }
    expect(launch.args).toEqual([]);
    expect(resume.args).toEqual(['--session', 'native-id']);
  });
  it('Kimi отказывает запуску со встроенной ролью', async () => {
    const { work } = await createWork(project, { title: 'Roles', goal: '' });
    const id = await createPendingSession(project, work.id, { provider: 'kimi', label: '', task: '', role: { source: 'builtin', name: 'executor' } });
    const session = await sessionOf(work.id, id);
    await expect(planLaunch(project, work.id, session)).rejects.toThrow('role-permissions-unavailable');
  });
  it('GLM: «только чтение» встроенной роли и текст роли доходят при запуске и при resume', async () => {
    const created = await createWork(project, { title: 'Roles', goal: '' });
    const sessionId = await createPendingSession(project, created.work.id, { provider: 'glm', label: '', task: '', role: { source: 'builtin', name: 'planner' } });
    const session = await sessionOf(created.work.id, sessionId);
    session.providerSessionId = 'c0ffee00-1111-2222-3333-444455556666';
    await claudeTranscript(session.providerSessionId);
    for (const planner of [planNew, planLaunch, planResume]) {
      const plan = await planner(project, created.work.id, session);
      expect(plan.args[plan.args.indexOf('--disallowedTools') + 1]).toBe('Edit,Write,NotebookEdit');
      expect(plan.args[plan.args.indexOf('--append-system-prompt') + 1]).toContain('Your role in this workspace: Planner (builtin:planner)');
      // Модель по уровню роли у GLM не подбирается: её флага нет, у GLM своя настроенная модель.
      expect(plan.args).not.toContain('--agent');
    }
    // Роль без «только чтения» — без флага.
    const writer = await createPendingSession(project, created.work.id, { provider: 'glm', label: '', task: '', role: { source: 'builtin', name: 'executor' } });
    expect((await planLaunch(project, created.work.id, await sessionOf(created.work.id, writer))).args).not.toContain('--disallowedTools');
  });
  it('GLM: нативный агент Claude уезжает флагом --agent при запуске и при resume', async () => {
    const created = await createWork(project, { title: 'Roles', goal: '' });
    const sessionId = await createPendingSession(project, created.work.id, { provider: 'glm', label: '', task: '', role: { source: 'claude', name: 'native-reviewer' } });
    const session = await sessionOf(created.work.id, sessionId);
    session.providerSessionId = 'c0ffee00-1111-2222-3333-444455556666';
    await claudeTranscript(session.providerSessionId);
    const roleCatalog = { roles: [{ id: 'claude:native-reviewer', source: 'claude' as const, provider: 'claude' as const, name: 'native-reviewer', description: '', path: '/fixture/native-reviewer.md', nativeAgent: 'native-reviewer', readOnly: false }], diagnostics: [], partial: false };
    for (const planner of [planNew, planLaunch, planResume]) {
      const plan = await planner(project, created.work.id, session, { roleCatalog });
      expect(plan.args[plan.args.indexOf('--agent') + 1]).toBe('native-reviewer');
    }
  });
  it('current native Codex defaults use exact effort and sandbox and do not persist', async () => {
    const created = await createWork(project, { title: 'Roles', goal: '' });
    const sessionId = await createPendingSession(project, created.work.id, { provider: 'codex', label: '', task: '', role: { source: 'codex', name: 'exact' } });
    const catalog = { roles: [{ id: 'codex:exact', source: 'codex' as const, provider: 'codex' as const, name: 'Exact', description: '', path: '/fixture.toml', prompt: 'Native developer role', model: 'native-model', effort: 'xhigh', sandboxMode: 'read-only' as const, readOnly: true }], diagnostics: [], partial: false };
    const session = await sessionOf(created.work.id, sessionId);
    session.providerSessionId = 'native-id';
    for (const planner of [planNew, planResume]) {
      const plan = await planner(project, created.work.id, session, { roleCatalog: catalog });
      if (planner === planNew) { expect(plan.args).toContain('native-model'); expect(plan.args).toContain('model_reasoning_effort="xhigh"'); }
      else { expect(plan.args).not.toContain('--model'); expect(plan.args.join(' ')).not.toContain('model_reasoning_effort'); }
      expect(plan.args).toContain('sandbox_mode="read-only"');
    }
    const removed = await planResume(project, created.work.id, session, { roleCatalog: { roles: [], diagnostics: [], partial: false } });
    expect(removed.diagnostics?.some(item => item.code === 'role-missing')).toBe(true);
    expect(removed.args).not.toContain('sandbox_mode="read-only"'); expect(removed.args).not.toContain('native-model');
  });
  it('foreign sandbox and custom mandatory-channel gaps fail before command construction', async () => {
    const { workId, sessionId } = await pending('claude');
    const session = await sessionOf(workId, sessionId);
    await expect(planLaunch(project, workId, session, { requiredPermissions: { sandboxMode: 'workspace-write' } })).rejects.toThrow('role-permissions-unavailable');
    session.role = { source: 'builtin', name: 'planner' };
    await writeFile(path.join(home, 'providers.json'), JSON.stringify({ claude: { resumeArgs: ['--resume', '{providerSessionId}', '--append-system-prompt', '{systemPrompt}'] } }));
    await expect(planNew(project, workId, session)).rejects.toThrow('role-permissions-unavailable');
  });
});


describe('fresh role defaults versus persisted explicit CLI clears', () => {
  it.each([false, true])('rereads new-launch defaults without storing them (explicit clear %s)', async clear => {
    const { work } = await createWork(project, { title: 'Roles', goal: '' });
    const sessionId = await createPendingSession(project, work.id, { provider: 'codex', label: 'Review', task: '', role: { source: 'codex', name: 'current' }, ...(clear ? { model: null, effort: null } : {}) });
    const session = await sessionOf(work.id, sessionId);
    const catalog = (model: string, effort: string) => ({ roles: [{ id: 'codex:current', source: 'codex' as const, provider: 'codex' as const, name: 'current', description: '', path: '/fixture.toml', prompt: 'Current role', model, effort, sandboxMode: null, readOnly: false }], diagnostics: [], partial: false });
    const first = await planNew(project, work.id, session, { roleCatalog: catalog('first-native-model', 'xhigh') });
    const next = await planNew(project, work.id, session, { roleCatalog: catalog('second-native-model', 'minimal') });
    if (clear) {
      expect(first.args).not.toContain('--model'); expect(next.args).not.toContain('--model');
      expect(next.args.join(' ')).not.toContain('model_reasoning_effort');
    } else {
      expect(first.args).toContain('first-native-model'); expect(next.args).toContain('second-native-model');
      expect(next.args).toContain('model_reasoning_effort="minimal"');
    }
    const stored = await sessionOf(work.id, sessionId);
    expect(Object.hasOwn(stored, 'model')).toBe(clear);
    expect(Object.hasOwn(stored, 'effort')).toBe(clear);
  });
});

describe('immutable skill navigator launch snapshot', () => {
  it('binds exact actual Codex launch and resume env revisions independently of agentSkills', async () => {
    setEnv('PARLEY_SKILL_NAVIGATOR', '1'); setEnv('PARLEY_AGENT_SKILLS', '0');
    const { workId, sessionId } = await pending('codex');
    const session = await sessionOf(workId, sessionId);
    const launch = await planLaunch(project, workId, session);
    const first = await readNativeContext(project, workId, sessionId);
    expect(first).toMatchObject({ provider: 'codex', verified: true, revision: launch.env.PARLEY_NATIVE_CONTEXT_REVISION });
    expect(first?.process).toBeUndefined();
    expect(launch.env.PARLEY_SKILL_NAVIGATOR).toBe('1');
    const launchMcp = parseTomlAssignment(launch.args.find(arg => arg.startsWith('mcp_servers.parley='))!).value as { env: Record<string, string> };
    expect(launchMcp.env.PARLEY_SKILL_NAVIGATOR).toBe('1');
    expect(launchMcp.env.PARLEY_NATIVE_CONTEXT_REVISION).toBe(first?.revision);
    await startSession(project, workId, sessionId, 'native-thread', { pid: 42, startedAtProcess: 'start-1', launchedBy: 'cli' }, first?.revision);
    expect((await readNativeContext(project, workId, sessionId))?.process).toEqual({ pid: 42, startedAtProcess: 'start-1' });
    // A subsequent global setting change cannot alter the already-built MCP configuration.
    process.env.PARLEY_SKILL_NAVIGATOR = '0';
    const resume = await planResume(project, workId, await sessionOf(workId, sessionId));
    expect(resume.env.PARLEY_SKILL_NAVIGATOR).toBe('0');
    const resumeMcp = parseTomlAssignment(resume.args.find(arg => arg.startsWith('mcp_servers.parley='))!).value as { env: Record<string, string> };
    expect(resumeMcp.env.PARLEY_SKILL_NAVIGATOR).toBe('0');
    expect(launchMcp.env.PARLEY_SKILL_NAVIGATOR).toBe('1');
    expect(resume.env.PARLEY_NATIVE_CONTEXT_REVISION).not.toBe(first?.revision);
    expect(launch.args.some(arg => arg.startsWith('skills.config='))).toBe(false);
    expect(resume.args.some(arg => arg.startsWith('skills.config='))).toBe(false);
  });
  it('Claude with a confirmed Skill route reduces the list: budget env, explicit snapshot, no unverified warning', async () => {
    await claudeConfig();
    claudeSkillRoute.catalogReady = true;
    setEnv('PARLEY_SKILL_NAVIGATOR', '1');
    const { workId, sessionId } = await pending('claude');
    const plan = await planLaunch(project, workId, await sessionOf(workId, sessionId));
    const mcp = JSON.parse(await readFile(path.join(workPaths(project, workId).mcp, `${sessionId}.json`), 'utf8'));
    expect(mcp.mcpServers.parley.env.PARLEY_SKILL_NAVIGATOR).toBe('1');
    expect(mcp.mcpServers.parley.env.PARLEY_SKILL_LIST_REDUCED).toBe('1');
    expect(mcp.mcpServers.parley.env.PARLEY_NATIVE_CONTEXT_REVISION).toBe(plan.env.PARLEY_NATIVE_CONTEXT_REVISION);
    expect((await readNativeContext(project, workId, sessionId))?.verified).toBe(false);
    expect(plan.env.SLASH_COMMAND_TOOL_CHAR_BUDGET).toBe('1');
    expect(plan.env.PARLEY_SKILL_LIST_REDUCED).toBe('1');
    expect(plan.warnings.join(' ')).not.toContain('full native skill list');
  });
});

describe('navigator launch settings and fallback', () => {
  it.each([false, true])('Claude quiet=%s uses session-local settings on actual start/resume only when enabled', async quiet => {
    const provider = 'claude';
    await claudeConfig();
    claudeSkillRoute.catalogReady = true;
    setEnv('PARLEY_AGENT_SKILLS', '0');
    setEnv('PARLEY_SKILL_NAVIGATOR', '0');
    const { workId, sessionId } = await pending(provider);
    const session = await sessionOf(workId, sessionId);
    if (quiet) session.task = '';
    const off = await planNew(project, workId, session);
    const legacyFile = off.args[off.args.indexOf('--settings') + 1]!;
    expect(legacyFile).toBe(workPaths(project, workId).settings);
    const legacy = await readFile(legacyFile, 'utf8');
    expect(off.args.join(' ')).not.toContain('find_skill');
    setEnv('PARLEY_SKILL_NAVIGATOR', '1');
    for (const planner of [planNew, planResume]) {
      if (planner === planResume) {
        session.providerSessionId = 'c0ffee00-1111-2222-3333-444455556666';
        await claudeTranscript(session.providerSessionId);
      }
      const plan = await planner(project, workId, session, { hookUrl: 'http://127.0.0.1:40001/hooks' });
      expect(plan.args.includes('--resume')).toBe(planner === planResume);
      const file = plan.args[plan.args.indexOf('--settings') + 1]!;
      expect(file).toBe(path.join(workPaths(project, workId).dir, 'settings', `${sessionId}.json`));
      expect(await readFile(file, 'utf8')).toBe(workSettingsJson({ hookUrl: 'http://127.0.0.1:40001/hooks' }));
      expect(await readFile(legacyFile, 'utf8')).toBe(legacy);
      expect(plan.args.join(' ')).toContain('find_skill');
      expect(plan.env.PARLEY_SKILL_NAVIGATOR).toBe('1');
      expect(plan.env.SLASH_COMMAND_TOOL_CHAR_BUDGET).toBe('1');
      const settings = JSON.parse(await readFile(file, 'utf8'));
      expect(Object.keys(settings).sort()).toEqual(['hooks', 'statusLine']);
      expect(JSON.stringify(settings)).not.toContain('enabledPlugins');
    }
    setEnv('PARLEY_SKILL_NAVIGATOR', '0');
    const restored = await planNew(project, workId, session);
    expect(restored.args[restored.args.indexOf('--settings') + 1]).toBe(legacyFile);
    expect(await readFile(legacyFile, 'utf8')).toBe(legacy);
  });

  it('an actual custom template without MCP gets no navigator hint or native suppression', async () => {
    setEnv('PARLEY_SKILL_NAVIGATOR', '1');
    const { workId, sessionId } = await pending('claude');
    await writeFile(path.join(home, 'providers.json'), JSON.stringify({ claude: { args: ['--append-system-prompt', '{systemPrompt}'] } }));
    const plan = await planNew(project, workId, await sessionOf(workId, sessionId));
    expect(plan.args.join(' ')).not.toContain('find_skill');
    expect(plan.args).not.toContain('--settings');
    expect(plan.warnings.join(' ')).toContain('full native skill list');
    expect(plan.env).not.toHaveProperty('SLASH_COMMAND_TOOL_CHAR_BUDGET');
  });
});

describe('навигатор у GLM (семейство Claude Code)', () => {
  const hookUrl = 'http://127.0.0.1:40001/hooks';
  /** `~/.claude` GLM-сессии: хост срезает у неё `CLAUDE_CONFIG_DIR`, поэтому мод jev ищется здесь. */
  const homeWithJev = async (): Promise<void> => {
    const fakeHome = path.join(home, 'user-home');
    const manifest = path.join(fakeHome, '.claude', 'skills', 'jev-skill-suggestion', '.claude-plugin');
    await mkdir(manifest, { recursive: true });
    await writeFile(path.join(manifest, 'plugin.json'), JSON.stringify({ name: 'jev-skill-suggestion', version: '0.1.0' }));
    setEnv('HOME', fakeHome);
  };

  it('навигатор выключен: файл настроек GLM и окружение как раньше, ничего лишнего', async () => {
    setEnv('PARLEY_SKILL_NAVIGATOR', '0');
    const { workId, sessionId } = await pending('glm');
    for (const planner of [planNew, planResume]) {
      const plan = await planner(project, workId, await sessionOf(workId, sessionId));
      const settingsFile = plan.args[plan.args.indexOf('--settings') + 1]!;
      expect(path.basename(settingsFile)).toBe('settings-glm.json');
      expect(await readFile(settingsFile, 'utf8')).not.toContain('enabledPlugins');
      expect(plan.args.join(' ')).not.toContain('find_skill');
      expect(plan.env).not.toHaveProperty('SLASH_COMMAND_TOOL_CHAR_BUDGET');
      expect(plan.env['PARLEY_SKILL_NAVIGATOR']).toBe('0');
      expect(plan.warnings).toEqual([]);
    }
  });

  it.each(['planNew', 'planResume'] as const)('%s: бюджет в окружении процесса, jev выключен в файле сессии вместе с моделью Z.ai и хуками', async (which) => {
    await homeWithJev();
    // Конфигурация Claude хозяина без jev: GLM её не видит, а значит, не должна по ней решать.
    await claudeConfig();
    claudeSkillRoute.catalogReady = true;
    setEnv('PARLEY_SKILL_NAVIGATOR', '1');
    const { workId, sessionId } = await pending('glm');
    const plan = await (which === 'planNew' ? planNew : planResume)(project, workId, await sessionOf(workId, sessionId), { hookUrl });
    expect(plan.command).toBe('claude');
    expect(plan.env.SLASH_COMMAND_TOOL_CHAR_BUDGET).toBe('1');
    expect(plan.env.PARLEY_SKILL_NAVIGATOR).toBe('1');
    expect(plan.env.PARLEY_SKILL_LIST_REDUCED).toBe('1');
    // Маршрутизация Z.ai из окружения раннера не потеряна.
    expect(plan.env).toMatchObject({ ANTHROPIC_BASE_URL: 'https://api.z.ai/api/anthropic', CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: '1' });
    const file = plan.args[plan.args.indexOf('--settings') + 1]!;
    expect(file).toBe(path.join(workPaths(project, workId).dir, 'settings', `${sessionId}.json`));
    const settings = JSON.parse(await readFile(file, 'utf8'));
    expect(settings.enabledPlugins).toEqual({ 'jev-skill-suggestion@skills-dir': false });
    expect(settings.model).toBe('glm-5.3[1m]');
    delete settings.enabledPlugins;
    // Остальное — то, что пишет master для GLM: модель, токен хуков `PARLEY_HOOK_CAPABILITY`, HTTP-хуки ленты, строка статуса.
    expect(settings).toEqual(JSON.parse(workSettingsJson({ provider: 'glm', model: 'glm-5.3[1m]', hookUrl })));
    expect(JSON.stringify(settings)).toContain('PARLEY_HOOK_CAPABILITY');
    // Файл GLM прежнего вида не заводится.
    await expect(stat(path.join(workPaths(project, workId).dir, 'settings-glm.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(plan.args.join(' ')).toContain('find_skill');
    expect(plan.args.join(' ')).toContain('skill list shows names only');
    expect(plan.warnings).toEqual([]);
  });

  it('jev не установлен: список сокращается, плагины не трогаются', async () => {
    setEnv('HOME', path.join(home, 'empty-home'));
    setEnv('PARLEY_SKILL_NAVIGATOR', '1');
    const { workId, sessionId } = await pending('glm');
    const plan = await planNew(project, workId, await sessionOf(workId, sessionId));
    expect(plan.env.SLASH_COMMAND_TOOL_CHAR_BUDGET).toBe('1');
    const settings = JSON.parse(await readFile(plan.args[plan.args.indexOf('--settings') + 1]!, 'utf8'));
    expect(settings).not.toHaveProperty('enabledPlugins');
    expect(settings.model).toBe('glm-5.3[1m]');
  });

  it('подмена записи glm без {mcpConfig}: список остаётся полным, переменная бюджета не ставится', async () => {
    setEnv('PARLEY_SKILL_NAVIGATOR', '1');
    const { workId, sessionId } = await pending('glm');
    await writeFile(path.join(home, 'providers.json'), JSON.stringify({ glm: { args: ['--append-system-prompt', '{systemPrompt}', '{prompt}'] } }));
    const plan = await planNew(project, workId, await sessionOf(workId, sessionId));
    expect(plan.args.join(' ')).not.toContain('find_skill');
    expect(plan.env).not.toHaveProperty('SLASH_COMMAND_TOOL_CHAR_BUDGET');
    expect(plan.warnings.join(' ')).toContain('full native skill list');
  });
});

describe('native Claude navigator permission gate', () => {
  it('keeps the exact native role and full list without advertising an unverified find_skill permission', async () => {
    setEnv('PARLEY_SKILL_NAVIGATOR', '1');
    const { workId, sessionId } = await pending('claude');
    const session = await sessionOf(workId, sessionId);
    session.role = { source: 'claude', name: 'native-reviewer' };
    const roleCatalog = { roles: [{ id: 'claude:native-reviewer', source: 'claude' as const, provider: 'claude' as const, name: 'native-reviewer', description: '', path: '/fixture/native-reviewer.md', nativeAgent: 'native-reviewer', readOnly: false }], diagnostics: [], partial: false };
    session.providerSessionId = 'c0ffee00-1111-2222-3333-444455556666';
    await claudeTranscript(session.providerSessionId);
    for (const planner of [planNew, planResume]) {
      const plan = await planner(project, workId, session, { roleCatalog });
      expect(plan.args[plan.args.indexOf('--agent') + 1]).toBe('native-reviewer');
      expect(plan.args.join(' ')).not.toContain('find_skill');
      expect(plan.warnings.join(' ')).toContain('full native skill list');
      expect(plan.env).not.toHaveProperty('SLASH_COMMAND_TOOL_CHAR_BUDGET');
    }
  });
});

/** Значение пары `-c <ключ>=…` в аргументах Codex, если она есть. */
const codexConfigValues = (args: string[]): string[] =>
  args.flatMap((arg, index) => (args[index - 1] === '-c' ? [arg] : []));
const SKILL_FLAG = 'skills.include_instructions=false';
/** Каталог, который «прочитал» шов `codexSkillRoute.catalog`: состав навыков Codex подтверждён. */
const codexCatalog: SkillCatalog = { provider: 'codex', skills: [], diagnostics: [], partial: false };

describe('сокращение родного списка скиллов вместе с навигатором', () => {
  it.each([['claude', 'planNew'], ['claude', 'planResume'], ['codex', 'planNew'], ['codex', 'planResume']] as const)(
    '%s %s при выключенном навигаторе: ни переменной, ни флага, ни выключения плагинов',
    async (provider, which) => {
      await claudeConfig([{}]);
      claudeSkillRoute.catalogReady = true;
      setEnv('PARLEY_SKILL_NAVIGATOR', '0');
      const { workId, sessionId } = await pending(provider);
      const session = { ...(await sessionOf(workId, sessionId)), providerSessionId: 'c0ffee00-1111-2222-3333-444455556666' };
      if (provider === 'claude') await claudeTranscript(session.providerSessionId);
      const plan = await (which === 'planNew' ? planNew : planResume)(project, workId, session);
      expect(plan.env).not.toHaveProperty('SLASH_COMMAND_TOOL_CHAR_BUDGET');
      expect(plan.env).not.toHaveProperty('PARLEY_SKILL_LIST_REDUCED');
      expect(plan.env).not.toHaveProperty('HARNAS_SKILL_LIST_REDUCED');
      expect(plan.args.join(' ')).not.toContain('skills.include_instructions');
      expect(plan.args.join(' ')).not.toContain('names only');
      expect(plan.args.join(' ')).not.toContain('find_skill');
      if (provider === 'claude') {
        const settings = await readFile(plan.args[plan.args.indexOf('--settings') + 1]!, 'utf8');
        expect(settings).toBe(workSettingsJson());
        const mcp = JSON.parse(await readFile(path.join(workPaths(project, workId).mcp, `${sessionId}.json`), 'utf8'));
        expect(mcp.mcpServers.parley.env).not.toHaveProperty('PARLEY_SKILL_LIST_REDUCED');
      } else {
        const server = parseTomlAssignment(plan.args.find((arg) => arg.startsWith('mcp_servers.parley='))!).value as { env: Record<string, string> };
        expect(server.env).not.toHaveProperty('PARLEY_SKILL_LIST_REDUCED');
      }
    },
  );

  it.each(['planNew', 'planResume'] as const)('Claude %s: у find_skill нет боевого каталога Claude — список полный, мод jev не трогаем, фразы об именах нет', async (which) => {
    await claudeConfig([{}]);
    claudeSkillRoute.catalogReady = false;
    setEnv('PARLEY_SKILL_NAVIGATOR', '1');
    const { workId, sessionId } = await pending('claude');
    const session = { ...(await sessionOf(workId, sessionId)), providerSessionId: 'c0ffee00-1111-2222-3333-444455556666' };
    await claudeTranscript(session.providerSessionId);
    const plan = await (which === 'planNew' ? planNew : planResume)(project, workId, session, { hookUrl: 'http://127.0.0.1:40001/hooks' });
    expect(plan.env).not.toHaveProperty('SLASH_COMMAND_TOOL_CHAR_BUDGET');
    expect(plan.env).not.toHaveProperty('PARLEY_SKILL_LIST_REDUCED');
    expect(plan.args.join(' ')).not.toContain('names only');
    const settings = JSON.parse(await readFile(plan.args[plan.args.indexOf('--settings') + 1]!, 'utf8'));
    expect(settings).not.toHaveProperty('enabledPlugins');
    expect(plan.warnings.join(' ')).toContain('full native skill list');
  });

  it.each(['planNew', 'planResume'] as const)('Claude %s: budget in the agent env only, jev absent — nothing disabled, hooks intact', async (which) => {
    await claudeConfig();
    claudeSkillRoute.catalogReady = true;
    setEnv('PARLEY_SKILL_NAVIGATOR', '1');
    const { workId, sessionId } = await pending('claude');
    const session = { ...(await sessionOf(workId, sessionId)), providerSessionId: 'c0ffee00-1111-2222-3333-444455556666' };
    await claudeTranscript(session.providerSessionId);
    const plan = await (which === 'planNew' ? planNew : planResume)(project, workId, session);
    expect(plan.env.SLASH_COMMAND_TOOL_CHAR_BUDGET).toBe('1');
    expect(plan.env.HARNAS_SKILL_LIST_REDUCED).toBe('1');
    // The budget is a launch env, not a setting: neither the settings file nor the MCP config carries it.
    const settingsText = await readFile(plan.args[plan.args.indexOf('--settings') + 1]!, 'utf8');
    expect(settingsText).not.toContain('SLASH_COMMAND_TOOL_CHAR_BUDGET');
    expect(JSON.parse(settingsText)).not.toHaveProperty('enabledPlugins');
    expect(settingsText).toBe(workSettingsJson());
    expect(plan.args.join(' ')).toContain('skill list shows names only');
    expect(plan.warnings.join(' ')).not.toContain('full native skill list');
  });

  it.each(['planNew', 'planResume'] as const)('Claude %s: installed jev is disabled by its exact id only in the session file', async (which) => {
    await claudeConfig([{}]);
    claudeSkillRoute.catalogReady = true;
    setEnv('PARLEY_SKILL_NAVIGATOR', '1');
    const { workId, sessionId } = await pending('claude');
    const session = { ...(await sessionOf(workId, sessionId)), providerSessionId: 'c0ffee00-1111-2222-3333-444455556666' };
    await claudeTranscript(session.providerSessionId);
    const plan = await (which === 'planNew' ? planNew : planResume)(project, workId, session, { hookUrl: 'http://127.0.0.1:40001/hooks' });
    const file = plan.args[plan.args.indexOf('--settings') + 1]!;
    expect(file).toBe(path.join(workPaths(project, workId).dir, 'settings', `${sessionId}.json`));
    const settings = JSON.parse(await readFile(file, 'utf8'));
    expect(settings.enabledPlugins).toEqual({ 'jev-skill-suggestion@skills-dir': false });
    // Everything else of the session file is as before: Parley hooks and statusLine are kept.
    delete settings.enabledPlugins;
    expect(settings).toEqual(JSON.parse(workSettingsJson({ hookUrl: 'http://127.0.0.1:40001/hooks' })));
    expect(plan.env.SLASH_COMMAND_TOOL_CHAR_BUDGET).toBe('1');
    expect(plan.env).not.toHaveProperty('CLAUDE_CODE_ENABLE_FUNCTION_HOOKS');
    // The legacy work file and the human's own Claude config stay untouched.
    expect(await exists(path.join(process.env.CLAUDE_CONFIG_DIR!, 'settings.json'))).toBe(false);
  });

  it('Claude: the id comes from the install place — a renamed folder keeps the manifest name, a foreign plugin is left alone', async () => {
    await claudeConfig([{ folder: 'my-copy' }, { name: 'other-plugin', folder: 'other' }]);
    claudeSkillRoute.catalogReady = true;
    setEnv('PARLEY_SKILL_NAVIGATOR', '1');
    const { workId, sessionId } = await pending('claude');
    const plan = await planNew(project, workId, await sessionOf(workId, sessionId));
    const settings = JSON.parse(await readFile(plan.args[plan.args.indexOf('--settings') + 1]!, 'utf8'));
    expect(settings.enabledPlugins).toEqual({ 'jev-skill-suggestion@skills-dir': false });
  });

  it('Claude: jev installed but the runner has no {settingsFile} — it cannot be disabled, so the list stays full', async () => {
    await claudeConfig([{}]);
    claudeSkillRoute.catalogReady = true;
    setEnv('PARLEY_SKILL_NAVIGATOR', '1');
    const { workId, sessionId } = await pending('claude');
    await writeFile(path.join(home, 'providers.json'), JSON.stringify({ claude: { args: ['--mcp-config', '{mcpConfig}', '--append-system-prompt', '{systemPrompt}'] } }));
    const plan = await planNew(project, workId, await sessionOf(workId, sessionId));
    expect(plan.args.join(' ')).toContain('find_skill');
    expect(plan.args.join(' ')).not.toContain('names only');
    expect(plan.env).not.toHaveProperty('SLASH_COMMAND_TOOL_CHAR_BUDGET');
    expect(plan.env).not.toHaveProperty('PARLEY_SKILL_LIST_REDUCED');
    expect(plan.warnings.join(' ')).toContain('full native skill list');
  });

  it('Claude: jev not installed and no {settingsFile} — nothing to disable, the list is reduced', async () => {
    await claudeConfig();
    claudeSkillRoute.catalogReady = true;
    setEnv('PARLEY_SKILL_NAVIGATOR', '1');
    const { workId, sessionId } = await pending('claude');
    await writeFile(path.join(home, 'providers.json'), JSON.stringify({ claude: { args: ['--mcp-config', '{mcpConfig}', '--append-system-prompt', '{systemPrompt}'] } }));
    const plan = await planNew(project, workId, await sessionOf(workId, sessionId));
    expect(plan.env.SLASH_COMMAND_TOOL_CHAR_BUDGET).toBe('1');
  });

  it('Claude: a role without a confirmed Skill route (native agent or native layer) keeps the full list', async () => {
    await claudeConfig();
    claudeSkillRoute.catalogReady = true;
    setEnv('PARLEY_SKILL_NAVIGATOR', '1');
    const { workId, sessionId } = await pending('claude');
    const session = await sessionOf(workId, sessionId);
    const layered = await planNew(project, workId, session, { layer: { nativeClaudeRole: true } });
    expect(layered.env).not.toHaveProperty('SLASH_COMMAND_TOOL_CHAR_BUDGET');
    expect(layered.args.join(' ')).not.toContain('names only');
    expect(layered.warnings.join(' ')).toContain('full native skill list');
    const mcp = JSON.parse(await readFile(path.join(workPaths(project, workId).mcp, `${sessionId}.json`), 'utf8'));
    expect(mcp.mcpServers.parley.env).not.toHaveProperty('PARLEY_SKILL_LIST_REDUCED');
  });

  it.each(['planNew', 'planResume'] as const)('Codex %s: -c skills.include_instructions=false through the template, names promised only now', async (which) => {
    setEnv('PARLEY_SKILL_NAVIGATOR', '1');
    // Состав навыков прочитан у самого Codex (`skills/list`): find_skill отдаёт ровно его, родной список можно убрать.
    const asked: Array<{ cwd: string; command?: string; configArgs?: readonly string[] }> = [];
    codexSkillRoute.catalog = async (options) => { asked.push(options); return codexCatalog; };
    const { workId, sessionId } = await pending('codex');
    const session = { ...(await sessionOf(workId, sessionId)), providerSessionId: 'native-thread' };
    const plan = await (which === 'planNew' ? planNew : planResume)(project, workId, session);
    expect(codexConfigValues(plan.args).filter((value) => value === SKILL_FLAG)).toHaveLength(1);
    expect(plan.args.indexOf(SKILL_FLAG)).toBeGreaterThan(0);
    expect(plan.args[plan.args.indexOf(SKILL_FLAG) - 1]).toBe('-c');
    expect(plan.env.PARLEY_SKILL_LIST_REDUCED).toBe('1');
    const server = parseTomlAssignment(plan.args.find((arg) => arg.startsWith('mcp_servers.parley='))!).value as { env: Record<string, string> };
    expect(server.env.PARLEY_SKILL_LIST_REDUCED).toBe('1');
    expect(server.env.HARNAS_SKILL_LIST_REDUCED).toBe('1');
    const layer = JSON.parse(plan.args.find((arg) => arg.startsWith('developer_instructions='))!.slice('developer_instructions='.length)) as string;
    expect(layer).toContain('no native skill list');
    // Лимит относится к общей вставке; блок восстановления Codex следует отдельно, как bridge.
    expect(layer.split('\n\n')[0]!.split('\n').length).toBeLessThanOrEqual(14);
    // The native context for find_skill is read without the flag: the names come from the full inventory.
    expect((await readNativeContext(project, workId, sessionId))?.configArgs).toEqual([]);
    expect(plan.warnings.join(' ')).not.toContain('full native skill list');
    expect(plan.diagnostics?.map((warning) => warning.code)).toEqual([]);
    // Каталог читается по бинарю и аргументам самого запуска, в рабочей папке сессии.
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ command: STUB, configArgs: [] });
    // Тот же каталог сохранён для MCP-сервера сессии, с ревизией этого запуска.
    const revision = (await readNativeContext(project, workId, sessionId))!.revision;
    expect(await readNativeSkillCatalog(project, workId, sessionId, revision)).toEqual(codexCatalog);
    expect(plan.env.PARLEY_NATIVE_CONTEXT_REVISION).toBe(revision);
  });

  it.each(['planNew', 'planResume'] as const)('Codex %s: плагинные и системные навыки в составе Codex не мешают — список убирается, без диагностики', async (which) => {
    setEnv('PARLEY_SKILL_NAVIGATOR', '1');
    const catalog: SkillCatalog = { ...codexCatalog, skills: [
      { provider: 'codex', documentKind: 'skill', name: 'plug:one', description: 'd', source: 'plugin', path: '/p/SKILL.md', modelAvailable: true, unavailableReason: null },
      { provider: 'codex', documentKind: 'skill', name: 'skill-installer', description: 'd', source: 'system', path: '/s/SKILL.md', modelAvailable: true, unavailableReason: null },
    ] };
    codexSkillRoute.catalog = async () => catalog;
    const { workId, sessionId } = await pending('codex');
    const session = { ...(await sessionOf(workId, sessionId)), providerSessionId: 'native-thread' };
    const plan = await (which === 'planNew' ? planNew : planResume)(project, workId, session);
    expect(codexConfigValues(plan.args)).toContain(SKILL_FLAG);
    expect(plan.env.PARLEY_SKILL_LIST_REDUCED).toBe('1');
    expect(plan.diagnostics?.map((warning) => warning.code)).toEqual([]);
    expect(plan.warnings.join(' ')).not.toContain('native skill list');
    // Плагинные и системные навыки сохранены в каталоге сессии вместе с остальными.
    const revision = (await readNativeContext(project, workId, sessionId))!.revision;
    expect(await readNativeSkillCatalog(project, workId, sessionId, revision)).toEqual(catalog);
  });

  it('Codex: каталог не прочитался (skills/list не ответил) — список остаётся, без диагностики, с общим предупреждением', async () => {
    setEnv('PARLEY_SKILL_NAVIGATOR', '1');
    codexSkillRoute.catalog = async () => null;
    const { workId, sessionId } = await pending('codex');
    const plan = await planNew(project, workId, await sessionOf(workId, sessionId));
    expect(plan.args.join(' ')).not.toContain('skills.include_instructions');
    expect(plan.env).not.toHaveProperty('PARLEY_SKILL_LIST_REDUCED');
    expect(plan.diagnostics?.map((warning) => warning.code)).toEqual([]);
    expect(plan.warnings.join(' ')).toContain('full native skill list');
    // Нечего сохранять: файла каталога нет.
    const revision = (await readNativeContext(project, workId, sessionId))!.revision;
    expect(await readNativeSkillCatalog(project, workId, sessionId, revision)).toBeNull();
  });

  it('Codex: каталог прочитан, но не сохранился — список остаётся, с общим предупреждением', async () => {
    setEnv('PARLEY_SKILL_NAVIGATOR', '1');
    const { workId, sessionId } = await pending('codex');
    // Место файла каталога занято папкой: запись упирается в `rename`, а дескриптор уже записан.
    codexSkillRoute.catalog = async () => {
      await mkdir(path.join(project, '.parley/local/native-context', workId, `${sessionId}.skills.json`));
      return codexCatalog;
    };
    const plan = await planNew(project, workId, await sessionOf(workId, sessionId));
    expect(plan.args.join(' ')).not.toContain('skills.include_instructions');
    expect(plan.env).not.toHaveProperty('PARLEY_SKILL_LIST_REDUCED');
    expect(plan.diagnostics?.map((warning) => warning.code)).toEqual([]);
    expect(plan.warnings.join(' ')).toContain('full native skill list');
    const revision = (await readNativeContext(project, workId, sessionId))!.revision;
    expect(await readNativeSkillCatalog(project, workId, sessionId, revision)).toBeNull();
    // Дескриптор подтверждён, и MCP-серверу остаётся прежнее живое чтение.
    expect((await readNativeContext(project, workId, sessionId))?.verified).toBe(true);
  });

  it('Codex: настоящее чтение каталога у заглушки, не знающей app-server, — непрочитано, список остаётся', async () => {
    setEnv('PARLEY_SKILL_NAVIGATOR', '1');
    const { workId, sessionId } = await pending('codex');
    const plan = await planNew(project, workId, await sessionOf(workId, sessionId));
    expect(plan.args.join(' ')).not.toContain('skills.include_instructions');
    expect(plan.warnings.join(' ')).toContain('full native skill list');
  }, 20_000);

  it('Codex: a custom runner without {skillCatalog} keeps the list full and gets provider-override-gap', async () => {
    setEnv('PARLEY_SKILL_NAVIGATOR', '1');
    const { workId, sessionId } = await pending('codex');
    // Same shape as the human's real override: own model and effort, {mcpConfig}, the prompt — no Parley placeholders besides it.
    await writeFile(path.join(home, 'providers.json'), JSON.stringify({ codex: {
      args: ['--model', 'm', '-c', '{mcpConfig}', '-c', '{developerInstructions}', '{prompt}'],
      resumeArgs: ['resume', '{providerSessionId}', '-c', '{mcpConfig}', '-c', '{developerInstructions}', '{prompt}'],
    } }));
    for (const planner of [planNew, planResume]) {
      const plan = await planner(project, workId, { ...(await sessionOf(workId, sessionId)), providerSessionId: 'native-thread' });
      expect(plan.args.join(' ')).not.toContain('skills.include_instructions');
      expect(plan.env).not.toHaveProperty('PARLEY_SKILL_LIST_REDUCED');
      // Свой шаблон без {skillCatalog} и без {trust}/{approvals}: два пробела, первым идёт каталог навыков.
      expect(plan.diagnostics?.map((warning) => warning.code)).toEqual(['provider-override-gap', 'provider-override-gap']);
      expect(plan.diagnostics?.[0]?.message).toContain('{skillCatalog}');
      expect(plan.diagnostics?.[1]?.message).toContain('{trust}/{approvals}');
      const layer = JSON.parse(plan.args.find((arg) => arg.startsWith('developer_instructions='))!.slice('developer_instructions='.length)) as string;
      expect(layer).toContain('find_skill — skills by task, if needed.');
      expect(layer).not.toContain('no native skill list');
    }
  });

  it('Codex: a runner the context cannot verify gets no flag and the generic warning', async () => {
    setEnv('PARLEY_SKILL_NAVIGATOR', '1');
    const { workId, sessionId } = await pending('codex');
    await writeFile(path.join(home, 'providers.json'), JSON.stringify({ codex: {
      args: ['--profile', 'mine', '-c', '{mcpConfig}', '-c', '{developerInstructions}', '-c', '{skillCatalog}', '{prompt}'],
    } }));
    const plan = await planNew(project, workId, await sessionOf(workId, sessionId));
    expect(plan.args.join(' ')).not.toContain('skills.include_instructions');
    // Про каталог навыков жаловаться нечего ({skillCatalog} в шаблоне есть); остался только пробел {trust}/{approvals}.
    expect(plan.diagnostics?.map((warning) => warning.message)).toEqual([expect.stringContaining('{trust}/{approvals}')]);
    expect(plan.warnings.join(' ')).toContain('full native skill list');
  });

  it('Codex without {mcpConfig} has no find_skill, so its list is not reduced', async () => {
    setEnv('PARLEY_SKILL_NAVIGATOR', '1');
    const { workId, sessionId } = await pending('codex');
    await writeFile(path.join(home, 'providers.json'), JSON.stringify({ codex: {
      args: ['-c', '{developerInstructions}', '-c', '{skillCatalog}', '{prompt}'],
    } }));
    const plan = await planNew(project, workId, await sessionOf(workId, sessionId));
    expect(plan.args.join(' ')).not.toContain('skills.include_instructions');
  });
});

describe('навигатор включён по умолчанию', () => {
  it.each(['claude', 'codex', 'glm'])('%s: без явного включения запуск несёт навигатор, PARLEY_SKILL_NAVIGATOR=0 его выключает', async (provider) => {
    codexSkillRoute.catalog = async () => codexCatalog;
    await claudeConfig();
    // GLM читает настоящий `~/.claude` хозяина: подменяем дом, чтобы там не оказалось мода jev.
    setEnv('HOME', path.join(home, 'empty-home'));
    setEnv('PARLEY_SKILL_NAVIGATOR', undefined);
    const { workId, sessionId } = await pending(provider);
    const on = await planNew(project, workId, await sessionOf(workId, sessionId));
    expect(on.env.PARLEY_SKILL_NAVIGATOR).toBe('1');
    expect(on.args.join(' ')).toContain('find_skill');
    setEnv('PARLEY_SKILL_NAVIGATOR', '0');
    const off = await planNew(project, workId, await sessionOf(workId, sessionId));
    expect(off.env.PARLEY_SKILL_NAVIGATOR).toBe('0');
    expect(off.args.join(' ')).not.toContain('find_skill');
    expect(off.args.join(' ')).not.toContain('skills.include_instructions');
    expect(off.env).not.toHaveProperty('SLASH_COMMAND_TOOL_CHAR_BUDGET');
  });

  it('настройка skillNavigator=false в config.json выключает навигатор, если переменных нет', async () => {
    setEnv('PARLEY_SKILL_NAVIGATOR', undefined);
    await writeFile(path.join(home, 'config.json'), JSON.stringify({ skillNavigator: false }));
    const { workId, sessionId } = await pending('claude');
    const plan = await planNew(project, workId, await sessionOf(workId, sessionId));
    expect(plan.env.PARLEY_SKILL_NAVIGATOR).toBe('0');
    expect(plan.args.join(' ')).not.toContain('find_skill');
  });
});

const exists = async (file: string): Promise<boolean> => stat(file).then(() => true, () => false);

describe('fresh canonical project memory on session assembly', () => {
  const codexLayer = (args: string[]): string => {
    const arg = args.find((value) => value.startsWith('developer_instructions='));
    if (arg === undefined) throw new Error('developer layer missing');
    return JSON.parse(arg.slice('developer_instructions='.length)) as string;
  };
  it('new/launch/resume read main project facts last, not the participant worktree copy or details', async () => {
    const { workId, sessionId } = await pending('codex'); const session = await sessionOf(workId, sessionId);
    const cwd = path.join(project, 'memory-branch');
    session.worktree = await sessionWorktree(workId, sessionId, cwd);
    await mkdir(path.join(cwd, '.parley'));
    await writeFile(path.join(cwd, '.parley', 'memory.md'), '## Facts\n- BRANCH PRIVATE <!-- m-999 -->\n');
    await writeFile(path.join(project, '.parley', 'memory.md'), '## Facts\n- Main old <!-- m-001 · human -->\n  PRIVATE DETAIL\n');
    const first = codexLayer((await planNew(project, workId, session)).args);
    expect(first).toContain('Main old'); expect(first).not.toContain('PRIVATE');
    await writeFile(path.join(project, '.parley', 'memory.md'), '## Facts\n- Main current <!-- m-001 · human -->\n');
    for (const plan of [await planLaunch(project, workId, session), await planResume(project, workId, { ...session, providerSessionId: 'memory-thread' })]) {
      const layer = codexLayer(plan.args); expect(plan.cwd).toBe(cwd); expect(layer).toContain('Main current'); expect(layer).not.toContain('Main old');
      expect(layer.endsWith('Main current')).toBe(true); expect(layer).not.toContain('BRANCH PRIVATE');
    }
  });
  it('missing memory is quiet, conflict memory is omitted with fixed diagnostic, oversized phrases are marked', async () => {
    const { workId, sessionId } = await pending('codex'); const session = await sessionOf(workId, sessionId);
    const empty = await planLaunch(project, workId, session); expect(empty.diagnostics?.some(row => row.code === 'memory-unreadable')).toBe(false);
    await writeFile(path.join(project, '.parley', 'memory.md'), '## Facts\n<<<<<<< PRIVATE CONFLICT\n');
    const unsafe = await planResume(project, workId, { ...session, providerSessionId: 'memory-thread' });
    expect(unsafe.diagnostics?.filter(row => row.code === 'memory-unreadable')).toHaveLength(1); expect(codexLayer(unsafe.args)).not.toContain('PRIVATE CONFLICT');
    expect(unsafe.diagnostics?.find(row => row.code === 'memory-unreadable')?.message).toContain('memory-merge-conflict');
    await writeFile(path.join(project, '.parley', 'memory.md'), '## Facts\n' + Array.from({ length: 50 }, (_, n) => `- ${'界'.repeat(200)} ${n} <!-- m-${String(n + 1).padStart(3, '0')} -->\n`).join(''));
    const large = await planLaunch(project, workId, session); expect(large.diagnostics?.filter(row => row.code === 'memory-truncated')).toHaveLength(1);
    expect(codexLayer(large.args)).toContain('[Project memory is cut at 12 KiB');
  });
  it('names the unverified Git context instead of blaming memory.md', async () => {
    const { workId, sessionId } = await pending('codex'); const session = await sessionOf(workId, sessionId);
    // A `.git` folder with an empty HEAD is a repository look-alike that Git rejects: the project context cannot be verified.
    await mkdir(path.join(project, '.git')); await writeFile(path.join(project, '.git', 'HEAD'), '');
    const plan = await planLaunch(project, workId, session);
    expect(plan.diagnostics?.filter(row => row.code === 'project-context-unavailable')).toHaveLength(1);
    expect(plan.diagnostics?.find(row => row.code === 'project-context-unavailable')?.message).toContain('git-context-unverified');
    expect(plan.diagnostics?.some(row => row.code === 'memory-unreadable')).toBe(false);
  });
});

describe('ограниченный стартовый контекст (P34)', () => {
  const codexLayer = (args: string[]): string => {
    const arg = args.find((value) => value.startsWith('developer_instructions='));
    if (arg === undefined) throw new Error('developer layer missing');
    return JSON.parse(arg.slice('developer_instructions='.length)) as string;
  };
  const count = (text: string, part: string): number => text.split(part).length - 1;

  it('цель стоит один раз: в брифе, который уходит тем же запуском, а не ещё и во вставке', async () => {
    const { workId, sessionId } = await pending('codex');
    const session = await sessionOf(workId, sessionId);
    // Обычная сессия: бриф первым сообщением, во вставке цели нет.
    const launch = await planLaunch(project, workId, session);
    expect(codexLayer(launch.args)).not.toContain('логин по e-mail');
    expect(launch.args.at(-1)).toContain('Goal: логин по e-mail');

    // Тихий ребёнок: бриф в слое, цель в нём одна.
    const { session: child } = await historicalChild(project, workId, sessionId);
    child.provider = 'codex';
    expect(count(codexLayer((await planLaunch(project, workId, child)).args), 'логин по e-mail')).toBe(1);

    // Быстрая сессия без брифа: цель только во вставке, иначе её нет нигде.
    const quick = await createNewSession(project, workId);
    quick.session.provider = 'codex';
    expect(count(codexLayer((await planNew(project, workId, quick.session)).args), 'логин по e-mail')).toBe(1);
  });

  it('разные id сессий не меняют стабильную политику в начале слоя', async () => {
    const { workId, sessionId } = await pending('codex');
    const { session: child } = await historicalChild(project, workId, sessionId);
    child.provider = 'codex';
    const first = codexLayer((await planLaunch(project, workId, await sessionOf(workId, sessionId))).args);
    const second = codexLayer((await planLaunch(project, workId, child)).args);
    const stable = (text: string): string => text.split('\n').slice(0, 13).join('\n');
    expect(stable(first)).toBe(stable(second));
    expect(stable(first)).not.toContain('your session is');
    expect(first.split('\n')[13]).toContain(`your session is ${sessionId}`);
    expect(second.split('\n')[13]).toContain(`your session is ${child.id}`);
  });

  it('цель в 100 тыс. знаков не раздувает ни вставку, ни бриф: ссылка, размер и хеш', async () => {
    const created = await createWork(project, { title: 'Авторизация', goal: 'ж'.repeat(100_000) });
    const workId = created.work.id;
    const sessionId = await createPendingSession(project, workId, { provider: 'codex', label: 'тесты', task: 'прогнать' });
    const { session: child } = await historicalChild(project, workId, sessionId);
    child.provider = 'codex';
    const launch = await planLaunch(project, workId, await sessionOf(workId, sessionId));
    const quiet = await planLaunch(project, workId, child);
    for (const text of [launch.args.at(-1) ?? '', codexLayer(quiet.args)]) {
      expect(text).toContain('goal is 200000 bytes');
      expect(text).not.toContain('жжжж');
    }
    expect(Buffer.byteLength(codexLayer(quiet.args), 'utf8')).toBeLessThan(40_000);
  });

  it('возобновление: бриф не менялся — указатель на письма уходит как был, без нового подбора скилла', async () => {
    const { workId, sessionId } = await pending('codex');
    const session = { ...(await sessionOf(workId, sessionId)), providerSessionId: 'codex-thread' };
    const plan = await planResume(project, workId, session, { prompt: 'INBOX POINTER' });
    expect(plan.args.at(-1)).toBe('INBOX POINTER');
    expect(plan.args.at(-1)).not.toContain('find_skill');
    expect(plan.args.join(' ')).not.toContain('Your brief changed');
  });

  it('возобновление: задача изменилась — одна строка о новой ревизии перед указателем, файл обновлён, второй подъём тих', async () => {
    const { workId, sessionId } = await pending('codex');
    const file = path.join(workPaths(project, workId).briefs, `${sessionId}.md`);
    const before = await readFile(file, 'utf8');
    await updateMap(project, workId, (map) => { map.sessions[0]!.task = 'новая задача'; });
    const session = { ...(await sessionOf(workId, sessionId)), providerSessionId: 'codex-thread' };

    const first = await planResume(project, workId, session, { prompt: 'INBOX POINTER' });
    const prompt = first.args.at(-1) ?? '';
    expect(prompt).toMatch(/^Your brief changed \(revision [0-9a-f]{12} is outdated\)[^\n]*get_map[^\n]*\n\nINBOX POINTER$/);
    // Уведомление называет изменившийся раздел (спека 2026-12-11, Р4).
    expect(prompt).toContain('is outdated): Task changed. Call get_map for the current state before continuing.');
    expect(prompt).not.toContain('новая задача');
    expect(await readFile(file, 'utf8')).toContain('новая задача');
    expect(await readFile(file, 'utf8')).not.toBe(before);

    expect((await planResume(project, workId, session, { prompt: 'INBOX POINTER' })).args.at(-1)).toBe('INBOX POINTER');
  });

  it('тихая сессия при возобновлении получает свежий бриф в слое, а не отдельную строку', async () => {
    const { workId, sessionId } = await pending('codex');
    await updateMap(project, workId, (map) => { map.sessions[0]!.summary = 'OLD SUMMARY'; });
    const { session: child } = await historicalChild(project, workId, sessionId);
    child.provider = 'codex';
    await updateMap(project, workId, (map) => { map.sessions[0]!.summary = 'NEW SUMMARY'; });
    const plan = await planResume(project, workId, { ...child, providerSessionId: 'codex-thread' });
    expect(codexLayer(plan.args)).toContain('NEW SUMMARY');
    expect(codexLayer(plan.args)).not.toContain('OLD SUMMARY');
    expect(plan.args.join(' ')).not.toContain('Your brief changed');
  });

  it('разросшийся руками бриф — отказ запуска, а не обрезание', async () => {
    const { workId, sessionId } = await pending('codex');
    const file = path.join(workPaths(project, workId).briefs, `${sessionId}.md`);
    await writeFile(file, `${await readFile(file, 'utf8')}${'я'.repeat(40_000)}`, 'utf8');
    await expect(planLaunch(project, workId, await sessionOf(workId, sessionId))).rejects.toThrow(/context-budget-exceeded/);
  });
});

describe('GLM launch plans', () => {
  it('uses separate settings, nonsensitive routing and no channels', async () => {
    const { workId, sessionId } = await pending('glm');
    const plan = await planLaunch(project, workId, await sessionOf(workId, sessionId), {
      channel: true,
      hookUrl: 'http://127.0.0.1:53123/hooks',
      model: 'glm-5.3-flash[1m]',
    });
    expect(plan.command).toBe('claude');
    expect(plan.args).toContain('--session-id');
    expect(plan.args).toContain('--mcp-config');
    expect(plan.args).not.toContain('--dangerously-load-development-channels');
    expect(plan.warnings).toEqual([]);
    expect(plan.env).toMatchObject({
      ANTHROPIC_BASE_URL: 'https://api.z.ai/api/anthropic',
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'glm-5.3[1m]',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'glm-5.3[1m]',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'glm-5.3-flash[1m]',
    });
    expect(plan.env).not.toHaveProperty('ANTHROPIC_AUTH_TOKEN');
    const file = plan.args[plan.args.indexOf('--settings') + 1]!;
    expect(path.basename(file)).toBe('settings-glm.json');
    expect(JSON.parse(await readFile(file, 'utf8'))).toMatchObject({ model: 'glm-5.3-flash[1m]' });
    await expect(stat(workPaths(project, workId).settings)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it.each([undefined, 'glm-5.3-flash[1m]'])(
    'native resume starts with configured model %s',
    async (model) => {
      const { workId, sessionId } = await pending('glm');
      const session = await sessionOf(workId, sessionId);
      session.providerSessionId = 'glm-conversation';
      if (model !== undefined) session.model = model;
      const dir = path.join(logs, 'project');
      await mkdir(dir, { recursive: true });
      // A prior Chat /model choice does not replace the configured Parley launch model.
      await writeFile(
        path.join(dir, 'glm-conversation.jsonl'),
        JSON.stringify({ type: 'assistant', message: { model: 'glm-5.3-flash[1m]' } }),
      );
      const plan = await planResume(project, workId, session);
      expect(plan.args.slice(0, 2)).toEqual(['--resume', 'glm-conversation']);
      expect(plan.args[plan.args.indexOf('--model') + 1]).toBe(model ?? 'glm-5.3[1m]');
      const settings = JSON.parse(
        await readFile(plan.args[plan.args.indexOf('--settings') + 1]!, 'utf8'),
      );
      expect(settings.model).toBe(model ?? 'glm-5.3[1m]');
    },
  );

  it('GLM: resume несёт записанный effort сразу за моделью; без записи пара --effort выпадает', async () => {
    const { workId, sessionId } = await pending('glm');
    const session = await sessionOf(workId, sessionId);
    session.providerSessionId = 'glm-conversation';
    const dir = path.join(logs, 'project');
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'glm-conversation.jsonl'), '{"type":"user"}\n');

    expect((await planResume(project, workId, session)).args).not.toContain('--effort');

    session.effort = 'max';
    const plan = await planResume(project, workId, session);
    expect(plan.args.slice(0, 2)).toEqual(['--resume', 'glm-conversation']);
    expect(plan.args[plan.args.indexOf('--effort') + 1]).toBe('max');
    expect(plan.args.indexOf('--effort')).toBe(plan.args.indexOf('--model') + 2);
  });

  it('missing GLM transcript starts again with the assigned id', async () => {
    const { workId, sessionId } = await pending('glm');
    const session = await sessionOf(workId, sessionId);
    session.providerSessionId = 'glm-conversation';
    const plan = await planResume(project, workId, session);
    expect(plan.args).not.toContain('--resume');
    expect(plan.args[plan.args.indexOf('--session-id') + 1]).toBe('glm-conversation');
    expect(plan.providerSessionId).toBe('glm-conversation');
  });
});

describe('lean-режим в плане запуска', () => {
  const hookUrl = 'http://127.0.0.1:40001/hooks';
  /** Сессия с признаком lean в записи: так его видит `plan` (решение принимает хост при создании). */
  async function sessionWith(provider: string, lean: boolean) {
    const { workId, sessionId } = await pending(provider);
    const session = await sessionOf(workId, sessionId);
    if (lean) session.lean = true;
    return { workId, sessionId, session };
  }
  /** Настройки Claude Code: пользователь с двумя плагинами, проект с локальным третьим. */
  async function userPlugins(): Promise<void> {
    const configDir = await claudeConfig();
    await writeFile(path.join(configDir, 'settings.json'), JSON.stringify({ enabledPlugins: { 'superpowers@official': true, 'omc@market': false } }));
    await mkdir(path.join(project, '.claude'), { recursive: true });
    await writeFile(path.join(project, '.claude', 'settings.local.json'), JSON.stringify({ enabledPlugins: { 'local@dir': true } }));
  }
  const settingsOf = async (args: string[]) => JSON.parse(await readFile(args[args.indexOf('--settings') + 1]!, 'utf8'));
  /** Значение `--append-system-prompt` (гид Parley): lean его не трогает; нет флага — пустая строка. */
  const appended = (args: string[]): string => {
    const at = args.indexOf('--append-system-prompt');
    return at === -1 ? '' : (args[at + 1] ?? '');
  };
  const CODEX_TOML = ['[mcp_servers.chrome-devtools]', 'command = "npx"', '', '[mcp_servers.parley]', 'command = "x"', '', '[mcp_servers.nx-mcp]', 'url = "http://localhost:1/mcp"'].join('\n');
  async function codexHome(toml: string | null): Promise<void> {
    const dir = path.join(home, 'codex-home');
    await mkdir(dir, { recursive: true });
    if (toml === null) await rm(path.join(dir, 'config.toml'), { force: true });
    else await writeFile(path.join(dir, 'config.toml'), toml);
    setEnv('CODEX_HOME', dir);
  }

  it('Claude lean: --strict-mcp-config сразу за --settings, автопамять выключена рядом с бюджетом навигатора, плагины выключены в файле сессии', async () => {
    await userPlugins();
    setEnv('PARLEY_SKILL_NAVIGATOR', '1');
    const { workId, sessionId, session } = await sessionWith('claude', true);
    const plan = await planLaunch(project, workId, session, { hookUrl });
    const at = plan.args.indexOf('--settings');
    expect(plan.args[at + 2]).toBe('--strict-mcp-config');
    expect(plan.args.filter(arg => arg === '--strict-mcp-config')).toHaveLength(1);
    expect(plan.args).toContain('--mcp-config');
    expect(plan.args).not.toContain('--disable-slash-commands');
    expect(plan.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe('1');
    expect(plan.env.SLASH_COMMAND_TOOL_CHAR_BUDGET).toBe('1');
    // Своё Parley lean не отключает: вставка гида остаётся.
    expect(appended(plan.args)).toContain('Your workspace is');
    // Файл — свой у сессии: в общем файле работы список плагинов лёг бы и на сессии без lean.
    expect(plan.args[at + 1]).toBe(path.join(workPaths(project, workId).dir, 'settings', `${sessionId}.json`));
    const settings = await settingsOf(plan.args);
    expect(settings.enabledPlugins).toEqual({ 'local@dir': false, 'omc@market': false, 'superpowers@official': false });
    expect(settings).not.toHaveProperty('disableAllHooks');
    // Хуки Parley и строка статуса — как у обычной сессии.
    expect({ ...settings, enabledPlugins: undefined }).toEqual({ ...JSON.parse(workSettingsJson({ hookUrl })), enabledPlugins: undefined });
  });

  it('Claude lean при выключенном навигаторе: бюджета скиллов нет, остальные следы lean на месте, общий файл работы не тронут', async () => {
    await userPlugins();
    const { workId, sessionId, session } = await sessionWith('claude', true);
    const plan = await planNew(project, workId, session);
    expect(plan.args).toContain('--strict-mcp-config');
    expect(plan.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe('1');
    expect(plan.env).not.toHaveProperty('SLASH_COMMAND_TOOL_CHAR_BUDGET');
    expect(plan.args[plan.args.indexOf('--settings') + 1]).toBe(path.join(workPaths(project, workId).dir, 'settings', `${sessionId}.json`));
    await expect(stat(workPaths(project, workId).settings)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('Claude без lean: ни флага, ни переменной, ни enabledPlugins — файл настроек прежний', async () => {
    await userPlugins();
    setEnv('PARLEY_SKILL_NAVIGATOR', '1');
    for (const lean of [false, undefined]) {
      const { workId, session } = await sessionWith('claude', false);
      if (lean === false) session.lean = false;
      const plan = await planLaunch(project, workId, session, { hookUrl });
      expect(plan.args).not.toContain('--strict-mcp-config');
      expect(plan.env).not.toHaveProperty('CLAUDE_CODE_DISABLE_AUTO_MEMORY');
      expect(await readFile(plan.args[plan.args.indexOf('--settings') + 1]!, 'utf8')).toBe(workSettingsJson({ hookUrl }));
    }
  });

  it('Claude lean без пользовательских файлов настроек: флаг и переменная есть, поля enabledPlugins в файле нет', async () => {
    await claudeConfig();
    const { workId, session } = await sessionWith('claude', true);
    const plan = await planLaunch(project, workId, session, { hookUrl });
    expect(plan.args).toContain('--strict-mcp-config');
    expect(plan.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe('1');
    expect(await settingsOf(plan.args)).not.toHaveProperty('enabledPlugins');
  });

  it('Claude lean вместе с модом jev: его id и плагины пользователя выключаются одним списком без повторов', async () => {
    const configDir = await claudeConfig([{}]);
    await writeFile(path.join(configDir, 'settings.json'), JSON.stringify({ enabledPlugins: { 'jev-skill-suggestion@skills-dir': true, 'superpowers@official': true } }));
    setEnv('PARLEY_SKILL_NAVIGATOR', '1');
    const { workId, session } = await sessionWith('claude', true);
    const plan = await planLaunch(project, workId, session, { hookUrl });
    expect((await settingsOf(plan.args)).enabledPlugins).toEqual({ 'jev-skill-suggestion@skills-dir': false, 'superpowers@official': false });
  });

  it('Claude lean: resume даёт те же флаги, ту же переменную и тот же список плагинов, что запуск', async () => {
    await userPlugins();
    setEnv('PARLEY_SKILL_NAVIGATOR', '1');
    const { workId, session } = await sessionWith('claude', true);
    const launch = await planLaunch(project, workId, session, { hookUrl });
    session.providerSessionId = 'c0ffee00-1111-2222-3333-444455556666';
    await claudeTranscript(session.providerSessionId);
    const resume = await planResume(project, workId, session, { hookUrl });
    expect(resume.args[0]).toBe('--resume');
    expect(resume.args[resume.args.indexOf('--settings') + 2]).toBe('--strict-mcp-config');
    expect(resume.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe('1');
    expect(appended(launch.args)).toContain('Your workspace is');
    expect(appended(resume.args)).toContain('Your workspace is');
    expect((await settingsOf(resume.args)).enabledPlugins).toEqual((await settingsOf(launch.args)).enabledPlugins);
  });

  it('Claude lean: шаблон без MCP не получает --strict-mcp-config (иначе у сессии не осталось бы ни одного сервера)', async () => {
    await claudeConfig();
    const { workId, session } = await sessionWith('claude', true);
    await writeFile(path.join(home, 'providers.json'), JSON.stringify({ claude: { args: ['--settings', '{settingsFile}', '{leanFlags}', '{prompt}'] } }));
    const plan = await planNew(project, workId, session);
    expect(plan.args).not.toContain('--strict-mcp-config');
  });

  it('lean при шаблоне раннера без {leanFlags}: флаги не доходят, диагностика provider-override-gap у Claude и Codex; без lean или со шаблоном по умолчанию её нет', async () => {
    await claudeConfig();
    await codexHome(CODEX_TOML);
    const overrides = {
      claude: { args: ['--mcp-config', '{mcpConfig}', '--settings', '{settingsFile}', '--append-system-prompt', '{systemPrompt}', '{prompt}'] },
      codex: { args: ['-c', '{mcpConfig}', '-c', '{developerInstructions}', '{prompt}'] },
    };
    // Только пробел {leanFlags}: свой шаблон Codex без {trust}/{approvals} получает ещё и свою диагностику.
    const gap = (plan: { diagnostics?: Array<{ code: string; message: string }> }) => plan.diagnostics?.filter(warning => warning.code === 'provider-override-gap' && warning.message.includes('{leanFlags}')) ?? [];
    for (const provider of ['claude', 'codex'] as const) {
      const lean = await sessionWith(provider, true);
      const notLean = await sessionWith(provider, false);
      // Шаблон по умолчанию несёт {leanFlags}: диагностики нет.
      expect(gap(await planNew(project, lean.workId, lean.session))).toEqual([]);
      await writeFile(path.join(home, 'providers.json'), JSON.stringify({ [provider]: overrides[provider] }));
      const plan = await planNew(project, lean.workId, lean.session);
      expect(gap(plan)).toHaveLength(1);
      expect(gap(plan)[0]?.message).toContain('{leanFlags}');
      expect(plan.warnings.join(' ')).toContain('{leanFlags}');
      expect(plan.args).not.toContain('--strict-mcp-config');
      expect(plan.args.join(' ')).not.toContain('.enabled=false');
      // Без lean шаблон без {leanFlags} в порядке: жаловаться не на что.
      expect(gap(await planNew(project, notLean.workId, notLean.session))).toEqual([]);
      await rm(path.join(home, 'providers.json'), { force: true });
    }
  });

  it('GLM lean: тот же флаг, переменная автопамяти рядом с окружением маршрутизации, плагины берутся из ~/.claude', async () => {
    const fakeHome = path.join(home, 'user-home');
    await mkdir(path.join(fakeHome, '.claude'), { recursive: true });
    await writeFile(path.join(fakeHome, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: { 'superpowers@official': true } }));
    setEnv('HOME', fakeHome);
    setEnv('CLAUDE_CONFIG_DIR', undefined);
    const { workId, session } = await sessionWith('glm', true);
    const plan = await planLaunch(project, workId, session, { hookUrl });
    expect(plan.args[plan.args.indexOf('--settings') + 2]).toBe('--strict-mcp-config');
    expect(plan.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe('1');
    expect(plan.env.ANTHROPIC_BASE_URL).toBe('https://api.z.ai/api/anthropic');
    expect((await settingsOf(plan.args)).enabledPlugins).toEqual({ 'superpowers@official': false });
    // Вставка гида остаётся и при запуске, и при resume.
    expect(appended(plan.args)).toContain('Your workspace is');
    session.providerSessionId = 'c0ffee00-1111-2222-3333-444455556666';
    await claudeTranscript(session.providerSessionId);
    const resume = await planResume(project, workId, session, { hookUrl });
    expect(resume.args[0]).toBe('--resume');
    expect(appended(resume.args)).toContain('Your workspace is');
  });

  it('Codex lean: пара -c mcp_servers.<id>.enabled=false на каждый чужой сервер, ни одной для parley, плюс features.apps/plugins=false; запуск и resume одинаково', async () => {
    await codexHome(CODEX_TOML);
    const { workId, session } = await sessionWith('codex', true);
    const launch = await planLaunch(project, workId, session);
    session.providerSessionId = 'codex-thread';
    const resume = await planResume(project, workId, session);
    for (const plan of [launch, resume]) {
      const pairs = plan.args.flatMap((arg, i) => (/^(?:mcp_servers\..+\.enabled|features\..+)=false$/.test(arg) ? [[plan.args[i - 1], arg]] : []));
      expect(pairs).toEqual([
        ['-c', 'mcp_servers.chrome-devtools.enabled=false'],
        ['-c', 'mcp_servers.nx-mcp.enabled=false'],
        ['-c', 'features.apps=false'],
        ['-c', 'features.plugins=false'],
      ]);
      expect(plan.args.some(arg => arg.startsWith('mcp_servers.parley='))).toBe(true);
      expect(plan.args.join(' ')).not.toContain('mcp_servers.parley.enabled');
      // Слой сессии Parley (`-c developer_instructions=…`) lean не отключает.
      const layerAt = plan.args.findIndex(arg => arg.startsWith('developer_instructions='));
      expect(layerAt).toBeGreaterThan(0);
      expect(plan.args[layerAt - 1]).toBe('-c');
      expect(JSON.parse(plan.args[layerAt]!.slice('developer_instructions='.length)) as string).not.toBe('');
      expect(plan.env).not.toHaveProperty('CLAUDE_CODE_DISABLE_AUTO_MEMORY');
      expect(plan.args).not.toContain('--strict-mcp-config');
    }
  });

  it('Codex без lean: ни enabled=false, ни features.*=false; lean без config.toml всё равно получает обе пары features.*', async () => {
    await codexHome(CODEX_TOML);
    const notLean = await sessionWith('codex', false);
    const plainArgs = (await planLaunch(project, notLean.workId, notLean.session)).args.join(' ');
    expect(plainArgs).not.toContain('.enabled=false');
    expect(plainArgs).not.toContain('features.apps=false');
    expect(plainArgs).not.toContain('features.plugins=false');
    await codexHome(null);
    const lean = await sessionWith('codex', true);
    for (const plan of [await planLaunch(project, lean.workId, lean.session), await planResume(project, lean.workId, lean.session)]) {
      const pairs = plan.args.flatMap((arg, i) => (/^features\..+=false$/.test(arg) ? [[plan.args[i - 1], arg]] : []));
      expect(pairs).toEqual([['-c', 'features.apps=false'], ['-c', 'features.plugins=false']]);
    }
  });

  interface LeanContractRow {
    /** Явная пометка, когда снятие чужих серверов выполняет хост, а не ядро. */
    host?: string;
    options?: LaunchOptions;
    lean: (plan: LaunchPlan) => Promise<void> | void;
    plain?: (plan: LaunchPlan) => Promise<void> | void;
  }
  const qwenMcp = async (plan: LaunchPlan): Promise<Record<string, unknown>> =>
    JSON.parse(await readFile(plan.env[QWEN_SYSTEM_SETTINGS_ENV]!, 'utf8')).mcp ?? {};
  const opencodeMcp = (plan: LaunchPlan): Record<string, unknown> =>
    JSON.parse(plan.opencodeServer!.env[OPENCODE_CONFIG_ENV]!).mcp;
  const claudeLean = (plan: LaunchPlan): void => {
    expect(plan.args).toContain('--strict-mcp-config');
    expect(plan.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe('1');
  };
  const claudePlain = (plan: LaunchPlan): void => {
    expect(plan.args).not.toContain('--strict-mcp-config');
    expect(plan.env).not.toHaveProperty('CLAUDE_CODE_DISABLE_AUTO_MEMORY');
  };
  /** Таблица «провайдер → как проверить lean»: новый встроенный провайдер без строки здесь роняет тест. */
  const LEAN_CONTRACT: Record<string, LeanContractRow> = {
    claude: { lean: claudeLean, plain: claudePlain },
    glm: { lean: claudeLean, plain: claudePlain },
    codex: {
      lean: (plan) => {
        expect(plan.args).toContain('features.apps=false');
        expect(plan.args).toContain('features.plugins=false');
      },
      plain: (plan) => {
        expect(plan.args).not.toContain('features.apps=false');
        expect(plan.args).not.toContain('features.plugins=false');
      },
    },
    qwen: {
      lean: async (plan) => expect(await qwenMcp(plan)).toMatchObject({ allowed: ['parley'] }),
      plain: async (plan) => expect(await qwenMcp(plan)).not.toHaveProperty('allowed'),
    },
    opencode: {
      options: { leanMcpServers: ['demo'] },
      lean: (plan) => expect(opencodeMcp(plan)['demo']).toEqual({ type: 'local', command: ['parley-lean-disabled'], enabled: false }),
      plain: (plan) => expect(opencodeMcp(plan)).not.toHaveProperty('demo'),
    },
    kimi: {
      host: 'lean выполняет хост: KIMI_CODE_HOME с mcp.json только для parley; ядро передаёт лишь регистрацию parley',
      lean: (plan) => {
        expect(plan.kimiNative?.mcpEnv.PARLEY_SESSION_ID).toBeDefined();
        expect(plan.args).not.toContain('--mcp-config');
      },
    },
    grok: {
      host: 'lean выполняет хост: GROK_CURSOR_MCPS_ENABLED=0 и предупреждение о серверах из config.toml',
      options: { grokAcp: true },
      lean: (plan) => expect(plan.grokAcp?.mcpServers.map((server) => server.name)).toEqual(['parley']),
    },
  };

  it('контракт lean покрывает ровно всех встроенных провайдеров; запуск и resume дают одинаковый результат', async () => {
    expect(Object.keys(LEAN_CONTRACT).sort()).toEqual(Object.keys(PROVIDERS).sort());
    setEnv('HOME', home);
    await claudeConfig();
    await codexHome(CODEX_TOML);
    setEnv('QWEN_CODE_SYSTEM_SETTINGS_PATH', path.join(home, 'qwen-system.json'));
    setEnv('QWEN_HOME', path.join(home, 'qwen-home'));

    for (const [provider, row] of Object.entries(LEAN_CONTRACT)) {
      const lean = await sessionWith(provider, true);
      const plain = await sessionWith(provider, false);
      const resumedLean = { ...lean.session, providerSessionId: 'native-conversation-id' };
      const resumedPlain = { ...plain.session, providerSessionId: 'native-conversation-id' };
      for (const plan of [
        await planLaunch(project, lean.workId, lean.session, row.options),
        await planResume(project, lean.workId, resumedLean, row.options),
      ]) {
        await row.lean(plan);
      }
      if (row.plain !== undefined) {
        await row.plain(await planLaunch(project, plain.workId, plain.session, row.options));
        await row.plain(await planResume(project, plain.workId, resumedPlain, row.options));
      }
    }
  });
});

describe('канал агента к браузеру в запуске (спека браузера 3.7; этап B2)', () => {
  const agent = { url: 'http://127.0.0.1:4321/agent/browser', token: 'ab'.repeat(32) };
  const mcpEnvOf = async (args: string[]): Promise<Record<string, string>> => {
    const file = args[args.indexOf('--mcp-config') + 1] as string;
    return (JSON.parse(await readFile(file, 'utf8')) as { mcpServers: { parley: { env: Record<string, string> } } }).mcpServers.parley.env;
  };

  it('адрес и токен — в env сервера parley у claude (файл 0600) и codex (-c), не в окружении процесса и не в argv claude', async () => {
    const claude = await pending('claude');
    const plan = await planLaunch(project, claude.workId, await sessionOf(claude.workId, claude.sessionId), { agent });
    expect(await mcpEnvOf(plan.args)).toMatchObject({ PARLEY_AGENT_URL: agent.url, PARLEY_AGENT_TOKEN: agent.token });
    expect(plan.env).not.toHaveProperty('PARLEY_AGENT_TOKEN');
    expect(plan.env).not.toHaveProperty('PARLEY_AGENT_URL');
    expect(plan.args.join('\n')).not.toContain(agent.token);
    expect((await stat(plan.args[plan.args.indexOf('--mcp-config') + 1] as string)).mode & 0o777).toBe(0o600);

    const codex = await pending('codex');
    const codexPlan = await planLaunch(project, codex.workId, await sessionOf(codex.workId, codex.sessionId), { agent });
    const table = parseTomlAssignment(codexPlan.args.find((arg) => arg.startsWith('mcp_servers.parley=')) as string).value as Record<string, TomlValue>;
    expect(table['env']).toMatchObject({ PARLEY_AGENT_URL: agent.url, PARLEY_AGENT_TOKEN: agent.token });
    expect(codexPlan.env).not.toHaveProperty('PARLEY_AGENT_TOKEN');
  });

  it('без канала в конфиге MCP нет ни адреса, ни токена — у claude и codex', async () => {
    const claude = await pending('claude');
    const plan = await planLaunch(project, claude.workId, await sessionOf(claude.workId, claude.sessionId));
    expect(await mcpEnvOf(plan.args)).not.toHaveProperty('PARLEY_AGENT_TOKEN');
    expect(await mcpEnvOf(plan.args)).not.toHaveProperty('PARLEY_AGENT_URL');

    const codex = await pending('codex');
    const codexPlan = await planLaunch(project, codex.workId, await sessionOf(codex.workId, codex.sessionId));
    expect(codexPlan.args.join('\n')).not.toContain('PARLEY_AGENT');
  });
});

describe('предостережение о ссылках своего провайдера (спека 5.8)', () => {
  const custom: CustomProviderRecord = {
    id: 'custom-local',
    label: 'Local',
    preset: 'other',
    // Loopback: ключ не нужен, запуск не упирается в хранилище секретов.
    baseUrl: 'http://127.0.0.1:9/anthropic',
    auth: 'bearer',
    models: { opus: 'm-big', sonnet: 'm-mid', haiku: 'm-small', subagent: 'm-mid' },
    contextWindow: null,
    linkClaude: true,
  };
  const layerOf = (args: string[]): string => args[args.indexOf('--append-system-prompt') + 1] ?? '';
  const withCustom = async (record: CustomProviderRecord) => {
    await writeCustomProviders([record], customProvidersFile());
    const { workId, sessionId } = await pending('custom-local');
    return { workId, session: await sessionOf(workId, sessionId) };
  };

  it('запуск custom-сессии с linkClaude: правило со своей папкой; то же при resume', async () => {
    const { workId, session } = await withCustom(custom);
    const dir = path.join(home, 'providers', 'custom-local');
    const launch = await planLaunch(project, workId, session);
    expect(layerOf(launch.args)).toContain(`settings folder is ${dir}, not ~/.claude`);
    const fresh = await planNew(project, workId, session);
    expect(layerOf(fresh.args)).toContain(`settings folder is ${dir}, not ~/.claude`);
    await claudeTranscript(session.id);
    const resumed = await planResume(project, workId, { ...session, providerSessionId: session.id });
    expect(layerOf(resumed.args)).toContain(`settings folder is ${dir}, not ~/.claude`);
  });

  it('настройки хуков custom-сессии — с PARLEY_HOOK_CAPABILITY, в своём файле, общий файл Claude не тронут (спека 5.2)', async () => {
    const { workId, session } = await withCustom(custom);
    const plan = await planLaunch(project, workId, session, { hookUrl: 'http://127.0.0.1:1/hooks' });
    const file = plan.args[plan.args.indexOf('--settings') + 1]!;
    const text = await readFile(file, 'utf8');
    expect(text).toContain('PARLEY_HOOK_CAPABILITY');
    expect(file).toBe(path.join(workPaths(project, workId).dir, 'settings-custom-local.json'));
    expect(file).not.toBe(workPaths(project, workId).settings);
  });

  it('custom без linkClaude, claude, GLM, codex — правила нет', async () => {
    const off = await withCustom({ ...custom, linkClaude: false });
    expect(layerOf((await planLaunch(project, off.workId, off.session)).args)).not.toContain('settings folder is');
    for (const provider of ['claude', 'glm', 'codex']) {
      const { workId, sessionId } = await pending(provider);
      const plan = await planLaunch(project, workId, await sessionOf(workId, sessionId));
      expect(plan.args.join('\n')).not.toContain('settings folder is');
    }
  });

  // Спека подписок 6: аккаунт Claude Code с `link` получает то же правило со своей папкой, что и свой провайдер с `linkClaude`.
  const account: CustomProviderRecord = { kind: 'claude-account', id: 'custom-acc', label: '', link: true };
  const withAccount = async (record: CustomProviderRecord) => {
    await writeCustomProviders([record], customProvidersFile());
    const { workId, sessionId } = await pending(record.id);
    return { workId, session: await sessionOf(workId, sessionId) };
  };

  it('сессия аккаунта с link: правило со своей папкой при запуске, новом запуске и resume', async () => {
    const { workId, session } = await withAccount(account);
    const dir = path.join(home, 'providers', 'custom-acc');
    const launch = await planLaunch(project, workId, session);
    expect(layerOf(launch.args)).toContain(`settings folder is ${dir}, not ~/.claude`);
    const fresh = await planNew(project, workId, session);
    expect(layerOf(fresh.args)).toContain(`settings folder is ${dir}, not ~/.claude`);
    await claudeTranscript(session.id);
    const resumed = await planResume(project, workId, { ...session, providerSessionId: session.id });
    expect(layerOf(resumed.args)).toContain(`settings folder is ${dir}, not ~/.claude`);
  });

  it('настройки хуков сессии аккаунта — с PARLEY_HOOK_CAPABILITY, в своём файле, общий файл Claude не тронут (спека подписок 5.3, К13)', async () => {
    const { workId, session } = await withAccount(account);
    const plan = await planLaunch(project, workId, session, { hookUrl: 'http://127.0.0.1:1/hooks' });
    const file = plan.args[plan.args.indexOf('--settings') + 1]!;
    expect(await readFile(file, 'utf8')).toContain('PARLEY_HOOK_CAPABILITY');
    expect(file).toBe(path.join(workPaths(project, workId).dir, 'settings-custom-acc.json'));
    expect(file).not.toBe(workPaths(project, workId).settings);
  });

  it('сессия аккаунта без link — правила нет', async () => {
    const { workId, session } = await withAccount({ ...account, link: false });
    expect(layerOf((await planLaunch(project, workId, session)).args)).not.toContain('settings folder is');
  });
});

describe('Codex: политика одобрений, доверие к папке и инструменты (спека 2026-10-21)', () => {
  const hookOptions = { hookUrl: 'http://127.0.0.1:41234/hooks', codexHookCommand: '/home/me/.parley/bin/parley-codex-hook' };
  const codexLayer = (args: string[]): string => {
    const arg = args.find((value) => value.startsWith('developer_instructions='));
    if (arg === undefined) throw new Error('developer layer missing');
    return JSON.parse(arg.slice('developer_instructions='.length)) as string;
  };
  const hooksOf = (args: string[]): string[] => codexConfigValues(args).filter((value) => value.startsWith('hooks.'));
  const trustOf = (args: string[]): string[] => codexConfigValues(args).filter((value) => value.startsWith('projects='));
  /** Сессия Codex со встроенной ролью (или без неё) и запись с id треда для `resume`. */
  async function codexWith(role?: string) {
    const created = await createWork(project, { title: 'Policy', goal: '' });
    const id = await createPendingSession(project, created.work.id, { provider: 'codex', label: '', task: 'x',
      ...(role === undefined ? {} : { role: { source: 'builtin' as const, name: role } }) });
    return { workId: created.work.id, sessionId: id, session: { ...(await sessionOf(created.work.id, id)), providerSessionId: 'native-thread' } };
  }
  const planners = [['planNew', planNew], ['planLaunch', planLaunch], ['planResume', planResume]] as const;

  it.each(planners)('Codex worktree Git roots (%s) prepare packed ref parents and scope permissions to this session', async (_name, planner) => {
    const { workId, session } = await codexWith('executor');
    session.worktree = await sessionWorktree(workId, session.id);
    await runGit('git', ['-C', project, 'pack-refs', '--all']);
    const plan = await planner(project, workId, session);
    const argument = codexConfigValues(plan.args).find(value => value.startsWith('sandbox_workspace_write.writable_roots='));
    expect(argument).toBeDefined();
    const roots = parseTomlAssignment(argument!).value as string[];
    const common = await realpath(path.join(project, '.git'));
    const ref = path.join(common, 'refs', 'heads', session.worktree.branch);
    const log = path.join(common, 'logs', 'refs', 'heads', session.worktree.branch);
    const gitDir = await realpath((await runGit('git', ['-C', session.worktree.path, 'rev-parse', '--absolute-git-dir'])).stdout.trim());
    expect(roots).toEqual([gitDir, path.join(common, 'objects'), ref, `${ref}.lock`, log, `${log}.lock`]);
    for (const broad of [common, path.join(common, 'worktrees'), path.dirname(ref), path.dirname(log)]) expect(roots).not.toContain(broad);
    expect((await stat(path.dirname(ref))).isDirectory()).toBe(true);
    expect(await exists(ref)).toBe(false);
    expect(plan.cwd).toBe(session.worktree.path);
    expect(plan.args[0] === 'resume').toBe(planner === planResume);
  });

  it.each(planners)('read-only Codex worktree (%s) gets no Git write roots', async (_name, planner) => {
    const { workId, session } = await codexWith('critic');
    const cwd = path.join(project, 'read-only'); await mkdir(cwd);
    session.worktree = { path: cwd, branch: `${BRANCH_PREFIX}${workId}/${session.id}`, base: 'main', createdAt: null };
    const plan = await planner(project, workId, session);
    expect(codexConfigValues(plan.args).some(value => value.startsWith('sandbox_workspace_write.writable_roots='))).toBe(false);
    expect(codexConfigValues(plan.args)).toContain('sandbox_mode="read-only"');
  });

  it.each(planners)('пишущая роль и сессия без роли при auto (%s): on-request, авторевьюер, workspace-write; ни -a, ни хуков', async (_name, planner) => {
    setEnv('PARLEY_CODEX_WRITE_APPROVALS', 'auto');
    for (const role of ['executor', undefined]) {
      const { workId, session } = await codexWith(role);
      const plan = await planner(project, workId, session, hookOptions);
      const values = codexConfigValues(plan.args);
      expect(values, String(role)).toEqual(expect.arrayContaining(['approval_policy="on-request"', 'approvals_reviewer="auto_review"', 'sandbox_mode="workspace-write"']));
      expect(plan.args, String(role)).not.toContain('-a');
      expect(hooksOf(plan.args), String(role)).toEqual([]);
      expect(values.some(value => value.startsWith('sandbox_workspace_write.writable_roots='))).toBe(false);
    }
  });

  it.each(['auto', 'parley', 'terminal'] as const)('роль только для чтения при %s: never и read-only, авторевьюера нет', async (mode) => {
    setEnv('PARLEY_CODEX_WRITE_APPROVALS', mode);
    const { workId, session } = await codexWith('critic');
    for (const [, planner] of planners) {
      const values = codexConfigValues((await planner(project, workId, session, hookOptions)).args);
      expect(values).toEqual(expect.arrayContaining(['approval_policy="never"', 'sandbox_mode="read-only"']));
      expect(values.some((value) => value.startsWith('approvals_reviewer='))).toBe(false);
      expect(values).not.toContain('approval_policy="on-request"');
    }
  });

  it.each(planners)('parley (%s): on-request без авторевьюера и хуки у каждой роли — и пишущей, и только для чтения', async (_name, planner) => {
    setEnv('PARLEY_CODEX_WRITE_APPROVALS', 'parley');
    for (const role of ['executor', 'critic']) {
      const { workId, session } = await codexWith(role);
      const plan = await planner(project, workId, session, hookOptions);
      expect(hooksOf(plan.args), role).toEqual(expect.arrayContaining([expect.stringMatching(/^hooks\.PermissionRequest=/)]));
      expect(codexConfigValues(plan.args).some((value) => value.startsWith('approvals_reviewer=')), role).toBe(false);
      expect(plan.args, role).not.toContain('-a');
    }
    const writer = await codexWith('executor');
    expect(codexConfigValues((await planner(project, writer.workId, writer.session, hookOptions)).args)).toContain('approval_policy="on-request"');
    // Без адреса или команды хуков по-прежнему нет.
    expect(hooksOf((await planner(project, writer.workId, writer.session, { hookUrl: hookOptions.hookUrl })).args)).toEqual([]);
  });

  it('terminal: on-request без авторевьюера и без хуков', async () => {
    setEnv('PARLEY_CODEX_WRITE_APPROVALS', 'terminal');
    const { workId, session } = await codexWith('executor');
    const plan = await planLaunch(project, workId, session, hookOptions);
    const values = codexConfigValues(plan.args);
    expect(values).toContain('approval_policy="on-request"');
    expect(values.some((value) => value.startsWith('approvals_reviewer='))).toBe(false);
    expect(hooksOf(plan.args)).toEqual([]);
  });

  it('режим хоста (проба версии) важнее настройки — и для политики, и для хуков', async () => {
    const { workId, session } = await codexWith('executor');
    setEnv('PARLEY_CODEX_WRITE_APPROVALS', 'auto');
    const lowered = await planLaunch(project, workId, session, { ...hookOptions, codexWriteApprovals: 'terminal' });
    expect(codexConfigValues(lowered.args).some((value) => value.startsWith('approvals_reviewer='))).toBe(false);
    expect(hooksOf(lowered.args)).toEqual([]);
    setEnv('PARLEY_CODEX_WRITE_APPROVALS', 'parley');
    const overridden = await planLaunch(project, workId, session, { ...hookOptions, codexWriteApprovals: 'auto' });
    expect(codexConfigValues(overridden.args)).toContain('approvals_reviewer="auto_review"');
    expect(hooksOf(overridden.args)).toEqual([]);
  });

  it('resume берёт политику из текущей настройки: смена режима между запусками меняет пары', async () => {
    const { workId, session } = await codexWith('executor');
    setEnv('PARLEY_CODEX_WRITE_APPROVALS', 'auto');
    expect(codexConfigValues((await planResume(project, workId, session)).args)).toContain('approvals_reviewer="auto_review"');
    setEnv('PARLEY_CODEX_WRITE_APPROVALS', 'terminal');
    const resumed = await planResume(project, workId, session);
    expect(codexConfigValues(resumed.args)).toContain('approval_policy="on-request"');
    expect(codexConfigValues(resumed.args).some((value) => value.startsWith('approvals_reviewer='))).toBe(false);
  });

  it.each(planners)('доверие (%s): пара projects с realpath проекта; без options.trust — ни одного projects=', async (_name, planner) => {
    const { workId, session } = await codexWith('executor');
    const root = await realpath(project);
    expect(trustOf((await planner(project, workId, session)).args)).toEqual([]);
    const plan = await planner(project, workId, session, { trust: { project: root, cwd: root } });
    expect(trustOf(plan.args)).toEqual([`projects={${JSON.stringify(root)}={trust_level="trusted"}}`]);
    expect(plan.args[plan.args.indexOf(trustOf(plan.args)[0]!) - 1]).toBe('-c');
    // Не из ~/.codex: пара не пишет в файлы Codex, а стоит только в аргументах.
    expect(plan.env).not.toHaveProperty('CODEX_HOME');
  });

  it.each(planners)('clone cwd (%s) selects native context and trust roots', async (_name, planner) => {
    const { workId, session } = await codexWith('executor');
    const clone = path.join(project, 'engine-clone');
    await mkdir(clone);
    session.workspace = { kind: 'clone', path: clone, branch: 'attempts/at-0001', sha: 'abc123' };
    const plan = await planner(project, workId, session, { trust: { project: await realpath(project), cwd: await realpath(clone) } });
    expect(plan.cwd).toBe(clone);
    expect(trustOf(plan.args)[0]).toContain(JSON.stringify(await realpath(clone)));
  });

  it.each(planners)('autonomous clone (%s) enforces audited Codex policy independently of role/settings', async (_name, planner) => {
    const { workId, session } = await codexWith('verifier');
    const clone = path.join(project, 'attempt', 'clone'); await mkdir(clone, { recursive: true });
    session.workspace = { kind: 'clone', path: clone, branch: 'attempts/at-0001', sha: 'abc' };
    const plan = await planner(project, workId, session, { ...hookOptions, codexWriteApprovals: 'auto' });
    expect(codexConfigValues(plan.args)).toEqual(expect.arrayContaining([
      'approval_policy="never"', 'sandbox_mode="workspace-write"',
      'sandbox_workspace_write.exclude_slash_tmp=true', 'sandbox_workspace_write.exclude_tmpdir_env_var=true',
    ]));
    expect(codexConfigValues(plan.args).filter(arg => arg.startsWith('sandbox_mode='))).toEqual(['sandbox_mode="workspace-write"']);
    expect(codexConfigValues(plan.args).filter(arg => arg.startsWith('approval_policy='))).toEqual(['approval_policy="never"']);
    expect(codexConfigValues(plan.args).some(arg => arg.startsWith('approvals_reviewer='))).toBe(false);
    expect(hooksOf(plan.args)).toEqual([]);
    expect(plan.cwd).toBe(clone); expect(plan.env.TMPDIR).toBe(path.join(clone, '.parley-tmp'));
    expect(plan.env).not.toHaveProperty('HOME');
  });

  it('autonomous artifact workspace forces read-only/never even for the executor role', async () => {
    const { workId, session } = await codexWith('executor');
    const review = path.join(project, 'attempt', 'review', 'op-0010'); await mkdir(review, { recursive: true });
    Object.assign(session, { workspace: { kind: 'artifacts', path: review } });
    const plan = await planLaunch(project, workId, session);
    expect(plan.cwd).toBe(review);
    expect(codexConfigValues(plan.args)).toEqual(expect.arrayContaining(['approval_policy="never"', 'sandbox_mode="read-only"']));
    expect(codexConfigValues(plan.args)).not.toContain('sandbox_mode="workspace-write"');
  });

  it.each([
    ['codex', 'args'], ['codex', 'resumeArgs'], ['claude', 'args'], ['claude', 'resumeArgs'],
  ] as const)('rejects custom autonomous %s %s', async (provider, field) => {
    const { workId, session } = await codexWith('executor');
    session.provider = provider;
    session.workspace = { kind: 'clone', path: project, branch: 'attempt', sha: 'abc' };
    session.role = null;
    await writeFile(path.join(home, 'providers.json'), JSON.stringify({ [provider]: { [field]: [...PROVIDERS[provider].runner[field]!, '--unexpected-autonomous-argument'] } }));
    await expect(planLaunch(project, workId, session)).rejects.toThrow('confinement-unavailable');
  });

  it('доверие при worktree: вторая пара в той же таблице; путь с кавычкой и обратным слэшем экранируется', async () => {
    const { workId, session } = await codexWith('executor');
    const project1 = '/tmp/proj "q" \\b';
    const worktree = '/tmp/proj "q" \\b/.claude/worktrees/wt';
    const plan = await planLaunch(project, workId, session, { trust: { project: project1, cwd: worktree } });
    const [arg] = trustOf(plan.args);
    expect(arg).toBe(`projects={${JSON.stringify(project1)}={trust_level="trusted"},${JSON.stringify(worktree)}={trust_level="trusted"}}`);
    const table = parseTomlAssignment(arg!).value as Record<string, Record<string, string>>;
    expect(Object.keys(table)).toEqual([project1, worktree]);
    expect(table[project1]).toEqual({ trust_level: 'trusted' });
  });

  it('у Claude и GLM нет ни политики, ни доверия, ни примеров', async () => {
    setEnv('PARLEY_CODEX_WRITE_APPROVALS', 'parley');
    for (const provider of ['claude', 'glm']) {
      const { workId, sessionId } = await pending('claude');
      const session = { ...(await sessionOf(workId, sessionId)), provider };
      const plan = await planLaunch(project, workId, session, { ...hookOptions, trust: { project: '/tmp/p', cwd: '/tmp/p' }, codexWriteApprovals: 'auto' });
      const joined = plan.args.join('\n');
      expect(joined, provider).not.toContain('approval_policy');
      expect(joined, provider).not.toContain('approvals_reviewer');
      expect(joined, provider).not.toContain('projects=');
      expect(joined, provider).not.toContain('tools.mcp__parley__');
      expect(joined, provider).toContain('Memory: remember');
    }
  });

  it.each(planners)('Codex без профиля инструментов (%s): ни в аргументах, ни в MCP-конфиге; примеры вызовов и фраза о памяти в слое', async (_name, planner) => {
    const { workId, session } = await codexWith('executor');
    const plan = await planner(project, workId, session);
    expect(plan.args.join('\n')).not.toContain('TOOL_PROFILE');
    const server = parseTomlAssignment(plan.args.find((arg) => arg.startsWith('mcp_servers.parley='))!).value as { env: Record<string, string> };
    expect(Object.keys(server.env).filter((key) => key.includes('TOOL_PROFILE'))).toEqual([]);
    const layer = codexLayer(plan.args);
    expect(layer).toContain('tools.mcp__parley__report(');
    expect(layer).toContain('Memory: remember');
    expect(layer).toContain('then end the turn; without it the result goes nowhere.');
  });

  it('стабильная часть вставки, инструменты и гид у Codex те же, что у Claude с теми же опциями', async () => {
    const codex = await codexWith('executor');
    const codexPlan = await planLaunch(project, codex.workId, codex.session);
    const codexServer = parseTomlAssignment(codexPlan.args.find((arg) => arg.startsWith('mcp_servers.parley='))!).value as { env: Record<string, string> };
    const claudeId = await createPendingSession(project, codex.workId, { provider: 'claude', label: '', task: 'x', role: { source: 'builtin', name: 'executor' } });
    const claudePlan = await planLaunch(project, codex.workId, await sessionOf(codex.workId, claudeId));
    const claudeFile = claudePlan.args[claudePlan.args.indexOf('--mcp-config') + 1] as string;
    const claudeEnv = JSON.parse(await readFile(claudeFile, 'utf8')).mcpServers.parley.env as Record<string, string>;
    const stable = stableGuidance();
    expect(codexLayer(codexPlan.args)).toContain(stable);
    expect(claudePlan.args.join('\n')).toContain(stable);

    const declared = async (env: Record<string, string>) => {
      const runner = createToolRunner(contextFromEnv(env));
      return { tools: await runner.list(), guide: (await runner.call('read_guide', {}, undefined)).content };
    };
    const forCodex = await declared(codexServer.env);
    expect(forCodex).toEqual(await declared(claudeEnv));
    expect(forCodex.tools.map((tool) => tool.name)).toEqual(expect.arrayContaining(['remember', 'memory_read', 'search_history']));
  });

  it.each(planners)('start_recipe скрыт (%s): Codex с запрещённой ролью — обе переменные в -c', async (_name, planner) => {
    const { workId, session } = await codexWith('executor');
    const server = parseTomlAssignment((await planner(project, workId, session)).args.find((arg) => arg.startsWith('mcp_servers.parley='))!).value as { env: Record<string, string> };
    expect(server.env.PARLEY_RECIPE_TOOL).toBe('off');
    expect(server.env.HARNAS_RECIPE_TOOL).toBe('off');
    const allowed = await codexWith('planner');
    const open = parseTomlAssignment((await planner(project, allowed.workId, allowed.session)).args.find((arg) => arg.startsWith('mcp_servers.parley='))!).value as { env: Record<string, string> };
    expect(open.env).not.toHaveProperty('PARLEY_RECIPE_TOOL');
  });

  it('start_recipe скрыт: файл --mcp-config Claude несёт RECIPE_TOOL=off по роли, origin и recipeStart; без запрета — нет', async () => {
    const variants: Array<[string, Record<string, unknown>, boolean]> = [
      ['executor', { role: { source: 'builtin', name: 'executor' } }, true],
      ['origin', { origin: 'agent' }, true],
      ['recipeStart', { recipeStart: { recipeId: 'builtin:plan-build', roomId: 'r-1', startedAt: '2026-12-07T00:00:00.000Z' } }, true],
      ['без роли', {}, false],
      ['planner', { role: { source: 'builtin', name: 'planner' } }, false],
      ['parley:watcher', { role: { source: 'parley', name: 'watcher' } }, false],
    ];
    for (const [name, patch, hidden] of variants) {
      const { workId, sessionId } = await pending('claude');
      const session = { ...(await sessionOf(workId, sessionId)), ...patch } as Awaited<ReturnType<typeof sessionOf>>;
      const plan = await planLaunch(project, workId, session, hookOptions);
      const file = plan.args[plan.args.indexOf('--mcp-config') + 1] as string;
      const env = JSON.parse(await readFile(file, 'utf8')).mcpServers.parley.env as Record<string, string>;
      if (hidden) {
        expect(env.PARLEY_RECIPE_TOOL, name).toBe('off');
        expect(env.HARNAS_RECIPE_TOOL, name).toBe('off');
      } else expect(env, name).not.toHaveProperty('PARLEY_RECIPE_TOOL');
    }
  });

  it('пользовательский шаблон Codex без {trust} или без {approvals}: одна диагностика provider-override-gap, свои флаги остаются; с обоими — нет', async () => {
    const { workId, session } = await codexWith('executor');
    const own = ['-a', 'never', '-c', '{mcpConfig}', '-c', '{developerInstructions}'];
    const gaps = (plan: { diagnostics?: Array<{ code: string; message: string }> }) =>
      (plan.diagnostics ?? []).filter((item) => item.code === 'provider-override-gap' && item.message.includes('{trust}/{approvals}'));
    const message = 'Custom Codex runner has no {trust}/{approvals}; add these placeholders so Parley can pass folder trust and the approval policy. The runner keeps its own flags.';
    const trust = { project: '/tmp/p', cwd: '/tmp/p' };
    for (const [extra, expected] of [[[], 1], [['{approvals}'], 1], [['{trust}'], 1], [['{approvals}', '{trust}'], 0]] as const) {
      await writeFile(path.join(home, 'providers.json'), JSON.stringify({ codex: { args: [...own, ...extra, '{prompt}'] } }));
      const plan = await planLaunch(project, workId, session, { trust });
      expect(gaps(plan), extra.join(',')).toHaveLength(expected);
      if (expected > 0) {
        expect(gaps(plan)[0]!.message).toBe(message);
        expect(plan.warnings).toContain(message);
      }
      // Свои флаги шаблона остаются как есть; что подстановкам нечего занять — не сбой запуска.
      expect(plan.args.slice(0, 2)).toEqual(['-a', 'never']);
      expect(trustOf(plan.args).length > 0).toBe(extra.includes('{trust}'));
      expect(codexConfigValues(plan.args).some((value) => value.startsWith('approval_policy=')), extra.join(',')).toBe(extra.includes('{approvals}'));
    }
  });

  it('встроенный шаблон Codex не жалуется на пробел {trust}/{approvals}', async () => {
    const { workId, session } = await codexWith('executor');
    expect((await planLaunch(project, workId, session)).diagnostics?.filter((item) => item.message.includes('{trust}'))).toEqual([]);
  });

  it('свой шаблон Codex без {trust}: пары доверия нет ни в аргументах, ни в родном контексте навигатора', async () => {
    setEnv('PARLEY_SKILL_NAVIGATOR', '1');
    const asked: Array<{ configArgs?: readonly string[] }> = [];
    codexSkillRoute.catalog = async (options) => { asked.push(options); return codexCatalog; };
    await writeFile(path.join(home, 'providers.json'), JSON.stringify({ codex: {
      args: ['-c', '{mcpConfig}', '-c', '{developerInstructions}', '-c', '{skillCatalog}', '{prompt}'],
    } }));
    const { workId, sessionId, session } = await codexWith('executor');
    const root = await realpath(project);
    const plan = await planNew(project, workId, session, { trust: { project: root, cwd: root } });
    expect(plan.args.join('\n')).not.toContain('projects=');
    const descriptor = (await readNativeContext(project, workId, sessionId))!;
    expect(descriptor.verified).toBe(true);
    expect(descriptor.configArgs.join('\n')).not.toContain('projects=');
    expect(asked[0]?.configArgs).toEqual([]);
    expect(plan.diagnostics?.some((item) => item.message.includes('{trust}/{approvals}'))).toBe(true);
  });

  it('родной контекст навигатора получает пару доверия: дескриптор подтверждён, каталог читается с ней же', async () => {
    setEnv('PARLEY_SKILL_NAVIGATOR', '1');
    const asked: Array<{ configArgs?: readonly string[] }> = [];
    codexSkillRoute.catalog = async (options) => { asked.push(options); return codexCatalog; };
    const { workId, sessionId, session } = await codexWith('executor');
    const root = await realpath(project);
    const pair = ['-c', `projects={${JSON.stringify(root)}={trust_level="trusted"}}`];
    const plan = await planNew(project, workId, session, { trust: { project: root, cwd: root } });
    const descriptor = (await readNativeContext(project, workId, sessionId))!;
    expect(descriptor.verified).toBe(true);
    expect(descriptor.configArgs).toEqual(pair);
    expect(asked[0]?.configArgs).toEqual(pair);
    // Навигатор жив и у доверенной сессии: родной список убран, предупреждения о неподтверждённом нет.
    expect(codexConfigValues(plan.args)).toContain(SKILL_FLAG);
    expect(plan.warnings.join(' ')).not.toContain('full native skill list');
  });
});


it.each([['launch', planLaunch], ['resume', planResume]] as const)('Claude artifact workspace %s uses auto permissions, sandbox settings and explicit read-only tools', async (mode, planner) => {
  const { workId, sessionId } = await pending('claude');
  const session = await sessionOf(workId, sessionId);
  const review = path.join(project, 'review', 'op-01'); await mkdir(review, { recursive: true });
  session.workspace = { kind: 'artifacts', path: review };
  session.role = { source: 'builtin', name: 'executor' };
  session.providerSessionId = session.id;
  await claudeTranscript(session.id);
  const plan = await planner(project, workId, session);
  expect(plan.args.includes('--resume')).toBe(mode === 'resume');
  expect(plan.cwd).toBe(review);
  expect(plan.env.TMPDIR).toBe(path.join(review, '.parley-tmp'));
  expect(plan.args.slice(0, 2)).toEqual(['--permission-mode', 'auto']);
  expect(plan.args).not.toContain('acceptEdits');
  expect(plan.args[plan.args.indexOf('--disallowedTools') + 1]).toBe('Edit,Write,NotebookEdit,Bash');
  const settings = JSON.parse(await readFile(plan.args[plan.args.indexOf('--settings') + 1]!, 'utf8'));
  expect(settings.sandbox).toEqual({ enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, autoAllowBashIfSandboxed: true });
});

it.each([['launch', planLaunch], ['resume', planResume]] as const)('Claude clone workspace %s uses auto permissions while preserving role text and engine model choices', async (mode, planner) => {
  const { workId, sessionId } = await pending('claude');
  const session = await sessionOf(workId, sessionId);
  session.workspace = { kind: 'clone', path: project, branch: 'attempt', sha: 'abc' };
  session.role = { source: 'builtin', name: 'planner' };
  session.model = 'sonnet'; session.effort = 'high';
  session.providerSessionId = session.id;
  await claudeTranscript(session.id);
  const plan = await planner(project, workId, session);
  expect(plan.args.includes('--resume')).toBe(mode === 'resume');
  expect(plan.args.slice(0, 2)).toEqual(['--permission-mode', 'auto']);
  expect(plan.args).not.toContain('acceptEdits');
  expect(plan.args).not.toContain('--disallowedTools');
  expect(plan.args[plan.args.indexOf('--append-system-prompt') + 1]).toContain('Your role in this workspace: Planner');
  expect(plan.args[plan.args.indexOf('--model') + 1]).toBe('sonnet');
  expect(plan.args[plan.args.indexOf('--effort') + 1]).toBe('high');
});

it.each([['launch', planLaunch], ['resume', planResume]] as const)('ordinary Claude session %s does not override the permission mode', async (mode, planner) => {
  const { workId, sessionId } = await pending('claude');
  const session = await sessionOf(workId, sessionId);
  session.providerSessionId = session.id;
  await claudeTranscript(session.id);
  const plan = await planner(project, workId, session);
  expect(plan.args.includes('--resume')).toBe(mode === 'resume');
  expect(plan.args).not.toContain('--permission-mode');
  expect(plan.args).not.toContain('acceptEdits');
});

it('ignores native Codex role permissions but retains role text and engine model/effort', async () => {
  const { workId, sessionId } = await pending('codex');
  const session = await sessionOf(workId, sessionId);
  session.workspace = { kind: 'clone', path: project, branch: 'attempt', sha: 'abc' };
  session.role = { source: 'codex', name: 'review' };
  session.model = 'gpt-6.1-sol'; session.effort = 'high';
  const roleCatalog = { roles: [{ id: 'codex:review', source: 'codex' as const, provider: 'codex' as const, name: 'Review', description: '', path: '/fixture.toml', prompt: 'Role text remains', model: 'role-model', effort: 'xhigh', sandboxMode: 'read-only' as const, readOnly: true }], diagnostics: [], partial: false };
  const plan = await planLaunch(project, workId, session, { roleCatalog });
  expect(plan.args).toContain('sandbox_mode="workspace-write"');
  expect(plan.args).not.toContain('sandbox_mode="read-only"');
  expect(plan.args).toContain('approval_policy="never"');
  expect(plan.args[plan.args.indexOf('--model') + 1]).toBe('gpt-6.1-sol');
  expect(plan.args).toContain('model_reasoning_effort="high"');
  expect(plan.args.join(' ')).toContain('Role text remains');
});

it('refuses autonomous Claude roles that require native permission delivery', async () => {
  const { workId, sessionId } = await pending('claude');
  const session = await sessionOf(workId, sessionId);
  session.workspace = { kind: 'clone', path: project, branch: 'attempt', sha: 'abc' };
  session.role = { source: 'claude', name: 'native-reviewer' };
  const roleCatalog = { roles: [{ id: 'claude:native-reviewer', source: 'claude' as const, provider: 'claude' as const, name: 'native-reviewer', description: '', path: '/fixture/native-reviewer.md', nativeAgent: 'native-reviewer', readOnly: false }], diagnostics: [], partial: false };
  await expect(planLaunch(project, workId, session, { roleCatalog })).rejects.toThrow('confinement-unavailable');
});

describe('ревизия агента в окружении запуска (спека передачи сессии 6.1)', () => {
  it('переведённая сессия несёт ревизию из карты в окружение процесса и сервера MCP: Claude и Codex', async () => {
    for (const provider of ['claude', 'codex'] as const) {
      const { workId, sessionId } = await pending(provider);
      await updateMap(project, workId, (map) => {
        map.sessions.find((session) => session.id === sessionId)!.agentRevision = 'rev-switch';
      });
      const plan = await planLaunch(project, workId, await sessionOf(workId, sessionId));
      expect(plan.env.PARLEY_AGENT_REVISION).toBe('rev-switch');
      expect(plan.env.HARNAS_AGENT_REVISION).toBe('rev-switch');
      const env =
        provider === 'claude'
          ? JSON.parse(await readFile(plan.args[plan.args.indexOf('--mcp-config') + 1] as string, 'utf8')).mcpServers.parley.env
          : (parseTomlAssignment(plan.args.find((arg) => arg.startsWith('mcp_servers.parley='))!).value as { env: Record<string, string> }).env;
      expect(env.PARLEY_AGENT_REVISION).toBe('rev-switch');
    }
  });

  it('сессия без замены — без переменной', async () => {
    const { workId, sessionId } = await pending('claude');
    const plan = await planLaunch(project, workId, await sessionOf(workId, sessionId));
    expect(plan.env).not.toHaveProperty('PARLEY_AGENT_REVISION');
    const config = JSON.parse(await readFile(plan.args[plan.args.indexOf('--mcp-config') + 1] as string, 'utf8'));
    expect(config.mcpServers.parley.env).not.toHaveProperty('PARLEY_AGENT_REVISION');
  });
});

describe('launch с пакетом передачи', () => {
  const handover = 'HANDOVER: предыдущий агент сделал шаги 1–2';

  it('launch: бриф и пакет первым сообщением через пустую строку', async () => {
    const { workId, sessionId } = await pending('claude');
    const plan = await planLaunch(project, workId, await sessionOf(workId, sessionId), { handover });
    const first = plan.args.at(-1) ?? '';
    expect(first).toContain('прогнать e2e');
    expect(first.indexOf('прогнать e2e')).toBeLessThan(first.indexOf(handover));
    expect(first).toContain(`\n\n${handover}`);
  });

  it('тихая сессия: первым сообщением уходит один пакет', async () => {
    const { workId, session } = await createNewSession(project, null);
    const plan = await planLaunch(project, workId, await sessionOf(workId, session.id), { handover });
    expect(plan.args.at(-1)).toBe(handover);
  });

  it('resume и new игнорируют пакет', async () => {
    const { workId, sessionId } = await pending('claude');
    const resumed = await planResume(project, workId, await sessionOf(workId, sessionId), { handover });
    expect(resumed.args.join('\n')).not.toContain(handover);
    const created = await createNewSession(project, null);
    const fresh = await planNew(project, created.workId, await sessionOf(created.workId, created.session.id), { handover });
    expect(fresh.args.join('\n')).not.toContain(handover);
  });

  it('providerSessionId: null — уходит новый uuid', async () => {
    const { workId, sessionId } = await pending('claude');
    const plan = await planLaunch(project, workId, await sessionOf(workId, sessionId), { handover });
    expect(plan.providerSessionId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-/);
    expect(plan.args[plan.args.indexOf('--session-id') + 1]).toBe(plan.providerSessionId);
  });
});

describe('resume форком чужого разговора (спека передачи сессии, 5.4.1)', () => {
  const source = '11111111-2222-4333-8444-555555555555';

  it('forkFrom: --resume <источник> --fork-session --session-id <новый>, новый id в плане, указатель первым ходом', async () => {
    const { workId, sessionId } = await pending('claude');
    const plan = await planResume(project, workId, await sessionOf(workId, sessionId), { forkFrom: source, prompt: 'You continue here.' });
    const at = plan.args.indexOf('--resume');
    expect(plan.args.slice(at, at + 5)).toEqual(['--resume', source, '--fork-session', '--session-id', plan.providerSessionId]);
    expect(plan.providerSessionId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-/);
    expect(plan.providerSessionId).not.toBe(source);
    expect(plan.args.at(-1)).toBe('You continue here.');
  });

  it('forkFrom не у Claude Code и не в resume — обычный запуск', async () => {
    const { workId, sessionId } = await pending('claude');
    const launched = await planLaunch(project, workId, await sessionOf(workId, sessionId), { forkFrom: source });
    expect(launched.args).not.toContain('--fork-session');
    const codex = await pending('codex');
    const resumed = await planResume(project, codex.workId, await sessionOf(codex.workId, codex.sessionId), { forkFrom: source });
    expect(resumed.args).not.toContain('--fork-session');
  });
});

describe('доверие к папке у Claude Code (спека мобильного приложения, 4.2; план A29)', () => {
  /** Файл состояния профиля, каким его оставил CLI: свои поля и чужой проект. Всё во временном `home` теста. */
  const CLI_STATE = { numStartups: 3, oauthAccount: { emailAddress: 'secret-marker@example.invalid' }, projects: { '/elsewhere': { hasTrustDialogAccepted: true } } };
  const seed = async (dir: string): Promise<string> => {
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, '.claude.json');
    await writeFile(file, JSON.stringify(CLI_STATE, null, 2), { mode: 0o600 });
    return file;
  };
  const projects = async (file: string) => JSON.parse(await readFile(file, 'utf8')).projects as Record<string, unknown>;

  it('claude в папке с записью trust.json: до запуска её realpath принят в файле профиля CLAUDE_CONFIG_DIR, прочее как было', async () => {
    const dir = path.join(home, 'claude-profile');
    const file = await seed(dir);
    setEnv('CLAUDE_CONFIG_DIR', dir);
    await grantTrust(project, 'window');
    const { workId, sessionId } = await pending('claude');
    const plan = await planLaunch(project, workId, await sessionOf(workId, sessionId));
    expect(plan.command).toBe('claude');
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({
      ...CLI_STATE,
      projects: { ...CLI_STATE.projects, [await realpath(project)]: { hasTrustDialogAccepted: true } },
    });
  });

  it('grant → запуск → revoke: отметка Parley снята; отметка, поставленная в самом CLI, отзыв переживает (M3)', async () => {
    const dir = path.join(home, 'claude-profile');
    const file = await seed(dir);
    setEnv('CLAUDE_CONFIG_DIR', dir);
    const real = await realpath(project);
    await grantTrust(project, 'phone');
    const { workId, sessionId } = await pending('claude');
    await planLaunch(project, workId, await sessionOf(workId, sessionId));
    expect(await projects(file)).toHaveProperty([real], { hasTrustDialogAccepted: true });
    await revokeTrust(project);
    expect(await projects(file)).toEqual({ ...CLI_STATE.projects, [real]: { hasTrustDialogAccepted: false } });

    // Человек сам принял доверие в CLI: Parley видит готовую отметку, своей её не считает и при отзыве не снимает.
    await writeFile(file, JSON.stringify({ ...CLI_STATE, projects: { [real]: { hasTrustDialogAccepted: true } } }, null, 2));
    await grantTrust(project, 'window');
    await planLaunch(project, workId, await sessionOf(workId, sessionId));
    await revokeTrust(project);
    expect(await projects(file)).toEqual({ [real]: { hasTrustDialogAccepted: true } });
  });

  it('GLM — профиль ~/.claude.json, его CLAUDE_CONFIG_DIR хост срезает', async () => {
    const fakeHome = path.join(home, 'user-home');
    const file = await seed(fakeHome);
    const foreign = await seed(path.join(home, 'foreign-profile'));
    setEnv('HOME', fakeHome);
    setEnv('CLAUDE_CONFIG_DIR', path.dirname(foreign));
    await grantTrust(project, 'window');
    const { workId, sessionId } = await pending('glm');
    await planLaunch(project, workId, await sessionOf(workId, sessionId));
    expect(await projects(file)).toHaveProperty([await realpath(project)], { hasTrustDialogAccepted: true });
    expect(await projects(foreign)).toEqual(CLI_STATE.projects);
  });

  it('папка без записи доверия и не Claude-провайдер (Codex) — файл профиля не меняется', async () => {
    const dir = path.join(home, 'claude-profile');
    const file = await seed(dir);
    setEnv('CLAUDE_CONFIG_DIR', dir);
    const claude = await pending('claude');
    await planLaunch(project, claude.workId, await sessionOf(claude.workId, claude.sessionId));
    await grantTrust(project, 'window');
    const codex = await pending('codex');
    await planLaunch(project, codex.workId, await sessionOf(codex.workId, codex.sessionId));
    expect(await readFile(file, 'utf8')).toBe(JSON.stringify(CLI_STATE, null, 2));
  });

  it('сбой записи не роняет запуск: план собран, в предупреждениях строка без содержимого файла', async () => {
    const dir = path.join(home, 'claude-profile');
    await seed(dir);
    setEnv('CLAUDE_CONFIG_DIR', dir);
    await grantTrust(project, 'window');
    const { workId, sessionId } = await pending('claude');
    await chmod(dir, 0o500);
    try {
      const plan = await planLaunch(project, workId, await sessionOf(workId, sessionId));
      expect(plan.command).toBe('claude');
      const line = plan.warnings.find((warning) => warning.includes('trusted for Claude Code'));
      expect(line).toMatch(/\(EACCES\)/);
      expect(plan.warnings.join('\n')).not.toContain('secret-marker');
    } finally {
      await chmod(dir, 0o700);
    }
  });
});

describe('порог фонового режима MCP у Claude Code', () => {
  const KEY = 'CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS';
  const saved = process.env[KEY];
  afterEach(() => {
    if (saved === undefined) delete process.env[KEY]; else process.env[KEY] = saved;
  });
  const envOf = async (provider: string) => {
    const { workId, sessionId } = await pending(provider);
    return (await planLaunch(project, workId, await sessionOf(workId, sessionId))).env;
  };

  it('Claude, GLM и свой провайдер получают порог, Codex — нет', async () => {
    delete process.env[KEY];
    await writeCustomProviders(
      [{ id: 'custom-local', label: 'Local', preset: 'other', baseUrl: 'http://127.0.0.1:9/anthropic', auth: 'bearer',
        models: { opus: 'm-big', sonnet: 'm-mid', haiku: 'm-small', subagent: 'm-mid' }, contextWindow: null, linkClaude: false }],
      customProvidersFile(),
    );
    for (const provider of ['claude', 'glm', 'custom-local']) expect((await envOf(provider))[KEY]).toBe('1860000');
    expect(await envOf('codex')).not.toHaveProperty(KEY);
  });

  it('значение из окружения хоста остаётся', async () => {
    process.env[KEY] = '5000';
    expect(await envOf('claude')).not.toHaveProperty(KEY);
  });
});

describe('сессия own (задача 11.2 плана agents v2)', () => {
  const systemLayer = (args: string[]): string => args[args.indexOf('--append-system-prompt') + 1] ?? '';
  /** Сессия доски с копией внутри проекта — так её положит диспетчер (11.4). */
  async function ownSession(provider = 'claude') {
    const { workId, sessionId } = await pending(provider);
    const session = await sessionOf(workId, sessionId);
    const clone = path.join(workPaths(project, workId).dir, 'agent-copies', 'bd-001', '1', 'clone');
    await mkdir(path.join(clone, '.parley-tmp'), { recursive: true });
    await writeFile(path.join(project, 'README.md'), 'source\n');
    Object.assign(session, { origin: 'board', workspace: { kind: 'clone', path: clone, branch: 'agent/b-001-1', sha: 'abc123' } });
    session.role = { source: 'builtin', name: 'executor' };
    return { workId, session, clone };
  }

  it('Claude: только настройки Parley, один сервер MCP, точный список инструментов, auto', async () => {
    const { workId, session, clone } = await ownSession();
    const plan = await planLaunch(project, workId, session, {
      providerMcp: { kind: 'claude', servers: { other: { command: 'other-server' } } },
      projectMcp: { enabled: ['project-server'], disabled: [] },
    });
    expect(plan.cwd).toBe(clone);
    expect(plan.env.TMPDIR).toBe(path.join(clone, '.parley-tmp'));
    const at = (flag: string) => plan.args[plan.args.indexOf(flag) + 1];
    expect(plan.args).toContain('--setting-sources');
    expect(at('--setting-sources')).toBe('');
    expect(at('--tools')).toBe('Read,Write,Edit,NotebookEdit,Bash,ToolSearch');
    expect(plan.args.filter(arg => arg === '--strict-mcp-config')).toHaveLength(1);
    expect(at('--permission-mode')).toBe('auto');
    const mcp = JSON.parse(await readFile(at('--mcp-config')!, 'utf8'));
    expect(Object.keys(mcp.mcpServers)).toEqual(['parley']);
    // Профиль `own` (задача 11.3): сервер объявляет только report, check_inbox и wait_for.
    expect(mcp.mcpServers.parley.env.PARLEY_TOOL_PROFILE).toBe('own');
    const settings = JSON.parse(await readFile(at('--settings')!, 'utf8'));
    expect(settings.sandbox).toEqual({ enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, autoAllowBashIfSandboxed: true });
    expect(settings.permissions.blockWritesOutsideWorkingDirectories).toBe(true);
    // Инструмента `progress` у сервера нет: ход работы — `report` со статусом `progress` (задача 11.4).
    expect(settings.permissions.allow).toEqual(['mcp__parley__report', 'mcp__parley__check_inbox', 'mcp__parley__wait_for']);
    const real = await realpath(project);
    expect(settings.permissions.deny).toEqual(expect.arrayContaining(['Edit(//tmp/**)', 'Edit(//private/tmp/**)', `Edit(/${real}/README.md)`]));
    const copy = await realpath(clone);
    const covers = (rule: string) => {
      const target = rule.slice('Edit(/'.length, rule.endsWith('/**)') ? -'/**)'.length : -1);
      return copy === target || copy.startsWith(`${target}/`);
    };
    expect(settings.permissions.deny.filter(covers)).toEqual([]);
    expect(settings).not.toHaveProperty('enabledMcpjsonServers');
    expect(settings).not.toHaveProperty('disabledMcpjsonServers');
  });

  it.each([['resume', planResume], ['new', planNew]] as const)('%s сессии own — отказ', async (_mode, planner) => {
    const { workId, session } = await ownSession();
    session.providerSessionId = session.id;
    await claudeTranscript(session.id);
    await expect(planner(project, workId, session)).rejects.toThrow('own-session-no-resume');
  });

  it('системная вставка и бриф own не велят звать get_map и другие запрещённые инструменты (задача 11.4)', async () => {
    const { workId, session } = await ownSession();
    const plan = await planLaunch(project, workId, session, { agent: { url: 'http://127.0.0.1:9/agent/browser', token: 'a'.repeat(64) } });
    const layer = systemLayer(plan.args);
    expect(layer).toContain('Your Parley tools are report, check_inbox and wait_for');
    for (const tool of ['get_map', 'send_message', 'create_session', 'read_guide', 'browser_open', 'publish_agent_plan', 'backlog_suggest']) {
      expect(layer).not.toContain(tool);
    }
    const map = await readMap(project, workId);
    const index = map.sessions.findIndex((row) => row.id === session.id);
    map.sessions[index] = { ...session, task: 'Board card b-001 (p): Fix\n\nWhen it is done, call report with status done and backlog ["b-001"].' };
    const brief = buildBrief(map, session.id, { count: () => 0 } as never);
    expect(brief).toContain('call `report` with status done');
    expect(brief).toContain(`Folder: \`${session.workspace!.path}\``);
    for (const tool of ['get_map', 'send_message', 'read_guide', 'attempt_submit']) expect(brief).not.toContain(tool);
  });

  it('доверие к копии: копия лежит в папке проекта, а отметка проекта пишется в профиль под HOME, а не в CLAUDE_CONFIG_DIR хоста', async () => {
    const CLI_STATE = { projects: {} };
    const fakeHome = path.join(home, 'own-home');
    const foreignDir = path.join(home, 'host-profile');
    for (const dir of [fakeHome, foreignDir]) {
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, '.claude.json'), JSON.stringify(CLI_STATE));
    }
    setEnv('HOME', fakeHome);
    setEnv('CLAUDE_CONFIG_DIR', foreignDir);
    await grantTrust(project, 'window');
    const { workId, session, clone } = await ownSession();
    await planLaunch(project, workId, session);
    const real = await realpath(project);
    // Claude Code ищет доверие и в папках выше cwd: отметка проекта покрывает копию внутри него (claude-trust.ts).
    expect((await realpath(clone)).startsWith(`${real}${path.sep}`)).toBe(true);
    expect(JSON.parse(await readFile(path.join(fakeHome, '.claude.json'), 'utf8')).projects).toEqual({ [real]: { hasTrustDialogAccepted: true } });
    expect(JSON.parse(await readFile(path.join(foreignDir, '.claude.json'), 'utf8'))).toEqual(CLI_STATE);
  });

  it('GLM под общей песочницей: те же ограничения own, доверие и профиль человека не трогаются; без неё — отказ (12.5)', async () => {
    const { workId, session, clone } = await ownSession('glm');
    const options = { ownSandbox: true, hookUrl: 'http://127.0.0.1:9/hooks' };
    await expect(planLaunch(project, workId, session, { hookUrl: options.hookUrl })).rejects.toThrow('confinement-unavailable: unsupported autonomous provider');
    const plan = await planLaunch(project, workId, session, options);
    expect(plan.cwd).toBe(clone);
    const at = (flag: string) => plan.args[plan.args.indexOf(flag) + 1];
    expect(at('--setting-sources')).toBe('');
    expect(at('--tools')).toBe('Read,Write,Edit,NotebookEdit,Bash,ToolSearch');
    expect(plan.args.filter(arg => arg === '--strict-mcp-config')).toHaveLength(1);
    const mcp = JSON.parse(await readFile(at('--mcp-config')!, 'utf8'));
    expect(Object.keys(mcp.mcpServers)).toEqual(['parley']);
    expect(mcp.mcpServers.parley.env.PARLEY_TOOL_PROFILE).toBe('own');
    const settings = JSON.parse(await readFile(at('--settings')!, 'utf8'));
    expect(settings.sandbox).toEqual({ enabled: false });
    expect(settings.permissions.deny).toEqual(expect.arrayContaining(['Edit(//tmp/**)', 'Edit(//private/tmp/**)']));
  });

  it('Claude по подписке под общей песочницей (12.11): режим одобрений даёт адаптер, настройки без командных хуков; без неё — план этапа 11', async () => {
    const { workId, session } = await ownSession();
    const hookUrl = 'http://127.0.0.1:9/hooks';
    const old = await planLaunch(project, workId, session, { hookUrl });
    expect(old.args.slice(old.args.indexOf('--permission-mode')).slice(0, 2)).toEqual(['--permission-mode', 'auto']);
    const plan = await planLaunch(project, workId, session, { ownSandbox: true, hookUrl });
    expect(plan.args).not.toContain('--permission-mode');
    const at = (flag: string) => plan.args[plan.args.indexOf(flag) + 1];
    expect(at('--setting-sources')).toBe('');
    expect(at('--tools')).toBe('Read,Write,Edit,NotebookEdit,Bash,ToolSearch');
    expect(plan.args.filter(arg => arg === '--strict-mcp-config')).toHaveLength(1);
    const settings = JSON.parse(await readFile(at('--settings')!, 'utf8'));
    expect(settings.sandbox).toEqual({ enabled: false });
    expect(JSON.stringify(settings.hooks)).not.toContain('"command"');
    expect(Object.keys(plan.env).some(name => name.startsWith('ANTHROPIC_') || name.includes('OAUTH'))).toBe(false);
  });

  it('Codex в own — только под общей песочницей (12.7): без своей песочницы, доверия и настроек человека; сервер Parley обязателен', async () => {
    const { workId, session, clone } = await ownSession('codex');
    await expect(planLaunch(project, workId, session)).rejects.toThrow('unsupported own-copy provider');
    // Дом Codex человека с чужим сервером MCP: lean-сессия `own` его не читает.
    const codexHome = path.join(home, 'codex-home');
    await mkdir(codexHome, { recursive: true });
    await writeFile(path.join(codexHome, 'config.toml'), '[mcp_servers.foreign]\ncommand = "x"\n');
    setEnv('CODEX_HOME', codexHome);
    setEnv('PARLEY_UNRELATED', 'host-value');
    session.lean = true;
    const agent = { url: 'http://127.0.0.1:9/agent/browser', token: 'a'.repeat(64) };
    const options = { ownSandbox: true, agent, trust: { project, cwd: clone }, codexWriteApprovals: 'parley', hookUrl: 'http://127.0.0.1:9/hooks', codexHookCommand: '/x/hook' } as const;
    const plan = await planLaunch(project, workId, session, options);
    expect(plan.cwd).toBe(clone);
    expect(plan.args[0]).toBe('--no-daemon');
    // Флаг «без своей песочницы» план не несёт: его добавляет только запуск через обёртку общей песочницы.
    expect(plan.args.join(' ')).not.toContain('dangerously');
    const all = plan.args.join('\n');
    for (const part of ['sandbox_mode', 'approval_policy', 'sandbox_workspace_write', 'trust_level', 'hooks.', 'foreign', '--setting-sources', 'host-value', codexHome]) expect(all, part).not.toContain(part);
    const server = parseTomlAssignment(plan.args.find(arg => arg.startsWith('mcp_servers.parley='))!).value as Record<string, unknown> & { env: Record<string, string> };
    expect(server).toMatchObject({ required: true, startup_timeout_sec: 15, default_tools_approval_mode: 'approve' });
    expect(server.env).toMatchObject({ PARLEY_OWN_SANDBOX: '1', PARLEY_TOOL_PROFILE: 'own', PARLEY_AGENT_TOKEN: agent.token });
    const layer = plan.args.find(arg => arg.startsWith('developer_instructions='))!;
    expect(layer).toContain('Your Parley tools are report, check_inbox and wait_for');
    expect(layer).not.toContain('get_map');
    expect(layer).not.toContain('tools.mcp__parley__');

    // Версия CLI без прямых инструментов: одна строка, как звать их из `exec`.
    const deferred = await planLaunch(project, workId, session, { ...options, ownToolsDeferred: true });
    const text = deferred.args.find(arg => arg.startsWith('developer_instructions='))!;
    expect([...new Set(text.match(/tools\.mcp__parley__\w+/g))]).toEqual(['tools.mcp__parley__report', 'tools.mcp__parley__check_inbox', 'tools.mcp__parley__wait_for']);
  });

  it('Kimi в own — только под общей песочницей (12.8): один ход без окна, весь слой и бриф в --prompt, сервер Parley — файлом', async () => {
    const { workId, session, clone } = await ownSession('kimi');
    // Встроенных ролей Kimi не принимает; у агента `own` роль — его файл.
    delete session.role;
    await expect(planLaunch(project, workId, session)).rejects.toThrow('confinement-unavailable');
    setEnv('PARLEY_UNRELATED', 'host-value');
    const agent = { url: 'http://127.0.0.1:9/agent/browser', token: 'a'.repeat(64) };
    const plan = await planLaunch(project, workId, session, { ownSandbox: true, agent, trust: { project, cwd: clone }, hookUrl: 'http://127.0.0.1:9/hooks' });
    expect(plan.cwd).toBe(clone);
    // Ни окна, ни сервера ACP, ни отложенного брифа; режим «без вопросов» у `-p` свой, `--auto` он не принимает.
    expect(plan).not.toHaveProperty('kimiNative');
    expect(plan).not.toHaveProperty('deferredPrompt');
    expect(plan.args.filter(arg => arg.startsWith('-'))).toEqual(['--prompt']);
    const prompt = plan.args[plan.args.indexOf('--prompt') + 1]!;
    expect(prompt).toContain('Your Parley tools are report, check_inbox and wait_for');
    // Бриф здесь записан до копии, с общими правилами; настоящий запрос к модели проверяет `kimi-live.test.ts` хоста.
    expect(prompt.slice(0, prompt.indexOf('# Workspace'))).not.toContain('get_map');
    const { mcpServers } = JSON.parse(plan.ownMcp!) as { mcpServers: Record<string, { env: Record<string, string> }> };
    expect(Object.keys(mcpServers)).toEqual(['parley']);
    expect(mcpServers['parley']).toMatchObject({ deferred: false, startupTimeoutMs: 30_000, toolTimeoutMs: 1_860_000 });
    expect(mcpServers['parley']!.env).toMatchObject({ PARLEY_OWN_SANDBOX: '1', PARLEY_TOOL_PROFILE: 'own', PARLEY_AGENT_TOKEN: agent.token });
    // Токен сервера — только в файле, не в аргументах процесса.
    expect(plan.args.join('\n')).not.toContain(agent.token);
    expect(plan.args.join('\n') + plan.ownMcp).not.toContain('host-value');
  });

  it('Qwen в own — только под общей песочницей (12.9): один ход без окна, слой — системным промптом, настройки запуска — текстом', async () => {
    const { workId, session, clone } = await ownSession('qwen');
    const admin = path.join(project, 'qwen-admin.json');
    setEnv('QWEN_CODE_SYSTEM_SETTINGS_PATH', admin);
    const agent = { url: 'http://127.0.0.1:9/agent/browser', token: 'a'.repeat(64) };
    const options = { ownSandbox: true as const, agent, trust: { project, cwd: clone }, hookUrl: 'http://127.0.0.1:9/hooks' };
    await expect(planLaunch(project, workId, session, { hookUrl: options.hookUrl })).rejects.toThrow('confinement-unavailable: unsupported autonomous provider');
    await expect(planLaunch(project, workId, session, { ownSandbox: true, agent })).rejects.toThrow('confinement-unavailable');
    const plan = await planLaunch(project, workId, session, options);
    expect(plan.cwd).toBe(clone);
    expect(plan).not.toHaveProperty('deferredPrompt');
    expect(plan.args.filter(arg => arg.startsWith('-'))).toEqual(['--session-id', '--approval-mode', '--append-system-prompt', '--prompt']);
    expect(plan.args[plan.args.indexOf('--session-id') + 1]).toBe(plan.providerSessionId);
    expect(plan.args[plan.args.indexOf('--approval-mode') + 1]).toBe('yolo');
    expect(plan.args[plan.args.indexOf('--append-system-prompt') + 1]).toContain('Your Parley tools are report, check_inbox and wait_for');
    expect(plan.env).not.toHaveProperty('QWEN_CODE_SYSTEM_SETTINGS_PATH');
    const settings = JSON.parse(plan.ownMcp!) as { mcpServers: Record<string, { env: Record<string, string> }> };
    expect(Object.keys(settings.mcpServers)).toEqual(['parley']);
    expect(settings.mcpServers['parley']!.env).toMatchObject({ PARLEY_OWN_SANDBOX: '1', PARLEY_TOOL_PROFILE: 'own', PARLEY_AGENT_TOKEN: agent.token });
    expect(plan.args.join('\n')).not.toContain(agent.token);
    // Настройки администратора запуск вытеснил бы: отказ, а не молчаливая потеря.
    await writeFile(admin, '{}');
    await expect(planLaunch(project, workId, session, options)).rejects.toThrow(`while the system settings file ${admin} exists`);
  });

  it('обычный Kimi прежний: окно, отложенный бриф, без файла сервера own', async () => {
    const { workId, sessionId } = await pending('kimi');
    const plan = await planLaunch(project, workId, await sessionOf(workId, sessionId));
    expect(plan.kimiNative).toBeDefined();
    expect(plan.deferredPrompt).toBeDefined();
    expect(plan).not.toHaveProperty('ownMcp');
    expect(plan.args).not.toContain('--prompt');
  });

  it('копия движка (origin engine) остаётся прежней: без --tools и --setting-sources', async () => {
    const { workId, session } = await ownSession();
    session.origin = 'engine';
    const plan = await planLaunch(project, workId, session);
    expect(plan.args).not.toContain('--tools');
    expect(plan.args).not.toContain('--setting-sources');
  });
});
