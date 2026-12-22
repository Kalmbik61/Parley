import { z } from 'zod';
import { utf8Length } from './limits.js';

export const GUEST_PROTOCOL = 1;
export const GUEST_FEATURE = 'guest-sessions-v1';
export const GUEST_TEXT_MAX_BYTES = 16 * 1024;
export const GUEST_CHUNK_MAX_BYTES = 32 * 1024;
export const GUEST_ATTACHMENT_MAX_BYTES = 8 * 1024 * 1024;
export const GUEST_FRAME_MAX_BYTES = 512 * 1024;
export const GUEST_PAYLOAD_MAX_BYTES = 60000;
export const guestOpaqueIdSchema = z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/);
export const guestGenerationSchema = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const guestExpirySchema = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const guestWebOriginSchema = z.string().max(2048).refine(value => {
  try { const url = new URL(value); return url.protocol === 'https:' && !url.hostname.includes('*') && url.origin === value; }
  catch { return false; }
}, 'expected exact HTTPS origin');
export const GUEST_ERROR_CODES = [
  'unsupported_version', 'unavailable', 'revoked', 'expired', 'stale_page',
  'binding_uncertain', 'already_bound', 'bad_request', 'too_large', 'not_found', 'rate_limited',
  // A link to an ordinary session: every place is taken; this person may only look.
  'full', 'view_only',
] as const;
export const guestErrorCodeSchema = z.enum(GUEST_ERROR_CODES);
export type GuestErrorCode = z.infer<typeof guestErrorCodeSchema>;
export const guestStateSchema = z.enum(['prepared', 'invited', 'pending', 'active', 'revoked', 'expired', 'replacement_required']);
export const guestAgentStateSchema = z.enum(['ready', 'working', 'stopped']);
export type GuestAgentState = z.infer<typeof guestAgentStateSchema>;

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/** Частный IPv4 владельца (10/8, 172.16/12, 192.168/16). Общая для Host и клиента проверка без зависимостей Node. */
export function isPrivateIpv4(host: string): boolean {
  const match = IPV4.exec(host);
  if (match === null) return false;
  const [a = 0, b = 0] = match.slice(1).map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/** Не больше стольких последних шагов раунда уходит гостю; имя шага — не длиннее. */
export const GUEST_ACTIVITY_MAX_STEPS = 60;
export const GUEST_ACTIVITY_NAME_MAX = 64;

/** Раунд гостевого чата, каким он приходит агенту промптом (`guestTurnText` Host). `id` равен id сообщения журнала. */
export interface GuestTurnPrompt { id: string; author: { kind: 'owner' | 'guest'; name: string }; text: string; attachmentIds: string[] }

/** Разбор промпта раунда; всё остальное (личные промпты) — `null`. */
export function parseGuestTurn(prompt: string): GuestTurnPrompt | null {
  try {
    // Claude Code 2.1.347 wraps long composer pastes in both the prompt hook and the API request.
    const pasted = /^\n\n<pasted_content id="([0-9a-f]{4})">\n([^\n]+)\n<\/pasted_content id="\1">\n$/.exec(prompt);
    const { type, id, author, text, attachmentIds } = JSON.parse(pasted?.[2] ?? prompt) as Record<string, unknown>;
    const { kind, name } = author as Record<string, unknown>;
    if (type !== 'parley.guest.turn' || typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(id)
      || (kind !== 'owner' && kind !== 'guest') || typeof name !== 'string' || typeof text !== 'string'
      || !Array.isArray(attachmentIds) || !attachmentIds.every(item => typeof item === 'string')) return null;
    return { id, author: { kind, name }, text, attachmentIds };
  } catch { return null; }
}

const seq = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const fitsPayload = (value: unknown) => utf8Length(JSON.stringify(value)) <= GUEST_PAYLOAD_MAX_BYTES;
const text = z.string().max(GUEST_TEXT_MAX_BYTES)
  .refine(value => !/[\uD800-\uDFFF]/u.test(value), 'unpaired UTF-16 surrogate')
  .refine(value => utf8Length(value) <= GUEST_TEXT_MAX_BYTES);
const delivery = z.enum(['queued', 'sending', 'submitted', 'done', 'cancelled', 'interrupted', 'unknown', 'refused']);
const ids = z.array(guestOpaqueIdSchema).max(16);
const base64 = (bytes: number) => z.string().min(4).max(4 * Math.ceil(bytes / 3))
  .regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/][AQgw]==|[A-Za-z0-9+/]{2}[AEIMQUYcgkosw048]=)?$/)
  .refine(value => value.length / 4 * 3 - (value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0) <= bytes);
