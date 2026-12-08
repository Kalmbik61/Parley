/**
 * Чип рецепта в шапке комнаты (спека рецептов, 6.5): название рядом с режимом, по клику — плейбук только для
 * чтения; без рецепта чипа нет; показывается снимок комнаты, а не файл рецепта.
 */

import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setAppLocale } from '../../../shared/app-locale.js';
import { REQUIRED_METHODS } from '../../lib/capabilities.js';
import { useHostStore } from '../../store/host.js';
import { useUiStore } from '../../store/ui.js';
import { createFakeBridge } from '../../test-utils/fake-bridge.js';
import { makeRoom, makeSession, makeWork } from '../../test-utils/work-fixtures.js';
import { RoomPanel } from './RoomPanel.js';
import { RoomRecipeChip } from './RoomRecipeChip.js';

const PLAYBOOK = '1. Ask the human for the goal.\n2. Draft a plan.';

beforeEach(() => {
  useUiStore.setState({ composerDrafts: {}, windowFocused: true, documentVisible: true });
  useHostStore.setState({ status: { state: 'connected', hostVersion: 'test', methods: [...REQUIRED_METHODS] } });
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => { cleanup(); setAppLocale('en'); Reflect.deleteProperty(Element.prototype, 'scrollIntoView'); });

function panel(recipe: { id: string; name: string; playbook: string } | null, extra: Record<string, unknown> = {}) {
  const entry = makeWork('w-01', {
    projectPath: '/tmp/proj', title: 'Payments',
    sessions: [makeSession('s-01', 'lead'), makeSession('s-02', 'dev')],
    rooms: [{ ...makeRoom('r-01', 'Room'), members: ['s-01', 's-02'], lead: 's-01', ...(recipe === null ? {} : { recipe }), ...extra }],
  });
  return render(<RoomPanel entry={entry} roomId="r-01" providers={[{ id: 'claude', label: 'Claude' }]} activity={{}} bridge={createFakeBridge()}
    active onOpenExternal={() => {}} onOpenSession={() => {}} />);
}

describe('RoomRecipeChip', () => {
  it('localizes a builtin snapshot label and shows the original playbook', async () => {
    setAppLocale('ru');
    const recipe = { id: 'builtin:plan-build', name: 'Plan & build', playbook: PLAYBOOK };
    render(<RoomRecipeChip recipe={recipe} />);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Планирование и реализация' })); });
    expect(screen.getByText(/Ask the human/).textContent).toBe(PLAYBOOK);
    expect(recipe.name).toBe('Plan & build');
  });

  it('shows the recipe name; a click opens the playbook as read-only text', async () => {
    render(<RoomRecipeChip recipe={{ id: 'builtin:plan-build', name: 'Plan & build', playbook: PLAYBOOK }} />);
    const chip = screen.getByRole('button', { name: 'Plan & build' });
    expect(screen.queryByText(/Ask the human/)).toBeNull();
    await act(async () => { fireEvent.click(chip); });
    const group = screen.getByRole('group', { name: 'Lead playbook · Plan & build' });
    expect(within(group).getByText(/Ask the human for the goal/).textContent).toBe(PLAYBOOK);
    // Только чтение: ни полей ввода, ни кнопок правки.
    expect(group.querySelector('textarea, input, [contenteditable="true"]')).toBeNull();
  });

  it('an empty playbook says so', async () => {
    render(<RoomRecipeChip recipe={{ id: 'project:x', name: 'X', playbook: '  \n' }} />);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'X' })); });
    expect(screen.getByText('This recipe has no playbook.')).toBeTruthy();
  });

  it('long names are truncated and keep the full text in the tooltip', () => {
    const name = 'A very long recipe name '.repeat(8).trim();
    render(<RoomRecipeChip recipe={{ id: 'project:long', name, playbook: '' }} />);
    expect(screen.getByRole('button', { name }).getAttribute('title')).toBe(`Recipe: ${name}`);
  });
});

