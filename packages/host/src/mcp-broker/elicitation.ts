import { ErrorCode, ElicitationCompleteNotificationSchema, McpError } from '@modelcontextprotocol/sdk/types.js';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import {
  isMcpElicitationFieldName, matchesMcpElicitationFields, MCP_ELICITATION_MAX_FIELDS, MCP_ELICITATION_MAX_TEXT,
  type McpElicitationField, type SessionRef,
} from '@parley/protocol';
import type { Log } from '../log.js';
import { McpElicitationOpenError, parseElicitationUrl } from './elicitation-url.js';
import type { ConsentsService, McpElicitationAnswer } from '../consents/consents-service.js';

export interface ElicitationOptions {
  ref: SessionRef;
  request: ConsentsService['requestMcpElicitation'];
  openUrl?: (url: string, signal: AbortSignal) => Promise<void>;
}

const decline = { action: 'decline' } as const;
const cancel = { action: 'cancel' } as const;
const accept = { action: 'accept' } as const;

function object(input: unknown): Record<string, unknown> | null {
  return input !== null && typeof input === 'object' && !Array.isArray(input) ? input as Record<string, unknown> : null;
}

function text(input: unknown): input is string {
  return typeof input === 'string' && input.length <= MCP_ELICITATION_MAX_TEXT;
}

function number(input: unknown): input is number {
  return typeof input === 'number' && Number.isFinite(input);
}

const onlyKeys = (input: Record<string, unknown>, keys: string[]): boolean =>
  Object.keys(input).every(key => keys.includes(key));

function readField(name: string, schema: unknown, required: boolean): McpElicitationField | null {
  const spec = object(schema);
  if (spec === null || !isMcpElicitationFieldName(name)) return null;
  const { type, title, description, default: initial } = spec;
  if ((title !== undefined && !text(title)) || (description !== undefined && !text(description))) return null;
  const base = { name, required, ...(title === undefined ? {} : { title }), ...(description === undefined ? {} : { description }) };
  const keys = ['type', 'title', 'description', 'default'];
  let field: McpElicitationField;
  if (type === 'string' && (spec.enum !== undefined || spec.oneOf !== undefined)) {
    const { enum: values, enumNames, oneOf } = spec;
    const options: Array<{ value: string; label: string }> = [];
    if (Array.isArray(values) && oneOf === undefined && onlyKeys(spec, [...keys, 'enum', 'enumNames'])) {
      if (values.length > MCP_ELICITATION_MAX_FIELDS || !values.every(text) ||
          (enumNames !== undefined && (!Array.isArray(enumNames) || enumNames.length !== values.length || !enumNames.every(text)))) return null;
      values.forEach((value, i) => options.push({ value, label: enumNames?.[i] ?? value }));
    } else if (Array.isArray(oneOf) && onlyKeys(spec, [...keys, 'oneOf'])) {
      if (oneOf.length > MCP_ELICITATION_MAX_FIELDS) return null;
      for (const option of oneOf) {
        const entry = object(option);
        if (entry === null || !onlyKeys(entry, ['const', 'title']) || !text(entry.const) || !text(entry.title)) return null;
        options.push({ value: entry.const, label: entry.title });
      }
    } else return null;
    if (options.length === 0 || new Set(options.map(option => option.value)).size !== options.length ||
        (initial !== undefined && !text(initial))) return null;
    field = { ...base, type: 'enum', options, ...(initial === undefined ? {} : { default: initial }) };
  } else if (type === 'boolean') {
    if (!onlyKeys(spec, keys) || (initial !== undefined && typeof initial !== 'boolean')) return null;
    field = { ...base, type, ...(initial === undefined ? {} : { default: initial }) };
  } else if (type === 'string' || type === 'number' || type === 'integer') {
    const minKey = type === 'string' ? 'minLength' : 'minimum';
    const maxKey = type === 'string' ? 'maxLength' : 'maximum';
    const min = spec[minKey];
    const max = spec[maxKey];
    const validBound = (value: unknown): value is number =>
      number(value) && (type !== 'string' || (Number.isInteger(value) && value >= 0));
    if (!onlyKeys(spec, [...keys, minKey, maxKey]) || (min !== undefined && !validBound(min)) ||
        (max !== undefined && !validBound(max)) || (min !== undefined && max !== undefined && min > max) ||
        (type === 'string' && min !== undefined && min > MCP_ELICITATION_MAX_TEXT)) return null;
    const bounds = { ...(min === undefined ? {} : { min }), ...(max === undefined ? {} : { max }) };
    if (type === 'string') {
      if (initial !== undefined && !text(initial)) return null;
      field = { ...base, ...bounds, type, ...(initial === undefined ? {} : { default: initial }) };
    } else {
      if (initial !== undefined && !number(initial)) return null;
      field = { ...base, ...bounds, type, ...(initial === undefined ? {} : { default: initial }) };
    }
  } else return null;
  return field.default === undefined || matchesMcpElicitationFields([field], { [name]: field.default }) ? field : null;
}

