import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js';
import type { AgentChannel } from '../work/mcp-config.js';

/** Спека «рецепт по просьбе сессии», 4.1: здесь только константа инструмента и вызов канала хоста; правила — на хосте. */
export const START_RECIPE_TOOL: Tool = {
  name: 'start_recipe',
  description: 'Start a Parley recipe in checklist, verified or autonomous mode: the host creates its sessions and a room you own and gives the lead your goal; the lead proposes a room plan and the human accepts it before work starts. A person\'s "Parley workflow", "pipeline" or "recipe" means this tool, not your CLI\'s Workflow tool or subagents (Parley does not show them). Find recipes with list_roles {recipes: ""}.',
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: {
    type: 'object',
    properties: {
      recipe: { type: 'string', minLength: 1, maxLength: 200, description: 'Recipe id from list_roles {recipes}.' },
      goal: { type: 'string', minLength: 1, maxLength: 4096, description: 'What the room must deliver; acceptance criteria if known.' },
      title: { type: 'string', minLength: 1, maxLength: 120 },
      provider: { type: 'string', minLength: 1, description: 'For rows the recipe leaves open; default: yours.' },
    },
    required: ['recipe', 'goal'],
    additionalProperties: false,
  },
};

export const RECIPE_START_UNAVAILABLE = 'Starting recipes requires an identified Parley session with a host connection. Restart this session from an updated Parley app.';
const NO_RESULT = "Parley's host did not return a start result. Call start_recipe again with the same recipe and goal: it continues without duplicates. Do not put these sessions in a room yourself.";
const WAIT_FOR_LEAD = "The lead proposes a room plan; the human accepts it before work starts. The lead's report reaches you as a letter: wait for it with wait_for(\"inbox\", 1500).";
const EXISTING = 'This recipe was already started with the same goal: this is that room; nothing new was created.';
const QUEUED = 'Some sessions are queued: this machine is at its agent limit or low on memory. They start by themselves when a slot frees.';
const HELD = 'Some sessions wait for the human (folder trust or project MCP servers); they start by themselves after that.';
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const error = (text: string): CallToolResult => ({ content: [{ type: 'text', text }], isError: true });
const text = (value: string) => ({ type: 'text' as const, text: value });
/** `queued` и `held` — словари «сессия → причина»; фраза нужна, только если в словаре есть хотя бы одна сессия. */
const present = (value: unknown): boolean => isRecord(value) && Object.keys(value).length > 0;

/** Запуск рецепта идёт в маршрут хоста по токену сессии; комнату, работу и допуск определяет хост. */
export async function startRecipe(agent: AgentChannel, args: Record<string, unknown>, signal: AbortSignal): Promise<CallToolResult> {
  let response: Response;
  try {
    response = await fetch(new URL('/agent/recipes', agent.url), {
      method: 'POST',
      headers: { Authorization: `Bearer ${agent.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(args),
      signal: AbortSignal.any([signal, AbortSignal.timeout(300_000)]),
      redirect: 'error',
    });
  } catch {
    return error(NO_RESULT);
  }
  if (response.status === 401) return error("Parley does not recognise this session's token. Restart this session from Parley.");
  if (response.status === 404) return error("Parley's host does not support start_recipe. Update Parley and restart this session.");
  if (response.status !== 200) return error(NO_RESULT);
  let body: unknown;
  try { body = await response.json(); } catch { return error(NO_RESULT); }
  if (isRecord(body) && body.ok === true && isRecord(body.result)) {
    const { result } = body;
    if (typeof result.roomId === 'string' && typeof result.leadSessionId === 'string') {
      return {
        content: [
          text(JSON.stringify(result)),
          text(WAIT_FOR_LEAD),
          ...(result.existing === true ? [text(EXISTING)] : []),
          ...(present(result.queued) ? [text(QUEUED)] : []),
          ...(present(result.held) ? [text(HELD)] : []),
        ],
      };
    }
  }
  if (isRecord(body) && body.ok === false && isRecord(body.error) && typeof body.error.code === 'string' && typeof body.error.message === 'string') {
    // Тексты отказов хоста уже начинаются с кода (спека, раздел 5): второй раз его не пишем.
    const { code, message } = body.error;
    return error(message.startsWith(`${code}: `) ? message : `${code}: ${message}`);
  }
  return error(NO_RESULT);
}
