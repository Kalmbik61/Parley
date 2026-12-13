/**
 * Умеет ли установленный Codex отдать инструменты Parley модели сразу (`OWN_CODEX_DIRECT_TOOLS`, задача 12.7). На
 * незнакомом ключе CLI не стартует, поэтому хост спрашивает его заранее: `codex features list -c <ключ>` печатает список
 * функций без сети и без модели. Дом — пустая временная папка, окружение — путь и язык: дома человека проба не видит.
 */

import { execFile } from 'node:child_process';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { OWN_CODEX_DIRECT_TOOLS } from '@parley/core';

export const CODEX_TOOLS_PROBE_MS = 5_000;

/** Ответ CLI: код выхода; `null` — не запустился или не уложился в срок. */
async function exitCode(binary: string, env: NodeJS.ProcessEnv, timeoutMs: number): Promise<number | null> {
  const home = await mkdtemp(path.join(tmpdir(), 'parley-codex-probe-'));
  try {
    return await new Promise((resolve) => {
      const child = execFile(binary, ['features', 'list', '-c', OWN_CODEX_DIRECT_TOOLS], {
        cwd: home, timeout: timeoutMs, killSignal: 'SIGKILL',
        env: { PATH: env.PATH, ...(env.LANG === undefined ? {} : { LANG: env.LANG }), HOME: home, CODEX_HOME: home, TMPDIR: home },
      }, (error) => resolve(error === null ? 0 : typeof error.code === 'number' ? error.code : null));
      child.stdin?.end();
    });
  } finally {
    await rm(home, { recursive: true, force: true }).catch(() => {});
  }
}

export interface CodexToolsProbe {
  /** `true` — ключ знаком (код 0). Любой другой исход — `false` и строка предупреждения; не бросает. */
  direct(binary: string, version: string | null): Promise<boolean>;
}

export function createCodexToolsProbe(deps: { warn: (text: string) => void; env?: NodeJS.ProcessEnv; timeoutMs?: number }): CodexToolsProbe {
  /** Ответы CLI по «путь бинарника + версия». Срок и сбой запуска не запоминаются: они не про версию. */
  const known = new Map<string, Promise<number | null>>();
  return {
    async direct(binary, version) {
      let code: number | null = null;
      try {
        const key = `${await realpath(binary)}\0${version ?? ''}`;
        let probe = known.get(key);
        if (probe === undefined) known.set(key, probe = exitCode(binary, deps.env ?? process.env, deps.timeoutMs ?? CODEX_TOOLS_PROBE_MS).catch(() => null));
        code = await probe;
        if (code === null) known.delete(key);
      } catch { /* нет бинарника — ответ «не умеет» */ }
      if (code === 0) return true;
      deps.warn(`Codex ${version ?? 'of an unknown version'} did not accept the direct tools setting (${code === null ? 'the check did not finish' : `exit ${code}`}); the agent will call the Parley tools from exec`);
      return false;
    },
  };
}
