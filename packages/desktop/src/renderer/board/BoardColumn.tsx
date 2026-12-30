/** Колонка доски: название, число и прокручиваемый список карточек. */
import type { ReactNode } from 'react';
import { MoreHorizontal, Zap } from 'lucide-react';
import { S } from '../../shared/strings.js';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSub, DropdownMenuSubContent,
  DropdownMenuSubTrigger, DropdownMenuTrigger,
} from '../ui/dropdown-menu.js';

export interface RuleControl { key: string; project: string; agent: string | null; open(): void }
interface BoardColumnProps {
  title: string;
  count: number;
  children: ReactNode;
  rules?: readonly RuleControl[];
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

export function BoardColumn({ title, count, children, rules = [] }: BoardColumnProps): JSX.Element {
  return (
    <section className="flex min-h-0 w-[264px] shrink-0 flex-col gap-2" aria-label={title}>
      <div className="flex min-h-6 items-center justify-between gap-1 px-1">
        <h3 className="flex min-w-0 items-baseline gap-1.5 text-sm font-medium">
          <span className="truncate">{title}</span>
          <span className="text-xs text-muted-foreground" data-board-count>{count}</span>
        </h3>
        <ColumnRuleMenu title={title} rules={rules} />
      </div>
      <ColumnRuleStrips rules={rules} />
      <ul className="scrollbar-sleek flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto">{children}</ul>
    </section>
  );
}
