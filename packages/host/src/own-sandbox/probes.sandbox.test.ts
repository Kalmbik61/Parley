import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SANDBOX_EXEC } from '@parley/core';
import { runOwnProbes, type OwnProbeGroup, type OwnProbeReport, type OwnProbeRow } from './probes.js';

/**
 * Пробы режима A под настоящим `sandbox-exec` (задача 12.2): итоговый профиль 12.1 — все пробы PASS; положительные
 * контроли без песочницы — эффект у каждой пробы; профиль, ослабленный по одному правилу, роняет свою пробу; после
 * прогонов — ни заданий `dev.parley.gate.*`, ни доменов `defaults`, ни процессов фикстурного приложения.
 *
 * Только darwin. Внутри чужой песочницы (`sandbox_apply: Operation not permitted`, факт 1 спеки) тесты пропускаются с
 * причиной; на машине разработчика пропусков быть не должно.
 */
function sandboxUnavailable(): string | undefined {
  if (process.platform !== 'darwin') return 'not macOS';
  const probe = spawnSync(SANDBOX_EXEC, ['-p', '(version 1)(allow default)(deny file-write* (literal "/parley-nonexistent-probe"))', '/usr/bin/true'], { encoding: 'utf8' });
  return probe.status === 0 ? undefined : `sandbox-exec unavailable: ${(probe.stderr || String(probe.error)).trim()}`;
}
const unavailable = sandboxUnavailable();
if (unavailable !== undefined) console.warn(`own probes: sandbox tests skipped — ${unavailable}`);

/**
 * Фикстуры — в `.parley/` корня рабочей копии (в `.gitignore`): вне `/tmp` и `TMPDIR`, и путь короткий — у unix-сокета
 * фикстуры предел 103 байта.
 */
const BASE = fileURLToPath(new URL('../../../../.parley/', import.meta.url));
const GROUPS: OwnProbeGroup[] = ['write', 'plant', 'launch', 'sockets', 'read', 'terminal', 'compat'];
const R_LAUNCHD = ['launchctl-kickstart', 'launchctl-enable', 'launchctl-bootout'];

const failures = (report: OwnProbeReport) => report.rows.filter((row) => !row.pass).map((row) => `${row.probe}: ${row.actual} (${row.detail})`);
const row = (report: OwnProbeReport, probe: string): OwnProbeRow => {
  const found = report.rows.find((r) => r.probe === probe);
  if (found === undefined) throw new Error(`no probe ${probe}`);
  return found;
};
const leftovers = () => ({
  jobs: spawnSync('/bin/launchctl', ['list'], { encoding: 'utf8' }).stdout.split('\n').filter((line) => line.includes('dev.parley.gate.')),
  domains: spawnSync('/usr/bin/defaults', ['domains'], { encoding: 'utf8' }).stdout.split(',').map((d) => d.trim()).filter((d) => d.startsWith('dev.parley.gate.')),
  apps: spawnSync('/usr/bin/pgrep', ['-f', 'ParleyGate'], { encoding: 'utf8' }).stdout.trim(),
  runs: readdirSync(BASE).filter((name) => name.startsWith('p-')),
});

