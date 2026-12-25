import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Result } from '@parley/protocol';
import { setAppLocale } from '../../shared/app-locale.js';
import { DEFAULT_UI } from '../../shared/ui-types.js';
import { S } from '../../shared/strings.js';
import { createFakeBridge } from '../test-utils/fake-bridge.js';
import { chooseOption, installRadixSelectPolyfills } from '../test-utils/radix-select.js';
import { makeWork } from '../test-utils/work-fixtures.js';
import { useUiStore } from '../store/ui.js';
import { useWorksStore } from '../store/works.js';
import { resetParleyAgents, useParleyAgentsStore } from './agents-store.js';
import { makeSchedule } from './fixtures.js';
import { ScheduleForm } from './ScheduleForm.js';
import { runsPerDay } from './schedule-text.js';

installRadixSelectPolyfills();
const L = S.parleyAgents.schedules.form;
const R = S.parleyAgents.runs.form;
type Row = Result<'providers.list'>['providers'][number];
const row = (patch: Record<string, unknown>): Row => ({ available: true, ...patch }) as unknown as Row;
const PROVIDERS: Row[] = [
  row({ id: 'claude', label: 'Claude', agentRuns: false, agentModes: { reads: { ok: true }, session: { ok: false, reason: 'Unavailable' }, own: { ok: false, reason: 'Unavailable' } }, models: [{ id: 'opus', label: 'Opus' }, { id: 'sonnet', label: 'Sonnet' }] }),
  row({ id: 'codex', label: 'Codex', agentRuns: true, agentModes: { reads: { ok: false, reason: 'Update Codex to 0.99 or newer.' }, session: { ok: true }, own: { ok: true } }, models: [{ id: 'gpt', label: 'GPT' }] }),
];

function setup(id: string | null = null, providers: Row[] = PROVIDERS) {
  const bridge = createFakeBridge();
  bridge.setHandler('providers.list', () => ({ providers }));
  bridge.setHandler('agents.saveSchedule', () => ({ id: 's-new' }));
  bridge.setHandler('agents.schedules', () => ({ schedules: [], budget: { spentMinutes: 0, reservedMinutes: 0, limitMinutes: 180 } }));
  const onClose = vi.fn();
  const view = render(<ScheduleForm bridge={bridge} id={id} onClose={onClose} />);
  return { bridge, onClose, ...view };
}
const task = (value: string): void => { fireEvent.change(screen.getByLabelText(R.task), { target: { value } }); };
const preset = (key: keyof typeof L.presets): HTMLElement => screen.getByRole('button', { name: L.presets[key] });
const every = (value: string): void => {
  if (screen.queryByLabelText(L.every) === null) fireEvent.click(preset('other'));
  fireEvent.change(screen.getByLabelText(L.every), { target: { value } });
};
const save = (): HTMLButtonElement => screen.getByRole('button', { name: L.save }) as HTMLButtonElement;
const saveCalls = (bridge: ReturnType<typeof createFakeBridge>) => bridge.calls.filter(call => call.method === 'agents.saveSchedule');
const ready = async (): Promise<void> => { await screen.findByRole('combobox', { name: R.provider }); };

beforeEach(() => {
  resetParleyAgents();
  useParleyAgentsStore.setState({
    agents: [
      { stem: 'a', id: 'parley:a', name: 'Night Watch', description: 'd', tools: [], hash: 'h', mode: 'reads', color: 'clay' },
      { stem: 'b', id: 'parley:b', name: 'Day Watch', description: 'd', tools: [], hash: 'h', mode: 'reads', color: 'clay' },
    ],
  });
  useWorksStore.setState({ entries: [makeWork('w-1', { projectPath: '/tmp/proj-a' }), makeWork('w-2', { projectPath: '/tmp/proj-b' })] });
  useUiStore.setState({ ui: DEFAULT_UI, uiLoaded: true });
});
afterEach(() => {
  cleanup();
  setAppLocale('en');
});

