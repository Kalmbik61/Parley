/** Карточка задачи, которую ведёт команда (спецификация движка, §10): этап, круг и что происходит — одной строкой. */
import { S } from '../../shared/strings.js';
import { waitText } from './stop-text.js';
import type { FlowTask } from './task-model.js';

/** Пустая — команды на карточке нет или её работа принята. */
export function flowLine({ column, execution: { flow, proposal, analysis, stopped } }: FlowTask): string {
  const F = S.flow.team;
  // Остановленную команду зовут продолжить, а не начинать: «Start» пошёл бы без сделанного.
  if (stopped !== undefined && column === 'backlog') return F.change.stoppedCard;
  if (flow === undefined || flow.state === 'released') {
    // Предложение ждёт человека только в Backlog: у готовой карточки оно осталось у хоста от принятого запуска.
    if (column !== 'backlog') return '';
    if (proposal === undefined) return '';
    if (proposal.state === 'failed') return proposal.reason === undefined ? F.parseFailed : waitText(proposal.reason);
    if (proposal.asks === true) return waitText('question');
    // Разбор стоит: на экране запуска, на запросе, на лимите.
    if (proposal.reason !== undefined) return waitText(proposal.reason);
    return proposal.state === 'parsing' ? F.parsing : F.ready;
  }
  // Причина ожидания точнее состояния; работающему без очереди добавить нечего.
  const tail = flow.waitReason !== null ? waitText(flow.waitReason)
    : flow.queue !== null ? F.place(flow.queue)
      : flow.state === 'working' ? null : flow.state === 'review' && analysis ? F.findings.ready : F.state[flow.state];
  return [flow.stage === null ? null : F.stageName[flow.stage], F.round(flow.round), tail].filter(part => part !== null).join(' · ');
}
