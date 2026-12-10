import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ScheduleView } from '@parley/protocol';
import { S } from '../../shared/strings.js';
import { createFakeBridge } from '../test-utils/fake-bridge.js';
import { resetParleyAgents, useParleyAgentsStore } from './agents-store.js';
import { BLOCK_BODY } from './block-style.js';
import { makeRun, makeSchedule, SCHEDULE_NOW } from './fixtures.js';
import { runStateText } from './run-text.js';
import { ScheduleList, type ScheduleCapabilities } from './ScheduleList.js';
import { everyText, scheduleStateText } from './schedule-text.js';

const L = S.parleyAgents.schedules;
const CAN: ScheduleCapabilities = { save: true, set: true, remove: true, run: true, cancel: true };
const BUDGET = { spentMinutes: 42, reservedMinutes: 0, limitMinutes: 180 };

function setup(schedules: ScheduleView[], patch: { can?: ScheduleCapabilities; readFailed?: boolean; budget?: typeof BUDGET | null } = {}) {
  const bridge = createFakeBridge();
  bridge.setHandler('agents.schedules', () => ({ schedules, budget: BUDGET }));
  bridge.setHandler('agents.runs', () => ({ runs: [] }));
  bridge.setHandler('agents.setSchedule', () => ({ ok: true }));
  bridge.setHandler('agents.deleteSchedule', () => ({ ok: true }));
  bridge.setHandler('agents.runNow', () => ({ kind: 'run', runId: 'run-1' }));
  bridge.setHandler('agents.cancelRun', () => ({ ok: true }));
  const onNew = vi.fn();
  const onEdit = vi.fn();
  const view = render(<ScheduleList bridge={bridge} schedules={schedules} budget={patch.budget === undefined ? BUDGET : patch.budget}
    readFailed={patch.readFailed ?? false} can={patch.can ?? CAN} onNew={onNew} onEdit={onEdit} />);
  return { bridge, onNew, onEdit, ...view };
}
const calls = (bridge: ReturnType<typeof createFakeBridge>, method: string) => bridge.calls.filter(call => call.method === method);
const button = (name: string) => screen.getByRole('button', { name: `${name}: Night Watch` });

