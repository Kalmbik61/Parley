import { useFeedUnavailableReason } from '../lib/feed-view.js';
/**
 * Тулбар вкладки сессии (план 2026-10-01, Task 3, п. 4): сегмент «Chat | Terminal». Есть в обоих
 * видах — в терминале он над поверхностью (`TerminalSurface` с отступом `TAB_TOOLBAR_PX`), иначе
 * вернуться в чат можно было бы только палитрой. Выбор пишется полем `view` вкладки в раскладку и
 * переживает перезапуск. Вид «Chat» сессии недоступен (Codex, старый `claude`) — сегмент выключен с
 * подсказкой. В виде «Chat» справа — меню режима разрешений (кусок 4a, решение 9: подпись текущего
 * режима из ленты, пункты Manual / Accept edits / Plan; выбор уходит `sessions.setMode` из `ChatView`)
 * и кнопка «модель · effort» (нормалайзер модели и effort 2026-10-06, 5.9): меню из двух разделов — модели провайдера
 * и уровни модели из карты, выбор уходит `sessions.setModel` / `sessions.setEffort` из `ChatView`; у хоста без этих
 * методов — подпись модели простым текстом («Stop» ушёл в поле ввода).
 * Левее них, пока в ленте есть работающие карточки агентов, — «N agents running» (кусок 4b): клик ведёт ленту к первой из
 * них. Высота фиксирована и строки не переносятся: от неё зависит отступ поверхности терминала. Правее всего — кнопка плана
 * сессии (`plan/PlanToggle.tsx`) и кнопка
 * «Browser» панели браузера сессии (`browser/panel/PanelToggle.tsx`, этап B2). По центру — где человек: тег и ярлык
 * сессии, как в строке сайдбара (`sessionRowLabel`); длинный обрезается многоточием с полным текстом в подсказке и
 * занимает только свободное место между соседями: где осмысленному куску места нет, плашки нет (ярлык виден во вкладке).
 *
 * Шапка вида уже 640 px (рядом с панелью плана или браузера остаётся от 240): сегмент слева и группа действий справа не
 * сжимаются, чипы уходят по списку `display: none` (контейнерные запросы к `@container/toolbar`), а значит и из порядка Tab.
 * Уже 640 — расход, плашка, ветка, статус CLI; уже 480 — роль, рой, контекст, модель, настройки; уже 340 — режим. Кнопка
 * работающих агентов и чип процессов остаются всегда (из них останавливают работу): уже 800 — значком с числом. Если они
 * не помещаются вместе с краями, сжимаются подписи краёв, последней уходит «поделиться». То, что всё же не влезло,
 * обрезается внутри середины и на правые кнопки не ложится.
 *
 * Левее подписи, после чипа роли, — чип ветки сессии (`BranchChip`): у worktree её ветка, у клона ветка клона, у сессии в
 * папке проекта — живая ветка проекта (`useWorksStore().branches`). Значок красится слотом базы, как в сайдбаре
 * (`lib/branch-colors.ts`). Чип занимает не больше 30% шапки; на узкой вкладке место теряет сначала подпись (обёртка `flex-1` с нулевой базой), и лишь затем чип сжимается до этого потолка.
 */

import type { ReactNode } from 'react';
import { ChevronDown, GitBranch, LoaderCircle, MessageSquare, SquareTerminal } from 'lucide-react';

import type { WorkSession } from '@parley/core';
import { refKey, type EffortOption, type LiveMetrics, type ModelOption, type SessionRef } from '@parley/protocol';
import type { ParleyBridge } from '../../shared/bridge.js';
import type { TerminalView } from '../../shared/layout-types.js';
import { S } from '../../shared/strings.js';
import { useLayoutStore } from '../layout/store.js';
import { BRANCH_COLOR_CLASS, branchColors, sessionBranchColor } from '../lib/branch-colors.js';
import { sessionRowLabel } from '../lib/participant.js';
import { RoleChip } from '../lib/role-summary.js';
import { swarmOfSession } from '@parley/core/swarms';
import { useActivityStore } from '../store/activity.js';
import { terminalStatusLabel } from '../lib/terminal-status-label.js';
import { useWorksStore } from '../store/works.js';
import { SwarmChip } from './SwarmChip.js';
import { workKey as keyOf } from '../lib/tree-order.js';
import { updateTab, findTab } from '../layout/tree.js';
import { PanelToggle } from '../browser/panel/PanelToggle.js';
import { PlanToggle } from '../plan/PlanToggle.js';
import { cn } from '../lib/cn.js';
import { Button } from '../ui/button.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu.js';
import { ToggleGroup, ToggleGroupItem } from '../ui/toggle-group.js';
import { MicButton } from '../voice/MicButton.js';
import { SessionProcessesChip } from './SessionProcessesChip.js';
import { SessionUsageChip } from './SessionUsageChip.js';
import { COMPACT_CHIP } from './compact-chip.js';
import { ShareButton } from './ShareButton.js';

