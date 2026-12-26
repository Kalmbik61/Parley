/** Процессы попыток, которые пережили хост или его ручку (спецификация движка 2026-12-25, §6, граница 8). */
import { execFile } from 'node:child_process';
import { readdir, readlink, realpath } from 'node:fs/promises';
import path from 'node:path';
import { isAlive, processStartedAt, START_TOLERANCE_MS, type FlowProcess } from '@parley/core';

const pause = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });
/** `null` — чей это процесс, сказать нельзя: время запуска не записали или не прочли. */
async function same({ pid, startedAtProcess }: FlowProcess): Promise<boolean | null> {
  const now = await processStartedAt(pid);
  if (now === null || startedAtProcess === null) return null;
  return Math.abs(Date.parse(now) - Date.parse(startedAtProcess)) <= START_TOLERANCE_MS;
}
function signal(target: number, name: NodeJS.Signals | 0): boolean {
  try {
    process.kill(target, name);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}
/** Ждёт, пока группа не опустеет; `false` — за срок не опустела. */
async function empty(pid: number, ms: number): Promise<boolean> {
  for (const until = Date.now() + ms; ; await pause(50)) {
    if (!signal(-pid, 0)) return true;
    if (Date.now() >= until) return false;
  }
}

/** Рабочие папки процессов Linux: `lsof` там может не быть. Чужие процессы ядро не показывает, как и `lsof`. */
async function linuxProcesses(within: (cwd: string) => boolean): Promise<number[] | null> {
  const pids = (await readdir('/proc').catch(() => [])).filter((name) => /^\d+$/.test(name)).map(Number);
  const found = await Promise.all(pids.map(async (pid) => ({ pid, cwd: await readlink(`/proc/${pid}/cwd`).catch(() => null) })));
  return found.some(({ pid, cwd }) => pid === process.pid && cwd !== null) ? found.flatMap(({ pid, cwd }) => (cwd !== null && within(cwd) ? [pid] : [])) : null;
}

/** Кто работает в копии. `null` — узнать нечем: система другая или не показывает даже нас. */
export async function copyProcesses(copy: string): Promise<number[] | null> {
  const dir = await realpath(copy).catch(() => path.resolve(copy));
  const within = (cwd: string): boolean => cwd === dir || cwd.startsWith(`${dir}${path.sep}`);
  if (process.platform === 'linux') return linuxProcesses(within);
  if (process.platform !== 'darwin') return null;
  // Код 1 `lsof` возвращает и из-за чужих процессов, в которые ему не заглянуть.
  const output = await new Promise<string>((resolve) => { execFile('/usr/sbin/lsof', ['-w', '-a', '-d', 'cwd', '-Fpn'], { encoding: 'latin1', maxBuffer: 1 << 26, timeout: 10_000 }, (_error, stdout) => resolve(stdout)); });
  const lines = output.split('\n');
  if (!lines.includes(`p${process.pid}`)) return null;
  // Не-ASCII байты имени `lsof` печатает как `\\xHH`.
  const nameOf = (line: string): string =>
    Buffer.from(line.slice(1).replace(/\\x([0-9a-f]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))), 'latin1').toString('utf8');
  const inside = new Set<number>();
  let pid = 0;
  for (const line of lines) {
    if (line.startsWith('p')) pid = Number(line.slice(1));
    else if (line.startsWith('n') && within(nameOf(line))) inside.add(pid);
  }
  return [...inside];
}

/**
 * Вышел ли процесс попытки со всей группой. Ведущего уже нет — остаток группы добиваем: пока она жива, её номер никому не
 * достанется. `stop` — остановить и живой процесс, но только доказанно наш.
 */
export async function closeFlowProcess(recorded: FlowProcess, stop: boolean): Promise<boolean> {
  const { pid } = recorded;
  if (isAlive(pid)) {
    const ours = await same(recorded);
    if (ours === false) return true;
    if (isAlive(pid)) {
      if (ours === null || !stop || process.platform === 'win32') return false;
      signal(-pid, 'SIGTERM');
      if (await empty(pid, 3000)) return true;
    }
  }
  if (process.platform === 'win32') return true;
  signal(-pid, 'SIGKILL');
  return empty(pid, 2000);
}

/**
 * Закрывает процесс, который запустили, а PID записать не успели. Останавливаем только доказанно свой: единственный ведущий
 * группы в копии, появился после шага `since`, а запустил его хост — живой или уже погибший, тогда родитель у него PID 1.
 * Оболочка, которую человек открыл в этой папке, условию не отвечает. Доказательство — пустая копия.
 */
export async function closeLostProcess(copy: string, since: string): Promise<boolean> {
  const pids = await copyProcesses(copy);
  if (pids === null || pids.length === 0) return pids !== null;
  const ours: FlowProcess[] = [];
  for (const pid of pids) {
    const line = await new Promise<string>((resolve) => { execFile('ps', ['-o', 'ppid=,pgid=', '-p', String(pid)], (_error, stdout) => resolve(stdout)); });
    const [parent, group] = line.trim().split(/\s+/).map(Number);
    const startedAtProcess = await processStartedAt(pid);
    if (group !== pid || (parent !== 1 && parent !== process.pid) || startedAtProcess === null) continue;
    if (Date.parse(startedAtProcess) >= Date.parse(since) - START_TOLERANCE_MS) ours.push({ pid, startedAtProcess });
  }
  if (ours.length !== 1 || !await closeFlowProcess(ours[0]!, true)) return false;
  return (await copyProcesses(copy))?.length === 0;
}
