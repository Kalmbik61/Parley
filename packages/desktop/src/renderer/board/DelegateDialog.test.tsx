import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentMode, AgentSummary, BacklogSnapshot, Result } from '@parley/protocol';
import { S } from '../../shared/strings.js';
import { useWorksStore } from '../store/works.js';
import { makeSession, makeWork } from '../test-utils/work-fixtures.js';
import { BoardCardView } from './BoardCardView.js';
import { DelegateDialog, providersFor } from './DelegateDialog.js';
import type { BacklogRow, BoardCard, BoardProject } from './board-model.js';
import { useDispatchStore } from './dispatch-store.js';

const order: string[] = [];
const actions = vi.hoisted(() => ({ ensureId: vi.fn(), moveCard: vi.fn(), returnCard: vi.fn() }));
vi.mock('./board-actions.js', () => actions);
vi.mock('sonner', () => ({ toast: vi.fn() }));

const role = (id: string, name: string, source: string, provider = 'claude'): unknown => ({ id, name, description: '', source, provider, model: null, effort: null, readOnly: false });
const agent = (stem: string, name: string, mode: AgentMode, provider?: string): AgentSummary => ({
  stem, id: `parley:${stem}`, name, mode, provider, color: 'teal', description: '', tools: [], hash: '',
});
const recipes = (list: Array<[string, string, string[]]>): unknown => ({
  partial: false, diagnostics: [],
  entries: list.map(([id, name, statuses]) => ({
    status: 'valid',
    recipe: { id, source: 'builtin', name, description: '', mode: 'free', playbook: '', agents: [] },
    agents: statuses.map((status, index) => ({ choice: { role: index === 0 ? 'builtin:planner' : 'builtin:executor', worktree: false, lead: index === 0 }, status, resolved: null })),
  })),
});
const bridge = { call: vi.fn(), on: vi.fn<(event: string, listener: () => void) => () => void>(() => () => {}) };
const answers: Record<string, unknown> = {};
const card = (inbox = false, projectPath = '/p', patch: Partial<BacklogRow> = {}): BoardCard => {
  const item: BacklogRow = { id: 'b-001', title: 'Task', details: '', checked: false, section: null, ...patch };
  const snapshot = { projectPath, sharedProjectPath: projectPath, version: 'v1', items: [item] } as unknown as BacklogSnapshot;
  const project: BoardProject = { key: projectPath, projectPath, paths: [projectPath], title: 'p', inbox, snapshot, live: true };
  return { project, item, state: 'backlog', index: 0 };
};

beforeEach(() => {
  order.length = 0;
  useWorksStore.setState({ entries: [makeWork('w-01', { projectPath: '/p', sessions: [makeSession('s-01', 'S')] })] });
  useDispatchStore.setState({ supported: true, rows: new Map() });
  Object.assign(answers, {
    'providers.list': { providers: [{ id: 'claude', label: 'Claude', available: true }, { id: 'codex', label: 'Codex', available: true }, { id: 'qwen', label: 'Qwen', available: false }] },
    'roles.list': { roles: [role('builtin:executor', 'Executor', 'builtin'), role('parley:my-role', 'My role', 'parley'), role('codex:fixer', 'Fixer', 'codex', 'codex')], diagnostics: [], partial: false },
    'agents.list': { dir: '/agents', agents: [], invalid: [], modesReady: ['reads', 'session'] },
    'worktrees.available': { available: true },
    'recipes.list': recipes([['builtin:review', 'Review', ['ready', 'ready']], ['builtin:plan-build', 'Plan, build, review', ['ready', 'role-missing']]]),
  });
  actions.ensureId.mockReset();
  actions.ensureId.mockImplementation(async () => { order.push('ensureId'); return { id: 'b-001', version: 'v1' }; });
  bridge.call.mockReset();
  bridge.call.mockImplementation(async (method: string, params: unknown) => {
    if (method === 'board.dispatch.delegate') { order.push('delegate'); return { id: 'bd1', cardProjectPath: '/p' }; }
    if (method === 'board.dispatch.list') return [];
    void params;
    return answers[method];
  });
});
afterEach(cleanup);