beforeEach(() => { resetParleyAgents(); vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'], now: SCHEDULE_NOW }); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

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

it('строка: агент, проект и задача одной строкой, интервал, состояние и последний итог', () => {
  const last = makeRun('r1', { scheduleId: 's1', state: 'skipped', reason: 'daily-budget', createdAt: '2026-12-07T11:55:00.000Z' });
  const schedule = makeSchedule('s1', { task: 'Line one\nLine two', lastRun: last });
  setup([schedule]);
  const row = document.querySelector('[data-schedule="s1"]') as HTMLElement;
  expect(within(row).getByText('Night Watch')).toBeTruthy();
  expect(row.querySelector('[data-schedule-every]')?.textContent).toBe(everyText(30));
  expect(row.querySelector('[data-schedule-status]')?.textContent).toBe(scheduleStateText(schedule, SCHEDULE_NOW));
  const status = row.querySelector('[data-schedule-status]') as HTMLElement;
  expect(status.className).toContain('break-words');
  expect(status.className).not.toContain('truncate');
  const task = row.querySelector('[data-schedule-task]') as HTMLElement;
  expect(task.textContent).toBe('proj · Line one Line two');
  expect(task.className).toContain('truncate');
  expect(task.getAttribute('title')).toBe('/tmp/proj · Line one\nLine two');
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
  setup([makeSchedule('s1')], { can: { save: false, set: false, remove: false, run: false, cancel: false } });
  expect(screen.queryAllByRole('button')).toEqual([]);
});

it('пауза на ходу: слова причины, «Resume» вместо «Pause», «next run in» нет', () => {
  const paused = makeSchedule('s1', { state: 'paused', pauseReason: 'agent-changed' });
  setup([paused]);
  expect(screen.getByText(scheduleStateText(paused, SCHEDULE_NOW))).toBeTruthy();
  expect(screen.queryByText(/next run in/)).toBeNull();
  expect(screen.queryByRole('button', { name: `${L.pause}: Night Watch` })).toBeNull();
  expect(button(L.resume)).toBeTruthy();
});

it('Pause зовёт agents.setSchedule сразу, без вопроса, и перечитывает список', async () => {
  const { bridge } = setup([makeSchedule('s1')]);
  fireEvent.click(button(L.pause));
  await waitFor(() => expect(calls(bridge, 'agents.setSchedule')).toHaveLength(1));
  expect(calls(bridge, 'agents.setSchedule')[0]!.params).toEqual({ id: 's1', state: 'paused' });
  expect(document.querySelector('[data-schedule-confirm]')).toBeNull();
  await waitFor(() => expect(calls(bridge, 'agents.schedules')).toHaveLength(1));
});

it('Resume зовёт agents.setSchedule с active', async () => {
  const { bridge } = setup([makeSchedule('s1', { state: 'paused', pauseReason: 'failures' })]);
  fireEvent.click(button(L.resume));
  await waitFor(() => expect(calls(bridge, 'agents.setSchedule')).toHaveLength(1));
  expect(calls(bridge, 'agents.setSchedule')[0]!.params).toEqual({ id: 's1', state: 'active' });
});

it('Edit отдаёт id расписания', () => {
  const { onEdit } = setup([makeSchedule('s1')]);
  fireEvent.click(button(L.edit));
  expect(onEdit).toHaveBeenCalledWith('s1');
});

it('Delete спрашивает: называет агента, проект и интервал, говорит про прошлые запуски; безопасная кнопка в фокусе; ничего не вызвано', () => {
  const { bridge } = setup([makeSchedule('s1')]);
  fireEvent.click(button(L.delete));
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
  fireEvent.click(button(L.delete));
  fireEvent.click(screen.getByRole('button', { name: L.deleteConfirmButton }));
  await waitFor(() => expect(calls(bridge, 'agents.deleteSchedule')).toHaveLength(1));
  expect(calls(bridge, 'agents.deleteSchedule')[0]!.params).toEqual({ id: 's1' });
});

it('Run now на строке: агент, проект, задача, провайдер и модель расписания через agents.runNow', async () => {
  const { bridge } = setup([makeSchedule('s1', { model: 'sonnet' })]);
  fireEvent.click(button(L.runNow));
  await waitFor(() => expect(calls(bridge, 'agents.runNow')).toHaveLength(1));
  expect(calls(bridge, 'agents.runNow')[0]!.params).toEqual({ stem: 'a', projectPath: '/tmp/proj', task: 'Look around', provider: 'claude', model: 'sonnet' });
  expect(await screen.findByText(L.runStarted)).toBeTruthy();
  expect(calls(bridge, 'agents.runs').length).toBeGreaterThan(0);
});

it('без модели у расписания поле model не уходит', async () => {
  const { bridge } = setup([makeSchedule('s1')]);
  fireEvent.click(button(L.runNow));
  await waitFor(() => expect(calls(bridge, 'agents.runNow')).toHaveLength(1));
  expect(calls(bridge, 'agents.runNow')[0]!.params).not.toHaveProperty('model');
});

it('отказ хоста при Run now, Pause, Resume и Delete — его слова в строке', async () => {
  const sentence = 'This agent already has a run in progress.';
  const host = () => { throw { code: 'conflict', message: sentence }; };
  const { bridge } = setup([makeSchedule('s1')]);
  bridge.setHandler('agents.runNow', host);
  bridge.setHandler('agents.setSchedule', host);
  bridge.setHandler('agents.deleteSchedule', host);
  fireEvent.click(button(L.runNow));
  expect((await screen.findByRole('alert')).textContent).toBe(sentence);
  fireEvent.click(button(L.pause));
  await waitFor(() => expect(calls(bridge, 'agents.setSchedule')).toHaveLength(1));
  expect((await screen.findByRole('alert')).textContent).toBe(sentence);
  fireEvent.click(button(L.delete));
  fireEvent.click(screen.getByRole('button', { name: L.deleteConfirmButton }));
  await waitFor(() => expect(calls(bridge, 'agents.deleteSchedule')).toHaveLength(1));
  expect((await screen.findByRole('alert')).textContent).toBe(sentence);
  // Строка осталась и снова доступна.
  expect((button(L.pause) as HTMLButtonElement).disabled).toBe(false);
});

it('чужая ошибка без метки хоста — фраза каталога для действия', async () => {
  const { bridge } = setup([makeSchedule('s1')]);
  bridge.setHandler('agents.setSchedule', () => { throw new Error("Error invoking remote method 'x'"); });
  fireEvent.click(button(L.pause));
  expect((await screen.findByRole('alert')).textContent).toBe(L.failed.pause);
});

it('два быстрых клика дают один запрос', async () => {
  const { bridge } = setup([makeSchedule('s1')]);
  const pause = button(L.pause);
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
  fireEvent.click(button(L.pause));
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
  expect(screen.queryByRole('button', { name: `${L.cancelRun}: Night Watch` })).toBeNull();
  cleanup();
  // Без `aliveRunId` кнопки нет, даже если последняя запись есть.
  setup([alive({ aliveRunId: null })]);
  expect(screen.queryByRole('button', { name: `${L.cancelRun}: Night Watch` })).toBeNull();
  cleanup();
  // Живой запуск без последней записи — кнопка есть: окно не смотрит на `lastRun`.
  setup([alive({ lastRun: null })]);
  expect(button(L.cancelRun)).toBeTruthy();
  cleanup();
  setup([alive()], { can: { ...CAN, cancel: false } });
  expect(screen.queryByRole('button', { name: `${L.cancelRun}: Night Watch` })).toBeNull();
  cleanup();
  setup([alive()]);
  expect(button(L.cancelRun)).toBeTruthy();
});

it('«Cancel run» зовёт agents.cancelRun с id живого запуска, без вопроса, и перечитывает список', async () => {
  const { bridge } = setup([alive()]);
  fireEvent.click(button(L.cancelRun));
  await waitFor(() => expect(calls(bridge, 'agents.cancelRun')).toHaveLength(1));
  expect(calls(bridge, 'agents.cancelRun')[0]!.params).toEqual({ runId: 'r1' });
  expect(document.querySelector('[data-schedule-confirm]')).toBeNull();
  await waitFor(() => expect(calls(bridge, 'agents.schedules')).toHaveLength(1));
});

it('«Cancel run» шлёт aliveRunId, а не id последней записи, когда последняя — пропуск', async () => {
  const skipped = makeRun('r2', { scheduleId: 's1', state: 'skipped', reason: 'previous-run-alive' });
  const { bridge } = setup([alive({ aliveRunId: 'r-queued', lastRun: skipped })]);
  fireEvent.click(button(L.cancelRun));
  await waitFor(() => expect(calls(bridge, 'agents.cancelRun')).toHaveLength(1));
  expect(calls(bridge, 'agents.cancelRun')[0]!.params).toEqual({ runId: 'r-queued' });
});

it('«Cancel run»: ответ { ok: false } показывает фразу каталога и перечитывает список', async () => {
  const { bridge } = setup([alive()]);
  bridge.setHandler('agents.cancelRun', () => ({ ok: false }));
  fireEvent.click(button(L.cancelRun));
  await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(L.failed.cancelRun));
  await waitFor(() => expect(calls(bridge, 'agents.schedules')).toHaveLength(1));
});

it('отказ хоста при «Cancel run» — его слова в строке; без слов хоста — фраза каталога', async () => {
  const sentence = 'This run already ended.';
  const { bridge } = setup([alive()]);
  bridge.setHandler('agents.cancelRun', () => { throw { code: 'conflict', message: sentence }; });
  fireEvent.click(button(L.cancelRun));
  expect((await screen.findByRole('alert')).textContent).toBe(sentence);
  bridge.setHandler('agents.cancelRun', () => { throw new Error("Error invoking remote method 'x'"); });
  fireEvent.click(button(L.cancelRun));
  await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(L.failed.cancelRun));
});

