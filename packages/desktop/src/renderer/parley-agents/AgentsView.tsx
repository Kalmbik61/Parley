/** Вид вкладки «Agents»: шапка с переключателем разделов и кнопкой «New agent», галерея агентов, запуски и расписания. */
import { useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { toast } from 'sonner';
import type { AgentProposalView, SessionRef } from '@parley/protocol';
import type { ParleyBridge } from '../../shared/bridge.js';
import { S } from '../../shared/strings.js';
import { useHostStore } from '../store/host.js';
import { useProvidersStore } from '../store/providers.js';
import { useUiStore } from '../store/ui.js';
import { hostMethods } from '../lib/capabilities.js';
import { ConfirmDialog } from '../components/dialogs/ConfirmDialog.js';
import type { AgentsSection } from '../../shared/ui-types.js';
import { BLOCK, BLOCK_BODY, BLOCK_HEADING, BLOCKS_GAP } from './block-style.js';
import { AgentForm } from './AgentForm.js';
import type { AgentInitialDraft } from './agent-draft.js';
import { AgentGallery } from './AgentGallery.js';
import { AgentStart } from './AgentStart.js';
import { useParleyAgentsStore } from './agents-store.js';
import { ProposalStrip } from './ProposalStrip.js';
import { RunDetails } from './RunDetails.js';
import { RunNowForm } from './RunNowForm.js';
import { hostSentence } from './run-text.js';
import { ActivityRuns, RunsList } from './RunsList.js';
import { ScheduleForm } from './ScheduleForm.js';
import { ScheduleList } from './ScheduleList.js';

const BUTTON = 'shrink-0 rounded-md px-2 py-1 text-sm hover:bg-accent';
const ICON_BUTTON = 'ml-auto shrink-0 rounded-full p-1 text-muted-foreground outline-none transition-colors hover:bg-foreground/8 focus-visible:ring-2 focus-visible:ring-ring';
const TAB = 'shrink-0 rounded-md px-2 py-1 text-sm text-muted-foreground hover:bg-accent';
const TAB_ON = 'shrink-0 rounded-md bg-card px-2 py-1 text-sm font-medium shadow-sm';

export interface AgentsViewProps {
  bridge: ParleyBridge;
}

export function AgentsView({ bridge }: AgentsViewProps): JSX.Element {
  const supported = useParleyAgentsStore(s => s.supported);
  const status = useParleyAgentsStore(s => s.status);
  const agents = useParleyAgentsStore(s => s.agents);
  const invalid = useParleyAgentsStore(s => s.invalid);
  const runs = useParleyAgentsStore(s => s.runs);
  const runsFailed = useParleyAgentsStore(s => s.runsFailed);
  const schedules = useParleyAgentsStore(s => s.schedules);
  const budget = useParleyAgentsStore(s => s.budget);
  const schedulesFailed = useParleyAgentsStore(s => s.schedulesFailed);
  const proposals = useParleyAgentsStore(s => s.proposals);
  const builder = useParleyAgentsStore(s => s.builder);
  const load = useParleyAgentsStore(s => s.load);
  const loadProposals = useParleyAgentsStore(s => s.loadProposals);
  const loadRuns = useParleyAgentsStore(s => s.loadRuns);
  const loadSchedules = useParleyAgentsStore(s => s.loadSchedules);
  const providers = useProvidersStore(s => s.providers);
  const hostStatus = useHostStore(s => s.status);
  const methods = hostMethods(hostStatus);
  const canRun = methods.has('agents.runNow');
  const showActivity = methods.has('agents.activity');
  const showRuns = showActivity || methods.has('agents.runs');
  const stepsAvailable = methods.has('agents.runSteps');
  const showProposals = methods.has('agents.proposals');
  const canBuild = showProposals && methods.has('sessions.create');
  const showSchedules = methods.has('agents.schedules');
  const scheduleCan = { save: methods.has('agents.saveSchedule'), set: methods.has('agents.setSchedule'), remove: methods.has('agents.deleteSchedule'), run: canRun, cancel: methods.has('agents.cancelRun'), history: methods.has('agents.scheduleHistory') };

  const agentsSection = useUiStore(s => s.ui.agentsSection);
  const patchUi = useUiStore(s => s.patchUi);
  const availableSections: AgentsSection[] = [
    'agents',
    ...(showRuns ? ['runs' as const] : []),
    ...(showSchedules ? ['schedules' as const] : []),
  ];
  const section = availableSections.includes(agentsSection) ? agentsSection : 'agents';
  const setSection = (next: AgentsSection): void => { patchUi({ agentsSection: next }); };

  const [proposalForm, setProposalForm] = useState<AgentProposalView | null>(null);
  const [closeBuilder, setCloseBuilder] = useState<SessionRef | null>(null);
  type FormTarget = { stem: string | null; initial?: AgentInitialDraft | undefined };
  const [form, setForm] = useState<FormTarget | null>(null);
  const [start, setStart] = useState(false);
  const [scheduleForm, setScheduleForm] = useState<'new' | string | null>(null);
  const [scheduleAgent, setScheduleAgent] = useState<string | null>(null);
  const [runNow, setRunNow] = useState<string | null>(null);
  const [openRun, setOpenRun] = useState<string | null>(null);

  const listOnScreen = supported && form === null && proposalForm === null && scheduleForm === null && runNow === null && openRun === null && !start && builder === null;
  const [activityRefresh, setActivityRefresh] = useState(0);
  const refresh = (): void => { void load(bridge); if (showProposals) void loadProposals(bridge); if (!showActivity && showRuns) void loadRuns(bridge); if (showSchedules) void loadSchedules(bridge); };
  useEffect(() => {
    if (!listOnScreen) return;
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  });

  if (!supported) {
    return <div className="p-(--space-4) text-sm text-muted-foreground">{S.parleyAgents.unavailable}</div>;
  }
  const builderProposal = form === null && proposalForm === null && builder?.status === 'found' ? builder : null;
  if (form !== null || proposalForm !== null || builderProposal !== null) {
    const onOpenTryRun = canRun && showRuns && methods.has('agents.run')
      ? (runId: string): void => { setSection('runs'); setOpenRun(runId); }
      : undefined;
    // Back из подробностей пробы возвращает ту же несохранённую форму.
    return (
      <>
        <div className={openRun === null ? 'h-full min-h-0' : 'hidden'} hidden={openRun !== null}>
          <AgentForm bridge={bridge} stem={form?.stem ?? null} initial={form?.initial} proposal={builderProposal?.proposal ?? proposalForm ?? undefined}
            builderProposal={builderProposal !== null} onOpenTryRun={onOpenTryRun}
            onClose={() => {
              setForm(null); setProposalForm(null);
              if (builderProposal !== null) {
                useParleyAgentsStore.getState().clearBuilder();
                setStart(false);
                setCloseBuilder(builderProposal.ref);
              }
            }} />
        </div>
        {openRun !== null && <RunDetails bridge={bridge} runId={openRun} initialTab="steps" stepsAvailable={stepsAvailable} onClose={() => setOpenRun(null)} />}
      </>
    );
  }
  if (runNow !== null) return <RunNowForm bridge={bridge} stem={runNow} onClose={() => setRunNow(null)} />;
  if (openRun !== null) return <RunDetails bridge={bridge} runId={openRun} stepsAvailable={stepsAvailable} onClose={() => setOpenRun(null)} />;
  if (start || builder !== null) {
    const leaveStart = (): void => {
      useParleyAgentsStore.getState().clearBuilder();
      setStart(false);
    };
    return <AgentStart builderBridge={canBuild || builder !== null ? bridge : undefined}
      onBack={leaveStart} onSelect={(initial) => { setForm({ stem: null, initial }); leaveStart(); }} />;
  }

  const reason = (code: string): string => S.parleyAgents.reasons[code] ?? S.parleyAgents.unknownReason;
  const A = S.parleyAgents.agentStart;
  const empty = status === 'ready' && agents.length === 0 && invalid.length === 0 && proposals.length === 0;

  return (
    <div className="flex h-full min-h-0 flex-col gap-3 p-(--space-3)">
      {scheduleForm !== null && <ScheduleForm bridge={bridge} id={scheduleForm === 'new' ? null : scheduleForm} agent={scheduleAgent ?? undefined} onClose={() => { setScheduleForm(null); setScheduleAgent(null); }} />}
      {closeBuilder !== null && (
        <ConfirmDialog open title={A.closePrompt} confirmLabel={A.closeSession}
          onOpenChange={open => { if (!open) setCloseBuilder(null); }}
          onConfirm={() => {
            void bridge.call('sessions.close', { ref: closeBuilder }).catch((err: unknown) => toast(hostSentence(err, A.closeFailed)));
          }} />
      )}
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <h2 className="shrink-0 font-heading text-lg">{S.parleyAgents.title}</h2>
        <span className="inline-flex shrink-0 items-center rounded-lg bg-muted p-0.5">
          {availableSections.map((tab) => (
            <button
              key={tab}
              type="button"
              className={section === tab ? TAB_ON : TAB}
              aria-pressed={section === tab}
              onClick={() => setSection(tab)}
            >
              {S.parleyAgents.sections[tab]}
            </button>
          ))}
        </span>
        <button type="button" className={BUTTON} onClick={() => setStart(true)}>{S.parleyAgents.newAgent}</button>
        <button type="button" className={ICON_BUTTON} aria-label={S.parleyAgents.refresh} title={S.parleyAgents.refresh} onClick={() => {
          refresh();
          if (showActivity) void useParleyAgentsStore.getState().loadActivity(bridge);
          setActivityRefresh(value => value + 1);
        }}>
          <RefreshCw aria-hidden size={14} />
        </button>
      </div>
      {status === 'loading' && <p className="text-sm text-muted-foreground">{S.parleyAgents.loading}</p>}
      {status === 'error' && <p role="alert" className="text-sm text-destructive">{S.parleyAgents.error}</p>}
      <div className={`scrollbar-sleek flex min-h-0 flex-1 flex-col ${BLOCKS_GAP} overflow-y-auto pb-6 [mask-image:linear-gradient(to_bottom,black_calc(100%_-_1.5rem),transparent)]`}>
        {section === 'agents' && (
          <>
            {empty && (
              <div className="flex flex-col gap-1 text-sm">
                <p>{S.parleyAgents.empty}</p>
                <p className="text-muted-foreground">{S.parleyAgents.emptyHint}</p>
              </div>
            )}
            <ProposalStrip bridge={bridge} proposals={proposals} onEdit={setProposalForm} />
            <AgentGallery
              bridge={bridge}
              agents={agents}
              schedules={schedules}
              providers={providers}
              canRun={canRun}
              canSchedule={showSchedules && scheduleCan.save}
              onNew={() => setStart(true)}
              onRun={setRunNow}
              onSchedule={(stem) => { setScheduleAgent(stem); setScheduleForm('new'); }}
              onEdit={(stem) => setForm({ stem })}
              onDuplicate={(initial) => setForm({ stem: null, initial })}
            />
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
          </>
        )}
        {section === 'runs' && showActivity && <ActivityRuns bridge={bridge} stepsAvailable={stepsAvailable} refreshToken={activityRefresh} />}
        {section === 'runs' && showRuns && !showActivity && (
          <RunsList runs={runs} agentName={(stem) => agents.find(a => a.stem === stem)?.name ?? stem} onOpen={setOpenRun} readFailed={runsFailed} />
        )}
        {section === 'schedules' && showSchedules && (
          <ScheduleList bridge={bridge} schedules={schedules} budget={budget} readFailed={schedulesFailed} can={scheduleCan}
            onNew={() => setScheduleForm('new')} onEdit={setScheduleForm} />
        )}
      </div>
    </div>
  );
}
