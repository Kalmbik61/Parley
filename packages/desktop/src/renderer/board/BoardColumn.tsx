/** Колонка доски: название, число и прокручиваемый список карточек. */
import { useId, type ReactNode } from 'react';
import { useDndMonitor, useDroppable } from '@dnd-kit/core';
import { MoreHorizontal, Zap } from 'lucide-react';
import { S } from '../../shared/strings.js';
import { boardRuleCardFromDragEnd, type BoardRuleDropData, type DragItem } from '../layout/dnd.js';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSub, DropdownMenuSubContent,
  DropdownMenuSubTrigger, DropdownMenuTrigger,
} from '../ui/dropdown-menu.js';

export interface RuleControl { key: string; project: string; agent: string | null; open(): void }
type RuleDrop = Extract<DragItem, { kind: 'card' }>;
interface BoardColumnProps {
  title: string;
  count: number;
  top?: ReactNode;
  children: ReactNode;
  rules?: readonly RuleControl[];
  drop?: { projectPaths: readonly string[]; onCard(card: RuleDrop): void };
}

function RuleDropMonitor({ id, onCard }: { id: string; onCard(card: RuleDrop): void }): null {
  useDndMonitor({ onDragEnd: event => {
    const card = boardRuleCardFromDragEnd(event, id);
    if (card !== null) onCard(card);
  } });
  return null;
}

/** Меню «Column rule…» в шапке колонки: без правил его нет. Общее с колонкой Flow. */
export function ColumnRuleMenu({ title, rules }: { title: string; rules: readonly RuleControl[] }): JSX.Element | null {
  if (rules.length === 0) return null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" aria-label={S.board.columnActions(title)}
          className="inline-flex size-6 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:bg-foreground/10">
          <MoreHorizontal className="size-3.5" aria-hidden="true" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {rules.length === 1 ? (
          <DropdownMenuItem onSelect={rules[0]!.open}>{S.board.columnRule}</DropdownMenuItem>
        ) : (
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>{S.board.columnRule}</DropdownMenuSubTrigger>
            <DropdownMenuSubContent>
              {rules.map(rule => <DropdownMenuItem key={rule.key} onSelect={rule.open}>{rule.project}</DropdownMenuItem>)}
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Полоса «Агент запускается здесь» под шапкой колонки. */
export function ColumnRuleStrips({ rules }: { rules: readonly RuleControl[] }): JSX.Element {
  return (
    <>
      {rules.map(rule => rule.agent !== null && (
        <button key={rule.key} type="button" title={rule.project} onClick={rule.open}
          className="flex min-w-0 items-center gap-1.5 rounded-md bg-primary/10 px-2 py-1 text-left text-xs text-primary hover:bg-primary/20">
          <Zap className="size-3.5 shrink-0" aria-hidden="true" />
          <span className="truncate">{S.board.ruleStartsHere(rule.agent)}</span>
        </button>
      ))}
    </>
  );
}

export function BoardColumn({ title, count, top, children, rules = [], drop }: BoardColumnProps): JSX.Element {
  const id = `board-rule-${useId()}`;
  const data: BoardRuleDropData = { kind: 'board-rule', projectPaths: drop?.projectPaths ?? [] };
  const canDrop = data.projectPaths.length > 0;
  const { setNodeRef, isOver } = useDroppable({ id, data, disabled: !canDrop });
  return (
    <section ref={canDrop ? setNodeRef : undefined} data-rule-drop-over={canDrop && isOver ? '' : undefined}
      className="flex min-h-0 w-[264px] shrink-0 flex-col gap-2 rounded-lg data-[rule-drop-over]:ring-2 data-[rule-drop-over]:ring-primary/50" aria-label={title}>
      {canDrop && drop !== undefined && <RuleDropMonitor id={id} onCard={drop.onCard} />}
      <div className="flex min-h-6 items-center justify-between gap-1 px-1">
        <h3 className="flex min-w-0 items-baseline gap-1.5 text-sm font-medium">
          <span className="truncate">{title}</span>
          <span className="text-xs text-muted-foreground" data-board-count>{count}</span>
        </h3>
        <ColumnRuleMenu title={title} rules={rules} />
      </div>
      <ColumnRuleStrips rules={rules} />
      {top}
      <ul className="scrollbar-sleek flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto">{children}</ul>
    </section>
  );
}
