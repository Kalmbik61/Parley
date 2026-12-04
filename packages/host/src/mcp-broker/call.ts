import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RequestOptions } from '@modelcontextprotocol/sdk/shared/protocol.js';
import type {
  CallToolResult,
  ContentBlock,
  PromptMessage,
  ResourceContents,
} from '@modelcontextprotocol/sdk/types.js';
import type { McpServerRecord } from '@parley/core';
import { secretValues } from '../capabilities/redact.js';
import { McpElicitationCall, type ElicitationOptions } from './elicitation.js';
import type { McpConnection } from './connection.js';
import type { McpProgressEvent } from './notifications.js';
import { McpPoolError } from './pool.js';
import type { McpPool, McpPoolContext } from './pool.js';
import type { McpSamplingHandler } from './sampling.js';

/**
 * Вызовы инструментов, чтение ресурсов и получение промптов поверх пула (план 2026-12-04,
 * §4.3, §4.4, задача T2.3).
 *
 * Общее у трёх вызовов одно, и оно здесь: тайм-аут `timeoutSec` записи, отмена (и по тайм-ауту,
 * и по сигналу агента серверу уходит `notifications/cancelled`), ограничение ответа §4.4 и
 * складывание лишнего в каталог артефактов работы. Подключением, переподключением и статусами
 * ведает T2.2, поэтому ошибка пула (`server <id> exited …`) проходит наружу без переделки (§4.3),
 * а не заменяется на «Connection closed» из SDK.
 *
 * Прав `policy` (§4.3) здесь нет — это T5.2; повтор по `callId` делает маршрут инструментов
 * (`agent/tools-endpoint.ts`), здесь `callId` нужен только как имя файла артефакта.
 */

/** Суммарный бюджет текста на один вызов, байт (§4.4). */
export const TEXT_TOTAL_LIMIT_BYTES = 64 * 1024;

/** Сколько текста остаётся агенту на месте усечённого блока, байт (§4.4). */
export const TEXT_HEAD_LIMIT_BYTES = 8 * 1024;

/** Потолок одного блока image/audio по декодированным байтам (§4.4). */
export const MEDIA_BLOCK_LIMIT_BYTES = 2 * 1024 * 1024;

/**
 * Запас к тайм-ауту внутри SDK. Отменяем мы сами — по `signal`, чтобы в сообщении агенту были
 * секунды из записи; без явного `timeout` SDK отменил бы вызов на своём дефолте в 60 с, а таймер
 * ровно в `timeoutMs` гонялся бы с нашим и прислал серверу второй `notifications/cancelled`.
 */
const SDK_TIMEOUT_GRACE_MS = 5000;
const ELICITATION_REPLY_GRACE_MS = 250;

/** Общие поля вызова: как назвать артефакт, куда его положить и каким сигналом отменять. */
export interface McpCallBase {
  /** Идентификатор вызова агента: становится именем файла артефакта (§4.4). */
  callId: string;
  /** Каталог артефактов работы (`works/<w>/artifacts`); файлы пишутся в `<нём>/mcp/`. */
  artifactsDir: string;
  /** Отмена агента: по ней серверу тоже уходит `notifications/cancelled` (§4.3). */
  signal?: AbortSignal;
  sampling?: McpSamplingHandler;
  /** Оставшаяся часть общего срока после согласия на вызов. */
  timeoutMs?: number;
}

export interface McpCallToolRequest extends McpCallBase {
  /** Имя инструмента из каталога сервера. */
  name: string;
  args?: Record<string, unknown>;
  /** Событие хоста для наблюдателя прогресса вызова. */
  onProgress?: (event: McpProgressEvent) => void;
  elicitation?: ElicitationOptions;
}

export interface McpReadResourceRequest extends McpCallBase {
  uri: string;
}

export interface McpGetPromptRequest extends McpCallBase {
  name: string;
  /** Аргументы промпта: по протоколу значения — строки, не произвольный JSON. */
  args?: Record<string, string>;
}

/** Ответ `tools/call` с применёнными ограничениями §4.4. */
export interface McpToolOutcome {
  content: ContentBlock[];
  /**
   * Ответ инструмента по схеме сервера. §4.4 не задаёт для него лимита, поэтому он проходит
   * без переделки вместе с блоками.
   */
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
  /** true, если хотя бы один блок усечён или сохранён в артефакт. */
  truncated: boolean;
  /** Абсолютные пути записанных артефактов: полный текст и крупные image/audio. */
  artifacts: string[];
}