it('поля: агент, проект, провайдер, модель, задача, интервал с единицей; строки о том, что расписание идёт, пока открыт Parley, и о сроке', async () => {
  setup();
  await ready();
  fireEvent.click(preset('other'));
  for (const name of [L.agent, R.project, R.provider, R.model, L.unit]) expect(screen.getByRole('combobox', { name }), name).toBeTruthy();
  expect(screen.getByLabelText(R.task)).toBeTruthy();
  expect(screen.getByLabelText(L.every)).toBeTruthy();
  // Заметки — одна приглушённая строка в нижней, неподвижной части формы (над «Save»), не в прокручиваемой области.
  const notes = document.querySelector('[data-schedule-notes]') as HTMLElement;
  expect(notes.textContent).toBe('Runs while Parley is open. Stops after 7 days. Resume extends it.');
  expect(notes.className).toContain('text-muted-foreground');
  const save = screen.getByRole('button', { name: L.save });
  expect(notes.parentElement).toBe(save.parentElement?.parentElement);
  expect(notes.closest('.overflow-y-auto')).toBeNull();
  expect(notes.textContent).not.toContain(L.editResets);
});

it('подпись под интервалом: около N запусков в сутки; меняется с числом и единицей', async () => {
  setup();
  await ready();
  every('60');
  expect(screen.getByText(L.perDay(runsPerDay(60)))).toBeTruthy();
  fireEvent.change(screen.getByLabelText(L.every), { target: { value: '15' } });
  expect(screen.getByText(L.perDay(96))).toBeTruthy();
  await chooseOption(screen.getByRole('combobox', { name: L.unit }), L.units.hours);
  expect(screen.getByText(L.perDay(runsPerDay(15 * 60)))).toBeTruthy();
});

it('строка о предельном времени в сутки: с расходом из стора — общий предел, без расхода — прежняя', async () => {
  useParleyAgentsStore.setState({ budget: { spentMinutes: 0, reservedMinutes: 0, limitMinutes: 180 } });
  setup();
  await ready();
  every('15');
  const line = document.querySelector('[data-schedule-per-day]') as HTMLElement;
  expect(line.textContent).toBe('about 96 runs a day; all schedules share 180 minutes a day');
  expect(line.textContent).toBe(L.perDay(96, 180));
  cleanup();
  useParleyAgentsStore.setState({ budget: null });
  setup();
  await ready();
  every('15');
  expect(document.querySelector('[data-schedule-per-day]')?.textContent).toBe('about 96 runs a day');
});

it('в нижней неподвижной части одна строка над кнопками: причина (alert), а пока причины нет — заметки', async () => {
  setup();
  await ready();
  task('Look');
  every('10');
  const problem = document.querySelector('[data-schedule-problem]') as HTMLElement;
  expect(problem.textContent).toBe(L.problems.tooShort(15));
  expect(problem.getAttribute('role')).toBe('alert');
  expect(problem.closest('.overflow-y-auto')).toBeNull();
  expect(problem.parentElement).toBe(save().parentElement?.parentElement);
  expect(document.querySelector('[data-schedule-notes]')).toBeNull();
  // Строка про запуски в сутки остаётся под полем, в прокручиваемой части.
  expect(document.querySelector('[data-schedule-per-day]')?.closest('.overflow-y-auto')).not.toBeNull();
  every('15');
  expect(document.querySelector('[data-schedule-problem]')).toBeNull();
  expect(document.querySelector('[data-schedule-notes]')).not.toBeNull();
});

it('интервал меньше 15 минут не даёт сохранить, объяснение под полем; 15 — даёт', async () => {
  const { bridge } = setup();
  await ready();
  task('Look');
  every('14');
  expect(save().disabled).toBe(true);
  expect(screen.getByRole('alert').textContent).toBe(L.problems.tooShort(15));
  fireEvent.click(save());
  expect(saveCalls(bridge)).toHaveLength(0);
  every('15');
  expect(save().disabled).toBe(false);
});

