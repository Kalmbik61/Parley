#!/usr/bin/env node
// Заглушка вместо настоящего `claude` для E2E чипа процессов (`session-processes.spec.ts`): живой агент в автотестах
// не запускается никогда. Стаб отвечает на пробу версии и остаётся жить; когда в каталоге `STUB_PROC_DIR` появляется
// файл `run`, запускает «команду» так же, как инструмент Bash у Claude Code: `zsh` лидером своей группы с маркером
// снимка оболочки в argv. Под ним `sleep` с подменённым argv[0] — строкой, похожей на токен. Уберут файл — команда
// завершается; остановленная из окна заново не запускается, пока файл не уберут и не положат снова.

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { setInterval } from 'node:timers';

if (process.argv[2] === '--version') {
  process.stdout.write('2.1.286 (Claude Code)\n');
  process.exit(0);
}

process.stdout.write('stub-processes готов\r\n');

const flag = path.join(process.env.STUB_PROC_DIR ?? '/nonexistent', 'run');
const script = ': /shell-snapshots/snapshot-e2e; (exec -a "fake --token=SECRET-PROBE" sleep 120) & wait';
let child = null;
let started = false;

/** Группа целиком: внук `sleep` иначе дожил бы до своего таймаута. */
const stop = () => {
  if (child === null) return;
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    // уже вышла
  }
};

setInterval(() => {
  const wanted = existsSync(flag);
  if (wanted && !started) {
    started = true;
    child = spawn('zsh', ['-c', script], { stdio: 'ignore', detached: true });
    child.on('close', () => { child = null; });
  } else if (!wanted) {
    started = false;
    stop();
  }
}, 200);

for (const signal of ['SIGTERM', 'SIGHUP']) {
  process.on(signal, () => {
    stop();
    process.exit(0);
  });
}
process.stdin.resume();
