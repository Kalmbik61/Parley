/**
 * Текст сообщения и решения комнаты — Markdown (GFM) (спека окна 2026-09-29, 1.3, 1.4; 0.2.0). Раньше лента
 * печатала обычный текст (`MentionText`), теперь разметку разбирает `react-markdown` + `remark-gfm`, а токен
 * `@s02` остаётся тем же чипом, что в поле ввода: его вырезает из текстовых узлов маленький remark-плагин
 * (`room-remark.ts`), а сам чип рисует `MentionChip` — ярлык берётся при отрисовке (`labelOf`), и переименование
 * сессии обновляет чипы, не заставляя разбирать текст заново. Упоминание человека `@human` (Parley 0.3.0) плагин
 * вырезает так же, а рисует его `HumanMentionChip` — чип «@you» плотнее чипа сессии: так агент, обратившийся к
 * человеку, заметен в ленте (поле ввода человека `@human` не разбирает: себя человек не упоминает, и в ленте его
 * собственное сообщение — тоже: `humanChips={false}` оставляет `@human` текстом, как он написан). Что считается
 * упоминанием, решает разбор в `room-remark.ts`: по нему же окно считает сообщение письмом человеку.
 *
 * Правила безопасности — те же, что у письма (`mail/Letter.tsx`) и у превью файлов
 * (`files/preview/MarkdownPreview.tsx`), агент не должен получить из комнаты ни исполнение, ни переход окна:
 *  — `rehype-raw` нет: сырой HTML попадает в дерево узлом `html` и печатается текстом;
 *  — ссылка активна только по `http(s)`, клик — панель браузера хозяина ленты (`PanelLinkContext`; у почты хозяина нет —
 *    вкладка встроенного браузера, `openInBrowserTab`, как ⌘-клик в терминале) с `preventDefault` (переход в самом окне открыл бы чужой домен в песочнице); правый клик — меню:
 *    браузер Parley, системный браузер (`onOpenExternal`) и «Copy link». `javascript:`, `file:`, `data:`, `mailto:`, относительный путь,
 *    `//хост` и `#якорь` — текст без `href`. Адреса, которые связывает сам `remark-gfm` (`https://…`, `www.…`,
 *    почта), идут тем же путём;
 *  — `<img>` нет: CSP окна пускает только `img-src 'self' data: blob:`, удалённая картинка не загрузилась бы.
 *    Вместо неё — её `alt` текстом, у адреса `http(s)` — ссылкой по тем же правилам.
 *
 * Человек видит всё, что прочтёт агент. По MCP агент получает исходный текст письма целиком, а Markdown при
 * отрисовке кое-что молча теряет — и человек принял бы решение, которого не видел. Плагин `remarkReveal`
 * (`room-remark.ts`, там же полный список) возвращает потерянное текстом, и в обычном, и в строчном виде:
 * определения ссылок и сносок, `title` ссылки и картинки, лишние ячейки таблицы, строку после ```; а картинка
 * без `alt` и ссылка без подписи называются здесь своим адресом (`RoomImage`, `components.a`).
 * Адрес за подписью ссылки или картинки с `alt` — как в любом Markdown — виден подсказкой `title`, а не
 * текстом. Инвариант — «слова исходника не пропадают из текста» — держит `RoomMarkdown.test.tsx`.
 *
 * Перенос строки (Shift+Enter в поле ввода) — `<br>`: плагин ставит его на каждом одиночном `\n`, как
 * `remark-breaks`, которого в зависимостях нет. `white-space: pre-line` на `li` не годится: `react-markdown`
 * кладёт `\n` между блоками внутри пункта, и вложенный или «свободный» список растёт вдвое пустыми строками.
 *
 * Текст пишет агент, и разбор или отрисовка могут не осилить его (тысячи вложенных `>` переполняют стек): отрисовка
 * стоит под `MarkdownBoundary` — вместо Markdown сообщение показывается сырым текстом (`whitespace-pre-wrap`), а вкладка
 * не падает; новый текст — новая попытка.
 *
 * У блока кода — кнопка Copy (`CodeBlock`): видна при наведении и фокусе, кладёт в буфер код без ```, после — галочка
 * «Copied», как у `chat/items/MessageActions.tsx`. Подписи у неё нет, только `aria-label`: текст сообщения не меняется.
 * Ограда `diff` или `patch`, и безымянная ограда с телом unified diff (`diff --git` или строка `@@ `), рисуется
 * хунками ленты (`DiffHunks`), а не `CodeBlock`. Любой другой язык, даже с `@@` в теле, остаётся блоком с Copy.
 *
 * Пути к файлам в тексте и в строчном коде (`src/foo.ts:12`) — ссылки только с ⌘/Ctrl и только найденные main в корне
 * работы (`FilePathText`, `remarkFilePaths`); без модификатора — текст.
 *
 * Типографика — потомковые селекторы на корне, как в `MarkdownPreview.tsx`, по токенам темы: светлая и тёмная.
 *
 * Строчный вид (`inline`) — для превью в одну строку, плашка решений `mail/Decisions.tsx` под `line-clamp-2`:
 * тот же разбор (GFM, упоминания, правила ссылок и HTML), но остаются только инлайновые элементы — жирный,
 * курсив, зачёркнутый, код, ссылки, чипы и флажки задач; заголовки, абзацы, списки, цитаты, таблицы и блоки
 * кода разворачиваются в свой текст (`allowedElements` + `unwrapDisallowed`), перенос строки — пробел, а не `<br>`.
 */