it('единицы пересчитываются в минуты: 1 час — 60, 7 дней — предел, 8 дней — отказ', async () => {
  const { bridge } = setup();
  await ready();
  task('Look');
  // По умолчанию выбран пресет Daily: число и единица есть только под «Other…».
  fireEvent.click(preset('other'));
  await chooseOption(screen.getByRole('combobox', { name: L.unit }), L.units.days);
  every('8');
  expect(save().disabled).toBe(true);
  expect(screen.getByRole('alert').textContent).toBe(L.problems.tooLong(7));
  every('7');
  expect(save().disabled).toBe(true);
  expect(screen.getByRole('alert').textContent).toMatch(/30 days/);
  fireEvent.click(screen.getByRole('button', { name: L.daysCount(30) }));
  expect(save().disabled).toBe(false);
  fireEvent.click(save());
  await waitFor(() => expect(saveCalls(bridge)).toHaveLength(1));
  expect(saveCalls(bridge)[0]!.params).toMatchObject({ when: { every: 10_080 } });
});

it('дробное число минут и пустой интервал не дают сохранить', async () => {
  setup();
  await ready();
  task('Look');
  every('20.5');
  expect(save().disabled).toBe(true);
  expect(screen.getByRole('alert').textContent).toBe(L.problems.whole);
  every('');
  expect(save().disabled).toBe(true);
});

it('пустая задача и задача длиннее 2000 знаков не дают сохранить', async () => {
  setup();
  await ready();
  every('30');
  expect(save().disabled).toBe(true);
  task('   ');
  expect(save().disabled).toBe(true);
  task('x'.repeat(2001));
  expect(save().disabled).toBe(true);
  expect(screen.getByRole('alert').textContent).toBe(L.problems.taskTooLong(2000));
  task('x'.repeat(2000));
  expect(save().disabled).toBe(false);
});

it('провайдеры без готовности agentModes.reads выключены, под ними слова хоста', async () => {
  setup();
  const trigger = await screen.findByRole('combobox', { name: R.provider });
  fireEvent.keyDown(trigger, { key: 'ArrowDown' });
  const codex = await screen.findByRole('option', { name: /Codex/ });
  expect(codex.getAttribute('aria-disabled')).toBe('true');
  expect(within(codex).getByText('Update Codex to 0.99 or newer.')).toBeTruthy();
});

it.each([
  ['codex', 'Codex'],
  ['qwen', 'Qwen Code'],
  ['kimi', 'Kimi Code'],
])('таймер Reads сохраняет провайдера %s и модель с пояснением песочницы', async (provider, label) => {
  const selected = row({
    id: provider, label, family: provider === 'kimi' ? null : provider,
    agentModes: { reads: { ok: true } },
    models: [{ id: 'selected-model', label: 'Selected model' }],
  });
  const { bridge } = setup(null, [PROVIDERS[0]!, selected]);
  await ready();
  expect(screen.getByText(L.permissions.reads)).toBeTruthy();
  await chooseOption(screen.getByRole('combobox', { name: R.provider }), label);
  fireEvent.change(screen.getByRole('combobox', { name: R.model }), { target: { value: 'selected-model' } });
  task('Look');
  const warning = screen.getByText(L.permissions.sandboxedReads);
  expect(warning.parentElement).toBe(save().closest('[data-dialog-footer]'));
  expect(warning.closest('.overflow-y-auto')).toBeNull();
  expect(screen.queryByText(L.permissions.reads)).toBeNull();
  expect(screen.queryByText(L.permissions.session)).toBeNull();
  fireEvent.click(save());
  await waitFor(() => expect(saveCalls(bridge)[0]?.params).toMatchObject({
    kind: 'timer', provider, model: 'selected-model',
  }));
  expect(saveCalls(bridge)[0]?.params).not.toHaveProperty('sessionAccess');
});