const open = async (value: BoardCard = card(), onClose = vi.fn()): Promise<ReturnType<typeof vi.fn>> => {
  await act(async () => { render(<DelegateDialog bridge={bridge} card={value} open onClose={onClose} />); });
  return onClose;
};
const go = async (): Promise<void> => { await act(async () => { fireEvent.click(document.querySelector('[data-card-action="delegate-go"]')!); }); };
const delegateCall = (): unknown[] | undefined => bridge.call.mock.calls.find(call => call[0] === 'board.dispatch.delegate');

describe('DelegateDialog', () => {
  it('«Delegate» зовёт ensureId, затем delegate с путём карточки и путём работы; модели нет', async () => {
    const onClose = await open();
    expect(screen.getByText(S.board.dispatch.delegateNote)).toBeTruthy();
    await go();
    expect(order).toEqual(['ensureId', 'delegate']);
    expect(delegateCall()?.[1]).toEqual({ projectPath: '/p', workProjectPath: '/p', cardId: 'b-001', workId: 'w-01',
      target: { kind: 'role', role: 'builtin:executor' }, provider: 'claude', model: null, worktree: false });
    expect(onClose).toHaveBeenCalled();
  });

  it('работа под путём worktree — путь работы её, путь карточки — основной', async () => {
    useWorksStore.setState({ entries: [makeWork('w-02', { projectPath: '/p/wt', sessions: [makeSession('s-01', 'S')] })] });
    const value = card();
    value.project.paths = ['/p', '/p/wt'];
    await open(value);
    await go();
    expect(delegateCall()?.[1]).toMatchObject({ projectPath: '/p', workProjectPath: '/p/wt', workId: 'w-02' });
  });

  const customAgents = (): void => {
    answers['agents.list'] = {
      dir: '/agents', invalid: [], modesReady: ['reads', 'session'],
      agents: [agent('my-role', 'Build Helper', 'session', 'qwen'), agent('reader', 'Reader', 'reads'), agent('isolated', 'Isolated', 'own')],
    };
    const ok = { ok: true } as const;
    answers['providers.list'] = { providers: [
      { id: 'claude', label: 'Claude', available: true, agentModes: { reads: ok, session: ok, own: ok } },
      { id: 'codex', label: 'Codex', available: true, agentModes: { reads: ok, session: { ok: false, reason: 'Instructions unavailable' }, own: ok } },
      { id: 'qwen', label: 'Qwen', available: true, agentModes: { reads: { ok: false, reason: 'Reads unsupported' }, session: ok, own: ok } },
    ] } satisfies Result<'providers.list'>;
  };

  it('свои агенты выше Roles, с аватаром и режимом; reads и неготовые режимы скрыты', async () => {
    customAgents();
    answers['roles.list'] = { roles: [role('builtin:executor', 'Executor', 'builtin'), role('parley:my-role', 'My role', 'parley'),
      role('parley:reader', 'Reader', 'parley')], diagnostics: [], partial: false };
    await open();
    const agents = screen.getByRole('group', { name: 'Your agents' });
    const roles = document.querySelector<HTMLSelectElement>('[data-delegate-field="role"]')!;
    expect(agents.compareDocumentPosition(roles) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByRole('button', { name: /Build Helper/ }).textContent).toContain(S.parleyAgents.modes.session);
    expect(agents.querySelector('[aria-hidden="true"]')?.textContent).toBe('BH');
    expect(screen.queryByText('Reader')).toBeNull();
    expect(screen.queryByText('Isolated')).toBeNull();
    expect([...roles.options].map(option => option.value)).toEqual(['builtin:executor']);
    expect(screen.getByText('Reads-and-reports agents run from the Agents tab')).toBeTruthy();
  });

  it('session-агент выбирает Qwen, показывает причины для остальных и уходит как роль parley', async () => {
    customAgents();
    await open();
    fireEvent.click(screen.getByRole('button', { name: /Build Helper/ }));
    const provider = document.querySelector<HTMLSelectElement>('[data-delegate-field="provider"]')!;
    expect([...provider.options].map(option => option.value)).toEqual(['claude', 'qwen']);
    expect(provider.value).toBe('qwen');
    expect(screen.getByText(/Codex.*Instructions unavailable/)).toBeTruthy();
    expect(screen.queryByText(/Reads unsupported/)).toBeNull();
    fireEvent.click(document.querySelector('[data-delegate-field="worktree"]')!);
    await go();
    expect(delegateCall()?.[1]).toMatchObject({ target: { kind: 'role', role: 'parley:my-role' }, provider: 'qwen', worktree: true });
  });

  it('own (11.5): агент own в Your agents, когда режим готов; вместо флажка worktree — строка о копии, worktree: false', async () => {
    customAgents();
    answers['agents.list'] = { ...(answers['agents.list'] as object), modesReady: ['reads', 'session', 'own'] };
    const ok = { ok: true } as const;
    answers['providers.list'] = { providers: [
      { id: 'claude', label: 'Claude', available: true, agentModes: { reads: ok, session: ok, own: ok } },
      { id: 'qwen', label: 'Qwen', available: true, agentModes: { reads: ok, session: ok, own: { ok: false, reason: 'Qwen cannot work on its own.' } } },
    ] } satisfies Result<'providers.list'>;
    await open();
    expect(document.querySelector('[data-delegate-field="worktree"]')).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Isolated/ }));
    expect(screen.getByRole('button', { name: /Isolated/ }).textContent).toContain(S.parleyAgents.modes.own);
    expect(document.querySelector('[data-delegate-field="worktree"]')).toBeNull();
    expect(screen.getByText(S.board.dispatch.ownCopy)).toBeTruthy();
    const provider = document.querySelector<HTMLSelectElement>('[data-delegate-field="provider"]')!;
    expect([...provider.options].map(option => option.value)).toEqual(['claude']);
    expect(screen.getByText('Qwen: Qwen cannot work on its own.')).toBeTruthy();
    await go();
    expect(delegateCall()?.[1]).toMatchObject({ target: { kind: 'role', role: 'parley:isolated' }, provider: 'claude', worktree: false });
  });

  it('own (12.10): конец проверки песочницы обновляет открытую форму; у Kimi — строка об одном ходе', async () => {
    customAgents();
    answers['agents.list'] = { ...(answers['agents.list'] as object), modesReady: ['reads', 'session', 'own'] };
    const ok = { ok: true } as const;
    const kimi = (own: object) => ({ providers: [{ id: 'kimi', label: 'Kimi', available: true, agentModes: { reads: ok, session: ok, own } }] });
    answers['providers.list'] = kimi({ ok: false, reason: 'Parley is still checking its sandbox.' });
    bridge.on.mockClear();
    await open();
    fireEvent.click(screen.getByRole('button', { name: /Isolated/ }));
    expect(screen.getByText('Kimi: Parley is still checking its sandbox.')).toBeTruthy();
    expect(screen.queryByText(S.board.dispatch.ownOneTurn)).toBeNull();
    answers['providers.list'] = kimi(ok);
    const listener = bridge.on.mock.calls.find(([event]) => event === 'providers.changed')![1];
    await act(async () => { listener(); });
    expect(screen.queryByText('Kimi: Parley is still checking its sandbox.')).toBeNull();
    expect(screen.getByText(S.board.dispatch.ownOneTurn)).toBeTruthy();
    expect((document.querySelector('[data-card-action="delegate-go"]') as HTMLButtonElement).disabled).toBe(false);
  });

  it('own (11.5): без допущенного провайдера Delegate выключен, причины хоста видны', async () => {
    customAgents();
    answers['agents.list'] = { ...(answers['agents.list'] as object), modesReady: ['reads', 'session', 'own'] };
    const ok = { ok: true } as const;
    answers['providers.list'] = { providers: [
      { id: 'claude', label: 'Claude', available: true, agentModes: { reads: ok, session: ok, own: { ok: false, reason: 'Update Claude Code to 2.1.345 or newer.' } } },
    ] } satisfies Result<'providers.list'>;
    await open();
    fireEvent.click(screen.getByRole('button', { name: /Isolated/ }));
    expect(screen.getByText('Claude: Update Claude Code to 2.1.345 or newer.')).toBeTruthy();
    expect((document.querySelector('[data-card-action="delegate-go"]') as HTMLButtonElement).disabled).toBe(true);
    await go();
    expect(delegateCall()).toBeUndefined();
  });

  it('без провайдера с agentModes для агента запуск выключен; выбор роли возвращает обычных провайдеров', async () => {
    customAgents();
    answers['providers.list'] = { providers: [{ id: 'claude', label: 'Claude', available: true }] };
    await open();
    fireEvent.click(screen.getByRole('button', { name: /Build Helper/ }));
    expect(screen.getByText(S.board.dispatch.noProvider)).toBeTruthy();
    expect(screen.getByText(/Claude.*Mode availability is unknown/)).toBeTruthy();
    await go();
    expect(delegateCall()).toBeUndefined();
    fireEvent.change(document.querySelector('[data-delegate-field="role"]')!, { target: { value: 'builtin:executor' } });
    await go();
    expect(delegateCall()?.[1]).toMatchObject({ target: { kind: 'role', role: 'builtin:executor' }, provider: 'claude' });
  });

  it('не git-проект — флажка worktree нет', async () => {
    answers['worktrees.available'] = { available: false };
    await open();
    expect(document.querySelector('[data-delegate-field="worktree"]')).toBeNull();
  });

  it('роль Codex предлагает только свой провайдер; недоступные провайдеры не предлагаются', async () => {
    await open();
    const options = (): string[] => [...document.querySelectorAll('[data-delegate-field="provider"] option')].map(el => el.textContent ?? '');
    expect(options()).toEqual(['Claude', 'Codex']);
    fireEvent.change(document.querySelector('[data-delegate-field="role"]')!, { target: { value: 'codex:fixer' } });
    expect(options()).toEqual(['Codex']);
    await go();
    expect(delegateCall()?.[1]).toMatchObject({ provider: 'codex', target: { role: 'codex:fixer' } });
  });

  it('нет провайдера — подсказка и кнопка выключена', async () => {
    answers['providers.list'] = { providers: [{ id: 'claude', label: 'Claude', available: false }] };
    await open();
    expect(screen.getByText(S.board.dispatch.noProvider)).toBeTruthy();
    expect(document.querySelector('[data-card-action="delegate-go"]')!.hasAttribute('disabled')).toBe(true);
  });

  it('конфликт — тост и перечитывание, окно остаётся', async () => {
    const { toast } = await import('sonner');
    bridge.call.mockImplementation(async (method: string) => {
      if (method === 'board.dispatch.delegate') throw Object.assign(new Error('x'), { code: 'conflict' });
      return answers[method];
    });
    const onClose = await open();
    await go();
    expect(onClose).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalled();
  });

  it('providersFor: переносимая роль — любой доступный', () => {
    expect(providersFor({ source: 'builtin', provider: 'claude' }, [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }])).toHaveLength(2);
  });
});