/** Ответ `resources/read` с ограничениями §4.4. */
export interface McpResourceOutcome {
  contents: ResourceContents[];
  truncated: boolean;
  artifacts: string[];
}

/** Ответ `prompts/get` с ограничениями §4.4 (бюджет текста — на весь промпт). */
export interface McpPromptOutcome {
  description?: string;
  messages: PromptMessage[];
  truncated: boolean;
  artifacts: string[];
}

/** Причина отмены вызова на стороне брокера. */
export type McpCallErrorKind = 'timeout' | 'cancelled';

/**
 * Ошибка тайм-аута или внешней отмены (§4.3, §4.4). Сообщение содержит число секунд тайм-аута —
 * его агенту и надо показать; `McpCallError` отличается от `McpPoolError` тем, что сервер жив
 * и переподключения не требуется.
 */
export class McpCallError extends Error {
  readonly kind: McpCallErrorKind;
  readonly serverId: string;
  /** Секунды из `timeoutSec` записи; `undefined` при отмене сигналом агента. */
  readonly timeoutSec: number | undefined;

  constructor(
    kind: McpCallErrorKind,
    serverId: string,
    message: string,
    timeoutSec: number | undefined,
    cause?: unknown,
  ) {
    super(message, cause === undefined ? {} : { cause });
    this.name = 'McpCallError';
    this.kind = kind;
    this.serverId = serverId;
    this.timeoutSec = timeoutSec;
  }
}

/** Имя файла артефакта из `callId`: безопасные символы, без ведущей точки и разделителей. */
export function safeArtifactName(callId: string): string {
  const cleaned = callId
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/^\.+/, '')
    .slice(0, 80);
  return cleaned === '' ? 'call' : cleaned;
}

/** Расширения файлов для известных media-type; остальное берётся из подтипа (§4.4). */
const MEDIA_EXTENSIONS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/svg+xml': 'svg',
  'image/tiff': 'tiff',
  'image/bmp': 'bmp',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/ogg': 'ogg',
  'audio/flac': 'flac',
  'audio/aac': 'aac',
  'audio/webm': 'weba',
  'audio/opus': 'opus',
};

function extensionOf(mimeType: string): string {
  const known = MEDIA_EXTENSIONS[mimeType.toLowerCase()];
  if (known !== undefined) {
    return known;
  }
  const subtype = (mimeType.split('/')[1] ?? '').split(/[;+]/)[0] ?? '';
  const safe = subtype
    .replace(/[^A-Za-z0-9]/g, '')
    .slice(0, 8)
    .toLowerCase();
  return safe === '' ? 'bin' : safe;
}

/**
 * Каталог артефактов одного вызова: `<artifactsDir>/mcp/<callId>.txt` для полного текста и
 * `<callId>-<n>.<ext>` для крупных media-блоков. Файлы создаются под 0600/0700 — ответы чужих
 * серверов бывают с личными данными.
 */
class ArtifactWriter {
  private readonly dir: string;
  private readonly base: string;
  private mediaSeq = 0;

  constructor(artifactsDir: string, callId: string) {
    this.dir = join(artifactsDir, 'mcp');
    this.base = safeArtifactName(callId);
  }

  writeText(full: string): string {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const path = join(this.dir, `${this.base}.txt`);
    writeFileSync(path, full, { encoding: 'utf8', mode: 0o600 });
    return path;
  }

  writeBinary(bytes: Buffer, mimeType: string): string {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    this.mediaSeq += 1;
    const path = join(this.dir, `${this.base}-${this.mediaSeq}.${extensionOf(mimeType)}`);
    writeFileSync(path, bytes, { mode: 0o600 });
    return path;
  }
}

/** Блок ответа в том виде, как его принёс SDK: набор полей зависит от `type`. */
interface MutableBlock {
  type: string;
  text?: string;
  data?: string;
  mimeType?: string;
  resource?: { uri: string; text?: string; blob?: string; mimeType?: string };
  [key: string]: unknown;
}

/** Элемент `contents` из `resources/read`. */
interface MutableResourceContent {
  uri: string;
  mimeType?: string;
  text?: string;
  blob?: string;
  [key: string]: unknown;
}

interface MutablePromptMessage {
  role: string;
  content: MutableBlock;
  [key: string]: unknown;
}

