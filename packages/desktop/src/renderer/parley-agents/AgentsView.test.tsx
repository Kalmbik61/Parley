import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { AgentSummary } from '@parley/protocol';
import { collaborationStrings } from '../../shared/catalogs/collaboration.js';
import { S } from '../../shared/strings.js';
import { createFakeBridge } from '../test-utils/fake-bridge.js';
import { AgentsView } from './AgentsView.js';
import { BLOCK_BODY } from './block-style.js';
import { useHostStore } from '../store/host.js';
import { makeDetail, makeProposal, makeRun, makeSchedule } from './fixtures.js';
import { resetParleyAgents, useParleyAgentsStore } from './agents-store.js';

const agent = (stem: string, tools: string[] = []): AgentSummary => ({ stem, id: `parley:${stem}`, name: `Name ${stem}`, description: `Desc ${stem}`, tools, hash: 'h' });
const ready = (patch: Partial<ReturnType<typeof useParleyAgentsStore.getState>>): void => {
  useParleyAgentsStore.setState({ supported: true, status: 'ready', dir: '/home/agents', agents: [], invalid: [], ...patch });
};

beforeEach(() => { resetParleyAgents(); useParleyAgentsStore.setState({ supported: false }); useHostStore.setState({ status: { state: 'connecting' } }); });
afterEach(cleanup);

it('хост без agents.list: вместо списка сообщение о новом хосте', () => {
  render(<AgentsView bridge={createFakeBridge()} />);
  expect(screen.getByText(S.parleyAgents.unavailable)).toBeTruthy();
  expect(screen.queryByRole('heading', { name: S.parleyAgents.title })).toBeNull();
});

// Изменён в задаче 1.8: форму теперь открывает сам вид, а не внешний обработчик onNewAgent.
it('пустое состояние: подсказка, а New agent открывает форму', () => {
  ready({});
  render(<AgentsView bridge={createFakeBridge()} />);
  expect(screen.getByRole('heading', { name: S.parleyAgents.title })).toBeTruthy();
  expect(screen.getByText(S.parleyAgents.empty)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: S.parleyAgents.newAgent }));
  expect(screen.getByRole('heading', { name: S.parleyAgents.form.titleNew })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: S.parleyAgents.form.back }));
  expect(screen.getByRole('heading', { name: S.parleyAgents.title })).toBeTruthy();
});

it('кнопка Edit у агента открывает форму правки этого агента', async () => {
  ready({ agents: [agent('a')] });
  const bridge = createFakeBridge();
  bridge.setHandler('agents.get', ({ stem }) => ({ agent: { ...agent(stem), instructions: 'Body' } }));
  render(<AgentsView bridge={bridge} />);
  fireEvent.click(screen.getByRole('button', { name: `${S.parleyAgents.edit}: Name a` }));
  await waitFor(() => expect((screen.getByLabelText(S.parleyAgents.form.name) as HTMLInputElement).value).toBe('Name a'));
});

it('агент: имя, описание и подписи групп инструментов; без инструментов — «No tools»', () => {
  ready({ agents: [agent('a', ['files', 'git']), agent('b')] });
  render(<AgentsView bridge={createFakeBridge()} />);
  expect(screen.getByText('Name a')).toBeTruthy();
  expect(screen.getByText('Desc a')).toBeTruthy();
  expect(screen.getByText(S.parleyAgents.tools.files!)).toBeTruthy();
  expect(screen.getByText(S.parleyAgents.tools.git!)).toBeTruthy();
  expect(screen.getByText(S.parleyAgents.noTools)).toBeTruthy();
  expect(screen.queryByText(S.parleyAgents.empty)).toBeNull();
});

it('неверный файл — строка с именем файла и причиной по коду', () => {
  ready({ invalid: [{ file: 'bad.md', code: 'invalid-yaml' }, { file: 'odd.md', code: 'no-such-code' }] });
  render(<AgentsView bridge={createFakeBridge()} />);
  const rows = [...document.querySelectorAll('[data-invalid]')];
  expect(rows.map(row => row.textContent)).toEqual([
    S.parleyAgents.invalidFile('bad.md', S.parleyAgents.reasons['invalid-yaml']!),
    S.parleyAgents.invalidFile('odd.md', S.parleyAgents.unknownReason),
  ]);
  // Имя файла с диска изолировано от окружающего текста: символы направления в нём не переворачивают причину.
  expect(rows.map(row => row.querySelector('bdi')?.textContent)).toEqual(['bad.md', 'odd.md']);
  expect(screen.queryByText(S.parleyAgents.empty)).toBeNull();
});