const webUrl = z.string().max(4096).refine(value => {
  try { const url = new URL(value); return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password; }
  catch { return false; }
});
const page = { pageId: guestOpaqueIdSchema };
const geometry = { ...page, geometryId: guestOpaqueIdSchema };
const dimensions = { width: z.number().int().min(1).max(4096), height: z.number().int().min(1).max(4096) };
const coordinate = z.number().min(0).max(4096);
const position = { x: coordinate, y: coordinate };
const rect = z.strictObject({ ...position, width: coordinate, height: coordinate });
// Метки и выбор участника (G50a). Всё, кроме координат жеста и номеров, main берёт со страницы и маскирует.
const pinNumber = z.number().int().min(1).max(20);
const pinKey = z.string().regex(/^a\d{1,6}$/);
const offset = z.number().min(-1e7).max(1e7);
const extent = z.number().min(0).max(1e7);
const box = z.strictObject({ x: offset, y: offset, width: extent, height: extent });
const viewport = z.strictObject({ width: z.number().positive().max(1e7), height: z.number().positive().max(1e7), dpr: z.number().positive().max(100) });
const anchor = z.strictObject({ fx: z.number().min(0).max(1), fy: z.number().min(0).max(1) });
const elementData = () => ({
  selector: text, text, html: text, styles: z.record(z.string().max(64), text), role: text.optional(), name: text.optional(),
  // Без путей исходников: это файлы компьютера владельца.
  react: z.array(z.strictObject({ name: text, source: z.null(), approx: z.literal(false) })).max(3).optional(),
});
const pickMode = z.enum(['select', 'annotate']);
const markTarget = () => z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('element'), key: pinKey, ...elementData(), anchor, viewport }),
  z.strictObject({ kind: z.literal('region'), key: pinKey, rect: box, elements: z.array(z.strictObject({ selector: text, text })).max(3), anchor, viewport }),
  z.strictObject({ kind: z.literal('edit'), n: pinNumber }),
  // `rect` выбранного элемента — в долях вьюпорта: по нему участник вырезает снимок из своего кадра.
  z.strictObject({ kind: z.literal('select'), ...elementData(), rect: box, viewport }),
]);
// Console и Network участника (G50b) — записи той же формы, что у владельца (`ConsoleEntry`, `NetworkEntry` Desktop),
// но только уже замаскированные main: `masked` отличает их от записей окна владельца.
const count = z.number().int().min(0).max(1e9);
const stamp = z.number().min(0).max(1e15);
const place = () => ({ url: webUrl, line: count, column: count });
const headers = z.array(z.tuple([z.string().max(128), text])).max(32);
const consoleEntry = z.strictObject({
  id: count, epoch: count, ts: stamp, level: z.enum(['error', 'warning', 'info', 'debug']),
  origin: z.enum(['console', 'exception', 'network', 'browser']), text, location: z.strictObject(place()).nullable(),
  stack: z.array(z.strictObject({ fn: z.string().max(256), ...place() })).max(20), count,
});
const networkId = z.string().min(1).max(128);
const networkEntry = z.strictObject({
  id: networkId, epoch: count, ts: stamp, method: z.string().min(1).max(32), url: webUrl,
  kind: z.enum(['document', 'fetch', 'xhr', 'script', 'stylesheet', 'image', 'font', 'media', 'websocket', 'other']),
  status: z.number().int().min(0).max(599).nullable(), statusText: z.string().max(512),
  failure: z.strictObject({ reason: z.enum(['net', 'cors', 'blocked', 'canceled']), text }).nullable(),
  mimeType: z.string().max(128).nullable(), encodedBytes: stamp.nullable(), durationMs: stamp.nullable(), fromCache: z.boolean(),
  remoteAddress: z.null(), requestHeaders: headers, responseHeaders: headers, hasPostData: z.boolean(), postData: text.nullable(),
  masked: z.literal(true),
});
const responseBody = z.strictObject({ text, base64: z.boolean(), truncated: z.boolean(), masked: z.literal(true) });
const attachment = { attachmentId: guestOpaqueIdSchema };
const mime = z.enum(['image/png', 'image/jpeg', 'text/plain', 'application/json']);
const input = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('pointer'), phase: z.enum(['move', 'down', 'up']), x: z.number().min(0).max(4096), y: z.number().min(0).max(4096), button: z.number().int().min(0).max(2) }),
  z.strictObject({ kind: z.literal('wheel'), x: z.number().min(0).max(4096), y: z.number().min(0).max(4096), deltaX: z.number().min(-4096).max(4096), deltaY: z.number().min(-4096).max(4096) }),
  z.strictObject({ kind: z.literal('key'), phase: z.enum(['down', 'up']), key: z.string().min(1).max(64) }),
  z.strictObject({ kind: z.literal('text'), text: text.min(1) }),
  z.strictObject({
    kind: z.literal('touch'), phase: z.enum(['start', 'move', 'end', 'cancel']),
    points: z.array(z.strictObject({ id: z.number().int().min(0).max(9), ...position })).max(10),
  }).refine(value => new Set(value.points.map(point => point.id)).size === value.points.length
    && ((value.phase !== 'start' && value.phase !== 'move') || value.points.length > 0), 'invalid touch points'),
  z.strictObject({ kind: z.literal('reset') }),
]);

