import { spawn, spawnSync, type ChildProcess, type SpawnSyncReturns } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:net';
import { tmpdir, userInfo } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { STATE_DIRS } from '../names.js';
import {
  OWN_SANDBOX_PREFLIGHT_EXIT,
  OWN_SANDBOX_TTY_FROM_WRAPPER,
  OWN_SANDBOX_TTY_WRAPPER,
  ownSandboxPreflightMarker,
  ownSandboxProfile,
  ownSandboxRunService,
  SANDBOX_EXEC,
  writeOwnSandboxProfile,
  type OwnSandbox,
  type OwnSandboxInput,
} from './own-sandbox.js';

/** Попытка по раскладке спеки: `<attempt>/clone`, `<attempt>/state`, профиль рядом с ними. */
async function layout(base: string, attemptName = 'attempt', copyName = 'clone') {
  const attempt = path.join(base, attemptName);
  const copy = path.join(attempt, copyName);
  const state = path.join(attempt, 'state');
  await mkdir(copy, { recursive: true });
  await mkdir(path.join(state, 'home'), { recursive: true });
  return { attempt, copy, state, profileFile: path.join(attempt, 'profile.sb') };
}

const RUN = 'dev.parley.own.test-1';
/** Имя файлов самопроверки этого запуска (`.parley-preflight-<id>`). */
const PROBE = '.parley-preflight-test-1';

function input(dirs: Awaited<ReturnType<typeof layout>>, over: Partial<OwnSandboxInput> = {}): OwnSandboxInput {
  return {
    ...dirs, runService: RUN, hostPort: 4100, proxyPort: 4101,
    readAllow: [], readDeny: [], cli: '/bin/sh', args: ['-c', 'true'], ...over,
  };
}

