/**
 * Запуск CLI сессии `own` в общей песочнице Parley (задача 12.4 плана этапа 12; Р3, Р4, Р6, Р7, Р10, Р12 спеки
 * `docs/specs/2026-12-11-own-sandbox-design.md`). Здесь — всё, что хост делает вокруг одного запуска: допуск, папка
 * `state` и копия входа, секреты, прокси, профиль, команда для pty и разбор итога самопроверки после выхода.
 *
 * Раскладка попытки: `<attempt>/clone` (копия), `<attempt>/state` (дом CLI), рядом — профиль `own-sandbox.sb`, метка
 * самопроверки и корневые сертификаты: на чтение, не на запись агенту; файл секретов (Р12) закрыт и на чтение.
 */

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, existsSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import { tmpdir, userInfo } from 'node:os';
import path from 'node:path';
import { rootCertificates } from 'node:tls';
import { promisify } from 'node:util';
import {
  MCP_SERVER_ENTRY,
  OwnProjectFileError,
  OWN_SANDBOX_PREFLIGHT_EXIT,
  OWN_SANDBOX_TTY_FROM_WRAPPER,
  ownSandboxEnv,
  ownSandboxPreflightMarker,
  ownSandboxProfile,
  ownSandboxRunService,
  stateDir,
  parleyHome,
  writeOwnSandboxProfile,
  ownCopyBlock, feedSupported, PROVIDERS,
  type OwnCliAdapter,
} from '@parley/core';
import { guestClaudeVersionSupported } from '../guest/claude-versions.js';
import { OWN_SECRETS_FILE, STATE_DIR, STATE_HOME_DIR } from '../agents-copy/own-copy.js';
import { ownReaperAvailable, reapOwnSandbox } from '../pty/own-reaper.js';
import {
  currentOwnSandboxVersions, macosVersion, ownSandboxGate, readOwnSandboxCheck, type OwnSandboxGate as OwnSandboxCheckGate,
} from './check.js';
import { createBoxedWriter, type BoxedWriter } from './boxed-write.js';
import type { HeldLogins } from './held-login.js';
import { ownLoginText } from './login.js';
import { startOwnProxy, type OwnProxy, type OwnProxyOptions } from './proxy.js';
import type { PtyProcess } from '../pty/pty-process.js';

/** Файл профиля в папке попытки. */
export const OWN_SANDBOX_PROFILE_FILE = 'own-sandbox.sb';
/** Вход, который держит хост (`OwnCliAdapter.login.held`), в папке попытки: CLI видит её ссылкой из `state`, пишет только хост. */
export const OWN_LOGIN_DIR = 'login';
/** Корневые сертификаты для CLI (`OwnCliAdapter.caEnv`) в папке попытки. */
export const OWN_CA_FILE = 'ca-roots.txt';
/** Токен входа (`OwnCliAdapter.token`) в папке попытки: живёт от конца подготовки до обёртки, которая открывает его и удаляет. */
export const OWN_TOKEN_FILE = 'own-token';
/** Короче этого строка входа или ключа секретом не считается (Р12): иначе в поиск попали бы флаги и короткие слова. */
export const OWN_SECRET_MIN_LENGTH = 16;

// ---- допуск (точки подключения 12.2 и 12.6) ----

/**
 * Готовность общего пути. По умолчанию — `OWN_SANDBOX_DEFAULT_GATE`: помощник добивания (12.6) и отметка проверки проб на
 * нынешних версиях macOS, профиля и проб (12.2).
 */
export interface OwnSandboxGate {
  /** Помощник добивания процессов песочницы доступен (12.6, Р9): без него процесс, ушедший в свою сессию, переживёт остановку. */
  reaperReady(): Promise<boolean>;
  /** Пробы режима A не выключили общую песочницу (12.2, Р10): `null` — не выключили, иначе причина. */
  probesBlock(): Promise<string | null>;
  /** Проверка проб ещё идёт: старт хоста её не ждёт. Без неё «не проверяли» — уже итог. */
  checking?(): boolean;
}

export const OWN_SANDBOX_NOT_READY = 'not ready';
export const OWN_SANDBOX_PROBES_NOT_RUN = `${OWN_SANDBOX_NOT_READY}: the sandbox probes have not run yet`;

/** Исход проверки проб (12.2) → причина отказа: `ok` — нет причины, `failed` — её причина, `unchecked` — «not ready». */
export function ownSandboxProbesReason(check: OwnSandboxCheckGate): string | null {
  if (check.state === 'ok') return null;
  if (check.state === 'failed') return check.reason ?? 'the sandbox probes failed';
  return OWN_SANDBOX_PROBES_NOT_RUN;
}

/**
 * Причина по отметке проверки на нынешних версиях (`own-sandbox-check.json` в доме Parley). Версию macOS узнать не удалось —
 * как «не проверяли».
 */
export async function ownSandboxProbesBlock(options: { file?: string; macos?: () => Promise<string> } = {}): Promise<string | null> {
  let macos: string;
  try { macos = await (options.macos ?? macosVersion)(); } catch { return OWN_SANDBOX_PROBES_NOT_RUN; }
  const record = await readOwnSandboxCheck(options.file);
  return ownSandboxProbesReason(ownSandboxGate(record, currentOwnSandboxVersions(macos)));
}

export const OWN_SANDBOX_DEFAULT_GATE: OwnSandboxGate = {
  reaperReady: async () => ownReaperAvailable(),
  probesBlock: () => ownSandboxProbesBlock(),
};

/** Почему общий путь сейчас нельзя: код — для текста человеку, `reason` — для журнала. */
export interface OwnSandboxProblem {
  kind: 'platform' | 'checking' | 'unchecked' | 'failed' | 'reaper';
  reason: string;
}