it('discovery-limit приходит без имени файла: показана одна причина', () => {
  ready({ invalid: [{ file: '', code: 'discovery-limit' }] });
  render(<AgentsView bridge={createFakeBridge()} />);
  expect(screen.getByText(S.parleyAgents.reasons['discovery-limit']!)).toBeTruthy();
});

it('причина есть для каждого кода AgentFileCode', () => {
  const codes = ['invalid-id', 'missing-frontmatter', 'invalid-yaml', 'invalid-schema', 'invalid-utf8', 'file-too-large', 'unreadable', 'discovery-limit'];
  for (const code of codes) expect(S.parleyAgents.reasons[code], code).toBeTruthy();
});

it('ошибка чтения показана как alert', () => {
  ready({ status: 'error' });
  render(<AgentsView bridge={createFakeBridge()} />);
  expect(screen.getByRole('alert').textContent).toBe(S.parleyAgents.error);
});

it('Refresh перечитывает список', async () => {
  ready({});
  const bridge = createFakeBridge();
  bridge.setHandler('agents.list', () => ({ dir: '/home/agents', agents: [agent('fresh')], invalid: [] }));
  render(<AgentsView bridge={bridge} />);
  fireEvent.click(screen.getByRole('button', { name: S.parleyAgents.refresh }));
  await waitFor(() => expect(screen.getByText('Name fresh')).toBeTruthy());
  expect(bridge.calls.filter(call => call.method === 'agents.list').length).toBe(1);
});

it('Refresh перечитывает и запуски, когда у хоста есть agents.runs; без метода — нет', async () => {
  connectRuns(['agents.list', 'agents.runs']);
  ready({});
  const bridge = createFakeBridge();
  bridge.setHandler('agents.list', () => ({ dir: '/home/agents', agents: [], invalid: [] }));
  bridge.setHandler('agents.runs', () => ({ runs: [] }));
  render(<AgentsView bridge={bridge} />);
  fireEvent.click(screen.getByRole('button', { name: S.parleyAgents.refresh }));
  await waitFor(() => expect(bridge.calls.filter(call => call.method === 'agents.runs').length).toBe(1));
  cleanup();
  connectRuns(['agents.list']);
  const old = createFakeBridge();
  old.setHandler('agents.list', () => ({ dir: '/home/agents', agents: [], invalid: [] }));
  render(<AgentsView bridge={old} />);
  fireEvent.click(screen.getByRole('button', { name: S.parleyAgents.refresh }));
  await waitFor(() => expect(old.calls.filter(call => call.method === 'agents.list').length).toBe(1));
  expect(old.calls.some(call => call.method === 'agents.runs')).toBe(false);
});

it('чтение запусков не удалось: в разделе запусков строка из каталога', () => {
  connectRuns(['agents.list', 'agents.runs']);
  ready({ runsFailed: true });
  render(<AgentsView bridge={createFakeBridge()} />);
  expect(screen.getByText(S.parleyAgents.runs.readFailed)).toBeTruthy();
});

it('длинное имя обрезается: у строки truncate и полный текст в title', () => {
  const long = 'N'.repeat(200);
  ready({ agents: [{ ...agent('a'), name: long }] });
  render(<AgentsView bridge={createFakeBridge()} />);
  const name = screen.getByText(long);
  expect(name.className).toContain('truncate');
  expect(name.getAttribute('title')).toBe(long);
});

it('событие store после монтирования обновляет список', () => {
  ready({});
  render(<AgentsView bridge={createFakeBridge()} />);
  act(() => ready({ agents: [agent('late')] }));
  expect(screen.getByText('Name late')).toBeTruthy();
});

const connectRuns = (methods: string[]): void => { useHostStore.setState({ status: { state: 'connected', hostVersion: '1', methods } }); };

it('хост с agents.runNow: у агента кнопка Run now открывает форму запуска, Back возвращает к списку', async () => {
  connectRuns(['agents.list', 'agents.runNow', 'agents.runs']);
  ready({ agents: [agent('a')] });
  const bridge = createFakeBridge();
  bridge.setHandler('providers.list', () => ({ providers: [] }));
  render(<AgentsView bridge={bridge} />);
  fireEvent.click(screen.getByRole('button', { name: `${S.parleyAgents.runs.runNow}: Name a` }));
  expect(screen.getByRole('heading', { name: S.parleyAgents.runs.form.title('Name a') })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: S.parleyAgents.runs.form.back }));
  expect(screen.getByRole('heading', { name: S.parleyAgents.title })).toBeTruthy();
});

