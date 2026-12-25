import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { toast } from 'sonner';
import type { DispatchView, ScheduleView } from '@parley/protocol';
import { setAppLocale } from '../../shared/app-locale.js';
import { S } from '../../shared/strings.js';
import { workKey } from '../../shared/work-keys.js';
import { useHostStore } from '../store/host.js';
import { useProvidersStore } from '../store/providers.js';
import { useBoardStore } from '../board/board-store.js';
import { tabId } from '../layout/ids.js';
import { useLayoutStore } from '../layout/store.js';
import { findTab } from '../layout/tree.js';
import { createFakeBridge } from '../test-utils/fake-bridge.js';
import { TooltipProvider } from '../ui/tooltip.js';
import { resetParleyAgents, useParleyAgentsStore } from './agents-store.js';
import { makeRun, makeSchedule, SCHEDULE_NOW } from './fixtures.js';
import { runStateText } from './run-text.js';
import { ScheduleList, type ScheduleCapabilities } from './ScheduleList.js';
import { everyText, scheduleStateText } from './schedule-text.js';

vi.mock('sonner', () => ({ toast: vi.fn() }));

const L = S.parleyAgents.schedules;
const CAN: ScheduleCapabilities = { save: true, set: true, remove: true, run: true, cancel: true, history: true };
const BUDGET = { spentMinutes: 42, reservedMinutes: 0, limitMinutes: 180 };

function setup(schedules: ScheduleView[], patch: { can?: ScheduleCapabilities; readFailed?: boolean; budget?: typeof BUDGET | null } = {}) {
  const bridge = createFakeBridge();
  bridge.setHandler('agents.schedules', () => ({ schedules, budget: BUDGET }));
  bridge.setHandler('agents.runs', () => ({ runs: [] }));
  bridge.setHandler('agents.setSchedule', () => ({ ok: true }));
  bridge.setHandler('agents.deleteSchedule', () => ({ ok: true }));
  bridge.setHandler('agents.runScheduleNow', () => ({ kind: 'run', runId: 'run-1' }));
  bridge.setHandler('agents.cancelRun', () => ({ ok: true }));
  const onNew = vi.fn();
  const onEdit = vi.fn();
  const view = render(<ScheduleList bridge={bridge} schedules={schedules} budget={patch.budget === undefined ? BUDGET : patch.budget}
    readFailed={patch.readFailed ?? false} can={patch.can ?? CAN} onNew={onNew} onEdit={onEdit} />, { wrapper: TooltipProvider });
  return { bridge, onNew, onEdit, ...view };
}
const calls = (bridge: ReturnType<typeof createFakeBridge>, method: string) => bridge.calls.filter(call => call.method === method);
const pauseToggle = () => screen.getByRole<HTMLButtonElement>('switch', { name: `${L.pause}: Night Watch` });
const resumeButton = () => screen.getByRole<HTMLButtonElement>('button', { name: `${L.resume}: Night Watch` });
const openMenu = (name = 'Night Watch') => {
  fireEvent.keyDown(screen.getByRole('button', { name: `${L.menu}: ${name}` }), { key: 'ArrowDown' });
  return within(screen.getByRole('menu'));
};
const runButton = () => screen.getByRole<HTMLButtonElement>('button', { name: L.runNow });
const selectAction = (name: string) => fireEvent.click(openMenu().getByRole('menuitem', { name }));

beforeEach(() => {
  resetParleyAgents();
  useHostStore.setState({ status: { state: 'connected', hostVersion: '1', methods: ['agents.schedules', 'agents.runs', 'agents.runScheduleNow'] } });
  vi.mocked(toast).mockClear();
  useLayoutStore.setState({ activeWorkKey: null, layouts: {}, hydrated: {}, pending: {} });
  useBoardStore.getState().setFilter({ kind: 'all' });
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'], now: SCHEDULE_NOW });
});
afterEach(() => {
  cleanup();
  setAppLocale('en');
  vi.useRealTimers();
  useHostStore.setState({ status: { state: 'connecting' } });
  useProvidersStore.setState({ providers: [] });
});

