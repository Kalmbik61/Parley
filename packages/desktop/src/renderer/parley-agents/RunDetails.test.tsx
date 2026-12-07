import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { S } from '../../shared/strings.js';
import { useProvidersStore } from '../store/providers.js';
import { createFakeBridge } from '../test-utils/fake-bridge.js';
import { resetParleyAgents, useParleyAgentsStore } from './agents-store.js';
import { makeDetail, makeRun } from './fixtures.js';
import { RunDetails } from './RunDetails.js';
import { runStateText } from './run-text.js';

const D = S.parleyAgents.runs.details;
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
  expect(screen.getByText(D.tools(2))).toBeTruthy();
  expect(screen.getByText('read_file')).toBeTruthy();
  expect(screen.getByText('git_log')).toBeTruthy();
  expect(screen.getByText(D.toolFailed)).toBeTruthy();
});

it('без usage строк расхода нет; без вызовов — «No tool calls»; без итога — подпись', async () => {
  setup(makeDetail('r1', { state: 'done', startedAt: '2026-12-07T10:00:00.000Z', endedAt: '2026-12-07T10:00:05.000Z' }));
  await screen.findByText(D.noTools);
  expect(screen.queryByText(D.cost)).toBeNull();
  expect(screen.queryByText(D.tokens)).toBeNull();
  expect(screen.getByText(D.noSummary)).toBeTruthy();
});

it('отмена и перезапуск хоста: причина словами; у законченного запуска кнопки Cancel нет', async () => {
  setup(makeDetail('r1', { state: 'interrupted', reason: 'host-restart' }));
  await screen.findByText(S.parleyAgents.runs.reasons['host-restart']!);
  expect(screen.queryByRole('button', { name: D.cancel })).toBeNull();
});

it('у идущего запуска Cancel вызывает agents.cancelRun', async () => {
  const { bridge } = setup(makeDetail('r1', { state: 'running', startedAt: new Date().toISOString() }));
  fireEvent.click(await screen.findByRole('button', { name: D.cancel }));
  await waitFor(() => expect(bridge.calls.filter(call => call.method === 'agents.cancelRun').map(call => call.params)).toEqual([{ runId: 'r1' }]));
});

it('у ждущего запуска Cancel есть; отказ отмены показан', async () => {
  const { bridge } = setup(makeDetail('r1', { state: 'queued' }));
  bridge.setHandler('agents.cancelRun', () => { throw new Error('boom'); });
  fireEvent.click(await screen.findByRole('button', { name: D.cancel }));
  expect((await screen.findByRole('alert')).textContent).toBe(D.cancelFailed);
});

it('смена строки запуска в списке перечитывает подробности', async () => {
  useParleyAgentsStore.setState({ runs: [makeRun('r1', { state: 'queued' })] });
  const { bridge } = setup(makeDetail('r1', { state: 'queued' }));
  await screen.findByRole('button', { name: D.cancel });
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

it('провайдер: известный показан названием, неизвестный — id; модель рядом', async () => {
  useProvidersStore.setState({ providers: [{ id: 'claude', label: 'Claude Code' } as never] });
  setup(makeDetail('r1', { provider: 'claude', model: 'opus' }));
  await screen.findByText('Claude Code · opus');
  cleanup();
  setup(makeDetail('r1', { provider: 'mystery', model: null }));
  await screen.findByText('mystery');
});

it('прокручиваемый список полей гасит нижний край маской, а запас внизу той же высоты', async () => {
  const bridge = createFakeBridge();
  bridge.setHandler('agents.run', () => ({ run: makeDetail('r1', { state: 'done' }) }));
  render(<RunDetails bridge={bridge} runId="r1" onClose={() => {}} />);
  await screen.findByRole('heading', { level: 2 });
  const list = document.querySelector('dl') as HTMLElement;
  expect(list.className).toContain('overflow-y-auto');
  expect(list.className).toContain('[mask-image:linear-gradient(to_bottom,black_calc(100%_-_1.5rem),transparent)]');
  expect(list.className).toContain('pb-6');
});
