/**
 * Модель раскладки работы (спека 5.2, кусок 2.1 плана каркаса): дерево сплитов
 * из групп вкладок. Тип на диске и в памяти один — раскладка живёт в
 * `layouts.json` (`main/layout-store.ts`, кусок 2.2) и в рендерере одновременно.
 *
 * Id вкладок здесь — просто `string`, а не шаблонные типы спеки
 * (`` `terminal:${string}` `` и т. д.): строит их `renderer/layout/ids.ts`, а
 * здесь достаточно формы данных. Два места для одного и того же шаблона id
 * означали бы, что при правке формата их можно поправить порознь.
 */

import type { ViewportSpec } from './browser-devtools.js';

export type LayoutNode = GroupNode | SplitNode;

export interface GroupNode {
  type: 'group';
  id: string;
  /** Порядок = порядок в строке вкладок. */
  tabs: TabSpec[];
  /** `null` — только у пустой корневой группы. */
  activeTabId: string | null;
}

export interface SplitNode {
  type: 'split';
  id: string;
  /** `row` — рядом, `column` — друг под другом. */
  direction: 'row' | 'column';
  /** Доля первого ребёнка, 0.1…0.9. */
  ratio: number;
  children: [LayoutNode, LayoutNode];
}

/**
 * `external` — файл вне корней работ (⌘-клик по пути вне корней, 2026-10-31: только чтение). Вкладка с таким
 * корнем хранит в `path` абсолютный realpath, который вернул main; запись и git для неё закрыты.
 */
export type FileRootSpec = { kind: 'project' } | { kind: 'worktree'; sessionId: string } | { kind: 'external' };

/** Вид вкладки сессии (план 2026-10-01, решение 6): лента «Chat» или терминал. */
export type TerminalView = 'chat' | 'terminal';

/** Вид вкладки комнаты: лента или доска плана. */
export type RoomView = 'feed' | 'board';

/**
 * Цель «To» вкладки браузера (спека браузера 4.5): куда ложатся файлы-контексты — сессия или комната работы. В
 * раскладке только id: путей `drops/` здесь нет (спека окна 15.2).
 */
export type BrowserTarget =
  { kind: 'session'; sessionId: string } | { kind: 'room'; roomId: string };

export type TabSpec =
  // view: нет поля — умолчание по сессии (`renderer/lib/feed-view.ts`); есть — выбор человека переключателем.
  | { kind: 'terminal'; id: string; sessionId: string; view?: TerminalView }
  | { kind: 'mail'; id: 'mail' }
  | { kind: 'flow'; id: 'flow' }
  | { kind: 'agents'; id: 'agents' }
  | { kind: 'room'; id: string; roomId: string; view?: 'board' }
  // commit: null — все изменения ветки, иначе один коммит.
  | { kind: 'diff'; id: string; sessionId: string; commit: string | null }
  // path — относительный; у корня `external` — абсолютный.
  | { kind: 'file'; id: string; root: FileRootSpec; path: string }
  // viewport: нет поля — Fit (спека 2026-10-07-browser-devtools-agent-design.md, 4.2); размер переживает перезапуск.
  // target: нет поля — умолчание, сессия в фокусе работы (спека браузера 4.5).
  | { kind: 'browser'; id: string; url: string; viewport?: ViewportSpec; target?: BrowserTarget };

/**
 * Хозяин панели браузера (спека браузера 3.10): сессия или комната работы — та же форма, что у цели «To». Контекст из
 * браузера хозяина уходит ему самому.
 */
export type BrowserOwner = BrowserTarget;

/** Страница панели: адрес и размер, как у вкладки браузера; нет `viewport` — Fit. Id уникален на всё окно (`layout/ids.ts`). */
export interface BrowserPanelPage {
  id: string;
  url: string;
  viewport?: ViewportSpec;
  /** Страницу открыл агент (`browser_open`): только такую `browser_close` закрывает. Нет поля — открыл человек (так читаются и старые раскладки). */
  openedBy?: 'agent';
}

/**
 * Панель браузера справа от вида хозяина (спека браузера 3.10, 4.11). `open` — показана ли, `width` — ширина в
 * CSS-пикселях (вид даёт ей от 320 px до 70 % своей ширины), `active` — id показанной страницы (`null` — страниц нет).
 */
export interface BrowserPanelSpec {
  open: boolean;
  width: number;
  pages: BrowserPanelPage[];
  active: string | null;
  /** Агенты на паузе в этой панели (спека 4.8): их операции — access_denied, страниц нет в browser_tabs. Поля нет — не на паузе. */
  paused?: boolean;
}

/** Панель плана сессии: открыта ли и какой ширины. */
export interface PlanPanelSpec {
  open: boolean;
  width: number;
}

export interface WorkLayout {
  root: LayoutNode;
  activeGroupId: string;
  /** Стек для ⌘⇧T, не больше 10 (см. `LIMITS.closedTabs` в `layout/tree.ts`). */
  closedTabs: TabSpec[];
  /**
   * Панели браузера хозяев по ключу `session:<id>` или `room:<id>` (`layout/panels.ts#ownerKey`). Нет поля — панелей
   * нет: раскладки до панелей читаются как есть. Закрытая вкладка хозяина панель не стирает, исчезнувший хозяин — стирает.
   */
  panels?: Record<string, BrowserPanelSpec>;
  /**
   * Панели плана по id сессии. Отдельно от `panels`: там панели без страниц не бывает. У одной сессии открыта только
   * одна из двух панелей (`layout/panels.ts`). Нет поля — панель плана не открывали.
   */
  planPanels?: Record<string, PlanPanelSpec>;
}