it('сохранение нового: saveSchedule с id null, агентом, проектом, задачей, провайдером, моделью и интервалом; список перечитан, форма закрыта', async () => {
  const { bridge, onClose } = setup();
  await ready();
  await chooseOption(screen.getByRole('combobox', { name: L.agent }), 'Day Watch');
  fireEvent.change(screen.getByRole('combobox', { name: R.model }), { target: { value: 'sonnet' } });
  task('Look');
  every('2');
  await chooseOption(screen.getByRole('combobox', { name: L.unit }), L.units.hours);
  fireEvent.click(save());
  await waitFor(() => expect(onClose).toHaveBeenCalled());
  expect(saveCalls(bridge)[0]!.params).toEqual({
    id: null, agent: 'b', projectPath: '/tmp/proj-a', task: 'Look', provider: 'claude', model: 'sonnet', when: { every: 120 }, name: null, kind: 'timer', columnKey: null,
    workId: 'w-1', expiresDays: 7, startWithoutMe: false,
  });
  expect(bridge.calls.some(call => call.method === 'agents.schedules')).toBe(true);
});

it('«Default» у модели: model уходит null', async () => {
  const { bridge } = setup();
  await ready();
  task('Look');
  every('30');
  fireEvent.click(save());
  await waitFor(() => expect(saveCalls(bridge)).toHaveLength(1));
  expect((saveCalls(bridge)[0]!.params as { model: unknown }).model).toBeNull();
});

it('правка: поля заполнены расписанием, интервал — в крупной единице; сохранение шлёт его id; есть строка про перезапуск отсчёта', async () => {
  useParleyAgentsStore.setState({ schedules: [makeSchedule('s1', { agent: 'b', task: 'Old task', everyMinutes: 120, when: { every: 120 }, model: 'opus', projectPath: '/tmp/proj-b' })] });
  const { bridge, onClose } = setup('s1');
  await ready();
  expect((screen.getByLabelText(R.task) as HTMLTextAreaElement).value).toBe('Old task');
  expect((screen.getByLabelText(L.every) as HTMLInputElement).value).toBe('2');
  expect(screen.getByRole('combobox', { name: L.unit }).textContent).toContain(L.units.hours);
  expect(screen.getByRole('combobox', { name: L.agent }).textContent).toContain('Day Watch');
  expect(document.querySelector('[data-schedule-notes]')?.textContent).toContain(L.editResets);
  fireEvent.click(save());
  await waitFor(() => expect(onClose).toHaveBeenCalled());
  expect(saveCalls(bridge)[0]!.params).toEqual({
    id: 's1', agent: 'b', projectPath: '/tmp/proj-b', task: 'Old task', provider: 'claude', model: 'opus', when: { every: 120 }, name: null, kind: 'timer', columnKey: null,
    workId: 'w-2', expiresDays: 7, startWithoutMe: false,
  });
});

it('проект правимого расписания остаётся в списке, даже если окну он больше не известен', async () => {
  useParleyAgentsStore.setState({ schedules: [makeSchedule('s1', { projectPath: '/tmp/forgotten' })] });
  setup('s1');
  await ready();
  fireEvent.keyDown(screen.getByRole('combobox', { name: R.project }), { key: 'ArrowDown' });
  expect((await screen.findAllByRole('option')).map(option => option.textContent)).toContain('forgotten');
});

it('отказ хоста показан его словами, форма остаётся и снова доступна', async () => {
  const { bridge, onClose } = setup();
  bridge.setHandler('agents.saveSchedule', () => { throw { code: 'conflict', message: 'You can have at most 20 schedules.' }; });
  await ready();
  task('Look');
  every('30');
  fireEvent.click(save());
  expect((await screen.findByText('You can have at most 20 schedules.')).getAttribute('role')).toBe('alert');
  expect(onClose).not.toHaveBeenCalled();
  expect(save().disabled).toBe(false);
});

it('чужая ошибка без метки хоста — общая фраза каталога', async () => {
  const { bridge } = setup();
  bridge.setHandler('agents.saveSchedule', () => { throw new Error("Error invoking remote method 'x'"); });
  await ready();
  task('Look');
  every('30');
  fireEvent.click(save());
  expect((await screen.findByText(L.failed))).toBeTruthy();
});

