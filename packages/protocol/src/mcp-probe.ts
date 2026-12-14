import { z } from 'zod';
import { MCP_TIMEOUT_MAX_SEC, REGISTRY_ID_PATTERN } from '@parley/core/mcp-registry-types';
import type { McpServerRecord, McpTransport } from '@parley/core';

// Проверка подключения и «Скопировать в Parley» (план 2026-12-04, §4.6, §4.7, задача T4.1) — рядом
// с `mcp-discover.ts`: тот же реестр MCP, но эти два метода уже пишут.
//
// `mcp.probe` проверяет черновик записи или запись реестра (§4.7): подключиться, запросить только
// объявленные каталоги, отключиться. `mcp.import` переносит одну запись конфига провайдера в реестр
// (§4.6, «Скопировать в Parley»): значения env и headers читаются на хосте и наружу не идут — в
// ответе и в `registry.json` остаются только id записи и числа из проверки.
//
// Значение в запросе допускается открытой строкой (человек вписал ключ в форму) и ссылкой
// `{ secret }` (запись реестра); хост раскрывает ссылку сам и нигде её не печатает.

/** Строка ограниченной длины без NUL: значения env/headers, url, команда и пути проходят через неё. */
const bounded = (min: number, max: number) =>
  z
    .string()
    .min(min)
    .max(max)
    .refine((value) => !value.includes('\0'), 'NUL is not permitted');

/** Непустая однострочная строка: пробелы внутри запрещены только там, где это адрес или путь. */
const singleLine = (max: number) =>
  bounded(1, max).refine(
    (value) => value.trim() !== '' && !/[\r\n]/.test(value),
    'A single non-blank line is required',
  );

/** Открытое значение (§4.1) или ссылка на секрет; пустая строка — то же, что отсутствие ключа. */
const mcpValue = z.union([bounded(0, 65_536), z.strictObject({ secret: bounded(1, 256) })]);

/** Карта env/headers: имена ключей наружу выходят, значения — нет; размер ограничен, как в формах окна. */
const mcpValueMap = z
  .record(bounded(1, 256), mcpValue)
  .refine((value) => Object.keys(value).length <= 128, 'Too many values');

/**
 * Транспорт записи (§4.1) — та же форма, что `McpTransport` в core: расхождение ловит компилятор в
 * хосте, где черновик попадает в `McpServerRecord`. Для stdio `command` — имя из PATH, `~/…` или
 * абсолютный путь; перенос делает его абсолютным.
 */
export const mcpTransportSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('stdio'),
    command: singleLine(4096),
    args: z.array(bounded(0, 8192)).max(512),
    env: mcpValueMap,
    cwd: singleLine(4096).optional(),
  }),
  z.strictObject({ kind: z.literal('http'), url: singleLine(4096), headers: mcpValueMap }),
  z.strictObject({ kind: z.literal('sse'), url: singleLine(4096), headers: mcpValueMap }),
]);

/** Откуда сервер перенесён (§4.6): провайдер, файл конфига и имя записи в нём. */
export const mcpOriginSchema = z.strictObject({
  provider: bounded(1, 64),
  file: bounded(1, 4096),
  name: bounded(1, 256),
});

/**
 * Черновик записи реестра: обязательны `id`, `title` и `transport`, остальные поля хост добирает
 * значениями по умолчанию (`recordDefaults` в core), чтобы окно могло проверить и не до конца
 * заполненную форму. `fingerprint` не принимается во внимание — хост считает его сам.
 */
export const mcpRecordDraftSchema = z.strictObject({
  id: z.string().regex(REGISTRY_ID_PATTERN, 'id must be a slug matching [a-z0-9-]{1,40}'),
  title: bounded(1, 200),
  transport: mcpTransportSchema,
  auth: z.enum(['none', 'headers', 'oauth']).optional(),
  scope: z.enum(['session', 'project', 'shared']).optional(),
  enabled: z.boolean().optional(),
  projects: z.array(bounded(1, 4096)).max(256).optional(),
  policy: z
    .union([
      z.enum(['ask', 'allow']),
      z.strictObject({ allow: z.array(bounded(1, 256)).max(512), others: z.enum(['deny', 'ask']).optional() }),
    ])
    .optional(),
  sampling: z.enum(['off', 'ask', 'allow']).optional(),
  timeoutSec: z.number().int().min(1).max(MCP_TIMEOUT_MAX_SEC).optional(),
  origin: mcpOriginSchema.optional(),
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/).optional(),
});