it('хост без agents.runNow: кнопки Run now нет, блока запусков нет', () => {
  connectRuns(['agents.list']);
  ready({ agents: [agent('a')], runs: [makeRun('r1')] });
  render(<AgentsView bridge={createFakeBridge()} />);
  expect(screen.queryByRole('button', { name: `${S.parleyAgents.runs.runNow}: Name a` })).toBeNull();
  expect(screen.queryByRole('region', { name: S.parleyAgents.runs.title })).toBeNull();
});

it('запуски: список под агентами, строка открывает подробности, Back возвращает; запуск из стора появляется без перезагрузки', async () => {
  connectRuns(['agents.list', 'agents.runNow', 'agents.runs']);
  ready({ agents: [agent('a')] });
  const bridge = createFakeBridge();
  bridge.setHandler('agents.run', ({ runId }) => ({ run: makeDetail(runId, { state: 'done', summary: 'Found nothing odd' }) }));
  render(<AgentsView bridge={bridge} />);
  expect(screen.getByText(S.parleyAgents.runs.empty)).toBeTruthy();
  act(() => ready({ runs: [makeRun('r1', { state: 'running' })] }));
  fireEvent.click(screen.getByRole('button', { name: new RegExp(`^${S.parleyAgents.runs.open}`) }));
  await screen.findByText('Found nothing odd');
  fireEvent.click(screen.getByRole('button', { name: S.parleyAgents.runs.details.back }));
  expect(screen.getByRole('heading', { name: S.parleyAgents.title })).toBeTruthy();
});

const SCHEDULE_METHODS = ['agents.list', 'agents.runNow', 'agents.runs', 'agents.schedules', 'agents.saveSchedule', 'agents.setSchedule', 'agents.deleteSchedule'];

it('хост с agents.schedules: блок «On schedule» стоит над списком агентов', () => {
  connectRuns(SCHEDULE_METHODS);
  ready({ agents: [agent('a')], schedules: [makeSchedule('s1')], budget: { spentMinutes: 42, reservedMinutes: 0, limitMinutes: 180 } });
  const { container } = render(<AgentsView bridge={createFakeBridge()} />);
  const block = container.querySelector('[data-schedules]') as HTMLElement;
  const agentRow = container.querySelector('[data-agent="a"]') as HTMLElement;
  expect(block).not.toBeNull();
  expect(block.compareDocumentPosition(agentRow) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(screen.getByText(S.parleyAgents.schedules.budget(42, 180))).toBeTruthy();
});

it('хост без agents.schedules: блока нет, даже если расписания лежат в сторе', () => {
  connectRuns(['agents.list', 'agents.runs']);
  ready({ agents: [agent('a')], schedules: [makeSchedule('s1')] });
  const { container } = render(<AgentsView bridge={createFakeBridge()} />);
  expect(container.querySelector('[data-schedules]')).toBeNull();
  expect(screen.queryByText(S.parleyAgents.schedules.title)).toBeNull();
});

it('New schedule открывает форму расписания, Back возвращает к списку; Edit открывает форму правки', async () => {
  connectRuns(SCHEDULE_METHODS);
  ready({ agents: [agent('a')], schedules: [makeSchedule('s1')] });
  const bridge = createFakeBridge();
  bridge.setHandler('providers.list', () => ({ providers: [] }));
  render(<AgentsView bridge={bridge} />);
  fireEvent.click(screen.getByRole('button', { name: S.parleyAgents.schedules.newSchedule }));
  expect(screen.getByRole('heading', { name: S.parleyAgents.schedules.form.titleNew })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: S.parleyAgents.schedules.form.back }));
  fireEvent.click(screen.getByRole('button', { name: `${S.parleyAgents.schedules.edit}: Night Watch` }));
  expect(screen.getByRole('heading', { name: S.parleyAgents.schedules.form.titleEdit })).toBeTruthy();
});

