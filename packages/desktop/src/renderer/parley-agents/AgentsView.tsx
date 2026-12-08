/** Вид вкладки «Agents»: шапка с «New agent» и значком Refresh справа, блок «On schedule», список агентов с «Run now», запуски и файлы, которые не удалось прочитать. */
import { useEffect, useState } from 'react';
import { Pencil, Play, RefreshCw } from 'lucide-react';
import type { AgentProposalView } from '@parley/protocol';
import type { ParleyBridge } from '../../shared/bridge.js';
import { S } from '../../shared/strings.js';
import { useHostStore } from '../store/host.js';
import { hostMethods } from '../lib/capabilities.js';
import { BLOCK, BLOCK_BODY, BLOCK_HEADING, BLOCKS_GAP } from './block-style.js';
import { AgentForm } from './AgentForm.js';
import { useParleyAgentsStore } from './agents-store.js';
import { ProposalStrip } from './ProposalStrip.js';
import { RowActions } from './RowActions.js';
import { RunDetails } from './RunDetails.js';
import { RunNowForm } from './RunNowForm.js';
import { RunsList } from './RunsList.js';
import { ScheduleForm } from './ScheduleForm.js';
import { ScheduleList } from './ScheduleList.js';

const BUTTON = 'shrink-0 rounded-md px-2 py-1 text-sm hover:bg-accent';
const ICON_BUTTON = 'ml-auto shrink-0 rounded-full p-1 text-muted-foreground outline-none transition-colors hover:bg-foreground/8 focus-visible:ring-2 focus-visible:ring-ring';

export interface AgentsViewProps {
  bridge: ParleyBridge;
}

