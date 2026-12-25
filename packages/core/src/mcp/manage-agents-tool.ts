import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import type { McpContext } from './context.js';

/**
 * Инструменты «агент меняет Agents» (план агентов, этап 4, задача 4.2г). Чтение и запись — разные инструменты, чтобы список
 * не требовал разрешения на запись. Всё остальное — проверки формы, запреты и «выполнить или предложить» — решает хост
 * (`McpContext.manage`).
 */
export const MANAGE_AGENTS_TOOLS: Tool[] = [
  {
    name: 'agents_list', annotations: { readOnlyHint: true },
    description: 'List the human\'s Parley agents, schedules or vendors. seen is what agents_change needs to edit or delete; id gives the full text. Keys are never shown.',
    inputSchema: { type: 'object', additionalProperties: false, required: ['what'], properties: {
      what: { enum: ['agents', 'schedules', 'vendors'] }, id: { type: 'string' },
    } },
  },
  {
    name: 'agents_change', // Не «разрушающий»: всё, кроме запуска, человек отменяет в Agents.
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    description: 'Change the human\'s agents, schedules or vendors. apply "execute" only when the human asked for exactly this in their own message; for options and your own ideas use "propose".',
    inputSchema: { type: 'object', additionalProperties: false, required: ['apply', 'do', 'what', 'why'], properties: {
      apply: { enum: ['execute', 'propose'] },
      do: { enum: ['create', 'edit', 'delete', 'run', 'pause', 'resume'] },
      what: { enum: ['agent', 'schedule', 'vendor'] },
      // Для нового агента — имя файла; расписанию и провайдеру id даёт Parley.
      id: { type: 'string' }, seen: { type: 'string' }, why: { type: 'string' },
      fields: { type: 'object', description: 'agent: name, description, instructions, tools, mode, provider, model. schedule: agent, task, when, provider, model, name. vendor: label, baseUrl, auth, models.' },
    } },
  },
];

const WHAT = { agents: 'agent', schedules: 'schedule', vendors: 'vendor' } as const;
const REASONS = {
  asked: 'you asked for a proposal',
  'not-confirmed': 'Parley could not confirm that the human asked for this in this turn',
  'key-address': 'the saved key would go to another address',
  'full-access': 'it needs full access, which only the human gives',
} as const;
const UNAVAILABLE = 'Changing agents requires a connection to the Parley host.';

export async function manageAgentsTool(
  context: McpContext,
  name: string,
  args: Record<string, unknown>,
  /** Все провайдеры с моделями и готовностью — тот же ответ, что у `get_map {field: "providers"}`. */
  vendors: () => Promise<{ providers: unknown[]; note?: string }>,
): Promise<unknown> {
  if (context.manage === undefined) throw new Error(UNAVAILABLE);
  if (name === 'agents_list') {
    const { what, id } = args;
    if (typeof what !== 'string' || !Object.hasOwn(WHAT, what) || (id !== undefined && typeof id !== 'string')
      || Object.keys(args).some((key) => key !== 'what' && key !== 'id')) throw new Error('what must be agents, schedules or vendors; id is optional.');
    const answer = await context.manage({ do: 'list', what: WHAT[what as keyof typeof WHAT], ...(id === undefined ? {} : { id }) });
    if (answer.status !== 'list') throw new Error(UNAVAILABLE);
    if (what !== 'vendors') return { [what]: answer.items };
    // Свои записи с адресом (их можно менять) и все провайдеры — что на каком запускать.
    return { custom: answer.items, ...(await vendors()) };
  }
  // Форму проверяет хост: второй набор правил здесь разошёлся бы с ним.
  const answer = await context.manage(args as never);
  if (answer.status === 'proposed') {
    return { message: `${answer.duplicate ? 'already proposed' : 'proposal created'}: ${answer.change}; nothing is changed yet, the human decides in Agents (${REASONS[answer.reason]}).` };
  }
  if (answer.status !== 'applied') throw new Error(UNAVAILABLE);
  const undo = args['do'] === 'run' ? '' : '; the human can undo it';
  return {
    message: `done: ${answer.change}${undo}.`,
    ...(answer.id === null ? {} : { id: answer.id }),
    ...(answer.seen === null ? {} : { seen: answer.seen }),
    ...(answer.result === null ? {} : { result: answer.result }),
  };
}