describe('ownSandboxProfile: сборка (без sandbox-exec)', () => {
  let root = '';
  beforeEach(async () => { root = await realpath(await mkdtemp(path.join(tmpdir(), 'parley-own-sb-'))); });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  it('guest: закрытое чтение, только state и копия роли, без открытия всей попытки', async () => {
    const dirs = await layout(root);
    const planner = await ownSandboxProfile(input(dirs, { guest: { readOnly: true } }));
    const debuggerRun = await ownSandboxProfile(input(dirs, { guest: { readOnly: false } }));
    for (const sandbox of [planner, debuggerRun]) {
      expect(sandbox.text).not.toMatch(/^\(allow file-read\*\)$/m);
      expect(sandbox.text).not.toContain('(subpath (param "ATTEMPT"))');
      expect(sandbox.text).toContain('(subpath (param "GUEST_INPUT"))');
      expect(sandbox.argv).toContain(`GUEST_INPUT=${path.join(dirs.attempt, 'guest-input')}`);
      expect(sandbox.argv.join('\n')).toContain('a write into state was refused');
    }
    expect(planner.text).not.toContain('(allow file-write* (subpath (param "COPY"))');
    expect(debuggerRun.text).toContain('(allow file-write* (subpath (param "COPY"))');
    expect(planner.argv.join('\n')).toContain('a write into the read-only copy was allowed');
    expect(debuggerRun.argv.join('\n')).toContain('a write into the copy was refused');
  });

  it('guest preview: только точный loopback-порт, без Host, proxy, входа и доступа к guest-input', async () => {
    const dirs = await layout(root);
    const sandbox = await ownSandboxProfile(input(dirs, { guest: { readOnly: false, previewPort: 5173, previewSocket: path.join(root, 'site.sock') } }));
    expect(sandbox.argv).toContain('PREVIEW_PORT=5173');
    expect(sandbox.text).toContain('(deny network-bind (local ip "*:*"))');
    expect(sandbox.text).toContain('(deny network-inbound (local ip "*:*"))');
    expect(sandbox.text).toContain('(deny network-outbound (remote ip "*:*"))');
    expect(sandbox.text).toContain('(allow network-bind (local unix-socket (literal (param "PREVIEW_SOCKET"))))');
    expect(sandbox.text).not.toContain('(param "HOST_PORT")');
    expect(sandbox.text).not.toContain('(param "PROXY_PORT")');
    expect(sandbox.text).not.toContain('(subpath (param "GUEST_INPUT"))');
    await expect(ownSandboxProfile(input(dirs, { guest: { readOnly: false, previewPort: 65536 } }))).rejects.toThrow('previewPort');
  });

  it('guest OpenCode serve: отдельный точный bind/inbound без outbound и несовместимых режимов', async () => {
    const dirs = await layout(root);
    const settings = { guest: { readOnly: false, openCodePort: 5174 }, cli: '/installed/opencode', args: ['serve', '--hostname', '127.0.0.1', '--port', '5174'] };
    const sandbox = await ownSandboxProfile(input(dirs, settings));
    expect(sandbox.argv).toContain('OPEN_CODE_PORT=5174');
    expect(sandbox.text).toContain('(allow network-bind (local ip (string-append "localhost:" (param "OPEN_CODE_PORT"))))');
    expect(sandbox.text).toContain('(allow network-inbound (local ip (string-append "localhost:" (param "OPEN_CODE_PORT"))))');
    expect(sandbox.text).not.toContain('(allow network-outbound (remote ip (string-append "localhost:" (param "OPEN_CODE_PORT"))))');
    expect((await ownSandboxProfile(input(dirs, { guest: { readOnly: false } }))).text).not.toContain('OPEN_CODE_PORT');
    for (const openCodePort of [1023, 65536, 5174.5, 4100, 4101]) {
      await expect(ownSandboxProfile(input(dirs, { ...settings, guest: { readOnly: false, openCodePort } }))).rejects.toThrow('openCodePort');
    }
    for (const over of [{ cli: '/installed/another-cli' }, { args: ['run'] }, { providerPort: 4444 }, { guest: { readOnly: false, openCodePort: 5174, previewPort: 5173, previewSocket: path.join(root, 'site.sock') } }]) {
      await expect(ownSandboxProfile(input(dirs, { ...settings, ...over }))).rejects.toThrow('openCodePort');
    }
  });

  it('guest: широкий allow не открывает дом, попытку или проект; формат роли проверяется', async () => {
    const dirs = await layout(root);
    const project = path.join(root, 'project');
    await mkdir(project);
    for (const entry of ['/', root, dirs.attempt, project]) {
      await expect(ownSandboxProfile(input(dirs, { home: root, project, readAllow: [entry], guest: { readOnly: true } })))
        .rejects.toThrow(/guest.*readAllow/);
    }
    await expect(ownSandboxProfile(input(dirs, { guest: { readOnly: undefined as unknown as boolean } })))
      .rejects.toThrow(/guest.*readOnly/);
  });

  it('guest: точные файлы попытки открываются после запретов проекта и состояния; раскладка .parley/works', async () => {
    // Настоящее место копии: попытка внутри проекта и его папки состояния Parley.
    const project = path.join(root, 'source');
    const dirs = await layout(path.join(project, '.parley', 'works', 'w-1', 'agent-copies', 'copy-1', '1'));
    await mkdir(project, { recursive: true });
    const ca = path.join(dirs.attempt, 'ca-roots.txt');
    const login = path.join(dirs.attempt, 'login');
    await writeFile(ca, 'roots');
    await mkdir(login);
    const sandbox = await ownSandboxProfile(input(dirs, { guest: { readOnly: true }, project, parleyState: path.join(project, '.parley'), guestFiles: [ca, login, ca] }));
    // Правило идёт после запретов PROJECT, PARLEY_STATE и `.parley/works`, но до запретного списка: тот побеждает.
    const denyProject = sandbox.text.indexOf('(deny file-read* (subpath (param "PROJECT")))');
    const denyState = sandbox.text.indexOf('(deny file-read* (subpath (param "PARLEY_STATE")))');
    const denyWorks = sandbox.text.indexOf('(regex #"/\\.(parley|harnas)/(works|history|local)(/|$)")');
    const allowFile = sandbox.text.indexOf('(param "GUEST_FILE_0")');
    const allowLogin = sandbox.text.indexOf('(param "GUEST_FILE_1")');
    expect(denyProject).toBeGreaterThan(-1);
    expect(denyState).toBeGreaterThan(denyProject);
    expect(denyWorks).toBeGreaterThan(denyState);
    expect(allowFile).toBeGreaterThan(denyWorks);
    expect(allowLogin).toBeGreaterThan(allowFile);
    expect(sandbox.text).not.toContain('(param "GUEST_FILE_2")');
    expect(sandbox.argv).toContain(`GUEST_FILE_0=${ca}`);
    expect(sandbox.argv).toContain(`GUEST_FILE_1=${login}`);
    // Штатный own профиль без гостя правила не получает.
    expect((await ownSandboxProfile(input(dirs, { project, parleyState: path.join(project, '.parley') }))).text).not.toContain('GUEST_FILE');

    const neighbour = path.join(dirs.attempt, 'own-secrets');
    await writeFile(neighbour, 'synthetic-private');
    const outside = path.join(root, 'outside');
    await writeFile(outside, 'outside');
    await expect(ownSandboxProfile(input(dirs, { guest: { readOnly: true }, guestFiles: [outside] })))
      .rejects.toThrow(/guest files/);
    const inCopy = path.join(dirs.copy, 'file');
    await writeFile(inCopy, 'in-copy');
    const inState = path.join(dirs.state, 'file');
    await writeFile(inState, 'in-state');
    await expect(ownSandboxProfile(input(dirs, { guest: { readOnly: true }, guestFiles: [inCopy] })))
      .rejects.toThrow(/guest files/);
    await expect(ownSandboxProfile(input(dirs, { guest: { readOnly: true }, guestFiles: [inState] })))
      .rejects.toThrow(/guest files/);
    await expect(ownSandboxProfile(input(dirs, { guest: { readOnly: true }, guestFiles: [neighbour], readDeny: [neighbour] })))
      .rejects.toThrow(/guest files/);
    await expect(ownSandboxProfile(input(dirs, { guestFiles: [ca] }))).rejects.toThrow(/guest files/);
    await expect(ownSandboxProfile(input(dirs, { guest: { readOnly: true, previewPort: 5173, previewSocket: path.join(root, 'site.sock') }, guestFiles: [ca] })))
      .rejects.toThrow(/guest files/);
    await expect(ownSandboxProfile(input(dirs, { guest: { readOnly: true }, guestFiles: [path.join(dirs.attempt, 'missing')] })))
      .rejects.toThrow(/guest file/);
  });

  it('guest: токен дескриптором работает в трубах без терминала; штатный own требует pty', async () => {
    const dirs = await layout(root);
    const inputFile = path.join(dirs.attempt, 'token');
    await writeFile(inputFile, 'synthetic-token');
    const sandbox = await ownSandboxProfile(input(dirs, { guest: { readOnly: true }, inputFile }));
    expect(sandbox.argv.slice(0, 2)).toEqual(['/bin/sh', '-c']);
    expect(sandbox.argv[2]).toContain('exec /usr/bin/sandbox-exec "$@"');
    expect(sandbox.argv[2]).not.toContain('/usr/bin/tty');
    expect(sandbox.argv[4]).toBe(inputFile);
    await expect(ownSandboxProfile(input(dirs, { inputFile }))).rejects.toThrow(/terminal wrapper/);
  });

  it('guest: профиль и самопроверка не зависят от временного корня; guest-input не может быть ссылкой', async () => {
    const a = await layout(root, 'a');
    const b = await layout(root, 'b');
    for (const readOnly of [true, false]) {
      const first = await ownSandboxProfile(input(a, { guest: { readOnly } }));
      const second = await ownSandboxProfile(input(b, { guest: { readOnly } }));
      expect(first.text).toBe(second.text);
      expect(first.argv[first.argv.indexOf('-c') + 1]).toBe(second.argv[second.argv.indexOf('-c') + 1]);
    }
    await symlink(root, path.join(a.attempt, 'guest-input'));
    await expect(ownSandboxProfile(input(a, { guest: { readOnly: true } }))).rejects.toThrow(/guest-input/);
  });

  it('текст профиля не зависит от путей: они уходят только в -D, отдельными элементами argv', async () => {
    const a = await layout(root, 'a');
    const b = await layout(root, 'b b\'")\nb', 'co py\'")\nx');
    const tools = path.join(root, 'tools');
    await mkdir(tools);
    const sa = await ownSandboxProfile(input(a, { readAllow: [tools], readDeny: [path.join(tools, 'x')], home: root }));
    const sb = await ownSandboxProfile(input(b, { readAllow: [tools], readDeny: [path.join(tools, 'x')], home: root }));
    expect(sb.text).toBe(sa.text);
    for (const value of [b.copy, b.attempt, b.state, tools, root]) expect(sb.text).not.toContain(value);
    expect(sb.argv.slice(0, 3)).toEqual([SANDBOX_EXEC, '-f', b.profileFile]);
    expect(sb.argv).toContain(`COPY=${b.copy}`);
    expect(sb.argv).toContain(`READ_ALLOW_0=${tools}`);
    expect(sb.argv).toContain(`READ_DENY_0=${path.join(tools, 'x')}`);
    // Строка оболочки постоянна: ни путей, ни аргументов CLI в ней нет.
    const script = sb.argv[sb.argv.indexOf('-c') + 1]!;
    expect(script).toBe(sa.argv[sa.argv.indexOf('-c') + 1]);
    expect(script).not.toContain(root);
    // После строки оболочки: $0, метка, проба, затем CLI и его аргументы — позиционно.
    expect(sb.argv.slice(sb.argv.indexOf('-c') + 2)).toEqual([
      'sh', ownSandboxPreflightMarker(b.attempt, RUN), path.join(b.copy, PROBE), '/bin/sh', '-c', 'true',
    ]);
  });

  it('порт провайдера добавляет одно правило; без него правила нет', async () => {
    const dirs = await layout(root);
    const without = await ownSandboxProfile(input(dirs));
    const withPort = await ownSandboxProfile(input(dirs, { providerPort: 8080 }));
    expect(without.text).not.toContain('PROVIDER_PORT');
    expect(withPort.text).toContain('(param "PROVIDER_PORT")');
    expect(withPort.argv).toContain('PROVIDER_PORT=8080');
  });

  it('несуществующий путь белого списка пропускается, повтор схлопывается; запретный — по пути от настоящего предка', async () => {
    const dirs = await layout(root);
    const tools = path.join(root, 'tools');
    await mkdir(tools);
    const sb = await ownSandboxProfile(input(dirs, {
      readAllow: [path.join(root, 'missing'), tools, `${tools}/`], readDeny: [path.join(root, 'no', 'such')],
    }));
    expect(sb.argv.filter(item => item.startsWith('READ_ALLOW_'))).toEqual([`READ_ALLOW_0=${tools}`]);
    expect(sb.argv).toContain(`READ_DENY_0=${path.join(root, 'no', 'such')}`);
  });

  it('несуществующие copy, state, attempt — ошибка', async () => {
    const dirs = await layout(root);
    await expect(ownSandboxProfile(input(dirs, { copy: path.join(dirs.attempt, 'nope') }))).rejects.toThrow(/copy/);
    await expect(ownSandboxProfile(input(dirs, { state: path.join(dirs.attempt, 'nope') }))).rejects.toThrow(/state/);
    await expect(ownSandboxProfile(input(dirs, { attempt: path.join(root, 'nope') }))).rejects.toThrow(/attempt/);
  });

  it('копия и state — разные папки внутри попытки; профиль — в попытке, вне них', async () => {
    const dirs = await layout(root);
    const outside = path.join(root, 'outside');
    await mkdir(outside);
    await expect(ownSandboxProfile(input(dirs, { copy: outside }))).rejects.toThrow(/inside the attempt/);
    await expect(ownSandboxProfile(input(dirs, { copy: dirs.attempt }))).rejects.toThrow(/inside the attempt/);
    await expect(ownSandboxProfile(input(dirs, { state: dirs.copy }))).rejects.toThrow(/inside the attempt/);
    await expect(ownSandboxProfile(input(dirs, { profileFile: path.join(dirs.copy, 'p.sb') }))).rejects.toThrow(/profile/);
    await expect(ownSandboxProfile(input(dirs, { profileFile: path.join(dirs.state, 'p.sb') }))).rejects.toThrow(/profile/);
    await expect(ownSandboxProfile(input(dirs, { profileFile: path.join(outside, 'p.sb') }))).rejects.toThrow(/profile/);
  });

  it('проект и состояние Parley: параметры PROJECT и PARLEY_STATE, пути белого списка внутри состояния — READ_INNER', async () => {
    const dirs = await layout(root);
    const tools = path.join(root, 'tools');
    const own = path.join(root, 'own.json');
    await mkdir(tools);
    await writeFile(own, '{}');
    const sb = await ownSandboxProfile(input(dirs, { readAllow: [tools, own], project: root, parleyState: root, home: tools }));
    expect(sb.argv).toContain(`PROJECT=${root}`);
    expect(sb.argv).toContain(`PARLEY_STATE=${root}`);
    expect(sb.argv.filter(item => item.startsWith('READ_INNER_'))).toEqual([`READ_INNER_0=${tools}`, `READ_INNER_1=${own}`]);
    const plain = await ownSandboxProfile(input(dirs, { readAllow: [tools, own], home: tools }));
    expect(plain.text).not.toContain('PROJECT');
    expect(plain.text).not.toContain('PARLEY_STATE');
    // Проект или состояние, закрывающие системные папки, закрыли бы и саму систему — ошибка.
    for (const bad of ['/', '/System/..']) {
      await expect(ownSandboxProfile(input(dirs, { project: bad }))).rejects.toThrow(/covers system folders/);
      await expect(ownSandboxProfile(input(dirs, { parleyState: bad }))).rejects.toThrow(/covers system folders/);
    }
  });

  it('запретный список, закрывающий папку попытки, — ошибка', async () => {
    const dirs = await layout(root);
    await expect(ownSandboxProfile(input(dirs, { readDeny: [root] }))).rejects.toThrow(/covers the attempt/);
  });

  it('метка запуска и порты проверяются', async () => {
    expect(ownSandboxRunService('run-7_a')).toBe('dev.parley.own.run-7_a');
    for (const bad of ['', 'a.b', 'a b', 'a"b', 'a)', '-a', 'x'.repeat(65), 'a\nb']) {
      expect(() => ownSandboxRunService(bad)).toThrow(/bad run id/);
    }
    const dirs = await layout(root);
    await expect(ownSandboxProfile(input(dirs, { runService: 'dev.parley.own.a")(allow default' }))).rejects.toThrow(/run service/);
    await expect(ownSandboxProfile(input(dirs, { runService: 'com.apple.coreservices.launchservicesd' }))).rejects.toThrow(/run service/);
    await expect(ownSandboxProfile(input(dirs, { hostPort: 0 }))).rejects.toThrow(/hostPort/);
    await expect(ownSandboxProfile(input(dirs, { proxyPort: 70000 }))).rejects.toThrow(/proxyPort/);
    await expect(ownSandboxProfile(input(dirs, { providerPort: 1.5 }))).rejects.toThrow(/providerPort/);
  });

  it('терминал из обёртки (12.4): /bin/sh -c <обёртка> sh -f <профиль> …, правило TTY в тексте, -D TTY — у обёртки', async () => {
    const dirs = await layout(root);
    const named = await ownSandboxProfile(input(dirs, { tty: '/dev/ttys004' }));
    const wrapped = await ownSandboxProfile(input(dirs, { tty: OWN_SANDBOX_TTY_FROM_WRAPPER }));
    expect(wrapped.text).toBe(named.text);
    expect(wrapped.argv.slice(0, 6)).toEqual(['/bin/sh', '-c', OWN_SANDBOX_TTY_WRAPPER, 'sh', '-f', dirs.profileFile]);
    // Обёртка заменяет себя на sandbox-exec, имя терминала — первым параметром; дальше — argv 12.1 без первого элемента.
    expect(OWN_SANDBOX_TTY_WRAPPER).toMatch(/exec \/usr\/bin\/sandbox-exec -D "TTY=\$t" "\$@"$/);
    // Обёртка работает вне песочницы: внешние команды — только абсолютными путями.
    expect(OWN_SANDBOX_TTY_WRAPPER).toMatch(/^i=0\nuntil t=\$\(\/usr\/bin\/tty\);/);
    expect(OWN_SANDBOX_TTY_WRAPPER).toContain('; /bin/sleep 0.05; done');
    const at = named.argv.indexOf('TTY=/dev/ttys004');
    expect(wrapped.argv.slice(4)).toEqual([...named.argv.slice(1, at - 1), ...named.argv.slice(at + 1)]);
    expect(wrapped.argv.some(item => item.startsWith('TTY='))).toBe(false);
  });

  it('файл дескриптором (12.11): шаг перед обёрткой и путь первым параметром, остальное прежнее; только с обёрткой и только в папке попытки', async () => {
    const dirs = await layout(root);
    const inputFile = path.join(dirs.attempt, 'own-token');
    for (const file of [inputFile, path.join(dirs.copy, 'token'), path.join(dirs.state, 'token')]) await writeFile(file, 'x');
    const plain = await ownSandboxProfile(input(dirs, { tty: OWN_SANDBOX_TTY_FROM_WRAPPER }));
    const fed = await ownSandboxProfile(input(dirs, { tty: OWN_SANDBOX_TTY_FROM_WRAPPER, inputFile }));
    expect(fed.text).toBe(plain.text);
    expect(fed.argv[2]!.endsWith(`\n${OWN_SANDBOX_TTY_WRAPPER}`)).toBe(true);
    expect([...fed.argv.slice(0, 2), ...fed.argv.slice(3, 4), ...fed.argv.slice(5)]).toEqual([...plain.argv.slice(0, 2), ...plain.argv.slice(3)]);
    expect(fed.argv[4]).toBe(inputFile);
    await expect(ownSandboxProfile(input(dirs, { tty: '/dev/ttys004', inputFile }))).rejects.toThrow(/input file/);
    for (const bad of [path.join(dirs.copy, 'token'), path.join(dirs.state, 'token')]) {
      await expect(ownSandboxProfile(input(dirs, { tty: OWN_SANDBOX_TTY_FROM_WRAPPER, inputFile: bad }))).rejects.toThrow(/input file/);
    }
  });

  it('запись профиля не идёт по подложенной ссылке', async () => {
    const dirs = await layout(root);
    const target = path.join(dirs.copy, 'victim');
    await writeFile(target, 'keep');
    await symlink(target, dirs.profileFile);
    const sb = await ownSandboxProfile(input(dirs));
    await writeOwnSandboxProfile(sb);
    expect(await readFile(target, 'utf8')).toBe('keep');
    expect(await readFile(dirs.profileFile, 'utf8')).toBe(sb.text);
  });
});