it('пауза с идущим запуском говорит об этом в строке; без запуска строка прежняя', () => {
  const paused = alive({ state: 'paused', pauseReason: 'human' });
  setup([paused]);
  expect(document.querySelector('[data-schedule-status]')?.textContent).toBe('paused · a run is still going');
  expect(button(L.resume)).toBeTruthy();
  expect(button(L.cancelRun)).toBeTruthy();
});

it('«Delete» при живом запуске добавляет к вопросу фразу про него; без запуска её нет', () => {
  setup([alive()]);
  fireEvent.click(button(L.delete));
  expect(document.querySelector('[data-schedule-confirm]')?.textContent).toContain(L.deleteRunning);
  cleanup();
  setup([makeSchedule('s1')]);
  fireEvent.click(button(L.delete));
  expect(document.querySelector('[data-schedule-confirm]')?.textContent).not.toContain(L.deleteRunning);
});

it('«Run now» в пути не выключает Pause, Delete и Cancel run, а себя — выключает; второй «Run now» не уходит', async () => {
  let release!: () => void;
  const { bridge } = setup([alive()]);
  bridge.setHandler('agents.runNow', () => new Promise<{ kind: 'run'; runId: string }>(done => { release = () => done({ kind: 'run', runId: 'run-2' }); }));
  fireEvent.click(button(L.runNow));
  await waitFor(() => expect(calls(bridge, 'agents.runNow')).toHaveLength(1));
  expect((button(L.runNow) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(button(L.runNow));
  expect(calls(bridge, 'agents.runNow')).toHaveLength(1);
  expect((button(L.pause) as HTMLButtonElement).disabled).toBe(false);
  expect((button(L.delete) as HTMLButtonElement).disabled).toBe(false);
  expect((button(L.cancelRun) as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(button(L.pause));
  await waitFor(() => expect(calls(bridge, 'agents.setSchedule')).toHaveLength(1));
  await act(async () => { release(); await Promise.resolve(); });
});

it('блок «On schedule»: заголовок без линии слева, бюджет и строки на линии', () => {
  setup([makeSchedule('s1')]);
  const section = document.querySelector('[data-schedules]')!;
  const heading = within(section as HTMLElement).getByRole('heading', { name: L.title });
  expect(heading.closest('[class*="border-l"]')).toBeNull();
  const body = section.querySelector('[data-schedule-budget]')!.parentElement!;
  expect(BLOCK_BODY.split(' ').every(c => body.classList.contains(c))).toBe(true);
  expect(body.querySelector('[data-schedule]')).not.toBeNull();
});

const segments = (): string[] => Array.from(document.querySelectorAll('[data-schedule="s1"] [data-row-actions] button')).map(b => b.getAttribute('aria-label') ?? '');

it('блок действий: активное — Run now, Pause, Edit, Delete; у каждого сегмента title и нет видимого текста', () => {
  setup([makeSchedule('s1')]);
  expect(segments()).toEqual(['Run now', 'Pause', 'Edit', 'Delete'].map(w => `${w}: Night Watch`));
  expect(document.querySelectorAll('[data-schedule="s1"] [data-row-actions]').length).toBe(1);
  document.querySelectorAll('[data-schedule="s1"] [data-row-actions] button').forEach(b => {
    expect(b.getAttribute('title')).toBe((b.getAttribute('aria-label') ?? '').split(':')[0]);
    expect(b.textContent).toBe('');
  });
});

it('блок действий: у приостановленного Resume вместо Pause; с живым запуском Cancel run между Pause и Edit', () => {
  setup([makeSchedule('s1', { state: 'paused', pauseReason: 'user' })]);
  expect(segments()).toEqual(['Run now', 'Resume', 'Edit', 'Delete'].map(w => `${w}: Night Watch`));
  cleanup();
  setup([makeSchedule('s1', { running: true, aliveRunId: 'r9' })]);
  expect(segments()).toEqual(['Run now', 'Pause', 'Cancel run', 'Edit', 'Delete'].map(w => `${w}: Night Watch`));
});

it('блок действий: сегмент без возможности отсутствует; без всех — блока нет', () => {
  setup([makeSchedule('s1')], { can: { ...CAN, remove: false, run: false } });
  expect(segments()).toEqual(['Pause: Night Watch', 'Edit: Night Watch']);
  cleanup();
  setup([makeSchedule('s1')], { can: { save: false, set: false, remove: false, run: false, cancel: false } });
  expect(document.querySelector('[data-row-actions]')).toBeNull();
});