export function AgentsView({ bridge }: AgentsViewProps): JSX.Element {
  const supported = useParleyAgentsStore(s => s.supported);
  const status = useParleyAgentsStore(s => s.status);
  const dir = useParleyAgentsStore(s => s.dir);
  const agents = useParleyAgentsStore(s => s.agents);
  const invalid = useParleyAgentsStore(s => s.invalid);
  const runs = useParleyAgentsStore(s => s.runs);
  const runsFailed = useParleyAgentsStore(s => s.runsFailed);
  const schedules = useParleyAgentsStore(s => s.schedules);
  const budget = useParleyAgentsStore(s => s.budget);
  const schedulesFailed = useParleyAgentsStore(s => s.schedulesFailed);
  const proposals = useParleyAgentsStore(s => s.proposals);
  const load = useParleyAgentsStore(s => s.load);
  const loadProposals = useParleyAgentsStore(s => s.loadProposals);
  const loadRuns = useParleyAgentsStore(s => s.loadRuns);
  const loadSchedules = useParleyAgentsStore(s => s.loadSchedules);
  const hostStatus = useHostStore(s => s.status);
  const methods = hostMethods(hostStatus);
  const canRun = methods.has('agents.runNow');
  const showRuns = methods.has('agents.runs');
  const showProposals = methods.has('agents.proposals');
  /** Блок расписаний есть, только если хост умеет `agents.schedules`; каждая кнопка — только если есть её метод. */
  const showSchedules = methods.has('agents.schedules');
  const scheduleCan = { save: methods.has('agents.saveSchedule'), set: methods.has('agents.setSchedule'), remove: methods.has('agents.deleteSchedule'), run: canRun, cancel: methods.has('agents.cancelRun') };
  /** Открытая форма: `'new'` — новый агент, строка — имя файла правимого; `null` — виден список. */
  /** Предложение, открытое в форме «Edit & add»; `null` — не открыто. */
  const [proposalForm, setProposalForm] = useState<AgentProposalView | null>(null);
  const [form, setForm] = useState<'new' | string | null>(null);
  /** Открытая форма расписания: `'new'` — новое, строка — id правимого; `null` — не открыта. */
  const [scheduleForm, setScheduleForm] = useState<'new' | string | null>(null);
  /** Имя файла агента, для которого открыт «Run now»; `null` — не открыт. */
  const [runNow, setRunNow] = useState<string | null>(null);
  /** Запуск, открытый в подробностях. */
  const [openRun, setOpenRun] = useState<string | null>(null);

  const listOnScreen = supported && form === null && proposalForm === null && scheduleForm === null && runNow === null && openRun === null;
  const refresh = (): void => { void load(bridge); if (showProposals) void loadProposals(bridge); if (showRuns) void loadRuns(bridge); if (showSchedules) void loadSchedules(bridge); };
  /** Пока на экране список, возврат в окно перечитывает то же, что Refresh; формы не трогаем. */
  useEffect(() => {
    if (!listOnScreen) return;
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  });

  if (!supported) {
    return <div className="p-(--space-4) text-sm text-muted-foreground">{S.parleyAgents.unavailable}</div>;
  }
  if (form !== null) return <AgentForm bridge={bridge} stem={form === 'new' ? null : form} onClose={() => setForm(null)} />;
  if (proposalForm !== null) return <AgentForm bridge={bridge} stem={null} proposal={proposalForm} onClose={() => setProposalForm(null)} />;
  if (scheduleForm !== null) return <ScheduleForm bridge={bridge} id={scheduleForm === 'new' ? null : scheduleForm} onClose={() => setScheduleForm(null)} />;
  if (runNow !== null) return <RunNowForm bridge={bridge} stem={runNow} onClose={() => setRunNow(null)} />;
  if (openRun !== null) return <RunDetails bridge={bridge} runId={openRun} onClose={() => setOpenRun(null)} />;
  const reason = (code: string): string => S.parleyAgents.reasons[code] ?? S.parleyAgents.unknownReason;
  const empty = status === 'ready' && agents.length === 0 && invalid.length === 0 && proposals.length === 0;

  return (
    <div className="flex h-full min-h-0 flex-col gap-3 p-(--space-3)">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <h2 className="shrink-0 font-heading text-lg">{S.parleyAgents.title}</h2>
        <button type="button" className={BUTTON} onClick={() => setForm('new')}>{S.parleyAgents.newAgent}</button>
        <button type="button" className={ICON_BUTTON} aria-label={S.parleyAgents.refresh} title={S.parleyAgents.refresh} onClick={refresh}>
          <RefreshCw aria-hidden size={14} />
        </button>
      </div>
      {dir !== null && <p className="truncate text-xs text-muted-foreground" title={dir}>{S.parleyAgents.folder(dir)}</p>}
      {status === 'loading' && <p className="text-sm text-muted-foreground">{S.parleyAgents.loading}</p>}
      {status === 'error' && <p role="alert" className="text-sm text-destructive">{S.parleyAgents.error}</p>}
      {empty && (
        <div className="flex flex-col gap-1 text-sm">
          <p>{S.parleyAgents.empty}</p>
          <p className="text-muted-foreground">{S.parleyAgents.emptyHint}</p>
        </div>
      )}
      <div className={`scrollbar-sleek flex min-h-0 flex-1 flex-col ${BLOCKS_GAP} overflow-y-auto pb-6 [mask-image:linear-gradient(to_bottom,black_calc(100%_-_1.5rem),transparent)]`}>
        <ProposalStrip bridge={bridge} proposals={proposals} onEdit={setProposalForm} />
        {showSchedules && <ScheduleList bridge={bridge} schedules={schedules} budget={budget} readFailed={schedulesFailed} can={scheduleCan}
          onNew={() => setScheduleForm('new')} onEdit={setScheduleForm} />}
        {agents.length > 0 && (
          <section aria-label={S.parleyAgents.listTitle} className={BLOCK}>
            <h3 className={BLOCK_HEADING}>{S.parleyAgents.listTitle}</h3>
            <div className={BLOCK_BODY}>
            <ul className="flex flex-col gap-2">
            {agents.map(agent => (
              <li key={agent.id} className="flex min-w-0 flex-col gap-1 rounded-lg bg-card p-2.5 text-sm" data-agent={agent.stem}>
                <span className="flex min-w-0 items-center gap-2">
                  <span className="min-w-0 flex-1 truncate font-medium" title={agent.name}>{agent.name}</span>
                  <RowActions actions={[
                    ...(canRun ? [{ key: 'run', icon: Play, title: S.parleyAgents.runs.runNow, label: `${S.parleyAgents.runs.runNow}: ${agent.name}`, onClick: () => setRunNow(agent.stem) }] : []),
                    { key: 'edit', icon: Pencil, title: S.parleyAgents.edit, label: `${S.parleyAgents.edit}: ${agent.name}`, onClick: () => setForm(agent.stem) },
                  ]} />
                </span>
                <span className="truncate text-muted-foreground" title={agent.description}>{agent.description}</span>
                <span className="flex min-w-0 flex-wrap gap-1 text-xs text-muted-foreground">
                  {agent.tools.length === 0
                    ? <span>{S.parleyAgents.noTools}</span>
                    : agent.tools.map(tool => (
                      <span key={tool} className="rounded-md bg-muted px-1.5 py-0.5">{S.parleyAgents.tools[tool] ?? tool}</span>
                    ))}
                </span>
              </li>
            ))}
            </ul>
            </div>
          </section>
        )}
        {showRuns && <RunsList runs={runs} agentName={(stem) => agents.find(a => a.stem === stem)?.name ?? stem} onOpen={setOpenRun} readFailed={runsFailed} />}
        {invalid.length > 0 && (
          <section aria-label={S.parleyAgents.invalidTitle} className={BLOCK}>
            <h3 className={BLOCK_HEADING}>{S.parleyAgents.invalidTitle}</h3>
            <ul className={BLOCK_BODY}>
              {invalid.map((row, index) => (
                <li key={`${row.file}:${index}`} className="truncate rounded-lg bg-card px-2.5 py-1.5 text-xs text-muted-foreground"
                  data-invalid={row.code} title={row.file === '' ? reason(row.code) : S.parleyAgents.invalidFile(row.file, reason(row.code))}>
                  {row.file === '' ? reason(row.code) : <><bdi>{row.file}</bdi>{S.parleyAgents.invalidFile('', reason(row.code))}</>}
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
    </div>
  );
}