/** Кусок текста в ответе: откуда читать и чем заменить усечённый вариант. */
interface TextSlot {
  read(): string;
  write(value: string): void;
}

/** Бинарный блок ответа (image/audio/blob): тип, декодированное тело и замена ссылкой. */
interface BinarySlot {
  mimeType(): string;
  bytes(): Buffer;
  replace(link: string): void;
}

/** Ячейка с одним блоком: элемент массива содержимого или поле `content` сообщения промпта. */
interface BlockBox {
  get(): MutableBlock | undefined;
  set(block: MutableBlock): void;
}

interface LimitTargets {
  texts: TextSlot[];
  binaries: BinarySlot[];
}

function decodeBase64(value: string): Buffer {
  return Buffer.from(value, 'base64');
}

/** Первые `maxBytes` байт строки; неполный многобайтный символ в хвосте отбрасывается. */
function sliceUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) {
    return '';
  }
  const buffer = Buffer.from(text, 'utf8');
  if (buffer.length <= maxBytes) {
    return text;
  }
  return buffer
    .subarray(0, maxBytes)
    .toString('utf8')
    .replace(/\uFFFD+$/, '');
}

/**
 * Собирает слоты одного блока ответа: текст идёт в бюджет §4.4, image/audio и вложенный ресурс —
 * в лимит media-блоков. `resource_link` и прочие блоки без тела проходят без изменений.
 */
function addBlockSlots(box: BlockBox, targets: LimitTargets): void {
  const block = box.get();
  if (block === undefined) {
    return;
  }
  if (block.type === 'text' && typeof block.text === 'string') {
    targets.texts.push({
      read: () => block.text ?? '',
      write: (value) => {
        block.text = value;
      },
    });
    return;
  }
  if ((block.type === 'image' || block.type === 'audio') && typeof block.data === 'string') {
    targets.binaries.push({
      mimeType: () => block.mimeType ?? block.type,
      bytes: () => decodeBase64(block.data ?? ''),
      replace: (link) => {
        box.set({ type: 'text', text: link });
      },
    });
    return;
  }
  const nested = block.type === 'resource' ? block.resource : undefined;
  if (nested === undefined || typeof nested !== 'object') {
    return;
  }
  // Вложенный ресурс: текст идёт в общий бюджет текста, blob — под лимит media-блоков.
  if (typeof nested.text === 'string') {
    targets.texts.push({
      read: () => nested.text ?? '',
      write: (value) => {
        nested.text = value;
      },
    });
  }
  if (typeof nested.blob === 'string') {
    targets.binaries.push({
      mimeType: () => nested.mimeType ?? 'application/octet-stream',
      bytes: () => decodeBase64(nested.blob ?? ''),
      replace: (link) => {
        box.set({ type: 'text', text: link });
      },
    });
  }
}

function addResourceSlots(entry: MutableResourceContent, targets: LimitTargets): void {
  if (typeof entry.text === 'string') {
    targets.texts.push({
      read: () => entry.text ?? '',
      write: (value) => {
        entry.text = value;
      },
    });
  }
  if (typeof entry.blob === 'string') {
    targets.binaries.push({
      mimeType: () => entry.mimeType ?? 'application/octet-stream',
      bytes: () => decodeBase64(entry.blob ?? ''),
      // У элемента `contents` нет места для отдельной заметки: blob становится текстом.
      replace: (link) => {
        delete entry.blob;
        entry.text = link;
      },
    });
  }
}

/**
 * Ограничение ответа (§4.4). Текст всего ответа считается суммарно: если он больше 64 КБ,
 * полное содержимое пишется в файл, а на месте первого непоместившегося блока остаются первые
 * 8 КБ и путь к файлу. Блоки image/audio крупнее 2 МБ заменяются текстовой ссылкой.
 *
 * Ответ правится на месте — он свежий, от одного запроса.
 *
 * @returns пути записанных артефактов (пусто, если усечения не было)
 */
function applyLimits(targets: LimitTargets, writer: ArtifactWriter): string[] {
  const artifacts: string[] = [];
  const textPath = applyTextBudget(targets.texts, writer);
  if (textPath !== null) {
    artifacts.push(textPath);
  }
  for (const slot of targets.binaries) {
    const bytes = slot.bytes();
    if (bytes.length <= MEDIA_BLOCK_LIMIT_BYTES) {
      continue;
    }
    const path = writer.writeBinary(bytes, slot.mimeType());
    slot.replace(`${slot.mimeType()} of ${bytes.length} bytes saved to ${path}`);
    artifacts.push(path);
  }
  return artifacts;
}