/** Параметры `mcp.probe`: одна проверяемая запись — черновик формы или запись реестра. */
const mcpId = z.string().regex(REGISTRY_ID_PATTERN);
export const mcpRecordIdRequest = z.strictObject({ id: mcpId });
export const mcpProbeRequest = z.union([z.strictObject({ record: mcpRecordDraftSchema }), mcpRecordIdRequest]);

// Пустое значение сохраняет существующее по имени, отсутствующее имя удаляется.
export const mcpSaveRequest = z.strictObject({ record: mcpRecordDraftSchema, create: z.boolean() });
export const mcpSetEnabledRequest = mcpRecordIdRequest.extend({ enabled: z.boolean() });
export const mcpSignInRequest = mcpRecordIdRequest.extend({
  clientId: singleLine(4096).optional(),
  clientSecret: bounded(1, 8192).optional(),
}).refine((body) => body.clientSecret === undefined || body.clientId !== undefined, 'clientId is required');

type RedactTransport<T = McpTransport> = T extends { env: unknown }
  ? Omit<T, 'env'> & { env: Record<string, 'set'> }
  : T extends { headers: unknown }
    ? Omit<T, 'headers'> & { headers: Record<string, 'set'> }
    : never;

/** Сохранённые значения и ссылки на хранилище не возвращаются в окно. */
export type McpCheck = Exclude<McpProbeResult, { status: 'failed' }> | { status: 'failed' };
export type McpRegistryEntry = Omit<McpServerRecord, 'transport' | 'fingerprint'> & {
  transport: RedactTransport;
  check: McpCheck | null;
};

/** Параметры `mcp.import`: источник и необязательные `id` и `title` новой записи. */
export const mcpImportRequest = z.strictObject({
  source: mcpOriginSchema,
  id: z.string().regex(REGISTRY_ID_PATTERN, 'id must be a slug matching [a-z0-9-]{1,40}').optional(),
  title: bounded(1, 200).optional(),
});

/**
 * Итог проверки подключения (§4.7): «работает» с числами объявленных каталогов, «нужен вход (OAuth)»
 * и «не запускается» с сообщением и хвостом stderr процесса (пустой для HTTP и SSE).
 */
export type McpProbeResult =
  | { status: 'ok'; tools: number; resources: number; prompts: number }
  | { status: 'auth-required' }
  | { status: 'failed'; message: string; stderrTail: string };

/**
 * Ответ `mcp.import`: id сохранённой записи и итог проверки (§4.7). `failed` ответом не приходит —
 * запись не сохраняется, секреты этой записи удаляются, и хост отвечает `bad_request` с сообщением
 * проверки и хвостом stderr в `data.stderrTail`.
 */
export type McpImportResult =
  | { id: string; status: 'ok'; tools: number; resources: number; prompts: number }
  | { id: string; status: 'auth-required' }
  | { id: string; status: 'existing' };

export type McpRecordDraft = z.infer<typeof mcpRecordDraftSchema>;
export type McpProbeParams = z.infer<typeof mcpProbeRequest>;
export type McpImportParams = z.infer<typeof mcpImportRequest>;
export type McpOriginParams = z.infer<typeof mcpOriginSchema>;

/** Перенос использует те же параметры, что копирование (§4.6, T4.2). */
export const mcpMoveRequest = mcpImportRequest;

/** Возврат использует полученный при переносе id соседней резервной копии, а не произвольный путь. */
export const mcpReturnRequest = z.strictObject({
  source: mcpOriginSchema,
  backupId: z.string().regex(/^\d{13}-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/),
});

export type McpMoveParams = z.infer<typeof mcpMoveRequest>;
export type McpMoveResult = McpImportResult & { backupId: string };
export type McpReturnParams = z.infer<typeof mcpReturnRequest>;
export type McpReturnResult = { restored: true };