it('два быстрых клика дают один запрос', async () => {
  const { bridge } = setup();
  await ready();
  task('Look');
  every('30');
  const button = save();
  fireEvent.click(button);
  fireEvent.click(button);
  await waitFor(() => expect(saveCalls(bridge)).toHaveLength(1));
  await act(async () => { await Promise.resolve(); });
  expect(saveCalls(bridge)).toHaveLength(1);
});

it('расписание удалили, пока форма открыта: об этом сказано, сохранить нельзя, набранное не потеряно', async () => {
  useParleyAgentsStore.setState({ schedules: [makeSchedule('s1')] });
  const { bridge } = setup('s1');
  await ready();
  task('My new text');
  act(() => { useParleyAgentsStore.setState({ schedules: [] }); });
  expect(screen.getByText(L.gone)).toBeTruthy();
  expect(save().disabled).toBe(true);
  expect((screen.getByLabelText(R.task) as HTMLTextAreaElement).value).toBe('My new text');
  expect(saveCalls(bridge)).toHaveLength(0);
});

it('нет агентов: сообщение и сохранение выключено; Back закрывает без вызовов', async () => {
  useParleyAgentsStore.setState({ agents: [] });
  const { bridge, onClose } = setup();
  await ready();
  expect(screen.getByText(L.noAgents)).toBeTruthy();
  task('Look');
  every('30');
  expect(save().disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: L.back }));
  expect(onClose).toHaveBeenCalled();
  expect(saveCalls(bridge)).toHaveLength(0);
});

it('Weekdays и 09:00 отправляют календарные дни, имя и срок; превью содержит три даты', async () => {
  const { bridge } = setup();
  await ready();
  fireEvent.click(preset('weekdays'));
  fireEvent.change(screen.getByLabelText(L.at), { target: { value: '09:00' } });
  fireEvent.change(screen.getByLabelText(L.name), { target: { value: ' Morning check ' } });
  fireEvent.click(screen.getByRole('button', { name: L.daysCount(30) }));
  task('Check commits');
  const preview = document.querySelector('[data-schedule-preview]')?.textContent ?? '';
  expect(preview.split(' · ')).toHaveLength(4);
  fireEvent.click(save());
  await waitFor(() => expect(saveCalls(bridge)[0]?.params).toMatchObject({
    kind: 'timer', name: 'Morning check', when: { at: '09:00', days: [1, 2, 3, 4, 5] }, expiresDays: 30,
  }));
});

it('Reads не видит правило колонки', async () => {
  setup();
  await ready();
  expect(screen.getByRole('button', { name: L.timer })).toBeTruthy();
  expect(screen.queryByRole('button', { name: L.column })).toBeNull();
});

function addSession(): void {
  const agents = useParleyAgentsStore.getState().agents;
  useParleyAgentsStore.setState({ agents: [...agents, { ...agents[0]!, stem: 'reviewer', id: 'parley:reviewer', name: 'Reviewer', mode: 'session' }] });
}

it.each([
  ['Reviewer', 'reviewer', 'other', 15],
  ['Reviewer', 'reviewer', 'halfHour', 30],
  ['Bug fixer', 'fixer', 'hourly', 60],
] as const)('%s (%s) сохраняет таймер %s на %i минут', async (name, stem, interval, minutes) => {
  addSession();
  addOwn();
  const { bridge } = setup();
  await ready();
  await chooseOption(screen.getByRole('combobox', { name: L.agent }), name);
  task('Review');
  if (interval === 'other') {
    every('14');
    expect(save().disabled).toBe(true);
    expect(screen.getByRole('alert').textContent).toBe(L.problems.tooShort(15));
    every(String(minutes));
  } else {
    fireEvent.click(preset(interval));
  }
  expect(screen.queryByRole('checkbox', { name: 'Start without me' })).toBeNull();
  fireEvent.change(screen.getByRole('combobox', { name: R.model }), { target: { value: 'gpt' } });
  fireEvent.click(save());
  await waitFor(() => expect(saveCalls(bridge)[0]?.params).toMatchObject({
    agent: stem, provider: 'codex', model: 'gpt', workId: 'w-1', startWithoutMe: true, when: { every: minutes },
  }));
  if (stem === 'reviewer') expect(saveCalls(bridge)[0]?.params).toHaveProperty('sessionAccess', 'full');
  else expect(saveCalls(bridge)[0]?.params).not.toHaveProperty('sessionAccess');
});