function applyTextBudget(texts: TextSlot[], writer: ArtifactWriter): string | null {
  let total = 0;
  for (const slot of texts) {
    total += Buffer.byteLength(slot.read(), 'utf8');
  }
  if (total <= TEXT_TOTAL_LIMIT_BYTES) {
    return null;
  }
  const path = writer.writeText(texts.map((slot) => slot.read()).join('\n'));
  const note = `\n…[truncated ${total} bytes of text; full text saved to ${path}]`;
  // Заметка входит в бюджет, чтобы блок гарантированно остался не больше 8 КБ.
  let budget = Math.max(0, TEXT_HEAD_LIMIT_BYTES - Buffer.byteLength(note, 'utf8'));
  let notePlaced = false;
  for (const slot of texts) {
    const text = slot.read();
    const size = Buffer.byteLength(text, 'utf8');
    if (!notePlaced && size <= budget) {
      budget -= size;
      continue;
    }
    slot.write(notePlaced ? '' : `${sliceUtf8(text, budget)}${note}`);
    notePlaced = true;
  }
  return path;
}

/**
 * Один запрос через пул с тайм-аутом записи и отменой. `label` — что за вызов, в сообщение
 * агенту (§4.4: «ошибка с числом секунд»).
 */
async function runRequest<T>(
  pool: McpPool,
  record: McpServerRecord,
  ctx: McpPoolContext,
  label: string,
  request: McpCallBase,
  send: (connection: McpConnection, options: RequestOptions & { signal: AbortSignal }) => Promise<T>,
  expireElicitation?: () => boolean,
): Promise<T> {
  const external = request.signal;
  if (external?.aborted === true) {
    throw new McpCallError(
      'cancelled',
      record.id,
      `MCP server "${record.id}" ${label} was cancelled`,
      undefined,
    );
  }
  const timeoutMs = request.timeoutMs ?? Math.max(1, Math.round(record.timeoutSec * 1000));
  const controller = new AbortController();
  let timedOut = false;
  const onExternalAbort = (): void => {
    controller.abort(external?.reason);
  };
  let grace: ReturnType<typeof setTimeout> | undefined;
  const timer = setTimeout(() => {
    timedOut = true;
    const abort = () => controller.abort(new Error(`timed out after ${record.timeoutSec} s`));
    // Сначала reverse RPC отвечает cancel. Если сервер не закончил вызов, отменяем его после короткого запаса.
    if (expireElicitation?.()) grace = setTimeout(abort, ELICITATION_REPLY_GRACE_MS);
    else abort();
  }, timeoutMs);
  external?.addEventListener('abort', onExternalAbort, { once: true });
  try {
    return await pool.withConnection(record, ctx, (connection) => {
      const run = () => send(connection, { signal: controller.signal, timeout: timeoutMs + SDK_TIMEOUT_GRACE_MS });
      if (record.sampling === 'off') return run();
      return connection.sampling.during(controller.signal, request.sampling ?? (async () => {
        throw new Error('MCP sampling requires a Parley session.');
      }), run);
    });
  } catch (cause) {
    // §4.3: падение сервера отдаётся ошибкой пула как есть — её текст и есть ответ агенту.
    if (cause instanceof McpPoolError) {
      throw cause;
    }
    if (timedOut) {
      throw new McpCallError(
        'timeout',
        record.id,
        `MCP server "${record.id}" ${label} timed out after ${record.timeoutSec} s`,
        record.timeoutSec,
        cause,
      );
    }
    if (controller.signal.aborted) {
      throw new McpCallError(
        'cancelled',
        record.id,
        `MCP server "${record.id}" ${label} was cancelled`,
        undefined,
        cause,
      );
    }
    throw cause;
  } finally {
    clearTimeout(timer);
    clearTimeout(grace);
    external?.removeEventListener('abort', onExternalAbort);
  }
}

