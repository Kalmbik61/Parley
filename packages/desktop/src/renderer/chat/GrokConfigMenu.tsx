import { Fragment, useEffect, useRef, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { toast } from 'sonner';
import { refKey, type GrokModeId, type GrokOwner, type GrokSessionState, type SessionRef } from '@parley/protocol';
import type { ParleyBridge } from '../../shared/bridge.js';
import { decodeIpcError } from '../../shared/ipc-error.js';
import { S } from '../../shared/strings.js';
import { useHostStore } from '../store/host.js';
import { Button } from '../ui/button.js';
import { DropdownMenu, DropdownMenuContent, DropdownMenuLabel, DropdownMenuRadioGroup,
  DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger } from '../ui/dropdown-menu.js';

type Change = { modeId: GrokModeId } | { configId: string; value: string };

interface Scope {
  key: string;
  revision: number;
  state: GrokSessionState | null;
  generation: number;
  changing: number | null;
  handingOff: boolean;
}

export function useGrokState(bridge: ParleyBridge, ref: SessionRef, enabled: boolean) {
  const key = refKey(ref);
  const connections = useHostStore(host => host.connections);
  const [view, setView] = useState<{ scope: Scope; state: GrokSessionState | null }>();
  const [pending, setPending] = useState<{ scope: Scope; generation: number } | null>(null);
  const scope = useRef<Scope | null>(null);
  const [handoff, setHandoff] = useState<Scope | null>(null);

  function update(current: Scope, state: GrokSessionState | null): boolean {
    if (scope.current !== current || (state !== null && (state.generation < current.generation ||
      (current.state === null && state.generation === current.generation)))) return false;
    if (state !== null) current.generation = state.generation;
    current.state = state;
    setView({ scope: current, state });
    return true;
  }

  useEffect(() => {
    if (!enabled) return;
    const current: Scope = { key, revision: 0, state: null, generation: -1, changing: null, handingOff: false };
    scope.current = current;
    const off = bridge.on('grok.stateChanged', event => {
      if (refKey(event.ref) !== key) return;
      if (update(current, event.state)) current.revision++;
    });
    // A pushed update that arrived while reading is newer than the snapshot.
    void bridge.call('grok.getState', { ref }).then(state => {
      if (current.revision === 0) update(current, state);
    }).catch(error => {
      if (scope.current === current) console.warn('[parley] grok.getState', decodeIpcError(error).message);
    });
    return () => {
      if (scope.current === current) scope.current = null;
      off();
    };
  }, [bridge, key, enabled, connections]);

  const change = async (choice: Change): Promise<void> => {
    const current = scope.current;
    const session = current?.state;
    if (current?.key !== key || current.handingOff || session?.owner !== 'chat' || session.sessionId === null || session.busy) return;
    const { generation } = session;
    if (current.changing === generation) return;
    const revision = current.revision;
    current.changing = generation;
    const change = { scope: current, generation };
    setPending(change);
    try {
      const reply = 'modeId' in choice
        ? await bridge.call('grok.setMode', { ref, generation, ...choice })
        : await bridge.call('grok.setConfigOption', { ref, generation, ...choice });
      if (current.revision === revision && reply.generation === generation) update(current, reply);
    } catch (error) {
      if (scope.current === current && current.state?.generation === generation) toast.error(S.chat.grok.refused(decodeIpcError(error).message));
    } finally {
      if (current.changing === generation) current.changing = null;
      setPending(value => value === change ? null : value);
    }
  };

  const setOwner = async (owner: GrokOwner): Promise<void> => {
    const current = scope.current;
    const before = current?.state;
    if (current?.key !== key || current.handingOff || before?.owner !== 'chat' || owner !== 'terminal' ||
      before.sessionId === null || before.busy || current.changing === before.generation) return;
    current.handingOff = true;
    setHandoff(current);
    try {
      const reply = await bridge.call('grok.setOwner', { ref, generation: before.generation, owner });
      if (reply.owner === owner && reply.sessionId === before.sessionId && reply.generation > before.generation &&
        (current.state !== null || current.generation < reply.generation)) {
        update(current, reply);
      }
    } catch (error) {
      if (scope.current === current) toast.error(S.chat.grok.transferFailed(decodeIpcError(error).message));
    } finally {
      current.handingOff = false;
      setHandoff(value => value === current ? null : value);
    }
  };

  const state = enabled && view?.scope.key === key && view.scope === scope.current ? view.state : null;
  return {
    state, change, setOwner,
    changing: pending?.scope === scope.current && pending.generation === state?.generation,
    handingOff: handoff !== null && handoff === scope.current,
  };
}

function modeLabel(id: GrokModeId): string {
  return id === 'plan' ? S.chat.grok.plan : S.chat.grok.defaultMode;
}

export function GrokConfigMenu({ state, busy, change }: {
  state: GrokSessionState;
  busy: boolean;
  change(choice: Change): Promise<void>;
}): JSX.Element | null {
  if (state.modes.length === 0 && state.configOptions.length === 0) return null;
  const labels = [
    ...state.modes.filter(id => id === state.currentModeId).map(modeLabel),
    ...state.configOptions.map(option => {
      const choices = option.options.flatMap(item => 'group' in item ? item.options : [item]);
      return choices.find(item => item.value === option.currentValue)?.name ?? option.currentValue;
    }),
  ];
  const label = labels.join(' · ') || S.chat.grok.settings;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild disabled={busy}>
        <Button type="button" size="xs" variant="outline" className="min-w-0 max-w-[52%] shrink"
          aria-label={S.chat.grok.settings} title={label} data-testid="grok-config">
          <span className="min-w-0 truncate">{label}</span>
          <ChevronDown className="size-3 shrink-0" aria-hidden="true" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {state.modes.length === 0 ? null : <>
          <DropdownMenuLabel>{S.chat.grok.mode}</DropdownMenuLabel>
          <DropdownMenuRadioGroup value={state.currentModeId ?? ''}>
            {state.modes.map(modeId => (
              <DropdownMenuRadioItem key={modeId} value={modeId} onSelect={() => void change({ modeId })}>
                {modeLabel(modeId)}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </>}
        {state.configOptions.map((option, index) => (
          <Fragment key={option.id}>
            {index === 0 && state.modes.length === 0 ? null : <DropdownMenuSeparator />}
            <DropdownMenuLabel>{option.name}</DropdownMenuLabel>
            <DropdownMenuRadioGroup value={option.currentValue} onValueChange={value => void change({ configId: option.id, value })}>
              {option.options.map(item => 'group' in item ? (
                <Fragment key={item.group}>
                  <DropdownMenuLabel inset>{item.name}</DropdownMenuLabel>
                  {item.options.map(value => (
                    <DropdownMenuRadioItem key={value.value} value={value.value} title={value.description ?? undefined}>
                      {value.name || value.value}
                    </DropdownMenuRadioItem>
                  ))}
                </Fragment>
              ) : (
                <DropdownMenuRadioItem key={item.value} value={item.value} title={item.description ?? undefined}>
                  {item.name || item.value}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </Fragment>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
