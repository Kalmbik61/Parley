/**
 * Карточка согласия на папку на острове (спека 2026-10-21, 4.4): запуск Codex держится, пока человек не решит.
 * Заголовок, папка (середина длинного пути сокращена, полный путь — в подсказке), «requested by <кто> · <откуда>» и
 * кнопки Trust / Deny. Кнопки взводятся через `CARD_ARM_MS` после показа и после смены карточки, как у карточек
 * ленты. После решения вместо кнопок «Done ✓» (хост закрыл карточку) или «Already answered» (ответили в другом
 * месте); «Couldn't decide» — кнопки остаются. Чистый вид: решение уходит колбэком.
 */

import { useEffect, useState } from 'react';
import type { ConsentCard, ConsentDecision, McpElicitationValues } from '@parley/protocol';
import { S } from '../../../shared/strings.js';
import { isKnownConsent } from '../../lib/known-consent.js';
import { shortenMiddle } from '../../lib/shorten-middle.js';
import { switchRequestText } from '../../store/consents.js';
import { McpElicitationForm } from '../../components/dialogs/McpElicitationDialog.js';
import { McpCallDetails } from '../../components/dialogs/McpCallDialog.js';
import { ProjectMcpServerList, repoName, useServerSelection } from '../../components/dialogs/ProjectMcpServers.js';
import { Button } from '../../ui/button.js';
import { CARD_ARM_MS } from '../arm.js';

export interface ConsentViewProps {
  card: ConsentCard;
  /** Решение по этой карточке в пути. */
  deciding: boolean;
  note: 'done' | 'elsewhere' | 'failed' | 'stale' | null;
  onDecide(id: string, decision: ConsentDecision, enabled?: Array<{ name: string; fingerprint: string }>, revision?: number, elicitationValues?: McpElicitationValues): void;
}