describe('DelegateDialog · рецепт', () => {
  const pick = async (id: string): Promise<void> => {
    await act(async () => { fireEvent.click(document.querySelector('[data-delegate-mode="recipe"]')!); });
    fireEvent.change(document.querySelector('[data-delegate-field="recipe"]')!, { target: { value: id } });
  };

  it('рецепт уходит как { kind: recipe, recipeId } с обоими путями; строка про free и discussion видна', async () => {
    const onClose = await open();
    await pick('builtin:review');
    expect(screen.getByText('The board can start any recipe, including free and discussion rooms: your Delegate is the Go.')).toBeTruthy();
    expect(document.querySelectorAll('[data-delegate-recipe-agents] li')).toHaveLength(2);
    await go();
    expect(order).toEqual(['ensureId', 'delegate']);
    expect(delegateCall()?.[1]).toEqual({ projectPath: '/p', workProjectPath: '/p', cardId: 'b-001', workId: 'w-01',
      target: { kind: 'recipe', recipeId: 'builtin:review' }, provider: 'claude', model: null, worktree: false });
    expect(onClose).toHaveBeenCalled();
  });

  it('рецепт с неготовой ролью недоступен: подсказка с ролью, кнопка выключена', async () => {
    await open();
    await pick('builtin:plan-build');
    expect(document.querySelector('[data-agent-status="role-missing"]')!.textContent).toContain('Role not found: builtin:executor');
    expect(screen.getByText(S.board.dispatch.recipeUnavailable)).toBeTruthy();
    expect(document.querySelector('[data-card-action="delegate-go"]')!.hasAttribute('disabled')).toBe(true);
  });

  it('в режиме рецепта чекбокса Own worktree нет и уходит worktree: false; в режиме роли он возвращается со своим значением', async () => {
    await open();
    fireEvent.click(document.querySelector('[data-delegate-field="worktree"]')!);
    await act(async () => { fireEvent.click(document.querySelector('[data-delegate-mode="recipe"]')!); });
    expect(document.querySelector('[data-delegate-field="worktree"]')).toBeNull();
    fireEvent.change(document.querySelector('[data-delegate-field="recipe"]')!, { target: { value: 'builtin:review' } });
    await go();
    expect(delegateCall()?.[1]).toMatchObject({ target: { kind: 'recipe', recipeId: 'builtin:review' }, worktree: false });
    await act(async () => { fireEvent.click(document.querySelector('[data-delegate-mode="role"]')!); });
    expect(document.querySelector('[data-delegate-field="worktree"]')?.getAttribute('data-state')).toBe('checked');
  });

  it('рецепт не выбран — кнопка выключена; без recipes.list переключателя нет, форма как для роли', async () => {
    await open();
    await act(async () => { fireEvent.click(document.querySelector('[data-delegate-mode="recipe"]')!); });
    expect(document.querySelector('[data-card-action="delegate-go"]')!.hasAttribute('disabled')).toBe(true);
    cleanup();
    answers['recipes.list'] = undefined;
    await open();
    expect(document.querySelector('[data-delegate-mode]')).toBeNull();
    await go();
    expect(delegateCall()?.[1]).toMatchObject({ target: { kind: 'role', role: 'builtin:executor' } });
  });
});

