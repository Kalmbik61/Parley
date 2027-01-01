import { useHostStore } from '../store/host.js';
import { useProvidersStore } from '../store/providers.js';
import { refKey } from '@parley/protocol';
import { setAppLocale } from '../../shared/app-locale.js';
import { S } from '../../shared/strings.js';
// packages/desktop/src/renderer/chat/ChatToolbar.test.tsx
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EMPTY_HISTORY } from '../layout/history.js';
import { useLayoutStore } from '../layout/store.js';
import { emptyLayout, openTab } from '../layout/tree.js';
import { useActivityStore } from '../store/activity.js';
import { useWorksStore } from '../store/works.js';
import { BRANCH_COLOR_CLASS, branchColors } from '../lib/branch-colors.js';
import { makeActivity, makeNeed, makeSession, makeSwarm, makeSwarmMember, makeWork } from '../test-utils/work-fixtures.js';
import { ChatToolbar } from './ChatToolbar.js';
import { terminalStatusLabel } from '../lib/terminal-status-label.js';

const applyFocusTarget = vi.hoisted(() => vi.fn());
vi.mock('../attention/focus-target.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../attention/focus-target.js')>()), applyFocusTarget }));

afterEach(() => {
  cleanup();
  useHostStore.setState({ status: { state: 'connecting' } });
  useProvidersStore.setState({ providers: [], loaded: false });
  useWorksStore.setState({ entries: [], branches: {}, loading: true, error: null });
  useLayoutStore.setState({ activeWorkKey: null, layouts: {}, hydrated: {}, pending: {}, history: EMPTY_HISTORY, mru: {}, navigating: false });
});

describe('ChatToolbar — кнопка микрофона вида Terminal (спека 3.2)', () => {
  it('micTargetId — кнопка микрофона в тулбаре; без него — нет', () => {
    const { rerender } = render(<ChatToolbar workKey="k" tabId="t" view="terminal" available provider="claude" micTargetId="terminal:x" />);
    expect(screen.getByTestId('mic').dataset.target).toBe('terminal:x');
    rerender(<ChatToolbar workKey="k" tabId="t" view="terminal" available provider="claude" />);
    expect(screen.queryByTestId('mic')).toBeNull();
  });
});

describe('ChatToolbar — кнопка «Browser» панели браузера сессии (этап B2, спека браузера 4.11)', () => {
  const KEY = '/tmp/proj w-01';

  function setUp(): void {
    useWorksStore.setState({ entries: [makeWork('w-01', { projectPath: '/tmp/proj', sessions: [makeSession('s-01', 'lead')] })], branches: {}, loading: false, error: null });
    const layout = openTab(emptyLayout(), { kind: 'terminal', id: 'terminal:s-01', sessionId: 's-01' }, 'active');
    useLayoutStore.setState({ activeWorkKey: KEY, layouts: { [KEY]: layout }, hydrated: { [KEY]: true }, pending: {}, history: EMPTY_HISTORY, mru: {}, navigating: false });
  }

  it('есть в обоих видах; нажата, пока панель открыта; нажатие открывает и прячет панель этой сессии', () => {
    setUp();
    const { rerender } = render(<ChatToolbar workKey={KEY} tabId="terminal:s-01" view="chat" available provider="claude" />);
    const button = screen.getByRole('button', { name: 'Browser' });
    expect(button.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(button);
    expect(useLayoutStore.getState().layouts[KEY]?.panels?.['session:s-01']).toMatchObject({ open: true, pages: [{ url: '' }] });
    expect(screen.getByRole('button', { name: 'Browser' }).getAttribute('aria-pressed')).toBe('true');
    rerender(<ChatToolbar workKey={KEY} tabId="terminal:s-01" view="terminal" available provider="claude" micTargetId="terminal:x" />);
    expect(screen.getByRole('button', { name: 'Browser' }).getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'Browser' }));
    expect(useLayoutStore.getState().layouts[KEY]?.panels?.['session:s-01']?.open).toBe(false);
  });

  it('значок плана есть в обоих видах, левее кнопки браузера', () => {
    setUp();
    const { rerender } = render(<ChatToolbar workKey={KEY} tabId="terminal:s-01" view="chat" available provider="claude" />);
    for (const view of ['chat', 'terminal'] as const) {
      rerender(<ChatToolbar workKey={KEY} tabId="terminal:s-01" view={view} available provider="claude" />);
      const plan = screen.getByTestId('plan-panel-toggle');
      expect(plan.compareDocumentPosition(screen.getByRole('button', { name: 'Browser' }))).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    }
  });

  it('вкладки сессии нет в раскладке — кнопки нет: панели не у кого быть', () => {
    render(<ChatToolbar workKey="k" tabId="t" view="chat" available provider="claude" />);
    expect(screen.queryByRole('button', { name: 'Browser' })).toBeNull();
  });
});