export function ConsentView({ card, deciding, note, onDecide }: ConsentViewProps): JSX.Element {
  // Взведённая карточка ровно одна: смена карточки снимает взвод в очистке эффекта и ставит паузу заново.
  const [armedId, setArmedId] = useState<string | null>(null);
  const armed = armedId === card.id;
  useEffect(() => {
    const timer = setTimeout(() => setArmedId(card.id), CARD_ARM_MS);
    return () => {
      clearTimeout(timer);
      setArmedId(null);
    };
  }, [card.id]);
  const disabled = deciding || !armed;
  const selection = useServerSelection(card.kind === 'project-mcp' ? card.servers : []);
  // Карточка серверов MCP (спека 2026-11-02, 7): выбор серверов, а не доверие к папке.
  if (card.kind === 'project-mcp') {
    if (!isKnownConsent(card)) return <></>;
    const text = S.dialogs.projectMcp;
    const who = card.requestedBy.label ?? card.requestedBy.sessionId ?? '—';
    return (
      <div data-testid="island-card" className="island-reveal flex w-[440px] flex-col gap-2 px-3 pb-3 pt-1.5 text-sm">
        <div data-testid="island-project-mcp-title" className="font-semibold text-foreground">{text.title(repoName(card.repo))}</div>
        <div title={card.repo} className="font-mono text-[11px] text-muted-foreground [overflow-wrap:anywhere]">{shortenMiddle(card.repo)}</div>
        <div className="text-[13px] text-muted-foreground [overflow-wrap:anywhere]">{S.island.consentRequestedBy(who, S.island.consentSource[card.requestedBy.source])}</div>
        <ProjectMcpServerList servers={card.servers} isOn={selection.isOn} toggle={selection.toggle} disabled={deciding || !armed || note === 'done'} />
        {note === 'elsewhere' ? <div className="text-muted-foreground">{S.island.consentAnswered}</div> : null}
        {note === 'failed' ? <div className="text-[var(--status-warning-text)]">{S.island.consentFailed}</div> : null}
        {note === 'stale' ? <div data-testid="island-project-mcp-stale" className="text-[var(--status-warning-text)]">{text.stale}</div> : null}
        {note === 'done' ? (
          <div data-testid="island-consent-done" className="text-[var(--color-accent)]">{S.island.consentDone}</div>
        ) : note === 'elsewhere' ? null : (
          <div className="flex flex-wrap gap-2">
            <Button data-testid="island-project-mcp-enable" size="default" className="cursor-pointer text-sm" disabled={deciding || !armed} aria-busy={deciding || undefined} onClick={() => onDecide(card.id, 'allow', selection.enabled, card.revision)}>
              {text.enable}
            </Button>
            <Button data-testid="island-project-mcp-reject" size="default" variant="outline" className="cursor-pointer text-sm" disabled={deciding || !armed} onClick={() => onDecide(card.id, 'deny', undefined, card.revision)}>
              {text.rejectAll}
            </Button>
          </div>
        )}
      </div>
    );
  }
  if (card.kind === 'mcp-elicitation') {
    return (
      <div data-testid="island-card" className="island-reveal flex w-[440px] flex-col gap-2 px-3 pb-3 pt-1.5 text-sm">
        <div className="font-semibold text-foreground">{S.dialogs.mcpElicitation[card.mode]}</div>
        {note === 'failed' || note === 'stale' ? <div role="alert">{S.island.consentFailed}</div> : null}
        <McpElicitationForm card={card} busy={deciding} onDecide={(decision, values) => onDecide(card.id, decision, undefined, undefined, values)} />
      </div>
    );
  }
  if (card.kind === 'mcp-call') {
    const text = S.dialogs.mcpCall;
    return (
      <div data-testid="island-card" className="island-reveal flex w-[440px] flex-col gap-2 px-3 pb-3 pt-1.5 text-sm">
        <div className="font-semibold text-foreground">{card.sampling === undefined ? text.title : text.samplingTitle}</div>
        <McpCallDetails card={card} />
        {card.sampling === undefined ? null : <div className="text-muted-foreground">{text.samplingNote(card.sampling.provider)}</div>}
        {note === 'done' ? <div className="text-[var(--color-accent)]">{S.island.consentDone}</div>
          : note === 'elsewhere' ? <div className="text-muted-foreground">{S.island.consentAnswered}</div>
          : (
            <>
              {note === 'failed' ? <div className="text-[var(--status-warning-text)]">{S.island.consentFailed}</div> : null}
              <div className="flex flex-wrap gap-2">
                <Button variant="outline" disabled={disabled} onClick={() => onDecide(card.id, 'deny')}>{text.deny}</Button>
                {card.sampling === undefined ? (
                  <Button variant="outline" disabled={disabled} onClick={() => onDecide(card.id, 'always-allow')}>{text.alwaysAllow}</Button>
                ) : null}
                <Button disabled={disabled} onClick={() => onDecide(card.id, 'allow')}>{text.allowOnce}</Button>
              </div>
            </>
          )}
      </div>
    );
  }

  const isSwitch = card.kind === 'agent-switch';
  const who = isSwitch ? card.requestedBy.label : (card.requestedBy.label ?? card.requestedBy.sessionId ?? '—');
  return (
    <div data-testid="island-card" className="island-reveal flex w-[440px] flex-col gap-2 px-3 pb-3 pt-1.5 text-sm">
      <div className="font-semibold text-foreground">{isSwitch ? S.dialogs.agentSwitch.title : S.island.consentTitle}</div>
      {card.kind === 'agent-switch' ? (
        <>
          <div data-testid="island-consent-switch" className="text-sm whitespace-pre-line [overflow-wrap:anywhere]">
            {switchRequestText(card)}
          </div>
          <div className="text-[13px] text-muted-foreground [overflow-wrap:anywhere]">{S.island.consentRequestedBy(who, 'request_agent_switch')}</div>
        </>
      ) : (
        <>
          <div data-testid="island-consent-folder" title={card.folder} className="font-mono text-sm [overflow-wrap:anywhere]">
            {shortenMiddle(card.folder)}
          </div>
          <div className="text-[13px] text-muted-foreground [overflow-wrap:anywhere]">
            {S.island.consentRequestedBy(who, S.island.consentSource[card.requestedBy.source])}
          </div>
        </>
      )}
      {note === 'elsewhere' ? <div className="text-muted-foreground">{S.island.consentAnswered}</div> : null}
      {note === 'failed' ? <div className="text-[var(--status-warning-text)]">{S.island.consentFailed}</div> : null}
      {note === 'done' ? (
        <div data-testid="island-consent-done" className="text-[var(--color-accent)]">
          {S.island.consentDone}
        </div>
      ) : note === 'elsewhere' ? null : (
        <div className="flex flex-wrap gap-2">
          <Button data-testid="island-consent-trust" size="default" className="cursor-pointer text-sm" disabled={disabled} aria-busy={deciding || undefined} onClick={() => onDecide(card.id, 'allow')}>
            {isSwitch ? S.island.consentAllow : S.island.consentTrust}
          </Button>
          <Button data-testid="island-consent-deny" size="default" variant="outline" className="cursor-pointer text-sm" disabled={disabled} onClick={() => onDecide(card.id, 'deny')}>
            {S.island.deny}
          </Button>
        </div>
      )}
    </div>
  );
}
