import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OWN_SANDBOX_PROFILE_VERSION } from '@parley/core';
import {
  currentOwnSandboxVersions,
  ensureOwnSandboxChecked,
  ownSandboxGate,
  readOwnSandboxCheck,
  startOwnSandboxCheck,
} from './check.js';
import { OWN_PROBES_VERSION, type OwnProbeReport } from './probes.js';

/** Подставной отчёт раннера: без песочницы и фикстур. */
const report = (failed: string[] = []): OwnProbeReport => ({
  rows: failed.map((probe) => ({ probe, group: 'launch', expected: 'denied', actual: 'allowed', pass: false, detail: 'exit=0' })),
  pass: failed.length === 0,
  failed,
  ms: 1,
});

describe('проверка песочницы own на новой версии macOS', () => {
  let dir = '';
  let file = '';
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'parley-own-check-'));
    file = path.join(dir, 'own-sandbox-check.json');
  });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  const at = () => new Date('2026-12-11T12:00:00Z');

  it('новая версия: раннер зовётся один раз, успех записывает версию; на той же версии раннер не зовётся', async () => {
    const run = vi.fn(async () => report());
    const macos = async () => '27.2.1 (26B131)';
    const first = await ensureOwnSandboxChecked({ file, macos, run, now: at });
    expect(run).toHaveBeenCalledTimes(1);
    expect(first).toEqual({ macos: '27.2.1 (26B131)', profile: OWN_SANDBOX_PROFILE_VERSION, probes: OWN_PROBES_VERSION, state: 'ok', at: '2026-12-11T12:00:00.000Z' });
    expect(await readOwnSandboxCheck(file)).toEqual(first);
    expect(ownSandboxGate(first, currentOwnSandboxVersions('27.2.1 (26B131)'))).toEqual({ state: 'ok' });

    expect(await ensureOwnSandboxChecked({ file, macos, run })).toEqual(first);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('провал выключает общую песочницу с причиной; на той же версии повторной пробы нет, на новой — есть', async () => {
    const run = vi.fn(async () => report(['open-app', 'write-home']));
    const record = await ensureOwnSandboxChecked({ file, macos: async () => '27.3 (27A1)', run, now: at });
    expect(record?.state).toBe('failed');
    expect(record?.failed).toEqual(['open-app', 'write-home']);
    expect(record?.reason).toBe('The own-mode sandbox failed its check on macOS 27.3 (27A1): open-app, write-home');
    const gate = ownSandboxGate(await readOwnSandboxCheck(file), currentOwnSandboxVersions('27.3 (27A1)'));
    expect(gate).toEqual({ state: 'failed', reason: record?.reason });

    await ensureOwnSandboxChecked({ file, macos: async () => '27.3 (27A1)', run });
    expect(run).toHaveBeenCalledTimes(1);

    const fixed = vi.fn(async () => report());
    expect((await ensureOwnSandboxChecked({ file, macos: async () => '27.3.1 (27A2)', run: fixed }))?.state).toBe('ok');
    expect(fixed).toHaveBeenCalledTimes(1);
  });

  it('другая версия профиля или набора проб — тоже повод проверить заново', async () => {
    await writeFile(file, JSON.stringify({ macos: '27.2.1 (26B131)', profile: 'old-profile', probes: OWN_PROBES_VERSION, state: 'ok', at: 'x' }));
    const run = vi.fn(async () => report());
    await ensureOwnSandboxChecked({ file, macos: async () => '27.2.1 (26B131)', run });
    expect(run).toHaveBeenCalledTimes(1);
    await writeFile(file, JSON.stringify({ macos: '27.2.1 (26B131)', profile: OWN_SANDBOX_PROFILE_VERSION, probes: 'old-probes', state: 'ok', at: 'x' }));
    await ensureOwnSandboxChecked({ file, macos: async () => '27.2.1 (26B131)', run });
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('раннер упал — провал с причиной «не смогла пройти»; длинный список имён обрезан', async () => {
    const crashed = await ensureOwnSandboxChecked({ file, macos: async () => '27.2.1 (26B131)', run: async () => { throw new Error('sandbox-exec unavailable'); } });
    expect(crashed).toMatchObject({ state: 'failed', failed: [], reason: 'The own-mode sandbox check could not run on macOS 27.2.1 (26B131): sandbox-exec unavailable' });

    const many = Array.from({ length: 11 }, (_, i) => `p${i}`);
    const record = await ensureOwnSandboxChecked({ file, macos: async () => '28.0 (28A1)', run: async () => report(many) });
    expect(record?.reason).toBe('The own-mode sandbox failed its check on macOS 28.0 (28A1): p0, p1, p2, p3, p4, p5, p6, p7, +3 more');
    expect(record?.failed).toEqual(many);
  });

  it('версию macOS не узнать — раннер не зовётся, отметки нет, допуска нет', async () => {
    const run = vi.fn(async () => report());
    expect(await ensureOwnSandboxChecked({ file, macos: async () => { throw new Error('no sw_vers'); }, run })).toBeNull();
    expect(run).not.toHaveBeenCalled();
    expect(await readOwnSandboxCheck(file)).toBeNull();
    expect(ownSandboxGate(null, currentOwnSandboxVersions('27.2.1 (26B131)'))).toEqual({ state: 'unchecked' });
  });

  it('допуск: отметка о других версиях или битый файл — «не проверено»', async () => {
    const run = vi.fn(async () => report());
    const record = await ensureOwnSandboxChecked({ file, macos: async () => '27.2.1 (26B131)', run });
    expect(ownSandboxGate(record, currentOwnSandboxVersions('27.3 (27A1)'))).toEqual({ state: 'unchecked' });
    await writeFile(file, '{not json');
    expect(await readOwnSandboxCheck(file)).toBeNull();
    await writeFile(file, JSON.stringify({ macos: 'a', profile: 'b', probes: 'c', state: 'failed', at: 'x' }));
    expect(await readOwnSandboxCheck(file)).toBeNull();
    // Битая отметка — проверка идёт заново и перезаписывает её.
    await ensureOwnSandboxChecked({ file, macos: async () => '27.2.1 (26B131)', run });
    expect(run).toHaveBeenCalledTimes(2);
    expect(JSON.parse(await readFile(file, 'utf8'))).toMatchObject({ state: 'ok' });
  });

  it('фоновый старт: done дожидается отметки, ошибка записи не роняет хост', async () => {
    const run = vi.fn(async () => report());
    const started = startOwnSandboxCheck({ file, macos: async () => '27.2.1 (26B131)', run });
    expect((await started.done)?.state).toBe('ok');
    const warn = vi.fn();
    // Папка вместо файла: запись отметки падает, `done` отдаёт null, а не исключение.
    const broken = startOwnSandboxCheck({ file: dir, macos: async () => '27.2.1 (26B131)', run, log: { info: vi.fn(), warn } });
    expect(await broken.done).toBeNull();
    expect(warn).toHaveBeenCalled();
  });
});
