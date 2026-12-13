// Хост для e2e общей песочницы (задача 12.10): собранный хост этого дерева, как `host/dist/main.js`, но вход человека
// читается из папки теста. Дом настоящий хост берёт из каталога пользователей, и переменной окружения его не подменить —
// поэтому окно подключается к этому, уже поднятому хосту.
//
// E2E_OWN_USER_HOME — папка вместо дома человека; E2E_OWN_CHECK_GATE — файл, до появления которого проверка песочницы
// «ещё идёт». Сама проверка — настоящая: те же пробы, что на старте боевого хоста.
import { existsSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { startHost } from '../../host/dist/host.js';
import { ownSandboxStartProbeOptions } from '../../host/dist/own-sandbox/check.js';
import { runOwnProbes } from '../../host/dist/own-sandbox/probes.js';
import { prepareOwnSandboxRun } from '../../host/dist/own-sandbox/run.js';
import { probeCliVersion } from '../../host/dist/providers/versions.js';

const userHome = process.env.E2E_OWN_USER_HOME;
const gate = process.env.E2E_OWN_CHECK_GATE;
if (!userHome || !gate) throw new Error('E2E_OWN_USER_HOME and E2E_OWN_CHECK_GATE are required');

let stopping = false;
process.on('SIGTERM', () => { stopping = true; });
const running = await startHost({
  probeVersion: probeCliVersion,
  ownSandbox: { userHome, boardTickMs: 500, prepare: (input) => prepareOwnSandboxRun({ ...input, home: userHome }) },
  ownSandboxCheck: {
    run: async () => {
      while (!existsSync(gate) && !stopping) await new Promise((resolve) => globalThis.setTimeout(resolve, 100));
      if (stopping) throw new Error('the test host is stopping');
      // Своя короткая папка: путь сокета пробы под длинным временным домом теста не поместился бы в предел macOS.
      const base = await realpath(await mkdtemp(path.join(tmpdir(), 'pp-')));
      try {
        return await runOwnProbes({ ...ownSandboxStartProbeOptions(), base });
      } finally {
        await rm(base, { recursive: true, force: true });
      }
    },
  },
});
process.stdout.write('ready\n');
await running.closed;
process.exit(0);