describe('ChatToolbar — где человек: тег и ярлык сессии по центру', () => {
  const KEY = '/tmp/proj w-01';

  function setUp(label: string): void {
    useWorksStore.setState({ entries: [makeWork('w-01', { projectPath: '/tmp/proj', sessions: [makeSession('s-38', label)] })], branches: {}, loading: false, error: null });
    const layout = openTab(emptyLayout(), { kind: 'terminal', id: 'terminal:s-38', sessionId: 's-38' }, 'active');
    useLayoutStore.setState({ activeWorkKey: KEY, layouts: { [KEY]: layout }, hydrated: { [KEY]: true }, pending: {}, history: EMPTY_HISTORY, mru: {}, navigating: false });
  }

  it('подпись как в сайдбаре в обоих видах, полный текст в подсказке; переименование обновляет её', () => {
    setUp('ПЕСОЧНИЦА-ЛИД');
    const { rerender } = render(<ChatToolbar workKey={KEY} tabId="terminal:s-38" view="chat" available provider="claude" />);
    const title = screen.getByTestId('chat-toolbar-title');
    expect(title.textContent).toBe('S38 ПЕСОЧНИЦА-ЛИД');
    expect(title.title).toBe('S38 ПЕСОЧНИЦА-ЛИД');
    // Обрезка многоточием и только свободное место: соседей подпись не теснит.
    expect(title.className).toContain('truncate');
    expect(title.className).toContain('min-w-0');
    // Плашка: без капса и разрядки, токены заливки и текста, шрифт приложения.
    expect(title.className).not.toContain('uppercase');
    expect(title.className).not.toContain('tracking');
    expect(title.className).toContain('bg-(--session-title-fill)');
    expect(title.className).toContain('text-(--session-title-ink)');
    expect(title.className).toContain('font-sans');
    expect(title.className).toContain('text-[20px]');
    expect(title.className).toContain('font-semibold');
    expect(screen.getByTestId('chat-toolbar-plate').querySelectorAll('svg')).toHaveLength(2);
    rerender(<ChatToolbar workKey={KEY} tabId="terminal:s-38" view="terminal" available provider="claude" />);
    expect(screen.getByTestId('chat-toolbar-title').textContent).toBe('S38 ПЕСОЧНИЦА-ЛИД');

    act(() => {
      useWorksStore.setState({ entries: [makeWork('w-01', { projectPath: '/tmp/proj', sessions: [makeSession('s-38', 'новое имя')] })] });
    });
    expect(screen.getByTestId('chat-toolbar-title').textContent).toBe('S38 новое имя');
    expect(screen.getByTestId('chat-toolbar-title').title).toBe('S38 новое имя');
  });

  it('вкладки сессии нет в раскладке — подписи нет, место остаётся пустым', () => {
    render(<ChatToolbar workKey="k" tabId="t" view="chat" available provider="claude" />);
    const title = screen.getByTestId('chat-toolbar-title');
    expect(title.textContent).toBe('');
    expect(title.hasAttribute('title')).toBe(false);
  });
});

