/** Вид вкладки «Agents»: пока заголовок и пустое место (список и форма — следующие задачи). */
import type { ParleyBridge } from '../../shared/bridge.js';
import { S } from '../../shared/strings.js';

export function AgentsView(props: { bridge: ParleyBridge }): JSX.Element {
  // Мост нужен списку и форме следующих задач; пока вид его не читает.
  void props.bridge;
  return (
    <div className="flex h-full min-h-0 flex-col gap-3 p-(--space-3)">
      <h2 className="shrink-0 font-heading text-lg">{S.parleyAgents.title}</h2>
    </div>
  );
}