/** Допуск общего пути; `null` — можно. Порядок: платформа, пробы, помощник добивания. Его же спрашивают формы (12.10) и запуск. */
export async function ownSandboxProblem(gate: OwnSandboxGate, platform: NodeJS.Platform = process.platform): Promise<OwnSandboxProblem | null> {
  if (platform !== 'darwin') return { kind: 'platform', reason: 'the shared sandbox needs macOS' };
  // До чтения отметки: проверка, которая кончилась между двумя вопросами, не должна выглядеть несостоявшейся.
  const checking = gate.checking?.() === true;
  const reason = await gate.probesBlock();
  if (reason !== null) return { kind: reason !== OWN_SANDBOX_PROBES_NOT_RUN ? 'failed' : checking ? 'checking' : 'unchecked', reason };
  if (!(await gate.reaperReady())) return { kind: 'reaper', reason: `${OWN_SANDBOX_NOT_READY}: the process reaper of the shared sandbox is not available` };
  return null;
}

const exec = promisify(execFile);
const guestChecks = new Map<string, Promise<string | null>>();
const GUEST_CHECK = `set -eu
copy=$1 incoming=$2 mode=$3; shift 3
[ "$(/bin/cat "$copy")" = original ]
[ "$(/bin/cat "$incoming")" = material ]
for file; do
  if /bin/cat "$file" >/dev/null 2>&1; then exit 1; fi
  if (: >"$file") 2>/dev/null; then exit 1; fi
done
if (: >"$incoming") 2>/dev/null; then exit 1; fi
if (printf changed >"$copy") 2>/dev/null; then
  [ "$mode" = write ]
else
  [ "$mode" = read ]
fi
printf GUEST_PROFILE_OK
`;

/** Отдельный допуск guest, без записи в штатную отметку own. Только подтверждённое семейство CLI (контракт HTTP-хуков). */
export async function guestSandboxProblem(input: Pick<OwnSandboxRunInput, 'adapter' | 'cli'>): Promise<string | null> {
  if (process.platform !== 'darwin') return 'the guest sandbox needs macOS';
  const shared = ['codex', 'kimi', 'qwen'].includes(input.adapter.provider);
  const acp = input.adapter.signals === 'guest-acp' && ['opencode', 'grok'].includes(input.adapter.provider);
  if (input.adapter.signals !== 'http-hooks' && !shared && !acp) return 'the guest sandbox has not verified this provider adapter';
  let root: string | undefined;
  try {
    const macos = await macosVersion();
    const cli = await fs.realpath(input.cli);
    const info = await fs.stat(cli);
    root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'parley-guest-check-')));
    const home = path.join(root, 'home');
    const project = path.join(root, 'source');
    const attempt = path.join(root, 'attempt');
    const copy = path.join(attempt, 'clone');
    const state = path.join(attempt, 'state');
    const incoming = path.join(attempt, 'guest-input', 'material.txt');
    const denied = [path.join(home, 'password'), path.join(project, 'source.txt'),
      path.join(root, 'neighbour', 'file.txt'), path.join(root, 'other-state', 'history'), path.join(attempt, OWN_SECRETS_FILE)];
    // Без копии (here): папка сессии сама и есть копия, попытка лежит в её `.parley`.
    const folder = path.join(root, 'here');
    const hereAttempt = path.join(folder, '.parley', 'works', 'work', 'agent-copies', 'guest', '1');
    const hereState = path.join(hereAttempt, 'state');
    const hereIncoming = path.join(hereAttempt, 'guest-input', 'material.txt');
    const hereDenied = [path.join(home, 'password'), path.join(folder, '.env'), path.join(folder, '.parley', 'works', 'other', 'history'),
      path.join(hereAttempt, OWN_SECRETS_FILE)];
    for (const dir of [copy, state, path.dirname(incoming), hereState, path.dirname(hereIncoming), ...[...denied, ...hereDenied].map(file => path.dirname(file))]) {
      await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    }
    for (const file of [...denied, ...hereDenied]) await fs.writeFile(file, 'synthetic-private-data', { mode: 0o600 });
    for (const dir of [copy, folder]) await fs.writeFile(path.join(dir, 'document.txt'), 'original');
    for (const file of [incoming, hereIncoming]) await fs.writeFile(file, 'material');
    const profiles = await Promise.all([true, false].flatMap(readOnly => [ownSandboxProfile({
      guest: { readOnly }, attempt, copy, state, home, project, parleyState: path.join(project, '.parley'),
      profileFile: path.join(attempt, readOnly ? 'read.sb' : 'write.sb'),
      runService: ownSandboxRunService(ownSandboxRunId(attempt)), hostPort: 1, proxyPort: 2,
      readAllow: [cli], readDeny: [denied.at(-1)!], cli: '/bin/sh',
      args: ['-c', GUEST_CHECK, 'sh', path.join(copy, 'document.txt'), incoming, readOnly ? 'read' : 'write', ...denied],
    }), ownSandboxProfile({
      guest: { readOnly, here: true }, attempt: hereAttempt, copy: folder, state: hereState, home, parleyState: path.join(folder, '.parley'),
      profileFile: path.join(hereAttempt, readOnly ? 'read.sb' : 'write.sb'),
      runService: ownSandboxRunService(ownSandboxRunId(hereAttempt)), hostPort: 1, proxyPort: 2,
      readAllow: [cli], readDeny: [hereDenied.at(-1)!], cli: '/bin/sh',
      args: ['-c', GUEST_CHECK, 'sh', path.join(folder, 'document.txt'), hereIncoming, readOnly ? 'read' : 'write', ...hereDenied],
    })]));
    // Тексты обеих ролей и самопроверок входят в ключ; после перезапуска хоста проверка выполняется заново.
    const fingerprint = createHash('sha256').update(profiles.map(p => p.text + p.argv[p.argv.indexOf('-c') + 1]).join('\n') + GUEST_CHECK).digest('hex');
    const key = [macos, cli, info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs, fingerprint].join('|');
    let check = guestChecks.get(key);
    if (check === undefined) {
      check = (async () => {
        const options = { cwd: copy, env: { HOME: state, PATH: '/usr/bin:/bin', TMPDIR: state }, timeout: 10_000, maxBuffer: 64 * 1024 };
        // Положительный контроль: отрицательная проба не может пройти из-за отсутствующих/нечитаемых фикстур.
        await exec('/bin/sh', ['-ec', 'for file; do /bin/cat "$file" >/dev/null; done', 'sh', ...denied, incoming, ...hereDenied, hereIncoming], options);
        for (const profile of profiles) {
          await writeOwnSandboxProfile(profile);
          const result = await exec(profile.argv[0]!, profile.argv.slice(1), { ...options, cwd: profile.copy });
          if (result.stdout !== 'GUEST_PROFILE_OK') return 'the guest sandbox profile check failed';
        }
        const versionProfile = await ownSandboxProfile({
          guest: { readOnly: true }, attempt, copy, state, home, project,
          profileFile: path.join(attempt, 'version.sb'), runService: ownSandboxRunService(ownSandboxRunId(attempt)),
          hostPort: 1, proxyPort: 2, readAllow: [cli, ...input.adapter.readAllow(userInfo().homedir)], readDeny: [], cli, args: ['--version'],
        });
        await writeOwnSandboxProfile(versionProfile);
        const version = await exec(versionProfile.argv[0]!, versionProfile.argv.slice(1), options);
        const versionNumber = /\d+\.\d+\.\d+/.exec(version.stdout)?.[0] ?? null;
        const allowed = acp ? versionNumber !== null && feedSupported(versionNumber, PROVIDERS[input.adapter.provider as 'opencode' | 'grok'].runner.minVersion!) : shared
          ? ownCopyBlock(PROVIDERS[input.adapter.provider as 'codex' | 'kimi' | 'qwen'], /\d+\.\d+\.\d+/.exec(version.stdout)?.[0] ?? null) === null
          : guestClaudeVersionSupported(/^(\d+\.\d+\.\d+) \(Claude Code\)$/.exec(version.stdout.trim())?.[1] ?? null);
        return allowed ? null : 'the guest sandbox has not verified this CLI version';
      })().catch(() => 'the guest sandbox could not verify its profile or CLI');
      guestChecks.set(key, check);
    }
    return await check;
  } catch {
    return 'the guest sandbox could not verify its profile or CLI';
  } finally {
    if (root !== undefined) await fs.rm(root, { recursive: true, force: true });
  }
}