function readFields(input: unknown): McpElicitationField[] | null {
  const schema = object(input);
  if (schema === null || schema.type !== 'object' ||
      !onlyKeys(schema, ['type', 'properties', 'required', 'additionalProperties']) ||
      (schema.additionalProperties !== undefined && typeof schema.additionalProperties !== 'boolean')) return null;
  const properties = object(schema.properties);
  if (properties === null || Object.keys(properties).length > MCP_ELICITATION_MAX_FIELDS) return null;
  const required = schema.required === undefined ? [] : schema.required;
  if (!Array.isArray(required) || required.length > MCP_ELICITATION_MAX_FIELDS ||
      !required.every(name => typeof name === 'string' && Object.hasOwn(properties, name))) return null;
  const fields: McpElicitationField[] = [];
  for (const [name, spec] of Object.entries(properties)) {
    const field = readField(name, spec, required.includes(name));
    if (field === null) return null;
    fields.push(field);
  }
  // Одна карточка должна помещаться в кадр даже с длинными подписями перечислений.
  return Buffer.byteLength(JSON.stringify(fields)) <= 64 * 1024 ? fields : null;
}

export class McpElicitationCall {
  readonly deadline = new AbortController();
  pending = 0;

  constructor(readonly options: ElicitationOptions) {}

  expire(): boolean {
    this.deadline.abort();
    return this.pending !== 0;
  }
}

/** SDK не передаёт родительский request ID для stdio/SSE. Берём только однозначный вызов на соединении сессии. */
export class McpElicitations {
  private readonly calls = new Map<McpElicitationCall, AbortSignal>();
  private readonly urls = new Map<string, (() => void) | null>();
  private privateInputSent = false;

  constructor(
    client: Client,
    private readonly server: string,
    private readonly isUnambiguous: () => boolean,
    private readonly log?: Log,
  ) {
    // Обработчик SDK раскладывает схему по примитивам до вызова нашего кода. Нужны исходные поля,
    // чтобы неизвестные ограничения не потерялись и сервер получил decline, а не форму с другой семантикой.
    client.fallbackRequestHandler = async (request, { signal }) => {
      if (request.method !== 'elicitation/create') throw new McpError(ErrorCode.MethodNotFound, 'Method not found');
      return this.create(request.params, signal);
    };
    client.setNotificationHandler(ElicitationCompleteNotificationSchema, ({ params }) => {
      this.urls.get(params.elicitationId)?.();
    });
  }

  get hasPrivateInput(): boolean {
    return this.privateInputSent;
  }

  async withTool<T>(call: McpElicitationCall, signal: AbortSignal, run: () => Promise<T>): Promise<T> {
    const ended = new AbortController();
    this.calls.set(call, AbortSignal.any([signal, ended.signal, call.deadline.signal]));
    try {
      return await run();
    } finally {
      this.calls.delete(call);
      ended.abort();
    }
  }

  private async create(params: unknown, incoming: AbortSignal): Promise<McpElicitationAnswer> {
    const spec = object(params);
    if (spec === null || !text(spec.message) || spec.task !== undefined || !this.isUnambiguous() || this.calls.size !== 1) return decline;
    const [call, toolSignal] = this.calls.entries().next().value!;
    const { ref, request, openUrl } = call.options;
    const signal = AbortSignal.any([toolSignal, incoming]);
    if (signal.aborted) return cancel;
    const base = { ref, server: this.server, message: spec.message };
    call.pending += 1;
    try {
      if (spec.mode === 'url') {
        const url = text(spec.url) ? parseElicitationUrl(spec.url)?.href ?? null : null;
        if (url === null || !text(spec.elicitationId) || spec.elicitationId === '' || openUrl === undefined) return decline;
        const id = spec.elicitationId;
        if (this.urls.has(id)) return decline;
        this.urls.set(id, null);
        try {
          const answer = await request({ ...base, mode: 'url', url }, signal);
          if (answer.action !== 'accept') return answer;
          signal.throwIfAborted();
          // Установить слушатель до запуска браузера: complete может прийти сразу.
          let complete!: () => void;
          const completed = new Promise<McpElicitationAnswer>(resolve => { complete = () => resolve(accept); });
          this.urls.set(id, complete);
          let abort!: () => void;
          const stopped = new Promise<McpElicitationAnswer>(resolve => {
            abort = () => resolve(cancel);
            signal.addEventListener('abort', abort, { once: true });
          });
          try {
            const opened = openUrl(url, signal).then(() => completed, (error: unknown) => {
              if (!signal.aborted) this.log?.warn('MCP elicitation browser launch failed', {
                serverId: this.server,
                reason: error instanceof McpElicitationOpenError ? error.message : 'Could not open the system browser.',
              });
              return cancel;
            });
            return await Promise.race([stopped, completed, opened]);
          } finally {
            signal.removeEventListener('abort', abort);
          }
        } finally {
          this.urls.delete(id);
        }
      }
      if (spec.mode !== undefined && spec.mode !== 'form') return decline;
      const fields = readFields(spec.requestedSchema);
      if (fields === null) return decline;
      const answer = await request({ ...base, mode: 'form', fields }, signal);
      signal.throwIfAborted();
      // После передачи введённых значений исключаем также серверные эхо из диагностических сообщений.
      if (answer.action === 'accept' && Object.keys(answer.content ?? {}).length !== 0) this.privateInputSent = true;
      return answer;
    } catch {
      return cancel;
    } finally {
      call.pending -= 1;
    }
  }
}