it('Refresh перечитывает и расписания, когда у хоста есть agents.schedules', async () => {
  connectRuns(SCHEDULE_METHODS);
  ready({});
  const bridge = createFakeBridge();
  bridge.setHandler('agents.list', () => ({ dir: '/home/agents', agents: [], invalid: [] }));
  bridge.setHandler('agents.runs', () => ({ runs: [] }));
  bridge.setHandler('agents.schedules', () => ({ schedules: [makeSchedule('s9')], budget: { spentMinutes: 0, reservedMinutes: 0, limitMinutes: 180 } }));
  render(<AgentsView bridge={bridge} />);
  fireEvent.click(screen.getByRole('button', { name: S.parleyAgents.refresh }));
  await waitFor(() => expect(document.querySelector('[data-schedule="s9"]')).not.toBeNull());
});

it('прокручиваемая область вкладки затухает у нижнего края', () => {
  ready({});
  const { container } = render(<AgentsView bridge={createFakeBridge()} />);
  expect(container.querySelector('.overflow-y-auto')?.className).toContain('mask-image');
});

it('Refresh — значок без текста с именем и title, стоит после «New agent» в шапке', () => {
  ready({});
  render(<AgentsView bridge={createFakeBridge()} />);
  const refresh = screen.getByRole('button', { name: S.parleyAgents.refresh });
  expect(refresh.textContent).toBe('');
  expect(refresh.getAttribute('title')).toBe(S.parleyAgents.refresh);
  const newAgent = screen.getByRole('button', { name: S.parleyAgents.newAgent });
  expect(newAgent.compareDocumentPosition(refresh) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(newAgent.parentElement).toBe(refresh.parentElement);
});

it('возврат фокуса в окно перечитывает список, запуски и расписания; без методов хоста — только список', async () => {
  connectRuns(SCHEDULE_METHODS);
  ready({});
  const bridge = createFakeBridge();
  bridge.setHandler('agents.list', () => ({ dir: '/home/agents', agents: [], invalid: [] }));
  bridge.setHandler('agents.runs', () => ({ runs: [] }));
  bridge.setHandler('agents.schedules', () => ({ schedules: [], budget: { spentMinutes: 0, reservedMinutes: 0, limitMinutes: 180 } }));
  render(<AgentsView bridge={bridge} />);
  fireEvent.focus(window);
  await waitFor(() => expect(bridge.calls.map(call => call.method).sort()).toEqual(['agents.list', 'agents.runs', 'agents.schedules']));
  cleanup();
  connectRuns(['agents.list']);
  const old = createFakeBridge();
  old.setHandler('agents.list', () => ({ dir: '/home/agents', agents: [], invalid: [] }));
  render(<AgentsView bridge={old} />);
  fireEvent.focus(window);
  await waitFor(() => expect(old.calls.map(call => call.method)).toEqual(['agents.list']));
});

it('при открытой форме фокус окна ничего не перечитывает', async () => {
  ready({});
  const bridge = createFakeBridge();
  bridge.setHandler('agents.list', () => ({ dir: '/home/agents', agents: [], invalid: [] }));
  render(<AgentsView bridge={bridge} />);
  fireEvent.click(screen.getByRole('button', { name: S.parleyAgents.newAgent }));
  fireEvent.focus(window);
  await act(async () => { await Promise.resolve(); });
  expect(bridge.calls.length).toBe(0);
});

it('после размонтирования фокус окна ничего не перечитывает', async () => {
  ready({});
  const bridge = createFakeBridge();
  bridge.setHandler('agents.list', () => ({ dir: '/home/agents', agents: [], invalid: [] }));
  render(<AgentsView bridge={bridge} />);
  cleanup();
  fireEvent.focus(window);
  await act(async () => { await Promise.resolve(); });
  expect(bridge.calls.length).toBe(0);
});

const LINE = BLOCK_BODY.split(' ');
const hasLine = (el: Element | null): boolean => el !== null && LINE.every(c => el.classList.contains(c));
/** Содержимое блока — первый потомок раздела с линией слева, заголовок — без линии. */
const expectLined = (section: HTMLElement, heading: string): void => {
  const h = within(section).getByRole('heading', { name: heading });
  expect(hasLine(h)).toBe(false);
  expect(h.closest('[class*="border-l"]')).toBeNull();
  const lined = [...section.querySelectorAll('*')].filter(hasLine);
  expect(lined.length).toBeGreaterThan(0);
  expect(lined.every(el => !el.contains(h))).toBe(true);
};

it('список агентов — раздел «All agents» с заголовком; содержимое на линии слева, заголовок нет', () => {
  ready({ agents: [agent('a')] });
  render(<AgentsView bridge={createFakeBridge()} />);
  const section = screen.getByRole('region', { name: S.parleyAgents.listTitle });
  expectLined(section, S.parleyAgents.listTitle);
  expect(hasLine(section.querySelector('[data-agent]')?.parentElement?.parentElement ?? null)).toBe(true);
});

it('без агентов раздела «All agents» нет', () => {
  ready({});
  render(<AgentsView bridge={createFakeBridge()} />);
  expect(screen.queryByRole('region', { name: S.parleyAgents.listTitle })).toBeNull();
});

it('«Files that could not be read»: строки на линии слева, заголовок нет', () => {
  ready({ invalid: [{ file: 'bad.md', code: 'invalid-yaml' }] });
  render(<AgentsView bridge={createFakeBridge()} />);
  const section = screen.getByRole('region', { name: S.parleyAgents.invalidTitle });
  expectLined(section, S.parleyAgents.invalidTitle);
  expect(hasLine(section.querySelector('[data-invalid]')?.parentElement ?? null)).toBe(true);
});

it('расстояние между блоками — gap-6, внутри блока не больше gap-2', () => {
  ready({ agents: [agent('a')] });
  render(<AgentsView bridge={createFakeBridge()} />);
  const column = screen.getByRole('region', { name: S.parleyAgents.listTitle }).parentElement!;
  expect(column.classList.contains('gap-6')).toBe(true);
});

it('русский каталог содержит «Все агенты»', () => {
  expect(collaborationStrings.en.parleyAgents.listTitle).toBe('All agents');
  expect(collaborationStrings.ru.parleyAgents.listTitle).toBe('Все агенты');
});

it('строка агента: один блок со значками Run now и Edit; без agents.runNow — только Edit', () => {
  ready({ agents: [agent('a')] });
  connectRuns(['agents.list', 'agents.runNow', 'agents.runs']);
  render(<AgentsView bridge={createFakeBridge()} />);
  const names = (): string[] => Array.from(document.querySelectorAll('[data-agent="a"] [data-row-actions] button')).map(b => b.getAttribute('aria-label') ?? '');
  expect(names()).toEqual(['Run now: Name a', 'Edit: Name a']);
  expect(document.querySelector('[data-agent="a"] [data-row-actions] button')?.getAttribute('title')).toBe('Run now');
  cleanup();
  connectRuns(['agents.list']);
  render(<AgentsView bridge={createFakeBridge()} />);
  expect(names()).toEqual(['Edit: Name a']);
});

it('предложения: блок над «On schedule»; Refresh читает и их; «Edit & add» открывает форму с полями', async () => {
  connectRuns(['agents.list', 'agents.schedules', 'agents.proposals']);
  ready({ proposals: [makeProposal('p1')] });
  const bridge = createFakeBridge();
  bridge.setHandler('agents.list', () => ({ dir: '/home/agents', agents: [], invalid: [] }));
  bridge.setHandler('agents.schedules', () => ({ schedules: [], budget: { usedMinutes: 0, limitMinutes: 60 } }));
  bridge.setHandler('agents.proposals', () => ({ proposals: [makeProposal('p1')] }));
  render(<AgentsView bridge={bridge} />);
  const block = screen.getByRole('heading', { name: S.parleyAgents.proposals.title });
  const schedule = screen.getByRole('region', { name: S.parleyAgents.schedules.title });
  expect(block.compareDocumentPosition(schedule) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: S.parleyAgents.refresh }));
  await waitFor(() => expect(bridge.calls.filter(call => call.method === 'agents.proposals').length).toBe(1));
  fireEvent.click(screen.getByRole('button', { name: `${S.parleyAgents.proposals.editAdd}: Proposal p1` }));
  expect((screen.getByLabelText(S.parleyAgents.form.name) as HTMLInputElement).value).toBe('Proposal p1');
  fireEvent.click(screen.getByRole('button', { name: S.parleyAgents.form.back }));
  expect(screen.getByRole('article', { name: 'Proposal p1' })).toBeTruthy();
});

it('пустое состояние не показывается при предложениях; без них — как раньше', () => {
  ready({ proposals: [makeProposal('p1')] });
  const { unmount } = render(<AgentsView bridge={createFakeBridge()} />);
  expect(screen.getByRole('heading', { name: S.parleyAgents.proposals.title })).toBeTruthy();
  expect(screen.queryByText(S.parleyAgents.empty)).toBeNull();
  unmount();
  ready({ proposals: [] });
  render(<AgentsView bridge={createFakeBridge()} />);
  expect(screen.getByText(S.parleyAgents.empty)).toBeTruthy();
});