it.each([
  ['codex', 'Codex'],
  ['qwen', 'Qwen Code'],
  ['kimi', 'Kimi Code'],
])('строка Reads показывает сохранённый провайдер %s, его модель и подсказку по фокусу', async (provider, label) => {
  useProvidersStore.setState({ providers: [{ id: provider, label, available: true, version: null, limits: null }] });
  const { bridge } = setup([makeSchedule('s1', { provider, model: 'selected-model', lastRun: makeRun('r1', { provider: 'claude' }) })]);
  const row = within(document.querySelector('[data-schedule]') as HTMLElement);
  const icon = row.getByRole('img', { name: label });
  expect(icon.querySelector('img[data-agent-icon]')).toBeTruthy();
  expect(row.getByText(/selected-model/)).toBeTruthy();
  expect(row.queryByText(label)).toBeNull();
  expect(icon.tabIndex).toBe(0);
  act(() => icon.focus());
  expect(document.activeElement).toBe(icon);
  expect(screen.getByRole('tooltip').textContent).toBe(label);
  act(() => runButton().focus());
  expect(screen.queryByRole('tooltip')).toBeNull();
  await act(async () => { fireEvent.click(runButton()); });
  expect(calls(bridge, 'agents.runScheduleNow').map(call => call.params)).toEqual([{ id: 's1' }]);
});

it('в заголовке блока — строка расхода из ответа хоста; без расхода строки нет', () => {
  setup([makeSchedule('s1')]);
  expect(screen.getByRole('heading', { name: L.title })).toBeTruthy();
  expect(screen.getByText(L.budget(42, 180))).toBeTruthy();
  cleanup();
  setup([makeSchedule('s1')], { budget: null });
  expect(document.querySelector('[data-schedule-budget]')).toBeNull();
});

it('расход показан целыми минутами, резерв — вверх и в той же строке; без резерва строка прежняя', () => {
  setup([makeSchedule('s1')], { budget: { spentMinutes: 0.16921666666666668, reservedMinutes: 9.2, limitMinutes: 180 } });
  expect(document.querySelector('[data-schedule-budget]')?.textContent).toBe('Unattended time, last 24 hours: 0 of 180 min · 10 min reserved for runs waiting or under way');
  cleanup();
  setup([makeSchedule('s1')], { budget: { spentMinutes: 41.6, reservedMinutes: 0, limitMinutes: 180 } });
  expect(document.querySelector('[data-schedule-budget]')?.textContent).toBe('Unattended time, last 24 hours: 42 of 180 min');
});

it('таблица: агент, проект, интервал, состояние и последний итог', () => {
  const last = makeRun('r1', { scheduleId: 's1', state: 'skipped', reason: 'daily-budget', createdAt: '2026-12-07T11:55:00.000Z' });
  const schedule = makeSchedule('s1', { task: 'Line one\nLine two', lastRun: last });
  setup([schedule]);
  const row = document.querySelector('[data-schedule="s1"]') as HTMLElement;
  expect(within(row).getByText('Night Watch')).toBeTruthy();
  expect(row.querySelector('[data-schedule-every]')?.textContent).toBe(everyText(30));
  expect(row.querySelector('[data-schedule-status]')?.textContent).toBe(scheduleStateText(schedule, SCHEDULE_NOW));
  expect(row.querySelector('[data-schedule-task]')?.getAttribute('title')).toBe('Line one\nLine two');
  // Ближайший запуск и «никогда не спрашивают» стоят рядом со списком.
  expect(within(screen.getByRole('complementary', { name: L.nextRunsTitle })).getByText('Night Watch')).toBeTruthy();
  expect(row.querySelector('[data-schedule-last]')?.textContent).toBe(L.lastRun(runStateText(last), S.time.minutes(5)));
});

it('без запусков — «No runs yet»; пропуск показан своей причиной', () => {
  setup([makeSchedule('s1')]);
  expect(screen.getByText(L.noRuns)).toBeTruthy();
});

it('пустой список — подсказка, кнопка New schedule вызывает onNew', () => {
  const { onNew } = setup([]);
  expect(screen.getByText(L.empty)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: L.newSchedule }));
  expect(onNew).toHaveBeenCalledTimes(1);
});

it('кнопок без методов хоста нет', () => {
  setup([makeSchedule('s1')], { can: { save: false, set: false, remove: false, run: false, cancel: false, history: false } });
  expect(screen.queryAllByRole('button')).toEqual([]);
});