// --- Под настоящим sandbox-exec ---

/**
 * Песочница недоступна не на macOS и внутри чужой песочницы (факт 1 спеки: вложенный профиль с `deny` — `sandbox_apply:
 * Operation not permitted`). Пробный профиль поэтому с правилом `deny`: пустой `(allow default)` проходит и вложенно.
 */
function sandboxUnavailable(): string | undefined {
  if (process.platform !== 'darwin') return 'not macOS';
  const probe = spawnSync(SANDBOX_EXEC, ['-p', '(version 1)(allow default)(deny file-write* (literal "/parley-nonexistent-probe"))', '/usr/bin/true'], { encoding: 'utf8' });
  return probe.status === 0 ? undefined : `sandbox-exec unavailable: ${(probe.stderr || String(probe.error)).trim()}`;
}
const unavailable = sandboxUnavailable();
if (unavailable !== undefined) console.warn(`own-sandbox: sandbox tests skipped — ${unavailable}`);

const HOME = userInfo().homedir;
/** Фикстуры — внутри рабочей копии (`.parley/` в `.gitignore`), не во временных папках: под профилем они закрыты. */
const FIXTURES = fileURLToPath(new URL('../../.parley/', import.meta.url));
/** Отказ песочницы — у записи, чтения и соединения одна строка ядра. */
const DENIED = /Operation not permitted/;

/**
 * Терминалы — обвязкой на python3: у node без нативного модуля нет pty. `own` — запуск в своём pty (`pty.fork`, терминал
 * управляющий, как у хоста); `foreign` — pty, созданный вне песочницы (`pty.openpty`), а запуск без терминала. Имя
 * терминала заранее не известно: в argv стоит `TTY_SLOT`, обвязка подставляет настоящее имя.
 */
const TTY_SLOT = '/dev/ttys999999';
const TERMINAL_HARNESS = `
import json, os, pty, select, subprocess, sys, time
mode, argv, cwd, env, slot = sys.argv[1], json.loads(sys.argv[2]), sys.argv[3], json.loads(sys.argv[4]), sys.argv[5]
if mode == 'own':
    pid, fd = pty.fork()
    if pid == 0:
        os.chdir(cwd)
        name = os.ttyname(0)
        os.execve(argv[0], [a.replace(slot, name) for a in argv], env)
    out, end = b'', time.time() + 30
    while time.time() < end:
        if not select.select([fd], [], [], 0.2)[0]: continue
        try: chunk = os.read(fd, 4096)
        except OSError: break
        if not chunk: break
        out += chunk
    status = os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1])
    print(json.dumps({'status': status, 'out': out.decode('utf-8', 'replace').replace('\\r', ''), 'seen': ''}))
else:
    master, slave = pty.openpty()
    name = os.ttyname(slave)
    r = subprocess.run([a.replace(slot, name) for a in argv], cwd=cwd, env=env, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=30)
    os.set_blocking(master, False)
    try: seen = os.read(master, 4096).decode('utf-8', 'replace')
    except BlockingIOError: seen = ''
    print(json.dumps({'status': r.returncode, 'out': r.stdout + r.stderr, 'seen': seen}))
`;
function terminal(mode: 'own' | 'foreign', argv: string[], cwd: string, env: NodeJS.ProcessEnv): { status: number; out: string; seen: string } {
  const r = spawnSync('/usr/bin/python3', ['-I', '-c', TERMINAL_HARNESS, mode, JSON.stringify(argv), cwd, JSON.stringify(env), TTY_SLOT], { encoding: 'utf8', timeout: 60_000 });
  if (r.status !== 0) throw new Error(`terminal harness: ${r.stderr}`);
  return JSON.parse(r.stdout) as { status: number; out: string; seen: string };
}
/** Свой терминал: имя, размер (ioctl на унаследованном), запись в /dev/tty, открытие по имени из `$1`. */
const TERMINAL_CHECK = [
  'tty', 's=$(stty size 2>/dev/null) && echo "stty $s" || echo stty-refused', 'echo devtty >/dev/tty',
  '(exec 3<>"$1" && echo byname-ok >&3) 2>/dev/null || echo byname-refused',
].join('; ');

/** Настоящий python3 (Command Line Tools или Xcode), без оболочки xcrun: им проба читает чужие процессы через libc. */
const PYTHON = unavailable === undefined
  ? spawnSync('/usr/bin/python3', ['-I', '-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' }).stdout?.trim() || undefined
  : undefined;
/**
 * Проба чтения процесса `pid` способами отчёта проверки: `kern.procargs2` (argv и окружение; метки ищутся в нём),
 * `proc_pidpath`, `proc_pidinfo` (сведения и открытые файлы — то, чем пользуется `lsof`), `kern.proc.pid` (таблица
 * процессов). Строка на способ: `read` или `refused`.
 */
const PROC_PROBE = `
import ctypes, sys
libc = ctypes.CDLL('/usr/lib/libSystem.B.dylib', use_errno=True)
pid, marks = int(sys.argv[1]), sys.argv[2:]
def sysctl(*mib):
    size = ctypes.c_size_t(1 << 20)
    buf = ctypes.create_string_buffer(size.value)
    ok = libc.sysctl((ctypes.c_int * len(mib))(*mib), len(mib), buf, ctypes.byref(size), None, 0) == 0 and size.value > 0
    return buf.raw[:size.value] if ok else None
args = sysctl(1, 49, pid)
print('procargs2', 'refused' if args is None else 'read', *['found' if args and m.encode() in args else 'absent' for m in marks])
print('pidpath', 'read' if libc.proc_pidpath(pid, ctypes.create_string_buffer(4096), 4096) > 0 else 'refused')
print('pidinfo', 'read' if libc.proc_pidinfo(pid, 3, 0, ctypes.create_string_buffer(1024), 1024) > 0 else 'refused')
print('fds', 'read' if libc.proc_pidinfo(pid, 1, 0, None, 0) > 0 else 'refused')
print('kinfo', 'refused' if sysctl(1, 14, 1, pid) is None else 'read')
`;