import {
  Children,
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import ReactMarkdown, { type Components, type ExtraProps } from 'react-markdown';
import { Check, Copy } from 'lucide-react';
import { parseUnifiedDiff } from '@parley/core/unified-diff';
import { S } from '../../../shared/strings.js';
import { PanelLinkContext } from '../../browser/panel/link-context.js';
import { openInBrowserTab } from '../../browser/store.js';
import { DiffHunks } from '../../chat/items/DiffHunks.js';
import { COPIED_MS } from '../../chat/items/MessageActions.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../../ui/dropdown-menu.js';
import { parseFilePathHref, resolveMarkdownLink, safeUrlTransform } from '../../lib/markdown-links.js';
import { sessionTag } from '../../lib/participant.js';
import { MarkdownBoundary } from '../MarkdownBoundary.js';
import { HUMAN_MENTION_CHIP_CLASS, MENTION_CHIP_CLASS } from './mention.js';
import { FilePathText } from './FilePathText.js';
import {
  FILE_COL_ATTR,
  FILE_LINE_ATTR,
  FILE_PATH_ATTR,
  HUMAN_MENTION_ATTR,
  MENTION_ATTR,
  remarkPluginsFor,
  withFilePaths,
} from './room-remark.js';

export interface RoomMarkdownProps {
  text: string;
  /** Ярлык участника для чипа: `S02 бэкенд`; неизвестной сессии — `S02`. */
  labelOf: (sessionId: string) => string | null;
  /** Системный браузер — пункт меню правого клика по ссылке. Без обработчика Markdown только для чтения. */
  onOpenExternal?: (url: string) => void;
  /** Строчный вид для превью в одну строку (плашка решений): блоки сворачиваются в текст, корень — `span`. */
  inline?: boolean;
  /**
   * `@human` рисуется чипом «@you» (по умолчанию). `false` — обычным текстом: так лента показывает сообщение самого
   * человека (`RoomMessage`), себя он не упоминает.
   */
  humanChips?: boolean;
  /** Пути к файлам и папкам — `code` (`remarkCodePaths`): так лента рисует письма Parley и системные строки. */
  codePaths?: boolean;
}

/**
 * Что остаётся в строчном виде; прочие элементы (блоки) заменяются своим содержимым. Флажок списка задач
 * остаётся: без него «- [ ] готово» читалось бы как «готово».
 */
const INLINE_ELEMENTS = ['a', 'code', 'del', 'em', 'img', 'input', 'span', 'strong'];

/** Ярлык участника для чипа — из контекста: разобранное дерево от `labelOf` не зависит. */
const LabelOf = createContext<RoomMarkdownProps['labelOf']>(() => null);

function MentionChip({ sessionId }: { sessionId: string }): JSX.Element {
  const labelOf = useContext(LabelOf);
  return (
    <span data-mention={sessionId} className={MENTION_CHIP_CLASS}>
      @{labelOf(sessionId) ?? sessionTag(sessionId)}
    </span>
  );
}

/** «@you»: ярлыка у человека нет, текст и подсказка — из `strings.ts`. */
function HumanMentionChip(): JSX.Element {
  return (
    <span
      data-mention-human=""
      title={S.rooms.humanMentionTitle}
      className={HUMAN_MENTION_CHIP_CLASS}
    >
      {S.rooms.humanMention}
    </span>
  );
}

/** Картинка внутри ссылки (значок-бейдж) отдаёт ссылке свой `alt`: вложенных `<a>` не бывает. */
const InsideLink = createContext(false);

/** Видимого содержимого нет: пусто или одни пробелы. */
function isBlank(content: ReactNode): boolean {
  return Children.toArray(content).every((part) => typeof part === 'string' && part.trim() === '');
}

/** Адрес для клика: только `http(s)`; всё прочее (схемы, пути, `//хост`, `#якорь`) — `null`, то есть текст. */
function externalUrl(href: string | undefined): string | null {
  const link = resolveMarkdownLink(href ?? '', '');
  return link?.kind === 'external' ? link.url : null;
}

function ExternalLink({
  url,
  openExternal,
  children,
}: {
  url: string;
  openExternal: (url: string) => void;
  children: ReactNode;
}): JSX.Element {
  // Точка правого клика: меню встаёт у курсора, как меню ссылки терминала (`terminal/LinkMenu.tsx`).
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  // Лента сессии или комнаты открывает ссылку в панели браузера хозяина; без хозяина (почта) — вкладкой.
  const openInPanel = useContext(PanelLinkContext);
  const openLink = (): void => {
    if (openInPanel === null) openInBrowserTab(url);
    else openInPanel(url);
  };
  return (
    <InsideLink.Provider value>
      <a
        href={url}
        // Подпись ссылки может скрывать адрес (`[Accept](https://…)`): окно показывает его подсказкой.
        title={url}
        onClick={(event) => {
          event.preventDefault();
          openLink();
        }}
        onContextMenu={(event) => {
          event.preventDefault();
          setMenu({ x: event.clientX, y: event.clientY });
        }}
        className="text-primary underline"
      >
        {children}
      </a>
      {/* Порталом в body: строка виртуальной ленты сдвинута `transform`, и `position: fixed` якоря считался бы от неё. */}
      {menu === null
        ? null
        : createPortal(
            <DropdownMenu
              open
              modal={false}
              onOpenChange={(open) => (open ? undefined : setMenu(null))}
            >
              <DropdownMenuTrigger asChild>
                <span
                  aria-hidden
                  style={{ position: 'fixed', left: menu.x, top: menu.y, width: 0, height: 0 }}
                />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" data-testid="room-link-menu">
                <DropdownMenuItem onSelect={openLink}>
                  {S.links.openInBrowser}
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => openExternal(url)}>
                  {S.links.openInSystemBrowser}
                </DropdownMenuItem>
                <DropdownMenuItem
                  onSelect={() => {
                    navigator.clipboard
                      .writeText(url)
                      .catch((error: unknown) => console.warn('[parley] clipboard', error));
                  }}
                >
                  {S.links.copyLink}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>,
            document.body,
          )}
    </InsideLink.Provider>
  );
}

