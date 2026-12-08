/** Тело вкладки «Agents»: один список своих агентов Parley на всю работу. */
import type { ParleyBridge } from '../../../shared/bridge.js';
import { AgentsView } from '../../parley-agents/AgentsView.js';

export interface AgentsBodyProps {
  bridge: ParleyBridge;
  /** Работа активна — `LayoutBodyContext.active` из `GroupView`; вкладке пока не нужен. */
  active: boolean;
}

export function AgentsBody({ bridge }: AgentsBodyProps): JSX.Element {
  return <AgentsView bridge={bridge} />;
}
