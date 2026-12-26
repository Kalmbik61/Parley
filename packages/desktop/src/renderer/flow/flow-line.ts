/** Карточка задачи, которую ведёт команда (спецификация движка, §10): этап, круг и что происходит — одной строкой. */
import { S } from '../../shared/strings.js';
import type { FlowTask } from './task-model.js';

/** Пустая — команды на карточке нет или её работа принята. */
export function flowLine({ column, execution: { flow, proposal, analysis, stopped } }: FlowTask): string {
  const F = S.flow.team;
  // Остановленную команду зовут продолжить, а не начинать: «Start» пошёл бы без сделанного.
  if (stopped !== undefined && column === 'backlog') return F.change.stoppedCard;
  if (flow === undefined || flow.state === 'released') {
    // Предложение ждёт человека только в Backlog: у готовой карточки оно осталось у хоста от принятого запуска.
    if (column !== 'backlog') return '';
    if (proposal?.state === 'failed') return (F.reason as Record<string, string>)[proposal.reason ?? ''] ?? F.parseFailed;
    return proposal === undefined ? '' : proposal.asks === true ? F.reason.question : proposal.state === 'parsing' ? F.parsing : F.ready;
  }
  // Причина ожидания точнее состояния; работающему без очереди добавить нечего.
  const tail = flow.waitReason !== null ? F.reason[flow.waitReason]
    : flow.queue !== null ? F.place(flow.queue)
      : flow.state === 'working' ? null : flow.state === 'review' && analysis ? F.findings.ready : F.state[flow.state];
  return [flow.stage === null ? null : F.stageName[flow.stage], F.round(flow.round), tail].filter(part => part !== null).join(' · ');
}