function classTokens(value: unknown): string[] {
  if (typeof value === 'string') return value.split(/\s+/).filter((token) => token !== '');
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => (typeof item === 'string' ? item.split(/\s+/) : []));
}

/** Язык ограды с `code.language-*`; нет класса — ограда без языка. */
function fenceLanguage(node: ExtraProps['node']): string | undefined {
  const elements = node === undefined ? [] : [node, ...node.children];
  for (const element of elements) {
    if (element.type !== 'element') continue;
    const language = classTokens(element.properties.className).find((token) => token.startsWith('language-'));
    if (language !== undefined) return language.slice('language-'.length);
  }
  return undefined;
}

function looksLikeDiff(body: string): boolean {
  if (body.startsWith('diff --git')) return true;
  return body.split('\n').some((line) => line.includes('@@ '));
}

/** `diff`/`patch` — всегда дифф; другой язык — нет, даже если в теле есть `@@`; без языка — по телу. */
function isDiffFence(language: string | undefined, body: string): boolean {
  if (language === 'diff' || language === 'patch') return true;
  if (language !== undefined && language !== '') return false;
  return looksLikeDiff(body);
}

type UnifiedHunks = ReturnType<typeof parseUnifiedDiff>['hunks'];

/** Парсер не нашёл хунков: одна синтетическая пачка, чтобы `chat-diff` всё равно смонтировался. */
function syntheticDiff(body: string): UnifiedHunks {
  const lines = body.split('\n').map((line) => {
    const mark = line[0];
    return mark === ' ' || mark === '-' || mark === '+' ? line : ` ${line}`;
  });
  let oldLines = 0;
  let newLines = 0;
  for (const line of lines) {
    const mark = line[0];
    if (mark === ' ' || mark === '-') oldLines += 1;
    if (mark === ' ' || mark === '+') newLines += 1;
  }
  return [{
    oldStart: oldLines === 0 ? 0 : 1,
    oldLines,
    newStart: newLines === 0 ? 0 : 1,
    newLines,
    lines,
  }];
}