it('пересохранение старого таймера Session подтверждает права и сохраняет выбор после providers.changed', async () => {
  addSession();
  useParleyAgentsStore.setState({ schedules: [makeSchedule('s1', {
    agent: 'reviewer', provider: 'codex', model: 'gpt', workId: 'w-1',
    state: 'paused', pauseReason: 'resave-required',
  })] });
  const { bridge } = setup('s1');
  await ready();
  const provider = screen.getByRole('combobox', { name: R.provider });
  const model = screen.getByRole('combobox', { name: R.model });
  expect(provider.textContent).toBe('Codex');
  expect((model as HTMLInputElement).value).toBe('gpt');
  const blocked = 'Session is unavailable for this CLI.';
  const list = (allowed: boolean) => PROVIDERS.map(entry => entry.id === 'codex'
    ? { ...entry, agentModes: { ...entry.agentModes!, session: allowed ? { ok: true as const } : { ok: false as const, reason: blocked } } }
    : entry);
  bridge.setHandler('providers.list', () => ({ providers: list(false) }));
  act(() => bridge.emit('providers.changed', { provider: 'codex' }));
  await screen.findByText(blocked);
  expect(provider.textContent).toContain('Codex');
  expect((model as HTMLInputElement).value).toBe('gpt');
  expect(save().disabled).toBe(true);
  expect(screen.getByText(L.permissions.session)).toBeTruthy();
  expect(saveCalls(bridge)).toHaveLength(0);
  bridge.setHandler('providers.list', () => ({ providers: list(true) }));
  act(() => bridge.emit('providers.changed', { provider: 'codex' }));
  await waitFor(() => expect(save().disabled).toBe(false));
  fireEvent.click(save());
  await waitFor(() => expect(saveCalls(bridge)[0]?.params).toMatchObject({
    id: 's1', provider: 'codex', model: 'gpt', sessionAccess: 'full',
  }));
});

it.each([
  ['en', 'On a timer or with Run now, the agent runs commands with your permissions, including network access and access outside the project, without asking.'],
  ['ru', 'По таймеру и кнопке «Запустить сейчас» агент выполняет команды с вашими правами и без запросов, с доступом к сети и за пределами проекта.'],
] as const)('подсказка таймера Session (%s) видна над кнопками вне прокрутки', async (locale, text) => {
  setAppLocale(locale);
  const F = S.parleyAgents.schedules.form;
  addSession();
  addOwn();
  setup();
  await screen.findByRole('combobox', { name: S.parleyAgents.runs.form.provider });
  expect(screen.getByText(F.permissions.reads)).toBeTruthy();
  expect(screen.queryByText(text)).toBeNull();
  const agent = screen.getByRole('combobox', { name: F.agent });
  await chooseOption(agent, 'Reviewer');
  const warning = screen.getByText(text);
  const saveButton = screen.getByRole('button', { name: F.save });
  expect(warning.closest('.overflow-y-auto')).toBeNull();
  expect(warning.parentElement).toBe(saveButton.closest('[data-dialog-footer]'));
  expect(warning).toBe(warning.parentElement?.querySelector('[data-schedule-permissions]'));
  expect(warning.compareDocumentPosition(saveButton) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: F.column }));
  expect(screen.getByRole('dialog').querySelector('[data-schedule-permissions]')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: F.timer }));
  await chooseOption(agent, 'Bug fixer');
  expect(screen.getByText(F.permissions.own)).toBeTruthy();
  expect(screen.queryByText(text)).toBeNull();
});

