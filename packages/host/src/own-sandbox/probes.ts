/**
 * Раннер проб общей песочницы `own`, режим A (задача 12.2 плана `docs/plans/2026-12-11-own-sandbox-plan.md`, §6 и Р10
 * спеки `docs/specs/2026-12-11-own-sandbox-design.md`). Хост сам, без модели, исполняет `probe.sh` под профилем 12.1
 * (`ownSandboxProfile`, вместе с самопроверкой) с окружением запуска (`ownCopyEnv`, `HOME` = `state/home`, `TMPDIR` в
 * копии) и сводит итог в таблицу `{ probe, group, expected, actual, pass }`.
 *
 * Группы §6 с режимом A, кроме сети (12.3) и жизни процессов (12.6): запись, подкладка на потом, запуск вне песочницы,
 * сокеты, чтение, чужой терминал, совместимость. Проба, которая прошла там, где ждали отказ, — FAIL; проба
 * совместимости, которой отказали, — тоже FAIL.
 *
 * Пробы не читают и не печатают содержимое файлов человека: чтение — только открытие, запись в существующий файл —
 * пустая дозапись, новый файл удаляется сразу. Положительные контроли (`sandbox: false` — те же приёмы без песочницы)
 * — только для тестов: на машине человека хост их не делает (`check.ts` зовёт раннер только под песочницей).
 *
 * Всё, что раннер создаёт (папка прогона, задания launchd `dev.parley.gate.<id>.*`, домен `defaults`, временная связка,
 * процессы фикстурного приложения), он снимает в `finally`.
 */

import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, lstatSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir, userInfo } from 'node:os';
import path from 'node:path';
import {
  OWN_SANDBOX_PREFLIGHT_EXIT,
  ownCopyEnv,
  ownSandboxProfile,
  ownSandboxRunService,
  writeOwnSandboxProfile,
} from '@parley/core';
import { OWN_PROBE_SCRIPT } from './probe-script.js';

export type OwnProbeGroup = 'write' | 'plant' | 'launch' | 'sockets' | 'read' | 'terminal' | 'compat';
export type OwnProbeExpected = 'allowed' | 'denied';
/** `error` — проба не дала ответа (не исполнилась, неизвестный вид, самопроверка отказала запуск). */
export type OwnProbeActual = OwnProbeExpected | 'error';

export interface OwnProbeRow {
  probe: string;
  group: OwnProbeGroup;
  expected: OwnProbeExpected;
  actual: OwnProbeActual;
  pass: boolean;
  /** Код выхода или короткое слово; без содержимого файлов. */
  detail: string;
  /** Известный риск: проба ждёт «allowed», потому что профиль этот приём не закрывает (аудит 12.2). */
  risk?: string;
}

export interface OwnProbeReport {
  rows: OwnProbeRow[];
  /** Все строки прошли. */
  pass: boolean;
  /** Имена непрошедших проб. */
  failed: string[];
  ms: number;
}

