import { useState } from 'react';
import type { ConsentDecision, McpElicitationCard } from '@parley/protocol';
import { mcpElicitationDefaults, mcpElicitationFormValues, MCP_ELICITATION_MAX_TEXT, type McpElicitationValues } from '@parley/protocol/mcp-elicitation';
import { S } from '../../../shared/strings.js';
import { Button } from '../../ui/button.js';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../../ui/dialog.js';

type Decide = (decision: ConsentDecision, values?: McpElicitationValues) => void;

export function McpElicitationForm({ card, busy, onDecide }: {
  card: McpElicitationCard; busy: boolean; onDecide: Decide;
}): JSX.Element {
  const text = S.dialogs.mcpElicitation;
  const [draft, setDraft] = useState(() => card.mode === 'form' ? mcpElicitationDefaults(card.fields) : {});
  const values = card.mode === 'form' ? mcpElicitationFormValues(card.fields, draft) : undefined;
  return (
    <form className="flex min-w-0 flex-col gap-3" autoComplete="off" onSubmit={event => {
      event.preventDefault();
      if (!busy && values !== null) onDecide('allow', values);
    }}>
      <div className="min-w-0 text-sm [overflow-wrap:anywhere]">
        <div className="font-mono font-medium">{card.server}</div>
        <div className="text-muted-foreground">{S.dialogs.mcpCall.session(card.ref.sessionId)}</div>
        <p className="mt-2 whitespace-pre-wrap">{card.message}</p>
        {card.mode === 'url' ? <p className="mt-2 select-text rounded-md bg-muted p-2 font-mono text-xs">{card.url}</p> : null}
      </div>
      {card.mode === 'form' && card.fields.length > 0 ? (
        <div className="flex max-h-[45vh] flex-col gap-3 overflow-y-auto p-1">
          {card.fields.map(field => {
            const value = Object.hasOwn(draft, field.name) ? draft[field.name] : undefined;
            const change = (next: string | boolean | undefined): void => setDraft(previous => {
              const result = { ...previous };
              if (next === undefined) delete result[field.name];
              else result[field.name] = next;
              return result;
            });
            const options = field.type === 'boolean' ? [
              { value: true, label: text.yes }, { value: false, label: text.no },
            ] : field.type === 'enum' ? field.options : null;
            const inputClass = 'w-full rounded-md border bg-background px-2 py-1 text-foreground';
            return (
              <label key={field.name} className="flex min-w-0 flex-col gap-1 text-sm [overflow-wrap:anywhere]">
                <span>{field.title || field.name}{field.required ? ' *' : ''}</span>
                {options === null ? (
                  <input
                    className={inputClass} type="text" inputMode={field.type === 'string' ? 'text' : 'decimal'}
                    value={value === undefined ? '' : String(value)} aria-required={field.required} disabled={busy}
                    maxLength={MCP_ELICITATION_MAX_TEXT}
                    onChange={event => change(event.target.value === '' && !field.required ? undefined : event.target.value)}
                  />
                ) : (
                  <select
                    className={inputClass} aria-required={field.required} disabled={busy}
                    value={value === undefined ? '' : String(options.findIndex(option => option.value === value))}
                    onChange={event => change(event.target.value === '' ? undefined : options[Number(event.target.value)]?.value)}
                  >
                    <option value="">{text.choose}</option>
                    {options.map((option, index) => <option key={index} value={index}>{option.label}</option>)}
                  </select>
                )}
                {field.description ? <span className="text-xs text-muted-foreground">{field.description}</span> : null}
              </label>
            );
          })}
        </div>
      ) : null}
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" variant="outline" disabled={busy} onClick={() => onDecide('cancel')}>{S.common.cancel}</Button>
        <Button type="button" variant="outline" disabled={busy} onClick={() => onDecide('deny')}>{text.decline}</Button>
        <Button type="submit" disabled={busy || values === null}>{card.mode === 'url' ? text.open : text.submit}</Button>
      </div>
    </form>
  );
}

export function McpElicitationDialog({ card, onDecide }: {
  card: McpElicitationCard; onDecide: (decision: ConsentDecision, values?: McpElicitationValues) => Promise<void>;
}): JSX.Element {
  const [busy, setBusy] = useState(false);
  const title = S.dialogs.mcpElicitation[card.mode];
  const decide: Decide = (decision, values) => {
    if (busy) return;
    setBusy(true);
    void onDecide(decision, values).finally(() => setBusy(false));
  };
  return (
    <Dialog open onOpenChange={open => { if (!open) decide('cancel'); }}>
      <DialogContent className="w-[32rem] max-w-[calc(100vw-2rem)] max-h-[90vh] overflow-y-auto">
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription className="sr-only">{card.message || title}</DialogDescription>
        <McpElicitationForm card={card} busy={busy} onDecide={decide} />
      </DialogContent>
    </Dialog>
  );
}