describe('RoomRecipeChip: who started it', () => {
  const recipe = { id: 'builtin:plan-build', name: 'Plan & build', playbook: PLAYBOOK };

  it('without start the chip and the popover stay as before', async () => {
    render(<RoomRecipeChip recipe={recipe} />);
    const chip = screen.getByRole('button', { name: 'Plan & build' });
    expect(chip.getAttribute('title')).toBe('Recipe: Plan & build');
    await act(async () => { fireEvent.click(chip); });
    expect(document.querySelector('[data-recipe-started-by]')).toBeNull();
  });

  it('a session start shows a button with the tag and label that opens the session', async () => {
    const open = vi.fn();
    render(<RoomRecipeChip recipe={recipe} startedBy={{ sessionId: 's-866', label: 'Ralph' }} onOpenSession={open} />);
    const chip = screen.getByRole('button', { name: 'Plan & build' });
    expect(chip.getAttribute('title')).toBe('Recipe: Plan & build · started by S866');
    await act(async () => { fireEvent.click(chip); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Started by S866 · Ralph' })); });
    expect(open).toHaveBeenCalledWith('s-866');
  });

  it('a deleted starter session is plain text without a button', async () => {
    render(<RoomRecipeChip recipe={recipe} startedBy={{ sessionId: 's-866', label: null }} onOpenSession={() => {}} />);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Plan & build' })); });
    const line = screen.getByText('Started by S866');
    expect(line.tagName).toBe('P');
    expect(screen.queryByRole('button', { name: /Started by/ })).toBeNull();
  });

  it('a board start shows the board line without a button', async () => {
    render(<RoomRecipeChip recipe={recipe} startedBy="board" />);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Plan & build' })); });
    expect(screen.getByText('Started from a board card').tagName).toBe('P');
    expect(screen.getByRole('button', { name: 'Plan & build' }).getAttribute('title')).toBe('Recipe: Plan & build · started from a board card');
    expect(screen.queryByRole('button', { name: /Started/ })).toBeNull();
  });

  it('a long label is truncated in one line instead of wrapping the popover row', async () => {
    const label = 'A very long session label '.repeat(8).trim();
    render(<RoomRecipeChip recipe={recipe} startedBy={{ sessionId: 's-866', label }} onOpenSession={() => {}} />);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Plan & build' })); });
    const row = document.querySelector('[data-recipe-started-by]') as HTMLElement;
    expect(row.className).toContain('truncate');
    expect(row.className).toContain('min-w-0');
    expect(row.getAttribute('title')).toContain(label);
  });

  it('the Russian catalog localizes the lines', async () => {
    setAppLocale('ru');
    render(<RoomRecipeChip recipe={recipe} startedBy={{ sessionId: 's-866', label: 'Ralph' }} onOpenSession={() => {}} />);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Планирование/ })); });
    expect(screen.getByRole('button', { name: 'Запустил S866 · Ralph' })).toBeTruthy();
  });
});

describe('RoomPanel start wiring', () => {
  it('passes room.start to the chip: session label, deleted session, human as board', async () => {
    const recipe = { id: 'builtin:review', name: 'Review', playbook: PLAYBOOK };
    panel(recipe, { start: { by: 's-02', key: 'k' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Review' })); });
    expect(screen.getByRole('button', { name: /^Started by S02 · / })).toBeTruthy();
    cleanup();
    panel(recipe, { start: { by: 's-99', key: 'k' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Review' })); });
    expect(screen.getByText('Started by S99')).toBeTruthy();
    cleanup();
    panel(recipe, { start: { by: 'human', key: 'k' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Review' })); });
    expect(screen.getByText('Started from a board card')).toBeTruthy();
    cleanup();
    // Диспетчер доски пишет `start.by: 'board'`, а не id сессии.
    panel(recipe, { start: { by: 'board', key: 'k' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Review' })); });
    expect(screen.getByText('Started from a board card')).toBeTruthy();
  });
});

describe('RoomPanel header chip', () => {
  it('a room with a recipe shows the chip next to the mode control; a room without one has none', () => {
    const { container } = panel({ id: 'builtin:review', name: 'Review', playbook: PLAYBOOK });
    const header = container.querySelector('[data-room-header]') as HTMLElement;
    expect(within(header).getByRole('button', { name: 'Review' })).toBeTruthy();
    expect(header.querySelector('[data-room-mode]')?.parentElement).toBe(header.querySelector('[data-room-recipe]')?.parentElement);
    cleanup();
    const plain = panel(null).container;
    expect(plain.querySelector('[data-room-recipe]')).toBeNull();
    expect(plain.querySelector('[data-room-mode]')).not.toBeNull();
  });
});