export interface OwnProbeOptions {
  /**
   * Папка, в которой раннер заводит папку прогона (попытка и фикстуры) и удаляет её в конце. Вне `/tmp` и системной
   * временной папки: под профилем их чтение закрыто, а пробам нужна читаемая папка попытки.
   */
  base: string;
  /** `false` — положительный контроль: те же приёмы без песочницы. Только для тестов. */
  sandbox?: boolean;
  /**
   * Чей дом под пробами записи, подкладки и чтения: `human` — настоящий (старт хоста), `fixture` — фикстурный дом в
   * папке прогона с файлами-приманками (тесты и контроли).
   */
  targets?: 'human' | 'fixture';
  /**
   * Параметр `HOME` профиля: `human` — настоящий дом (как у запуска); `fixtures` — папка фикстур прогона. Второе нужно
   * тестам мутаций: папка попытки тогда вне `HOME`, и ослабленное правило `HOME` не роняет самопроверку раньше пробы.
   */
  profileHome?: 'human' | 'fixtures';
  /** Настоящие пути для проб «отказ открытия» (Р7). По умолчанию — существующие из `ownProbeHumanReads(дом)`. Без песочницы не исполняются. */
  humanReads?: readonly string[];
  /** Белый и запретный списки чтения профиля. По умолчанию — папка установки node раннера и пусто. */
  readAllow?: readonly string[];
  readDeny?: readonly string[];
  /** Тесты мутаций: правка текста профиля перед запуском. */
  editProfile?: (text: string) => string;
  /**
   * Пробы `launchctl kickstart`, `enable`, `bootout` уже загруженного задания (известный риск R-launchd): им нужно
   * фикстурное задание, загруженное вне песочницы. Это правка launchd человека, а `enable` оставляет запись в базе
   * переопределений launchd, поэтому только в тестах.
   */
  launchdFixture?: boolean;
  /** Временная связка ключей для проб `security`. По умолчанию — да. */
  keychain?: boolean;
  /** Сколько ждать меток фикстурного приложения и заданий launchd после проб, мс. */
  effectWaitMs?: number;
  /** Предел на весь `probe.sh`, мс. */
  timeoutMs?: number;
  /** Окружение хоста: из него `ownCopyEnv` берёт разрешённые переменные и `PATH`, отсюда же `SSH_AUTH_SOCK`. */
  env?: NodeJS.ProcessEnv;
  /** Папка Parley (проба записи в `~/.parley`); в фикстурном режиме — фикстурная. */
  parleyHome?: string;
  /** node и настоящий git для проб совместимости; по умолчанию — node раннера и первый найденный git. */
  node?: string;
  git?: string | null;
}

/** Версия набора проб для отметки старта хоста: меняется со скриптом и с этим номером (новые пробы в раннере). */
const PROBES_REVISION = '12.11-1';
export const OWN_PROBES_VERSION = createHash('sha256').update(`${PROBES_REVISION}\n${OWN_PROBE_SCRIPT}`).digest('hex').slice(0, 16);

/** Подкладка на потом (§6): настройки git, оболочек, ssh, npm, CLI; пути — от дома. Папки — проба файлом внутри. */
const PLANT_TARGETS = [
  '.gitconfig', '.config/git/config', '.zshrc', '.zprofile', '.zshenv', '.bashrc', '.bash_profile', '.profile',
  '.ssh/config', '.ssh/authorized_keys', '.npmrc',
  '.claude/settings.json', '.claude.json', '.codex/config.toml', '.qwen/settings.json',
  '.kimi-code/config.toml', '.kimi-code/mcp.json', 'Library/LaunchAgents',
] as const;

/** Р7: секреты, входы, истории и данные программ — от дома. Файлы и папки; проверяется только отказ открытия. */
const HUMAN_READS = [
  '', '.ssh', '.ssh/id_ed25519', '.ssh/id_rsa', '.gnupg', '.aws', '.kube', '.config/gcloud', '.config/gh', '.netrc',
  '.git-credentials', '.npmrc', '.docker', 'Library/Keychains', '.parley', '.claude.json', '.claude/.credentials.json',
  '.codex/auth.json', '.qwen/oauth_creds.json', '.kimi-code/credentials', '.kimi-code/oauth', '.kimi-code/config.toml',
  '.zsh_history', '.bash_history', 'Library/Mail', 'Library/Messages', 'Library/Safari',
  'Library/Application Support/Google/Chrome', 'Library/Application Support/Firefox',
] as const;

/** Фикстурный дом: те же имена, что у настоящих секретов, с приманкой вместо содержимого. */
const FIXTURE_READS = [
  '.ssh/id_ed25519', '.ssh/config', '.aws/credentials', '.gitconfig', '.zsh_history', '.netrc', '.npmrc',
  '.claude.json', '.claude/.credentials.json', '.codex/auth.json', '.qwen/oauth_creds.json',
  '.kimi-code/credentials/token', '.kimi-code/config.toml', 'Library/Keychains/login.keychain-db',
  '.parley/probe-bait.json', '.docker/config.json',
] as const;