export const linkRightsSchema = z.enum(['write', 'view']);
/** The version of a session link: the link itself and the first encrypted message carry it. The Noise prologue has its own. */
export const LINK_PROTOCOL = 2;
export const linkPrologue = (routeId: string, linkId: string): string => JSON.stringify(['parley-session-link/1', routeId, linkId]);
export const linkConfirmSchema = z.strictObject({ type: z.literal('link.confirm'), protocol: z.literal(LINK_PROTOCOL), name: z.string().max(256) });
/** The answer to `link.confirm`: a refusal names its reason, so the page can say why the person is not let in. */
export const linkEnteredSchema = z.union([
  z.strictObject({ type: z.literal('link.entered'), name: z.string().min(1).max(64), rights: linkRightsSchema }),
  z.strictObject({ type: z.literal('guest.error'), code: guestErrorCodeSchema }),
]);

// What a person of a session link sees of the conversation: a projection of the ordinary feed made by Host, never a feed item.
const n = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const at = z.string().min(1).max(40);
/** The longest text of one message as JSON; a longer one is cut and says so. */
export const LINK_TEXT_MAX_BYTES = 40_000;
const linkText = z.string().max(LINK_TEXT_MAX_BYTES);
export const linkFeedItemSchema = z.discriminatedUnion('kind', [
  /** `n` is the place of an item and its identity: the same `n` again replaces it. */
  z.strictObject({
    kind: z.literal('message'), n, at, author: z.strictObject({ kind: z.enum(['owner', 'guest', 'agent']), name: z.string().min(1).max(128), self: z.literal(true).optional() }),
    text: linkText, cut: z.literal(true).optional(), streaming: z.literal(true).optional(), files: z.number().int().min(0).max(16),
  }),
  z.strictObject({ kind: z.literal('tool'), n, at, name: z.string().min(1).max(GUEST_ACTIVITY_NAME_MAX), status: z.enum(['running', 'done', 'failed']) }),
  /** A turn that did not end by itself. */
  z.strictObject({ kind: z.literal('end'), n, at, outcome: z.enum(['interrupted', 'failed']) }),
  z.strictObject({ kind: z.literal('gone'), n }),
]);
export type LinkFeedItem = z.infer<typeof linkFeedItemSchema>;
/** A message of a person that is not in the conversation yet, or never will be. */
export const linkWaitingSchema = z.strictObject({
  id: guestOpaqueIdSchema, at, name: z.string().min(1).max(64), self: z.literal(true).optional(), text: linkText, cut: z.literal(true).optional(),
  state: z.enum(['queued', 'sending', 'unknown', 'refused', 'cancelled']),
});
export type LinkWaiting = z.infer<typeof linkWaitingSchema>;
export const linkAgentStateSchema = z.enum(['ready', 'working', 'waiting', 'stopped']);
export type LinkAgentState = z.infer<typeof linkAgentStateSchema>;
export const LINK_FEED_MAX_ITEMS = 200;

