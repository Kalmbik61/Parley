/**
 * Список работ хоста: сколько их, в каких проектах, кто их держит.
 *
 * Источник — таблица `works` базы дома и карта каждой работы (`readWorks`). О переменах сервис узнаёт не из файлов, а
 * от одного `watchWorks`: записи этого процесса приходят событием хранилища, записи других — опросом
 * `PRAGMA data_version` (спека хранилища 6.9). Наблюдателей по проектам больше нет — база одна на весь дом.
 *
 * Карту пишут трое — хост, CLI и MCP-серверы агентов (ревью, пункт 5): таймаут записи в базу (`MapLockTimeoutError`)
 * здесь не роняет сервис, а уходит уведомлением `host.notice` и повторяется на следующем изменении. Работу, которая есть
 * в базе, но не загружается (`normalizeMap` её не принимает), `readWorks` из core молча пропускает — сервис проверяет
 * это отдельно и жалуется один раз на работу, ничего в неё не дописывая.
 *
 * Письма идут мимо списка работ (спека rooms.mail 6.7): запись только писем (`structural === false` в событии хранилища) не
 * запускает `refreshPass` и не зовёт `onChange`. Окно с признаком `rooms-mail` получает её событием `rooms.mail` (пачка по
 * работе, `mail.ts`), окно без признака — `works.changed` по одной перечитанной работе, подписчики хоста — `onMail`. Смешанная
 * запись (карта и письма) идёт прежним полным проходом, а её письма — после публикации снимка, который её включает.
 *
 * Запись другого процесса (спека 6.11) журнала не имеет и приходит полным проходом: хост помнит по работе версию и наибольший
 * объявленный номер письма (`mailKnown`) и называет письма новее этого номера, когда версия сменилась без его собственной
 * записи — в конце прохода, прямо перед публикацией снимка, или в своей записи, чей `prevVersion` перешагнул известную версию.
 * Они идут той же пачкой, что и смешанная запись: после снимка, который их включает; комнаты с ними получают `reread`.
 */

import { hostText } from '../host-text.js';
import {
  compactWorkMap,
  captureWindowMail,
  captureWorks,
  projectWindowMail,
  gitBranch,
  isDatabaseBusy,
  letterCount,
  mailWorkMap,
  mapLetterReader,
  MapLockTimeoutError,
  onMapWritten,
  processStartedAt,
  readLetters,
  readMap,
  readWorks,
  readWorksIndex,
  reconcileMap,
  removeHostLease,
  seqOf,
  storeLetterReader,
  viewMap,
  watchWorks,
  withLetterSnapshot,
  WorkNotFoundError,
  workVersion,
  workIdentity,
  writeHostLease,
} from '@parley/core';
import type { HostLease, LetterReader, MapWrittenEvent, Message, ReconcileOptions, WindowWorkEntry, WindowWorkMap, WorkEntry, WorkMap, WorksWatcher } from '@parley/core';
import { COMPACT_WORKS_FEATURE, LEGACY_SNAPSHOT_MAX_BYTES, ROOMS_MAIL_FEATURE, WORKS_SYNC_FEATURE, encodeLine } from '@parley/protocol';
import type { RoomsMailEvent, SessionRef, WorksSnapshot, WorksSyncWorkKey } from '@parley/protocol';
import type { Client } from '../client.js';
import type { HostContext } from '../context.js';
import type { WindowCounters } from '../health/window-counters.js';
import { HostError } from '../errors.js';
import { WorksSyncHost } from './works-sync.js';
import type { WorksMailCaptureResult, WorksSyncOptions } from './works-sync.js';
import {
  MAIL_BATCH_MS,
  MAIL_HOLD_MAX_MS,
  MAIL_SLOW_CLIENT_BYTES,
  buildMailEvent,
  fitMailEvent,
  foreignJournal,
  gluedMailEvent,
  joinBatch,
  joinForeign,
  journalIsEmpty,
  lettersAfter,
  startBatch,
  topLetterSeq,
} from './mail.js';
import type { MailBatch, MailKnown, MailNotice } from './mail.js';
import { remoteWorkMap } from './remote-snapshot.js';

export type { MailNotice } from './mail.js';

export interface WorksServiceOptions {
  /** Только изолированный opt-in до независимого P7; обычный host.ts его не задаёт. */
  sync?: WorksSyncOptions & { enabled: true };
  /** Сколько подряд изменений склеивается в одну рассылку `works.changed`. */
  debounceMs?: number;
  /** Сколько запись сервиса (живость, аренда) ждёт занятую базу работ, мс. */
  lockTimeoutMs?: number;
  /** Счётчики окна строки состояния: один `refresh` — одна запись. */
  windowCounters?: WindowCounters;
  /**
   * Pid процессов, которые держит PTY этого хоста: у них время старта у ОС не спрашивают (`reconcileMap`, `ownedPids`).
   * Функция, а не набор: PTY заводятся позже сервиса и меняются, набор берётся заново на каждую сверку живости.
   */
  ownedPids?: () => ReadonlySet<number>;
  /** Лог сессии из индекса логов хоста: сверка живости читает его без поиска по истории (`reconcileMap`, `logFileOf`). */
  logFileOf?: (ref: SessionRef) => string | null;
  /** Журнал запуска `own`, который хост читает сам (`reconcileMap`, `logIndexOf`). */
  logIndexOf?: NonNullable<ReconcileOptions['logIndexOf']>;
  /**
   * Сколько пачка писем копится до рассылки, мс; по умолчанию `MAIL_BATCH_MS`. Только для тестов: большое значение, чтобы
   * пачку выпускал снимок, а не таймер. Выше `MAIL_HOLD_MAX_MS` потолком ожидания пачки, которую держит снимок, становится
   * само `mailBatchMs`.
   */
  mailBatchMs?: number;
  /** Только для тестов: порог предупреждения о снимке для моста, байт; по умолчанию `REMOTE_SNAPSHOT_WARN_BYTES`. */
  remoteWarnBytes?: number;
}

/**
 * Снимок работ для сервисов хоста: карты хранимые, без писем (спека хранилища 6.2) — письма читаются из базы через API
 * писем. В кадр к клиенту он не идёт: окно получает `WorksSnapshot` с письмами (`windowSnapshot`, `legacySnapshot`).
 */
export interface WorksView {
  entries: WorkEntry[];
  branches: Record<string, string | null>;
  revision?: number;
}

/** Работы без скрытых Workspace команд (`Work.flowTask`): так их видят окно, телефон, помощник и Telegram. */
export const shownWorks = <T extends { map: { work: { flowTask?: string | undefined } } }>(entries: readonly T[]): T[] =>
  entries.filter(({ map }) => map.work.flowTask === undefined);

export interface WorksService {
  readonly sync?: WorksSyncHost;
  start(): Promise<void>;
  /** Снимок для сервисов хоста: карты как в базе, без писем. В кадр к клиенту он не идёт — для этого `windowSnapshot`. */
  snapshot(): WorksView;
  /**
   * Снимок для окна с `compact-works` (P35): письма хвостом, длинные тексты сокращены, итоги и счётчики в
   * `map.compact`. `null` — даже он не влезает в кадр; номер `revision` растёт на каждую рассылку.
   */
  windowSnapshot(): WorksSnapshot | null;
  /**
   * Снимок для окна с `rooms-mail` (спека rooms.mail 6.8): писем в нём нет, вместо них числа по комнатам (`MapCompactMail`);
   * размер не зависит от переписки. Тот же `revision` и те же версии работ, что у `windowSnapshot`. `null` — не влезает в кадр.
   */
  mailSnapshot(): WorksSnapshot | null;
  /**
   * Снимок для моста телефона (клиент с ролью `remote` и `rooms-mail`): снимок без писем, из которого убрано то, чего мост не
   * читает (`remoteWorkMap`). Тот же `revision` и те же версии работ. `null` — не влезает в кадр.
   */
  remoteSnapshot(): WorksSnapshot | null;
  /** Прежний полный снимок для клиента без `compact-works`; `null` — он не влезает в кадр, клиенту нужно обновление. */
  legacySnapshot(): WorksSnapshot | null;
  entry(projectPath: string, workId: string): WorkEntry | undefined;
  /** Первое чтение этой работы хостом уже было: autoLaunch берёт только новое (1.7). */
  firstReadDone(projectPath: string, workId: string): boolean;
  onChange(listener: (snapshot: WorksView, previous: WorksView) => void): () => void;
  /**
   * Каждая запись с письмами (непустой журнал, спека rooms.mail 6.2, 6.7): запись только писем — сразу, после коммита;
   * смешанная — после публикации снимка, который её включает, но не позже `MAIL_HOLD_MAX_MS` от начала пачки: потолок
   * выпускает уведомление вместе с событием и до снимка, если полный проход не дошёл до `publish`. Смешанная запись всё равно
   * доходит до подписчика через `onChange` после прохода, и подписчик, которому нужны письма, пересчитывает и по нему, так что
   * раннее уведомление исправляется. `onChange` запись только писем не зовёт: подписчик, которому нужны письма, слушает это.
   * Письма записи другого процесса уходят уведомлением с `foreign: true` после снимка, который её включает: отметок в нём нет,
   * комнаты с письмами названы в `rereadRooms`.
   */
  onMail(listener: (notice: MailNotice) => void): () => void;
  stop(): Promise<void>;
}