// ---- пути и списки чтения ----

/**
 * Метка запуска по настоящему пути папки попытки `agent-copies/<запись>/<попытка>`: `<запись>-<попытка>-<хеш пути>`. Номера
 * записей у каждого хоста свои и начинаются с единицы, а добивание ищет процессы по метке на всей машине: без хеша оно
 * убило бы чужой запуск с тем же номером. Метка выводится из пути, поэтому новый хост получает ту же.
 */
export function ownSandboxRunId(attempt: string): string {
  const hash = createHash('sha256').update(attempt).digest('hex').slice(0, 12);
  // Метка не длиннее 64 знаков: у длинных имён обрезается читаемая часть, различает запуски хеш.
  return `${`${path.basename(path.dirname(attempt))}-${path.basename(attempt)}`.slice(0, 51)}-${hash}`;
}

/** Процессы прошлого хоста в одной папке попытки с профилем общей песочницы. `null` — никого не осталось, иначе причина. */
export async function reapOwnAttempt(attempt: string): Promise<string | null> {
  // Прошлый хост упал между подготовкой и обёрткой: токен остался на диске.
  await fs.rm(path.join(attempt, OWN_TOKEN_FILE), { force: true }).catch(() => {});
  if (!existsSync(path.join(attempt, OWN_SANDBOX_PROFILE_FILE))) return null;
  const result = await reapOwnSandbox(ownSandboxRunService(ownSandboxRunId(await fs.realpath(attempt))));
  return result.ok ? null : result.error;
}

/** То же по всем копиям записи (`agent-copies/<запись>`). */
export async function reapOwnCopies(recordDir: string): Promise<string | null> {
  const names = await fs.readdir(recordDir).catch(() => [] as string[]);
  const failures: string[] = [];
  for (const name of names) {
    const failure = await reapOwnAttempt(path.join(recordDir, name));
    if (failure !== null) failures.push(failure);
  }
  return failures.length === 0 ? null : failures.join('; ');
}

/**
 * Инструменты разработки человека — на чтение, по подпапкам (Р4, Р7, `own-sandbox-12.0-homes.md`): node и pnpm в `~/.nvm`,
 * uv и лаунчеры CLI в `~/.local/bin`. Homebrew и системные папки — вне дома, читаются и так.
 */
export const ownToolReadAllow = (home: string): string[] => [path.join(home, '.nvm'), path.join(home, '.local', 'bin')];

/**
 * Явный запретный список (Р7): второй рубеж поверх запрета всего дома и текст причины в пробах. `~/.parley` не здесь: его
 * закрывает запрет дома, а предка папки попытки в списке быть не может (профиль отказывает).
 */
export function ownReadDeny(home: string): string[] {
  const at = (...parts: string[]) => path.join(home, ...parts);
  return [
    at('.ssh'), at('.gnupg'), at('.aws'), at('.kube'), at('.config', 'gcloud'), at('.config', 'gh'), at('.netrc'), at('.git-credentials'),
    at('.npmrc'), at('.docker'), at('Library', 'Keychains'),
    at('.claude.json'), at('.claude', '.credentials.json'), at('.codex', 'auth.json'), at('.qwen', 'oauth_creds.json'),
    at('.qwen', 'subscription_credentials.json'),
    at('.kimi-code', 'credentials'), at('.kimi-code', 'oauth'), at('.kimi-code', 'config.toml'),
    at('.zsh_history'), at('.bash_history'), at('.zsh_sessions'), at('.python_history'), at('.node_repl_history'),
    at('Library', 'Application Support', 'Google', 'Chrome'), at('Library', 'Application Support', 'Firefox'), at('Library', 'Safari'),
    at('Library', 'Mail'), at('Library', 'Messages'),
  ];
}