function fenceHunks(body: string): UnifiedHunks {
  const parsed = parseUnifiedDiff(body);
  return parsed.hunks.length > 0 ? parsed.hunks : syntheticDiff(body);
}

/** Текст узла hast со всеми потомками: так блок кода отдаёт Copy свой код, а не разметку. */
function hastText(node: ExtraProps['node']): string {
  if (node === undefined) return '';
  return node.children
    .map((child) =>
      child.type === 'text' ? child.value : child.type === 'element' ? hastText(child) : '',
    )
    .join('');
}

/** Блок кода с Copy в правом верхнем углу; `code` — его текст без ``` и последнего перевода строки. */
function CodeBlock({ code, children }: { code: string; children: ReactNode }): JSX.Element {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return undefined;
    const timer = setTimeout(() => setCopied(false), COPIED_MS);
    return () => clearTimeout(timer);
  }, [copied]);
  const label = copied ? S.chat.actions.copied : S.chat.actions.copy;
  return (
    <div data-code-block="" className="group/code relative">
      <pre>{children}</pre>
      <button
        type="button"
        aria-label={label}
        title={label}
        onClick={() => {
          navigator.clipboard.writeText(code).then(
            () => setCopied(true),
            (error: unknown) => console.warn('[parley] clipboard', error),
          );
        }}
        className="absolute right-1 top-1 flex size-6 items-center justify-center rounded-sm bg-background/85 text-muted-foreground opacity-0 transition-opacity hover:text-foreground focus-visible:opacity-100 group-hover/code:opacity-100 group-focus-within/code:opacity-100 motion-reduce:transition-none"
      >
        {copied ? (
          <Check className="size-3.5" aria-hidden="true" />
        ) : (
          <Copy className="size-3.5" aria-hidden="true" />
        )}
      </button>
    </div>
  );
}

function RoomImage({
  src,
  alt,
  openExternal,
}: {
  src: string | undefined;
  alt: string | undefined;
  openExternal: (url: string) => void;
}): JSX.Element {
  const insideLink = useContext(InsideLink);
  const url = externalUrl(src);
  // Без `alt` картинка называется своим адресом: пустая молча не показала бы, что здесь была картинка.
  const label = isBlank(alt) ? (url ?? src ?? '') : (alt ?? '');
  if (url === null || insideLink) return <>{label}</>;
  return (
    <ExternalLink url={url} openExternal={openExternal}>
      {label}
    </ExternalLink>
  );
}

