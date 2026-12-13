/** Тело вкладки «Agents»: один список своих агентов Parley на всю работу. */
import type { ParleyBridge } from '../../../shared/bridge.js';
import { AgentsView } from '../../parley-agents/AgentsView.js';

export interface AgentsBodyProps {
  bridge: ParleyBridge;
  /** Работа активна — `LayoutBodyContext.active` из `GroupView`: терминал под кнопкой в фоновой работе не виден. */
  active: boolean;
}

export function AgentsBody({ bridge, active }: AgentsBodyProps): JSX.Element {
  return <AgentsView bridge={bridge} active={active} />;
}
