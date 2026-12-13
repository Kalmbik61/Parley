/** Что происходит с сессией, которая пишет агента: панель вместо полей Describe it и карточка в списке агентов. */
import { useEffect, useRef, useState } from 'react';
import { Sparkles } from 'lucide-react';
import { toast } from 'sonner';
import { refKey } from '@parley/protocol';
import type { ParleyBridge } from '../../shared/bridge.js';
import { S } from '../../shared/strings.js';
import { sessionAttention } from '../attention/derive.js';
import { applyFocusTarget, buildFocusTargetDeps } from '../attention/focus-target.js';
import { ConfirmDialog } from '../components/dialogs/ConfirmDialog.js';
import { useActivityStore } from '../store/activity.js';
import { useWorksStore } from '../store/works.js';
import { Button } from '../ui/button.js';
import { sessionIn, useParleyAgentsStore, type BuilderState } from './agents-store.js';
import { BuilderTerminal } from './BuilderTerminal.js';

/** Строка состояния: «нужен ответ» считается так же, как в остальном окне. */
function useBuilderStatus(builder: BuilderState): string {
  const A = S.parleyAgents.agentStart;
  const ref = builder.ref;
  const session = useWorksStore(s => ref === null ? undefined : sessionIn(s.entries, ref));
  const live = useActivityStore(s => ref === null ? null : s.byRef[refKey(ref)]?.activity ?? null);
  if (builder.status === 'failed') return builder.error ?? A.notWritten;
  if (builder.status === 'creating') return A.creating;
  if (builder.status === 'closing') return A.closing;
  if (session === undefined) return A.starting;
  if (sessionAttention(session, live) === 'needs-you') return A.needsAnswer;
  return session.lifecycle === 'active' ? A.writing : A.starting;
}

export interface BuilderPanelProps {
  bridge: ParleyBridge;
  builder: BuilderState;
  visible: boolean;
  onTryAgain: () => void;
}

export function BuilderPanel({ bridge, builder, visible, onTryAgain }: BuilderPanelProps): JSX.Element {
  const A = S.parleyAgents.agentStart;
  const status = useBuilderStatus(builder);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const { ref } = builder;
  const failed = builder.status === 'failed';

  // Экран начала прокручивается: панель целиком должна быть на виду.
  useEffect(() => { root.current?.scrollIntoView?.({ block: 'nearest' }); }, [ref]);

  const openSession = (): void => {
    if (ref !== null && !applyFocusTarget({ kind: 'session', ref }, buildFocusTargetDeps())) toast(S.notifications.targetGone);
  };

  return (
    <div ref={root} className="flex min-w-0 flex-col gap-2" data-builder>
      <p role={failed ? 'alert' : 'status'} className={`break-words text-sm font-medium ${failed ? 'text-destructive' : ''}`}>{status}</p>
      {failed && builder.error !== undefined && ref !== null && <p className="text-xs text-muted-foreground">{A.proposalKept}</p>}
      {ref !== null && builder.terminal && <BuilderTerminal key={refKey(ref)} bridge={bridge} sessionRef={ref} visible={visible} />}
      <div className="flex flex-wrap items-center gap-2">
        {ref !== null && !builder.terminal && <Button type="button" size="sm" onClick={openSession}>{A.openSession}</Button>}
        {failed ? (
          <>
            <Button type="button" size="sm" onClick={onTryAgain}>{A.tryAgain}</Button>
            {ref !== null && <Button type="button" size="sm" variant="outline" onClick={() => void useParleyAgentsStore.getState().closeBuilder(bridge)}>{A.closeSession}</Button>}
          </>
        ) : (
          <Button type="button" size="sm" variant="outline" disabled={ref === null || builder.status !== 'working'} onClick={() => setConfirmCancel(true)}>{S.common.cancel}</Button>
        )}
      </div>
      {confirmCancel && (
        <ConfirmDialog open title={A.cancelPrompt} confirmLabel={A.cancelConfirm} onOpenChange={setConfirmCancel}
          onConfirm={() => void useParleyAgentsStore.getState().cancelBuilder(bridge)} />
      )}
    </div>
  );
}

export function BuilderCard({ builder, onOpen }: { builder: BuilderState; onOpen: () => void }): JSX.Element {
  const status = useBuilderStatus(builder);
  return (
    <button type="button" className="flex min-w-0 shrink-0 items-center gap-3 rounded-2xl border border-border bg-card p-3 text-start hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
      onClick={onOpen} data-builder-card>
      <Sparkles aria-hidden size={18} className="shrink-0" />
      <span className="flex min-w-0 flex-col">
        <span className="font-medium">{S.parleyAgents.agentStart.writingCard}</span>
        <span className={`break-words text-xs ${builder.status === 'failed' ? 'text-destructive' : 'text-muted-foreground'}`}>{status}</span>
      </span>
    </button>
  );
}