describe('кнопка «Delegate…» на карточке', () => {
  const view = (value: BoardCard): void => { render(<ul><BoardCardView bridge={bridge} card={value} target={null} onOpen={vi.fn()} /></ul>); };
  it('без флага её нет; с флагом — рядом с «Send to…»', () => {
    useDispatchStore.setState({ supported: false });
    view(card());
    expect(document.querySelector('[data-card-action="delegate"]')).toBeNull();
    cleanup();
    useDispatchStore.setState({ supported: true });
    view(card());
    expect(document.querySelector('[data-card-action="delegate"]')).not.toBeNull();
    expect(document.querySelector('[data-card-action="send-to"]')).not.toBeNull();
  });
  it('«Входящие» — выключена с подсказкой', () => {
    view(card(true));
    const button = document.querySelector('[data-card-action="delegate"]')!;
    expect(button.hasAttribute('disabled')).toBe(true);
    expect(button.getAttribute('title')).toBe(S.board.dispatch.delegateInbox);
  });
  it('у карточки с живой записью кнопки нет', () => {
    useDispatchStore.setState({ rows: new Map([['/p', [{ id: 'bd1', cardId: 'b-001', state: 'waiting', cardProjectPath: '/p', workProjectPath: '/p', workId: 'w-01', trigger: 'delegate',
      target: { kind: 'role', role: 'builtin:executor' }, provider: 'claude', startAt: new Date(Date.now() + 60_000).toISOString(), createdAt: '', updatedAt: '', attempts: 0, reason: null, detail: '', label: null, runRef: null } as never]]]) });
    view(card());
    expect(document.querySelector('[data-card-action="delegate"]')).toBeNull();
  });
  it('нажатие открывает форму', async () => {
    view(card());
    await act(async () => { fireEvent.click(document.querySelector('[data-card-action="delegate"]')!); });
    expect(screen.getByText(S.board.dispatch.delegateTitle)).toBeTruthy();
  });
});

describe('DelegateDialog: модель', () => {
  it('по умолчанию модель агента с названием; свой id уходит в delegate', async () => {
    answers['agents.list'] = { dir: '/agents', invalid: [], modesReady: ['reads', 'session'], agents: [{ ...agent('my-role', 'Build Helper', 'session', 'claude'), model: 'opus' }] };
    answers['providers.list'] = { providers: [{ id: 'claude', label: 'Claude', available: true, takesModel: true, models: [{ id: 'opus', label: 'Opus' }],
      agentModes: { reads: { ok: true }, session: { ok: true }, own: { ok: true } } }] };
    await open();
    fireEvent.click(screen.getByRole('button', { name: /Build Helper/ }));
    const model = screen.getByLabelText(S.parleyAgents.runs.form.model) as HTMLInputElement;
    expect(model.placeholder).toBe(S.parleyAgents.runs.form.modelAsAgent('Opus'));
    fireEvent.change(model, { target: { value: 'my-own-model' } });
    await go();
    expect(delegateCall()?.[1]).toMatchObject({ provider: 'claude', model: 'my-own-model' });
  });
});