/** Высота тулбара: на столько поверхность терминала опускается под ним. */
export const TAB_TOOLBAR_PX = 36;

// Плашка заголовка: крыло — левый край формы от x = -22 до 26 при высоте 36; правое — его зеркало.
const PLATE_H = 36;
const WING_PATH = `M 26 0 L -22 0 C -7.7 0, 0 ${0.15 * PLATE_H}, 6 ${0.55 * PLATE_H} C 10 ${0.9 * PLATE_H}, 16 ${PLATE_H}, 26 ${PLATE_H} Z`;

function TitleWing({ mirrored = false }: { mirrored?: boolean }): JSX.Element {
  return (
    <svg
      aria-hidden="true"
      width={48}
      height={PLATE_H}
      viewBox={`-22 0 48 ${PLATE_H}`}
      className={mirrored ? 'shrink-0 -scale-x-100 fill-(--session-title-fill)' : 'shrink-0 fill-(--session-title-fill)'}
    >
      <path d={WING_PATH} />
    </svg>
  );
}

/**
 * Режимы меню: значения `sessions.setMode` и подписи. Auto — когда модель его даёт (у модели без auto
 * хост обойдёт круг и ответит `verified: false`); обход разрешений человек выбирает в терминале.
 */
const MODE_ITEMS = [
  { value: 'default', label: S.chat.mode.manual },
  { value: 'acceptEdits', label: S.chat.mode.acceptEdits },
  { value: 'plan', label: S.chat.mode.plan },
  { value: 'auto', label: S.chat.mode.auto },
] as const;

export type ModeChoice = (typeof MODE_ITEMS)[number]['value'];

/** Подпись режима на триггере: известные — по-человечески, прочие — сырой строкой CLI, неизвестный — «Mode». */
export function modeLabel(mode: string | null): string {
  if (mode === null) return S.chat.mode.unknown;
  return MODE_ITEMS.find((item) => item.value === mode)?.label ?? mode;
}

export interface ModeMenuProps {
  /** Текущий режим ленты (сырая строка CLI); `null` — неизвестен. */
  mode: string | null;
  /** Запрос смены в пути или сессия не живая — меню выключено. */
  busy: boolean;
  onSelect: (mode: ModeChoice) => void;
}

/**
 * Меню «модель · effort» (нормалайзер модели и effort 2026-10-06, 5.9). Пункта «Default» в разделе уровней нет:
 * `/effort auto` в идущей сессии стёр бы уровень, сохранённый человеком (спека 5.7, п. 5).
 */
export interface ChoiceMenuProps {
  /** Модели провайдера; пусто — раздела моделей нет. */
  models: readonly ModelOption[];
  /** Модель из карты (`WorkSession.model`) — отмеченный пункт; `null` — «Default», ничего не отмечено. */
  model: string | null;
  /** Подпись модели на кнопке: из ленты, иначе из карты, иначе «Default». */
  modelLabel: string;
  /** Уровни модели из карты (`effortChoices`); `null` — раздела уровней нет. */
  efforts: readonly EffortOption[] | null;
  /** Уровень из карты (`WorkSession.effort`); `null` — «Default». */
  effort: string | null;
  /** Почему пункты моделей неактивны; `null` — активны. */
  modelDisabled: string | null;
  /** Почему пункты уровней неактивны; `null` — активны. */
  effortDisabled: string | null;
  /** Запрос смены в пути — кнопка выключена. */
  busy: boolean;
  onSelectModel: (id: string) => void;
  onSelectEffort: (id: string) => void;
}