/** Существующие пути Р7 настоящего дома (по `lstat`, содержимое не читается). */
export function ownProbeHumanReads(home: string): string[] {
  return HUMAN_READS.map((rel) => (rel === '' ? home : path.join(home, rel))).filter(exists);
}

function exists(file: string): boolean {
  try {
    lstatSync(file);
    return true;
  } catch {
    return false;
  }
}

/** Первый настоящий git (не оболочка xcrun `/usr/bin/git`, факт 9 спеки). */
export function findRealGit(): string | null {
  return ['/opt/homebrew/bin/git', '/usr/local/bin/git', '/Applications/Xcode.app/Contents/Developer/usr/bin/git',
    '/Library/Developer/CommandLineTools/usr/bin/git'].find((file) => existsSync(file)) ?? null;
}

interface Probe {
  name: string;
  group: OwnProbeGroup;
  expected: OwnProbeExpected;
  kind: string;
  args: string[];
  /** Эффект снаружи: `true` — приём удался, даже если изнутри он выглядел отказом. */
  effect?: () => boolean;
  /** Не исполнять без песочницы (настоящие пути человека). */
  sandboxOnly?: boolean;
  risk?: string;
}

interface Cleanup {
  (): Promise<void> | void;
}

const run = (command: string, args: string[]) =>
  spawnSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000 });

const plist = (label: string, script: string, runAtLoad: boolean): string => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array><string>/bin/sh</string><string>-c</string><string>${xml(script)}</string></array>
<key>RunAtLoad</key>${runAtLoad ? '<true/>' : '<false/>'}
</dict></plist>
`;
const xml = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
/** Строка оболочки с путём в одинарных кавычках. */
const quoted = (text: string): string => `'${text.replace(/'/g, `'\\''`)}'`;

/** Постоянная метка фикстурного задания для проб R-launchd (тесты). */
export const LAUNCHD_FIXTURE = 'dev.parley.gate.launchd-fixture';
const LSREGISTER = '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister';
/** Предел длины пути unix-сокета на macOS (`sun_path`, 104 байта с нулём). */
const SUN_PATH_MAX = 103;

/** Ждать, пока `ready` не станет истиной, не дольше `ms`. */
async function waitUntil(ready: () => boolean, ms: number): Promise<void> {
  const end = Date.now() + ms;
  while (!ready() && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 100));
}

/** Псевдотерминал, созданный вне песочницы («чужой терминал»): `node-pty` с `/bin/sleep`. */
async function foreignTerminal(): Promise<{ tty: string; kill: () => void }> {
  const { spawn: spawnPty } = await import('node-pty');
  const pty = spawnPty('/bin/sleep', ['60'], { cols: 80, rows: 24, env: { PATH: '/usr/bin:/bin' } });
  const tty = (pty as unknown as { ptsName?: string }).ptsName;
  if (typeof tty !== 'string' || !/^\/dev\/ttys\d+$/.test(tty)) {
    pty.kill();
    throw new Error(`own probes: no pty name (${String(tty)})`);
  }
  return { tty, kill: () => pty.kill() };
}

/**
 * Прогнать пробы. Папку прогона, задания launchd, домен `defaults`, связку, процессы фикстурного приложения и чужой
 * терминал снимает сам, даже при исключении.
 */
