import { act, cleanup, fireEvent, render as renderView, screen, waitFor, within } from '@testing-library/react';
import type { ReactElement } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { S } from '../../shared/strings.js';
import { useProvidersStore } from '../store/providers.js';
import { createFakeBridge } from '../test-utils/fake-bridge.js';
import { TooltipProvider } from '../ui/tooltip.js';
import { resetParleyAgents, useParleyAgentsStore } from './agents-store.js';
import { makeDetail, makeRun } from './fixtures.js';
import { RunDetails } from './RunDetails.js';
import type { RunStep } from './RunSteps.js';
import { runStateText } from './run-text.js';

const D = S.parleyAgents.runs.details;
const render = (ui: ReactElement) => renderView(ui, { wrapper: TooltipProvider });
beforeEach(() => { resetParleyAgents(); useProvidersStore.setState({ providers: [] }); });
afterEach(cleanup);

function setup(detail: ReturnType<typeof makeDetail> | null) {
  const bridge = createFakeBridge();
  bridge.setHandler('agents.run', () => ({ run: detail }));
  bridge.setHandler('agents.cancelRun', () => ({ ok: true }));
  const onClose = vi.fn();
  const { container } = render(<RunDetails bridge={bridge} runId="r1" onClose={onClose} />);
  return { bridge, onClose, container };
}

it('итог целиком, причина словами, длительность, расход и вызовы инструментов', async () => {
  const summary = `${'Long summary. '.repeat(40)}END`;
  const detail = makeDetail('r1', {
    state: 'failed', reason: 'no-result', summary, toolCalls: 2,
    startedAt: '2026-12-07T10:00:00.000Z', endedAt: '2026-12-07T10:02:30.000Z',
    usage: { inputTokens: 1200, outputTokens: 340, costUsd: 0.0123 },
    toolRefs: [{ tool: 'read_file', ok: true, at: 1 }, { tool: 'git_log', ok: false, at: 2 }],
  });
  const { container } = setup(detail);
  await screen.findByText(runStateText(detail));
  expect(container.textContent).toContain(summary);
  expect(screen.getByText(S.parleyAgents.runs.reasons['no-result']!)).toBeTruthy();
  expect(screen.getByText('3m')).toBeTruthy(); // 150 с: formatDuration округляет до минут
  expect(screen.getByText(S.parleyAgents.runs.details.costValue(0.0123))).toBeTruthy();
  expect(screen.getByText(/in, .* out/)).toBeTruthy();
  fireEvent.mouseDown(screen.getByRole('tab', { name: D.tabs.steps }), { button: 0 });
  expect(screen.getByText(D.tools(2))).toBeTruthy();
  expect(screen.getByText('read_file')).toBeTruthy();
  expect(screen.getByText('git_log')).toBeTruthy();
  expect(screen.getByText(D.toolFailed)).toBeTruthy();
});

it('без usage строк расхода нет; без вызовов — пустая вкладка Steps; без итога — подпись', async () => {
  setup(makeDetail('r1', { state: 'done', startedAt: '2026-12-07T10:00:00.000Z', endedAt: '2026-12-07T10:00:05.000Z' }));
  await screen.findByText(D.noSummary);
  expect(screen.queryByText(D.cost)).toBeNull();
  expect(screen.queryByText(D.tokens)).toBeNull();
  fireEvent.mouseDown(screen.getByRole('tab', { name: D.tabs.steps }), { button: 0 });
  expect(screen.getByText(D.journal.empty)).toBeTruthy();
});

it('отмена и перезапуск хоста: причина словами; у законченного запуска кнопки Stop нет', async () => {
  setup(makeDetail('r1', { state: 'interrupted', reason: 'host-restart' }));
  await screen.findByText(S.parleyAgents.runs.reasons['host-restart']!);
  expect(screen.queryByRole('button', { name: D.stop })).toBeNull();
});

