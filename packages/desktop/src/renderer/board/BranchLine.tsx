/**
 * Итог агента `own` на карточке и в панели: `Branch agent/b-014-1`, под ней `3 files changed` (макет 4), с копированием имени, ссылка `refs/parley/…`
 * с подписью, когда ветка уже была, или «Nothing changed». Длинное имя обрезается, а не растягивает карточку: полное — в подсказке.
 */
import { useEffect, useState } from 'react';
import { Check, Copy, GitBranch } from 'lucide-react';
import { S } from '../../shared/strings.js';
import { Button } from '../ui/button.js';
import type { OwnResult } from './dispatch-text.js';

const COPIED_MS = 1500;

export function BranchLine({ result }: { result: OwnResult }): JSX.Element {
  const D = S.board.dispatch;
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return undefined;
    const timer = setTimeout(() => setCopied(false), COPIED_MS);
    return () => clearTimeout(timer);
  }, [copied]);
  if (result.kind === 'nothing') {
    return <div className="min-w-0 truncate text-xs text-muted-foreground" data-board-branch="nothing">{D.nothingChanged}</div>;
  }
  const copy = (): void => {
    navigator.clipboard.writeText(result.name).then(
      () => setCopied(true),
      (error: unknown) => console.warn('[parley] clipboard', error),
    );
  };
  const copyLabel = copied ? D.copied : D.copyName;
  const files = D.filesChanged(result.files);
  return (
    <div className="flex min-w-0 flex-col gap-0.5 text-xs text-muted-foreground" data-board-branch={result.kind}>
      <div className="flex min-w-0 items-center gap-1">
        <GitBranch className="size-3.5 shrink-0" aria-hidden="true" />
        <span className="shrink-0">{result.kind === 'kept' ? D.branchKept : D.branch}</span>
        <code className="min-w-0 truncate font-mono text-foreground" title={result.name} data-board-branch-name="">{result.name}</code>
        <Button type="button" size="icon-xs" variant="ghost" className="shrink-0" aria-label={copyLabel} title={copyLabel} onClick={copy}>
          {copied ? <Check className="size-3.5" aria-hidden="true" /> : <Copy className="size-3.5" aria-hidden="true" />}
        </Button>
      </div>
      <span className="min-w-0 truncate">{files}</span>
      {result.kind === 'kept' && <span className="[overflow-wrap:anywhere]">{D.branchKeptHint}</span>}
    </div>
  );
}