it('пауза на ходу: слова причины, «Resume» вместо «Pause», «next run in» нет', () => {
  const paused = makeSchedule('s1', { state: 'paused', pauseReason: 'agent-changed' });
  setup([paused]);
  expect(screen.getByText(scheduleStateText(paused, SCHEDULE_NOW))).toBeTruthy();
  expect(screen.queryByText(/next run in/)).toBeNull();
  expect(screen.queryByRole('switch', { name: `${L.pause}: Night Watch` })).toBeNull();
  expect(resumeButton()).toBeTruthy();
});

it.each([
  ['en', 'paused · review this schedule and save it again', 'Review'],
  ['ru', 'на паузе · проверьте расписание и сохраните его заново', 'Проверить'],
] as const)('старый таймер Session (%s) предлагает пересохранение, запуск и Resume недоступны', (locale, reason, review) => {
  setAppLocale(locale);
  const labels = S.parleyAgents.schedules;
  const { bridge, onEdit } = setup([makeSchedule('s1', { state: 'paused', pauseReason: 'resave-required' })]);
  expect(screen.getByText(reason)).toBeTruthy();
  expect(screen.queryByRole('button', { name: `${labels.resume}: Night Watch` })).toBeNull();
  const run = screen.getByRole<HTMLButtonElement>('button', { name: labels.runNow });
  expect(run.disabled).toBe(true);
  expect(run.title).toBe(reason);
  fireEvent.click(run);
  fireEvent.click(screen.getByRole('button', { name: `${review}: Night Watch` }));
  expect(onEdit.mock.calls).toEqual([['s1']]);
  expect(calls(bridge, 'agents.runScheduleNow')).toHaveLength(0);
  expect(calls(bridge, 'agents.setSchedule')).toHaveLength(0);
});

it('Pause зовёт agents.setSchedule сразу, без вопроса, и перечитывает список', async () => {
  const { bridge } = setup([makeSchedule('s1')]);
  fireEvent.click(pauseToggle());
  await waitFor(() => expect(calls(bridge, 'agents.setSchedule')).toHaveLength(1));
  expect(calls(bridge, 'agents.setSchedule')[0]!.params).toEqual({ id: 's1', state: 'paused' });
  expect(document.querySelector('[data-schedule-confirm]')).toBeNull();
  await waitFor(() => expect(calls(bridge, 'agents.schedules')).toHaveLength(1));
});

it('Resume зовёт agents.setSchedule с active', async () => {
  const { bridge } = setup([makeSchedule('s1', { state: 'paused', pauseReason: 'failures' })]);
  fireEvent.click(resumeButton());
  await waitFor(() => expect(calls(bridge, 'agents.setSchedule')).toHaveLength(1));
  expect(calls(bridge, 'agents.setSchedule')[0]!.params).toEqual({ id: 's1', state: 'active' });
});

it('Edit отдаёт id расписания', () => {
  const { onEdit } = setup([makeSchedule('s1')]);
  selectAction(L.edit);
  expect(onEdit).toHaveBeenCalledWith('s1');
});

it('Delete спрашивает: называет агента, проект и интервал, говорит про прошлые запуски; безопасная кнопка в фокусе; ничего не вызвано', () => {
  const { bridge } = setup([makeSchedule('s1')]);
  selectAction(L.delete);
  const group = document.querySelector('[data-schedule-confirm]') as HTMLElement;
  expect(group.textContent).toContain(L.deleteConfirm('Night Watch', '/tmp/proj', everyText(30)));
  expect(group.textContent).toContain('Past runs stay in the list');
  expect(document.activeElement).toBe(within(group).getByRole('button', { name: L.cancel }));
  expect(calls(bridge, 'agents.deleteSchedule')).toHaveLength(0);
  fireEvent.click(within(group).getByRole('button', { name: L.cancel }));
  expect(document.querySelector('[data-schedule-confirm]')).toBeNull();
  expect(calls(bridge, 'agents.deleteSchedule')).toHaveLength(0);
});