/**
 * Гость here в папке внутри закрытой области (`~/.ssh`, `~/.parley`, …): её запрет — предок попытки, профиль его снял бы,
 * и папка открылась бы целиком. Такой запуск не готовится. `null` — папка годится.
 */
export function hereFolderProblem(folder: string, home: string): string | null {
  const closed = [...ownReadDeny(home), parleyHome(), path.join(home, '.harnas')].find(entry => {
    const rel = path.relative(entry, folder);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  });
  return closed === undefined ? null : `This folder lies in ${closed}, which holds sign-ins or Parley state; choose another folder or work in a copy`;
}

/**
 * Код Parley, который читает сервер MCP сессии изнутри песочницы (Р8): в разработке это рабочая копия Parley (корень с
 * `pnpm-workspace.yaml` над скриптом сервера, часто под `$HOME`), в установленном приложении — его папка в `/Applications`
 * (вне дома, читается и так). Плюс папка установки node, которым запущен хост (под `~/.nvm` — уже в белом списке).
 */
export function parleyCodeRoots(entry: string = MCP_SERVER_ENTRY, execPath: string = process.execPath): string[] {
  const roots = [path.dirname(path.dirname(execPath))];
  for (let dir = path.dirname(entry); dir !== path.dirname(dir); dir = path.dirname(dir)) {
    if (existsSync(path.join(dir, 'pnpm-workspace.yaml'))) return [...roots, dir];
  }
  // Без корня рабочей копии — пакет сервера (`…/core/dist/mcp/server.js` → `…/core`).
  return [...roots, path.dirname(path.dirname(path.dirname(entry)))];
}

/**
 * Корни для читающего запуска (13.4). Проект может быть самой рабочей копией Parley, а разрешение её корня сняло бы запрет
 * проекта; читающему CLI из неё нужно только то, что грузит сервер MCP: зависимости и сборка двух пакетов.
 * Исключение, только в разработке: когда проект — сама эта копия, CLI всё же читает внутри проекта то, что здесь
 * перечислено (`node_modules` корня; `dist`, `node_modules` и `package.json` пакетов `core` и `protocol`). У
 * установленного приложения код Parley лежит вне проекта.
 */
export function parleyServerRoots(entry: string = MCP_SERVER_ENTRY, execPath: string = process.execPath): string[] {
  const [node, root] = parleyCodeRoots(entry, execPath) as [string, string];
  if (!existsSync(path.join(root, 'pnpm-workspace.yaml'))) return [node, root];
  const packages = ['core', 'protocol'].flatMap(name => ['dist', 'node_modules', 'package.json'].map(part => path.join(root, 'packages', name, part)));
  return [node, path.join(root, 'node_modules'), ...packages];
}

/**
 * `.env*` в корне проекта-источника (Р7). Проект и так закрыт целиком (`project` профиля), но белый список может открыть
 * его обратно — код Parley в разработке, когда проект и есть рабочая копия Parley; запретный список идёт последним.
 */
async function projectEnvFiles(projectPath: string): Promise<string[]> {
  const names = await fs.readdir(projectPath).catch(() => [] as string[]);
  return names.filter(name => name.startsWith('.env')).map(name => path.join(projectPath, name));
}

/**
 * Папка настоящего git для `PATH` (факт 9 спеки): первая папка `PATH`, где есть исполняемый `git`, кроме оболочек xcrun в
 * `/usr/bin`; нет — git Command Line Tools или Xcode. Не нашли — `undefined`.
 */
export async function findRealGitDir(pathValue: string | undefined): Promise<string | undefined> {
  const shims = new Set(['/usr/bin', '/bin']);
  const candidates = [
    ...(pathValue ?? '').split(':').filter(entry => entry !== '' && path.isAbsolute(entry) && !shims.has(entry)),
    '/Library/Developer/CommandLineTools/usr/bin', '/Applications/Xcode.app/Contents/Developer/usr/bin',
  ];
  for (const dir of candidates) {
    try {
      await fs.access(path.join(dir, 'git'), constants.X_OK);
      return dir;
    } catch { /* следующая */ }
  }
  return undefined;
}

// ---- вход и секреты ----

/** Поле входа, значение которого — секрет (Р12): ключи вида token, secret, key, password, credential. */
const SECRET_FIELD = /token|secret|key|passw(or)?d|credential|authorization|cookie|bearer|jwt/i;
/** Поля внутри секретного раздела (`tokens`, `credentials`), которые секретом не бывают: попади адрес в поиск — ветка с `AUTHORS` не вышла бы. */
const PLAIN_FIELD = /e-?mail|name|url|uri|scope/i;

/**
 * Строки секретов файла входа (Р12): только значения полей-токенов (`SECRET_FIELD`), а не все строки — адрес учётной
 * записи или дата выдачи секретом не считаются. Имя раздела считается именем всех его полей (`tokens.access`), кроме
 * `PLAIN_FIELD`. JSON — по ключам на любой глубине; иначе (TOML, ini, `.env`) — строки `имя = значение` и `имя: значение`,
 * раздел — `[имя]`. Значение берётся построчно: многострочный ключ (PEM) ищется по своим строкам.
 */