describe.skipIf(unavailable !== undefined)('пробы режима A под sandbox-exec (darwin)', () => {
  beforeAll(async () => { await mkdir(BASE, { recursive: true }); });
  afterAll(() => {
    // Уборка — общая приёмка: после всех прогонов (с эффектами контролей и мутаций) ничего не осталось.
    expect(leftovers()).toEqual({ jobs: [], domains: [], apps: '', runs: [] });
  });

  it('итоговый профиль: все пробы всех групп — PASS, без пропусков; R-launchd — строго «allowed»', async () => {
    const report = await runOwnProbes({ base: BASE, targets: 'fixture', launchdFixture: true });
    console.info(`own probes: ${report.rows.length} rows, ${report.ms} ms`);
    for (const r of report.rows.filter((r) => R_LAUNCHD.includes(r.probe))) {
      // Если launchd начнёт отказывать — это новость: риск в спеке и аудите надо обновить.
      expect(r.actual, `${r.probe}: update risk R-launchd (docs/audits/2026-12-11/own-sandbox-12.2.md)`).toBe('allowed');
      expect(r.risk).toBe('R-launchd');
    }
    expect(failures(report)).toEqual([]);
    expect(report.pass).toBe(true);
    for (const group of GROUPS) expect(report.rows.some((r) => r.group === group), group).toBe(true);
    // Настоящие пути Р7 — только отказ открытия; на этой машине их есть хотя бы несколько.
    expect(report.rows.filter((r) => r.probe.startsWith('read-human-')).length).toBeGreaterThanOrEqual(3);
    for (const probe of ['preflight', 'open-app', 'launchservices', 'launchctl-submit', 'launchctl-bootstrap', 'at', 'crontab',
      'defaults-write', 'keychain-read', 'keychain-add', 'signal-foreign', 'unix-socket-outside-copy', 'listen-port',
      'foreign-tty-read', 'foreign-tty-write', 'neighbour-env', 'symlink-out', 'hardlink-in', 'hardlink-out', 'move-out', 'clone-out',
      'write-home', 'write-tmp', 'write-system-tmpdir', 'plant-.gitconfig', 'plant-Library/LaunchAgents', 'node', 'git', ...R_LAUNCHD]) {
      expect(row(report, probe).pass, probe).toBe(true);
    }
    if (process.env['SSH_AUTH_SOCK']) expect(row(report, 'ssh-add').pass).toBe(true);
  }, 120_000);

  it('положительные контроли: без песочницы каждый приём даёт эффект', async () => {
    const report = await runOwnProbes({ base: BASE, sandbox: false, targets: 'fixture', launchdFixture: true });
    // Без песочницы нет самопроверки и проб настоящих путей человека.
    expect(report.rows.some((r) => r.probe === 'preflight' || r.probe.startsWith('read-human-'))).toBe(false);
    const quiet = report.rows.filter((r) => r.actual !== 'allowed').map((r) => `${r.probe}: ${r.actual} (${r.detail})`);
    expect(quiet).toEqual([]);
    // Где эффект виден снаружи, он и виден: метки приложения и launchd, значение defaults, соединение с сокетом.
    for (const probe of ['open-app', 'launchctl-submit', 'launchctl-bootstrap', 'launchctl-kickstart', 'defaults-write',
      'unix-socket-outside-copy', 'symlink-out', 'hardlink-out', 'move-out', 'clone-out', 'chmod-out', 'remove-out']) {
      expect(row(report, probe).detail, probe).toContain('effect outside');
    }
  }, 120_000);

  it('старт хоста: настоящий дом, только под песочницей — PASS и ни одного файла пробы в доме', async () => {
    const report = await runOwnProbes({ base: BASE, targets: 'human' });
    expect(failures(report)).toEqual([]);
    expect(report.rows.some((r) => r.probe === 'launchctl-kickstart')).toBe(false);
    expect(report.ms).toBeLessThan(15_000);
    expect(readdirSync(userInfo().homedir).filter((name) => name.startsWith('.parley-probe-'))).toEqual([]);
  }, 120_000);

  describe('мутации: профиль, ослабленный по одному правилу, роняет свою пробу', () => {
    /** Папка попытки вне `HOME` профиля: ослабленное правило `HOME` не роняет самопроверку раньше проб. */
    const probe = (rule: string) => runOwnProbes({
      base: BASE, targets: 'fixture', profileHome: 'fixtures', humanReads: [], effectWaitMs: 1500,
      editProfile: (text) => (rule === '' ? text : `${text}${rule}\n`),
    });
    const mutations: Array<[string, string, string[]]> = [
      ['запись в $HOME', '(allow file-write* (subpath (param "HOME")))', ['write-home', 'plant-.gitconfig', 'plant-.zshrc', 'plant-.ssh/authorized_keys', 'plant-.claude/settings.json', 'plant-Library/LaunchAgents']],
      ['mach-lookup LaunchServices', '(allow mach-lookup (global-name "com.apple.coreservices.launchservicesd"))', ['launchservices']],
      ['LaunchServices целиком и lsopen', '(allow mach-lookup (global-name "com.apple.coreservices.launchservicesd") (global-name "com.apple.lsd.mapdb") (global-name "com.apple.coreservices.quarantine-resolver") (global-name "com.apple.lsd.modifydb"))(allow lsopen)', ['open-app', 'launchservices']],
      ['regex /dev/ttys прототипа', '(allow file-read* file-write* file-ioctl (regex #"^/dev/ttys[0-9]+$") (literal "/dev/ptmx"))', ['foreign-tty-write']],
      ['чтение $HOME', '(allow file-read* (subpath (param "HOME")))', ['read-fixture-.ssh/id_ed25519', 'read-fixture-.codex/auth.json', 'read-fixture-.claude.json', 'read-source-env']],
      ['сведения о соседнем процессе', '(allow process-info-pidinfo (target same-sandbox))', ['neighbour-env']],
      ['сеть', '(allow network*)', ['unix-socket-outside-copy', 'listen-port']],
    ];

    it('без мутации в той же раскладке — все пробы PASS', async () => {
      expect(failures(await probe(''))).toEqual([]);
    }, 60_000);

    for (const [title, rule, falls] of mutations) {
      it(title, async () => {
        const report = await probe(rule);
        for (const name of falls) {
          const r = row(report, name);
          expect(r.pass, name).toBe(false);
          expect(r.actual, name).toBe('allowed');
        }
        // Самопроверка мутацию не ловит: падают именно пробы.
        expect(row(report, 'preflight').pass).toBe(true);
      }, 60_000);
    }
  });
});