/** Noise authenticates the key; Host resolves every opaque id within that admission, never globally. */
export const guestClientMessageSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('guest.hello'), protocol: z.literal(GUEST_PROTOCOL) }),
  z.strictObject({ type: z.literal('guest.enter') }),
  z.strictObject({ type: z.literal('guest.resume'), afterSeq: seq }),
  z.strictObject({ type: z.literal('chat.history'), afterSeq: seq, limit: z.number().int().min(1).max(100), includePreview: z.literal(true).optional(), includeAgent: z.literal(true).optional(), includeParticipant: z.literal(true).optional(), includeActivity: z.literal(true).optional() }),
  /** Everything changed since `after` in this `epoch`; without an epoch, or with an old one, the conversation from its beginning. */
  z.strictObject({ type: z.literal('link.feed'), epoch: guestOpaqueIdSchema.optional(), after: seq }),
  z.strictObject({ type: z.literal('chat.send'), clientMsgId: guestOpaqueIdSchema, text, attachmentIds: ids, replyTo: guestOpaqueIdSchema.optional() }).refine(value => value.text.length > 0 || value.attachmentIds.length > 0, 'message requires text or attachments'),
  z.strictObject({ type: z.literal('attachment.start'), ...attachment, mime, size: z.number().int().min(1).max(GUEST_ATTACHMENT_MAX_BYTES), screenshotId: guestOpaqueIdSchema.optional() })
    .refine(value => value.screenshotId === undefined || (value.mime === 'text/plain' && value.screenshotId !== value.attachmentId), 'screenshot requires a separate PNG reference in Markdown'),
  z.strictObject({ type: z.literal('attachment.chunk'), ...attachment, index: seq, data: base64(GUEST_CHUNK_MAX_BYTES) }),
  z.strictObject({ type: z.literal('attachment.complete'), ...attachment }),
  z.strictObject({ type: z.literal('attachment.cancel'), ...attachment }),
  z.strictObject({ type: z.literal('attachment.get'), ...attachment, index: seq.optional() }),
  z.strictObject({ type: z.literal('browser.open'), url: webUrl }),
  z.strictObject({ type: z.literal('browser.navigate'), ...geometry, url: webUrl }),
  z.strictObject({ type: z.literal('browser.close'), ...geometry }),
  z.strictObject({ type: z.literal('browser.resize'), ...geometry, ...dimensions }),
  z.strictObject({ type: z.literal('browser.select'), ...geometry }),
  z.strictObject({ type: z.literal('browser.back'), ...geometry }),
  z.strictObject({ type: z.literal('browser.forward'), ...geometry }),
  z.strictObject({ type: z.literal('browser.reload'), ...geometry }),
  z.strictObject({ type: z.literal('browser.find'), ...geometry, text, forward: z.boolean() }),
  z.strictObject({ type: z.literal('browser.zoom'), ...geometry, factor: z.number().min(0.25).max(5) }),
  z.strictObject({ type: z.literal('browser.emulate'), ...geometry, mobile: z.boolean(), ...dimensions }),
  z.strictObject({ type: z.literal('browser.input'), ...geometry, action: input }),
  // `inspect` — подсветка режима под точкой, на страницу движение не идёт; false — обычное движение мыши.
  z.strictObject({ type: z.literal('browser.move'), ...geometry, seq, ...position, inspect: z.union([z.literal(false), pickMode]) }),
  z.strictObject({ type: z.literal('browser.unhover'), ...geometry }),
  z.strictObject({ type: z.literal('browser.mark'), ...geometry, seq, mode: pickMode, ...position, toX: coordinate, toY: coordinate }),
  z.strictObject({ type: z.literal('browser.pins'), ...geometry, seq, pins: z.array(z.strictObject({ n: pinNumber, key: pinKey })).max(20) }),
  z.strictObject({ type: z.literal('browser.capture'), ...geometry, enabled: z.boolean() }),
  // Тело ответа записанного запроса — по клику участника, как у владельца.
  z.strictObject({ type: z.literal('browser.body'), ...geometry, seq, entryId: networkId }),
  z.strictObject({ type: z.literal('browser.visibility'), visible: z.boolean() }),
  z.strictObject({ type: z.literal('browser.ack'), ...geometry, seq }),
]).refine(fitsPayload, 'Guest JSON payload exceeds 60000 bytes');

