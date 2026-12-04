import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ErrorCode, McpError, type CreateMessageRequest, type CreateMessageResult } from '@modelcontextprotocol/sdk/types.js';
import { findRunnerBinary, loadProviders, providerFamily, readSecret, type ProviderEntry } from '@parley/core';
import type { McpCallCard } from '@parley/protocol';
import type { Log } from '../log.js';
import { providerLaunchEnv } from '../sessions/provider-env.js';

const INPUT_LIMIT = 64 * 1024;
const OUTPUT_LIMIT = 128 * 1024;
const ANSWER_LIMIT = 64 * 1024;

type SamplingParams = CreateMessageRequest['params'];
type SamplingDetails = NonNullable<McpCallCard['sampling']>;
export type McpSamplingHandler = (params: SamplingParams, signal: AbortSignal) => Promise<CreateMessageResult>;

/** SDK не сообщает id исходящего запроса для sampling. Не выбираем произвольную сессию из пула. */
export class McpSamplingScope {
  private readonly active = new Set<{ signal: AbortSignal; handler: McpSamplingHandler }>();
  private busy = false;

  async during<T>(signal: AbortSignal, handler: McpSamplingHandler, send: () => Promise<T>): Promise<T> {
    const ended = new AbortController();
    const call = { signal: AbortSignal.any([signal, ended.signal]), handler };
    this.active.add(call);
    try {
      return await send();
    } finally {
      this.active.delete(call);
      ended.abort();
    }
  }

  async handle(params: SamplingParams, incoming: AbortSignal): Promise<CreateMessageResult> {
    const [call] = this.active;
    if (call === undefined || this.active.size !== 1 || this.busy) {
      throw new McpError(ErrorCode.InvalidRequest, 'MCP sampling requires one unambiguous active call.');
    }
    const signal = AbortSignal.any([incoming, call.signal]);
    this.busy = true;
    try {
      signal.throwIfAborted();
      return await call.handler(params, signal);
    } catch (cause) {
      if (signal.aborted) throw new McpError(ErrorCode.InternalError, 'MCP sampling was cancelled or timed out.');
      throw cause;
    } finally {
      this.busy = false;
    }
  }
}

export function samplingDetails(provider: string, params: SamplingParams): SamplingDetails {
  if (params.tools !== undefined || params.toolChoice !== undefined || params.task !== undefined) {
    throw new McpError(ErrorCode.InvalidParams, 'MCP sampling does not support tools or tasks.');
  }
  if (!Number.isSafeInteger(params.maxTokens) || params.maxTokens < 1) {
    throw new McpError(ErrorCode.InvalidParams, 'MCP sampling maxTokens must be a positive integer.');
  }
  // Не обрезаем карточку: человек видит весь текст, который получит провайдер.
  let size = Buffer.byteLength(params.systemPrompt ?? '');
  const tooLarge = () => new McpError(ErrorCode.InvalidParams, 'MCP sampling request exceeds the input limit.');
  const messages: SamplingDetails['messages'] = [];
  for (const message of params.messages) {
    size += 32;
    const blocks = Array.isArray(message.content) ? message.content : [message.content];
    const texts: string[] = [];
    for (const block of blocks) {
      if (block.type !== 'text') throw new McpError(ErrorCode.InvalidParams, 'MCP sampling only supports text content.');
      size += Buffer.byteLength(block.text) + 1;
      if (size > INPUT_LIMIT) throw tooLarge();
      texts.push(block.text);
    }
    messages.push({ role: message.role, text: texts.join('\n') });
  }
  const details: SamplingDetails = {
    provider, messages, maxTokens: params.maxTokens,
    ...(params.systemPrompt === undefined ? {} : { systemPrompt: params.systemPrompt }),
  };
  if (size > INPUT_LIMIT || Buffer.byteLength(JSON.stringify(details)) > INPUT_LIMIT) throw tooLarge();
  return details;
}

export async function samplingProvider(id: string, log: Log): Promise<ProviderEntry> {
  const providers = await loadProviders().catch(() => {
    throw new Error('Could not load MCP sampling provider configuration.');
  });
  const entry = Object.hasOwn(providers, id) ? providers[id] : undefined;
  // Codex exec пока не даёт гарантированно выключить все встроенные инструменты.
  if (id === 'codex' || (entry !== undefined && providerFamily(entry) === 'codex')) {
    const message = 'MCP sampling provider does not support a tool-free mode.';
    log.warn(message, { provider: id });
    throw new McpError(ErrorCode.InvalidRequest, message);
  }
  if (entry === undefined || providerFamily(entry) !== 'claude' || entry.runner.command !== 'claude') {
    throw new Error('The configured MCP sampling provider is unavailable.');
  }
  return entry;
}