const DEFAULT_DEBOUNCE_MS = 100;

/**
 * Склейка событий внутри `watchWorks`: записи подряд (письма, сверка живости нескольких работ) приходят с промежутками
 * в десятки миллисекунд, и при 0 каждая запускала бы своё чтение списка.
 */
const WATCH_DEBOUNCE_MS = 75;

/** Бюджет писем в снимке для окна: на все активные работы вместе, не больше на одну и не меньше на одну. */
const WINDOW_MESSAGES_TOTAL_BYTES = 3 * 1024 * 1024;
const WINDOW_MESSAGES_PER_WORK_BYTES = 1024 * 1024;
const WINDOW_MESSAGES_MIN_BYTES = 64 * 1024;
/** Потолок снимка для окна целиком: кадр ограничен 8 МиБ, остальное — запас на события и дописывание. */
const WINDOW_SNAPSHOT_MAX_BYTES = 5 * 1024 * 1024;
/** С какого размера снимок для моста пишет в журнал, что запас до потолка почти выбран: один раз на пересечение. */
const REMOTE_SNAPSHOT_WARN_BYTES = Math.floor(WINDOW_SNAPSHOT_MAX_BYTES * 0.8);
/**
 * Сколько писем у всех работ вместе читать для прежнего окна: осторожный предел, а не точная граница. Потолок кадра
 * (`LEGACY_SNAPSHOT_MAX_BYTES`, 6 МиБ) на 40 000 писем даёт около 157 Б на письмо, а самое короткое письмо в JSON весит
 * около 117 Б; живые письма тяжелее, поэтому больше этого числа кадр на деле не влезает, и читать письма ради отказа
 * незачем.
 */
const LEGACY_MAX_LETTERS = 40_000;
/** Тексты в запасном (сжатом) снимке: хвост писем не берётся вовсе, а длинные поля короче. */
const WINDOW_FALLBACK_TEXT_BYTES = 4 * 1024;
/** Начало ключа варианта части снимка без писем в `windowParts`: у остальных вариантов ключ начинается с числа байт. */
const LETTERLESS_VARIANT = 'mail:';

/** Сжатая карта одной работы для окна и её размер в кадре (`windowPart`). */
interface WindowPart {
  entry: WorksSnapshot['entries'][number];
  bytes: number;
}

const isCompactClient = (client: Client): boolean => client.features.has(COMPACT_WORKS_FEATURE);
/** Окно с `rooms-mail` получает письма событием; без признака — `works.changed` с хвостами писем, как прежде (спека 6.10). */
const isMailClient = (client: Client): boolean => client.features.has(ROOMS_MAIL_FEATURE);
const lacksMail = (client: Client): boolean => !isMailClient(client);
/** Мост телефона: снимок без писем, ужатый до того, что он читает (`remoteSnapshot`). */
const isRemoteMailClient = (client: Client): boolean => client.role === 'remote' && isMailClient(client);
const jsonBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), 'utf8');

/** Ключ работы для внутренних карт сервиса: `\u0000` в путях и id не встречается. */
const workKey = (projectPath: string, workId: string): string => `${projectPath}\u0000${workId}`;