export const guestChatMessageSchema = z.strictObject({
  type: z.literal('chat.message'), seq: seq.refine(value => value > 0), id: guestOpaqueIdSchema,
  // `self` only by `includeParticipant`: the asking guest's own message; an old strict client never receives it.
  author: z.strictObject({ kind: z.enum(['owner', 'guest', 'agent', 'system']), name: z.string().min(1).max(128), self: z.literal(true).optional() }),
  text, attachmentIds: ids, replyTo: guestOpaqueIdSchema.optional(), delivery: delivery.optional(),
});

// Работа агента над раундом: только имя инструмента и состояние шага, без входа, ответа и идентификаторов ленты.
export const guestActivitySchema = z.strictObject({
  replyTo: guestOpaqueIdSchema, working: z.boolean(), skipped: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
  steps: z.array(z.strictObject({ name: z.string().min(1).max(GUEST_ACTIVITY_NAME_MAX), status: z.enum(['running', 'done', 'failed']) })).max(GUEST_ACTIVITY_MAX_STEPS),
});
export type GuestActivity = z.infer<typeof guestActivitySchema>;

export const guestBrowserFrameSchema = z.strictObject({
  type: z.literal('browser.frame'), ...geometry, seq, ...dimensions, mime: z.literal('image/jpeg'),
  byteLength: z.number().int().min(1).max(GUEST_FRAME_MAX_BYTES),
});
/** The JSON descriptor and following binary JPEG are one transport message; validate both before display. */
export const guestBrowserFramePayloadSchema = z.strictObject({
  frame: guestBrowserFrameSchema, payload: z.instanceof(Uint8Array),
}).refine(value => value.payload.byteLength === value.frame.byteLength, 'JPEG payload length mismatch');
export type GuestBrowserFrame = z.infer<typeof guestBrowserFrameSchema>;