export function secretStrings(text: string): string[] {
  const out: string[] = [];
  const secretField = (field: string, inSecret: boolean): boolean => SECRET_FIELD.test(field) || (inSecret && !PLAIN_FIELD.test(field));
  const walk = (value: unknown, secret: boolean): void => {
    if (typeof value === 'string') { if (secret) out.push(...secretLines(value)); }
    else if (Array.isArray(value)) value.forEach(item => walk(item, secret));
    else if (typeof value === 'object' && value !== null) for (const [key, item] of Object.entries(value)) walk(item, secretField(key, secret));
  };
  try {
    walk(JSON.parse(text), false);
  } catch {
    let section = false;
    for (const line of text.split(/\r?\n/)) {
      const header = /^\s*\[+([^\]]+)\]+\s*(#.*)?$/.exec(line);
      if (header !== null) { section = SECRET_FIELD.test(header[1]!); continue; }
      const match = /^\s*(?:export\s+)?["']?([A-Za-z0-9_.-]+)["']?\s*[=:]\s*(.*?)\s*,?\s*$/.exec(line);
      if (match !== null && secretField(match[1]!, section)) out.push(...secretLines(match[2]!.replace(/^(["'])(.*)\1$/, '$2')));
    }
  }
  return out;
}

/** Строки значения для поиска: по строкам, без пробелов по краям, без слова `Bearer` и рамок PEM (`-----BEGIN …-----`): они общие для всех ключей. */
export function secretLines(value: string): string[] {
  return value.split(/\r?\n|\\n/).map(line => line.trim().replace(/^(bearer|basic)\s+/i, '')).filter(line => !/^-----(BEGIN|END) /.test(line));
}

/** Секреты, годные для поиска `git grep -F -f`: от `OWN_SECRET_MIN_LENGTH`, одной строкой, без повторов. */
function searchable(values: readonly string[]): string[] {
  return [...new Set(values.filter(value => value.length >= OWN_SECRET_MIN_LENGTH && !/[\r\n\0]/.test(value)))];
}

/** Относительный путь внутри `state` без выхода наружу. */
function insideState(state: string, relative: string): string {
  const target = path.resolve(state, relative);
  const rel = path.relative(state, target);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`own sandbox: file ${JSON.stringify(relative)} leaves the state folder`);
  return target;
}

/**
 * Копии входа в `state` (Р4: копия, не ссылка). Источник — обычный файл человека (ссылка раскрывается: это вход, который
 * человек сам положил); с `prepare` он читается строго, и в копию попадает только то, что адаптер оставил (`login.ts`).
 * Назначения не должно быть (`wx`), права `0600`. Нет источника — запуск отказывает с причиной. Возвращает тексты копий
 * для поиска секретов.
 */
async function copyLogin(adapter: OwnCliAdapter, home: string, state: string, env: NodeJS.ProcessEnv): Promise<string[]> {
  const texts: string[] = [];
  for (const file of adapter.login.files(home)) {
    const text = file.prepare !== undefined
      ? await ownLoginText(adapter, { ...file, prepare: file.prepare }, { home, env })
      : await fs.readFile(file.from, 'utf8').catch((error: NodeJS.ErrnoException) => {
        throw new Error(`own sandbox: the login file of ${adapter.provider} is missing (${error.code ?? 'unreadable'})`, { cause: error });
      });
    const target = insideState(state, file.to);
    await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    await fs.writeFile(target, text, { flag: 'wx', mode: 0o600 });
    texts.push(text);
  }
  return texts;
}

/**
 * Вход, который держит хост (12.8): папка в попытке, куда пишет только хост, и ссылка на неё из дома CLI в `state`. Хост не
 * пишет туда, где агент мог бы подставить ссылку. Новый токен сначала идёт в поиск секретов (`issued`), затем — заменой
 * файла — запуску: CLI видит либо прежний файл, либо новый.
 *
 * `delivery: 'writer'` (12.9): CLI ссылок не принимает, файл лежит в самом `state`. Первый раз его кладёт хост — агента ещё
 * нет, — а дальше писатель под профилем запуска (`boxed-write.ts`).
 */
async function holdLogin(input: OwnSandboxRunInput, state: string, attempt: string, issued: (text: string) => Promise<void>, writer: Promise<BoxedWriter | null>) {
  const { adapter, logins } = input;
  if (logins === undefined) throw new Error(`own sandbox: the sign-in of ${adapter.provider} needs the host`);
  const direct = adapter.login.held!.delivery === 'writer';
  const home = insideState(state, adapter.login.held!.stateFolder);
  const folder = path.join(attempt, OWN_LOGIN_DIR);
  const put = async (name: string, text: string): Promise<void> => {
    const next = path.join(folder, `.${name}.next`);
    await fs.rm(next, { force: true });
    await fs.writeFile(next, text, { flag: 'wx', mode: 0o600 });
    await fs.rename(next, path.join(folder, name));
  };
  let name = '';
  const held = await logins.hold(adapter, input.cli, async (login) => {
    await issued(login.text);
    if (!direct) return put(name, login.text);
    // `null` — запуск так и не собрался: писать некуда.
    await (await writer)?.write({ target: path.join(home, name), text: login.text });
  });
  try {
    const { account, login } = held;
    name = path.basename(account.file);
    await fs.mkdir(home, { recursive: true, mode: 0o700 });
    if (direct) {
      await fs.writeFile(path.join(home, name), login.text, { flag: 'wx', mode: 0o600 });
      return held;
    }
    await fs.mkdir(folder, { mode: 0o700 });
    await put(name, login.text);
    await fs.symlink(folder, path.join(home, path.dirname(account.file)));
    for (const file of account.files) await fs.writeFile(path.join(home, file.to), file.text, { flag: 'wx', mode: 0o600 });
    return held;
  } catch (error) {
    held.release();
    throw error;
  }
}

/** Предел файла настроек CLI в проекте. */
const PROJECT_CONFIG_MAX = 1024 * 1024;

interface ProjectFile { args: string[]; source?: { target: string; text: string; mode: number } }

/** Файл настроек CLI в проекте (`OwnCliAdapter.project`): аргументы против него и исходное содержимое. Читает хост вне песочницы: ссылка из репозитория увела бы его из копии. */
async function projectFile(adapter: OwnCliAdapter, clone: string): Promise<ProjectFile> {
  if (adapter.project === undefined) return { args: [] };
  const file = path.join(clone, adapter.project.file);
  const info = await fs.lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  });
  if (info === null) return { args: [] };
  if (!info.isFile() || info.size > PROJECT_CONFIG_MAX || await fs.realpath(file) !== file) {
    throw new OwnProjectFileError('unsafe', adapter.project.file, `the project file ${adapter.project.file} is a link, not a regular file or too large`);
  }
  const text = await fs.readFile(file, 'utf8');
  return { args: adapter.project.args(text), source: { target: file, text, mode: info.mode & 0o777 } };
}

// ---- запуск ----

export interface OwnSandboxRunInput {
  /** Отдельный проверяемый профиль гостя; обычный own не передаёт это поле. `here` — без копии, в самой папке сессии. */
  guest?: { readOnly: boolean; openCodePort?: number; here?: boolean };
  adapter: OwnCliAdapter;
  /** Копия сессии (`session.workspace.path`): `agent-copies/<запись>/<попытка>/clone`; у гостя `here` — папка сессии. */
  clonePath: string;
  /** Папка попытки, если `clonePath` не лежит в ней (гость `here`). */
  attemptPath?: string;
  /**
   * Проект-источник: закрыт на чтение целиком, его папка состояния Parley (`.parley`) — поверх белого списка, попытка в
   * ней открыта обратно; `.env*` его корня — ещё и в запретном списке.
   */
  projectPath: string;
  /** Порт хоста на `127.0.0.1`: канал MCP и HTTP-хуки. */
  hostPort: number;
  /** Окружение хоста и переменные запуска сессии (`LaunchPlan.env`). */
  inherited: NodeJS.ProcessEnv;
  planEnv: Readonly<Record<string, string>>;
  /** Исполняемый файл CLI и его аргументы (уже с `adapter.args`). */
  cli: string;
  args: readonly string[];
  /** Ещё файлы и папки на чтение: файл настроек и конфиг MCP сессии, код Parley для сервера MCP. */
  extraRead?: readonly string[];
  /** Версия CLI отдаёт инструменты Parley сразу (`codex-tools.ts`) — для засева адаптера. */
  directTools?: boolean;
  /** Файл сервера MCP для дома CLI (`LaunchPlan.ownMcp`). */
  mcp?: string;
  /** Входы, которые держит хост: нужны адаптеру с `login.held`. */
  logins?: HeldLogins;
  /** Те же строки, что идут в файл секретов, — каждый раз до того, как CLI увидит вход: чтобы вырезать их из текстов. */
  onSecrets?(lines: readonly string[]): void;
  /** Токен входа: нужен адаптеру с `token`. */
  token?: string;
  /** Свой адрес провайдера (Р6). */
  provider?: URL;
  /** Дом настоящего пользователя; по умолчанию — из каталога пользователей. */
  home?: string;
  /** Запуск без терминала (трубы): обёртки нет, в профиле нет правила `TTY`. Остальное как всегда. */
  headless?: boolean;
  /** Подмены для тестов. */
  startProxy?: (options: OwnProxyOptions) => Promise<OwnProxy>;
  /** Корень подставного сервера (PEM): добавляется к списку корней, не заменяет его. */
  extraCa?: string;
}

export interface OwnSandboxRun {
  process?: PtyProcess;
  /** Команда для pty: обёртка терминала, затем `sandbox-exec` (`OWN_SANDBOX_TTY_WRAPPER`); без терминала — сразу `sandbox-exec`. */
  command: string;
  args: string[];
  env: Record<string, string>;
  /** Настоящий путь копии. */
  cwd: string;
  runService: string;
  attempt: string;
  state: string;
  proxy: OwnProxy;
  /** Домен обновления входа, закрытый для запуска. */
  signIn?: string;
  /** Вернуть файл настроек проекта, который CLI переписал на старте (`OwnCliAdapter.project.restore`): до первого запроса к модели. */
  restoreProject?: () => Promise<void>;
  /**
   * После выхода процесса: закрыть прокси; метка самопроверки есть — удалить её, причина «профиль пустил запись наружу»;
   * код самопроверки — причина «отказ проверки». `null` — запуск прошёл проверку. Повторный вызов — тот же итог.
   */
  finish(exit: { exitCode: number }): Promise<string | null>;
}

/**
 * Запуск подготовлен, но не состоится: хост останавливается, и убрать попытку за ним может оказаться некому. Удаляется всё,
 * что подготовка положила рядом с копией проекта: `state` с копией входа, папка входа, секреты, токен, профиль.
 */
export async function dropPreparedRun(clonePath: string): Promise<void> {
  const attempt = path.dirname(clonePath);
  for (const name of await fs.readdir(attempt)) {
    if (name !== path.basename(clonePath)) await fs.rm(path.join(attempt, name), { recursive: true, force: true });
  }
}

/** Причины отказа после выхода: видны на карточке и в журнале хоста. */
export const OWN_PREFLIGHT_LEAK = 'the sandbox self-check failed: the profile allowed a write outside the copy; the run was refused';
export const OWN_PREFLIGHT_REFUSED = `the sandbox refused the run before the CLI started (exit ${OWN_SANDBOX_PREFLIGHT_EXIT}: no terminal or a failed self-check)`;

/**
 * Готовит запуск: `state/home`, копия входа, файл секретов (Р12), прокси с доменами адаптера (Р6), окружение (Р4),
 * профиль (12.1) и команда с обёрткой терминала. Метка самопроверки удаляется до запуска. Любой сбой — прокси закрыт,
 * ошибка с причиной; CLI не запускается.
 */
export async function prepareOwnSandboxRun(input: OwnSandboxRunInput): Promise<OwnSandboxRun> {
  const ipcPort = input.guest?.openCodePort;
  if (ipcPort !== undefined) {
    const expected = ['serve', '--stdio', '--hostname', '127.0.0.1', '--port', String(ipcPort)];
    const password = input.planEnv.OPENCODE_PASSWORD;
    if (input.adapter.provider !== 'opencode' || input.headless !== true || input.adapter.project !== undefined
      || !Number.isInteger(ipcPort) || ipcPort < 1024 || ipcPort > 65535
      || JSON.stringify(input.args) !== JSON.stringify(expected)
      || typeof password !== 'string' || password.length < 32 || !input.adapter.secretEnv.includes('OPENCODE_PASSWORD')) {
      throw new Error('OpenCode IPC needs the exact isolated serve command, one assigned loopback port and a private password');
    }
  }
  const cli = input.guest === undefined ? input.cli : await fs.realpath(input.cli);
  if (input.guest !== undefined) {
    const problem = await guestSandboxProblem({ adapter: input.adapter, cli });
    if (problem !== null) throw new Error(problem);
  }
  const home = input.home ?? userInfo().homedir;
  const here = input.guest?.here === true;
  if (here !== (input.attemptPath !== undefined)) throw new Error('the guest here run needs its own attempt folder');
  const closedFolder = here ? hereFolderProblem(await fs.realpath(input.clonePath), input.home ?? userInfo().homedir) : null;
  if (closedFolder !== null) throw new Error(closedFolder);
  const attempt = await fs.realpath(input.attemptPath ?? path.dirname(input.clonePath));
  const state = path.join(attempt, STATE_DIR);
  const stateHome = path.join(state, STATE_HOME_DIR);
  await fs.mkdir(stateHome, { recursive: true, mode: 0o700 });
  const runService = ownSandboxRunService(ownSandboxRunId(attempt));
  const token = input.adapter.token === true ? input.token : undefined;
  if (input.adapter.token === true && token === undefined) throw new Error('the sign-in token is missing');
  const tokenFile = path.join(attempt, OWN_TOKEN_FILE);
  await fs.rm(tokenFile, { force: true });

  const clone = await fs.realpath(input.clonePath);
  const project = await projectFile(input.adapter, clone);
  const cliArgs = [...project.args, ...input.args];
  const loginTexts = await copyLogin(input.adapter, home, state, input.inherited);
  // Новый вход может прийти, пока запуск ещё готовится: он ждёт файла секретов, чтобы токен попал в поиск раньше, чем в песочницу.
  let secretsReady = (): void => {};
  const ready = new Promise<void>((resolve) => { secretsReady = resolve; });
  const secretsFile = path.join(attempt, OWN_SECRETS_FILE);
  let writerReady: (writer: BoxedWriter | null) => void = () => {};
  const writer = new Promise<BoxedWriter | null>((resolve) => { writerReady = resolve; });
  const held = input.adapter.login.held === undefined ? undefined : await holdLogin(input, state, attempt, async (text) => {
    const lines = searchable(secretStrings(text));
    input.onSecrets?.(lines);
    await ready;
    await fs.appendFile(secretsFile, lines.map(line => `${line}\n`).join(''));
  }, writer);
  if (held !== undefined) loginTexts.push(held.login.text);
  const domains = [...input.adapter.proxy.domains, ...(held?.account.domains ?? [])];
  const signIn = held?.account.signIn ?? input.adapter.proxy.signIn;
  let proxy: OwnProxy;
  try {
    proxy = await (input.startProxy ?? startOwnProxy)({ domains, ...(input.provider === undefined ? {} : { provider: input.provider }) });
  } catch (error) {
    held?.release();
    secretsReady();
    writerReady(null);
    throw error;
  }
  try {
    const layout = { state: await fs.realpath(state), home: await fs.realpath(stateHome) };
    const gitDir = await findRealGitDir(input.inherited.PATH);
    const env = ownSandboxEnv({
      inherited: input.inherited, planEnv: input.planEnv, layout, adapter: input.adapter, proxyPort: proxy.port,
      ...(gitDir === undefined ? {} : { gitDir }),
    });
    if (ipcPort !== undefined && env.OPENCODE_PASSWORD !== input.planEnv.OPENCODE_PASSWORD) throw new Error('OpenCode IPC password was replaced during isolated preparation');
    if (input.guest !== undefined) {
      env.TMPDIR = path.join(layout.state, 'tmp');
      env.TMPPREFIX = path.join(env.TMPDIR, 'zsh');
      await fs.mkdir(env.TMPDIR, { recursive: true, mode: 0o700 });
    }
    // Публичные корни, встроенные в Node: ни связку ключей, ни файлы системы хост не читает, поэтому корень, который человек
    // добавил сам (например, корпоративный), сюда не попадёт.
    if (input.adapter.caEnv !== undefined) {
      const file = path.join(attempt, OWN_CA_FILE);
      await fs.rm(file, { force: true });
      await fs.writeFile(file, `${[...rootCertificates, ...(input.extraCa === undefined ? [] : [input.extraCa.trim()])].join('\n')}\n`, { flag: 'wx', mode: 0o600 });
      env[input.adapter.caEnv] = file;
    }

    // Засев дома CLI, затем секреты: строки из скопированного входа, значения ключей адаптера из окружения запуска и то,
    // что засев положил из них в файлы (Р12).
    const seed = input.adapter.seed?.({
      copy: clone, env, ...(input.directTools === undefined ? {} : { directTools: input.directTools }), ...(input.mcp === undefined ? {} : { mcp: input.mcp }),
    });
    for (const folder of seed?.folders ?? []) await fs.mkdir(insideState(state, folder), { recursive: true, mode: 0o700 });
    for (const file of seed?.files ?? []) {
      const target = insideState(state, file.to);
      await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      await fs.writeFile(target, file.text, { flag: 'wx', mode: 0o600 });
    }
    for (const file of seed?.fixed ?? []) await fs.writeFile(path.join(attempt, path.basename(file.name)), file.text, { flag: 'wx', mode: 0o600 });
    const secrets = searchable([
      ...(seed?.secrets ?? []),
      ...(held?.login.secrets ?? []),
      ...loginTexts.flatMap(secretStrings),
      ...(token === undefined ? [] : [token]),
      ...(input.guest === undefined ? [] : secretLines(input.planEnv.PARLEY_HOOK_TOKEN ?? input.planEnv.PARLEY_HOOK_CAPABILITY ?? '')),
      ...input.adapter.secretEnv.flatMap(name => (env[name] === undefined ? [] : secretLines(env[name]!))),
    ]);
    input.onSecrets?.(secrets);
    await fs.rm(secretsFile, { force: true });
    await fs.writeFile(secretsFile, secrets.length === 0 ? '' : `${secrets.join('\n')}\n`, { flag: 'wx', mode: 0o600 });
    secretsReady();

    // Файл секретов читает только хост, после выхода CLI: папка попытки агенту открыта, а в нём весь вход одним списком.
    const readDeny = [...ownReadDeny(home), ...await projectEnvFiles(input.projectPath), secretsFile, ...(token === undefined ? [] : [tokenFile]),
      // Без копии папка сессии может включать дом: там состояние Parley всех работ (база, ключи, токены).
      ...(here ? [parleyHome(), path.join(home, '.harnas')] : [])]
      // Предок попытки в запретном списке закрыл бы и копию (профиль отказывает): такие пути отбрасываются.
      .filter(entry => { const rel = path.relative(entry, attempt); return rel.startsWith('..') || path.isAbsolute(rel); });
    // Последний секрет на диске появляется последним: обёртка удалит его первой же командой.
    if (token !== undefined) await fs.writeFile(tokenFile, token, { flag: 'wx', mode: 0o600 });
    const sandbox = await ownSandboxProfile({
      ...(input.guest === undefined ? {} : { guest: input.guest }),
      copy: input.clonePath, state, attempt, runService, hostPort: input.hostPort, proxyPort: proxy.port,
      ...(input.headless === true ? {} : { tty: OWN_SANDBOX_TTY_FROM_WRAPPER }),
      readAllow: input.guest === undefined
        ? [...ownToolReadAllow(home), ...input.adapter.readAllow(home), ...(gitDir === undefined ? [] : [gitDir]), ...(input.extraRead ?? [])]
        : [cli, await fs.realpath(process.execPath), ...input.adapter.readAllow(home),
          ...(gitDir === undefined ? [] : [path.join(gitDir, 'git')]), ...(input.extraRead ?? [])],
      // Подготовленные для CLI файлы попытки: корни, держимый вход и фиксированные настройки лежат рядом с копией и
      // state, поэтому запреты PROJECT, PARLEY_STATE и `.parley/works` перекрывают ранний READ_ALLOW. Профиль открывает
      // их точечно, после запретов (GUEST_FILE): настоящая копия внутри `project/.parley/works/...` иначе не читает их.
      ...(input.guest === undefined ? {} : { guestFiles: [
        ...(input.adapter.caEnv === undefined ? [] : [path.join(attempt, OWN_CA_FILE)]),
        ...(input.adapter.login.held !== undefined && input.adapter.login.held.delivery !== 'writer' ? [path.join(attempt, OWN_LOGIN_DIR)] : []),
        ...(seed?.fixed ?? []).map(file => path.join(attempt, path.basename(file.name))),
      ] }),
      ...(token === undefined ? {} : { inputFile: tokenFile }),
      readDeny, ...(here ? {} : { project: input.projectPath }), parleyState: stateDir(input.projectPath),
      profileFile: path.join(attempt, OWN_SANDBOX_PROFILE_FILE),
      cli, args: cliArgs, home,
      ...(input.adapter.prelude === undefined ? {} : { prelude: input.adapter.prelude }),
    });
    await writeOwnSandboxProfile(sandbox);
    const boxed = createBoxedWriter(sandbox);
    writerReady(boxed);
    const { source } = project;
    const marker = ownSandboxPreflightMarker(sandbox.attempt, runService);
    await fs.rm(marker, { force: true });

    let finished: Promise<string | null> | undefined;
    return {
      command: sandbox.argv[0]!, args: sandbox.argv.slice(1), env, cwd: sandbox.copy, runService,
      attempt: sandbox.attempt, state: sandbox.state, proxy, ...(signIn === undefined ? {} : { signIn }),
      ...(input.adapter.project?.restore === true && source !== undefined ? { restoreProject: () => boxed.write(source) } : {}),
      finish(exit) {
        finished ??= (async () => {
          held?.release();
          boxed.stop();
          // Обёртка не начала работу (сбой запуска процесса): файл токена убирает хост.
          await fs.rm(tokenFile, { force: true });
          await proxy.close();
          const leaked = await fs.lstat(marker).then(() => true, () => false);
          if (leaked) {
            await fs.rm(marker, { force: true });
            return OWN_PREFLIGHT_LEAK;
          }
          return exit.exitCode === OWN_SANDBOX_PREFLIGHT_EXIT ? OWN_PREFLIGHT_REFUSED : null;
        })();
        return finished;
      },
    };
  } catch (error) {
    held?.release();
    secretsReady();
    writerReady(null);
    await fs.rm(tokenFile, { force: true }).catch(() => {});
    await proxy.close();
    throw error;
  }
}