function collect(binary: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, input: string, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    // stderr и причины spawn/parse наружу не отдаём: CLI может повторять пользовательский текст.
    const group = process.platform !== 'win32';
    const child = spawn(binary, args, { cwd, env, detached: group, stdio: ['pipe', 'pipe', 'ignore'] });
    const chunks: Buffer[] = [];
    let bytes = 0;
    let failure: Error | undefined;
    const stop = (error: Error) => {
      if (failure !== undefined) return;
      failure = error;
      if (child.pid === undefined) return;
      try {
        if (group) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch {
        // Процесс мог уже завершиться; close всё равно освободит временный каталог.
      }
    };
    const abort = () => stop(new Error('MCP sampling provider was cancelled.'));
    signal.addEventListener('abort', abort, { once: true });
    child.once('error', () => stop(new Error('Could not start MCP sampling provider.')));
    child.stdout.on('data', (chunk: Buffer) => {
      if (failure !== undefined) return;
      bytes += chunk.length;
      if (bytes > OUTPUT_LIMIT) stop(new Error('MCP sampling provider exceeded the output limit.'));
      else chunks.push(chunk);
    });
    child.stdin.on('error', () => stop(new Error('Could not write to MCP sampling provider.')));
    child.once('close', (code) => {
      signal.removeEventListener('abort', abort);
      if (failure !== undefined) reject(failure);
      else if (code !== 0) reject(new Error('MCP sampling provider failed.'));
      else resolve(Buffer.concat(chunks, bytes).toString('utf8'));
    });
    child.stdin.end(input);
  });
}

function parseAnswer(raw: string): CreateMessageResult {
  try {
    const output = JSON.parse(raw);
    const model = Object.keys(output.modelUsage ?? {})[0];
    if (output.type === 'result' && output.subtype === 'success' && output.is_error === false &&
        typeof output.result === 'string' && Buffer.byteLength(output.result) <= ANSWER_LIMIT &&
        model !== undefined && /^[a-z0-9][a-z0-9._:/\[\]-]{0,127}$/i.test(model)) {
      return { role: 'assistant', content: { type: 'text', text: output.result }, model };
    }
  } catch {
    // JSON.parse может включить часть результата в ошибку.
  }
  throw new Error('MCP sampling provider returned no bounded text result with a model name.');
}

export async function sample(
  entry: ProviderEntry, details: SamplingDetails, params: SamplingParams, signal: AbortSignal, log: Log,
): Promise<CreateMessageResult> {
  const hints = params.modelPreferences?.hints ?? [];
  const model = hints.find(({ name }) =>
    name !== undefined && /^[a-z0-9][a-z0-9._:\[\]-]{0,127}$/i.test(name) &&
    entry.models?.some(({ id }) => id === name),
  )?.name;
  const dropped = [
    ...(hints.some(({ name }) => name === undefined || name !== model) ? ['modelPreferences.hints'] : []),
    ...(params.temperature === undefined ? [] : ['temperature']),
    ...(params.stopSequences === undefined ? [] : ['stopSequences']),
  ];
  if (dropped.length > 0) log.info('MCP sampling provider ignored unsupported parameters', { provider: entry.id, fields: dropped });

  let env: NodeJS.ProcessEnv;
  let binary: string;
  try {
    const secret = entry.runner.secret === undefined ? null : await readSecret(entry.runner.secret);
    env = providerLaunchEnv(entry, process.env, entry.runner.env ?? {}, secret);
    binary = await findRunnerBinary(entry.runner.command, env);
  } catch {
    throw new Error('Could not resolve MCP sampling provider.');
  }
  signal.throwIfAborted();
  // Cwd остаётся пустым. Системный промпт не попадает в argv или журнал.
  const temp = await mkdtemp(join(tmpdir(), 'parley-mcp-sampling-'));
  try {
    const cwd = join(temp, 'cwd');
    await mkdir(cwd, { mode: 0o700 });
    const systemFile = join(temp, 'system.txt');
    await writeFile(systemFile, details.systemPrompt ?? 'Respond to the supplied conversation.', { mode: 0o600 });
    const args = [
      '-p', '--safe-mode', '--no-chrome', '--tools', '', '--disable-slash-commands', '--strict-mcp-config',
      '--mcp-config', '{"mcpServers":{}}', '--permission-mode', 'dontAsk', '--max-turns', '1',
      '--settings', '{"disableAllHooks":true,"disableClaudeAiConnectors":true,"autoMemoryEnabled":false}',
      '--no-session-persistence', '--system-prompt-snapshot', 'off', '--output-format', 'json',
      '--system-prompt-file', systemFile,
    ];
    const cliModel = model ?? entry.runner.settingsModel;
    if (cliModel !== undefined) args.push('--model', cliModel);
    const input = 'Continue this conversation as the assistant.\n' + JSON.stringify(details.messages);
    const raw = await collect(binary, args, cwd, {
      ...env,
      CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(details.maxTokens),
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      CLAUDE_CODE_ENABLE_TELEMETRY: '0',
      OTEL_LOG_USER_PROMPTS: '0',
      OTEL_LOG_TOOL_DETAILS: '0',
    }, input, signal);
    signal.throwIfAborted();
    return parseAnswer(raw);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