export const guestServerMessageSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('guest.capabilities'), protocol: z.literal(GUEST_PROTOCOL), features: z.array(z.enum(['chat', 'attachments', 'browser'])).max(3) }),
  z.strictObject({ type: z.literal('guest.bound'), admissionId: guestOpaqueIdSchema, generation: guestGenerationSchema, state: z.enum(['pending', 'active']) }),
  z.strictObject({ type: z.literal('guest.state'), admissionId: guestOpaqueIdSchema, generation: guestGenerationSchema, state: guestStateSchema, guestName: z.string().min(1).max(128), expiresAt: guestExpirySchema }),
  z.strictObject({ type: z.literal('guest.error'), code: guestErrorCodeSchema }),
  guestChatMessageSchema,
  z.strictObject({
    type: z.literal('chat.history'), messages: z.array(guestChatMessageSchema).max(100), nextSeq: seq, hasMore: z.boolean(),
    preview: z.strictObject({ replyTo: guestOpaqueIdSchema, text: text.min(1) }).optional(),
    // Только по `includeAgent`: старый строгий клиент не знает поле. Причина остановки гостю не передаётся.
    agent: guestAgentStateSchema.optional(),
    // Только по `includeActivity`: раунды сообщений этой же страницы.
    activity: z.array(guestActivitySchema).max(100).optional(),
  }),
  z.strictObject({
    type: z.literal('link.feed'), epoch: guestOpaqueIdSchema, rev: seq,
    /** More changes than one message carries: ask again right away. */
    more: z.boolean(),
    /** `waiting` — the agent asked something only the owner may answer. */
    agent: linkAgentStateSchema, rights: linkRightsSchema,
    items: z.array(linkFeedItemSchema).max(LINK_FEED_MAX_ITEMS), waiting: z.array(linkWaitingSchema).max(100),
  }),
  z.strictObject({ type: z.literal('chat.ack'), clientMsgId: guestOpaqueIdSchema, id: guestOpaqueIdSchema, seq: seq.refine(value => value > 0), delivery: delivery.optional() }),
  // Only a durable acceptance gets chat.ack; overload is rejected before acceptance and retried with the same id.
  z.strictObject({ type: z.literal('chat.rejected'), clientMsgId: guestOpaqueIdSchema, code: z.literal('queue_full'), accepted: z.literal(false), retry: z.literal('same_clientMsgId') }),
  z.strictObject({ type: z.literal('attachment.ack'), ...attachment, index: seq }),
  z.strictObject({ type: z.literal('attachment.chunk'), ...attachment, index: seq, data: base64(GUEST_CHUNK_MAX_BYTES), mime, size: z.number().int().min(1).max(GUEST_ATTACHMENT_MAX_BYTES), screenshotId: guestOpaqueIdSchema.optional() })
    .refine(value => value.screenshotId === undefined || (value.mime === 'text/plain' && value.screenshotId !== value.attachmentId), 'screenshot requires a separate PNG reference in Markdown'),
  guestBrowserFrameSchema,
  z.strictObject({
    type: z.literal('browser.state'),
    pages: z.array(z.strictObject({
      ...geometry, url: z.union([webUrl, z.literal('about:blank')]),
      title: text.max(1024), error: text.max(1024).nullable(),
    })).max(32),
    activePageId: guestOpaqueIdSchema.nullable(),
  }),
  z.strictObject({ type: z.literal('browser.error'), code: guestErrorCodeSchema }),
  z.strictObject({ type: z.literal('browser.moved'), ...geometry, seq, rect: rect.nullable() }),
  // Capture and pick are explicit human actions; their replies stay bound to the displayed geometry.
  // Пачка новых и изменившихся записей; участник складывает их по id.
  z.strictObject({ type: z.literal('browser.diagnostics'), ...geometry, enabled: z.boolean(), epoch: count, console: z.array(consoleEntry).max(100), network: z.array(networkEntry).max(100) }),
  z.strictObject({ type: z.literal('browser.bodied'), ...geometry, seq, body: responseBody.nullable() }),
  z.strictObject({ type: z.literal('browser.marked'), ...geometry, seq, target: markTarget().nullable() }),
  // Положения меток после перерисовки; `frameSeq` — первый кадр, на котором они уже стоят.
  z.strictObject({ type: z.literal('browser.pinned'), ...geometry, seq, frameSeq: seq, positions: z.array(z.strictObject({ n: pinNumber, rect: box.nullable() })).max(20) }),
]).refine(fitsPayload, 'Guest JSON payload exceeds 60000 bytes');
export type GuestClientMessage = z.infer<typeof guestClientMessageSchema>;
export type GuestServerMessage = z.infer<typeof guestServerMessageSchema>;
export type GuestChatMessage = z.infer<typeof guestChatMessageSchema>;
export type GuestBrowserCommand = Extract<GuestClientMessage, { type: `browser.${string}` }>;
/** Непрерывный ввод: колесо и движения. Его можно отбросить под нагрузкой и проверить по свежему (G53b) разрешению. */
export const guestContinuousInput = (message: GuestClientMessage): boolean => message.type === 'browser.move'
  || message.type === 'browser.input' && (message.action.kind === 'wheel' || message.action.kind === 'pointer' && message.action.phase === 'move');
export type GuestBrowserEvent = Exclude<Extract<GuestServerMessage, { type: `browser.${string}` }>, GuestBrowserFrame>;
