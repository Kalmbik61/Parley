/**
 * Карточка разрешения (план 2026-10-01, решения 3 и 4, кусок 4a, решение Р): что именно агент хочет
 * сделать и кнопки «Allow», «Allow and don't ask again» (только если CLI предложил правило —
 * `suggestions` с `addRules`) и «Deny» с необязательным текстом для модели. Решение уходит
 * `feed.decide`; ответа хуку без клика человека здесь нет.
 *
 * Тело по `toolInput`: `Bash` — команда и описание; `Edit`/`MultiEdit` — путь и «до/после» (хунков на
 * этапе запроса нет); `Write` — путь и свёрнутое содержимое; `browser_evaluate` Parley — аргументы сразу, код как есть
 * (D4 живых проверок 2026-10-20: человек одобряет скрипт, видя его); прочее, в том числе MCP, — свёрнутые аргументы JSON.
 * Длинное переносится и прокручивается внутри карточки, кнопки переносятся рядом.
 */

import { useState } from 'react';
import type { FeedPermissionCard } from '@parley/core';
import { textPairToHunks } from '@parley/core/feed-patch';
import { S } from '../../../shared/strings.js';
import { Button } from '../../ui/button.js';
import { Input } from '../../ui/input.js';
import { toolHeadline } from '../feed-model.js';
import { DiffHunks } from '../items/DiffHunks.js';
import { useChatUiStore, EMPTY_CARD_DRAFT } from '../ui-store.js';
import { alwaysRules } from './always-rules.js';
import { CardFrame } from './CardFrame.js';
import { CardNote } from './CardNote.js';
import { useCardDecision } from './use-card-decision.js';

const BLOCK = 'm-0 max-h-48 overflow-auto whitespace-pre-wrap rounded border border-border bg-muted/40 px-2 py-1 font-mono text-xs [overflow-wrap:anywhere]';

/** Скрипт агента в странице: так его зовут и Claude Code, и лента Codex (`mcp__<сервер>__<инструмент>`). */
const BROWSER_EVALUATE = 'mcp__parley__browser_evaluate';
/** Аргументы `browser_evaluate`, в которых код. */
const SCRIPT_KEYS = new Set(['expression', 'function']);

/** Аргументы скрипта строками: код — с новой строки как есть (без экранирования JSON), прочие строки — как есть, иное — JSON. */
function scriptArguments(input: Record<string, unknown>): string {
  return Object.entries(input)
    .map(([key, value]) => {
      if (typeof value !== 'string') return `${key}: ${JSON.stringify(value)}`;
      return SCRIPT_KEYS.has(key) ? `${key}:\n${value}` : `${key}: ${value}`;
    })
    .join('\n');
}

function str(input: Record<string, unknown>, key: string): string | null {
  const value = input[key];
  return typeof value === 'string' ? value : null;
}

function Collapsible({ label, hideLabel, children }: { label: string; hideLabel: string; children: JSX.Element }): JSX.Element {
  const [open, setOpen] = useState(false);
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <button
        type="button"
        data-testid="card-toggle"
        aria-expanded={open}
        onClick={() => setOpen((was) => !was)}
        className="self-start text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground"
      >
        {open ? hideLabel : label}
      </button>
      {open ? children : null}
    </div>
  );
}

/** Превью `diff`: путь и хунки ленты, без колонок «до/после». */
function DiffPreview({ path, oldText, newText }: { path: string; oldText: string | null; newText: string }): JSX.Element {
  const { hunks } = textPairToHunks(oldText ?? '', newText);
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <PathLine path={path} />
      {hunks.length > 0 ? <DiffHunks hunks={hunks} /> : null}
    </div>
  );
}

function PathLine({ path }: { path: string }): JSX.Element {
  return <span className="min-w-0 font-mono text-xs [overflow-wrap:anywhere]">{path}</span>;
}

function Change({ before, after }: { before: string; after: string }): JSX.Element {
  return (
    <div className="grid min-w-0 gap-1 sm:grid-cols-2">
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className="text-xs text-muted-foreground">{S.chat.card.before}</span>
        <pre data-testid="card-before" className={BLOCK}>{before}</pre>
      </div>
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className="text-xs text-muted-foreground">{S.chat.card.after}</span>
        <pre data-testid="card-after" className={BLOCK}>{after}</pre>
      </div>
    </div>
  );
}