export function createWorksService(
  host: HostContext,
  options: WorksServiceOptions = {},
): WorksService {
  const debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  const mailBatchMs = options.mailBatchMs ?? MAIL_BATCH_MS;
  const lockOptions =
    options.lockTimeoutMs === undefined ? {} : { lockTimeoutMs: options.lockTimeoutMs };

  const sync = options.sync?.enabled === true ? new WorksSyncHost({ ...options.sync, clients: () => host.clients(), captureMail: captureMailState, mailAlive }) : undefined;
  const isSyncClient = (client: Client): boolean => sync !== undefined && client.role !== 'remote' && client.features.has(WORKS_SYNC_FEATURE);
  const requiredStructures = new Map<string, number>();
  const mailRepairs = new Map<string, Promise<void>>();
  const mailLifetimes = new Map<string, { incarnation: number }>();
  const syncMailSent = new WeakMap<MailBatch, number>();
  const legacyMailSent = new WeakMap<MailBatch, number>();
  const entries = new Map<string, WorkEntry>();
  const branches = new Map<string, string | null>();
  let watcher: WorksWatcher | undefined;
  const listeners = new Set<(next: WorksView, previous: WorksView) => void>();
  const leased = new Set<string>();
  const readAlready = new Set<string>();
  const notifiedCorrupt = new Set<string>();
  /** Работа → версия, на которой она не загрузилась: до следующей записи её не перечитываем. */
  const corruptAt = new Map<string, number>();

  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let latest: WorkEntry[] = [];
  /** Номер чтения `latest` (`watchWorks`): старое чтение свежее не затирает. */
  let latestSeq = 0;
  /** Идущее обновление снимка (`requestRefresh`) и просьба повторить его, когда закончится. */
  let refreshing: Promise<void> | undefined;
  let refreshAgain = false;
  let pendingAt: number | undefined;
  let ownLease: HostLease | null = null;
  /** Номер рассылки снимка; растёт в конце каждого `refresh`, перед рассылкой. */
  let revision = 0;
  /**
   * Снимок каждой работы для окна по версии её карты и бюджету писем (спека хранилища 6.2, план 4, задача 5): запись в одну
   * работу не заставляет сжимать остальные. Ключ — работа; в записи версия и по снимку на каждый бюджет (обычный,
   * архивный, запасной); после каждой сборки в слоте остаются только запрошенные ею варианты (`buildWindow`): простаивающая
   * работа не копит по варианту на каждое число живых работ, которое когда-то было.
   */
  const windowParts = new Map<string, { version: number; incarnation: number | undefined; parts: Map<string, WindowPart> }>();
  /** Снимки для клиентов считаются один раз на номер: `works.list` и рассылка делят одну работу. */
  let windowCache: { revision: number; snapshot: WorksSnapshot | null } | null = null;
  /**
   * Снимок без писем для окон с `rooms-mail`: тоже по номеру рассылки, и пересобирается только когда его кто-то просит. Сбрасывать
   * его вместе с остальными не нужно — номер растёт там же, где обнуляется `windowCache`, а устаревший снимок мал.
   */
  let mailCache: { revision: number; snapshot: WorksSnapshot | null } | null = null;
  /** Снимок для моста — так же по номеру рассылки; части ужимаются из частей без писем и живут, пока жива сама часть. */
  let remoteCache: { revision: number; snapshot: WorksSnapshot | null } | null = null;
  const remoteParts = new WeakMap<WindowPart, WindowPart>();
  /** Снимок для моста выше `REMOTE_SNAPSHOT_WARN_BYTES` при последней сборке: предупреждение — только на пересечении. */
  let remoteNearCap = false;
  let legacyCache: { revision: number; snapshot: WorksSnapshot | null } | null = null;
  /** Клиенты, о которых уже записано «нужно обновление», и признак сообщения о слишком большом снимке: не на каждую рассылку. */
  const upgradeNotified = new Set<string>();
  let oversizeNotified = false;

  const buildSnapshot = (): WorksView => ({
    entries: Array.from(entries.values()),
    branches: Object.fromEntries(branches),
  });

  /**
   * Сжатая карта одной работы для окна и её размер в кадре. Берётся из `windowParts`, пока не сменилась версия карты
   * (`WorkEntry.version`: та же версия — та же карта) и бюджет; у работы без версии кэша нет. Письма читаются запросами из
   * таблиц (`storeLetterReader`); живые правила непрочитанного идут по карте сервиса, а не по карте из базы (спека хранилища 6.2).
   * `asked` — какие варианты слота просила эта сборка окна: по нему `buildWindow` потом убирает остальные.
   *
   * `letterless` — часть для окна с `rooms-mail`: `mailWorkMap` вместо `compactWorkMap`, бюджет писем не нужен (спека rooms.mail
   * 6.8). Это третий вариант слота рядом с обычным, архивным и запасным (`mail:` в ключе); версия карты та же.
   */
  function windowPart(
    work: WorkEntry,
    messageBytes: number,
    asked: Map<string, Set<string>>,
    textMax?: number,
    letterless = false,
  ): WindowPart {
    const key = workKey(work.projectPath, work.map.work.id);
    const variant = letterless ? `${LETTERLESS_VARIANT}${textMax ?? ''}` : `${messageBytes}:${textMax ?? ''}`;
    let wanted = asked.get(key);
    if (wanted === undefined) asked.set(key, (wanted = new Set()));
    wanted.add(variant);
    const slot = windowParts.get(key);
    const version = work.version;
    if (version !== undefined && slot?.version === version && slot.incarnation === work.incarnation) {
      const cached = slot.parts.get(variant);
      if (cached !== undefined) return cached;
    }
    const options = { messageBytes, ...(textMax === undefined ? {} : { textMax }) };
    const compacted = (letters: LetterReader): WindowWorkMap =>
      letterless ? mailWorkMap(work.map, letters, textMax === undefined ? {} : { textMax }) : compactWorkMap(work.map, options, letters);
    let map: WindowWorkMap;
    try {
      // Один снимок базы на все чтения писем этой работы: чужая запись между ними не рассогласует итоги и хвосты.
      map = withLetterSnapshot(work.projectPath, work.map.work.id, () =>
        compacted(storeLetterReader(work.projectPath, work.map.work.id, { map: work.map })),
      );
    } catch (error) {
      // Работу сняли между чтением списка и сборкой снимка: до следующего обновления она без писем, остальное окно не страдает.
      if (!(error instanceof WorkNotFoundError)) throw error;
      map = compacted(mapLetterReader({ ...work.map, messages: [] }));
    }
    // Версия работы едет в записи снимка (спека rooms.mail 6.3): по ней окно сверяет события писем с `prevVersion`.
    const entry = { projectPath: work.projectPath, map, ...(version === undefined ? {} : { version }) };
    const part = { entry, bytes: jsonBytes(entry) };
    if (version !== undefined) {
      if (slot?.version === version && slot.incarnation === work.incarnation) slot.parts.set(variant, part);
      else windowParts.set(key, { version, incarnation: work.incarnation, parts: new Map([[variant, part]]) });
    }
    return part;
  }

  /**
   * Снимок для окна: каждая работа сжата `compactWorkMap`, бюджет писем делится между активными работами, архивные
   * идут без писем. Размер проверяется до отправки: не влез — запасной вариант без писем и с короткими текстами,
   * не влез и он — `null` (кадр, который декодер окна разорвёт, не уходит никогда). Размер кадра складывается из
   * размеров частей: каркас без работ, сами работы и запятые между ними — столько же, сколько дал бы `JSON.stringify`
   * всего снимка, но без повторной сериализации работ, которые не менялись.
   *
   * `mail` — снимок для окон с `rooms-mail` (`mailWorkMap`): писем в нём нет, поэтому бюджет всем работам 0, а запасной
   * вариант отличается только короткими текстами. Слоты `windowParts` общие с обычным снимком: каждая сборка убирает из них
   * только свои варианты, чтобы две сборки на одном номере не выбрасывали части друг друга.
   *
   * `remote` — снимок для моста: части без писем, ужатые `remoteWorkMap`. Он просит те же варианты, что снимок без писем, и
   * вариантов не убирает (их убирает сборка без писем); слоты пропавших работ уходят и у него.
   * `bytes` — размер вернувшегося снимка, а при `null` — размер запасного варианта, который не влез.
   */
  function buildWindow(kind: 'compact' | 'mail' | 'remote' = 'compact'): { snapshot: WorksSnapshot | null; bytes: number } {
    const letterless = kind !== 'compact';
    const asked = new Map<string, Set<string>>();
    const all = shownWorks(Array.from(entries.values()));
    const live = all.filter((entry) => entry.map.work.status !== 'archived').length;
    const share = Math.min(
      WINDOW_MESSAGES_PER_WORK_BYTES,
      Math.max(WINDOW_MESSAGES_MIN_BYTES, Math.floor(WINDOW_MESSAGES_TOTAL_BYTES / Math.max(live, 1))),
    );
    const partOf = (work: WorkEntry, messageBytes: number, textMax?: number): WindowPart => {
      const part = windowPart(work, messageBytes, asked, textMax, letterless);
      return kind === 'remote' ? remotePart(part) : part;
    };
    let bytes = 0;
    const build = (messagesFor: (archived: boolean) => number, textMax?: number): WorksSnapshot | null => {
      const parts = all.map((work) => partOf(work, messagesFor(work.map.work.status === 'archived'), textMax));
      const snapshot: WorksSnapshot = {
        entries: parts.map((part) => part.entry),
        branches: Object.fromEntries(branches),
        revision,
      };
      bytes =
        jsonBytes({ ...snapshot, entries: [] }) +
        parts.reduce((sum, part) => sum + part.bytes, 0) +
        Math.max(parts.length - 1, 0);
      return bytes <= WINDOW_SNAPSHOT_MAX_BYTES ? snapshot : null;
    };
    const snapshot = build(letterless ? () => 0 : (archived) => (archived ? 0 : share)) ?? build(() => 0, WINDOW_FALLBACK_TEXT_BYTES);
    // В слотах остаётся то, что просила эта сборка: слот пропавшей работы (её ключа в `asked` нет) уходит целиком, у
    // остальных — только запрошенные варианты. Запасной проход тоже в счёт: при снимке выше потолка просят оба варианта,
    // и пересобирать их каждый раз незачем.
    for (const [key, slot] of windowParts) {
      const wanted = asked.get(key);
      if (wanted === undefined) windowParts.delete(key);
      else if (kind !== 'remote') for (const variant of slot.parts.keys()) if (variant.startsWith(LETTERLESS_VARIANT) === letterless && !wanted.has(variant)) slot.parts.delete(variant);
    }
    return { snapshot, bytes };
  }

  /** Часть для моста из части без писем: ужимается один раз на часть (та же версия карты — та же часть). */
  function remotePart(part: WindowPart): WindowPart {
    let trimmed = remoteParts.get(part);
    if (trimmed === undefined) {
      const entry = { ...part.entry, map: remoteWorkMap(part.entry.map) };
      trimmed = { entry, bytes: jsonBytes(entry) };
      remoteParts.set(part, trimmed);
    }
    return trimmed;
  }

  const windowSnapshot = (): WorksSnapshot | null => {
    if (windowCache?.revision !== revision) windowCache = { revision, snapshot: buildWindow('compact').snapshot };
    return windowCache.snapshot;
  };

  const mailSnapshot = (): WorksSnapshot | null => {
    if (mailCache?.revision !== revision) mailCache = { revision, snapshot: buildWindow('mail').snapshot };
    return mailCache.snapshot;
  };

  const remoteSnapshot = (): WorksSnapshot | null => {
    if (remoteCache?.revision !== revision) {
      const { snapshot, bytes } = buildWindow('remote');
      remoteCache = { revision, snapshot };
      const near = bytes > (options.remoteWarnBytes ?? REMOTE_SNAPSHOT_WARN_BYTES);
      if (near && !remoteNearCap) {
        host.log.warn('карта: снимок для моста близок к потолку кадра', {
          bytes,
          cap: WINDOW_SNAPSHOT_MAX_BYTES,
          percent: Math.round((bytes / WINDOW_SNAPSHOT_MAX_BYTES) * 1000) / 10,
        });
      }
      remoteNearCap = near;
    }
    return remoteCache.snapshot;
  };

  /** Полные карты с письмами для прежнего окна; `null` — писем слишком много, чтобы читать их ради заведомого отказа. */
  const legacyEntries = (): WindowWorkEntry[] | null => {
    const all = shownWorks(Array.from(entries.values()));
    const counts = all.map((work) => {
      try {
        return letterCount(work.projectPath, work.map.work.id, {});
      } catch (error) {
        if (error instanceof WorkNotFoundError) return 0;
        throw error;
      }
    });
    if (counts.reduce((sum, count) => sum + count, 0) > LEGACY_MAX_LETTERS) return null;
    return all.map((work, at) => {
      let messages: WindowWorkMap['messages'] = [];
      try {
        messages = readLetters(work.projectPath, work.map.work.id, { limit: counts[at] ?? 0 });
      } catch (error) {
        if (!(error instanceof WorkNotFoundError)) throw error;
      }
      // Привязка треда Codex — внутреннее доказательство запуска: в публичный снимок не идёт (как в `windowMapBase`).
      const sessions = work.map.sessions.map((session) => {
        const publicSession = { ...session };
        delete publicSession.codexThreadBinding;
        delete publicSession.qwenTranscript;
        delete publicSession.previousConversations;
        delete publicSession.codexHistoryThreadId;
        return publicSession;
      });
      return {
        projectPath: work.projectPath,
        map: { ...work.map, sessions, messages },
        ...(work.version === undefined ? {} : { version: work.version }),
      };
    });
  };

  const legacySnapshot = (): WorksSnapshot | null => {
    if (legacyCache?.revision !== revision) {
      const legacy = legacyEntries();
      const full: WorksSnapshot | null =
        legacy === null ? null : { entries: legacy, branches: Object.fromEntries(branches), revision };
      legacyCache = { revision, snapshot: full !== null && jsonBytes(full) <= LEGACY_SNAPSHOT_MAX_BYTES ? full : null };
    }
    return legacyCache.snapshot;
  };

  /** Рассылка снимка окнам: кадр кодируется один раз на рассылку, а не на клиента, и считается в счётчиках окна (спека rooms.mail 6.12). */
  function broadcastWorks(snapshot: WorksSnapshot, to: (client: Client) => boolean): void {
    const line = host.clients().some(to) ? encodeLine({ event: 'works.changed', data: snapshot }) : undefined;
    host.broadcast('works.changed', snapshot, to, line);
    if (line !== undefined) options.windowCounters?.worksChanged(Buffer.byteLength(line));
  }

  /**
   * Рассылка снимка: окно с `rooms-mail` получает снимок без писем (спека rooms.mail 6.8), окно с `compact-works` без признака —
   * компактный с хвостами писем, прежнее окно — полный, пока тот влезает в кадр. Не влезает — ни одного кадра сверх предела
   * (декодер окна на таком разорвал бы соединение, и оно переподключалось бы по кругу): прежнее окно остаётся с последним
   * снимком, а хост один раз на клиента пишет об этом в журнал. Уведомления `host.notice` прежнему окну не шлются: вида,
   * которого оно не знает, его строка статуса не разберёт.
   *
   * `only` — кому слать: запись только писем перечитывает одну работу и шлёт снимок окнам без `rooms-mail` (спека
   * rooms.mail 6.10); снимки при этом не собираются, пока такого окна нет. Без `only` — полная рассылка, и вслед за снимком
   * уходят письма смешанных записей, которые он включает (`releaseMail`). Снимок без писем собирается, только если есть окно
   * с признаком, а снимок с хвостами не собирается, когда подключены одни окна с признаком: они не платят за хвосты писем,
   * которых не получают.
   */
  function publish(only?: (client: Client) => boolean): void {
    if (only !== undefined && !host.clients().some(only)) return;
    const wanted = only ?? ((): boolean => true);
    const toMail = (client: Client): boolean => !isSyncClient(client) && isMailClient(client) && !isRemoteMailClient(client) && wanted(client);
    const toRemote = (client: Client): boolean => isRemoteMailClient(client) && wanted(client);
    const toCompact = (client: Client): boolean => !isSyncClient(client) && isCompactClient(client) && !isMailClient(client) && wanted(client);
    const toLegacy = (client: Client): boolean => !isSyncClient(client) && !isCompactClient(client) && !isMailClient(client) && wanted(client);

    const connected = host.clients();
    const mailWindows = connected.some(toMail);
    const remotes = connected.some(toRemote);
    let fits = true;
    // Снимок с хвостами писем читает письма из базы: его собирают, если ему есть кому уйти, а когда окон с признаком нет вовсе,
    // рассылка идёт как прежде, даже без клиентов. Подключены одни окна с признаком — он не нужен. Идёт первым: письмо, легшее
    // между сборками, окно с признаком получит событием, а окну без признака хвост нужен как был прочитан проходом.
    if (connected.some(toCompact) || (!mailWindows && !remotes && (sync === undefined || connected.some(client => !isSyncClient(client))))) {
      const compact = windowSnapshot();
      if (compact === null) fits = false;
      else broadcastWorks(compact, toCompact);
    }
    if (mailWindows) {
      const mail = mailSnapshot();
      if (mail === null) fits = false;
      else broadcastWorks(mail, toMail);
    }
    if (remotes) {
      const remote = remoteSnapshot();
      if (remote === null) fits = false;
      else broadcastWorks(remote, toRemote);
    }
    if (!fits) {
      if (!oversizeNotified) {
        oversizeNotified = true;
        notice('snapshot-too-large', hostText('compactSnapshotTooLarge').in(host.locale?.()));
      }
    } else oversizeNotified = false;

    const legacyFits = publishLegacy(toLegacy);
    if (only === undefined && (fits && legacyFits || !connected.some(client => !isSyncClient(client)))) {
      published.clear();
      for (const [key, work] of entries) if (work.version !== undefined) published.set(key, work.version);
      releaseMail();
    }
  }

  function publishLegacy(to: (client: Client) => boolean): boolean {
    const legacyClients = host.clients().filter(to);
    const stillConnected = new Set(legacyClients.map((client) => client.id));
    for (const id of upgradeNotified) if (!stillConnected.has(id)) upgradeNotified.delete(id);
    if (legacyClients.length === 0) return true;
    const legacy = legacySnapshot();
    if (legacy !== null) {
      broadcastWorks(legacy, to);
      return true;
    }
    for (const client of legacyClients) {
      if (upgradeNotified.has(client.id)) continue;
      upgradeNotified.add(client.id);
      host.log.warn('карта: полный снимок не влезает в кадр, окну без compact-works нужно обновление', { client: client.name });
    }
    return false;
  }

  const notice = (kind: 'map-lock' | 'map-corrupt' | 'snapshot-too-large', text: string): void => {
    // Вид, добавленный в P35, знает только окно с `compact-works`: прежнее его строка статуса не разберёт.
    host.broadcast('host.notice', { kind, ref: null, text, at: new Date().toISOString() }, kind === 'snapshot-too-large' ? client => isCompactClient(client) && !isSyncClient(client) : undefined);
    host.log.warn(`карта: ${kind}`, { text });
  };

  /**
   * Работы, о которых знает таблица `works`, но которых нет в свежем чтении: либо её только что сняли (строки нет —
   * молчим, как и `readWorks`), либо строки есть, но `normalizeMap` работу не принимает — про это, в отличие от
   * `readWorks`, сервис обязан сказать (раздел «На что смотреть на ревью», пункт 5).
   */
  async function checkCorruption(present: ReadonlySet<string>): Promise<void> {
    const index = await readWorksIndex().catch(() => null);
    if (index === null) return;

    for (const item of index.works) {
      const key = workKey(item.projectPath, item.id);
      if (present.has(key)) {
        // Работа читается: следующая поломка — новая, о ней скажем снова.
        notifiedCorrupt.delete(key);
        corruptAt.delete(key);
        continue;
      }
      // Та же версия, что уже не загрузилась, не загрузится и сейчас: полная загрузка большой карты стоит десятых долей
      // секунды цикла хоста, а проход идёт на каждую запись любой работы. Грузим один раз на версию.
      let version: number | undefined;
      try {
        version = workVersion(item.projectPath, item.id);
      } catch {
        continue; // База не ответила: проверим на следующем проходе.
      }
      if (version === undefined) {
        corruptAt.delete(key);
        continue;
      }
      if (corruptAt.get(key) === version) continue;
      try {
        await readMap(item.projectPath, item.id);
        // Загрузилась — просто гонка со свежим чтением, не работа битая.
        notifiedCorrupt.delete(key);
        corruptAt.delete(key);
      } catch (error) {
        if (error instanceof WorkNotFoundError) continue;
        // База занята — не повреждение: молчим и пробуем на следующем проходе.
        if (isDatabaseBusy(error)) continue;
        corruptAt.set(key, version);
        if (notifiedCorrupt.has(key)) continue;
        notifiedCorrupt.add(key);
        const reason = error instanceof Error ? error.message : String(error);
        notice('map-corrupt', hostText('mapCorrupt', { id: item.id, path: item.projectPath, reason }).in(host.locale?.()));
      }
    }
  }

  /**
   * Сверяет живость сессий с pid и подставляет в снимок уже пересчитанную карту.
   * Спящая с pid тоже кандидат: её процесс может оказаться жив (бывшая `done`
   * из карты v1), и сверка вернёт её в `active`.
   */
  async function reconcileLiveness(works: readonly WorkEntry[]): Promise<void> {
    // Свои pid берутся раз на проход, а не на каждую работу: за проход PTY почти не меняются, а мёртвый свой процесс
    // сверка всё равно увидит по самому pid.
    const ownedPids = options.ownedPids?.();
    const reconcileOptions = { ...lockOptions, ...(ownedPids === undefined ? {} : { ownedPids }), ...(options.logIndexOf === undefined ? {} : { logIndexOf: options.logIndexOf }) };
    const logFileOf = options.logFileOf;
    for (const work of works) {
      const hasLiveCandidate = work.map.sessions.some(
        (session) =>
          (session.lifecycle === 'active' || session.lifecycle === 'sleeping') &&
          session.pid !== null,
      );
      if (!hasLiveCandidate) continue;

      try {
        await reconcileMap(work.projectPath, work.map.work.id, {
          ...reconcileOptions,
          ...(logFileOf === undefined
            ? {}
            : {
                logFileOf: (session) =>
                  logFileOf({ projectPath: work.projectPath, workId: work.map.work.id, sessionId: session.id }),
              }),
        });
        // Карта перечитывается всегда, а не только когда эта сверка нашла мёртвых: список
        // наблюдателя мог быть прочитан до записи прошлой сверки (sleeping уже на диске,
        // мёртвых больше нет), и без перечитывания снимок откатился бы к active мёртвой
        // сессии навсегда (fix-tests2, host-disconnect:127).
        // Версия — до карты и после неё: совпали, значит запись между ними не вклинилась и номер точен
        // (по нему снимок окна узнаёт, что работа не менялась; спека хранилища 6.9); не совпали — работа считается новой.
        const identity = workIdentity(work.projectPath, work.map.work.id), before = identity?.version;
        const fresh = await readMap(work.projectPath, work.map.work.id);
        const after = workIdentity(work.projectPath, work.map.work.id);
        const exact = before !== undefined && after?.version === before && after.incarnation === identity!.incarnation;
        entries.set(workKey(work.projectPath, work.map.work.id), {
          projectPath: work.projectPath,
          map: fresh,
          ...(exact ? { version: before, incarnation: identity!.incarnation } : {}),
        });
      } catch (error) {
        if (error instanceof MapLockTimeoutError) {
          notice('map-lock', error.message);
          continue;
        }
        host.log.error('живость работы не сверилась', {
          projectPath: work.projectPath,
          workId: work.map.work.id,
          error: String(error),
        });
      }
    }
  }

  /** Пишет аренду новой работе; уже арендованные пропускаются. */
  async function leaseWork(work: WorkEntry): Promise<void> {
    if (ownLease === null) return;
    const key = workKey(work.projectPath, work.map.work.id);
    if (leased.has(key)) return;
    try {
      await writeHostLease(work.projectPath, work.map.work.id, ownLease);
      leased.add(key);
    } catch (error) {
      host.log.error('аренда работы не записалась', {
        projectPath: work.projectPath,
        workId: work.map.work.id,
        error: String(error),
      });
    }
  }

  /** Байты карт считаются там, где список прочитан и разобран, а не в `refresh`: тот бывает на кэшированном списке. */
  function countParsed(works: readonly WorkEntry[]): void {
    options.windowCounters?.mapsParsed(works.reduce((sum, work) => sum + (work.bytes ?? 0), 0));
  }

  /** Пачки писем по работам, ждущие рассылки (спека rooms.mail 6.6): одна пачка на работу, живёт `MAIL_BATCH_MS`. */
  const batches = new Map<string, MailBatch>();
  /**
   * Работа → версия последней записи этого процесса, менявшей карту; запись сервиса может её ещё не содержать: полный проход
   * впереди (его запросил `watchWorks`). Письма, записанные после неё, уходят окнам с признаком только после снимка с этой
   * структурой — иначе окно с прежней версией получило бы `prevVersion`, которой не держит (спека 6.5). Устаревшие записи
   * убирает `pendingStructural`, когда `published` показывает версию не ниже. Проход, у которого записи работы нет точной
   * версии (чтение вклинилось в запись), `published` не заполняет и запись не снимает: его карта могла лечь до структурной
   * записи, и пачка за ней ждёт следующего снимка (чтение без версии `watchWorks` повторяет сам) или `MAIL_HOLD_MAX_MS`.
   */
  const mapAhead = new Map<string, number>();
  /** Работа → версия, с которой её последний раз разослал полный `publish`: запись сервиса меняется в начале прохода, а снимок уходит позже. */
  const published = new Map<string, number>();
  /**
   * Работа → что хост о ней знает по своим записям (спека 6.11): версия и наибольший объявленный номер письма. Заводит работу
   * первый полный проход, который её видит; с этого момента версия, лёгшая без своей записи, — чужая запись.
   */
  const mailKnown = new Map<string, MailKnown>();
  const mailListeners = new Set<(mail: MailNotice) => void>();
  let unsubscribeWritten: (() => void) | undefined;

  function notify(mail: MailNotice): void {
    for (const listener of [...mailListeners]) {
      try {
        listener(mail);
      } catch (error) {
        host.log.warn('письма: подписчик onMail упал', { workId: mail.workId, error: String(error) });
      }
    }
  }

  /** Версия структурной записи этого процесса, которой в уже разосланном снимке ещё нет; `undefined` — окна её видели. */
  function pendingStructural(key: string): number | undefined {
    const ahead = mapAhead.get(key);
    if (ahead === undefined) return undefined;
    const held = published.get(key);
    if (held !== undefined && held >= ahead) {
      mapAhead.delete(key);
      return undefined;
    }
    return ahead;
  }

  /**
   * Запись работы в сервисе после записи только писем: версия и `updatedAt` свежие, кэш снимка этой работы пересоберётся по
   * новой версии, номер рассылки растёт (спека rooms.mail 6.10). Ни веток, ни живости, ни аренд: от письма они не меняются,
   * и полный проход не нужен. `true` — запись заменена.
   *
   * Перечитывает только при непрерывности версий: запись сервиса не старше начала пачки и уже содержит её структурные записи,
   * а работа в базе — ровно на версии пачки. Иначе между записью сервиса и пачкой лежит запись, которой полный проход ещё не
   * видел (структурная этого процесса, чужая), — перечитав, мы втянули бы её в запись сервиса, `previous` следующего прохода
   * уже нёс бы её, и подписчики `onChange` (будильник, Telegram, активность) никогда не увидели бы переход. Тогда письма
   * дойдут до окон без признака вместе с этим проходом.
   */
  function refreshEntry(batch: MailBatch): boolean {
    const { projectPath, workId } = batch;
    const key = workKey(projectPath, workId);
    const current = entries.get(key);
    // Работы нет в списке сервиса (её создание или первое чтение ещё впереди) или у записи нет точной версии: обновит полный проход.
    if (current?.version === undefined) return false;
    // Запись сервиса уже не старше: полный проход прочёл работу после письма и разослал её всем окнам.
    if (current.version >= batch.version) return false;
    if (current.version < batch.prevVersion || current.version < batch.structuralVersion) return false;
    let fresh: WorkEntry;
    try {
      const identity = workIdentity(projectPath, workId), before = identity?.version;
      if (before !== batch.version || identity?.incarnation !== current.incarnation) return false;
      const map = viewMap(projectPath, workId, (view) => structuredClone(view) as WorkMap);
      // Версия — до карты и после неё, как в `reconcileLiveness`: совпали — номер точен.
      const after = workIdentity(projectPath, workId);
      if (after?.version !== before || after.incarnation !== identity!.incarnation) return false;
      fresh = { projectPath, map, version: before, incarnation: identity!.incarnation };
    } catch (error) {
      if (!(error instanceof WorkNotFoundError)) host.log.warn('письма: запись работы не перечиталась', { workId, error: String(error) });
      return false;
    }
    entries.set(key, fresh);
    sync?.noteMailVersion({ projectPath, workId }, fresh.version!, fresh.incarnation);
    // Следующий полный проход берёт список `latest`: без этого он вернул бы запись к версии, прочитанной до письма.
    const at = latest.findIndex((work) => work.projectPath === projectPath && work.map.work.id === workId);
    if (at >= 0) latest = latest.with(at, fresh);
    revision += 1;
    windowCache = null;
    legacyCache = null;
    return true;
  }

  /** Одно событие окнам с признаком: кадр кодируется один раз, медленным клиентам уходит склеенный вариант (спека 6.6). */
  function sendMail(batch: MailBatch, syncOnly = false): void {
    const targets = host.clients().filter(client => isMailClient(client) && (syncOnly ? isSyncClient(client) : !isSyncClient(client)));
    if (targets.length === 0) { (syncOnly ? syncMailSent : legacyMailSent).set(batch, batch.version); return; }
    const built = buildMailEvent(batch);
    const requirement = Math.max(batch.structuralVersion, requiredStructures.get(workKey(batch.projectPath, batch.workId)) ?? 0);
    const event = fitMailEvent(syncOnly ? { ...built, requiredStructuralVersion: requirement } : built);
    const slow = new Set(targets.filter(client => client.writableLength() > MAIL_SLOW_CLIENT_BYTES).map(client => client.id));
    const fast = new Set(targets.filter(client => !slow.has(client.id)).map(client => client.id));
    const send = (data: RoomsMailEvent, to: ReadonlySet<string>): void => {
      const line = encodeLine({ event: 'rooms.mail', data });
      host.broadcast('rooms.mail', data, client => to.has(client.id), line);
      options.windowCounters?.mail(Buffer.byteLength(line));
    };
    if (fast.size > 0) send(event, fast);
    if (slow.size > 0) send(gluedMailEvent(event), slow);
    (syncOnly ? syncMailSent : legacyMailSent).set(batch, batch.version);
  }

  /** Новая структура уже доступна для pull; sync-путь не ждёт старых окон или ACK. */
  function releaseSyncMail(): void {
    if (sync === undefined) return;
    for (const [key, batch] of batches) {
      const required = Math.max(batch.structuralVersion, requiredStructures.get(workKey(batch.projectPath, batch.workId)) ?? 0);
      const version = sync.snapshot({ projectPath: batch.projectPath, workId: batch.workId })?.structuralSourceVersion;
      if (version === undefined || version < required || (syncMailSent.get(batch) ?? -1) >= batch.version) continue;
      try { sendMail(batch, true); retireMail(key, batch); } catch (error) { if (!(error instanceof WorkNotFoundError)) throw error; }
    }
  }

  /**
   * Рассылает пачку работы. Письма уходят окнам с признаком; после записи только писем работа ещё перечитывается и
   * `works.changed` идёт окнам без признака (спека 6.10) — `onChange` и полный проход при этом не нужны. У смешанной записи
   * карта и снимок ушли полным проходом: подписчики узнают о ней здесь, вслед за снимком.
   */
  function retireMail(key: string, batch: MailBatch): void {
    if ((legacyMailSent.get(batch) ?? -1) < batch.version || (syncMailSent.get(batch) ?? -1) < batch.version) return;
    if (batch.timer !== undefined) clearTimeout(batch.timer);
    batches.delete(key);
  }

  function flushMail(key: string, force = true): void {
    const batch = batches.get(key);
    if (batch === undefined) return;
    try {
      for (const mail of batch.notices.splice(0)) notify(mail);
      const refreshed = refreshEntry(batch);
      try {
        if ((legacyMailSent.get(batch) ?? -1) < batch.version) sendMail(batch);
        const required = Math.max(batch.structuralVersion, requiredStructures.get(key) ?? 0);
        const available = sync?.snapshot({ projectPath: batch.projectPath, workId: batch.workId })?.structuralSourceVersion;
        if ((syncMailSent.get(batch) ?? -1) < batch.version && (force || sync === undefined || available !== undefined && available >= required)) sendMail(batch, true);
      } catch (error) {
        if (!(error instanceof WorkNotFoundError)) throw error;
        legacyMailSent.set(batch, batch.version); syncMailSent.set(batch, batch.version);
      }
      if (refreshed) publish(lacksMail);
      retireMail(key, batch);
    } catch (error) {
      host.log.warn('письма: событие не ушло', { workId: batch.workId, error: String(error) });
      // Таймер уже выпустил пачку: следующее событие покажет разрыв и вызовет repair.
      if (force) { if (batch.timer !== undefined) clearTimeout(batch.timer); batches.delete(key); }
    }
  }

  /** Снимок со структурой ушёл: письма смешанных записей, которые он включает, идут вслед за ним (спека 6.5). */
  function releaseMail(): void {
    for (const [key, batch] of batches) {
      if (batch.structuralVersion === 0) continue;
      // Работы ещё нет в списке или в нём версия старее записи — снимка с её структурой пока не было, а проход впереди.
      // Версии у записи нет (чтение вклинилось между записями) — карта в снимке могла лечь до структурной записи, и событие
      // обогнало бы её (спека 6.5): пачка ждёт повторного чтения, которое `watchWorks` теперь просит само (спека 6.10), или
      // `MAIL_HOLD_MAX_MS`.
      const entry = entries.get(key);
      if (entry?.version === undefined || entry.version < batch.structuralVersion) continue;
      flushMail(key, false);
    }
  }

  /** Запись этого процесса с письмами в журнале (спека 6.2); остальные записи окну писем не дают. */
  function onWritten(event: MapWrittenEvent): void {
    if (stopped) return;
    const key = workKey(event.projectPath, event.workId);
    if (event.removed === true) {
      const gone = batches.get(key);
      if (gone?.timer !== undefined) clearTimeout(gone.timer);
      batches.delete(key);
      mapAhead.delete(key);
      requiredStructures.delete(key);
      mailLifetimes.delete(key);
      published.delete(key);
      mailKnown.delete(key);
      return;
    }
    const identity = workIdentity(event.projectPath, event.workId);
    if (event.incarnation !== undefined && identity?.incarnation !== event.incarnation) { scheduleRefresh(); return; }
    if (identity !== undefined) mailLifetime(event.projectPath, event.workId, identity.version, identity.incarnation);
    // Запись без признака `structural` (создание работы, замена карты) считается структурной, как у `watchWorks`.
    const structural = event.structural !== false;
    if (structural) { mapAhead.set(key, event.version); requiredStructures.set(key, Math.max(requiredStructures.get(key) ?? 0, event.version)); }
    else {
      const known = sync?.snapshot({ projectPath: event.projectPath, workId: event.workId })?.sourceVersion ?? entries.get(key)?.version;
      // Неизвестный промежуток мог менять структуру в другом процессе; mail progress её не доказывает.
      if (sync !== undefined && event.prevVersion !== undefined && (known === undefined || event.prevVersion > known)) requiredStructures.set(key, Math.max(requiredStructures.get(key) ?? 0, event.prevVersion));
      sync?.noteMailVersion({ projectPath: event.projectPath, workId: event.workId }, event.version, workIdentity(event.projectPath, event.workId)?.incarnation);
    }
    // Чужая запись перед этой: её письма ждут снимка с ней, а этой записи писем без журнала нет — пачка заводится раньше неё.
    const foreign = guardKnown(key, event.workId, () => trackKnown(key, event));
    if (foreign !== undefined) holdForeign(key, event.projectPath, event.workId, foreign);
    const { journal } = event;
    if (journal === undefined || journalIsEmpty(journal)) return;
    const mail: MailNotice = {
      projectPath: event.projectPath,
      workId: event.workId,
      version: event.version,
      prevVersion: event.prevVersion ?? event.version - 1,
      journal,
      foreign: false,
    };
    let batch = batches.get(key);
    if (batch === undefined) batches.set(key, (batch = startBatch(event.projectPath, event.workId, mail.prevVersion)));
    joinBatch(batch, { version: event.version, journal, structural });
    // Запись только писем — подписчикам сразу; смешанная ждёт снимка, в котором есть её структура.
    if (structural) batch.notices.push(mail);
    else {
      // Структурная запись без писем (статус, план) ещё не в записи сервиса: письма за ней ждут снимка с ней, как смешанная
      // пачка, иначе окно получило бы событие раньше снимка и увидело разрыв по версии.
      const ahead = pendingStructural(key);
      if (ahead !== undefined) batch.structuralVersion = Math.max(batch.structuralVersion, ahead);
      notify(mail);
    }
    armBatch(key, batch);
  }

  /** Таймер пачки: `mailBatchMs` на накопление, потом рассылка — пачку со структурой держит снимок, но не дольше `MAIL_HOLD_MAX_MS`. */
  function armBatch(key: string, batch: MailBatch): void {
    if (batch.timer !== undefined) return;
    batch.timer = setTimeout(() => {
      batch.timer = undefined;
      // Пачку со структурной записью выпускает `releaseMail` после публикации снимка, а не этот таймер, но ждёт она не дольше
      // `MAIL_HOLD_MAX_MS` от начала пачки: снимок может не выйти (проход упал, работу сняли, у записи нет версии).
      const rest = batch.structuralVersion === 0 ? 0 : MAIL_HOLD_MAX_MS - (Date.now() - batch.startedAt);
      if (rest <= 0) {
        flushMail(key);
        return;
      }
      batch.timer = setTimeout(() => {
        batch.timer = undefined;
        flushMail(key);
      }, rest);
    }, mailBatchMs);
  }

  /**
   * Разбор чужих записей не должен ронять ни запись писем, ни проход: база не ответила — работа забывается, и следующий проход
   * заведёт её заново по базе, без объявлений (окно получит снимок). Объявить письма дважды хуже, чем не объявить: числа и
   * письма к окну дойдут снимком.
   */
  function guardKnown<T>(key: string, workId: string, fn: () => T): T | undefined {
    try {
      return fn();
    } catch (error) {
      mailKnown.delete(key);
      host.log.warn('письма: чужая запись не разобрана', { workId, error: String(error) });
      return undefined;
    }
  }

  /**
   * Своя запись двигает то, что хост знает о работе (`mailKnown`). Версия, лёгшая между известной и `prevVersion` записи, —
   * чужая запись: её письма — новее известного номера, кроме писем самой записи; они и возвращаются. Нет известного состояния
   * (работу ещё не видел полный проход) — возвращать нечего: проход заведёт его по базе.
   */
  function trackKnown(key: string, event: MapWrittenEvent): { prevVersion: number; version: number; letters: Message[] } | undefined {
    const known = mailKnown.get(key);
    if (known === undefined) return undefined;
    const before = known.version;
    const prevVersion = event.prevVersion ?? event.version - 1;
    const own = event.journal?.added ?? [];
    let letters: Message[] = [];
    if (prevVersion > before) {
      const found = lettersAfter(event.projectPath, event.workId, known.seq);
      const ownIds = new Set(own.map((message) => message.id));
      letters = found.letters.filter((message) => !ownIds.has(message.id));
      known.seq = found.top;
    } else {
      for (const message of own) known.seq = Math.max(known.seq, seqOf(message.id, 'm-'));
    }
    known.version = Math.max(before, event.version);
    return letters.length === 0 ? undefined : { prevVersion: before, version: prevVersion, letters };
  }

  /**
   * Письма чужой записи в пачку работы: уведомление `foreign` для подписчиков хоста и письма в событие, комнаты с ними — с
   * `reread` (`foreignJournal`). Пачка ждёт снимка с версией не ниже `structuralVersion` (чужая запись могла менять карту), и
   * его публикация выпускает её тем же `releaseMail`, что и смешанную запись; потолок `MAIL_HOLD_MAX_MS` страхует, если снимок
   * не выйдет.
   */
  function holdForeign(
    key: string,
    projectPath: string,
    workId: string,
    write: { prevVersion: number; version: number; letters: Message[]; structuralVersion?: number },
  ): void {
    requiredStructures.set(key, Math.max(requiredStructures.get(key) ?? 0, write.structuralVersion ?? write.version));
    const journal = foreignJournal(write.letters);
    let batch = batches.get(key);
    if (batch === undefined) batches.set(key, (batch = startBatch(projectPath, workId, write.prevVersion)));
    joinForeign(batch, { prevVersion: write.prevVersion, version: write.version, structuralVersion: write.structuralVersion ?? write.version, journal });
    batch.notices.push({ projectPath, workId, version: write.version, prevVersion: write.prevVersion, journal, foreign: true });
    armBatch(key, batch);
  }

  /**
   * Чужие записи, которых проход ещё не назвал (спека 6.11): работа в списке на версии выше известной хосту — между ними легла
   * запись другого процесса. Работу, которой хост не знает, заводит первый проход: письма базы на этот момент — точка отсчёта,
   * объявлять их некому (окно получает снимок). Идёт в конце прохода, прямо перед публикацией снимка: пачка ждёт этого снимка.
   */
  function announceForeign(): void {
    if (stopped) return;
    for (const [key, work] of entries) {
      const version = work.version;
      if (version === undefined) continue;
      const { projectPath } = work;
      const workId = work.map.work.id;
      guardKnown(key, workId, () => {
        const known = mailKnown.get(key);
        if (known === undefined) {
          const seq = topLetterSeq(projectPath, workId);
          if (seq !== undefined) mailKnown.set(key, { version, seq });
          return;
        }
        // Версия не выше известной: список прочитан до своей записи, чужой записи за ним нет.
        if (version <= known.version) return;
        const { letters, top } = lettersAfter(projectPath, workId, known.seq);
        const prevVersion = known.version;
        known.version = version;
        known.seq = top;
        if (letters.length > 0) holdForeign(key, projectPath, workId, { prevVersion, version, letters });
      });
    }
    for (const key of mailKnown.keys()) if (!entries.has(key)) mailKnown.delete(key);
  }

  /**
   * Запись работы из прочитанного списка против записи, которую сервис уже держит: список, начатый до письма, приходит
   * после перечитывания записи под письмо (`refreshEntry`) и нёс бы работу прежней версии. Точная версия ниже держимой —
   * остаётся держимая; без точной версии (чтение вклинилось в запись) список берётся как есть, как и работа, которой
   * сервис ещё не знает. Версия работы только растёт: новая работа под прежним id получает версию по часам (`createWork`).
   */
  function newerOf(work: WorkEntry, current: WorkEntry | undefined): WorkEntry {
    if (work.incarnation !== current?.incarnation) return work;
    return work.version !== undefined && current?.version !== undefined && work.version < current.version ? current : work;
  }

  /** Источник перемен списка — `watchWorks` на всю базу, источник писем — `onMapWritten`; заводятся на `start`. */
  function ensureWatcher(): void {
    if (stopped || watcher !== undefined) return;
    watcher = watchWorks(
      (works, seq) => {
        // Разбор уже случился, даже если список ниже отбросим как устаревший.
        countParsed(works);
        // Чтение, начатое раньше уже принятого, может прийти позже свежего.
        if (seq < latestSeq) return;
        latestSeq = seq;
        // Список мог начаться до письма, которое хост уже перечитал под своей записью (`refreshEntry`): откатывать её нельзя.
        latest = works.map((work) => newerOf(work, entries.get(workKey(work.projectPath, work.map.work.id))));
        scheduleRefresh();
      },
      {
        debounceMs: WATCH_DEBOUNCE_MS,
        onError: (error) =>
          host.log.warn('наблюдение за работами: событие пропущено', { error: String(error) }),
      },
    );
    unsubscribeWritten = onMapWritten(onWritten);
  }

  function scheduleRefresh(): void {
    if (stopped) return;
    pendingAt ??= Date.now();
    if (refreshing !== undefined) { refreshAgain = true; return; }
    if (timer !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      void requestRefresh().catch(error => host.log.error('обновление списка работ не удалось', { error: String(error) }));
    }, Math.max(0, pendingAt + debounceMs - Date.now()));
  }

  /** Один проход и не более одного последующего: первая просьба задаёт непереносимый срок. */
  function requestRefresh(): Promise<void> {
    if (refreshing !== undefined) {
      pendingAt ??= Date.now();
      refreshAgain = true;
      return refreshing;
    }
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    pendingAt = undefined;
    refreshAgain = false;
    refreshing = refresh(latest).finally(() => {
      refreshing = undefined;
      if (refreshAgain && !stopped) scheduleRefresh();
    });
    return refreshing;
  }

  /** Счётчик окна: проход `refresh` считается и при сбое в `publish` или слушателе, и при раннем выходе из-за `stopped`. */
  async function refresh(works: readonly WorkEntry[]): Promise<void> {
    const startedAt = performance.now();
    try {
      if (stopped) return;
      await refreshPass(works);
    } finally {
      options.windowCounters?.refresh(performance.now() - startedAt);
    }
  }

  /** Личность почты меняется и при пересоздании чужим процессом без локального onWritten. */
  function mailLifetime(projectPath: string, workId: string, sourceVersion: number, incarnation: number) {
    const id = workKey(projectPath, workId), previous = mailLifetimes.get(id);
    if (previous?.incarnation === incarnation) return previous;
    const lifetime = Object.freeze({ incarnation });
    mailLifetimes.set(id, lifetime);
    if (previous !== undefined) {
      requiredStructures.set(id, sourceVersion);
      mapAhead.delete(id); published.delete(id); mailKnown.delete(id); windowParts.delete(id); leased.delete(id); readAlready.delete(id);
      const old = batches.get(id); if (old?.timer !== undefined) clearTimeout(old.timer);
      batches.delete(id);
    }
    return lifetime;
  }

  function mailAlive(key: WorksSyncWorkKey, sourceVersion: number, lifetime?: object): boolean {
    const current = mailLifetimes.get(workKey(key.projectPath, key.workId));
    if (stopped || current === undefined || current !== lifetime) return false;
    try {
      return withLetterSnapshot(key.projectPath, key.workId, () => { const identity = workIdentity(key.projectPath, key.workId); return identity !== undefined && identity.incarnation === current.incarnation && identity.version >= sourceVersion; });
    } catch { return false; }
  }

  /** Один согласованный read: ни raw viewMap, ни SQLite transaction не переживают await. */
  async function captureMailState(key: WorksSyncWorkKey): Promise<WorksMailCaptureResult> {
    const unavailable = (reason: 'retry' | 'busy' | 'not-found'): WorksMailCaptureResult => ({ kind: 'mail-unavailable', reason });
    if (sync === undefined || stopped) return unavailable('retry');
    const id = workKey(key.projectPath, key.workId);
    try {
      // Доказательство берётся после полной публикации, не из частично обновлённого rows cache.
      const committed = await sync.committedSnapshot(key);
      const captured = withLetterSnapshot(key.projectPath, key.workId, () => viewMap(key.projectPath, key.workId, map => {
        const identity = workIdentity(key.projectPath, key.workId), sourceVersion = identity?.version;
        if (sourceVersion === undefined) return null;
        const lifetime = mailLifetime(key.projectPath, key.workId, sourceVersion, identity!.incarnation);
        const cached = sync.snapshot(key), required = requiredStructures.get(id);
        const mail = captureWindowMail(map, storeLetterReader(key.projectPath, key.workId, { map }));
        const covered = required !== undefined && committed?.structuralSourceVersion !== undefined && committed.structuralSourceVersion >= required && cached?.sourceVersion === sourceVersion && sync.incarnation(key) === identity!.incarnation;
        // Только неизвестное покрытие требует собственного readMap для кооперативной проекции одной работы.
        return { sourceVersion, required, mail, covered, lifetime, map: covered ? undefined : structuredClone(map) };
      }));
      if (captured === null) return unavailable('not-found');
      if (captured.covered && captured.required !== undefined) return { kind: 'captured', key: { ...key }, sourceVersion: captured.sourceVersion, requiredStructuralVersion: captured.required, lifetime: captured.lifetime, mail: captured.mail.mail };
      if (sync.snapshot(key) === undefined) { scheduleRefresh(); return unavailable('retry'); }
      if (mailRepairs.has(id)) return unavailable('retry');
      const repair = (async () => {
        const map = await projectWindowMail(captured.map!, captured.mail);
        // Повторно проверяется внутри очереди публикаций: новая запись не подменяет закреплённую структуру.
        await sync.publish([{ projectPath: key.projectPath, map, version: captured.sourceVersion }], undefined, undefined, () => mailAlive(key, captured.sourceVersion, captured.lifetime), [{ key, incarnation: captured.lifetime.incarnation }]);
        if (mailAlive(key, captured.sourceVersion, captured.lifetime)) requiredStructures.set(id, Math.max(requiredStructures.get(id) ?? 0, captured.sourceVersion));
      })();
      mailRepairs.set(id, repair);
      try { await repair; } finally { if (mailRepairs.get(id) === repair) mailRepairs.delete(id); }
      return unavailable('retry');
    } catch (error) {
      if (error instanceof WorkNotFoundError) return unavailable('not-found');
      if (isDatabaseBusy(error) || error instanceof MapLockTimeoutError) return unavailable('busy');
      try { if (workVersion(key.projectPath, key.workId) === undefined) return unavailable('not-found'); } catch { return unavailable('busy'); }
      host.log.warn('почтовый снимок работы: повторное чтение', { projectPath: key.projectPath, workId: key.workId, error: String(error) });
      return unavailable('retry');
    }
  }

  function captureSync() {
    return captureWorks(work => {
      const key = { projectPath: work.projectPath, workId: work.map.work.id }, id = workKey(key.projectPath, key.workId);
      const lifetime = mailLifetime(work.projectPath, work.map.work.id, work.version, work.incarnation);
      const previous = sync!.snapshot(key);
      const unchanged = previous !== undefined && sync!.incarnation(key) === work.incarnation && previous.sourceVersion === work.version && previous.structuralSourceVersion !== undefined && previous.structuralSourceVersion >= (requiredStructures.get(id) ?? 0);
      return { work, lifetime, mail: unchanged ? undefined : captureWindowMail(work.map, storeLetterReader(work.projectPath, work.map.work.id, { map: work.map })) };
    });
  }

  async function refreshSync(captured: ReturnType<typeof captureSync>): Promise<void> {
    if (sync === undefined || stopped) return;
    const projected: WindowWorkEntry[] = [];
    const shown = captured.values.filter(({ work }) => work.map.work.flowTask === undefined);
    for (const { work, mail } of shown) {
      if (mail === undefined) continue;
      const map = await projectWindowMail(work.map, mail);
      projected.push({ projectPath: work.projectPath, map, version: work.version });
    }
    const current = () => !stopped && captured.isCurrent() && captured.values.every(({ work, lifetime }) => mailLifetimes.get(workKey(work.projectPath, work.map.work.id)) === lifetime);
    try {
      await sync.publish(projected, shown.map(({ work }) => ({ projectPath: work.projectPath, workId: work.map.work.id })), Object.fromEntries(branches), current, shown.map(({ work }) => ({ key: { projectPath: work.projectPath, workId: work.map.work.id }, incarnation: work.incarnation })));
    } catch (error) {
      if (!(error instanceof HostError) || error.code !== 'conflict') throw error;
      // Superseded lifecycle/catalogue/queued repair: bounded coherent reacquisition, never a hot loop.
      scheduleRefresh();
      return;
    }
    if (!current()) { scheduleRefresh(); return; }
    for (const { work, mail } of captured.values) if (mail !== undefined && work.version !== undefined) {
      const id = workKey(work.projectPath, work.map.work.id);
      requiredStructures.set(id, Math.max(requiredStructures.get(id) ?? 0, work.version));
    }
    releaseSyncMail();
  }

  async function refreshPass(listed: readonly WorkEntry[]): Promise<void> {
    if (stopped) return;
    const previous = buildSnapshot();

    // `listed` — уже полный список: `readWorks` каждый раз берёт всю таблицу `works`
    // (неизменённая работа — из кэша по версии), поэтому карту сервиса можно просто
    // заменить целиком, слитую по ключу `projectPath+workId`. Запись, что новее списка по версии, остаётся (`newerOf`).
    // Захват до git/живости/аренды: последующие обычные записи не отменяют согласованную V.
    const captured = sync === undefined ? undefined : captureSync();
    const works = captured === undefined ? listed.map((work) => newerOf(work, entries.get(workKey(work.projectPath, work.map.work.id)))) : captured.values.map(({ work }) => work);
    if (captured !== undefined) countParsed(works);
    const seenKeys = new Set<string>();
    entries.clear();
    for (const work of works) {
      const key = workKey(work.projectPath, work.map.work.id);
      entries.set(key, work);
      seenKeys.add(key);
    }
    for (const key of mailLifetimes.keys()) if (!seenKeys.has(key)) mailLifetimes.delete(key);

    const projects = new Set(works.map((work) => work.projectPath));
    await Promise.all(
      Array.from(projects).map(async (projectPath) => {
        branches.set(projectPath, await gitBranch(projectPath));
      }),
    );
    for (const projectPath of Array.from(branches.keys())) {
      if (!projects.has(projectPath)) branches.delete(projectPath);
    }

    await reconcileLiveness(works);
    await checkCorruption(seenKeys);
    for (const work of works) await leaseWork(work);

    // Без `await` до `publish`: пачка чужих писем выходит вслед за этим снимком (`releaseMail`).
    announceForeign();
    if (captured !== undefined) await refreshSync(captured);
    const snapshot = buildSnapshot();
    revision += 1;
    windowCache = null;
    legacyCache = null;
    publish();
    // Native-виду структура уже доступна независимо от размеров старого wire-снимка.
    for (const [key, batch] of batches) {
      const version = entries.get(key)?.version;
      if (version !== undefined && version >= batch.structuralVersion) for (const mail of batch.notices.splice(0)) notify(mail);
    }
    for (const listener of listeners) listener(snapshot, previous);
    for (const key of seenKeys) readAlready.add(key);
  }

  return {
    ...(sync === undefined ? {} : { sync }),
    async start() {
      ownLease = {
        pid: process.pid,
        startedAtProcess: await processStartedAt(process.pid),
        since: new Date().toISOString(),
      };

      // Источник заводится до первого чтения: запись между ними он заметит и пошлёт повторное.
      ensureWatcher();

      const initial = await readWorks();
      countParsed(initial);
      // Наблюдатель успел отдать своё чтение, пока шло это, — его и берём:
      // номер у начального чтения не спросить, а следующее событие всё равно
      // перечитает список.
      if (latestSeq === 0) latest = initial;
      await requestRefresh();
    },
    snapshot: buildSnapshot,
    windowSnapshot,
    mailSnapshot,
    remoteSnapshot,
    legacySnapshot,
    entry: (projectPath, workId) => entries.get(workKey(projectPath, workId)),
    firstReadDone: (projectPath, workId) => readAlready.has(workKey(projectPath, workId)),
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    onMail(listener) {
      mailListeners.add(listener);
      return () => mailListeners.delete(listener);
    },
    async stop() {
      if (stopped) return;
      stopped = true;
      sync?.stop();
      if (timer !== undefined) clearTimeout(timer);
      watcher?.close();
      watcher = undefined;
      unsubscribeWritten?.();
      unsubscribeWritten = undefined;
      for (const batch of batches.values()) if (batch.timer !== undefined) clearTimeout(batch.timer);
      batches.clear();
      mailKnown.clear();
      mailLifetimes.clear();

      const pid = process.pid;
      await Promise.all(
        Array.from(entries.values()).map((work) =>
          removeHostLease(work.projectPath, work.map.work.id, pid).catch((error: unknown) => {
            host.log.error('снятие аренды не удалось', {
              projectPath: work.projectPath,
              workId: work.map.work.id,
              error: String(error),
            });
          }),
        ),
      );
    },
  };
}
