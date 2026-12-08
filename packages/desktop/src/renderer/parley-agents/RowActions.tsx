/** Действия строки вкладки «Agents»: один составной блок — рамка с делителями, в сегментах квадратные кнопки-значки. */
import type { LucideIcon } from 'lucide-react';

export interface RowAction {
  key: string;
  icon: LucideIcon;
  /** Короткое слово: идёт в `title`, на экране не видно. */
  title: string;
  /** Доступное имя кнопки: «слово: имя строки». */
  label: string;
  onClick: () => void;
  disabled?: boolean;
  destructive?: boolean;
  /** Служебный атрибут для тестов и сценариев. */
  dataAttr?: string;
}

const SEGMENT = 'flex h-8 w-9 shrink-0 items-center justify-center text-muted-foreground outline-none transition-colors hover:bg-foreground/8 hover:text-foreground focus-visible:bg-foreground/8 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50';
const DESTRUCTIVE = 'hover:text-destructive focus-visible:text-destructive';

export function RowActions({ actions }: { actions: readonly RowAction[] }): JSX.Element | null {
  if (actions.length === 0) return null;
  return (
    <span className="inline-flex shrink-0 flex-nowrap items-center divide-x divide-border overflow-hidden rounded-lg border border-border" data-row-actions>
      {actions.map(({ key, icon: Icon, title, label, onClick, disabled, destructive, dataAttr }) => (
        <button key={key} type="button" className={`${SEGMENT} ${destructive === true ? DESTRUCTIVE : ''}`} title={title} aria-label={label}
          disabled={disabled} onClick={onClick} {...(dataAttr !== undefined ? { [dataAttr]: true } : {})}>
          <Icon aria-hidden size={16} />
        </button>
      ))}
    </span>
  );
}
