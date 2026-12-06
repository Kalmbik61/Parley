import { useState } from 'react';
import type { ConsentDecision, McpCallCard } from '@parley/protocol';
import { S } from '../../../shared/strings.js';
import { Button } from '../../ui/button.js';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from '../../ui/dialog.js';

export function McpCallDetails({ card }: { card: McpCallCard }): JSX.Element {
  const text = S.dialogs.mcpCall;
  return (
    <div className="flex min-w-0 flex-col gap-2 text-sm">
      <div className="font-mono font-medium [overflow-wrap:anywhere]">{card.server}.{card.tool}</div>
      <div className="text-muted-foreground">{text.session(card.ref.sessionId)}</div>
      {card.sampling === undefined ? (
        <div className="rounded-md border bg-muted/50 p-2">
          <div className="text-xs text-muted-foreground">{text.arguments}</div>
          <div className="mt-1 font-mono text-xs [overflow-wrap:anywhere]">{card.argumentPreview || text.none}</div>
        </div>
      ) : (
        <>
          <div className="text-muted-foreground">{text.maxTokens(card.sampling.maxTokens)}</div>
          <div className="max-h-[40vh] overflow-y-auto rounded-md border bg-muted/50 p-2 text-xs [overflow-wrap:anywhere]">
            {card.sampling.systemPrompt !== undefined ? (
              <div className="mb-2">
                <div className="text-muted-foreground">{text.systemPrompt}</div>
                <div className="whitespace-pre-wrap font-mono">{card.sampling.systemPrompt}</div>
              </div>
            ) : null}
            {card.sampling.messages.map((message, index) => (
              <div className="mb-2" key={index}>
                <div className="text-muted-foreground">{message.role}</div>
                <div className="whitespace-pre-wrap font-mono">{message.text}</div>
              </div>
            ))}
          </div>
        </>
      )}
      {card.hints.readOnlyHint === true ? <div className="text-muted-foreground">{text.readOnly}</div> : null}
      {card.hints.destructiveHint === true ? <div className="text-[var(--status-warning-text)]">{text.destructive}</div> : null}
    </div>
  );
}

export function McpCallDialog({
  card, onDecide, onCancel,
}: {
  card: McpCallCard;
  onDecide: (decision: ConsentDecision) => Promise<void>;
  onCancel: () => void;
}): JSX.Element {
  const text = S.dialogs.mcpCall;
  const [busy, setBusy] = useState(false);
  const decide = async (decision: ConsentDecision): Promise<void> => {
    setBusy(true);
    try {
      await onDecide(decision);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onCancel(); }}>
      <DialogContent className="w-[32rem] max-w-[calc(100vw-2rem)]">
        <DialogTitle>{card.sampling === undefined ? text.title : text.samplingTitle}</DialogTitle>
        <McpCallDetails card={card} />
        <DialogDescription>{card.sampling === undefined ? text.alwaysNote : text.samplingNote(card.sampling.provider)}</DialogDescription>
        <DialogFooter className="flex-wrap">
          <Button variant="outline" disabled={busy} onClick={() => void decide('deny')}>{text.deny}</Button>
          {card.sampling === undefined ? (
            <Button variant="outline" disabled={busy} onClick={() => void decide('always-allow')}>{text.alwaysAllow}</Button>
          ) : null}
          <Button disabled={busy} onClick={() => void decide('allow')}>{text.allowOnce}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