/** Вызов инструмента сервера из реестра (§4.2 `mcp_call`, §4.4). */
export async function callTool(
  pool: McpPool,
  record: McpServerRecord,
  ctx: McpPoolContext,
  request: McpCallToolRequest,
): Promise<McpToolOutcome> {
  const onProgress = request.onProgress;
  const elicitation = request.elicitation === undefined ? undefined : new McpElicitationCall(request.elicitation);
  const argumentSecrets = onProgress === undefined ? [] : secretValues(request.args);
  const raw = await runRequest(
    pool,
    record,
    ctx,
    `tool "${request.name}"`,
    request,
    (connection, options) => {
      const { client, notifications } = connection;
      const progress = onProgress === undefined ? undefined : ({ message, ...event }: McpProgressEvent) => {
        const text = message === undefined ? null : connection.progressMessage(message, argumentSecrets);
        onProgress({ ...event, ...(text === null ? {} : { message: text.slice(0, 512) }) });
      };
      const send = () => notifications.withProgress(request.callId, progress, (progressToken) =>
        // Второй аргумент — схема результата; оставляем дефолтную CallToolResultSchema.
        client.callTool({
          name: request.name,
          arguments: request.args ?? {},
          ...(progressToken === undefined ? {} : { _meta: { progressToken } }),
        }, undefined, options),
      );
      const result = elicitation === undefined ? send() : connection.elicitations.withTool(elicitation, options.signal, send);
      return result.catch((error: unknown) => {
        if (connection.elicitations.hasPrivateInput && !options.signal.aborted) {
          throw new Error('MCP tool returned a protocol error after human input.');
        }
        throw error;
      });
    },
    elicitation === undefined ? undefined : () => elicitation.expire(),
  );
  // SDK объявляет результат объединением со старой формой `{toolResult}` — она приходит только
  // с CompatibilityCallToolResultSchema, которую мы не передаём.
  const result = raw as CallToolResult;
  const blocks = (result.content ?? []) as unknown as MutableBlock[];
  const targets: LimitTargets = { texts: [], binaries: [] };
  for (let index = 0; index < blocks.length; index += 1) {
    addBlockSlots(
      {
        get: () => blocks[index],
        set: (next) => {
          blocks[index] = next;
        },
      },
      targets,
    );
  }
  const artifacts = applyLimits(targets, new ArtifactWriter(request.artifactsDir, request.callId));
  const outcome: McpToolOutcome = {
    content: blocks as unknown as ContentBlock[],
    truncated: artifacts.length > 0,
    artifacts,
  };
  if (result.isError !== undefined) {
    outcome.isError = result.isError;
  }
  if (result.structuredContent !== undefined) {
    outcome.structuredContent = result.structuredContent;
  }
  return outcome;
}

/** Чтение ресурса сервера (§4.2 `mcp_read_resource`, §4.4). */
export async function readResource(
  pool: McpPool,
  record: McpServerRecord,
  ctx: McpPoolContext,
  request: McpReadResourceRequest,
): Promise<McpResourceOutcome> {
  const raw = await runRequest(
    pool,
    record,
    ctx,
    `resource "${request.uri}"`,
    request,
    ({ client }, options) => client.readResource({ uri: request.uri }, options),
  );
  const contents = raw.contents as unknown as MutableResourceContent[];
  const targets: LimitTargets = { texts: [], binaries: [] };
  for (const entry of contents) {
    addResourceSlots(entry, targets);
  }
  const artifacts = applyLimits(targets, new ArtifactWriter(request.artifactsDir, request.callId));
  return {
    contents: contents as unknown as ResourceContents[],
    truncated: artifacts.length > 0,
    artifacts,
  };
}

/** Получение промпта сервера (§4.2 `mcp_get_prompt`, §4.4). */
export async function getPrompt(
  pool: McpPool,
  record: McpServerRecord,
  ctx: McpPoolContext,
  request: McpGetPromptRequest,
): Promise<McpPromptOutcome> {
  const raw = await runRequest(
    pool,
    record,
    ctx,
    `prompt "${request.name}"`,
    request,
    ({ client }, options) =>
      client.getPrompt({ name: request.name, arguments: request.args ?? {} }, options),
  );
  const messages = raw.messages as unknown as MutablePromptMessage[];
  const targets: LimitTargets = { texts: [], binaries: [] };
  for (const message of messages) {
    addBlockSlots(
      {
        get: () => message.content,
        set: (next) => {
          message.content = next;
        },
      },
      targets,
    );
  }
  const artifacts = applyLimits(targets, new ArtifactWriter(request.artifactsDir, request.callId));
  const outcome: McpPromptOutcome = {
    messages: messages as unknown as PromptMessage[],
    truncated: artifacts.length > 0,
    artifacts,
  };
  if (raw.description !== undefined) {
    outcome.description = raw.description;
  }
  return outcome;
}