it('подтверждённое удаление зовёт agents.deleteSchedule', async () => {
  const { bridge } = setup([makeSchedule('s1')]);
  selectAction(L.delete);
  fireEvent.click(screen.getByRole('button', { name: L.deleteConfirmButton }));
  await waitFor(() => expect(calls(bridge, 'agents.deleteSchedule')).toHaveLength(1));
  expect(calls(bridge, 'agents.deleteSchedule')[0]!.params).toEqual({ id: 's1' });
});

it('видимый Run now передаёт только id и блокирует повторный клик', async () => {
  const { bridge } = setup([makeSchedule('s1', { model: 'sonnet' })]);
  let finish!: () => void;
  bridge.setHandler('agents.runScheduleNow', () => new Promise(resolve => {
    finish = () => resolve({ kind: 'run', runId: 'run-1' });
  }));
  const button = runButton();
  fireEvent.click(button);
  fireEvent.click(button);
  expect(button.disabled).toBe(true);
  expect(calls(bridge, 'agents.runScheduleNow').map(call => call.params)).toEqual([{ id: 's1' }]);
  expect(calls(bridge, 'agents.runNow')).toHaveLength(0);
  await act(async () => finish());
  expect(screen.getByRole('status').textContent).toBe(L.runStarted);
});

it.each([
  { running: true },
  { state: 'paused', pauseReason: 'agent-changed' },
  { expiresAt: '2026-12-07T11:59:59.000Z' },
] as const)('Run now недоступен для занятого, приостановленного или истёкшего таймера %j', patch => {
  const { bridge } = setup([makeSchedule('s1', patch)]);
  expect(runButton().disabled).toBe(true);
  fireEvent.click(runButton());
  expect(calls(bridge, 'agents.runScheduleNow')).toHaveLength(0);
});

it('Resume не посылает запрос, если первый запуск совпадает с окончанием срока', () => {
  const { bridge } = setup([makeSchedule('s1', {
    state: 'paused', pauseReason: 'expired', when: { every: 10_080 }, expiresDays: 7,
  })]);
  const button = resumeButton();
  expect(button.disabled).toBe(true);
  expect(screen.getByText(L.form.problems.afterExpiry)).toBeTruthy();
  fireEvent.click(button);
  expect(calls(bridge, 'agents.setSchedule')).toHaveLength(0);
});

it('отказ хоста при Run now, Pause, Resume и Delete — его слова в строке', async () => {
  const sentence = 'This agent already has a run in progress.';
  const host = () => { throw { code: 'conflict', message: sentence }; };
  const { bridge } = setup([makeSchedule('s1')]);
  bridge.setHandler('agents.runScheduleNow', host);
  bridge.setHandler('agents.setSchedule', host);
  bridge.setHandler('agents.deleteSchedule', host);
  fireEvent.click(runButton());
  expect((await screen.findByRole('alert')).textContent).toBe(sentence);
  fireEvent.click(pauseToggle());
  await waitFor(() => expect(calls(bridge, 'agents.setSchedule')).toHaveLength(1));
  expect((await screen.findByRole('alert')).textContent).toBe(sentence);
  selectAction(L.delete);
  fireEvent.click(screen.getByRole('button', { name: L.deleteConfirmButton }));
  await waitFor(() => expect(calls(bridge, 'agents.deleteSchedule')).toHaveLength(1));
  expect((await screen.findByRole('alert')).textContent).toBe(sentence);
  // Строка осталась и снова доступна.
  expect(pauseToggle().disabled).toBe(false);
});

it('чужая ошибка без метки хоста — фраза каталога для действия', async () => {
  const { bridge } = setup([makeSchedule('s1')]);
  bridge.setHandler('agents.setSchedule', () => { throw new Error("Error invoking remote method 'x'"); });
  fireEvent.click(pauseToggle());
  expect((await screen.findByRole('alert')).textContent).toBe(L.failed.pause);
});

it('два быстрых клика дают один запрос', async () => {
  const { bridge } = setup([makeSchedule('s1')]);
  const pause = pauseToggle();
  fireEvent.click(pause);
  fireEvent.click(pause);
  await waitFor(() => expect(calls(bridge, 'agents.setSchedule')).toHaveLength(1));
  await act(async () => { await Promise.resolve(); });
  expect(calls(bridge, 'agents.setSchedule')).toHaveLength(1);
});

