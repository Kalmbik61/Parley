/**
 * Стенд доски Flow на выдуманных задачах: `e2e/flow-board.spec.ts` открывает его в браузере, пока вкладки Flow в окне нет.
 * `?count=500&theme=dark&locale=ru`. Accept и Return меняют только фикстуру.
 */
import { createRoot } from 'react-dom/client';
import { useState, useSyncExternalStore } from 'react';
import type { BacklogSnapshot } from '@parley/protocol';
import { setAppLocale } from '../../src/shared/app-locale.js';
import { useDispatchStore } from '../../src/renderer/board/dispatch-store.js';
import type { BoardProject } from '../../src/renderer/board/board-model.js';
import { SuggestedStrip } from '../../src/renderer/board/SuggestedStrip.js';
import { useWorksStore } from '../../src/renderer/store/works.js';
import { TooltipProvider } from '../../src/renderer/ui/tooltip.js';
import { FlowBoard } from '../../src/renderer/flow/FlowBoard.js';
import type { TaskCardActions } from '../../src/renderer/flow/TaskCard.js';
import type { FlowTask } from '../../src/renderer/flow/task-model.js';
import { createTaskStore } from '../../src/renderer/flow/task-store.js';
import { TaskPanel } from '../../src/renderer/flow/TaskPanel.js';
import { FLOW_PROJECT, FLOW_PROJECT_ID, createFlowFixtureBridge, makeFlowFixture } from '../fixtures/flow-tasks.js';
import './harness.css';

const query = new URLSearchParams(location.search);
setAppLocale(query.get('locale') === 'ru' ? 'ru' : 'en');
document.documentElement.classList.toggle('dark', query.get('theme') === 'dark');

const fixture = makeFlowFixture(Number(query.get('count') ?? 50));
const bridge = createFlowFixtureBridge(fixture.tasks);
const store = createTaskStore(bridge, FLOW_PROJECT);
useWorksStore.setState({ entries: fixture.entries });
useDispatchStore.setState({ supported: true, rows: new Map([[FLOW_PROJECT, fixture.rows]]) });

const board = { call: async () => [], on: () => () => {} } as never;
const move = (task: FlowTask, column: FlowTask['column']): void => bridge.change(tasks => tasks.map(row => (row.id === task.id
  ? { ...row, column, version: row.version + 1, closed: column === 'done' ? { at: new Date().toISOString(), kind: 'accepted' as const } : null } : row)));
const actions: TaskCardActions = {
  onAccept: task => move(task, 'done'),
  onReturn: task => move(task, 'in-progress'),
  onMove: (task, to) => move(task, to),
  onPriority: (task, priority) => bridge.change(tasks => tasks.map(row => (row.id === task.id ? { ...row, priority, version: row.version + 1 } : row))),
};
const suggestion = { id: 'sg-1', kind: 'idea', title: 'Fixture suggestion', details: '', why: 'Seen in the fixture', workId: 'w-01', sessionId: 's-01', createdAt: '2026-12-20T09:00:00.000Z', status: 'pending' };
const project = {
  key: FLOW_PROJECT, projectPath: FLOW_PROJECT, paths: [FLOW_PROJECT], title: 'shop', inbox: false, live: true,
  snapshot: { projectPath: FLOW_PROJECT, version: 'v1', items: [], suggestions: [suggestion] } as unknown as BacklogSnapshot,
} as BoardProject;
const rules = { 'in-progress': [{ key: FLOW_PROJECT, project: 'shop', agent: 'Developer', open: () => {} }] };

function Harness(): JSX.Element {
  const state = useSyncExternalStore(store.subscribe, store.getState);
  const [openId, setOpenId] = useState<string | null>(null);
  const opened = state.tasks.find(task => task.id === openId);
  return (
    <TooltipProvider>
      <div className="h-full bg-background text-foreground">
        <FlowBoard bridge={board} projectPath={FLOW_PROJECT} tasks={state.tasks} status={state.status} offline={state.offline} today="2026-12-25"
          onRefresh={() => void store.refresh()} onAdd={() => { document.body.dataset['added'] = String(Number(document.body.dataset['added'] ?? 0) + 1); }} actions={{ ...actions, onOpen: task => setOpenId(task.id) }} rules={rules} suggestions={<SuggestedStrip bridge={board} projects={[project]} />}
          panel={opened && <TaskPanel bridge={bridge} board={board} projectId={FLOW_PROJECT_ID} projectPath={FLOW_PROJECT} task={opened} actions={actions}
            transferTargets={[{ projectId: 'p-other', title: 'docs' }]} onClose={() => setOpenId(null)} />} />
      </div>
    </TooltipProvider>
  );
}

createRoot(document.getElementById('root')!).render(<Harness />);
Object.assign(window, { fixtureBridge: bridge });