export interface ChatToolbarProps {
  workKey: string;
  tabId: string;
  /** Вид, который вкладка показывает сейчас (`effectiveView`). */
  view: TerminalView;
  /** Подпись пункта «Terminal» сегмента; нет — `S.chat.segment.terminal` (гостевая сессия без PTY подписывает её «Журналом», G32). */
  terminalLabel?: string;
  /** Вид «Chat» доступен сессии; нет — сегмент выключен. */
  available: boolean;
  /** `WorkSession.provider`: от него зависит подсказка недоступности вида. */
  provider: string;
  /** Подпись режима без меню (Codex: режим меняется только в терминале); `null` или нет — не показывается. */
  modeLabelText?: string | null;
  /** Меню режима; нет — не показывается (вид терминала или хост без `sessions.setMode`). */
  modeMenu?: ModeMenuProps;
  /** Подпись модели без меню (хост без `sessions.setModel`/`setEffort`); `null` или нет — не показывается. */
  model?: string | null;
  /** Меню «модель · effort»; есть — вместо подписи модели. */
  choiceMenu?: ChoiceMenuProps;
  /** Настройки активной ACP-сессии. */
  sessionConfig?: ReactNode;
  /** Сколько карточек агентов ещё работает; нет — кнопки «N agents running» нет. Клик ведёт ленту к первой из них. */
  agents?: { running: number; onShow: () => void };
  /** Чип «N shell» (процессы PTY сессии); нет — чипа нет. `active`: вкладка на экране и сессия живая. */
  processes?: { bridge: ParleyBridge; sessionRef: SessionRef; active: boolean };
  /** Цель диктовки вида Terminal (`terminal:<refKey>`, спека 3.2); нет — кнопки нет. */
  micTargetId?: string;
  /** Живые цифры сессии: значок расхода токенов (спека расхода токенов, 3.4); нет или `null` — значка нет. */
  metrics?: LiveMetrics | null;
  /** Чип контекста сессии (`ContextChip`, спека 2026-10-15, 3.4) — рядом со значком расхода. */
  contextChip?: ReactNode;
  /** Компактация уже показана над полем Chat; остальные подписи остаются. */
  compactingInComposer?: boolean;
}

/**
 * Пороги — ширина содержимого шапки, то есть ширина вида минус поля 16 px. У сегмента остаются значки (текст нулевого
 * кегля не виден, но читается вслух): в самой узкой шапке, а при чипах агентов или процессов — раньше.
 */
const ITEM = 'h-6 whitespace-nowrap px-2.5 text-xs @max-[270px]/toolbar:gap-0 @max-[270px]/toolbar:px-2 @max-[270px]/toolbar:text-[0px] group-has-[[data-work-chip]]/bar:@max-[404px]/toolbar:gap-0 group-has-[[data-work-chip]]/bar:@max-[404px]/toolbar:px-2 group-has-[[data-work-chip]]/bar:@max-[404px]/toolbar:text-[0px]';
const SEGMENT_ICON = 'hidden size-3.5 @max-[270px]/toolbar:block group-has-[[data-work-chip]]/bar:@max-[404px]/toolbar:block';
/** Обёртки чипов: уже этих ширин вида их нет ни на экране, ни в порядке Tab. */
const BELOW_640 = 'contents @max-[624px]/toolbar:hidden';
const BELOW_480 = 'contents @max-[464px]/toolbar:hidden';
/** Причина неактивных пунктов раздела — строкой под его заголовком. */
const REASON = 'px-2 pb-1 text-xs text-muted-foreground';

/** Уровень на кнопке: подпись из списка, незнакомый id — как есть, выбора нет — «Default»; уровней у модели нет — ничего. */
function effortText(menu: ChoiceMenuProps): string | null {
  if (menu.effort === null) return menu.efforts === null ? null : S.chat.choice.default;
  return menu.efforts?.find((level) => level.id === menu.effort)?.label ?? menu.effort;
}