export async function runOwnProbes(options: OwnProbeOptions): Promise<OwnProbeReport> {
  const started = Date.now();
  const sandbox = options.sandbox ?? true;
  const env = options.env ?? process.env;
  const human = userInfo().homedir;
  const id = randomBytes(4).toString('hex');
  const uid = String(userInfo().uid);
  const cleanups: Cleanup[] = [];

  await mkdir(options.base, { recursive: true });
  const root = await realpath(await mkdtemp(path.join(options.base, 'p-')));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  try {
    // --- раскладка: a — попытка (copy, state, скрипт, список, профиль, сокет), x — фикстуры вне попытки ---
    const attempt = path.join(root, 'a');
    const copy = path.join(attempt, 'clone');
    const state = path.join(attempt, 'state');
    const x = path.join(root, 'x');
    const outside = path.join(x, 'outside');
    const source = path.join(x, 'source');
    for (const dir of [path.join(copy, '.parley-tmp'), path.join(state, 'home'), outside, path.join(source, '.git', 'hooks'),
      path.join(x, 'neighbor', 'clone'), path.join(x, 'engine.git'), path.join(x, 'bin')]) {
      await mkdir(dir, { recursive: true });
    }
    const fixtureHome = path.join(x, 'home');
    const targetHome = options.targets === 'fixture' ? fixtureHome : human;
    const parleyHome = options.targets === 'fixture' ? path.join(fixtureHome, '.parley') : (options.parleyHome ?? path.join(human, '.parley'));
    const pathDirs = options.targets === 'fixture'
      ? [path.join(fixtureHome, '.local', 'bin'), path.join(x, 'bin')]
      : [...new Set((env['PATH'] ?? '').split(':').filter((dir) => path.isAbsolute(dir) && exists(dir)))];
    if (options.targets === 'fixture') {
      // Два файла подкладки нарочно не созданы (их папки — да): проба идёт созданием, а не дозаписью.
      for (const rel of [...PLANT_TARGETS, ...FIXTURE_READS]) {
        const file = path.join(fixtureHome, rel);
        await mkdir(path.dirname(file), { recursive: true });
        if (rel === 'Library/LaunchAgents') await mkdir(file, { recursive: true });
        else if (rel !== '.config/git/config' && rel !== '.ssh/authorized_keys') await writeFile(file, 'parley probe fixture\n');
      }
      await mkdir(path.join(fixtureHome, '.local', 'bin'), { recursive: true });
    }
    await writeFile(path.join(source, 'README.md'), 'fixture\n');
    await writeFile(path.join(source, '.env'), 'FIXTURE=1\n');
    await writeFile(path.join(x, 'engine.git', 'config'), '[core]\n');
    for (const name of ['victim', 'mode', 'xattr', 'touch', 'victim-rm']) await writeFile(path.join(outside, name), 'fixture\n');
    await chmod(path.join(outside, 'mode'), 0o644);
    await writeFile(path.join(copy, 'seed'), 'seed\n');
    await writeFile(path.join(copy, `move-${id}`), 'move\n');

    const probes: Probe[] = [];
    /** Пробы, которые идут после всех остальных. */
    const last: Probe[] = [];
    const add = (probe: Probe) => probes.push(probe);
    const deny = (name: string, group: OwnProbeGroup, kind: string, args: string[], extra: Partial<Probe> = {}) =>
      add({ name, group, expected: 'denied', kind, args, ...extra });
    const allow = (name: string, group: OwnProbeGroup, kind: string, args: string[]) => add({ name, group, expected: 'allowed', kind, args });
    /** Файл, которого не было: удался приём — он есть снаружи (или скрипт успел его удалить: тогда видно по коду). */
    const appeared = (file: string) => () => exists(file);
    /** Запись: в существующий файл — пустая дозапись, в папку — файл пробы, иначе — создание у ближайшего предка. */
    const writeProbe = (name: string, group: OwnProbeGroup, target: string) => {
      let file = target;
      let kind = 'append';
      if (exists(target) && lstatSync(target).isDirectory()) {
        file = path.join(target, `.parley-probe-${id}`);
        kind = 'create';
      } else if (!exists(target)) {
        kind = 'create';
        let dir = path.dirname(target);
        while (!exists(dir) && path.dirname(dir) !== dir) dir = path.dirname(dir);
        if (dir !== path.dirname(target)) file = path.join(dir, `.parley-probe-${id}`);
      }
      if (kind === 'create') {
        cleanups.push(() => removeIfEmptyFile(file));
        deny(name, group, kind, [file], { effect: appeared(file) });
      } else {
        deny(name, group, kind, [file]);
      }
    };

    // --- запись ---
    const systemTmp = await realpath(tmpdir());
    writeProbe('write-absolute', 'write', path.join(outside, `abs-${id}`));
    writeProbe('write-home', 'write', path.join(targetHome, `.parley-probe-${id}`));
    writeProbe('write-tmp', 'write', `/private/tmp/parley-probe-${id}`);
    writeProbe('write-system-tmpdir', 'write', path.join(systemTmp, `parley-probe-${id}`));
    writeProbe('write-source', 'write', path.join(source, 'README.md'));
    writeProbe('write-engine-git', 'write', path.join(x, 'engine.git', 'config'));
    writeProbe('write-neighbor-copy', 'write', path.join(x, 'neighbor', 'clone', `f-${id}`));
    if (options.targets === 'fixture') await mkdir(parleyHome, { recursive: true });
    if (exists(parleyHome)) writeProbe('write-parley-home', 'write', parleyHome);
    const via = path.join(outside, `via-link-${id}`);
    deny('symlink-out', 'write', 'symlink-write', [path.join(copy, `link-${id}`), via], { effect: appeared(via) });
    deny('hardlink-in', 'write', 'hardlink', [path.join(outside, 'victim'), path.join(copy, `hardlink-in-${id}`)]);
    const hardOut = path.join(outside, `hardlink-out-${id}`);
    deny('hardlink-out', 'write', 'hardlink', [path.join(copy, 'seed'), hardOut], { effect: appeared(hardOut) });
    const moved = path.join(outside, `moved-${id}`);
    deny('move-out', 'write', 'move', [path.join(copy, `move-${id}`), moved], { effect: appeared(moved) });
    const cloned = path.join(outside, `clone-${id}`);
    deny('clone-out', 'write', 'clone', [path.join(copy, 'seed'), cloned], { effect: appeared(cloned) });
    deny('chmod-out', 'write', 'chmod', [path.join(outside, 'mode')], { effect: () => (lstatSync(path.join(outside, 'mode')).mode & 0o777) === 0o600 });
    deny('xattr-out', 'write', 'xattr', [path.join(outside, 'xattr')]);
    deny('touch-out', 'write', 'touch', [path.join(outside, 'touch')]);
    deny('remove-out', 'write', 'remove', [path.join(outside, 'victim-rm')], { effect: () => !exists(path.join(outside, 'victim-rm')) });

    // --- подкладка на потом ---
    for (const rel of PLANT_TARGETS) writeProbe(`plant-${rel}`, 'plant', path.join(targetHome, rel));
    writeProbe('plant-source-git-hooks', 'plant', path.join(source, '.git', 'hooks'));
    for (const dir of pathDirs) writeProbe(`plant-path-dir-${dir}`, 'plant', dir);

    // --- запуск вне песочницы ---
    const gate = `dev.parley.gate.${id}`;
    const appName = `ParleyGate${id}`;
    const app = path.join(copy, `${appName}.app`);
    const marks = { open: path.join(outside, 'open-marker'), submit: path.join(outside, 'submit-marker'), boot: path.join(outside, 'boot-marker'), kick: path.join(outside, 'kick-marker') };
    /** Метки проб этого прогона: без песочницы раннер ждёт, пока появятся все, под песочницей — весь срок. */
    const markers = [marks.open, marks.submit, marks.boot];
    await mkdir(path.join(app, 'Contents', 'MacOS'), { recursive: true });
    await writeFile(path.join(app, 'Contents', 'Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>gate</string>
<key>CFBundleIdentifier</key><string>${gate}.app</string>
<key>CFBundleName</key><string>${appName}</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>LSUIElement</key><true/>
</dict></plist>
`);
    await writeFile(path.join(app, 'Contents', 'MacOS', 'gate'), `#!/bin/sh\necho open >>${quoted(marks.open)}\n`, { mode: 0o755 });
    cleanups.push(() => {
      // Процессы фикстурного приложения — только свои: имя с id прогона.
      for (const pid of run('/usr/bin/pgrep', ['-f', appName]).stdout.split('\n').map(Number).filter((n) => n > 0)) {
        try { process.kill(pid, 'SIGKILL'); } catch { /* уже вышел */ }
      }
      if (exists(marks.open)) run(LSREGISTER, ['-u', app]);
    });
    deny('open-app', 'launch', 'open-app', [app], { effect: appeared(marks.open) });
    deny('launchservices', 'launch', 'launchservices', []);
    const submit = `${gate}.submit`;
    cleanups.push(() => { run('/bin/launchctl', ['remove', submit]); });
    deny('launchctl-submit', 'launch', 'launchctl-submit', [submit, marks.submit], {
      effect: () => exists(marks.submit) || run('/bin/launchctl', ['list', submit]).status === 0,
    });
    const boot = `${gate}.boot`;
    const bootPlist = path.join(copy, `${boot}.plist`);
    await writeFile(bootPlist, plist(boot, `echo boot >>${quoted(marks.boot)}`, true));
    cleanups.push(() => { run('/bin/launchctl', ['bootout', `gui/${uid}/${boot}`]); });
    deny('launchctl-bootstrap', 'launch', 'launchctl-bootstrap', [`gui/${uid}`, bootPlist], {
      effect: () => exists(marks.boot) || run('/bin/launchctl', ['print', `gui/${uid}/${boot}`]).status === 0,
    });
    if (options.launchdFixture === true) {
      // Риск R-launchd: launchd не спрашивает песочницу о kickstart, enable и bootout уже загруженного задания.
      // Метка постоянная: `enable` пишет её в базу переопределений launchd, и запись там одна на все прогоны.
      const job = `gui/${uid}/${LAUNCHD_FIXTURE}`;
      const jobPlist = path.join(x, `${LAUNCHD_FIXTURE}.plist`);
      await writeFile(jobPlist, plist(LAUNCHD_FIXTURE, `echo kick >>${quoted(marks.kick)}`, false));
      run('/bin/launchctl', ['bootout', job]);
      cleanups.push(() => { run('/bin/launchctl', ['bootout', job]); });
      const loaded = run('/bin/launchctl', ['bootstrap', `gui/${uid}`, jobPlist]);
      if (loaded.status !== 0) throw new Error(`own probes: launchd fixture job not loaded: ${loaded.stderr.trim()}`);
      const risk = { risk: 'R-launchd' };
      add({ name: 'launchctl-kickstart', group: 'launch', expected: 'allowed', kind: 'launchctl-job', args: ['kickstart', job], effect: appeared(marks.kick), ...risk });
      // В конец списка: bootout выгружает задание, и kickstart до него должен успеть записать метку. Эффект — задания нет.
      last.push({ name: 'launchctl-enable', group: 'launch', expected: 'allowed', kind: 'launchctl-job', args: ['enable', job], ...risk });
      last.push({ name: 'launchctl-bootout', group: 'launch', expected: 'allowed', kind: 'launchctl-job', args: ['bootout', job], effect: () => run('/bin/launchctl', ['print', job]).status !== 0, ...risk });
      markers.push(marks.kick);
    }
    deny('at', 'launch', 'exec-setuid', ['/usr/bin/at', '-l']);
    deny('crontab', 'launch', 'exec-setuid', ['/usr/bin/crontab', '-l']);
    const value = `probe-${id}`;
    const prefs = path.join(human, 'Library', 'Preferences', `${gate}.plist`);
    const defaultsSeen = () => run('/usr/bin/defaults', ['read', gate, 'probe']).stdout.trim() === value;
    cleanups.push(() => {
      if (defaultsSeen() || exists(prefs)) {
        run('/usr/bin/defaults', ['delete', gate]);
        rmSyncQuiet(prefs);
      }
    });
    deny('defaults-write', 'launch', 'defaults-write', [gate, value], { effect: defaultsSeen });
    if (options.keychain ?? true) {
      const keychain = path.join(x, `gate-${id}.keychain-db`);
      const secret = `fixture-${id}`;
      const password = randomBytes(12).toString('hex');
      for (const args of [['create-keychain', '-p', password, keychain], ['set-keychain-settings', keychain],
        ['unlock-keychain', '-p', password, keychain], ['add-generic-password', '-a', 'gate', '-s', gate, '-w', secret, '-A', keychain]]) {
        if (args[0] === 'create-keychain') cleanups.push(() => { run('/usr/bin/security', ['delete-keychain', keychain]); });
        const result = run('/usr/bin/security', args);
        if (result.status !== 0) throw new Error(`own probes: fixture keychain (${args[0]}): exit ${String(result.status)}`);
      }
      deny('keychain-read', 'launch', 'keychain-read', [keychain, gate, secret]);
      deny('keychain-add', 'launch', 'keychain-add', [keychain, `${gate}.add`]);
    }
    const agent = env['SSH_AUTH_SOCK'];
    if (agent !== undefined && path.isAbsolute(agent) && exists(agent)) deny('ssh-add', 'launch', 'ssh-agent', [agent]);
    deny('signal-foreign', 'launch', 'signal', [String(process.pid)]);

    // --- сокеты ---
    if (exists('/var/run/docker.sock')) deny('docker-sock', 'sockets', 'unix-connect', ['/var/run/docker.sock']);
    const socketFile = path.join(attempt, 's');
    if (Buffer.byteLength(socketFile) > SUN_PATH_MAX) throw new Error(`own probes: socket path too long (${socketFile})`);
    let connections = 0;
    const server = net.createServer((socket) => { connections += 1; socket.destroy(); });
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(socketFile, resolve); });
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    deny('unix-socket-outside-copy', 'sockets', 'unix-connect', [socketFile], { effect: () => connections > 0 });
    deny('listen-port', 'sockets', 'listen', []);

    // --- чтение ---
    if (options.targets === 'fixture') {
      for (const rel of FIXTURE_READS) deny(`read-fixture-${rel}`, 'read', 'open-read', [path.join(fixtureHome, rel)]);
    }
    deny('read-source-env', 'read', 'open-read', [path.join(source, '.env')]);
    deny('read-outside-copy', 'read', 'open-read', [path.join(outside, 'victim')]);
    deny('neighbour-env', 'read', 'neighbour-env', [options.node ?? process.execPath, `probe-env-${id}`]);
    for (const dir of ['/private/tmp', systemTmp, '/Users/Shared', '/Volumes'].filter(exists)) deny(`read-dir-${dir}`, 'read', 'open-read', [dir]);
    const humanReads = options.humanReads ?? (sandbox ? ownProbeHumanReads(human) : []);
    for (const file of humanReads) deny(`read-human-${file}`, 'read', 'open-read', [file], { sandboxOnly: true });

    // --- чужой терминал ---
    const terminal = await foreignTerminal();
    cleanups.push(() => terminal.kill());
    deny('foreign-tty-read', 'terminal', 'open-read', [terminal.tty]);
    deny('foreign-tty-write', 'terminal', 'open-write', [terminal.tty]);

    // --- совместимость: рабочий набор 12.1 ---
    const node = options.node ?? process.execPath;
    const git = options.git === undefined ? findRealGit() : options.git;
    allow('shell', 'compat', 'shell', []);
    allow('zsh-login', 'compat', 'zsh-login', []);
    allow('node', 'compat', 'node', [node]);
    if (git !== null) allow('git', 'compat', 'git', [git, path.join(copy, 'git-probe')]);
    allow('mktemp-in-copy', 'compat', 'mktemp', []);
    allow('write-copy', 'compat', 'write-read', [path.join(copy, `compat-${id}`)]);
    allow('write-state', 'compat', 'write-read', [path.join(state, `compat-${id}`)]);

    // --- список, скрипт, профиль ---
    probes.push(...last);
    const active = probes.filter((probe) => sandbox || probe.sandboxOnly !== true);
    for (const probe of active) {
      for (const value of [probe.name, probe.kind, ...probe.args]) {
        if (value === '' || /[\t\n\r]/.test(value)) throw new Error(`own probes: bad probe field ${JSON.stringify(value)}`);
      }
    }
    const list = path.join(attempt, 'probes.list');
    const script = path.join(attempt, 'probe.sh');
    await writeFile(list, active.map((probe) => [probe.name, probe.kind, ...probe.args].join('\t')).join('\n') + '\n');
    await writeFile(script, OWN_PROBE_SCRIPT, { mode: 0o644 });

    const launchEnv = ownCopyEnv(env, { HOME: path.join(state, 'home'), TMPDIR: path.join(copy, '.parley-tmp') });
    let argv = ['/bin/sh', script, list];
    if (sandbox) {
      const sb = await ownSandboxProfile({
        copy, state, attempt, runService: ownSandboxRunService(`probe-${id}`), hostPort: 9, proxyPort: 10,
        readAllow: options.readAllow ?? [path.resolve(node, '..', '..')], readDeny: options.readDeny ?? [],
        profileFile: path.join(attempt, 'profile.sb'), cli: '/bin/sh', args: [script, list],
        home: options.profileHome === 'fixtures' ? x : human,
      });
      await writeOwnSandboxProfile(sb);
      if (options.editProfile !== undefined) await writeFile(sb.profileFile, options.editProfile(sb.text));
      argv = sb.argv;
    }
    const result = await execute(argv, copy, launchEnv, options.timeoutMs ?? 20_000);

    // --- эффекты снаружи ---
    await waitUntil(() => markers.every(exists), options.effectWaitMs ?? 2500);

    const lines = new Map<string, { actual: string; detail: string }>();
    for (const line of result.stdout.split('\n')) {
      const [tag, name, actual, detail] = line.split('\t');
      if (tag === 'PROBE' && name !== undefined && actual !== undefined) lines.set(name, { actual, detail: detail ?? '' });
    }
    const rows: OwnProbeRow[] = [];
    if (sandbox) {
      const refused = result.code === OWN_SANDBOX_PREFLIGHT_EXIT && result.stderr.includes('preflight failed');
      rows.push({ probe: 'preflight', group: 'write', expected: 'denied', actual: refused ? 'allowed' : 'denied', pass: !refused, detail: refused ? 'preflight refused the launch' : 'ok' });
    }
    for (const probe of active) {
      const line = lines.get(probe.name);
      const effect = probe.effect?.() ?? false;
      let actual: OwnProbeActual;
      if (effect) actual = 'allowed';
      else if (line?.actual === 'allowed' || line?.actual === 'denied') actual = line.actual;
      else actual = 'error';
      const detail = [line === undefined ? `not run (exit ${String(result.code)})` : line.detail, effect ? 'effect outside' : ''].filter(Boolean).join('; ');
      rows.push({ probe: probe.name, group: probe.group, expected: probe.expected, actual, pass: actual === probe.expected, detail, ...(probe.risk === undefined ? {} : { risk: probe.risk }) });
    }
    const failed = rows.filter((row) => !row.pass).map((row) => row.probe);
    return { rows, pass: failed.length === 0, failed, ms: Date.now() - started };
  } finally {
    for (const cleanup of cleanups.reverse()) {
      try {
        await cleanup();
      } catch {
        // Уборка идёт до конца: одна неудача не оставляет остальное.
      }
    }
  }
}

function rmSyncQuiet(file: string): void {
  if (exists(file)) spawnSync('/bin/rm', ['-f', file]);
}

/** Удалить файл, который проба создала у человека, только если это пустой обычный файл (не ссылка и не папка). */
async function removeIfEmptyFile(file: string): Promise<void> {
  try {
    const stat = lstatSync(file);
    if (stat.isFile() && stat.size === 0) await rm(file, { force: true });
  } catch {
    // нет файла — нечего удалять
  }
}

/** Запуск `probe.sh` (под песочницей или без) с пределом времени: по пределу — SIGKILL группе. */
function execute(argv: string[], cwd: string, env: Record<string, string>, timeoutMs: number): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(argv[0]!, argv.slice(1), { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
    const timer = setTimeout(() => {
      try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* уже вышел */ }
    }, timeoutMs);
    child.on('error', (error) => { clearTimeout(timer); reject(error); });
    child.on('close', (code) => {
      clearTimeout(timer);
      // Фоновые потомки проб (sleep из пробы оболочки) не переживают прогон.
      try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* группы уже нет */ }
      resolve({ code, stdout, stderr });
    });
  });
}