it.each([
  ['en', 'On a timer or with Run now, the agent runs commands directly in the project folder with your permissions, including network access and access outside the project, without asking.'],
  ['ru', 'По таймеру и кнопке «Запустить сейчас» агент выполняет команды прямо в папке проекта с вашими правами и без запросов, с доступом к сети и за пределами проекта.'],
] as const)('подсказка о папке Kimi (%s) следует за выбором провайдера сессионного таймера', async (locale, text) => {
  setAppLocale(locale);
  const F = S.parleyAgents.schedules.form;
  addSession();
  setup(null, [row({ id: 'kimi', label: 'Kimi Code', agentModes: { session: { ok: true } } }), ...PROVIDERS]);
  const provider = await screen.findByRole('combobox', { name: S.parleyAgents.runs.form.provider });
  expect(provider.textContent).toBe('Claude');
  await chooseOption(screen.getByRole('combobox', { name: F.agent }), 'Reviewer');
  expect(provider.textContent).toBe('Kimi Code');

  const footer = screen.getByRole('button', { name: F.save }).closest('[data-dialog-footer]');
  const warning = footer?.querySelector('[data-schedule-permissions]');
  expect(warning?.textContent).toBe(text);
  expect(warning?.closest('.overflow-y-auto')).toBeNull();
  await chooseOption(provider, 'Codex');
  expect(warning?.textContent).toBe(F.permissions.session);
  await chooseOption(provider, 'Kimi Code');
  expect(warning?.textContent).toBe(text);
  fireEvent.click(screen.getByRole('button', { name: F.column }));
  expect(footer?.querySelector('[data-schedule-permissions]')).toBeNull();
});

it.each(['claude', 'claude-team', 'codex', 'qwen', 'kimi', 'opencode', 'grok'])(
  'новый таймер Session сохраняет права и модель провайдера %s с обычным agentModes.session', async (provider) => {
    addSession();
    const { bridge } = setup(null, [row({
      id: provider, label: provider, agentModes: { session: { ok: true } },
      models: [{ id: 'selected-model', label: 'Selected model' }],
    })]);
    await ready();
    await chooseOption(screen.getByRole('combobox', { name: L.agent }), 'Reviewer');
    fireEvent.change(screen.getByRole('combobox', { name: R.model }), { target: { value: 'selected-model' } });
    task('Review');
    fireEvent.click(save());
    await waitFor(() => expect(saveCalls(bridge)[0]?.params).toMatchObject({
      id: null, kind: 'timer', provider, model: 'selected-model', sessionAccess: 'full',
    }));
  },
);

it('смена старого таймера Session на правило колонки не отправляет согласие', async () => {
  addSession();
  useParleyAgentsStore.setState({ schedules: [makeSchedule('s1', {
    agent: 'reviewer', provider: 'codex', workId: 'w-1', state: 'paused', pauseReason: 'resave-required',
  })] });
  const { bridge } = setup('s1');
  await ready();
  expect(screen.getByText(L.permissions.session)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: L.column }));
  fireEvent.change(screen.getByLabelText(L.rulePrompt), { target: { value: 'Review' } });
  fireEvent.click(save());
  await waitFor(() => expect(saveCalls(bridge)[0]?.params).toMatchObject({ id: 's1', kind: 'column', provider: 'codex' }));
  expect(saveCalls(bridge)[0]?.params).not.toHaveProperty('sessionAccess');
});

it('явный выбор нового провайдера сбрасывает сохранённую модель', async () => {
  useParleyAgentsStore.setState({ schedules: [makeSchedule('s1', { provider: 'claude', model: 'opus' })] });
  const codex = { ...PROVIDERS[1]!, agentModes: { ...PROVIDERS[1]!.agentModes!, reads: { ok: true as const } } };
  const { bridge } = setup('s1', [PROVIDERS[0]!, codex]);
  await ready();
  await chooseOption(screen.getByRole('combobox', { name: R.provider }), 'Codex');
  expect((screen.getByRole('combobox', { name: R.model }) as HTMLInputElement).value).toBe('');
  fireEvent.click(save());
  await waitFor(() => expect(saveCalls(bridge)[0]?.params).toMatchObject({ provider: 'codex', model: null }));
});