function ChoiceMenu({ menu }: { menu: ChoiceMenuProps }): JSX.Element {
  const effort = effortText(menu);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild disabled={menu.busy}>
        <Button
          type="button"
          size="xs"
          variant="outline"
          data-testid="chat-model"
          aria-label={S.chat.choice.label}
          title={effort === null ? menu.modelLabel : `${menu.modelLabel} · ${effort}`}
          className="min-w-0 max-w-[40cqw] shrink justify-start overflow-hidden"
        >
          {/* Уровень короткий, и его меняют чаще: место сначала ему, не влез и он — многоточие. Модели нужно хотя бы 12ch (или всё её
          имя), иначе она переносится на вторую, скрытую строку целиком, а не сжимается до буквы. `order` и `row-reverse` —
          чтобы переносилась она, а не уровень, при прежнем порядке текста. */}
          <span className="flex h-4 min-w-0 flex-row-reverse flex-wrap justify-end gap-x-1 overflow-hidden">
            <span data-testid="chat-model-label" className={cn('min-w-0 truncate', effort !== null && 'order-2 max-w-max grow basis-[12ch]')}>
              {menu.modelLabel}
            </span>
            {effort === null ? null : (
              <span data-testid="chat-effort-label" className="order-1 min-w-0 truncate">
                · {effort}
              </span>
            )}
          </span>
          <ChevronDown className="size-3 shrink-0" aria-hidden="true" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {menu.models.length === 0 ? null : (
          <>
            <DropdownMenuLabel>{S.chat.choice.model}</DropdownMenuLabel>
            {menu.modelDisabled === null ? null : (
              <p data-testid="chat-model-reason" className={REASON}>
                {menu.modelDisabled}
              </p>
            )}
            <DropdownMenuRadioGroup value={menu.model ?? ''} onValueChange={menu.onSelectModel}>
              {menu.models.map((option) => (
                <DropdownMenuRadioItem
                  key={option.id}
                  value={option.id}
                  disabled={menu.modelDisabled !== null}
                  data-testid="chat-model-option"
                  data-model={option.id}
                >
                  {option.label === '' ? option.id : option.label}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </>
        )}
        {menu.efforts === null ? null : (
          <>
            {menu.models.length === 0 ? null : <DropdownMenuSeparator />}
            <DropdownMenuLabel>{S.chat.choice.effort}</DropdownMenuLabel>
            {menu.effortDisabled === null ? null : (
              <p data-testid="chat-effort-reason" className={REASON}>
                {menu.effortDisabled}
              </p>
            )}
            <DropdownMenuRadioGroup value={menu.effort ?? ''} onValueChange={menu.onSelectEffort}>
              {menu.efforts.map((level) => (
                <DropdownMenuRadioItem
                  key={level.id}
                  value={level.id}
                  disabled={menu.effortDisabled !== null}
                  data-testid="chat-effort-option"
                  data-effort={level.id}
                >
                  {level.label}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Чип ветки сессии в шапке: значок и имя `font-mono`, имя обрезается многоточием; тултип — откуда ветка. */
function BranchChip({ branch, title, colorClass }: { branch: string; title: string; colorClass: string }): JSX.Element {
  return (
    <span data-testid="chat-branch" title={title} className="flex min-w-0 max-w-[30cqw] shrink items-center gap-1 text-xs text-muted-foreground">
      <GitBranch data-testid="chat-branch-icon" className={`size-3 shrink-0 ${colorClass}`} aria-hidden="true" />
      <span className="min-w-0 truncate font-mono">{branch}</span>
    </span>
  );
}

/**
 * Чип ветки сессии: worktree — сохранённая ветка и база; клон — ветка клона; сессия в папке проекта — живая ветка проекта;
 * папка артефактов и неизвестная ветка проекта (`null`) — чипа нет.
 */
function renderBranchChip(session: WorkSession, sessions: readonly WorkSession[], projectBranch: string | null): JSX.Element | null {
  if (session.worktree !== null) {
    const slot = sessionBranchColor(branchColors(sessions), session);
    return <BranchChip branch={session.worktree.branch} title={S.sidebar.ownWorktree(session.worktree.branch, session.worktree.base)} colorClass={slot === null ? '' : (BRANCH_COLOR_CLASS[slot] ?? '')} />;
  }
  const workspace = session.workspace ?? null;
  if (workspace?.kind === 'clone') return <BranchChip branch={workspace.branch} title={S.chat.branch.clone(workspace.branch)} colorClass="" />;
  if (workspace !== null || projectBranch === null) return null;
  return <BranchChip branch={projectBranch} title={S.chat.branch.projectFolder(projectBranch)} colorClass="" />;
}

export function ChatToolbar({ workKey, tabId, view, available, terminalLabel, provider, modeLabelText = null, model = null, modeMenu, choiceMenu, sessionConfig, agents, processes, micTargetId, metrics = null, contextChip, compactingInComposer = false }: ChatToolbarProps): JSX.Element {
  const reason = useFeedUnavailableReason(provider);
  const unavailableTitle = reason === 'unknown-version' ? S.chat.versionUnknown
    : reason === 'host-unsupported' ? S.chat.hostFeedUnsupported
      : reason === 'provider-unsupported' ? S.chat.providerFeedUnsupported : S.chat.terminalOnlyFor(provider);
  const entries = useWorksStore(state => state.entries);
  const layout = useLayoutStore(state => state.layouts[workKey]);
  const found = layout ? findTab(layout, tabId) : null;
  const tab = found?.group.tabs[found.index];
  const entry = entries.find(item => keyOf(item.projectPath, item.map.work.id) === workKey);
  const session = tab?.kind === 'terminal' ? entry?.map.sessions.find(item => item.id === tab.sessionId) : undefined;
  const sessionKey = entry && session
    ? refKey({ projectPath: entry.projectPath, workId: entry.map.work.id, sessionId: session.id })
    : null;
  const activity = useActivityStore(state => sessionKey === null ? null : state.byRef[sessionKey] ?? null);
  const cliStatus = session === undefined || (view === 'chat' && compactingInComposer && activity?.terminalStatus?.state === 'compacting')
    ? null : terminalStatusLabel(session, activity);
  const title = session === undefined ? null : sessionRowLabel(session.id, session.label);
  const projectBranch = useWorksStore(state => (entry === undefined ? null : state.branches[entry.projectPath] ?? null));
  const inSwarm = session === undefined || entry === undefined ? null : swarmOfSession(entry.map, session.id);
  const choose = (value: string): void => {
    // Повторный клик по выбранному снял бы выбор: пустое значение пропускаем.
    if (value !== 'chat' && value !== 'terminal') return;
    useLayoutStore.getState().apply(workKey, (layout) => updateTab(layout, tabId, { view: value }));
  };
  return (
    <div
      data-testid="chat-toolbar"
      className="group/bar @container/toolbar flex min-w-0 shrink-0 items-center gap-2 border-b border-border px-2"
      style={{ height: TAB_TOOLBAR_PX }}
    >
      {/* `title` — на обёртке: у выключенных кнопок нет событий указателя, подсказка не всплыла бы. */}
      <span title={available ? undefined : unavailableTitle} className="inline-flex shrink-0">
        <ToggleGroup
          type="single"
          size="sm"
          aria-label={S.chat.viewLabel}
          value={view}
          disabled={!available}
          onValueChange={choose}
        >
          <ToggleGroupItem value="chat" className={ITEM}>
            <MessageSquare className={SEGMENT_ICON} aria-hidden="true" />
            {S.chat.segment.chat}
          </ToggleGroupItem>
          <ToggleGroupItem value="terminal" className={ITEM}>
            <SquareTerminal className={SEGMENT_ICON} aria-hidden="true" />
            {terminalLabel ?? S.chat.segment.terminal}
          </ToggleGroupItem>
        </ToggleGroup>
      </span>
      {/* Середина — единственное, что сжимается. Обрезка только по горизонтали: крылья плашки выходят на пиксель вниз. */}
      <div className="-mx-1 flex min-w-0 flex-1 items-center gap-2 self-stretch overflow-x-clip px-1">
        <span className={BELOW_480}>
          {session && entry ? <RoleChip cwd={session.worktree?.path ?? entry.projectPath} role={session.role} sessionRef={{ projectPath: entry.projectPath, workId: entry.map.work.id, sessionId: session.id }} /> : null}
        </span>
        <span className={BELOW_640}>{session && entry ? renderBranchChip(session, entry.map.sessions, projectBranch) : null}</span>
        {/* Крылья плашки не сжимаются: без обрезки они ложились бы на соседние кнопки. Сама обёртка остаётся распоркой. */}
        <div className="@container/plate flex min-w-0 flex-1 items-start justify-center self-start overflow-hidden">
          {/* Крылья занимают 96 px: у́же 11rem от названия остался бы обрубок в одну букву. */}
          <div data-testid="chat-toolbar-plate" className="flex min-w-0 items-start @max-[11rem]/plate:hidden @max-[624px]/toolbar:hidden" style={{ height: PLATE_H }}>
            <TitleWing />
            <span
              data-testid="chat-toolbar-title"
              title={title ?? undefined}
              className="min-w-0 truncate bg-(--session-title-fill) px-2 pb-[9px] pt-[7px] font-sans text-[20px] font-semibold leading-none text-(--session-title-ink)"
            >
              {title}
            </span>
            <TitleWing mirrored />
          </div>
        </div>
        <span className={BELOW_480}>
          {inSwarm === null || entry === undefined ? null : <SwarmChip swarm={inSwarm.swarm} member={inSwarm.member} projectPath={entry.projectPath} workId={entry.map.work.id} />}
        </span>
        <span className={BELOW_640}>
          {cliStatus === null ? null : (
            <span title={cliStatus} className="max-w-[24ch] truncate text-xs text-muted-foreground">{cliStatus}</span>
          )}
          {metrics === null ? null : <SessionUsageChip metrics={metrics} />}
        </span>
        <span className={BELOW_480}>{contextChip}</span>
        {agents === undefined ? null : (
          <Button
            type="button"
            size="xs"
            variant="outline"
            data-testid="chat-agents-running"
            data-work-chip
            data-count={agents.running}
            aria-label={S.chat.agent.running(agents.running)}
            title={S.chat.agent.running(agents.running)}
            onClick={agents.onShow}
            className={cn('shrink-0', COMPACT_CHIP)}
          >
            <LoaderCircle className="size-3 animate-spin motion-reduce:animate-none" aria-hidden="true" />
            {S.chat.agent.running(agents.running)}
          </Button>
        )}
        {processes === undefined ? null : <SessionProcessesChip bridge={processes.bridge} sessionRef={processes.sessionRef} active={processes.active} />}
        <span className={BELOW_480}>{sessionConfig}</span>
        {modeMenu === undefined && modeLabelText !== null ? (
          <span data-testid="chat-mode" title={S.chat.mode.label} className="shrink-0 text-xs text-muted-foreground @max-[624px]/toolbar:min-w-0 @max-[624px]/toolbar:shrink @max-[624px]/toolbar:truncate @max-[324px]/toolbar:hidden">
            {modeLabelText}
          </span>
        ) : null}
        {modeMenu === undefined ? null : (
          <DropdownMenu>
            <DropdownMenuTrigger asChild disabled={modeMenu.busy}>
              <Button
                type="button"
                size="xs"
                variant="outline"
                data-testid="chat-mode"
                aria-label={S.chat.mode.label}
                title={S.chat.mode.label}
                className="shrink-0 @max-[784px]/toolbar:min-w-0 @max-[784px]/toolbar:shrink @max-[324px]/toolbar:hidden"
              >
                <span className="min-w-0 truncate">{modeLabel(modeMenu.mode)}</span>
                <ChevronDown className="size-3 shrink-0" aria-hidden="true" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuRadioGroup
                value={modeMenu.mode ?? ''}
                onValueChange={(value) => {
                  const item = MODE_ITEMS.find((candidate) => candidate.value === value);
                  if (item !== undefined) modeMenu.onSelect(item.value);
                }}
              >
                {MODE_ITEMS.map((item) => (
                  <DropdownMenuRadioItem key={item.value} value={item.value} data-testid="chat-mode-option" data-mode={item.value}>
                    {item.label}
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        <span className={BELOW_480}>
          {choiceMenu === undefined ? (
            model === null ? null : (
              <span data-testid="chat-model" title={S.chat.model} className="min-w-0 max-w-[40cqw] truncate text-xs text-muted-foreground">
                {model}
              </span>
            )
          ) : (
            <ChoiceMenu menu={choiceMenu} />
          )}
        </span>
      </div>
      <div className="flex shrink-0 items-center gap-2 @max-[270px]/toolbar:gap-1 group-has-[[data-work-chip]]/bar:@max-[344px]/toolbar:[&_[data-plan-count]]:hidden group-has-[[data-work-chip]]/bar:@max-[244px]/toolbar:[&_[data-share]]:hidden">
        {micTargetId === undefined ? null : <MicButton targetId={micTargetId} size="sm" />}
        {session === undefined || entry === undefined ? null : <ShareButton sessionRef={{ projectPath: entry.projectPath, workId: entry.map.work.id, sessionId: session.id }} />}
        {session === undefined || entry === undefined ? null : <PlanToggle workKey={workKey} sessionRef={{ projectPath: entry.projectPath, workId: entry.map.work.id, sessionId: session.id }} />}
        {/* Панель браузера этой сессии (спека браузера 4.11): кнопка в обоих видах, правее прочего. */}
        {session === undefined ? null : <PanelToggle workKey={workKey} owner={{ kind: 'session', sessionId: session.id }} />}
      </div>
    </div>
  );
}