it('сбой чтения расписаний — одна строка, прежний список остаётся', () => {
  setup([makeSchedule('s1')], { readFailed: true });
  expect(screen.getByRole('alert').textContent).toBe(L.readFailed);
  expect(document.querySelector('[data-schedule="s1"]')).not.toBeNull();
});

it('время до запуска обновляется раз в минуту без опроса хоста', async () => {
  const { bridge, container } = setup([makeSchedule('s1')]);
  const status = (): string => container.querySelector('[data-schedule-status]')?.textContent ?? '';
  const before = status();
  await act(async () => { vi.advanceTimersByTime(60_000); });
  expect(status()).not.toBe(before);
  expect(status()).toBe(scheduleStateText(makeSchedule('s1'), SCHEDULE_NOW + 60_000));
  expect(bridge.calls).toEqual([]);
});

it('ответ запроса после ухода строки ничего не трогает', async () => {
  let release!: () => void;
  const { bridge, rerender } = setup([makeSchedule('s1')]);
  bridge.setHandler('agents.setSchedule', () => new Promise<{ ok: true }>(done => { release = () => done({ ok: true }); }));
  fireEvent.click(pauseToggle());
  await waitFor(() => expect(calls(bridge, 'agents.setSchedule')).toHaveLength(1));
  rerender(<ScheduleList bridge={bridge} schedules={[]} budget={BUDGET} readFailed={false} can={CAN} onNew={() => {}} onEdit={() => {}} />);
  const loads = calls(bridge, 'agents.schedules').length;
  await act(async () => { release(); await Promise.resolve(); });
  // Строки нет, поэтому перечитывание не затевается из ушедшей строки.
  expect(calls(bridge, 'agents.schedules').length).toBe(loads);
  expect(useParleyAgentsStore.getState().schedulesFailed).toBe(false);
});

const alive = (patch: Partial<ScheduleView> = {}): ScheduleView =>
  makeSchedule('s1', { running: true, aliveRunId: 'r1', lastRun: makeRun('r1', { scheduleId: 's1', state: 'running', startedAt: '2026-12-07T11:58:00.000Z' }), ...patch });

it('«Cancel run» есть только у строки с живым запуском, названным хостом, и методом хоста', () => {
  setup([makeSchedule('s1')]);
  expect(openMenu().queryByRole('menuitem', { name: L.cancelRun })).toBeNull();
  cleanup();
  // Без `aliveRunId` кнопки нет, даже если последняя запись есть.
  setup([alive({ aliveRunId: null })]);
  expect(openMenu().queryByRole('menuitem', { name: L.cancelRun })).toBeNull();
  cleanup();
  // Живой запуск без последней записи — кнопка есть: окно не смотрит на `lastRun`.
  setup([alive({ lastRun: null })]);
  expect(openMenu().getByRole('menuitem', { name: L.cancelRun })).toBeTruthy();
  cleanup();
  setup([alive()], { can: { ...CAN, cancel: false } });
  expect(openMenu().queryByRole('menuitem', { name: L.cancelRun })).toBeNull();
  cleanup();
  setup([alive()]);
  expect(openMenu().getByRole('menuitem', { name: L.cancelRun })).toBeTruthy();
});

it('«Cancel run» зовёт agents.cancelRun с id живого запуска, без вопроса, и перечитывает список', async () => {
  const { bridge } = setup([alive()]);
  selectAction(L.cancelRun);
  await waitFor(() => expect(calls(bridge, 'agents.cancelRun')).toHaveLength(1));
  expect(calls(bridge, 'agents.cancelRun')[0]!.params).toEqual({ runId: 'r1' });
  expect(document.querySelector('[data-schedule-confirm]')).toBeNull();
  await waitFor(() => expect(calls(bridge, 'agents.schedules')).toHaveLength(1));
});

it('«Cancel run» шлёт aliveRunId, а не id последней записи, когда последняя — пропуск', async () => {
  const skipped = makeRun('r2', { scheduleId: 's1', state: 'skipped', reason: 'previous-run-alive' });
  const { bridge } = setup([alive({ aliveRunId: 'r-queued', lastRun: skipped })]);
  selectAction(L.cancelRun);
  await waitFor(() => expect(calls(bridge, 'agents.cancelRun')).toHaveLength(1));
  expect(calls(bridge, 'agents.cancelRun')[0]!.params).toEqual({ runId: 'r-queued' });
});

