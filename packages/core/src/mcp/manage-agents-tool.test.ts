import { describe, expect, it, vi } from 'vitest';
import type { McpContext } from './context.js';
import { manageAgentsTool, MANAGE_AGENTS_TOOLS } from './manage-agents-tool.js';
import { ownToolAllowed } from '../work/own-session.js';
import { TOOLS } from './tools.js';

const vendors = async () => ({ providers: [{ id: 'claude' }] });
const context = (manage?: McpContext['manage']): McpContext => ({ projectPath: '/p', workId: 'w-1', sessionId: 's-01', ...(manage && { manage }) }) as McpContext;
const change = { apply: 'execute', do: 'delete', what: 'agent', id: 'a', seen: 'x', why: 'asked' };

describe('agents_list и agents_change', () => {
  it('список зовёт manage в единственном числе; у провайдеров — ещё и каталог', async () => {
    const manage = vi.fn(async () => ({ status: 'list' as const, items: [{ id: 'a' }] }));
    expect(await manageAgentsTool(context(manage), 'agents_list', { what: 'agents' }, vendors)).toEqual({ agents: [{ id: 'a' }] });
    expect(manage).toHaveBeenLastCalledWith({ do: 'list', what: 'agent' });
    expect(await manageAgentsTool(context(manage), 'agents_list', { what: 'vendors', id: 'v' }, vendors))
      .toEqual({ custom: [{ id: 'a' }], providers: [{ id: 'claude' }] });
    expect(manage).toHaveBeenLastCalledWith({ do: 'list', what: 'vendor', id: 'v' });
    await expect(manageAgentsTool(context(manage), 'agents_list', { what: 'keys' }, vendors)).rejects.toThrow('what must be');
  });

  it('ответ говорит одно из двух: выполнено с отменой или предложение с причиной', async () => {
    const applied = vi.fn(async () => ({ status: 'applied' as const, change: 'chg-1', id: 'a', seen: null, result: null }));
    expect(await manageAgentsTool(context(applied), 'agents_change', change, vendors))
      .toEqual({ message: 'done: chg-1; the human can undo it.', id: 'a' });
    expect(applied).toHaveBeenCalledWith(change);
    // Запуск отменить нельзя.
    expect(await manageAgentsTool(context(applied), 'agents_change', { ...change, do: 'run' }, vendors)).toMatchObject({ message: 'done: chg-1.' });
    const proposed = vi.fn(async () => ({ status: 'proposed' as const, change: 'chg-2', reason: 'full-access' as const, duplicate: false }));
    expect(await manageAgentsTool(context(proposed), 'agents_change', change, vendors))
      .toEqual({ message: 'proposal created: chg-2; nothing is changed yet, the human decides in Agents (it needs full access, which only the human gives).' });
  });

  it('без хоста отказывает; профиль own их не получает', async () => {
    await expect(manageAgentsTool(context(), 'agents_change', change, vendors)).rejects.toThrow('connection to the Parley host');
    for (const { name } of MANAGE_AGENTS_TOOLS) {
      expect(TOOLS.map((tool) => tool.name)).toContain(name);
      expect(ownToolAllowed(name)).toBe(false);
    }
  });
});