describe('ChatToolbar — ветка сессии в шапке', () => {
  const KEY = '/tmp/proj w-01';
  const PROJECT = '/tmp/proj';
  const wt = (id: string, base = 'main') => ({ path: `/tmp/${id}`, branch: `parley/w-01/${id}`, base, createdAt: null });

  function setUp(sessions: ReturnType<typeof makeSession>[], branches: Record<string, string | null> = {}): void {
    useWorksStore.setState({ entries: [makeWork('w-01', { projectPath: PROJECT, sessions })], branches, loading: false, error: null });
    const layout = openTab(emptyLayout(), { kind: 'terminal', id: 'terminal:s-01', sessionId: 's-01' }, 'active');
    useLayoutStore.setState({ activeWorkKey: KEY, layouts: { [KEY]: layout }, hydrated: { [KEY]: true }, pending: {}, history: EMPTY_HISTORY, mru: {}, navigating: false });
  }
  const show = (view: 'chat' | 'terminal' = 'chat') => render(<ChatToolbar workKey={KEY} tabId="terminal:s-01" view={view} available provider="claude" />);

  it('сессия в папке проекта: живая ветка проекта, тултип «Project folder · …», в обоих видах', () => {
    setUp([makeSession('s-01', 'lead')], { [PROJECT]: 'feat/x' });
    const { rerender } = show();
    const chip = screen.getByTestId('chat-branch');
    expect(chip.textContent).toBe('feat/x');
    expect(chip.title).toBe('Project folder · feat/x');
    expect(chip.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
    expect(chip.querySelector('.font-mono')?.className).toContain('truncate');
    expect(chip.className).toContain('max-w-[30cqw]');
    expect(chip.className).toContain('shrink');
    rerender(<ChatToolbar workKey={KEY} tabId="terminal:s-01" view="terminal" available provider="claude" />);
    expect(screen.getByTestId('chat-branch').textContent).toBe('feat/x');
  });

  it('чип стоит перед плашкой с подписью', () => {
    setUp([makeSession('s-01', 'lead')], { [PROJECT]: 'feat/x' });
    show();
    const position = screen.getByTestId('chat-branch').compareDocumentPosition(screen.getByTestId('chat-toolbar-plate'));
    expect(position & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('worktree-сессия: её ветка и тултип с базой', () => {
    setUp([makeSession('s-01', 'lead', { worktree: wt('s-01') })], { [PROJECT]: 'feat/x' });
    show();
    const chip = screen.getByTestId('chat-branch');
    expect(chip.textContent).toBe('parley/w-01/s-01');
    expect(chip.title).toBe('Own worktree · parley/w-01/s-01 ← main');
    expect(screen.getByTestId('chat-branch-icon').getAttribute('class')).not.toContain('text-branch-');
  });

  it('нет worktree и ветка проекта неизвестна — чипа нет', () => {
    setUp([makeSession('s-01', 'lead')], { [PROJECT]: null });
    show();
    expect(screen.queryByTestId('chat-branch')).toBeNull();
  });

  it('клон: ветка клона и тултип «Own clone · …»', () => {
    setUp([makeSession('s-01', 'lead', { workspace: { kind: 'clone', path: '/tmp/clone', branch: 'clone/b', sha: 'abc' } })], { [PROJECT]: 'feat/x' });
    show();
    const chip = screen.getByTestId('chat-branch');
    expect(chip.textContent).toBe('clone/b');
    expect(chip.title).toBe('Own clone · clone/b');
  });

  it('папка артефактов — чипа нет', () => {
    setUp([makeSession('s-01', 'lead', { workspace: { kind: 'artifacts', path: '/tmp/art' } })], { [PROJECT]: 'feat/x' });
    show();
    expect(screen.queryByTestId('chat-branch')).toBeNull();
  });

  it('две открытые worktree-сессии с общей базой: значок чипа красится слотом из branchColors', () => {
    const sessions = [makeSession('s-01', 'a', { worktree: wt('s-01') }), makeSession('s-02', 'b', { worktree: wt('s-02') })];
    setUp(sessions);
    show();
    const slot = branchColors(sessions).get('main');
    expect(slot).toBe(2);
    expect(screen.getByTestId('chat-branch-icon').getAttribute('class')).toContain(BRANCH_COLOR_CLASS[slot ?? 0]);
  });
});

describe('ChatToolbar — расход токенов сессии (спека расхода токенов, 3.4)', () => {
  it('metrics — значок в тулбаре; без них — нет', () => {
    const metrics = { tokensIn: 10, tokensOut: 2, durationMs: null, unread: 0, subagents: 0, model: null };
    const { rerender } = render(<ChatToolbar workKey="k" tabId="t" view="chat" available provider="claude" metrics={metrics} />);
    expect(screen.getByTestId('chat-usage-chip').textContent).toBe('↑10 ↓2');
    rerender(<ChatToolbar workKey="k" tabId="t" view="chat" available provider="claude" metrics={null} />);
    expect(screen.queryByTestId('chat-usage-chip')).toBeNull();
  });
});

describe('ChatToolbar — чип контекста сессии (спека 2026-10-15, 3.4)', () => {
  it('contextChip — рядом со значком расхода (спека 2026-10-15, 3.4)', () => {
    const metrics = { tokensIn: 10, tokensOut: 2, durationMs: null, unread: 0, subagents: 0, model: null };
    render(
      <ChatToolbar workKey="k" tabId="t" view="chat" available provider="claude" metrics={metrics} contextChip={<span data-testid="ctx">62%</span>} />,
    );
    const usage = screen.getByTestId('chat-usage-chip');
    const chip = screen.getByTestId('ctx');
    expect(usage.compareDocumentPosition(chip) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});


describe('ChatToolbar availability explanation', () => {
  it.each([
    [null, ['feed-codex'], S.chat.versionUnknown],
    ['0.159.0', ['feed-codex'], S.chat.terminalOnlyFor('codex')],
    ['0.162.0', [], S.chat.hostFeedUnsupported],
  ] as const)('explains version %s with features %s', (version, features, title) => {
    useHostStore.setState({ status: { state: 'connected', hostVersion: '0.16.0', methods: ['feed.snapshot'], features: [...features] } });
    useProvidersStore.setState({ providers: [{ id: 'codex', label: 'Codex', available: true, version, limits: null }], loaded: true });
    render(<ChatToolbar workKey="k" tabId="t" view="terminal" available={false} provider="codex" />);
    expect(screen.getByTitle(title).contains(screen.getByText('Chat'))).toBe(true);
    expect((screen.getByText('Chat') as HTMLButtonElement).disabled).toBe(true);
  });

  it('enables supported Chat without a warning tooltip', () => {
    useHostStore.setState({ status: { state: 'connected', hostVersion: '0.16.0', methods: ['feed.snapshot'], features: ['feed-codex'] } });
    useProvidersStore.setState({ providers: [{ id: 'codex', label: 'Codex', available: true, version: '0.162.0', limits: null }], loaded: true });
    render(<ChatToolbar workKey="k" tabId="t" view="terminal" available provider="codex" />);
    expect((screen.getByText('Chat') as HTMLButtonElement).disabled).toBe(false);
    expect(screen.getByText('Chat').closest('[title]')).toBeNull();
  });
});

describe('ChatToolbar — чип роя (спека роя, 7.2)', () => {
  const KEY = '/tmp/proj w-01';
  const members = [makeSwarmMember('s-q', 'queen'), makeSwarmMember('s-d1', 'drone', 1, true), makeSwarmMember('s-d2', 'drone', 2)];

  function setUp(sessionId: string, patch: Parameters<typeof makeSwarm>[2] = {}): void {
    const sessions = [makeSession('s-q', 'queen'), makeSession('s-d1', 'one'), makeSession('s-d2', 'two'), makeSession('s-x', 'plain')];
    useWorksStore.setState({ entries: [makeWork('w-01', { projectPath: '/tmp/proj', sessions, swarms: [makeSwarm('sw-01', 's-q', { members, ...patch })] })], branches: {}, loading: false, error: null });
    const layout = openTab(emptyLayout(), { kind: 'terminal', id: `terminal:${sessionId}`, sessionId }, 'active');
    useLayoutStore.setState({ activeWorkKey: KEY, layouts: { [KEY]: layout }, hydrated: { [KEY]: true }, pending: {}, history: EMPTY_HISTORY, mru: {}, navigating: false });
  }

  it('у королевы — «Research · 1/2», пока рой идёт; после конца — «✓ 1/2»', () => {
    setUp('s-q');
    const { rerender } = render(<ChatToolbar workKey={KEY} tabId="terminal:s-q" view="chat" available provider="claude" />);
    expect(screen.getByTestId('chat-swarm-chip').textContent).toMatch(/Research · 1\/2$/);
    setUp('s-q', { status: 'done' });
    rerender(<ChatToolbar workKey={KEY} tabId="terminal:s-q" view="chat" available provider="claude" />);
    expect(screen.getByTestId('chat-swarm-chip').textContent).toBe('✓1/2');
  });

  it('у трутня — ссылка «in swarm Research», клик открывает королеву', () => {
    setUp('s-d2');
    render(<ChatToolbar workKey={KEY} tabId="terminal:s-d2" view="chat" available provider="claude" />);
    const link = screen.getByTestId('chat-swarm-chip');
    expect(link.textContent).toMatch(/in swarm Research$/);
    fireEvent.click(link);
    expect(applyFocusTarget).toHaveBeenCalledWith({ kind: 'session', ref: { projectPath: '/tmp/proj', workId: 'w-01', sessionId: 's-q' } }, expect.anything());
  });

  it('у сессии вне роя чипа нет', () => {
    setUp('s-x');
    render(<ChatToolbar workKey={KEY} tabId="terminal:s-x" view="chat" available provider="claude" />);
    expect(screen.queryByTestId('chat-swarm-chip')).toBeNull();
  });
});

describe('ChatToolbar — CLI status in Chat and Terminal', () => {
  const ref = { projectPath: '/tmp/proj', workId: 'w-01', sessionId: 's-01' };
  const KEY = '/tmp/proj w-01';
  const tabId = 'terminal:s-01';

  afterEach(() => {
    setAppLocale('en');
    useActivityStore.setState({ byRef: {} });
  });

  it.each([
    ['en', 'CLI needs input'],
    ['ru', 'CLI ждёт ввода'],
  ] as const)('shows the same advisory in both views in %s and no approval action', (locale, label) => {
    setAppLocale(locale);
    const session = makeSession(ref.sessionId, 'OpenCode', { provider: 'opencode' });
    const entry = makeActivity(ref, 'idle');
    useWorksStore.setState({ entries: [makeWork(ref.workId, { projectPath: ref.projectPath, sessions: [session] })] });
    const layout = openTab(emptyLayout(), { kind: 'terminal', id: tabId, sessionId: ref.sessionId }, 'active');
    useLayoutStore.setState({ layouts: { [KEY]: layout } });
    useActivityStore.setState({ byRef: { [refKey(ref)]: { ...entry, terminalStatus: { state: 'blocked', kind: 'permission' } } } });
    const props = { workKey: KEY, tabId, available: true, provider: 'opencode' };
    const { rerender } = render(<ChatToolbar {...props} view="chat" />);
    expect(screen.getAllByText(label)).toHaveLength(1);
    expect(screen.getByText(S.chat.segment.terminal).closest('button')?.disabled).toBe(false);
    expect(screen.queryByRole('button', { name: /approve|разрешить/i })).toBeNull();
    rerender(<ChatToolbar {...props} view="terminal" />);
    expect(screen.getAllByText(label)).toHaveLength(1);

    act(() => useActivityStore.setState({ byRef: { [refKey(ref)]: entry } }));
    expect(screen.queryByText(label)).toBeNull();
  });

  it('гостевая сессия без PTY (G32): пункт позиции Terminal подписан журналом', () => {
    const ref = { projectPath: '/tmp/proj', workId: 'w-01', sessionId: 's-01' };
    const session = makeSession(ref.sessionId, 'Guest', { provider: 'codex', guest: { state: 'shared' } });
    const layout = openTab(emptyLayout(), { kind: 'terminal', id: 'terminal:s-01', sessionId: ref.sessionId }, 'active');
    useLayoutStore.setState({ layouts: { '/tmp/proj w-01': layout } });
    useWorksStore.setState({ entries: [makeWork(ref.workId, { projectPath: ref.projectPath, sessions: [session] })] });
    render(<ChatToolbar workKey="/tmp/proj w-01" tabId="terminal:s-01" view="terminal" available terminalLabel={S.chat.guestJournal.segment.journal} provider="codex" />);
    expect(screen.getByText('Journal')).toBeTruthy();
    expect(screen.queryByText(S.chat.segment.terminal)).toBeNull();
  });

  it.each([null, 'done', 'failed'] as const)('shows live Codex compaction after prior result %s, replays and clears it', (result) => {
    setAppLocale('en');
    const ref = { projectPath: '/tmp/proj', workId: 'w-01', sessionId: 's-01' };
    const session = makeSession(ref.sessionId, 'Codex', { provider: 'codex', result });
    const entry = makeActivity(ref, 'working');
    const layout = openTab(emptyLayout(), { kind: 'terminal', id: 'terminal:s-01', sessionId: ref.sessionId }, 'active');
    useLayoutStore.setState({ layouts: { '/tmp/proj w-01': layout } });
    useWorksStore.setState({ entries: [makeWork(ref.workId, { projectPath: ref.projectPath, sessions: [session] })] });
    useActivityStore.setState({ byRef: { [refKey(ref)]: { ...entry, terminalStatus: { state: 'compacting' } } } });
    const { unmount } = render(<ChatToolbar workKey="/tmp/proj w-01" tabId="terminal:s-01" view="chat" available provider="codex" />);
    expect(screen.getByText('Compacting context')).toBeTruthy();
    unmount();
    render(<ChatToolbar workKey="/tmp/proj w-01" tabId="terminal:s-01" view="chat" available provider="codex" />);
    expect(screen.getByText('Compacting context')).toBeTruthy();
    act(() => useActivityStore.setState({ byRef: { [refKey(ref)]: entry } }));
    expect(screen.queryByText('Compacting context')).toBeNull();
  });

  it('suppresses only the composer compaction duplicate in Chat, retaining Terminal and other statuses', () => {
    const session = makeSession(ref.sessionId, 'Codex', { provider: 'codex' });
    useWorksStore.setState({ entries: [makeWork(ref.workId, { projectPath: ref.projectPath, sessions: [session] })] });
    useLayoutStore.setState({ layouts: { [KEY]: openTab(emptyLayout(), { kind: 'terminal', id: tabId, sessionId: ref.sessionId }, 'active') } });
    const entry = makeActivity(ref, 'idle');
    useActivityStore.setState({ byRef: { [refKey(ref)]: { ...entry, terminalStatus: { state: 'compacting' } } } });
    const props = { workKey: KEY, tabId, available: true, provider: 'codex', compactingInComposer: true };
    const { rerender } = render(<ChatToolbar {...props} view="chat" />);
    expect(screen.queryByText(S.cliStatus.compacting)).toBeNull();
    rerender(<ChatToolbar {...props} view="terminal" />);
    expect(screen.getByText(S.cliStatus.compacting)).toBeTruthy();
    rerender(<ChatToolbar {...props} view="chat" />);
    act(() => useActivityStore.setState({ byRef: { [refKey(ref)]: { ...entry, terminalStatus: { state: 'working' } } } }));
    expect(screen.getByText(S.cliStatus.working)).toBeTruthy();
  });

  it.each(['done', 'failed'] as const)('keeps ordinary advisories hidden after result %s', (result) => {
    const session = makeSession(ref.sessionId, 'Codex', { provider: 'codex', result });
    expect(terminalStatusLabel(session, { ...makeActivity(ref, 'idle'), terminalStatus: { state: 'working' } })).toBeNull();
  });

  it.each(['idle', 'unseen'] as const)('does not let a prior %s turn hide observed compaction', (activity) => {
    const session = makeSession(ref.sessionId, 'Codex', { provider: 'codex', result: 'done' });
    expect(terminalStatusLabel(session, { ...makeActivity(ref, activity), terminalStatus: { state: 'compacting' } })).toBe(S.cliStatus.compacting);
  });

  it('keeps inactive, other-provider and genuinely blocked compaction hidden', () => {
    const session = makeSession(ref.sessionId, 'Codex', { provider: 'codex', result: 'done' });
    const entry = { ...makeActivity(ref, 'working'), terminalStatus: { state: 'compacting' as const } };
    expect(terminalStatusLabel({ ...session, lifecycle: 'sleeping' }, entry)).toBeNull();
    expect(terminalStatusLabel({ ...session, lifecycle: 'closed' }, entry)).toBeNull();
    expect(terminalStatusLabel({ ...session, provider: 'opencode' }, entry)).toBeNull();
    expect(terminalStatusLabel(session, { ...entry, activity: { ...entry.activity, activity: 'blocked', need: makeNeed('question') } })).toBeNull();
    expect(terminalStatusLabel(session, { ...entry, activity: { ...entry.activity, activity: 'idle', need: makeNeed('limit') } })).toBeNull();
  });

});


it.each(['en', 'ru'] as const)('explains a host without Grok Chat in %s', locale => {
  setAppLocale(locale);
  try {
    useHostStore.setState({ status: { state: 'connected', hostVersion: 'test', methods: ['feed.snapshot'], features: [] } });
    render(<ChatToolbar workKey="k" tabId="t" view="terminal" available={false} provider="grok" />);
    const chat = screen.getByRole('radio', { name: locale === 'en' ? 'Chat' : 'Чат' }) as HTMLButtonElement;
    expect(chat.disabled).toBe(true);
    expect(chat.closest('[title]')?.getAttribute('title')).toBe(S.chat.hostFeedUnsupported);
  } finally {
    setAppLocale('en');
  }
});