it('«Cancel run»: ответ { ok: false } показывает фразу каталога и перечитывает список', async () => {
  const { bridge } = setup([alive()]);
  bridge.setHandler('agents.cancelRun', () => ({ ok: false }));
  selectAction(L.cancelRun);
  await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(L.failed.cancelRun));
  await waitFor(() => expect(calls(bridge, 'agents.schedules')).toHaveLength(1));
});

it('отказ хоста при «Cancel run» — его слова в строке; без слов хоста — фраза каталога', async () => {
  const sentence = 'This run already ended.';
  const { bridge } = setup([alive()]);
  bridge.setHandler('agents.cancelRun', () => { throw { code: 'conflict', message: sentence }; });
  selectAction(L.cancelRun);
  expect((await screen.findByRole('alert')).textContent).toBe(sentence);
  bridge.setHandler('agents.cancelRun', () => { throw new Error("Error invoking remote method 'x'"); });
  selectAction(L.cancelRun);
  await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(L.failed.cancelRun));
});

it('пауза с идущим запуском говорит об этом в строке; без запуска строка прежняя', () => {
  const paused = alive({ state: 'paused', pauseReason: 'human' });
  setup([paused]);
  expect(document.querySelector('[data-schedule-status]')?.textContent).toBe('paused · a run is still going');
  expect(resumeButton()).toBeTruthy();
  expect(openMenu().getByRole('menuitem', { name: L.cancelRun })).toBeTruthy();
});

it('«Delete» при живом запуске добавляет к вопросу фразу про него; без запуска её нет', () => {
  setup([alive()]);
  selectAction(L.delete);
  expect(document.querySelector('[data-schedule-confirm]')?.textContent).toContain(L.deleteRunning);
  cleanup();
  setup([makeSchedule('s1')]);
  selectAction(L.delete);
  expect(document.querySelector('[data-schedule-confirm]')?.textContent).not.toContain(L.deleteRunning);
});

it('«Run now» в пути не выключает Pause и Delete', async () => {
  let release!: () => void;
  const { bridge } = setup([makeSchedule('s1')]);
  bridge.setHandler('agents.runScheduleNow', () => new Promise(resolve => {
    release = () => resolve({ kind: 'run', runId: 'run-2' });
  }));
  fireEvent.click(runButton());
  expect(runButton().disabled).toBe(true);
  const menu = openMenu();
  expect(menu.getByRole('menuitem', { name: L.delete }).getAttribute('aria-disabled')).not.toBe('true');
  fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
  fireEvent.click(pauseToggle());
  await waitFor(() => expect(calls(bridge, 'agents.setSchedule')).toHaveLength(1));
  await act(async () => release());
});

it('блок «On schedule»: заголовок без линии слева, бюджет и строки на линии', () => {
  setup([makeSchedule('s1')]);
  const section = document.querySelector('[data-schedules]')!;
  const heading = within(section as HTMLElement).getByRole('heading', { name: L.title });
  expect(heading.closest('[class*="border-l"]')).toBeNull();
  // Группа по работе: без названия в сторе — имя проекта, «Add» нет.
  expect(within(screen.getByRole('region', { name: L.inWorkspace('proj') })).queryByRole('button', { name: `${L.add}: proj` })).toBeNull();
});

it('таблица имеет заголовки, выключатель и меню действий по возможностям хоста', () => {
  setup([makeSchedule('s1')], { can: { ...CAN, remove: false, run: false } });
  expect(screen.getByRole('complementary', { name: L.nextRunsTitle })).toBeTruthy();
  expect(pauseToggle().getAttribute('aria-checked')).toBe('true');
  expect(openMenu().getAllByRole('menuitem').map(item => item.textContent)).toEqual([L.edit, L.history]);
});