it('у идущего запуска Stop вызывает agents.cancelRun', async () => {
  const { bridge } = setup(makeDetail('r1', { state: 'running', startedAt: new Date().toISOString() }));
  fireEvent.click(await screen.findByRole('button', { name: D.stop }));
  await waitFor(() => expect(bridge.calls.filter(call => call.method === 'agents.cancelRun').map(call => call.params)).toEqual([{ runId: 'r1' }]));
});

it('у ждущего запуска Stop есть; отказ отмены показан', async () => {
  const { bridge } = setup(makeDetail('r1', { state: 'queued' }));
  bridge.setHandler('agents.cancelRun', () => { throw new Error('boom'); });
  fireEvent.click(await screen.findByRole('button', { name: D.stop }));
  expect((await screen.findByRole('alert')).textContent).toBe(D.stopFailed);
});

it('смена строки запуска в списке перечитывает подробности', async () => {
  useParleyAgentsStore.setState({ runs: [makeRun('r1', { state: 'queued' })] });
  const { bridge } = setup(makeDetail('r1', { state: 'queued' }));
  await screen.findByRole('button', { name: D.stop });
  const calls = (): number => bridge.calls.filter(call => call.method === 'agents.run').length;
  expect(calls()).toBe(1);
  bridge.setHandler('agents.run', () => ({ run: makeDetail('r1', { state: 'done', summary: 'All good' }) }));
  useParleyAgentsStore.setState({ runs: [makeRun('r1', { state: 'done' })] });
  await screen.findByText('All good');
  expect(calls()).toBe(2);
});

it('запуска нет — сообщение и Back; Back закрывает', async () => {
  const { onClose } = setup(null);
  await screen.findByText(D.gone);
  fireEvent.click(screen.getByRole('button', { name: D.back }));
  expect(onClose).toHaveBeenCalled();
});

it('длительность законченного запуска: секунды до минуты, дальше общий формат', async () => {
  setup(makeDetail('r1', { state: 'done', startedAt: '2026-12-07T10:00:00.000Z', endedAt: '2026-12-07T10:00:12.000Z' }));
  await screen.findByText(D.seconds(12));
});

it('запуск без старта: длительность — тире', async () => {
  setup(makeDetail('r1', { state: 'interrupted', reason: 'cancelled', startedAt: null }));
  // Тире есть и в значке состояния «прервано» (`AgentStateDot`, как у закрытой сессии): ищем его в поле «Duration».
  const field = (await screen.findByText(D.duration)).parentElement as HTMLElement;
  expect(within(field).getByText(D.notStarted)).toBeTruthy();
});

it('провайдер: значок подписан названием, неизвестный — id; модель рядом', async () => {
  useProvidersStore.setState({ providers: [{ id: 'claude', label: 'Claude Code' } as never] });
  setup(makeDetail('r1', { provider: 'claude', model: 'opus' }));
  const icon = await screen.findByRole('img', { name: 'Claude Code' });
  expect(icon.querySelector('img')?.getAttribute('src')).toMatch(/claude\.svg$/);
  expect(screen.getByText('opus')).toBeTruthy();
  fireEvent.mouseDown(screen.getByRole('tab', { name: D.tabs.task }), { button: 0 });
  const task = within(screen.getByRole('tabpanel', { name: D.tabs.task }));
  expect(task.getByRole('img', { name: 'Claude Code' })).toBeTruthy();
  expect(task.getByText('opus')).toBeTruthy();
  expect(task.getByText('Look around')).toBeTruthy();
  cleanup();
  setup(makeDetail('r1', { provider: 'mystery', model: null }));
  const fallback = await screen.findByRole('img', { name: 'mystery' });
  expect(fallback.textContent).toBe('M');
});

