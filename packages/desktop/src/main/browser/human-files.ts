/**
 * Выбор файла человеком на странице сервиса (план 2026-12-11-browser-service-pages, задача 2.7a).
 *
 * Окно страницы скрыто, поэтому клик человека по полю файла на зеркале сам ничего не откроет. Main перехватывает выбор
 * файла у страницы всегда (`Page.setInterceptFileChooserDialog`, см. `page-host.ts`); если за секунды до события
 * человек действовал на этой странице, показывается системный выбор поверх главного окна, а файлы уходят полю
 * командой CDP. Сам диалог сюда приходит зависимостью `pick`: ни окон, ни Electron-диалогов этот файл не знает.
 */
import path from 'node:path';
import type { DownloadItem, WebContents } from 'electron';
import type { SavedDownload } from '../../shared/browser-types.js';
import { freeDownloadPath } from './agent-downloads.js';
import type { Inspector } from './inspector.js';

/** Сколько после ввода человека выбор файла и скачивание страницы считаются его действием. */
export const HUMAN_ACT_MS = 2_000;

export interface HumanFiles {
  /** Ввод человека дошёл до страницы. */
  acted(webContentsId: number): void;
  /** Человек действовал на странице меньше `HUMAN_ACT_MS` назад. */
  recent(webContentsId: number): boolean;
  /** Страница открыла выбор файла (`Page.fileChooserOpened`). */
  fileChooser(contents: Pick<WebContents, 'id' | 'isDestroyed'>, params: unknown): void;
  /** Гость уничтожен. */
  forget(webContentsId: number): void;
}

/** Параметры события: целый `backendNodeId` и режим из двух известных; иначе `null`. */
function chooserOf(params: unknown): { backendNodeId: number; multiple: boolean } | null {
  if (typeof params !== 'object' || params === null) return null;
  const { backendNodeId, mode } = params as { backendNodeId?: unknown; mode?: unknown };
  if (typeof backendNodeId !== 'number' || !Number.isInteger(backendNodeId)) return null;
  if (mode !== 'selectSingle' && mode !== 'selectMultiple') return null;
  return { backendNodeId, multiple: mode === 'selectMultiple' };
}

export function createHumanFiles(deps: {
  inspector: Pick<Inspector, 'send'>;
  /** Системный выбор файлов поверх главного окна; `null` — окна нет или человек отменил. */
  pick(multiple: boolean): Promise<string[] | null>;
  now?(): number;
}): HumanFiles {
  const now = deps.now ?? Date.now;
  /** Когда человек в последний раз действовал на странице гостя. */
  const actedAt = new Map<number, number>();
  /** Диалог открыт — для любой страницы: второй выбор до его конца ничего не открывает. */
  let dialogOpen = false;

  const recent = (webContentsId: number): boolean => {
    const at = actedAt.get(webContentsId);
    return at !== undefined && now() - at < HUMAN_ACT_MS;
  };

  async function choose(contents: Pick<WebContents, 'id' | 'isDestroyed'>, chooser: { backendNodeId: number; multiple: boolean }): Promise<void> {
    const files = await deps.pick(chooser.multiple);
    // Гость мог уйти, пока человек выбирал: слать некому.
    if (files === null || files.length === 0 || contents.isDestroyed()) return;
    await deps.inspector.send(contents.id, 'DOM.setFileInputFiles', { files, backendNodeId: chooser.backendNodeId });
  }

  return {
    acted(webContentsId) {
      actedAt.set(webContentsId, now());
    },
    recent,
    fileChooser(contents, params) {
      const chooser = chooserOf(params);
      if (chooser === null || !recent(contents.id) || dialogOpen) return;
      dialogOpen = true;
      // Ни отказ `pick`, ни отказ команды не должны стать необработанным отказом обещания.
      void choose(contents, chooser)
        .catch((error: unknown) => {
          console.warn('[browser] human file choice failed:', error);
        })
        .finally(() => {
          dialogOpen = false;
        });
    },
    forget(webContentsId) {
      actedAt.delete(webContentsId);
    },
  };
}

/**
 * Скачивание страницы сервиса сразу после действия человека — в папку загрузок без диалога (диалог показал бы скрытое
 * окно страницы). `false` — человек не действовал: `item` не тронут, вызывающий отменяет скачивание.
 * Одно действие человека — одно скачивание: `forget` сразу после выдачи пути, поэтому второе скачивание той же
 * страницы без нового действия отменяется, и страница не пишет в папку загрузок сколько угодно файлов.
 */
export function routeHumanDownload(
  item: Pick<DownloadItem, 'getFilename' | 'setSavePath' | 'once'>,
  source: Pick<WebContents, 'id'>,
  deps: { files: Pick<HumanFiles, 'recent' | 'forget'>; downloadsDir: string; saved(event: SavedDownload): void },
): boolean {
  if (!deps.files.recent(source.id)) return false;
  const file = freeDownloadPath(deps.downloadsDir, item.getFilename());
  item.setSavePath(file);
  deps.files.forget(source.id);
  item.once('done', (_event: unknown, state: string) => {
    if (state === 'completed') deps.saved({ name: path.basename(file), path: file });
  });
  return true;
}
