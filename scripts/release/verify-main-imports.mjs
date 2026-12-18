#!/usr/bin/env node
// Проверка собранного окна (зовёт verify-packaged-apps.sh): каждый пакет, который main-бандл берёт по имени,
// лежит в самом app.asar. Модуль ES связывается целиком до запуска, поэтому один ненайденный пакет роняет окно с
// ERR_MODULE_NOT_FOUND ещё до первой строки кода. Так вышло с 0.45.0: electron-builder.yml не кладёт в asar
// @parley/host и @parley/remote (они едут в Resources отдельно), а main стал брать из них значения.
//
// Использование: node scripts/release/verify-main-imports.mjs <путь к app.asar>
// Все пакеты на месте — код 0; иначе код 1 и список пропавших пакетов с файлами, которые их импортируют.

import { Buffer } from 'node:buffer';
import { closeSync, openSync, readSync, realpathSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { pathToFileURL } from 'node:url';

// Статические `import … from`, `export … from`, `import "x"` в начале строки (так их пишет Rollup) и `import("x")`,
// кроме вызова метода вроде `ObjC.import("AppKit")` внутри строки со скриптом JXA.
const IMPORT = /^\s*(?:import|export)\b[^'"`;]*?\bfrom\s*["']([^"']+)["']|^\s*import\s*["']([^"']+)["']|(?<![\w$.])import\(\s*["']([^"']+)["']\s*\)/gm;

/** Имя пакета из спецификатора; `null` — относительный путь, URL, встроенный модуль Node или сам Electron. */
export function packageName(specifier) {
  if (specifier.startsWith('.') || specifier.startsWith('/') || specifier.includes(':')) return null;
  const parts = specifier.split('/');
  const name = specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
  if (name === 'electron' || builtinModules.includes(name)) return null;
  return name;
}

/** Пакеты, которые `out/main/**.js` из asar импортируют по имени, но которых нет в `node_modules` того же asar. */
export function missingMainImports(asarPath) {
  const fd = openSync(asarPath, 'r');
  try {
    const read = (length, position) => {
      const buffer = Buffer.alloc(length);
      readSync(fd, buffer, 0, length, position);
      return buffer;
    };
    // Заголовок asar: размер заголовка, затем JSON-дерево файлов; содержимое файлов идёт сразу за заголовком.
    const sizes = read(16, 0);
    const dataStart = 8 + sizes.readUInt32LE(4);
    const tree = JSON.parse(read(sizes.readUInt32LE(12), 16).toString('utf8'));
    const node = (relative) =>
      relative.split('/').reduce((dir, name) => (dir === undefined ? undefined : dir.files?.[name]), tree);

    const mainDir = node('out/main');
    if (mainDir?.files === undefined) throw new Error(`${asarPath} has no out/main`);
    const scripts = [];
    const walk = (dir, prefix) => {
      for (const [name, entry] of Object.entries(dir.files)) {
        if (entry.files !== undefined) walk(entry, `${prefix}/${name}`);
        else if (name.endsWith('.js')) scripts.push([`${prefix}/${name}`, entry]);
      }
    };
    walk(mainDir, 'out/main');

    const missing = new Map();
    for (const [file, entry] of scripts) {
      const code = read(entry.size, dataStart + Number(entry.offset)).toString('utf8');
      for (const match of code.matchAll(IMPORT)) {
        const name = packageName(match[1] ?? match[2] ?? match[3]);
        if (name === null || node(`node_modules/${name}/package.json`) !== undefined) continue;
        missing.set(name, [...(missing.get(name) ?? []), file]);
      }
    }
    return missing;
  } finally {
    closeSync(fd);
  }
}

function main() {
  const asarPath = process.argv[2];
  if (asarPath === undefined) {
    console.error('usage: node scripts/release/verify-main-imports.mjs <app.asar>');
    process.exit(2);
  }
  const missing = missingMainImports(asarPath);
  if (missing.size > 0) {
    for (const [name, files] of missing) {
      console.log(`::error::${asarPath}: ${[...new Set(files)].join(', ')} imports ${name}, which is not in app.asar`);
    }
    process.exit(1);
  }
  console.log(`${asarPath}: every package out/main imports is in app.asar`);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) main();
