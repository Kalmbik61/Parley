import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname as dirOf, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { fileIcons } from '@parley/file-icons/vite';
import { defineConfig, externalizeDepsPlugin } from 'electron-vite';
import type { Plugin } from 'vite';

const dirname = fileURLToPath(new URL('.', import.meta.url));

/**
 * Данные pdf.js для превью PDF (кусок 7.5, спека 10.6): `cmaps/` (CJK) и `standard_fonts/` из
 * `pdfjs-dist` — в сборку рендерера под `pdfjs/`, рядом с `index.html`. Без них CJK и стандартные
 * шрифты рисуются неверно, а CDN окно не использует. В `pnpm dev:desktop` те же файлы отдаёт
 * dev-сервер по тем же адресам.
 *
 * Шрифты Liberation (`LiberationSans-*`, GPLv2 с исключением для шрифтов) не копируются (fix-7.5):
 * GPL в `.app` не берём, а pdf.js в окне их и не просит — с `useSystemFonts` Helvetica без
 * встраивания он рисует системным шрифтом. Шрифты Foxit (BSD-3) нужны для Symbol и ZapfDingbats.
 */
function pdfjsAssets(): Plugin {
  const root = dirOf(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'));
  const dirs = ['cmaps', 'standard_fonts'];
  const shipped = (dir: string): string[] =>
    readdirSync(join(root, dir)).filter((name) => !/^(LiberationSans-|LICENSE_LIBERATION$)/.test(name));
  return {
    name: 'parley-pdfjs-assets',
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const match = /^\/pdfjs\/(cmaps|standard_fonts)\/([\w.-]+)$/.exec(request.url?.split('?')[0] ?? '');
        const dir = match?.[1];
        const name = match?.[2];
        if (dir === undefined || name === undefined || !shipped(dir).includes(name)) {
          next();
          return;
        }
        response.setHeader('Content-Type', 'application/octet-stream');
        response.end(readFileSync(join(root, dir, name)));
      });
    },
    generateBundle() {
      for (const dir of dirs) {
        // Вместе с LICENSE* каталога: текст лицензии лежит рядом со своими файлами (NOTICE).
        for (const name of shipped(dir)) {
          this.emitFile({ type: 'asset', fileName: `pdfjs/${dir}/${name}`, source: readFileSync(join(root, dir, name)) });
        }
      }
    },
  };
}

/** Сборка из git: SHA, дата коммита, правки отслеживаемых файлов. Нет git или `.git` — пусто. */
function gitBuildInfo(): { commit: string | null; commitDate: string | null; dirty: boolean } {
  const git = (...args: string[]): string => execFileSync('git', args, { cwd: dirname, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  try {
    const commit = git('rev-parse', '--short=8', 'HEAD');
    const commitDate = git('show', '-s', '--format=%cs', 'HEAD');
    let dirty = false;
    try {
      git('diff', '--quiet', 'HEAD', '--');
    } catch {
      dirty = true;
    }
    return { commit, commitDate, dirty };
  } catch {
    return { commit: null, commitDate: null, dirty: false };
  }
}

export default defineConfig({
  main: {
    // @parley/host и @parley/remote в app.asar не едут (electron-builder.yml): у них свои процессы в Resources.
    // Что main берёт из них во время работы, вшивается в бандл — узкими подпутями (`@parley/host/own-proxy`,
    // `@parley/remote/config`); внешний импорт ронял упакованное окно при запуске (0.45.0).
    plugins: [externalizeDepsPlugin({ exclude: ['@parley/host', '@parley/remote'] })],
    // Дайджест образа relay: release.yml кладёт его в env сборки; без него в бандле остаётся заглушка (image.ts).
    define: {
      __PARLEY_RELAY_IMAGE_DIGEST__: JSON.stringify(process.env.PARLEY_RELAY_IMAGE_DIGEST ?? ''),
      __PARLEY_BUILD__: JSON.stringify(gitBuildInfo()),
    },
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    build: {
      // Прелоад в песочнице (`sandbox: true`, см. security.ts) Electron
      // грузит не через обычный модульный загрузчик — `import` там не
      // работает, даже когда package.json пакета говорит "type": "module".
      // Форсируем CommonJS независимо от типа пакета.
      rollupOptions: {
        // Второй вход — узкий preload острова (спека 2026-10-12, 5.2); оба кладутся рядом: out/preload/<имя>.js.
        input: { index: resolve(dirname, 'src/preload/index.ts'), island: resolve(dirname, 'src/preload/island.ts') },
        output: {
          format: 'cjs',
          entryFileNames: '[name].js',
        },
      },
    },
  },
  renderer: {
    root: 'src/renderer',
    plugins: [react(), tailwindcss(), pdfjsAssets(), fileIcons()],
    build: {
      rollupOptions: {
        // Второй вход — окно острова (спека 2026-10-12, 5.2).
        input: { index: resolve(dirname, 'src/renderer/index.html'), island: resolve(dirname, 'src/renderer/island.html') },
      },
    },
  },
});
