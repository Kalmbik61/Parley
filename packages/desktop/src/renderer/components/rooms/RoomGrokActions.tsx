import { useEffect, useRef, useState } from 'react';
import type { GrokRoomAction } from '@parley/protocol';
import type { ParleyBridge } from '../../../shared/bridge.js';
import { S } from '../../../shared/strings.js';
import { ChatEnvContext } from '../../chat/chat-env.js';
import { sessionTag } from '../../lib/participant.js';
import { CardItem } from '../../chat/items/CardItem.js';

const REFRESH_MS = 1_500;

interface ActionView {
  actions: GrokRoomAction[];
  settled: Set<string>;
}
const keyOf = (action: GrokRoomAction) => action.sessionId + '\0' + action.card.cardId;

export function RoomGrokActions({ bridge, projectPath, workId, roomId, labelOf }: {
  bridge: ParleyBridge;
  projectPath: string;
  workId: string;
  roomId: string;
  labelOf(id: string): string | null;
}): JSX.Element | null {
  const [actions, setActions] = useState<GrokRoomAction[]>([]);
  const active = useRef<ActionView | undefined>();
  useEffect(() => {
    const current: ActionView = { actions: [], settled: new Set<string>() };
    active.current = current;
    setActions([]);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      try {
        const snapshot = await bridge.call('grok.roomActions', { projectPath, workId, roomId });
        if (active.current !== current) return;
        current.actions = snapshot.actions.filter(action => !current.settled.has(keyOf(action)));
        setActions(current.actions);
      } catch {
        if (active.current === current) setActions([]);
      } finally {
        if (active.current === current) timer = setTimeout(() => void load(), REFRESH_MS);
      }
    };
    void load();
    return () => {
      active.current = undefined;
      clearTimeout(timer);
    };
  }, [bridge, projectPath, workId, roomId]);

  if (actions.length === 0) return null;
  return (
    <aside aria-label={S.chat.grok.roomActions} data-room-grok-actions="" className="mx-9 mt-2 flex max-h-[40%] shrink-0 flex-col gap-2 overflow-y-auto">
      <h2 className="m-0 text-xs font-medium text-muted-foreground">{S.chat.grok.roomActions}</h2>
      {actions.map(action => {
        const key = keyOf(action);
        const ref = { projectPath, workId, sessionId: action.sessionId };
        const current = active.current;
        return (
          <div key={key} className="flex flex-col gap-1" data-grok-action-session={action.sessionId}>
            <span className="text-xs text-muted-foreground">{labelOf(action.sessionId) ?? sessionTag(action.sessionId)}</span>
            <ChatEnvContext.Provider value={{ bridge, sessionRef: ref, decideInContext: async (cardId, decision) => {
              if (current === undefined || active.current !== current || !current.actions.some(item => keyOf(item) === key)) {
                return { applied: false, state: 'stale' };
              }
              const result = await bridge.call('grok.decideRoomAction', { ref, roomId, cardId, decision });
              if (active.current === current && (result.applied || result.state !== 'pending')) {
                current.settled.add(key);
                current.actions = current.actions.filter(item => keyOf(item) !== key);
                setActions(current.actions);
              }
              return result;
            } }}>
              <CardItem item={action.card} />
            </ChatEnvContext.Provider>
          </div>
        );
      })}
    </aside>
  );
}
