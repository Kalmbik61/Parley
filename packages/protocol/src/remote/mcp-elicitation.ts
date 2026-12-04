export const MCP_ELICITATION_CONSENT_PREFIX = 'mcp-elicitation-';
export const MCP_ELICITATION_MAX_FIELDS = 32;
export const MCP_ELICITATION_MAX_TEXT = 4096;

export type McpElicitationValue = string | number | boolean;
export type McpElicitationValues = Record<string, McpElicitationValue>;
export type McpElicitationField = {
  name: string;
  title?: string;
  description?: string;
  required: boolean;
} & (
  | { type: 'string'; min?: number; max?: number; default?: string }
  | { type: 'number' | 'integer'; min?: number; max?: number; default?: number }
  | { type: 'boolean'; default?: boolean }
  | { type: 'enum'; options: Array<{ value: string; label: string }>; default?: string }
);

export function isMcpElicitationFieldName(name: string): boolean {
  return name.length > 0 && name.length <= 200 && !Object.hasOwn(Object.prototype, name);
}

export function isMcpElicitationValues(input: unknown): input is McpElicitationValues {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return false;
  const entries = Object.entries(input);
  return entries.length <= MCP_ELICITATION_MAX_FIELDS && entries.every(([name, value]) =>
    isMcpElicitationFieldName(name) &&
    (typeof value === 'string' && value.length <= MCP_ELICITATION_MAX_TEXT ||
     typeof value === 'number' && Number.isFinite(value) || typeof value === 'boolean'));
}

export function matchesMcpElicitationFields(fields: readonly McpElicitationField[], values: McpElicitationValues): boolean {
  if (!isMcpElicitationValues(values) || Object.keys(values).some(name => !fields.some(field => field.name === name))) return false;
  return fields.every(field => {
    if (!Object.hasOwn(values, field.name)) return !field.required;
    const value = values[field.name];
    if (field.type === 'enum') return field.options.some(option => option.value === value);
    if (field.type === 'boolean') return typeof value === 'boolean';
    const size = field.type === 'string'
      ? typeof value === 'string' ? [...value].length : NaN
      : typeof value === 'number' && (field.type !== 'integer' || Number.isInteger(value)) ? value : NaN;
    return Number.isFinite(size) && size >= (field.min ?? -Infinity) && size <= (field.max ?? Infinity);
  });
}

/** На клиентах числовая строка остаётся редактируемой до отправки. */
export function mcpElicitationFormValues(fields: readonly McpElicitationField[], draft: McpElicitationValues): McpElicitationValues | null {
  const values = Object.fromEntries(fields.flatMap(field => {
    if (!Object.hasOwn(draft, field.name)) return [];
    const value = draft[field.name]!;
    if ((field.type === 'number' || field.type === 'integer') && typeof value === 'string') {
      const text = value.trim();
      if (text === '') return [];
      const numeric = /^[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[-+]?\d+)?$/i.test(text) ? Number(text) : NaN;
      return [[field.name, numeric]];
    }
    return [[field.name, value]];
  }));
  return matchesMcpElicitationFields(fields, values) ? values : null;
}

export function mcpElicitationDefaults(fields: readonly McpElicitationField[]): McpElicitationValues {
  return Object.fromEntries(fields.flatMap(field => field.default === undefined ? [] : [[field.name, field.default]]));
}
