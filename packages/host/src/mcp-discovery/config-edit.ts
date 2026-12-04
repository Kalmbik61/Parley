import type { McpServerOrigin } from '@parley/core';
import { isDeepStrictEqual } from 'node:util';
import { parse as parseToml } from 'smol-toml';
import { HostError } from '../errors.js';
import { stripJsonComments, stripTrailingCommas } from './jsonc.js';

type Span = { start: number; end: number };
type ObjectMap = Record<string, unknown>;

const asObject = (value: unknown): ObjectMap | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as ObjectMap : undefined;
const lookup = (value: unknown, key: string): unknown => {
  const object = asObject(value);
  return object && Object.hasOwn(object, key) ? object[key] : undefined;
};

function removeSpans(text: string, spans: Span[]): string {
  let out = '';
  let offset = 0;
  for (const { start, end } of spans.sort((a, b) => a.start - b.start)) {
    out += text.slice(offset, start);
    offset = end;
  }
  return out + text.slice(offset);
}

function jsonEntryPath(data: unknown, { provider, name }: McpServerOrigin): string[] {
  const root = provider === 'opencode' ? 'mcp' : 'mcpServers';
  const paths: string[][] = [];
  if (asObject(lookup(lookup(data, root), name))) paths.push([root, name]);
  if (provider === 'claude' || provider.startsWith('custom:')) {
    for (const [project, section] of Object.entries(asObject(lookup(data, 'projects')) ?? {})) {
      if (asObject(lookup(lookup(section, root), name))) paths.push(['projects', project, root, name]);
    }
  }
  // В origin нет пути проекта. Не угадываем, если имя встречается в нескольких областях.
  if (paths.length > 1) throw new HostError('conflict', 'MCP server name is ambiguous in the provider config.');
  if (paths.length === 0) throw new HostError('not_found', 'MCP server was not found in the provider config.');
  return paths[0]!;
}

function removeJsonEntry(text: string, source: McpServerOrigin): string {
  const bomless = text.replace(/^\uFEFF/, ' ');
  const masked = source.provider === 'qwen' || source.provider === 'opencode' ? stripJsonComments(bomless) : bomless;
  // У JSONC бывают висячие запятые и без комментариев.
  const jsonc = source.provider === 'qwen' || source.provider === 'opencode';
  const data: unknown = JSON.parse(jsonc ? stripTrailingCommas(masked) : masked);
  const keys = jsonEntryPath(data, source);

  // Валидность проверена парсером. Токены нужны только для границ свойств в исходном тексте.
  const tokens = Array.from(masked.matchAll(/"(?:[^"\\]|\\[\s\S])*"|[{}\[\]:,]|[^\s{}\[\]:,"]+/g));
  const skipValue = (start: number): number => {
    if (tokens[start]?.[0] !== '{' && tokens[start]?.[0] !== '[') return start + 1;
    let depth = 1;
    let index = start + 1;
    while (depth > 0) {
      const token = tokens[index++]?.[0];
      if (token === undefined) throw new Error();
      if (token === '{' || token === '[') depth++;
      if (token === '}' || token === ']') depth--;
    }
    return index;
  };

  let objectStart = 0;
  for (let index = 0; index < keys.length; index++) {
    if (tokens[objectStart]?.[0] !== '{') throw new Error();
    let precedingComma: RegExpMatchArray | undefined;
    let match: { valueStart: number; spans: Span[] } | undefined;
    for (let key = objectStart + 1; tokens[key]?.[0] !== '}';) {
      const next = skipValue(key + 2);
      const followingComma = tokens[next]?.[0] === ',' ? tokens[next] : undefined;
      if (JSON.parse(tokens[key]![0]) === keys[index]) {
        if (match) throw new HostError('conflict', 'Provider config contains duplicate keys on the MCP entry path.');
        const last = tokens[next - 1]!;
        const spans = [{ start: tokens[key]!.index!, end: last.index! + last[0].length }];
        const comma = followingComma ?? precedingComma;
        if (comma) spans.push({ start: comma.index!, end: comma.index! + 1 });
        match = { valueStart: key + 2, spans };
      }
      precedingComma = followingComma;
      key = next + (followingComma ? 1 : 0);
    }
    if (!match) throw new Error();
    if (index === keys.length - 1) {
      const result = removeSpans(text, match.spans);
      const bomlessResult = result.replace(/^\uFEFF/, ' ');
      JSON.parse(jsonc ? stripTrailingCommas(stripJsonComments(bomlessResult)) : bomlessResult);
      return result;
    }
    objectStart = match.valueStart;
  }
  throw new Error();
}

/** Конец строки TOML, включая многострочные литералы и кавычки перед их закрывающим разделителем. */
function stringEnd(text: string, start: number): number {
  const quote = text[start]!;
  const triple = text.startsWith(quote.repeat(3), start);
  let end = start + (triple ? 3 : 1);
  while (end < text.length) {
    if (quote === '"' && text[end] === '\\') {
      end += 2;
    } else if (text[end] === quote) {
      if (!triple) return end + 1;
      if (text.startsWith(quote.repeat(3), end)) {
        end += 3;
        while (text[end] === quote) end++;
        return end;
      }
      end++;
    } else end++;
  }
  throw new Error();
}