function Details({ item }: { item: FeedPermissionCard }): JSX.Element {
  if (item.permissionPreview !== undefined) {
    return (
      <>
        {item.permissionPreview.map((part, at) => part.type === 'text'
          ? <pre key={at} className={BLOCK}>{part.text}</pre>
          : (
            <DiffPreview key={at} path={part.path} oldText={part.oldText} newText={part.newText} />
          ))}
      </>
    );
  }
  const input = item.toolInput;
  const path = str(input, 'file_path');
  if (item.toolName === 'Bash') {
    const command = str(input, 'command');
    const description = str(input, 'description');
    return (
      <>
        {command === null ? null : <pre data-testid="card-command" className={BLOCK}>{command}</pre>}
        {description === null ? null : <p className="m-0 text-xs text-muted-foreground [overflow-wrap:anywhere]">{description}</p>}
      </>
    );
  }
  if (item.toolName === 'Edit' && path !== null) {
    return (
      <>
        <PathLine path={path} />
        <Change before={str(input, 'old_string') ?? ''} after={str(input, 'new_string') ?? ''} />
      </>
    );
  }
  if (item.toolName === 'MultiEdit' && path !== null) {
    const edits = Array.isArray(input['edits']) ? (input['edits'] as unknown[]) : [];
    return (
      <>
        <PathLine path={path} />
        {edits.map((edit, at) => {
          const entry = (typeof edit === 'object' && edit !== null ? edit : {}) as Record<string, unknown>;
          return <Change key={at} before={str(entry, 'old_string') ?? ''} after={str(entry, 'new_string') ?? ''} />;
        })}
      </>
    );
  }
  if (item.toolName === 'Write' && path !== null) {
    return (
      <>
        <PathLine path={path} />
        {/* `key` — смена инструмента в той же строке даёт новый свёрнутый блок, а не прежний раскрытый. */}
        <Collapsible key="content" label={S.chat.card.showContent} hideLabel={S.chat.card.hideContent}>
          <pre data-testid="card-content" className={BLOCK}>{str(input, 'content') ?? ''}</pre>
        </Collapsible>
      </>
    );
  }
  const { name } = toolHeadline(item.toolName, input);
  if (item.toolName === BROWSER_EVALUATE) {
    return (
      <>
        <span className="font-mono text-xs [overflow-wrap:anywhere]">{name}</span>
        <pre data-testid="card-arguments" className={BLOCK}>{scriptArguments(input)}</pre>
      </>
    );
  }
  return (
    <>
      <span className="font-mono text-xs [overflow-wrap:anywhere]">{name}</span>
      <Collapsible key="arguments" label={S.chat.card.showArguments} hideLabel={S.chat.card.hideArguments}>
        <pre data-testid="card-arguments" className={BLOCK}>{JSON.stringify(input, null, 2)}</pre>
      </Collapsible>
    </>
  );
}

function settledStatus(item: FeedPermissionCard): string {
  if (item.state === 'allowed' && item.always === true) return S.chat.card.allowedAlways;
  if (item.state === 'denied' && item.message !== undefined && item.message !== '') return S.chat.card.deniedWith(item.message);
  return item.state === 'pending' ? S.chat.waiting : S.chat.cardState[item.state];
}

export function PermissionCard({ item }: { item: FeedPermissionCard }): JSX.Element {
  const { key, deciding, note, decide } = useCardDecision(item.cardId);
  const message = useChatUiStore((state) => (state.cardDrafts[key] ?? EMPTY_CARD_DRAFT).message);
  if (item.state !== 'pending') return <CardFrame item={item} status={settledStatus(item)} />;

  if (item.permissionOptions !== undefined) {
    return (
      <CardFrame item={item} status={null}>
        <Details item={item} />
        {item.truncated === true ? <p className="m-0 text-xs text-[var(--status-warning-text)]">{S.chat.inputTruncated}</p> : null}
        <div className="flex flex-wrap items-center gap-2">
          {item.permissionOptions.map(({ kind, name, optionId }) => {
            const behavior = kind.startsWith('allow_') ? 'allow' : 'deny';
            return (
              <Button
                key={optionId}
                type="button"
                size="xs"
                variant={kind === 'allow_once' ? 'default' : 'outline'}
                className="h-auto min-h-6 max-w-full whitespace-normal [overflow-wrap:anywhere]"
                disabled={deciding}
                onClick={() => decide({ kind: 'permission', behavior, optionId })}
              >
                {name}
              </Button>
            );
          })}
        </div>
        <CardNote note={note} />
      </CardFrame>
    );
  }

  const rules = alwaysRules(item.suggestions);
  const deny = (): void => {
    const text = message.trim();
    decide({ kind: 'permission', behavior: 'deny', ...(text === '' ? {} : { message: text }) });
  };
  return (
    <CardFrame item={item} status={null}>
      <Details item={item} />
      {item.truncated === true ? <p className="m-0 text-xs text-[var(--status-warning-text)]">{S.chat.inputTruncated}</p> : null}
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" size="xs" data-testid="card-allow" disabled={deciding} onClick={() => decide({ kind: 'permission', behavior: 'allow' })}>
          {S.chat.card.allow}
        </Button>
        {rules === null ? null : (
          <Button
            type="button"
            size="xs"
            variant="outline"
            data-testid="card-allow-always"
            title={rules.length === 0 ? undefined : S.chat.card.allowAlwaysTitle(rules.join(', '))}
            disabled={deciding}
            onClick={() => decide({ kind: 'permission', behavior: 'allow', always: true })}
          >
            {S.chat.card.allowAlways}
          </Button>
        )}
        <Button type="button" size="xs" variant="outline" data-testid="card-deny" disabled={deciding} onClick={deny}>
          {S.chat.card.deny}
        </Button>
        <Input
          data-testid="card-deny-message"
          aria-label={S.chat.card.denyMessage}
          placeholder={S.chat.card.denyMessage}
          value={message}
          disabled={deciding}
          onChange={(event) => useChatUiStore.getState().setCardDraft(key, { message: event.target.value })}
          className="h-6 min-w-40 flex-1 px-2 text-xs"
        />
      </div>
      <CardNote note={note} />
    </CardFrame>
  );
}
