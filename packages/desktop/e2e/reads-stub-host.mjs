// Хост для e2e читающего агента на Codex (этап 13.3): собранный хост этого дерева, но без песочницы. Допуск и подготовка
// запуска подставные — ни проб, ни `sandbox-exec`; вход человека читается из папки теста, как в `own-sandbox-host.mjs`.
// Настоящий путь чтения под профилем проверяет `host/src/parley-agents/run-shared-live.test.ts`.
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ownSandboxRunService } from '../../core/dist/index.js';
import { startHost } from '../../host/dist/host.js';
import { probeCliVersion } from '../../host/dist/providers/versions.js';

const userHome = process.env.E2E_OWN_USER_HOME;
if (!userHome) throw new Error('E2E_OWN_USER_HOME is required');

/** Вместо `prepareOwnSandboxRun`: кладёт файлы адаптера в `state` и запускает CLI напрямую. */
async function prepare({ adapter, clonePath, cli, args, inherited, planEnv }) {
  const attempt = path.dirname(clonePath);
  const state = path.join(attempt, 'state');
  const seed = await adapter.seed({ copy: clonePath, directTools: true });
  for (const folder of seed.folders ?? []) await mkdir(path.join(state, folder), { recursive: true });
  for (const file of seed.files ?? []) {
    await mkdir(path.dirname(path.join(state, file.to)), { recursive: true });
    await writeFile(path.join(state, file.to), file.text, { mode: 0o600 });
  }
  return {
    command: cli, args, env: { ...inherited, ...planEnv, ...adapter.env({ state }) }, cwd: clonePath,
    runService: ownSandboxRunService(`e2e-${randomUUID()}`), attempt, state,
    proxy: { port: 0, refusals: () => [], close: async () => {} }, finish: async () => null,
  };
}

await startHost({
  probeVersion: probeCliVersion,
  ownSandbox: { userHome, gate: { probesBlock: async () => null, reaperReady: async () => true }, prepare },
});
process.stdout.write('ready\n');