it('Run now таймера Session шлёт id и открывает созданную карточку через уведомление', async () => {
  useParleyAgentsStore.setState({ agents: [
    { stem: 'a', id: 'parley:a', name: 'Night Watch', description: 'd', tools: [], hash: 'h', mode: 'session', color: 'clay' },
  ] });
  const { bridge } = setup([makeSchedule('s1', { workId: 'w-2', startWithoutMe: true })]);
  bridge.setHandler('agents.runScheduleNow', () => ({ kind: 'card', cardId: 'b-031', dispatchId: 'bd1' }));
  fireEvent.click(runButton());
  // Ветка карточки ничего не меняет в DOM, а `setInterval` подменён: `waitFor` из testing-library не перепроверил бы.
  await vi.waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
  expect(calls(bridge, 'agents.runScheduleNow').map(call => call.params)).toEqual([{ id: 's1' }]);
  expect(calls(bridge, 'agents.runs')).toHaveLength(0);
  const [message, options] = vi.mocked(toast).mock.calls[0]!;
  const F = S.parleyAgents.runs.form;
  expect(message).toBe(F.cardCreated('b-031'));
  expect(options?.action).toMatchObject({ label: F.openBoard });
  const key = workKey('/tmp/proj', 'w-2');
  useLayoutStore.getState().hydrate(key, null);
  const action = options?.action;
  if (action == null || typeof action !== 'object' || !('onClick' in action)) throw new Error('Expected an Open board action');
  action.onClick({} as Parameters<typeof action.onClick>[0]);
  expect(useLayoutStore.getState().activeWorkKey).toBe(key);
  expect(findTab(useLayoutStore.getState().layouts[key]!, tabId.board())).toBeTruthy();
  expect(useBoardStore.getState().cardToOpen).toEqual({ projectPath: '/tmp/proj', id: 'b-031' });
});

const dispatch: DispatchView = {
  id: 'bd1', cardProjectPath: '/tmp/proj', workProjectPath: '/tmp/proj', cardId: 'b-031', workId: 'w-2',
  trigger: 'rule:review', target: { kind: 'role', role: 'parley:a' }, provider: 'claude', model: null, worktree: false,
  prompt: 'Review this card', state: 'done', reason: null, detail: 'Reviewed', startAt: '2026-12-07T11:55:00Z',
  attempts: 1, label: null, runRef: null, lastSeenAt: null, doneAt: '2026-12-07T11:56:00Z',
  createdAt: '2026-12-07T11:55:00Z', updatedAt: '2026-12-07T11:56:00Z',
};

it('правило колонки показывает следующий триггер и последний итог диспетчера, без Run now', () => {
  const { bridge } = setup([makeSchedule('s1', { name: 'Review rule', kind: 'column', when: null, columnKey: 'review', lastDispatch: dispatch })]);
  expect(document.querySelector('[data-schedule-task]')?.textContent).toContain('Night Watch · ');
  expect(screen.getByText(L.entersColumn(S.board.columns.review))).toBeTruthy();
  expect(screen.getByText(L.nextCard)).toBeTruthy();
  expect(screen.getByText(L.lastRun(L.dispatchStates.done, S.time.minutes(5)))).toBeTruthy();
  const menu = openMenu('Review rule');
  expect(screen.queryByRole('button', { name: L.runNow })).toBeNull();
  expect(menu.getByRole('menuitem', { name: L.history })).toBeTruthy();
  expect(calls(bridge, 'agents.runScheduleNow')).toHaveLength(0);
});

it('History объединяет записи Reads и диспетчера от новых к старым', async () => {
  const { bridge } = setup([makeSchedule('s1')]);
  bridge.setHandler('agents.scheduleHistory', () => ({
    runs: [makeRun('run-1', { summary: 'Read the files', createdAt: '2026-12-07T11:40:00Z' })], dispatches: [dispatch],
  }));
  selectAction(L.history);
  const dialog = await screen.findByRole('dialog', { name: L.historyTitle('Night Watch') });
  await within(dialog).findByText('Read the files');
  const items = within(dialog).getAllByRole('listitem');
  expect(items).toHaveLength(2);
  expect(within(items[0]!).getByText(`${L.dispatchEntry} b-031 · ${L.dispatchStates.done}`)).toBeTruthy();
  expect(within(items[0]!).getByText('Reviewed')).toBeTruthy();
  expect(within(items[1]!).getByText('Read the files')).toBeTruthy();
  expect(calls(bridge, 'agents.scheduleHistory').map(call => call.params)).toEqual([{ scheduleId: 's1' }]);
});
