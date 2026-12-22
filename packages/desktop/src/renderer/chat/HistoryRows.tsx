import { ChevronRight, Loader2 } from 'lucide-react';
import type { FeedItem } from '@parley/core';
import { S } from '../../shared/strings.js';
import { cn } from '../lib/cn.js';
import { Button } from '../ui/button.js';
import { CardFrame } from './cards/CardFrame.js';
import { isNativeKimiPrompt } from './feed-model.js';
import { ErrorItem } from './items/ErrorItem.js';
import { MailItem } from './items/MailItem.js';
import { NoticeItem } from './items/NoticeItem.js';
import { ProcessGroup } from './items/ProcessGroup.js';
import { PromptItem, type PromptGuest } from './items/PromptItem.js';
import { TextItem } from './items/TextItem.js';
import { ToolItem } from './items/ToolItem.js';
import { TurnItem } from './items/TurnItem.js';
import { groupTitle } from './turn-fold.js';
import type { ConversationHistory } from './use-conversation-history.js';

/** Гостевая сессия: раунд в архиве показывается текстом, а не JSON-ом. */
export type ArchivedPrompt = (text: string) => { text: string; guest: PromptGuest } | null;

type Section = ConversationHistory['sections'][number];
type HistoryContent =
  | { kind: 'heading'; section: Section }
  | { kind: 'page'; section: Section }
  | { kind: 'group'; items: FeedItem[] }
  | { kind: 'item'; item: FeedItem };

export interface HistoryRow {
  key: string;
  segmentId: string;
  history: HistoryContent;
}

export function historyRows(scopeKey: string, sections: readonly Section[], expanded: ReadonlySet<string>): HistoryRow[] {
  const rows: HistoryRow[] = [];
  for (const section of sections) {
    const segmentId = section.segment.id;
    const push = (history: HistoryContent, id = ''): HistoryRow => {
      const row = { key: JSON.stringify([scopeKey, segmentId, history.kind, id]), segmentId, history };
      rows.push(row);
      return row;
    };
    push({ kind: 'heading', section });
    if (!section.open) continue;
    const { page } = section;
    if (page === undefined || page.loading || page.error || page.unavailable || page.before !== null || page.items.length === 0) {
      push({ kind: 'page', section });
    }
    let steps: FeedItem[] = [];
    const flush = (): void => {
      if (steps.length === 0) return;
      const group = push({ kind: 'group', items: steps }, steps[0]!.id);
      if (expanded.has(group.key)) for (const item of steps) push({ kind: 'item', item }, item.id);
      steps = [];
    };
    for (const item of page?.items ?? []) {
      if (item.kind === 'agent' || item.kind === 'tool') {
        steps.push(item);
      } else {
        flush();
        push({ kind: 'item', item }, item.id);
      }
    }
    flush();
  }
  return rows;
}