/** Границы выражений TOML или полей inline-таблицы, не разрезая строки и вложенные значения. */
function* tomlChunks(text: string, separator: '\n' | ','): Generator<Span & { contentEnd: number }> {
  let start = 0;
  let depth = 0;
  let contentEnd: number | undefined;
  for (let i = 0; i <= text.length; i++) {
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      i = stringEnd(text, i) - 1;
    } else if (ch === '[' || ch === '{') {
      depth++;
    } else if (ch === ']' || ch === '}') {
      depth--;
    } else if (ch === '#') {
      const newline = text.indexOf('\n', i);
      if (depth === 0 && separator === '\n') contentEnd = i;
      i = (newline === -1 ? text.length : newline) - 1;
    } else if (depth === 0 && (ch === separator || ch === undefined)) {
      const end = ch === separator ? i + 1 : i;
      const content = contentEnd ?? i;
      if (text.slice(start, content).trim() !== '') yield { start, end, contentEnd: content };
      start = end;
      contentEnd = undefined;
    }
  }
}

/** Тот же парсер декодирует кавычки, точки и экранирование ключей, что и при чтении Codex. */
function tomlKeyPath(key: string): string[] {
  const parts: string[] = [];
  let value: unknown = parseToml(`${key} = true`);
  while (value !== true) {
    const entry = Object.entries(asObject(value) ?? {})[0];
    if (!entry) throw new Error();
    parts.push(entry[0]);
    value = entry[1];
  }
  return parts;
}

function assignmentKeyEnd(text: string): number {
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '"' || text[i] === "'") i = stringEnd(text, i) - 1;
    else if (text[i] === '=') return i;
  }
  throw new Error();
}

function inlineEntrySpans(text: string, start: number, end: number, name: string): Span[] {
  const body = text.slice(start, end);
  const members = [...tomlChunks(body, ',')].flatMap((chunk) => {
    const field = body.slice(chunk.start, chunk.contentEnd);
    const leading = /^(?:\s|#[^\n]*\n)*/.exec(field)![0].length;
    const keyValue = field.slice(leading).trimEnd();
    if (keyValue === '') return [];
    return [{
      start: chunk.start + leading,
      end: chunk.start + leading + keyValue.length,
      comma: chunk.contentEnd < chunk.end ? chunk.contentEnd : undefined,
      remove: tomlKeyPath(keyValue.slice(0, assignmentKeyEnd(keyValue)))[0] === name,
    }];
  });
  const lastKept = members.findLastIndex((member) => !member.remove);
  const trailingComma = members.at(-1)?.comma !== undefined;
  const spans: Span[] = [];
  for (const [index, member] of members.entries()) {
    if (member.remove) spans.push({ start: start + member.start, end: start + member.end });
    if (member.comma !== undefined && (member.remove || (index === lastKept && !trailingComma))) {
      spans.push({ start: start + member.comma, end: start + member.comma + 1 });
    }
  }
  return spans;
}

function removeTomlEntry(text: string, name: string): string {
  const document = parseToml(text);
  const servers = asObject(lookup(document, 'mcp_servers'));
  if (!servers || !asObject(lookup(servers, name)))
    throw new HostError('not_found', 'MCP server was not found in the provider config.');
  const spans: Span[] = [];
  let section: string[] = [];
  for (const statement of tomlChunks(text, '\n')) {
    const raw = text.slice(statement.start, statement.contentEnd);
    const content = raw.trim();
    if (content.startsWith('[')) {
      const brackets = content.startsWith('[[') ? 2 : 1;
      section = tomlKeyPath(content.slice(brackets, -brackets).trim());
      if (section[0] === 'mcp_servers' && section[1] === name) spans.push(statement);
      continue;
    }
    const equal = assignmentKeyEnd(content);
    const keys = [...section, ...tomlKeyPath(content.slice(0, equal))];
    if (keys[0] !== 'mcp_servers') continue;
    if (keys[1] === name) {
      spans.push(statement);
    } else if (keys.length === 1) {
      const value = content.slice(equal + 1).trimStart();
      if (!value.startsWith('{') || !value.endsWith('}')) throw new Error();
      const firstBrace = statement.start + raw.length - raw.trimStart().length + content.length - value.length;
      spans.push(...inlineEntrySpans(text, firstBrace + 1, firstBrace + value.length - 1, name));
    }
  }

  const result = removeSpans(text, spans);
  const parsed = parseToml(result);
  delete servers[name];
  if (Object.keys(servers).length === 0 && !Object.hasOwn(parsed, 'mcp_servers')) delete document.mcp_servers;
  // Если разметка не позволяет отделить запись, форматирование не угадываем и файл не записываем.
  if (!isDeepStrictEqual(document, parsed))
    throw new HostError('conflict', 'Codex MCP entry cannot be removed without changing other settings.');
  return result;
}

export function removeProviderEntry(text: string, source: McpServerOrigin): string {
  try {
    return source.provider === 'codex' ? removeTomlEntry(text, source.name) : removeJsonEntry(text, source);
  } catch (error) {
    if (error instanceof HostError) throw error;
    // Сообщение парсера может цитировать исходник, в том числе значения ключей.
    throw new HostError('conflict', 'Provider MCP config could not be edited safely.');
  }
}
