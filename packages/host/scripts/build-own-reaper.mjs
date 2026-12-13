#!/usr/bin/env node
// Сборка помощника добивания общей песочницы `own` (задача 12.6, Р9 спеки 2026-12-11-own-sandbox-design.md):
// native/own-reaper.c → dist/bin/parley-own-reaper. Хост ищет его там же и в разработке, и в приложении: `dist` хоста
// едет в `Contents/Resources/host` через `extraResources` (`packages/desktop/electron-builder.yml`).
//
// Бинарь универсальный (arm64 и x86_64): окно собирает оба приложения из одного `out/host`. Не macOS или нет `cc` —
// предупреждение и выход 0: остальные пакеты собираются, а запуск общей песочницы без помощника отказывает
// (`ownReaperAvailable`). Ошибка компиляции при найденном `cc` — ошибка сборки.

import { spawnSync } from 'node:child_process';
import { mkdirSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = path.join(root, 'native', 'own-reaper.c');
const target = path.join(root, 'dist', 'bin', 'parley-own-reaper');
const skip = (reason) => {
  console.warn(`parley-own-reaper: not built (${reason}); own sandbox runs will refuse to start on this build`);
  process.exit(0);
};

if (process.platform !== 'darwin') skip(`platform ${process.platform}, macOS only`);
const probe = spawnSync('cc', ['--version'], { stdio: 'ignore' });
if (probe.error !== undefined || probe.status !== 0) skip('no C compiler `cc` on PATH');

mkdirSync(path.dirname(target), { recursive: true });
const partial = `${target}.partial`;
const result = spawnSync('cc', [
  '-O2', '-Wall', '-Wextra', '-Werror', '-arch', 'arm64', '-arch', 'x86_64', '-mmacosx-version-min=12.0',
  '-o', partial, source,
], { stdio: 'inherit' });
if (result.error !== undefined || result.status !== 0) {
  rmSync(partial, { force: true });
  console.error(`parley-own-reaper: cc failed on ${path.relative(root, source)}`);
  process.exit(1);
}
renameSync(partial, target);