function ArchivedItem({ item, expanded, toggle, archivedPrompt }: { item: FeedItem; expanded: boolean; toggle: () => void; archivedPrompt: ArchivedPrompt | undefined }): JSX.Element {
  switch (item.kind) {
    case 'prompt': {
      const round = archivedPrompt?.(item.text);
      if (round) return <PromptItem text={round.text} images={item.images} guest={round.guest} archived />;
      return <PromptItem text={item.text} images={item.images} nativeKimi={isNativeKimiPrompt(item.id)} archived />;
    }
    case 'text':
      return <TextItem item={item} archived />;
    case 'tool':
      return <ToolItem item={item} expanded={expanded} onToggle={toggle} archived />;
    case 'agent':
      return (
        <div data-testid="chat-history-agent" className="space-y-1 text-xs [overflow-wrap:anywhere]">
          <p className="font-medium">{item.description ?? item.agentType ?? S.chat.fold.kinds.agents}</p>
          {item.prompt === null ? null : <p className="whitespace-pre-wrap">{item.prompt}</p>}
          {item.result === undefined ? null : <p className="whitespace-pre-wrap">{item.result}</p>}
          {item.children.map(tool => <ToolItem key={tool.id} item={tool} compact archived />)}
        </div>
      );
    case 'permission':
    case 'question':
    case 'plan':
      return (
        <CardFrame item={item} status={S.chat.previous.archived} archived>
          {item.kind === 'plan' ? <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{item.plan}</p> : null}
          {item.kind === 'question' ? item.questions.map((question, index) =>
            <div key={index} className="whitespace-pre-wrap [overflow-wrap:anywhere]">
              <p>{question.question}</p>
              {question.options.map((option, optionIndex) => <p key={optionIndex} className="text-xs text-muted-foreground">{option.label}</p>)}
              {item.answers?.[question.question] === undefined ? null : <p>{item.answers[question.question]}</p>}
            </div>) : null}
        </CardFrame>
      );
    case 'error':
      return <ErrorItem item={item} archived />;
    case 'mail':
      return <MailItem item={item} />;
    case 'notice':
      return <NoticeItem item={item} />;
    case 'turn':
      return <TurnItem item={item} />;
  }
}

export function HistoryRowView({ row, controls, providerLabel, expanded, toggle, keepScroll, archivedPrompt }: {
  row: HistoryRow;
  controls: ConversationHistory;
  providerLabel: (id: string) => string;
  expanded: boolean;
  toggle: () => void;
  keepScroll: () => void;
  archivedPrompt?: ArchivedPrompt | undefined;
}): JSX.Element | null {
  const { history, segmentId } = row;
  const copy = S.chat.previous;
  if (history.kind === 'heading') {
    const { segment, open } = history.section;
    return (
      <h2 data-testid="chat-history-section" className="m-0 border-y border-border">
        <button
          type="button"
          data-testid="chat-history-toggle"
          aria-expanded={open}
          onClick={() => { keepScroll(); controls.toggle(segmentId); }}
          className="flex w-full items-center gap-2 rounded-sm px-2 py-2 text-left text-xs font-medium text-muted-foreground hover:bg-foreground/7"
        >
          <ChevronRight aria-hidden="true" className={cn('size-3.5 shrink-0', open && 'rotate-90')} />
          <span className="min-w-0 [overflow-wrap:anywhere]">
            {copy.title} · {providerLabel(segment.provider)} · {segment.model || copy.unknownModel}
          </span>
        </button>
      </h2>
    );
  }
  if (history.kind === 'page') {
    const page = history.section.page;
    const retry = page?.error || page?.unavailable;
    let status: string | null = null;
    if (page === undefined || page.loading) status = copy.loading;
    else if (retry) status = copy.unavailable;
    else if (page.items.length === 0 && page.before === null) status = copy.empty;
    return (
      <div className="flex flex-wrap items-center gap-2 px-2 text-xs text-muted-foreground">
        {status === null ? null : <span role="status" data-testid="chat-history-status">{status}</span>}
        {page !== undefined && (retry || page.before !== null) ? (
          <Button
            type="button"
            variant="outline"
            size="xs"
            data-testid={retry ? 'chat-history-retry' : 'chat-history-load-older'}
            disabled={page.loading}
            onClick={() => { keepScroll(); controls.load(segmentId); }}
          >
            {page.loading ? <Loader2 className="size-3 animate-spin" aria-hidden="true" /> : null}
            {retry ? S.common.retry : copy.loadOlder}
          </Button>
        ) : null}
      </div>
    );
  }
  if (history.kind === 'group') {
    return <ProcessGroup title={groupTitle(history.items).title} items={history.items} open={expanded} onToggle={toggle} />;
  }
  return (
    <div data-testid="chat-history-row" data-history-item-id={history.item.id}>
      <ArchivedItem item={history.item} expanded={expanded} toggle={toggle} archivedPrompt={archivedPrompt} />
    </div>
  );
}