function markdownComponents(openExternal: ((url: string) => void) | undefined, inline: boolean): Components {
  return {
    a: ({ href, children }) => {
      const url = externalUrl(href);
      // Ссылка без подписи называется своим адресом, как и картинка без `alt`.
      const label = isBlank(children) ? (href ?? '') : children;
      if (openExternal === undefined) return <>{label}</>;
      // Адрес-путь `[имя](путь)` (⌘-клик по пути вне корней, 2026-10-31): подпись открывает файл по ⌘, как путь в тексте;
      // в строчном виде (превью) — текст.
      const filePath = url === null && !inline ? parseFilePathHref(href ?? '') : null;
      if (filePath !== null)
        return (
          <FilePathText
            path={filePath.path}
            {...(filePath.line === undefined ? {} : { line: filePath.line })}
            {...(filePath.col === undefined ? {} : { col: filePath.col })}
          >
            {label}
          </FilePathText>
        );
      return url === null ? (
        <>{label}</>
      ) : (
        <ExternalLink url={url} openExternal={openExternal}>
          {label}
        </ExternalLink>
      );
    },
    img: ({ src, alt }) => openExternal === undefined ? <>{alt || src}</> : <RoomImage src={src} alt={alt} openExternal={openExternal} />,
    // Строчный вид блоков кода не оставляет (`INLINE_ELEMENTS`), так что Copy — только у блока в ленте.
    pre: ({ node, children }) => {
      if (openExternal === undefined) return <pre>{children}</pre>;
      const code = hastText(node).replace(/\n$/, '');
      if (isDiffFence(fenceLanguage(node), code)) return <DiffHunks hunks={fenceHunks(code)} />;
      return <CodeBlock code={code}>{children}</CodeBlock>;
    },
    // Единственные `span` в дереве — из плагинов (`room-remark.ts`): упоминания сессии и человека и кандидаты в путь.
    span: ({ node, children }) => {
      if (openExternal === undefined) return <span>{children}</span>;
      const sessionId = node?.properties[MENTION_ATTR];
      if (typeof sessionId === 'string') return <MentionChip sessionId={sessionId} />;
      const path = node?.properties[FILE_PATH_ATTR];
      if (typeof path === 'string') {
        const line = node?.properties[FILE_LINE_ATTR];
        const col = node?.properties[FILE_COL_ATTR];
        return (
          <FilePathText
            path={path}
            {...(typeof line === 'string' ? { line: Number(line) } : {})}
            {...(typeof col === 'string' ? { col: Number(col) } : {})}
          >
            {children}
          </FilePathText>
        );
      }
      return node?.properties[HUMAN_MENTION_ATTR] === undefined ? (
        <span>{children}</span>
      ) : (
        <HumanMentionChip />
      );
    },
    // Широкая таблица прокручивается в своей обёртке, а не раздвигает ленту.
    table: ({ children }) => (
      <div className="my-1.5 overflow-x-auto">
        <table>{children}</table>
      </div>
    ),
  };
}

/** Инлайн-код: моноширинный на `bg-muted`; одинаков в ленте и в строчном виде. */
const CODE_CLASS =
  '[&_code]:rounded-sm [&_code]:bg-muted [&_code]:px-1 [&_code]:font-mono [&_code]:text-[0.9em]';

