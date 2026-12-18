/**
 * Файлы-контексты браузера в main (спека браузера 3.6): окно присылает готовый Markdown (`shared/context-markdown.ts`)
 * и путь снимка, main пишет `drops/context/<вид>-<метка>-<4 hex>.md` и переносит снимок рядом — то же имя с `.png`.
 *
 * Как у `drops.ts#saveImage`: права 0600, `open(…, 'wx')` — занятое имя (и подложенная ссылка) не перезаписывается,
 * берётся новое. Снимок принимается только обычным файлом `.png` прямо в `drops/`: так окно не перенесёт чужой файл.
 * Путь снимка в шапку подставляет main (`fillScreenshot`): имя файла знает только он.
 * Обратно окно читает (`createSavedContexts`) только то, что main сам записал по его же просьбе.
 */

import { constants } from 'node:fs';
import { chmod, lstat, mkdir, open, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { parleyHome } from '@parley/core';
import { GUEST_ATTACHMENT_MAX_BYTES } from '@parley/protocol/remote';
import { CONTEXT_LIMITS, contextLabel, fillScreenshot, isContextKind, SCREENSHOT_SLOT, type ContextKind } from '../../shared/context-markdown.js';
import { S } from '../../shared/strings.js';
import { CONTEXT_SUBDIR, dropsDir } from '../drops.js';
import { HostError } from '../host-connection.js';

/** Сколько раз пробуем новое имя, если занято: 65536 имён на метку — хватит с запасом. */
const MAX_ATTEMPTS = 32;
/** Метка из окна до чистки: длиннее не бывает у своих шаблонов, это страж формы, а не предел спеки. */
const MAX_RAW_LABEL = 400;
const MAX_PATH = 4096;
/** Записанных путей помним не больше: первыми уходят старые. */
const MAX_SAVED = 1000;

/** `~/.parley/desktop/drops/context` — рядом со скриншотами `drops/`. */
export function contextDir(home: string = parleyHome()): string {
  return path.join(dropsDir(home), CONTEXT_SUBDIR);
}

function badRequest(message: string): HostError {
  return new HostError('bad_request', message);
}

function readImagePath(value: unknown): string | null | undefined {
  if (value === null) return null;
  return typeof value === 'string' && value.length <= MAX_PATH && path.isAbsolute(value) ? value : undefined;
}

/** Форма `browser:save-context` из окна; не та — `bad_request` до записи. */
export function parseContextInput(value: unknown): { kind: ContextKind; label: string; markdown: string; imagePath: string | null } {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw badRequest('invalid context file');
  const source = value as Record<string, unknown>;
  const { kind, label, markdown } = source;
  const imagePath = readImagePath(source.imagePath);
  if (!isContextKind(kind) || typeof label !== 'string' || label.length > MAX_RAW_LABEL || typeof markdown !== 'string' || imagePath === undefined) {
    throw badRequest('invalid context file');
  }
  return { kind, label, markdown, imagePath };
}

/** Снимок — обычный файл `.png` прямо в `drops/`, не ссылка. */
async function checkImage(imagePath: string, drops: string): Promise<void> {
  if (!path.isAbsolute(imagePath) || path.extname(imagePath) !== '.png' || path.dirname(path.resolve(imagePath)) !== path.resolve(drops)) {
    throw badRequest('screenshot is not a PNG in drops/');
  }
  const info = await lstat(imagePath).catch(() => null);
  if (info === null || !info.isFile()) throw badRequest('screenshot is not a regular file');
}

export async function saveContextFile(input: {
  kind: ContextKind;
  label: string;
  markdown: string;
  imagePath: string | null;
  dir: string;
  dropsDir: string;
  random?: () => number;
}): Promise<{ mdPath: string; pngPath: string | null }> {
  if (Buffer.byteLength(input.markdown, 'utf8') > CONTEXT_LIMITS.markdown) throw badRequest('context file is too large');
  if (input.imagePath !== null) await checkImage(input.imagePath, input.dropsDir);
  const label = contextLabel(input.label);
  const random = input.random ?? Math.random;
  await mkdir(input.dir, { recursive: true, mode: 0o700 });
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    const hex = Math.floor(random() * 0x10000)
      .toString(16)
      .padStart(4, '0')
      .slice(-4);
    const base = `${input.kind}-${label}-${hex}`;
    const mdPath = path.join(input.dir, `${base}.md`);
    let handle;
    try {
      handle = await open(mdPath, 'wx', 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
      throw error;
    }
    // Путь снимка известен заранее — его имя строится от `base`, — поэтому сперва пишется .md, а снимок переезжает после: не
    // записался .md (диск полон) — снимок так и лежит в drops/, а не осиротел в context/ без файла, который на него ссылается.
    const pngPath = input.imagePath === null ? null : path.join(input.dir, `${base}.png`);
    try {
      await handle.writeFile(fillScreenshot(input.markdown, pngPath), 'utf8');
      if (input.imagePath !== null && pngPath !== null) {
        // Принимается любой .png из `drops/`, не только от saveImage (0600): права снимка ставятся здесь, как у .md.
        await chmod(input.imagePath, 0o600);
        // Тот же каталог `drops/` — тот же диск: rename без копии.
        await rename(input.imagePath, pngPath);
      }
    } catch (error) {
      await handle.close();
      await unlink(mdPath).catch(() => undefined);
      throw error;
    }
    await handle.close();
    return { mdPath, pngPath };
  }
  throw new Error(`no free file name in ${input.dir}`);
}

/** `React: Имя (путь:строка) < Имя` из Select и Annotate: участнику идут только имена компонентов. */
const REACT_LINE = new RegExp(`^(\\s*${S.contextFile.react('')})(.*)$`, 'gm');
const componentNames = (text: string): string =>
  text.replace(REACT_LINE, (_line, head: string, chain: string) => head + chain.split(' < ').map((item) => item.split(' (')[0]).join(' < '));

/**
 * Чтение своих файлов-контекстов обратно (черновик гостевой сессии). Разрешён только путь, дословно совпадающий с тем,
 * что `remember` получил для этого окна: чужой путь, обход `..` и соседний файл не проходят. Ссылку на месте файла
 * не открываем (`O_NOFOLLOW`). Локальный путь снимка из `.md` наружу не отдаётся: на его месте `SCREENSHOT_SLOT` —
 * по нему окно видит, что у заметки есть пара `.png` (G51, N4). Из строк `React:` уходят пути исходников (G52, SF1).
 */
export function createSavedContexts(): {
  remember(owner: number, saved: { mdPath: string; pngPath: string | null }): void;
  read(owner: number, filePath: unknown): Promise<{ mime: 'text/plain' | 'image/png'; data: Uint8Array }>;
} {
  /** Путь своего файла → путь снимка, спрятанный в нём (`null` — прятать нечего). */
  const saved = new Map<string, string | null>();
  const key = (owner: number, filePath: string): string => `${owner}\n${filePath}`;
  return {
    remember(owner, { mdPath, pngPath }) {
      for (const filePath of [mdPath, pngPath]) {
        if (filePath === null) continue;
        saved.set(key(owner, filePath), filePath === mdPath ? pngPath : null);
        if (saved.size > MAX_SAVED) saved.delete(saved.keys().next().value as string);
      }
    },
    async read(owner, filePath) {
      if (typeof filePath !== 'string' || !saved.has(key(owner, filePath))) throw badRequest('not a context file of this window');
      const handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => {
        throw badRequest('context file cannot be opened');
      });
      try {
        const info = await handle.stat();
        if (!info.isFile() || info.size === 0 || info.size > GUEST_ATTACHMENT_MAX_BYTES) throw badRequest('context file cannot be attached');
        const bytes = new Uint8Array(await handle.readFile());
        if (filePath.endsWith('.png')) return { mime: 'image/png', data: bytes };
        const screenshot = saved.get(key(owner, filePath));
        // Слот из данных страницы убирается: в ответе он значит только «здесь был путь снимка».
        const text = componentNames(new TextDecoder().decode(bytes)).replaceAll(SCREENSHOT_SLOT, '');
        const hidden = screenshot === null || screenshot === undefined ? text : text.replaceAll(screenshot, SCREENSHOT_SLOT);
        return { mime: 'text/plain', data: new TextEncoder().encode(hidden) };
      } finally {
        await handle.close();
      }
    },
  };
}