it('поля прокручиваются, нижний край остаётся читаемым', async () => {
  const bridge = createFakeBridge();
  bridge.setHandler('agents.run', () => ({ run: makeDetail('r1', { state: 'done' }) }));
  render(<RunDetails bridge={bridge} runId="r1" onClose={() => {}} />);
  await screen.findByRole('heading', { level: 2 });
  const list = screen.getByRole('tabpanel', { name: D.tabs.result });
  expect(list.className).toContain('overflow-y-auto');
  expect(list.className).not.toContain('mask-image');
});

it('новые шаги и завершение текущего обновляют журнал, не сворачивая раскрытую строку', async () => {
  const bridge = createFakeBridge();
  const startedAt = Date.now() - 90_000;
  const first: RunStep = {
    seq: 1, kind: 'tool', tool: 'git_show', input: '{"commit":"abc"}', output: null,
    ok: null, startedAt: startedAt + 100, durationMs: null,
  };
  let steps: RunStep[] = [first];
  bridge.setHandler('agents.run', () => ({ run: makeDetail('r1', { state: 'running', startedAt: new Date(startedAt).toISOString() }) }));
  bridge.setHandler('agents.runSteps', () => ({ steps }));
  render(<RunDetails bridge={bridge} runId="r1" stepsAvailable initialTab="steps" onClose={() => {}} />);

  const row = await screen.findByRole('button', { name: /git_show/ });
  expect(screen.getByText(D.progress(1, 1, 10))).toBeTruthy();
  fireEvent.click(row);
  expect(row.getAttribute('aria-expanded')).toBe('true');
  expect(screen.getByText('{"commit":"abc"}')).toBeTruthy();
  expect(screen.getByText(D.journal.inProgress)).toBeTruthy();

  steps = [
    { ...first, ok: true, durationMs: 400, output: 'commit output' },
    { ...first, seq: 2, tool: 'read_file', startedAt: startedAt + 900, input: '{"path":"README.md"}' },
  ];
  act(() => bridge.emit('agents.changed', { what: 'run-steps', runId: 'other-run' }));
  expect(bridge.calls.filter(call => call.method === 'agents.runSteps')).toHaveLength(1);
  act(() => bridge.emit('agents.changed', { what: 'run-steps', runId: 'r1' }));
  const added = await screen.findByRole('button', { name: /read_file/ });
  expect(added.getAttribute('aria-expanded')).toBe('false');
  expect(screen.getByRole('button', { name: /git_show/ })).toBe(row);
  expect(row.getAttribute('aria-expanded')).toBe('true');
  expect(screen.getByText('commit output').closest('dl')?.hidden).toBe(false);
  expect(screen.getByText(D.progress(2, 1, 10))).toBeTruthy();
  expect(bridge.calls.filter(call => call.method === 'agents.runSteps').map(call => call.params)).toEqual([{ runId: 'r1' }, { runId: 'r1' }]);
  fireEvent.click(row);
  expect(row.getAttribute('aria-expanded')).toBe('false');
});

it('поздний ответ чтения шагов не заменяет более новый журнал', async () => {
  const bridge = createFakeBridge();
  bridge.setHandler('agents.run', () => ({ run: makeDetail('r1') }));
  const step: RunStep = { seq: 1, kind: 'note', tool: null, input: null, output: 'Remember this', ok: null, startedAt: 1, durationMs: null };
  let finishInitial!: (value: { steps: RunStep[] }) => void;
  bridge.setHandler('agents.runSteps', () => new Promise<{ steps: RunStep[] }>(resolve => { finishInitial = resolve; }));
  render(<RunDetails bridge={bridge} runId="r1" stepsAvailable initialTab="steps" onClose={() => {}} />);
  await screen.findByText(D.journal.loading);
  bridge.setHandler('agents.runSteps', () => ({ steps: [step] }));
  act(() => bridge.emit('agents.changed', { what: 'run-steps', runId: 'r1' }));
  const note = await screen.findByRole('button', { name: new RegExp(D.journal.note) });
  await act(async () => { finishInitial({ steps: [] }); });
  expect(screen.getByRole('button', { name: new RegExp(D.journal.note) })).toBe(note);
});
