/** Блок «Proposed by agents» вкладки «Agents»: одна строка на каждое предложение с Review и Dismiss. */
import { useState } from 'react';
import type { AgentProposalView } from '@parley/protocol';
import type { ParleyBridge } from '../../shared/bridge.js';
import { decodeIpcError } from '../../shared/ipc-error.js';
import { S } from '../../shared/strings.js';
import { Button } from '../ui/button.js';
import { BLOCK, BLOCK_BODY, BLOCK_HEADING } from './block-style.js';
import { useParleyAgentsStore } from './agents-store.js';

export interface ProposalStripProps {
  bridge: ParleyBridge;
  proposals: AgentProposalView[];
  /** Review открывает форму агента с полями предложения. */
  onEdit: (proposal: AgentProposalView) => void;
}

function failureText(err: unknown, fallback: string): string {
  const info = decodeIpcError(err);
  const message = info.code === 'failed' ? '' : info.message.trim();
  return message === '' ? fallback : message;
}

function ProposalRow({ bridge, proposal, onEdit }: { bridge: ParleyBridge; proposal: AgentProposalView; onEdit: (proposal: AgentProposalView) => void }): JSX.Element {
  const P = S.parleyAgents.proposals;
  const [busy, setBusy] = useState(false);
  const [alert, setAlert] = useState<string | null>(null);

  const dismiss = async (): Promise<void> => {
    if (busy) return;
    setBusy(true); setAlert(null);
    try {
      await bridge.call('agents.dismissProposal', { id: proposal.id });
      useParleyAgentsStore.getState().removeProposal(proposal.id);
    } catch (err: unknown) {
      console.warn('[parley] agents.dismissProposal', err);
      setAlert(failureText(err, P.dismissFailed));
    } finally {
      setBusy(false);
    }
  };

  return (
    <li className="flex min-w-0 items-center gap-2 rounded-lg bg-card p-2.5 text-sm" data-proposal={proposal.id}>
      <span className="flex min-w-0 flex-1 items-center gap-2">
        {proposal.by !== null && (
          <span className="shrink-0 text-xs text-muted-foreground">{P.proposedBy(proposal.by.sessionId)}</span>
        )}
        <span className="min-w-0 flex-1 truncate font-medium" title={proposal.name}>{proposal.name}</span>
        <span className="hidden min-w-0 flex-[2] truncate text-xs text-muted-foreground sm:block" title={proposal.description}>{proposal.description}</span>
      </span>
      {alert !== null && <p role="alert" className="shrink-0 break-words text-xs text-destructive">{alert}</p>}
      <span className="flex shrink-0 items-center gap-2">
        <Button size="xs" variant="outline" disabled={busy} aria-label={`${P.review}: ${proposal.name}`} onClick={() => onEdit(proposal)}>{P.review}</Button>
        <Button size="xs" variant="ghost" disabled={busy} aria-label={`${P.dismiss}: ${proposal.name}`} onClick={() => void dismiss()}>{P.dismiss}</Button>
      </span>
    </li>
  );
}

export function ProposalStrip({ bridge, proposals, onEdit }: ProposalStripProps): JSX.Element | null {
  if (proposals.length === 0) return null;
  const title = S.parleyAgents.proposals.title;
  return (
    <section aria-label={title} className={BLOCK}>
      <h3 className={BLOCK_HEADING}>{title}</h3>
      <ul className={BLOCK_BODY}>
        {proposals.map(proposal => <ProposalRow key={proposal.id} bridge={bridge} proposal={proposal} onEdit={onEdit} />)}
      </ul>
    </section>
  );
}
