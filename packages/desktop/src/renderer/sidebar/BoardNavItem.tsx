/**
 * Пункт Flow в навигации сайдбара: открывает вкладку с доской; справа — сколько ждёт вас, у проекта в файлах — число карточек в Review,
 * пока хост умеет доску.
 */

import { Kanban } from 'lucide-react';
import type { ParleyBridge } from '../../shared/bridge.js';
import { S } from '../../shared/strings.js';
import { reviewCount } from '../board/board-model.js';
import { useBoardProjects, useBoardStore } from '../board/board-store.js';
import { useFlowProject } from '../flow/use-flow-project.js';
import { useWaitingCount } from '../flow/use-waiting-count.js';
import { badgeVariants } from '../ui/badge.js';

export function BoardNavItem({ bridge, onOpen, className }: { bridge: ParleyBridge; onOpen(): void; className: string }): JSX.Element {
  const supported = useBoardStore((state) => state.supported);
  const review = reviewCount(useBoardProjects());
  // Проект в базе: то же число, что «Ждёт вас» на обзоре; иначе — карточки в Review.
  const waiting = useWaitingCount(bridge, useFlowProject());
  const count = waiting ?? review;
  return (
    <button type="button" onClick={onOpen} className={className}>
      <Kanban className="size-3.5 shrink-0" aria-hidden="true" />
      <span className="flex-1 text-left">{S.flow.title}</span>
      {/* Бейдж — `span`, а не `Badge`: тот рисует `div`, а в кнопке допустим только поток фраз. */}
      {supported && count > 0 ? (
        <span className={badgeVariants({ variant: 'accent' })} aria-label={waiting === null ? S.board.reviewWaiting(count) : `${S.flow.needs.title}: ${count}`}>
          {count}
        </span>
      ) : null}
    </button>
  );
}