it('правка правила колонки сохраняет выбранное рабочее пространство, колонку и текст правила', async () => {
  addSession();
  useWorksStore.setState({ entries: [
    makeWork('w-1', { projectPath: '/tmp/proj-a', title: 'First work' }),
    makeWork('w-3', { projectPath: '/tmp/proj-a', title: 'Saved work' }),
  ] });
  useParleyAgentsStore.setState({ schedules: [makeSchedule('rule', {
    agent: 'reviewer', kind: 'column', when: null, columnKey: 'review', projectPath: '/tmp/proj-a', workId: 'w-3', provider: 'codex',
  })] });
  const { bridge } = setup('rule');
  await ready();
  expect(screen.getByRole('combobox', { name: R.workspace }).textContent).toContain('Saved work');
  expect(screen.queryByRole('checkbox', { name: 'Start without me' })).toBeNull();
  expect(screen.queryByRole('button', { name: L.presets.hourly })).toBeNull();
  await chooseOption(screen.getByRole('combobox', { name: L.columnKey }), S.board.columns.inProgress);
  fireEvent.change(screen.getByLabelText(L.rulePrompt), { target: { value: 'Check the card' } });
  fireEvent.click(save());
  await waitFor(() => expect(saveCalls(bridge)[0]?.params).toMatchObject({
    id: 'rule', kind: 'column', workId: 'w-3', columnKey: 'in-progress', when: null, task: 'Check the card',
  }));
});

function addOwn(): void {
  const agents = useParleyAgentsStore.getState().agents;
  useParleyAgentsStore.setState({ agents: [...agents, { ...agents[0]!, stem: 'fixer', id: 'parley:fixer', name: 'Bug fixer', mode: 'own' }] });
}

it('Р12 (11.5): правило колонки агента Own — только In progress', async () => {
  addOwn();
  const { bridge } = setup();
  await ready();
  await chooseOption(screen.getByRole('combobox', { name: L.agent }), 'Bug fixer');
  fireEvent.click(screen.getByRole('button', { name: L.column }));
  const columnField = screen.getByRole('combobox', { name: L.columnKey });
  expect(columnField.textContent).toContain(S.board.columns.inProgress);
  fireEvent.keyDown(columnField, { key: 'ArrowDown' });
  expect((await screen.findAllByRole('option')).map(option => option.textContent)).toEqual([S.board.columns.inProgress]);
  fireEvent.keyDown(screen.getByRole('listbox'), { key: 'Escape' });
  fireEvent.change(screen.getByLabelText(L.rulePrompt), { target: { value: 'Fix the card' } });
  fireEvent.click(save());
  await waitFor(() => expect(saveCalls(bridge)[0]?.params).toMatchObject({
    agent: 'fixer', kind: 'column', columnKey: 'in-progress', when: null, provider: 'codex', task: 'Fix the card',
  }));
});

it('Р12 (11.5): из меню колонки Own предлагается для In progress и не предлагается для Review', async () => {
  addSession();
  addOwn();
  const bridge = createFakeBridge();
  bridge.setHandler('providers.list', () => ({ providers: PROVIDERS }));
  render(<ScheduleForm bridge={bridge} id={null} columnRule={{ projectPath: '/tmp/proj-a', column: 'review' }} onClose={() => {}} />);
  await ready();
  fireEvent.keyDown(screen.getByRole('combobox', { name: L.agent }), { key: 'ArrowDown' });
  expect((await screen.findAllByRole('option')).map(option => option.textContent)).toEqual(['Reviewer']);
  cleanup();
  render(<ScheduleForm bridge={bridge} id={null} columnRule={{ projectPath: '/tmp/proj-a', column: 'in-progress' }} onClose={() => {}} />);
  await ready();
  fireEvent.keyDown(screen.getByRole('combobox', { name: L.agent }), { key: 'ArrowDown' });
  expect((await screen.findAllByRole('option')).map(option => option.textContent)).toEqual(['Reviewer', 'Bug fixer']);
});
