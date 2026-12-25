/**
 * Блок «Waiting for your decision» вкладки «Agents»: карточка на каждое предложение агента. Accept создаёт агента (и расписание, если
 * оно предложено) в один щелчок; Edit открывает заполненную форму; Return… отправляет замечание автору, и новая версия приходит в
 * эту же карточку.
 */
import { useRef, useState } from 'react';
import type { AgentProposalView } from '@parley/protocol';
import type { ParleyBridge } from '../../shared/bridge.js';
import { S } from '../../shared/strings.js';
import { useProvidersStore } from '../store/providers.js';
import { useWorksStore } from '../store/works.js';
import { Button } from '../ui/button.js';
import { Checkbox } from '../ui/checkbox.js';
import { Textarea } from '../ui/textarea.js';
import { BLOCK, BLOCK_HEADING } from './block-style.js';
import { AgentAvatar } from './AgentAvatar.js';
import { useParleyAgentsStore } from './agents-store.js';
import { hostSentence } from './run-text.js';
import { everyText, localScheduleDate, SCHEDULE_DAYS } from './schedule-text.js';

/** Расписание сессионного агента идёт без вопросов: его полный доступ включает только человек этой галочкой. */
export const needsFullAccess = (proposal: AgentProposalView, mode: string | undefined): boolean =>
  proposal.schedule !== undefined && (mode ?? 'reads') === 'session';

export function ProposalSchedule({ proposal }: { proposal: AgentProposalView }): JSX.Element | null {
  const P = S.parleyAgents.proposals;
  const planned = proposal.schedule;
  const work = useWorksStore(s => s.entries.find(row => row.projectPath === planned?.projectPath && row.map.work.id === planned?.workId)?.map.work.title);
  if (planned === undefined) return null;
  const { when } = planned;
  const { weekdays } = S.parleyAgents.schedules.form;
  const first = new Date(planned.firstRunAt);
  const rhythm = 'every' in when ? everyText(when.every)
    : S.parleyAgents.schedules.atTime(SCHEDULE_DAYS.filter(day => when.days.includes(day)).map(day => weekdays[day - 1]).join(', '), when.at);
  return (
    <span className="min-w-0 break-words" data-proposal-schedule title={planned.task}>
      {[work ?? planned.workId, rhythm, P.firstRun(localScheduleDate(first))].join(' · ')}
    </span>
  );
}

export function FullAccessConsent({ checked, disabled, onChange }: { checked: boolean; disabled?: boolean; onChange: (checked: boolean) => void }): JSX.Element {
  return (
    <label className="flex items-start gap-2 text-xs">
      <Checkbox checked={checked} disabled={disabled} onCheckedChange={value => onChange(value === true)} />
      <span className="min-w-0 break-words">{S.parleyAgents.schedules.form.permissions.session}</span>
    </label>
  );
}

