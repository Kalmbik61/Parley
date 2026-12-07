import { createHash } from 'node:crypto';
import { parseMarkdownFrontmatter } from '../skills/frontmatter.js';

export const AGENT_FILE_STEM = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
export const AGENT_DOCUMENT_MAX_BYTES = 65536;
/** Текст роли в сессии режется на 32 КБ (session-layer.ts), поэтому инструкции агента держим чуть ниже. */
export const AGENT_INSTRUCTIONS_MAX_BYTES = 30 * 1024;
export const AGENTS_MAX = 100;
export const AGENT_NAME_MAX = 80;
export const AGENT_DESCRIPTION_MAX = 300;
export const AGENT_TOOL_GROUPS = ['files', 'git'] as const;
export type AgentToolGroup = (typeof AGENT_TOOL_GROUPS)[number];
export type AgentFileCode =
  | 'invalid-id' | 'missing-frontmatter' | 'invalid-yaml' | 'invalid-schema'
  | 'invalid-utf8' | 'file-too-large' | 'unreadable' | 'discovery-limit';
export interface ParleyAgent {
  stem: string;
  /** `parley:${stem}` */
  id: string;
  name: string;
  description: string;
  tools: AgentToolGroup[];
  instructions: string;
  /** sha256 (hex) текста файла. */
  hash: string;
}
export type ParsedAgent =
  | { status: 'valid'; agent: ParleyAgent }
  | { status: 'invalid'; stem: string | null; file: string; code: AgentFileCode };

/** Управляющие символы, разделители строк Unicode и знаки направления (U+202A–202E, U+2066–2069): имя в окне не должно перевернуться. */
const hasControl = (value: string): boolean => [...value].some(char => {
  const code = char.charCodeAt(0);
  return code <= 0x1f || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029
    || (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069);
});
const KEYS = ['name', 'description', 'tools'];

/** Имя файла без `.md`, если оно подходит под образец; иначе `null`. */
function fileStem(file: string): string | null {
  if (!file.endsWith('.md')) return null;
  const stem = file.slice(0, -3);
  return AGENT_FILE_STEM.test(stem) ? stem : null;
}
const isToolGroup = (value: unknown): value is AgentToolGroup =>
  typeof value === 'string' && (AGENT_TOOL_GROUPS as readonly string[]).includes(value);
/** Однострочная строка без управляющих символов, не пустая после обрезки пробелов. */
const label = (value: unknown, max: number): value is string =>
  typeof value === 'string' && !!value.trim() && value.length <= max && !hasControl(value);

export function parseAgentFile(file: string, text: string): ParsedAgent {
  const stem = fileStem(file);
  const fail = (code: AgentFileCode): ParsedAgent => ({ status: 'invalid', stem, file, code });
  if (stem === null) return fail('invalid-id');
  // Строка с одиночными суррогатами не переживает кодирование в UTF-8.
  if (Buffer.from(text).toString() !== text || text.includes('\0')) return fail('invalid-utf8');
  if (Buffer.byteLength(text) > AGENT_DOCUMENT_MAX_BYTES) return fail('file-too-large');
  const parsed = parseMarkdownFrontmatter(text);
  if (parsed.status === 'missing') return fail('missing-frontmatter');
  if (parsed.status === 'invalid') return fail('invalid-yaml');
  const data = parsed.data;
  if (!Object.keys(data).every(key => KEYS.includes(key))) return fail('invalid-schema');
  if (!label(data.name, AGENT_NAME_MAX) || !label(data.description, AGENT_DESCRIPTION_MAX)) return fail('invalid-schema');
  const rawTools = data.tools === undefined ? [] : data.tools;
  if (!Array.isArray(rawTools) || !rawTools.every(isToolGroup) || new Set(rawTools).size !== rawTools.length) return fail('invalid-schema');
  // Тело — всё после закрывающей черты заголовка, байт в байт.
  const closing = [...text.matchAll(/^---[ \t]*\r?$/gm)][text.charCodeAt(0) === 0xfeff ? 0 : 1];
  if (!closing || closing.index === undefined) return fail('invalid-yaml');
  const end = closing.index + closing[0].length;
  const instructions = text.slice(end + (text[end] === '\n' ? 1 : 0));
  if (!instructions.trim() || Buffer.byteLength(instructions) > AGENT_INSTRUCTIONS_MAX_BYTES) return fail('invalid-schema');
  return { status: 'valid', agent: {
    stem, id: `parley:${stem}`, name: data.name, description: data.description,
    tools: [...rawTools] as AgentToolGroup[], instructions,
    hash: createHash('sha256').update(text).digest('hex'),
  } };
}

/** Строка YAML в двойных кавычках: JSON-строка — корректный YAML; разделители строк Unicode экранируются отдельно. */
const quoted = (text: string): string => JSON.stringify(text).replace(/[\u0085\u2028\u2029]/g, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);

/** Файл агента: заголовок (YAML) и тело — инструкции как есть. */
export function agentFileText(input: Pick<ParleyAgent, 'name' | 'description' | 'tools' | 'instructions'>): string {
  const lines = ['---', `name: ${quoted(input.name)}`, `description: ${quoted(input.description)}`,
    `tools: [${input.tools.map(quoted).join(', ')}]`, '---'];
  return `${lines.join('\n')}\n${input.instructions}`;
}
