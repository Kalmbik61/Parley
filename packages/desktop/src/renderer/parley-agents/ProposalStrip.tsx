/** Блок «Proposed by agents» вкладки «Agents»: карточка на каждое предложение агента с Add, Edit & add и Dismiss. Пустой список — ничего. */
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
  /** «Edit & add»: вид открывает форму агента с полями предложения. */
  onEdit: (proposal: AgentProposalView) => void;
}

/** Сообщение хоста написано для человека и показывается как есть; чужая ошибка (код `failed`) — общая фраза каталога. */
function failureText(err: unknown, fallback: string): string {
  const info = decodeIpcError(err);
  const message = info.code === 'failed' ? '' : info.message.trim();
  return message === '' ? fallback : message;
}

function ProposalCard({ bridge, proposal, onEdit }: { bridge: ParleyBridge; proposal: AgentProposalView; onEdit: (proposal: AgentProposalView) => void }): JSX.Element {
  const P = S.parleyAgents.proposals;
  const [busy, setBusy] = useState(false);
  const [alert, setAlert] = useState<string | null>(null);

  const add = async (): Promise<void> => {
    if (busy) return;
    setBusy(true); setAlert(null);
    try {
      const result = await bridge.call('agents.acceptProposal', { id: proposal.id });
      if (result.status === 'exists') { setAlert(P.exists(proposal.stem)); return; }
      // Карточка уходит сразу; перечтение списка агентов делает `agents.changed` хоста.
      useParleyAgentsStore.getState().removeProposal(proposal.id);
    } catch (err: unknown) {
      console.warn('[parley] agents.acceptProposal', err);
      setAlert(failureText(err, P.addFailed));
    } finally {
      setBusy(false);
    }
  };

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
    <article aria-label={proposal.name} data-proposal={proposal.id} className="flex min-w-0 flex-col gap-1 rounded-lg bg-card p-2.5 text-sm">
      <span className="break-words font-medium">{proposal.name}</span>
      <span className="break-all text-xs text-muted-foreground"><bdi>{`${proposal.stem}.md`}</bdi></span>
      <span className="break-words text-muted-foreground">{proposal.description}</span>
      <span className="flex min-w-0 flex-wrap gap-1 text-xs text-muted-foreground">
        {proposal.tools.length === 0
          ? <span>{S.parleyAgents.noTools}</span>
          : proposal.tools.map(tool => <span key={tool} className="rounded-md bg-muted px-1.5 py-0.5">{S.parleyAgents.tools[tool] ?? tool}</span>)}
      </span>
      <span className="whitespace-pre-wrap break-words text-xs text-muted-foreground">{P.why(proposal.why)}</span>
      {proposal.by !== null && <span className="break-words text-xs text-muted-foreground">{P.proposedBy(proposal.by.sessionId)}</span>}
      <details className="min-w-0 text-xs">
        <summary className="cursor-pointer">{P.instructions}</summary>
        <pre className="scrollbar-sleek mt-1 max-h-40 overflow-y-auto whitespace-pre-wrap break-words rounded-md bg-muted p-2 font-mono">{proposal.instructions}</pre>
      </details>
      {alert !== null && <p role="alert" className="break-words text-xs text-destructive">{alert}</p>}
      <div className="flex flex-wrap gap-2">
        <Button size="xs" disabled={busy} aria-label={`${P.add}: ${proposal.name}`} onClick={() => void add()}>{P.add}</Button>
        <Button size="xs" variant="outline" disabled={busy} aria-label={`${P.editAdd}: ${proposal.name}`} onClick={() => onEdit(proposal)}>{P.editAdd}</Button>
        <Button size="xs" variant="ghost" disabled={busy} aria-label={`${P.dismiss}: ${proposal.name}`} onClick={() => void dismiss()}>{P.dismiss}</Button>
      </div>
    </article>
  );
}

export function ProposalStrip({ bridge, proposals, onEdit }: ProposalStripProps): JSX.Element | null {
  if (proposals.length === 0) return null;
  const title = S.parleyAgents.proposals.title;
  return (
    <section aria-label={title} className={BLOCK}>
      <h3 className={BLOCK_HEADING}>{title}</h3>
      <div className={BLOCK_BODY}>
        {proposals.map(proposal => <ProposalCard key={proposal.id} bridge={bridge} proposal={proposal} onEdit={onEdit} />)}
      </div>
    </section>
  );
}