const ROOT_CLASS = [
  // Размер и перенос — как у прежнего обычного текста: 14px/1.55, длинные слова и адреса переносятся.
  'min-w-0 text-sm leading-[1.55] break-words [overflow-wrap:anywhere] [text-wrap:pretty]',
  // Блоки: между абзацами небольшие отступы, а у первого и последнего блока снаружи их нет — текст сидит
  // в сообщении и в карточке решения ровно там, где сидел обычный.
  '[&>:first-child]:mt-0 [&>:last-child]:mb-0 [&>:first-child>pre]:mt-0 [&>:last-child>pre]:mb-0 [&_p]:my-1.5',
  // Заголовки: полужирные и умеренные — лента комнаты разговор, а не документ.
  '[&_:is(h1,h2,h3,h4,h5,h6)]:mt-3 [&_:is(h1,h2,h3,h4,h5,h6)]:mb-1 [&_:is(h1,h2,h3,h4,h5,h6)]:font-semibold',
  '[&_h1]:text-base [&_h2]:text-[15px]',
  // Списки: preflight Tailwind снимает и маркеры, и отступ слева.
  '[&_ul]:my-1.5 [&_ul]:list-disc [&_ul]:pl-5 [&_ol]:my-1.5 [&_ol]:list-decimal [&_ol]:pl-5 [&_li_ul]:my-0.5 [&_li_ol]:my-0.5',
  // Список задач (`- [ ] …`): вместо маркера у пункта флажок.
  '[&_.contains-task-list]:list-none [&_.contains-task-list]:pl-0 [&_input]:mr-1.5',
  // Код: инлайн — моноширинный на `bg-muted`; блок — то же плюс горизонтальная прокрутка, а код в нём без
  // собственной подложки.
  CODE_CLASS,
  '[&_pre]:my-1.5 [&_pre]:overflow-x-auto [&_pre]:rounded-sm [&_pre]:bg-muted [&_pre]:p-2 [&_pre_code]:bg-transparent [&_pre_code]:p-0',
  '[&_blockquote]:my-1.5 [&_blockquote]:border-l-[3px] [&_blockquote]:border-neutral-400 [&_blockquote]:pl-3 [&_blockquote]:text-muted-foreground',
  '[&_hr]:my-3 [&_hr]:border-border',
  '[&_th]:border [&_th]:border-border [&_th]:bg-muted [&_th]:px-2 [&_th]:py-1 [&_td]:border [&_td]:border-border [&_td]:px-2 [&_td]:py-1',
].join(' ');

export function RoomMarkdown({
  text,
  labelOf,
  onOpenExternal,
  inline = false,
  humanChips = true,
  codePaths = false,
}: RoomMarkdownProps): JSX.Element {
  // Один набор компонентов на экземпляр: новые функции React счёл бы новыми типами и пересоздал бы ссылки и
  // таблицы при каждой перерисовке ленты — выделение текста в них сбрасывалось бы. Колбэк читается из ref.
  const openRef = useRef(onOpenExternal);
  openRef.current = onOpenExternal;
  const readOnly = onOpenExternal === undefined;
  const components = useMemo(() => markdownComponents(readOnly ? undefined : (url) => openRef.current?.(url), inline), [inline, readOnly]);

  // Разбор Markdown — ~0.5 мс на сообщение, а лента перерисовывается на каждое событие активности (`RoomBody`
  // подписан на всю карту) и каждый раз зовёт со свежими `labelOf` и `onOpenExternal`. Дерево от них не зависит
  // (ярлыки чипам отдаёт контекст), поэтому пока текст, вид и правило `@human` те же, элемент остаётся прежним и React
  // не разбирает его заново. Замыканий над `labelOf` в нём нет: иначе каждое сообщение держало бы устаревшую карту
  // работы.
  const content = useMemo(
    () => (
      // Текст пишет агент: вложенность глубже стека роняет разбор или отрисовку — тогда вместо Markdown сырой текст, а
      // не ошибка вкладки.
      <MarkdownBoundary text={text}>
        <ReactMarkdown
          // Пути к файлам (⌘/Ctrl-ссылки, `FilePathText`) — только в ленте: строчный вид — превью, по нему не кликают.
          remarkPlugins={
            inline
              ? remarkPluginsFor(true, humanChips)
              : readOnly
                ? remarkPluginsFor(false, false)
                : withFilePaths(remarkPluginsFor(false, humanChips, codePaths))
          }
          components={components}
          allowedElements={inline ? INLINE_ELEMENTS : undefined}
          unwrapDisallowed={inline}
          // Штатная чистка react-markdown пропустила бы `mailto:`, `irc:`, `xmpp:`; своя — только http(s), пути и якоря.
          urlTransform={safeUrlTransform}
        >
          {text}
        </ReactMarkdown>
      </MarkdownBoundary>
    ),
    [text, components, inline, humanChips, codePaths, readOnly],
  );

  return (
    <LabelOf.Provider value={labelOf}>
      {inline ? (
        // Строчный корень стоит в строке рядом с подписью, а не блоком; из типографики ему нужен только инлайн-код.
        <span data-room-markdown="inline" className={CODE_CLASS}>
          {content}
        </span>
      ) : (
        <div data-room-markdown="" className={ROOT_CLASS}>
          {content}
        </div>
      )}
    </LabelOf.Provider>
  );
}