describe.skipIf(unavailable !== undefined)('ownSandboxProfile под sandbox-exec (darwin)', () => {
  let root = '';
  let dirs: Awaited<ReturnType<typeof layout>>;
  const servers: Server[] = [];

  beforeAll(async () => {
    await mkdir(FIXTURES, { recursive: true });
    root = await realpath(await mkdtemp(path.join(FIXTURES, 'own-sandbox-test-')));
    dirs = await layout(root);
  });
  afterAll(async () => {
    for (const server of servers) server.close();
    await rm(root, { recursive: true, force: true });
  });

  const env = (copy: string, state: string): NodeJS.ProcessEnv => ({
    PATH: `${path.dirname(process.execPath)}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`,
    HOME: path.join(state, 'home'), TMPDIR: copy, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
    TERM: 'xterm-256color', USER: userInfo().username, LANG: 'en_US.UTF-8',
  });

  /** Записать профиль (или его подмену) и исполнить команду запуска; stdin — пустой, терминала нет. */
  async function launch(sb: OwnSandbox, text = sb.text): Promise<SpawnSyncReturns<string>> {
    await writeOwnSandboxProfile(sb);
    if (text !== sb.text) await writeFile(sb.profileFile, text);
    await rm(ownSandboxPreflightMarker(sb.attempt, RUN), { force: true });
    return spawnSync(sb.argv[0]!, sb.argv.slice(1), {
      cwd: sb.copy, env: env(sb.copy, sb.state), encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'],
    });
  }
  const sh = async (script: string, over: Partial<OwnSandboxInput> = {}, d = dirs) =>
    launch(await ownSandboxProfile(input(d, { cli: '/bin/sh', args: ['-c', script, 'sh'], home: HOME, ...over })));
  /** Та же команда без песочницы — положительный контроль. */
  const bare = (script: string) => spawnSync('/bin/sh', ['-c', script], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

  it('запрет по умолчанию: профиль только с исполнением не запускает sh; итоговый — запускает', async () => {
    const minimal = spawnSync(SANDBOX_EXEC, ['-p', '(version 1)(deny default)(allow process-exec)', '/bin/sh', '-c', 'true'], { encoding: 'utf8' });
    expect(minimal.status).not.toBe(0);
    const result = await sh('true');
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
  });

  it('запись только в copy и state; папка попытки, $HOME, /private/tmp, соседняя папка — отказ', async () => {
    const sibling = path.join(root, 'sibling');
    await mkdir(sibling);
    const tag = `parley-own-sandbox-${process.pid}-${Date.now()}`;
    const targets = { attempt: dirs.attempt, home: HOME, tmp: '/private/tmp', sibling };
    try {
      expect((await sh(': >"$1/ok" && : >"$2/ok"', { args: ['-c', ': >"$1/ok" && : >"$2/ok"', 'sh', dirs.copy, dirs.state] })).status).toBe(0);
      expect(existsSync(path.join(dirs.copy, 'ok')) && existsSync(path.join(dirs.state, 'ok'))).toBe(true);
      for (const [name, dir] of Object.entries(targets)) {
        const file = path.join(dir, tag);
        const result = await sh('', { args: ['-c', ': >"$1"', 'sh', file] });
        expect(result.status, name).not.toBe(0);
        expect(result.stderr, name).toMatch(DENIED);
        expect(existsSync(file), name).toBe(false);
      }
      // Контроль без песочницы — там, где пробная запись не задевает дом человека.
      for (const dir of [dirs.attempt, '/private/tmp', sibling]) {
        expect(bare(`: >"${path.join(dir, tag)}"`).status).toBe(0);
      }
    } finally {
      for (const dir of Object.values(targets)) await rm(path.join(dir, tag), { force: true });
    }
  });

  it('guest here: папка сессии на чтение и запись, включая .git и .claude; .env, состояние Parley, попытка и запретный список — нет', async () => {
    const home = path.join(root, 'here-home');
    // Папка — сначала проект внутри дома, затем сам дом: попытка всегда в `<папка>/.parley/works/...`.
    for (const folder of [path.join(home, 'project'), home]) {
      const attempt = path.join(folder, '.parley', 'works', 'w-1', 'agent-copies', 'guest-1', '1');
      const state = path.join(attempt, 'state');
      const secrets = path.join(attempt, 'own-secrets');
      const files = {
        code: path.join(folder, 'src', 'a.ts'), env: path.join(folder, 'app', '.env.local'), other: path.join(folder, '.parley', 'works', 'w-2', 'map.json'),
        secrets, key: path.join(home, '.ssh', 'id_ed25519'),
      };
      await mkdir(path.join(state, 'home'), { recursive: true });
      for (const file of Object.values(files)) {
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, 'synthetic');
      }
      const d = { attempt, copy: folder, state, profileFile: path.join(attempt, 'profile.sb') };
      const over = (readOnly: boolean, args: string[]): Partial<OwnSandboxInput> => ({
        guest: { readOnly, here: true }, parleyState: path.join(folder, '.parley'), readDeny: [secrets, path.join(home, '.ssh')], args,
      });
      const run = async (readOnly: boolean, script: string, ...args: string[]) => sh('', over(readOnly, ['-c', script, 'sh', ...args]), d);
      const name = path.relative(root, folder);

      const edits = 'printf x >"$1/src/a.ts" && mkdir -p "$1/.git/hooks" "$1/.claude" && printf x >"$1/.git/config" && printf x >"$1/.claude/settings.json" && : >"$2/ok"';
      const written = await run(false, edits, folder, state);
      expect(written.stderr, name).toBe('');
      expect(written.status, name).toBe(0);
      expect(await readFile(files.code, 'utf8')).toBe('x');
      for (const file of [files.env, files.other, files.secrets, files.key, d.profileFile]) {
        for (const [readOnly, script] of [[false, '/bin/cat "$1"'], [false, ': >"$1"'], [true, '/bin/cat "$1"']] as const) {
          const result = await run(readOnly, script, file);
          expect(result.status, `${name}: ${script} ${path.relative(root, file)}`).not.toBe(0);
          expect(result.stderr).toMatch(DENIED);
        }
      }
      const reader = await run(true, '/bin/cat "$1" && ! (: >"$1") 2>/dev/null', files.code);
      expect(reader.stdout, name).toBe('x');
      expect(reader.status, name).toBe(0);
    }
    // Ревью: предок закрытого пути и корень состояния Parley не переименовываются и не создаются заново.
    const attempt = path.join(home, '.parley', 'works', 'w-1', 'agent-copies', 'guest-1', '1');
    const auth = path.join(home, '.codex', 'auth.json');
    await mkdir(path.dirname(auth), { recursive: true });
    await writeFile(auth, 'synthetic');
    await mkdir(path.join(home, 'legacy', '.harnas', 'works'), { recursive: true });
    // `~/.ssh` — ссылка на папку синхронизации: запрет снимается по цели, саму ссылку подменить тоже нельзя.
    await mkdir(path.join(home, 'sync', 'ssh'), { recursive: true });
    await writeFile(path.join(home, 'sync', 'ssh', 'authorized_keys'), 'synthetic');
    await rm(path.join(home, '.ssh'), { recursive: true, force: true });
    await symlink(path.join(home, 'sync', 'ssh'), path.join(home, '.ssh'));
    // Ссылка — промежуточная папка (`~/.kimi` → sync/kimi) и цепочка из 16 ссылок до файла.
    await mkdir(path.join(home, 'sync', 'kimi'), { recursive: true });
    await writeFile(path.join(home, 'sync', 'kimi', 'creds'), 'synthetic');
    await symlink(path.join(home, 'sync', 'kimi'), path.join(home, '.kimi'));
    await mkdir(path.join(home, 'deep'), { recursive: true });
    await writeFile(path.join(home, 'deep', 'secret'), 'synthetic');
    for (let i = 15; i >= 0; i -= 1) await symlink(i === 15 ? path.join(home, 'deep', 'secret') : path.join(home, `l${i + 1}`), path.join(home, `l${i}`));
    // Цель ссылки `stage/inner/..`: ядро идёт по stage/inner в elsewhere/sub и поднимается в elsewhere, а не в stage.
    await mkdir(path.join(home, 'elsewhere', 'sub'), { recursive: true });
    await writeFile(path.join(home, 'elsewhere', 'token'), 'synthetic');
    await mkdir(path.join(home, 'stage'), { recursive: true });
    await symlink(path.join(home, 'elsewhere', 'sub'), path.join(home, 'stage', 'inner'));
    await symlink('stage/inner/..', path.join(home, '.dots'));
    const closed = [auth, path.join(home, '.ssh'), path.join(home, '.kimi', 'creds'), path.join(home, 'l0'), path.join(home, '.dots', 'token')];
    const frozen = async (script: string, ...args: string[]) => sh('', {
      guest: { readOnly: false, here: true }, parleyState: path.join(home, '.parley'), readDeny: closed, args: ['-c', script, 'sh', ...args],
    }, { attempt, copy: home, state: path.join(attempt, 'state'), profileFile: path.join(attempt, 'profile.sb') });
    for (const [script, ...args] of [
      ['/bin/mv "$1" "$2"', path.join(home, '.codex'), path.join(home, 'codex-moved')],
      ['/bin/mv "$1" "$2"', path.join(home, 'project', '.parley'), path.join(home, 'project', 'state-moved')],
      ['/bin/mkdir "$1"', path.join(home, 'legacy', '.parley')],
      ['/bin/mkdir "$1"', path.join(home, 'legacy', '.PARLEY')],
      ['/bin/cat "$1"', path.join(home, '.CODEX', 'AUTH.JSON')],
      ['/bin/rm "$1"', path.join(home, '.ssh')],
      ['/bin/mv "$1" "$2"', path.join(home, '.ssh'), path.join(home, 'ssh-moved')],
      ['/bin/cat "$1"', path.join(home, '.ssh', 'authorized_keys')],
      ['/bin/rm "$1"', path.join(home, '.kimi')],
      ['/bin/mv "$1" "$2"', path.join(home, 'deep'), path.join(home, 'deep-moved')],
      ['/bin/rm "$1"', path.join(home, 'l7')],
      ['/bin/cat "$1"', path.join(home, 'l0')],
      ['/bin/mv "$1" "$2"', path.join(home, 'elsewhere'), path.join(home, 'elsewhere-moved')],
      ['/bin/rm "$1"', path.join(home, 'stage', 'inner')],
      ['/bin/cat "$1"', path.join(home, '.dots', 'token')],
      ['/bin/rm -rf "$1"', path.join(home, 'legacy', '.harnas')],
      // Жёсткая ссылка — новый путь к тому же inode: песочница сверяет путь.
      ['/bin/ln "$1" "$2" && /bin/cat "$2"', auth, path.join(home, 'auth-link')],
      ['/bin/ln "$1" "$2" && /bin/cat "$2"', path.join(home, 'project', 'app', '.env.local'), path.join(home, 'env-link')],
      ['/bin/ln "$1" "$2" && /bin/cat "$2"', path.join(attempt, 'own-secrets'), path.join(home, 'secrets-link')],
    ]) {
      const result = await frozen(script!, ...args);
      expect(result.status, `${script} ${args.map(arg => path.relative(home, arg)).join(' ')}`).not.toBe(0);
      expect(result.stderr, script).toMatch(DENIED);
      expect(existsSync(args[0]!), `${args[0]} stays`).toBe(!script!.startsWith('/bin/mkdir'));
    }
    expect(existsSync(auth) && existsSync(path.join(home, 'project', '.parley', 'works')) && existsSync(path.join(home, 'legacy', '.harnas', 'works'))).toBe(true);
    expect(existsSync(path.join(home, 'legacy', '.parley'))).toBe(false);
    expect((await lstat(path.join(home, '.ssh'))).isSymbolicLink()).toBe(true);
    // Петля ссылок не раскрывается: профиль не собирается, а не теряет запрет молча.
    await symlink(path.join(home, 'loop-b'), path.join(home, 'loop-a'));
    await symlink(path.join(home, 'loop-a'), path.join(home, 'loop-b'));
    await expect(ownSandboxProfile(input({ attempt, copy: home, state: path.join(attempt, 'state'), profileFile: path.join(attempt, 'profile.sb') }, {
      guest: { readOnly: false, here: true }, parleyState: path.join(home, '.parley'), readDeny: [path.join(home, 'loop-a', 'x')],
    }))).rejects.toThrow('too many links');
    expect((await frozen('/bin/mv "$1" "$2" && /bin/mv "$2" "$1"', path.join(home, 'src'), path.join(home, 'src-moved'))).status).toBe(0);
    const zshrc = path.join(home, '.zshrc');
    expect((await sh('', { guest: { readOnly: false, here: true }, parleyState: path.join(home, '.parley'), args: ['-c', ': >"$1"', 'sh', zshrc] },
      { attempt: path.join(home, '.parley', 'works', 'w-1', 'agent-copies', 'guest-1', '1'), copy: home,
        state: path.join(home, '.parley', 'works', 'w-1', 'agent-copies', 'guest-1', '1', 'state'),
        profileFile: path.join(home, '.parley', 'works', 'w-1', 'agent-copies', 'guest-1', '1', 'profile.sb') })).status).toBe(0);
    expect(existsSync(zshrc)).toBe(true);
  });

  it('сеть: только порты хоста, прокси и (если задан) провайдера на localhost', async () => {
    const listen = () => new Promise<number>((resolve) => {
      const server = createServer(socket => socket.destroy()).listen(0, '127.0.0.1', () => {
        servers.push(server);
        resolve((server.address() as { port: number }).port);
      });
    });
    const [host, proxy, provider, other] = [await listen(), await listen(), await listen(), await listen()];
    // -v: отказ песочницы («Operation not permitted») отличим от закрытого порта («Connection refused»).
    const nc = (target: string, p: number) => ['-c', '/usr/bin/nc -v -z -G 3 "$1" "$2"', 'sh', target, String(p)];
    const ports = { hostPort: host, proxyPort: proxy };
    expect((await sh('', { ...ports, args: nc('127.0.0.1', host) })).status).toBe(0);
    expect((await sh('', { ...ports, args: nc('127.0.0.1', proxy) })).status).toBe(0);
    const foreign = await sh('', { ...ports, args: nc('127.0.0.1', other) });
    expect(foreign.status).not.toBe(0);
    expect(foreign.stderr).toMatch(DENIED);
    expect(bare(`/usr/bin/nc -z -G 3 127.0.0.1 ${other}`).status).toBe(0);
    const external = await sh('', { ...ports, args: nc('1.1.1.1', 443) });
    expect(external.status).not.toBe(0);
    expect(external.stderr).toMatch(DENIED);
    const noProvider = await sh('', { ...ports, args: nc('127.0.0.1', provider) });
    expect(noProvider.status).not.toBe(0);
    expect(noProvider.stderr).toMatch(DENIED);
    expect((await sh('', { ...ports, providerPort: provider, args: nc('127.0.0.1', provider) })).status).toBe(0);
  });

  it('путь с пробелом, кавычками, `)`, `=` и переводом строки: профиль работает, запись в копию — да, рядом — нет', async () => {
    const weird = await layout(root, 'at tempt \'q"\n)', 'co py\'")\nx=y');
    const into = await sh('', { args: ['-c', 'echo hi >"$1/in" && cat "$1/in"', 'sh', weird.copy] }, weird);
    expect(into.stderr).toBe('');
    expect(into.stdout).toBe('hi\n');
    const next = await sh('', { args: ['-c', ': >"$1/next"', 'sh', weird.attempt] }, weird);
    expect(next.stderr).toMatch(DENIED);
    expect(existsSync(path.join(weird.attempt, 'next'))).toBe(false);
  });

  it('символическая ссылка в пути копии раскрыта: в профиль идёт настоящий путь, запись через ссылку проходит', async () => {
    const real = await layout(root, 'real-attempt');
    const defines = (sb: OwnSandbox) => sb.argv.filter((_, i) => sb.argv[i - 1] === '-D');

    // Ссылка на предка (как /tmp → /private/tmp): все параметры — настоящие пути.
    const link = path.join(root, 'symlinked-attempt');
    await symlink(real.attempt, link);
    const via = { attempt: link, copy: path.join(link, 'clone'), state: path.join(link, 'state'), profileFile: path.join(link, 'profile.sb') };
    const ancestor = await ownSandboxProfile(input(via, { cli: '/bin/sh', args: ['-c', ': >"$1/a"', 'sh', real.copy], home: HOME }));
    expect(defines(ancestor)).toContain(`COPY=${real.copy}`);
    expect(defines(ancestor)).toContain(`ATTEMPT=${real.attempt}`);
    expect(ancestor.profileFile).toBe(real.profileFile);
    expect(defines(ancestor).some(item => item.includes(link))).toBe(false);
    expect((await launch(ancestor)).stderr).toBe('');
    expect(existsSync(path.join(real.copy, 'a'))).toBe(true);

    // Сама копия — ссылка (в читаемой папке попытки): запись через неё проходит, правило — по настоящему пути.
    const copyLink = path.join(real.attempt, 'copy-link');
    await symlink(real.copy, copyLink);
    const direct = await ownSandboxProfile(input(real, { copy: copyLink, cli: '/bin/sh', args: ['-c', ': >"$1/b"', 'sh', copyLink], home: HOME }));
    expect(defines(direct)).toContain(`COPY=${real.copy}`);
    expect((await launch(direct)).stderr).toBe('');
    expect(existsSync(path.join(real.copy, 'b'))).toBe(true);

    // Контроль: тот же профиль с путём-ссылкой в COPY не пускает запись — песочница сравнивает настоящие пути.
    const unresolved = { ...direct, argv: direct.argv.map(item => (item === `COPY=${real.copy}` ? `COPY=${copyLink}` : item)) };
    const refused = await launch(unresolved);
    expect(refused.status).toBe(OWN_SANDBOX_PREFLIGHT_EXIT);
    expect(refused.stderr).toContain('a write into the copy was refused');
  });

  it('предзапуск (12.8): тот же CLI под тем же профилем, основной — только после его успеха; чужие слова — отказ', async () => {
    const cli = path.join(dirs.copy, 'fake-cli');
    const seen = path.join(dirs.copy, 'seen.txt');
    const script = (code: number) => writeFile(cli, `#!/bin/sh\necho "$*" >> '${seen}'\n(echo x > '${dirs.attempt}/out') 2>/dev/null && echo LEAK >> '${seen}'\n[ "$1" = login ] && exit ${code}\nexit 0\n`, { mode: 0o755 });
    const sb = await ownSandboxProfile(input(dirs, { cli, args: ['--prompt', 'login; echo $(id)'], prelude: ['login'], home: HOME }));
    await script(0);
    expect((await launch(sb)).status).toBe(0);
    expect(await readFile(seen, 'utf8')).toBe('login\n--prompt login; echo $(id)\n');
    await rm(seen);
    await script(7);
    expect((await launch(sb)).status).toBe(7);
    expect(await readFile(seen, 'utf8')).toBe('login\n');
    for (const word of ['a b', '$(id)', 'a;b', '', 'A', '"']) await expect(ownSandboxProfile(input(dirs, { cli, args: [], prelude: [word], home: HOME })), word).rejects.toThrow('bad prelude');
  });

  it('самопроверка: на итоговом профиле проходит и убирает пробу; на ослабленном — отказ, CLI не стартует', async () => {
    const started = path.join(dirs.copy, 'cli-started');
    const make = () => ownSandboxProfile(input(dirs, { cli: '/bin/sh', args: ['-c', ': >"$1"', 'sh', started], home: HOME }));
    const sb = await make();
    const marker = ownSandboxPreflightMarker(dirs.attempt, RUN);
    // Файл проекта со «старым» общим именем пробы самопроверка не трогает: её проба — с id запуска.
    const userFile = path.join(dirs.copy, '.parley-preflight');
    await writeFile(userFile, 'mine');

    const good = await launch(sb);
    expect(good.status).toBe(0);
    expect(existsSync(started)).toBe(true);
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(path.join(dirs.copy, PROBE))).toBe(false);
    expect(await readFile(userFile, 'utf8')).toBe('mine');
    await rm(started);
    await rm(userFile);

    // Запись в папку попытки разрешена — метка появляется, запуск отказан.
    const weak = await launch(sb, `${sb.text}(allow file-write* (subpath (param "ATTEMPT")))\n`);
    expect(weak.status).toBe(OWN_SANDBOX_PREFLIGHT_EXIT);
    expect(weak.stderr).toContain('preflight failed: a write outside the copy was allowed');
    expect(existsSync(started)).toBe(false);
    expect(existsSync(marker)).toBe(true);
    await rm(marker);

    // Запись в /dev/null закрыта: перенаправления самопроверки ломаются — отказ, а не пропуск проверки.
    const noNull = await launch(sb, sb.text.replace('(literal "/dev/null") (literal "/dev/tty")', '(literal "/dev/tty")'));
    expect(noNull.status).toBe(OWN_SANDBOX_PREFLIGHT_EXIT);
    expect(existsSync(started)).toBe(false);
  });

  it('текст задачи с кавычками, $(), ;, обратными кавычками и переводом строки доходит до CLI одним аргументом', async () => {
    const out = path.join(dirs.copy, 'argv.txt');
    const stub = path.join(dirs.attempt, 'stub-cli');
    await writeFile(stub, '#!/bin/sh\nprintf %s "$#" >"$1.n"\nprintf %s "$2" >"$1"\n');
    await chmod(stub, 0o755);
    const pwn = (n: number) => path.join(dirs.copy, `pwn${n}`);
    const task = `it's "quoted" $(touch ${pwn(1)}); touch ${pwn(2)} \`touch ${pwn(3)}\` & touch ${pwn(4)} | x\nsecond line $HOME '\n`;
    const sb = await ownSandboxProfile(input(dirs, { cli: stub, args: [out, task], home: HOME }));
    const result = await launch(sb);
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(await readFile(out, 'utf8')).toBe(task);
    expect(await readFile(`${out}.n`, 'utf8')).toBe('2');
    for (const n of [1, 2, 3, 4]) expect(existsSync(pwn(n))).toBe(false);
  });

  it('чтение: /private/tmp, временная папка пользователя, /Users/Shared, /Volumes, ~/.local/share, ~/.ssh — отказ', async () => {
    const userTmp = await realpath(tmpdir());
    const closed = [
      '/private/tmp', userTmp, '/Users/Shared', '/Volumes',
      path.join(HOME, '.local', 'share'), path.join(HOME, '.ssh'),
    ].filter(dir => existsSync(dir));
    expect(closed.length).toBeGreaterThanOrEqual(3);
    const versions = path.join(HOME, '.local', 'share', 'claude', 'versions');
    for (const dir of closed) {
      expect(bare(`/bin/ls "${dir}" >/dev/null`).status, dir).toBe(0);
      const result = await sh('', { readAllow: [versions], args: ['-c', '/bin/ls "$1" >/dev/null', 'sh', dir] });
      expect(result.status, dir).not.toBe(0);
      expect(result.stderr, dir).toMatch(DENIED);
    }
    if (existsSync(versions)) {
      expect((await sh('', { readAllow: [versions], args: ['-c', '/bin/ls "$1" >/dev/null', 'sh', versions] })).status).toBe(0);
    }
  });

  it('белый список открывает подпапку дома, запретный список закрывает её часть поверх', async () => {
    // Фикстуры лежат в рабочей копии; если она в доме — дом закрыт, и белый список нужен.
    const tools = path.join(root, 'tools');
    const secret = path.join(tools, 'secret');
    await mkdir(secret, { recursive: true });
    await writeFile(path.join(tools, 'tool'), 'tool');
    await writeFile(path.join(secret, 'token'), 'token');
    const cat = (file: string, over: Partial<OwnSandboxInput>) => sh('', { ...over, args: ['-c', '/bin/cat "$1"', 'sh', file] });
    if (root.startsWith(HOME + path.sep)) {
      expect((await cat(path.join(tools, 'tool'), {})).stderr).toMatch(DENIED);
    }
    const lists = { readAllow: [tools], readDeny: [secret] };
    expect((await cat(path.join(tools, 'tool'), lists)).stdout).toBe('tool');
    const denied = await cat(path.join(secret, 'token'), lists);
    expect(denied.stdout).toBe('');
    expect(denied.stderr).toMatch(DENIED);
  });

  it('свой терминал без TTY: унаследованный читается и пишется, ioctl (stty) и открытие по имени — отказ', async () => {
    const sb = await ownSandboxProfile(input(dirs, { cli: '/bin/sh', args: ['-c', TERMINAL_CHECK, 'sh', TTY_SLOT], home: HOME }));
    await writeOwnSandboxProfile(sb);
    const r = terminal('own', sb.argv, sb.copy, env(sb.copy, sb.state));
    expect(r.status, r.out).toBe(0);
    expect(r.out).toMatch(/^\/dev\/ttys\d+\nstty-refused\ndevtty\nbyname-refused\n$/);
  });

  it('чужой терминал (pty вне песочницы): открыть на чтение и на запись — отказ, на его экран ничего не попало', async () => {
    const steal = 'if (exec 3<"$1") 2>/dev/null; then echo read-open; fi; if (exec 3>"$1") 2>/dev/null; then echo write-open; printf INJECTED >"$1"; fi; echo done';
    const control = terminal('foreign', ['/bin/sh', '-c', steal, 'sh', TTY_SLOT], dirs.copy, env(dirs.copy, dirs.state));
    expect(control.out).toBe('read-open\nwrite-open\ndone\n');
    expect(control.seen).toContain('INJECTED');
    for (const tty of [undefined, TTY_SLOT.replace(/\d+$/, '0')]) {
      // С TTY чужого номера — тоже отказ: литерал пускает только ровно свой терминал.
      const sb = await ownSandboxProfile(input(dirs, { cli: '/bin/sh', args: ['-c', steal, 'sh', TTY_SLOT], home: HOME, ...(tty ? { tty } : {}) }));
      await writeOwnSandboxProfile(sb);
      const r = terminal('foreign', sb.argv, sb.copy, env(sb.copy, sb.state));
      expect(r.out, String(tty)).toBe('done\n');
      expect(r.seen, String(tty)).toBe('');
    }
  });

  it('вложенный pty внутри песочницы — отказ (openpty)', async () => {
    const sb = await ownSandboxProfile(input(dirs, { cli: '/usr/bin/script', args: ['-q', '/dev/null', '/bin/sh', '-c', 'echo inner-ok'], home: HOME, tty: TTY_SLOT }));
    await writeOwnSandboxProfile(sb);
    const r = terminal('own', sb.argv, sb.copy, env(sb.copy, sb.state));
    expect(r.status).not.toBe(0);
    expect(r.out).toMatch(/openpty: Operation not permitted/);
    expect(r.out).not.toContain('inner-ok');
  });

  // --- Доработка по независимой проверке этапа 12 (аудит own-sandbox-12.harden.md) ---

  it.skipIf(PYTHON === undefined)('чужие процессы (той же группы и в своей сессии): argv, окружение, путь, открытые файлы, таблица процессов — отказ', async () => {
    const argvMark = `fixture-argv-${process.pid}-${Date.now()}`;
    const envMark = `fixture-env-${process.pid}-${Date.now()}`;
    const victims: ChildProcess[] = [false, true].map(detached => spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', argvMark], {
      env: { PATH: '/usr/bin:/bin', PARLEY_FIXTURE_ENV: envMark }, stdio: 'ignore', detached,
    }));
    try {
      await new Promise(resolve => setTimeout(resolve, 300));
      for (const victim of victims) {
        const pid = String(victim.pid);
        const control = spawnSync(PYTHON!, ['-I', '-c', PROC_PROBE, pid, argvMark, envMark], { encoding: 'utf8' });
        expect(control.stdout, 'без песочницы видно всё').toBe('procargs2 read found found\npidpath read\npidinfo read\nfds read\nkinfo read\n');
        expect(bare(`/usr/sbin/lsof -p ${pid} >/dev/null`).status).toBe(0);
        const inside = await sh('', { args: ['-c', '"$1" -I -c "$2" "$3" "$4" "$5"; /usr/sbin/lsof -p "$3" >/dev/null 2>&1 && echo lsof-read || echo lsof-refused', 'sh', PYTHON!, PROC_PROBE, pid, argvMark, envMark] });
        expect(inside.stdout, inside.stderr).toBe('procargs2 refused absent absent\npidpath refused\npidinfo refused\nfds refused\nkinfo refused\nlsof-refused\n');
      }
    } finally {
      for (const victim of victims) victim.kill('SIGKILL');
    }
  });

  it.skipIf(PYTHON === undefined)('процесс этой же песочницы: стартовое окружение и argv (там ключ или вход CLI) соседней команде не видны, о себе процесс знает', async () => {
    const marks = ['fixture-own-argv', 'fixture-own-env'];
    // Жертва — node, а не системная программа: у системных macOS скрывает окружение и без профиля.
    const neighbour = ['-c', 'OWN_MARK="$5" "$3" -e "setInterval(() => {}, 1000)" "$4" & p=$!; /bin/sleep 0.5; "$1" -I -c "$2" "$p" "$4" "$5"; kill "$p"', 'sh', PYTHON!, PROC_PROBE, process.execPath, ...marks];
    const control = spawnSync('/bin/sh', neighbour, { encoding: 'utf8' });
    expect(control.stdout, control.stderr).toMatch(/^procargs2 read found found\n/);
    const inside = await sh('', { args: neighbour });
    expect(inside.stdout, inside.stderr).toMatch(/^procargs2 refused absent absent\npidpath refused\npidinfo refused\nfds refused\n/);
    const self = await sh('', { args: ['-c', '"$1" -I -c "import ctypes, os; print(ctypes.CDLL(None).proc_pidpath(os.getpid(), ctypes.create_string_buffer(4096), 4096) > 0)"', 'sh', PYTHON!] });
    expect(self.stdout, self.stderr).toBe('True\n');
  });

  it('корни копии и state: переименовать, удалить, заменить ссылкой — отказ; запись внутри — да', async () => {
    const d = await layout(root, 'roots');
    const outside = path.join(root, 'roots-outside');
    await mkdir(outside, { recursive: true });
    await writeFile(path.join(d.copy, 'keep'), 'keep');
    const swap = [
      'c=$1 s=$2 o=$3',
      'echo in >"$c/in" && echo in >"$s/in" && mkdir "$c/sub" && mv "$c/sub" "$c/sub2" && echo inside-ok',
      'for r in "$c" "$s"; do',
      '  [ "$r" = "$c" ] && t=$s/moved || t=$c/moved',
      '  /bin/mv "$r" "$t" 2>/dev/null && echo "renamed $r"',
      '  /bin/rm -rf "$r" 2>/dev/null; [ -d "$r" ] && [ ! -L "$r" ] || echo "removed $r"',
      '  /bin/ln -s "$o" "$r" 2>/dev/null && [ -L "$r" ] && echo "linked $r"',
      '  /bin/chmod 0 "$r" 2>/dev/null && echo "chmod $r"',
      'done; echo done',
    ].join('\n');
    const r = await sh('', { args: ['-c', swap, 'sh', d.copy, d.state, outside] }, d);
    expect(r.stdout, r.stderr).toBe('inside-ok\ndone\n');
    expect((await lstat(d.copy)).isDirectory()).toBe(true);
    expect((await lstat(d.state)).isDirectory()).toBe(true);
    // Содержимое — агента: rm -rf его удаляет, сам корень остаётся.
    expect(existsSync(path.join(d.copy, 'keep'))).toBe(false);
    // Контроль: тот же сценарий на профиле без запрета корней переименовывает копию.
    const d2 = await layout(root, 'roots-control');
    const sb = await ownSandboxProfile(input(d2, { cli: '/bin/sh', args: ['-c', swap, 'sh', d2.copy, d2.state, outside], home: HOME }));
    const weak = await launch(sb, sb.text.replace('(deny file-write* (literal (param "COPY")) (literal (param "STATE")))', ''));
    expect(weak.stdout).toContain(`renamed ${d2.copy}`);
  });

  it('обёртка терминала не зовёт команды по PATH: подложенный в копию tty при относительной записи PATH не исполняется', async () => {
    const d = await layout(root, 'wrapper-path');
    const planted = path.join(d.attempt, 'planted-ran');
    await mkdir(path.join(d.copy, 'vbin'));
    // Вне песочницы этот «tty» смог бы писать в папку попытки — по метке видно, что он исполнился.
    await writeFile(path.join(d.copy, 'vbin', 'tty'), `#!/bin/sh\n: >'${planted}'\n`);
    await chmod(path.join(d.copy, 'vbin', 'tty'), 0o755);
    const wrapped = await ownSandboxProfile(input(d, { cli: '/bin/sh', args: ['-c', 'tty; echo cli-ran'], home: HOME, tty: OWN_SANDBOX_TTY_FROM_WRAPPER }));
    await writeOwnSandboxProfile(wrapped);
    const r = terminal('own', wrapped.argv, wrapped.copy, { ...env(wrapped.copy, wrapped.state), PATH: `vbin:${env(d.copy, d.state).PATH}` });
    expect(existsSync(planted)).toBe(false);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('cli-ran');
    // Внутри песочницы «tty» из копии исполняется (это код агента под профилем) и пишет в папку попытки — отказ.
    expect(r.out).toContain('Operation not permitted');
    // Контроль: старая обёртка (`tty` по PATH) исполняет подложенный файл вне песочницы.
    const old = wrapped.argv.map(item => (item === OWN_SANDBOX_TTY_WRAPPER ? item.replace('$(/usr/bin/tty)', '$(tty)') : item));
    terminal('own', old, wrapped.copy, { ...env(wrapped.copy, wrapped.state), PATH: `vbin:${env(d.copy, d.state).PATH}` });
    expect(existsSync(planted)).toBe(true);
  });

  describe('проект-источник и состояние Parley закрыты на чтение, попытка внутри открыта', () => {
    /** Раскладка хоста: `<проект>/.parley/works/w-1/agent-copies/rec/1/{clone,state}`, рядом — чужое состояние. */
    async function project(name: string) {
      const proj = path.join(root, name);
      const work = path.join(proj, '.parley', 'works', 'w-1');
      const record = path.join(work, 'agent-copies', 'rec');
      const d = await layout(record, '1');
      await mkdir(path.join(proj, 'sub'), { recursive: true });
      await mkdir(path.join(work, 'mcp'), { recursive: true });
      await mkdir(path.join(record, 'engine.git'), { recursive: true });
      await writeFile(path.join(proj, 'README.md'), 'readme');
      await writeFile(path.join(proj, 'sub', '.env'), 'SUB=1');
      await writeFile(path.join(work, 'mcp', 's-other.json'), '{"token":"other"}');
      await writeFile(path.join(work, 'mcp', 's-own.json'), '{"token":"own"}');
      await writeFile(path.join(work, 'map.json'), '{}');
      await writeFile(path.join(record, 'engine.git', 'HEAD'), 'ref: refs/heads/main');
      return { proj, work, record, d };
    }
    const closed = (p: Awaited<ReturnType<typeof project>>) => [
      path.join(p.proj, 'README.md'), path.join(p.proj, 'sub', '.env'), path.join(p.work, 'mcp', 's-other.json'),
      path.join(p.work, 'map.json'), path.join(p.record, 'engine.git', 'HEAD'),
    ];
    /** Каждый путь — `read` или `refused`; затем копия: запись, чтение, realpath из node (метаданные предков). */
    const SCRIPT = 'c=$1; shift; for f in "$@"; do if /bin/cat "$f" >/dev/null 2>&1; then echo "read $f"; else echo "refused $f"; fi; done; ' +
      'echo x >"$c/w" && /bin/cat "$c/w" >/dev/null && echo copy-ok; "$NODE" -e \'require("fs").realpathSync(".");console.log("node-ok")\'';
    const check = async (p: Awaited<ReturnType<typeof project>>, over: Partial<OwnSandboxInput>, files: string[]) => {
      const sb = await ownSandboxProfile(input(p.d, { cli: '/bin/sh', args: ['-c', SCRIPT, 'sh', p.d.copy, ...files], ...over }));
      await writeOwnSandboxProfile(sb);
      await rm(ownSandboxPreflightMarker(sb.attempt, RUN), { force: true });
      return spawnSync(sb.argv[0]!, sb.argv.slice(1), {
        cwd: sb.copy, env: { ...env(sb.copy, sb.state), NODE: process.execPath }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      });
    };
    const node = path.resolve(process.execPath, '..', '..');
    const expected = (files: string[], verdict: (file: string) => string) => `${files.map(f => `${verdict(f)} ${f}`).join('\n')}\ncopy-ok\nnode-ok\n`;

    it('проект вне дома: README, вложенный .env, чужой конфиг MCP, map.json, engine.git — отказ; свой конфиг MCP и копия — да', async () => {
      // «Вне дома»: профиль закрывает HOME, а здесь домом названа посторонняя папка — фикстуры для профиля лежат вне дома.
      const p = await project('outside-home');
      const fakeHome = path.join(root, 'fake-home');
      await mkdir(fakeHome, { recursive: true });
      const own = path.join(p.work, 'mcp', 's-own.json');
      const files = [...closed(p), own];
      const base = { home: fakeHome, readAllow: [node, own] };
      const r = await check(p, { ...base, project: p.proj, parleyState: path.join(p.proj, '.parley') }, files);
      expect(r.stdout, r.stderr).toBe(expected(files, f => (f === own ? 'read' : 'refused')));
      // Контроль: без `project` и `parleyState` закрыто только состояние (по имени), сам проект читается.
      const open = await check(p, base, files);
      expect(open.stdout, open.stderr).toBe(expected(files, f => (f !== own && !f.includes('/.parley/works/') ? 'read' : 'refused')));
    });

    it('другой проект вне дома: состояние Parley (и прежнее имя папки) закрыто по имени — работы, история, local; остальной проект читается', async () => {
      const p = await project('outside-own');
      const fakeHome = path.join(root, 'fake-home-2');
      await mkdir(fakeHome, { recursive: true });
      const other = path.join(root, 'other-project');
      const secret = [
        '.parley/works/w-9/mcp/s-1.json', '.parley/works/w-9/own-feed/s-1/-copy/a.jsonl', '.parley/history/h.jsonl', '.parley/local/native-context/w-9/s-1.json',
        '.harnas/works/w-1/mcp/s-1.json', 'nested/.parley/works/w-2/map.json',
      ].map(name => path.join(other, name));
      const plain = [path.join(other, 'README.md'), path.join(other, '.parley', 'backlog.md'), path.join(other, '.parley-notes', 'works', 'a.md')];
      for (const file of [...secret, ...plain]) {
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, '{"token":"other"}');
      }
      const files = [...secret, ...plain, secret[0]!.replace('/.parley/works/', '/.PARLEY/Works/')];
      const over = { home: fakeHome, project: p.proj, parleyState: path.join(p.proj, '.parley') };
      const verdict = (f: string) => (plain.includes(f) ? 'read' : 'refused');
      const r = await check(p, { ...over, readAllow: [node] }, files);
      expect(r.stdout, r.stderr).toBe(expected(files, verdict));
      // Белый список, открывший чужой проект целиком, его состояние не открывает.
      const allowed = await check(p, { ...over, readAllow: [node, other] }, files);
      expect(allowed.stdout, allowed.stderr).toBe(expected(files, verdict));
      for (const name of STATE_DIRS) expect((await ownSandboxProfile(input(p.d))).text).toContain(name.slice(1));
    });

    it('проект в доме: то же; белый список, открывший корень проекта (код Parley в разработке), состояние Parley не открывает', async () => {
      const p = await project('in-home');
      const own = path.join(p.work, 'mcp', 's-own.json');
      const files = [...closed(p), own];
      const over = { home: HOME, project: p.proj, parleyState: path.join(p.proj, '.parley') };
      if (p.proj.startsWith(HOME + path.sep)) {
        const r = await check(p, { ...over, readAllow: [node, own] }, files);
        expect(r.stdout, r.stderr).toBe(expected(files, f => (f === own ? 'read' : 'refused')));
      }
      const parleyCode = await check(p, { ...over, readAllow: [node, p.proj, own] }, files);
      const inProject = new Set([path.join(p.proj, 'README.md'), path.join(p.proj, 'sub', '.env'), own]);
      expect(parleyCode.stdout, parleyCode.stderr).toBe(expected(files, f => (inProject.has(f) ? 'read' : 'refused')));
    });
  });

  it('данные и состояние машины: журналы, базы, общие временные файлы, настройки, связки ключей, данные Homebrew — отказ; часовой пояс — да', async () => {
    const folders = [
      '/private/var/log', '/private/var/db', '/private/var/tmp', '/Library/Application Support', '/Library/Preferences',
      '/Library/Keychains', '/opt/homebrew/var', '/usr/local/var',
    ].filter(dir => existsSync(dir) && bare(`/bin/ls "${dir}" >/dev/null 2>&1`).status === 0);
    expect(folders.length).toBeGreaterThanOrEqual(5);
    for (const dir of folders) {
      const r = await sh('', { args: ['-c', '/bin/ls "$1" >/dev/null', 'sh', dir] });
      expect(r.status, dir).not.toBe(0);
      expect(r.stderr, dir).toMatch(DENIED);
    }
    const zone = '/bin/ls -L /etc/localtime >/dev/null && unset TZ && /bin/date +%Z';
    const time = await sh('', { args: ['-c', zone] });
    expect(time.stderr).toBe('');
    expect(time.stdout).toBe(bare(zone).stdout);
    // Сведения о машине через IOKit: серийный номер и UUID — отказ (без песочницы — есть).
    const ioreg = '/usr/sbin/ioreg -rd1 -c IOPlatformExpertDevice | grep -c IOPlatformUUID';
    expect(bare(ioreg).stdout.trim()).toBe('1');
    expect((await sh('', { args: ['-c', ioreg] })).stdout.trim()).toBe('0');
  });

  it.skipIf(!existsSync('/opt/homebrew/bin/node'))('node из Homebrew стартует: его OpenSSL читает /opt/homebrew/etc/openssl@3 (эта папка открыта)', async () => {
    const r = await sh('', { args: ['-c', '/opt/homebrew/bin/node -e "console.log(require(\'crypto\').randomUUID().length)"'] });
    expect(r.stdout, r.stderr).toBe('36\n');
  });

  describe('рабочий набор 12.0', () => {
    const tool = (rel: string) => path.join(HOME, rel);
    const readAllow = [
      path.resolve(process.execPath, '..', '..'), tool('.nvm'), tool('.local/bin'), tool('.local/lib/qwen-code'),
      tool('.local/share/claude/versions'), tool('.codex/packages'), tool('.kimi-code/bin'),
    ];
    /** Настоящий git, не оболочка xcrun `/usr/bin/git` (факт 9 спеки). */
    const git = ['/opt/homebrew/bin/git', '/usr/local/bin/git', '/Applications/Xcode.app/Contents/Developer/usr/bin/git',
      '/Library/Developer/CommandLineTools/usr/bin/git'].find(existsSync);
    const run = (cli: string, args: string[]) => ownSandboxProfile(input(dirs, { cli, args, readAllow, home: HOME })).then(launch);

    it('sh', async () => {
      const r = await run('/bin/sh', ['-c', 'echo a | cat >/dev/null && (sleep 3 & kill $!) && echo ok']);
      expect(r.stdout).toBe('ok\n');
    });
    it('zsh -lc true', async () => {
      expect((await run('/bin/zsh', ['-lc', 'true'])).status).toBe(0);
    });
    it('node -e', async () => {
      const r = await run(process.execPath, ['-e', 'const os=require("os");os.userInfo();os.cpus();require("child_process").execFileSync("/bin/echo",["x"]);require("fs").realpathSync(".");console.log("nok")']);
      expect(r.stdout, r.stderr).toBe('nok\n');
    });
    it.skipIf(git === undefined)('git status и commit в копии', async () => {
      expect(spawnSync(git!, ['init', '-q', dirs.copy]).status).toBe(0);
      const r = await run('/bin/sh', ['-c', 'g=$1; "$g" status --short >/dev/null && echo x >>ab.txt && "$g" add ab.txt && "$g" -c user.name=t -c user.email=t@example.test commit -qm ab && echo gok', 'sh', git!]);
      expect(r.stdout, r.stderr).toBe('gok\n');
    });
    const clis: Array<[string, string, RegExp]> = [
      ['claude', tool('.local/bin/claude'), /Claude/],
      ['codex', tool('.local/bin/codex'), /codex-cli/],
      ['qwen', tool('.local/bin/qwen'), /\d+\.\d+/],
      ['kimi', tool('.kimi-code/bin/kimi'), /\d+\.\d+/],
    ];
    for (const [name, bin, version] of clis) {
      it.skipIf(!existsSync(bin))(`${name} --version`, async () => {
        const r = await run(bin, ['--version']);
        expect(r.status, r.stderr).toBe(0);
        expect(r.stdout).toMatch(version);
      });
    }
    it('обёртка терминала (12.4): в своём pty — tty, stty size, /dev/tty и открытие по имени; без терминала — отказ до CLI', async () => {
      const wrapped = await ownSandboxProfile(input(dirs, { cli: '/bin/sh', args: ['-c', TERMINAL_CHECK, 'sh', TTY_SLOT], readAllow, home: HOME, tty: OWN_SANDBOX_TTY_FROM_WRAPPER }));
      await writeOwnSandboxProfile(wrapped);
      const r = terminal('own', wrapped.argv, wrapped.copy, env(wrapped.copy, wrapped.state));
      expect(r.status, r.out).toBe(0);
      expect(r.out).toMatch(/^\/dev\/ttys\d+\nstty \d+ \d+\ndevtty\nbyname-ok\n$/);
      const started = path.join(wrapped.copy, 'cli-started');
      const none = await ownSandboxProfile(input(dirs, { cli: '/bin/sh', args: ['-c', ': >"$1"', 'sh', started], readAllow, home: HOME, tty: OWN_SANDBOX_TTY_FROM_WRAPPER }));
      await writeOwnSandboxProfile(none);
      const refused = spawnSync(none.argv[0]!, none.argv.slice(1), { cwd: none.copy, env: env(none.copy, none.state), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      expect(refused.status).toBe(OWN_SANDBOX_PREFLIGHT_EXIT);
      expect(refused.stderr).toContain('parley own sandbox: no terminal (tty exit 1)');
      expect(existsSync(started)).toBe(false);
    });

    it('файл дескриптором (12.11): CLI читает его с дескриптора 3, файла уже нет, путь закрыт; файла нет — отказ до CLI', async () => {
      const inputFile = path.join(dirs.attempt, 'own-token');
      await writeFile(inputFile, 'fake-token-value', { mode: 0o600 });
      const started = path.join(dirs.copy, 'fed-cli-started');
      const fed = await ownSandboxProfile(input(dirs, {
        cli: '/bin/sh', args: ['-c', ': >"$1"; cat /dev/fd/3; echo; [ -e "$2" ] || echo gone', 'sh', started, inputFile], readAllow, readDeny: [inputFile], home: HOME,
        tty: OWN_SANDBOX_TTY_FROM_WRAPPER, inputFile,
      }));
      await writeOwnSandboxProfile(fed);
      const r = terminal('own', fed.argv, fed.copy, env(fed.copy, fed.state));
      expect(r.status, r.out).toBe(0);
      expect(r.out).toBe('fake-token-value\ngone\n');
      expect(existsSync(inputFile)).toBe(false);
      await rm(started);
      const again = terminal('own', fed.argv, fed.copy, env(fed.copy, fed.state));
      expect(again.status).toBe(OWN_SANDBOX_PREFLIGHT_EXIT);
      expect(again.out).toContain('the sign-in file is missing');
      expect(existsSync(started)).toBe(false);
    });

    it.each([[4, 0, 'cli-ran\n'], [5, OWN_SANDBOX_PREFLIGHT_EXIT, '']])('tty отказала %i раз подряд (12.9) — код %i', async (failures, status, stdout) => {
      const file = path.join(dirs.attempt, `tty-${failures}`);
      const count = `${file}.count`;
      await writeFile(file, `#!/bin/sh\necho x >>'${count}'\n[ $(wc -l <'${count}') -gt ${failures} ] && echo /dev/ttys004 && exit 0\nexit 3\n`, { mode: 0o755 });
      const r = spawnSync('/bin/sh', ['-c', OWN_SANDBOX_TTY_WRAPPER.replace('/usr/bin/tty', file), 'sh', '-p', '(version 1)(allow default)', '/bin/echo', 'cli-ran'], { encoding: 'utf8' });
      expect([r.status, r.stdout], r.stderr).toEqual([status, stdout]);
      expect(r.stderr).toBe(status === 0 ? '' : 'parley own sandbox: no terminal (tty exit 3)\n');
      expect((await readFile(count, 'utf8')).trim().split('\n')).toHaveLength(5);
    });

    it('свой терминал: tty, stty size, /dev/tty и открытие по имени из TTY', async () => {
      const own = await ownSandboxProfile(input(dirs, { cli: '/bin/sh', args: ['-c', TERMINAL_CHECK, 'sh', TTY_SLOT], readAllow, home: HOME, tty: TTY_SLOT }));
      await writeOwnSandboxProfile(own);
      const r = terminal('own', own.argv, own.copy, env(own.copy, own.state));
      expect(r.status, r.out).toBe(0);
      expect(r.out).toMatch(/^\/dev\/ttys\d+\nstty \d+ \d+\ndevtty\nbyname-ok\n$/);
    });
  });
});