function ProposalCard({ bridge, proposal, onEdit }: { bridge: ParleyBridge; proposal: AgentProposalView; onEdit: (proposal: AgentProposalView) => void }): JSX.Element {
  const P = S.parleyAgents.proposals;
  const [busy, setBusy] = useState(false);
  const [alert, setAlert] = useState<string | null>(null);
  const [returning, setReturning] = useState(false);
  const [note, setNote] = useState('');
  const [fullAccess, setFullAccess] = useState(false);
  const providers = useProvidersStore(s => s.providers);
  const { by } = proposal;
  // Работа автора: по ней пишется письмо и видно, открыта ли его сессия.
  const authorWork = useWorksStore(s => s.entries.find(row => row.map.work.id === by?.workId && row.map.sessions.some(session => session.id === by.sessionId)));
  const author = authorWork?.map.sessions.find(session => session.id === by?.sessionId);
  const authorOpen = author !== undefined && author.lifecycle !== 'closed';
  const who = by === null ? null : author === undefined ? by.sessionId : `${by.sessionId} ${author.label}`.trim();
  const waitsForAuthor = proposal.returned !== undefined && authorOpen;
  const consent = needsFullAccess(proposal, proposal.mode);
  const returnButton = useRef<HTMLButtonElement>(null);
  /** Поле замечания закрыто без отправки — фокус возвращается на «Return…», а не на body. */
  const closeReturn = (): void => { setReturning(false); setTimeout(() => returnButton.current?.focus()); };

  const act = async (run: () => Promise<void>, failed: string): Promise<void> => {
    if (busy) return;
    setBusy(true); setAlert(null);
    try { await run(); }
    catch (err: unknown) {
      console.warn('[parley] agent proposal', err);
      setAlert(hostSentence(err, failed));
    } finally { setBusy(false); }
  };
  const gone = (): void => useParleyAgentsStore.getState().removeProposal(proposal.id);
  const accept = (): Promise<void> => act(async () => {
    const answer = await bridge.call('agents.acceptProposal', {
      id: proposal.id,
      ...(proposal.schedule === undefined ? {} : { schedule: true }),
      ...(consent && fullAccess ? { fullAccess: true } : {}),
    });
    if (answer.status === 'exists') { setAlert(P.addFailed); return; }
    gone();
    void useParleyAgentsStore.getState().load(bridge);
    if (proposal.schedule !== undefined) void useParleyAgentsStore.getState().loadSchedules(bridge);
  }, P.addFailed);
  const dismiss = (): Promise<void> => act(async () => {
    await bridge.call('agents.dismissProposal', { id: proposal.id });
    gone();
  }, P.dismissFailed);
  const sendBack = (): Promise<void> => act(async () => {
    await bridge.call('agents.returnProposal', { id: proposal.id, projectPath: authorWork!.projectPath, note: note.trim() });
    setReturning(false); setNote('');
    void useParleyAgentsStore.getState().loadProposals(bridge);
  }, P.returnFailed);

  const provider = providers.find(row => row.id === proposal.provider)?.label ?? proposal.provider;
  const runsOn = [provider, proposal.model].filter(Boolean).join(' · ');
  return (
    <li className="flex min-w-0 flex-col gap-2 rounded-xl border border-border bg-card p-3 text-sm" data-proposal={proposal.id}>
      <div className="flex min-w-0 items-center gap-2">
        <AgentAvatar agent={{ name: proposal.name, color: 'clay' }} size="sm" />
        <span className="flex min-w-0 flex-col">
          <span className="min-w-0 truncate font-medium" title={proposal.name}>
            {proposal.name}{(proposal.version ?? 1) > 1 && <span className="ms-2 text-xs font-normal text-muted-foreground">{P.version(proposal.version!)}</span>}
          </span>
          <span className="min-w-0 truncate text-xs text-muted-foreground">{who === null ? P.notCreated : `${P.notCreated} · ${P.preparedBy(who)}`}</span>
        </span>
      </div>
      <p className="min-w-0 break-words">{proposal.description} <span className="text-muted-foreground">{P.why(proposal.why)}</span></p>
      <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
        {runsOn !== '' && <span>{runsOn}</span>}
        <span>{S.parleyAgents.modes[proposal.mode ?? 'reads']}</span>
        <ProposalSchedule proposal={proposal} />
      </div>
      {alert !== null && <p role="alert" className="break-words text-xs text-destructive">{alert}</p>}
      {proposal.returned !== undefined && !authorOpen && <p className="text-xs text-muted-foreground">{P.authorClosed}</p>}
      {waitsForAuthor ? (
        <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs">
          <span className="min-w-0 flex-1 break-words" title={proposal.returned!.note}>{P.returnedTo(who ?? '')}</span>
          <Button size="xs" variant="ghost" disabled={busy} onClick={() => void dismiss()}>{P.dismiss}</Button>
        </div>
      ) : returning ? (
        <div className="flex min-w-0 flex-col gap-2">
          <Textarea autoFocus onKeyDown={event => { if (event.key === 'Escape') closeReturn(); }} aria-label={P.returnLabel} placeholder={P.returnLabel} value={note} maxLength={2000} disabled={busy} onChange={event => setNote(event.target.value)} />
          {!authorOpen && <p className="text-xs text-muted-foreground">{P.authorClosed}</p>}
          <div className="flex flex-wrap items-center gap-2">
            <Button size="xs" disabled={busy || !authorOpen || note.trim() === ''} onClick={() => void sendBack()}>{P.sendBack}</Button>
            <Button size="xs" variant="ghost" disabled={busy} onClick={closeReturn}>{S.parleyAgents.form.cancel}</Button>
            <Button size="xs" variant="ghost" className="ms-auto" disabled={busy} onClick={() => void dismiss()}>{P.decline}</Button>
          </div>
        </div>
      ) : (
        <>
          {consent && <FullAccessConsent checked={fullAccess} disabled={busy} onChange={setFullAccess} />}
          <div className="flex flex-wrap items-center gap-2">
            <Button size="xs" disabled={busy || (consent && !fullAccess)} onClick={() => void accept()}>{proposal.schedule === undefined ? P.accept : P.acceptSchedule}</Button>
            <Button size="xs" variant="outline" disabled={busy} onClick={() => onEdit(proposal)}>{P.edit}</Button>
            {by === null
              ? <Button size="xs" variant="ghost" disabled={busy} onClick={() => void dismiss()}>{P.dismiss}</Button>
              : <Button ref={returnButton} size="xs" variant="ghost" disabled={busy} onClick={() => setReturning(true)}>{P.return}</Button>}
          </div>
        </>
      )}
    </li>
  );
}

export function ProposalStrip({ bridge, proposals, onEdit }: ProposalStripProps): JSX.Element | null {
  if (proposals.length === 0) return null;
  const title = S.parleyAgents.proposals.title;
  return (
    <section aria-label={title} className={BLOCK}>
      <h3 className={BLOCK_HEADING}>{title} <span className="text-muted-foreground">{proposals.length}</span></h3>
      <ul className="flex min-w-0 max-w-3xl flex-col gap-2">
        {proposals.map(proposal => <ProposalCard key={proposal.id} bridge={bridge} proposal={proposal} onEdit={onEdit} />)}
      </ul>
    </section>
  );
}

export interface ProposalStripProps {
  bridge: ParleyBridge;
  proposals: AgentProposalView[];
  /** Edit открывает форму агента с полями предложения. */
  onEdit: (proposal: AgentProposalView) => void;
}
