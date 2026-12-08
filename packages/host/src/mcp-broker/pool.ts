import type { ChildProcess } from 'node:child_process';
import { resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import type { McpServerRecord } from '@parley/core';
import type { Log } from '../log.js';
import { McpConnection } from './connection.js';
import type { McpConnectionValues } from './connection.js';

/**
 * Пул MCP-подключений (план 2026-12-04, §4.3, задача T2.2): ключ `(serverId, scope-key)`,
 * ленивое подключение при первом `acquire`, закрытие по простою и по закрытию сессии,
 * переподключение после падения и статус `failing` после серии падений.
 *
 * Значения `env`/`headers` записи пул не разбирает: они приходят от внедрённой `resolveValues`
 * (её даёт T1.3; в тестах — фейк) одной картой, которая по виду транспорта ложится в `env`
 * (stdio) или в `headers` (HTTP/SSE). Рабочий каталог stdio-процесса — `cwd` контекста
 * (папка сессии), а не папка хоста.
 *
 * Вызовами инструментов ведает T2.3: для падения ему отдаётся обёртка `McpLease.invoke` —
 * живой вызов получает ошибку `server <id> exited (code …): <хвост stderr>`, а следующий
 * `acquire` переподключается.
 */

/** Простой, после которого пул закрывает неиспользуемое соединение (настраивается). */
export const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60 * 1000;

/** Сколько падений за окно включает серверу статус `failing`. */
export const DEFAULT_CRASH_LIMIT = 3;

/** Окно подсчёта падений для статуса `failing`. */
export const DEFAULT_CRASH_WINDOW_MS = 5 * 60 * 1000;

/** Контекст вызывающей сессии: id сессии, корень проекта и рабочий каталог процессов сервера. */
export interface McpPoolContext {
  sessionId: string;
  projectDir: string;
  /** Каталог stdio-процесса: папка сессии (worktree, если он есть). */
  cwd: string;
}

/** Состояния соединения, о которых узнаёт окно (§4.3, события статуса). */
export type McpPoolStatus = 'connecting' | 'ready' | 'idle-closed' | 'crashed' | 'failing';

/** Событие статуса пула: `reason` — код выхода при падении или причина `failing`. */
export interface McpPoolStatusEvent {
  serverId: string;
  scopeKey: string;
  status: McpPoolStatus;
  /** Момент по внедрённым часам пула. */
  at: number;
  reason?: string;
}

/**
 * Раскрытие значений `env`/`headers` записи (реализацию даёт T1.3): одна карта, пул кладёт её
 * в `env` для stdio и в `headers` для HTTP/SSE — у транспорта бывает только одно из двух.
 */
export type McpValuesResolver = (record: McpServerRecord) => Promise<Record<string, string>>;

export interface McpPoolOptions {
  resolveValues: McpValuesResolver;
  /** OAuth-провайдер для записей с `auth: 'oauth'` и транспортом HTTP/SSE; без него такой сервер отвечает `auth-required`. */
  authProvider?: (record: McpServerRecord) => OAuthClientProvider;
  /** Журнал хоста для уведомлений внешних серверов. */
  log?: Log;
  /** Простой до закрытия соединения, мс (по умолчанию 10 мин). */
  idleTimeoutMs?: number;
  /** Падений в окне до статуса `failing` (по умолчанию 3). */
  crashLimit?: number;
  /** Окно подсчёта падений, мс (по умолчанию 5 мин). */
  crashWindowMs?: number;
  /** Часы для окна падений и событий статуса; по умолчанию `Date.now`. */
  now?: () => number;
  /** Слушатель событий статуса (окно); можно добавить и позже через `onStatus`. */
  onStatus?: (event: McpPoolStatusEvent) => void;
}

/** Род ошибки пула: падение, отказ из-за `failing`, закрытие пулом. */
export type McpPoolErrorKind = 'crashed' | 'failing' | 'closed';

export interface McpPoolErrorDetails {
  scopeKey: string;
  /** Код выхода процесса при падении; `null` — неизвестен (HTTP/SSE, signal, молчаливая смерть). */
  exitCode: number | null;
  /** Хвост последних 2 КБ stderr упавшего процесса (§4.3), пустая строка иначе. */
  stderrTail: string;
  cause?: unknown;
}

/**
 * Ошибка пула. `crashed` — сообщение строго вида `server <id> exited (code …): <хвост stderr>`
 * (§4.3): по нему и по полям T2.3 строит ответ агенту.
 */
export class McpPoolError extends Error {
  readonly kind: McpPoolErrorKind;
  readonly serverId: string;
  readonly scopeKey: string;
  readonly exitCode: number | null;
  readonly stderrTail: string;

  constructor(
    kind: McpPoolErrorKind,
    serverId: string,
    message: string,
    details: McpPoolErrorDetails,
  ) {
    const cause = details.cause === undefined ? {} : { cause: details.cause };
    super(message, cause);
    this.name = 'McpPoolError';
    this.kind = kind;
    this.serverId = serverId;
    this.scopeKey = details.scopeKey;
    this.exitCode = details.exitCode;
    this.stderrTail = details.stderrTail;
  }
}

/** Арендованное соединение: живой вызов через `invoke`, освобождение — `release`. */
export interface McpLease {
  readonly serverId: string;
  readonly scopeKey: string;
  readonly connection: McpConnection;
  /**
   * Выполняет `fn` на подключении. Если соединение падает во время вызова, `fn` отклоняется
   * ошибкой `crashed` с кодом выхода и хвостом stderr — этот механизм и нужен T2.3.
   */
  invoke<T>(fn: (connection: McpConnection) => Promise<T>): Promise<T>;
  /** Освобождает аренду; повторный вызов безопасен. С последней аренды запускает таймер простоя. */
  release(): void;
}

type EntryState = 'connecting' | 'ready' | 'gone';

interface PoolEntry {
  key: string;
  serverId: string;
  scopeKey: string;
  scope: McpServerRecord['scope'];
  samplingEnabled: boolean;
  transport: McpServerRecord['transport'];
  auth: McpServerRecord['auth'];
  state: EntryState;
  rootPaths: readonly string[];
  ready: Promise<void>;
  connection: McpConnection | null;
  /** Активные арены; пока больше нуля, таймер простоя не вооружён. */
  leases: number;
  /** Сессии, бравшие это соединение: `closeSession` закрывает записи без живых сессий. */
  sessions: Set<string>;
  idleTimer: ReturnType<typeof setTimeout> | undefined;
  /** Код/сигнал выхода stdio-процесса; ловится с события `exit` ребёнка (SDK его теряет). */
  exitInfo: { code: number | null; signal: NodeJS.Signals | null } | null;
  /**
   * Счётчик ошибок транспорта (`client.onerror`): не-JSON строки в stdout, ошибки отдельных
   * сообщений. Соединение при этом живо — на падения (состояние, статусы) не влияет.
   */
  transportErrors: number;
  /** Причина гибели записи: `crashed` или `closed`; пока `null`, соединение живо. */
  error: McpPoolError | null;
  errorWaiters: Array<(error: McpPoolError) => void>;
}

function poolKey(serverId: string, scopeKey: string): string {
  // 0x00 не встречается ни в id сессий, ни в путях — разделитель однозначен.
  return `${serverId}\u0000${scopeKey}`;
}

/** Формат кода выхода в сообщение `server <id> exited (…)` (§4.3). */
function exitLabel(entry: PoolEntry, record: McpServerRecord): string {
  if (record.transport.kind !== 'stdio') {
    return 'connection closed';
  }
  const info = entry.exitInfo;
  if (info === null) {
    return 'code unknown';
  }
  if (info.code !== null) {
    return `code ${info.code}`;
  }
  return `signal ${info.signal ?? 'unknown'}`;
}

/**
 * Пул живых подключений брокера. Расчёток на конкурентные потоки нет: хост однопоточный,
 * все переходы состояния идут в одном цикле событий.
 */
export class McpPool {
  private readonly entries = new Map<string, PoolEntry>();
  private readonly crashTimes = new Map<string, number[]>();
  private readonly failingReasons = new Map<string, string>();
  private readonly statusListeners: Array<(event: McpPoolStatusEvent) => void> = [];
  private readonly resolveValues: McpValuesResolver;
  private readonly authProvider: ((record: McpServerRecord) => OAuthClientProvider) | undefined;
  private readonly log: Log | undefined;
  private readonly idleTimeoutMs: number;
  private readonly crashLimit: number;
  private readonly crashWindowMs: number;
  private readonly now: () => number;

  constructor(options: McpPoolOptions) {
    this.resolveValues = options.resolveValues;
    this.authProvider = options.authProvider;
    this.log = options.log;
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.crashLimit = options.crashLimit ?? DEFAULT_CRASH_LIMIT;
    this.crashWindowMs = options.crashWindowMs ?? DEFAULT_CRASH_WINDOW_MS;
    this.now = options.now ?? ((): number => Date.now());
    if (options.onStatus !== undefined) {
      this.statusListeners.push(options.onStatus);
    }
  }

  /** Подписка на события статуса; возвращает функцию отписки. */
  onStatus(listener: (event: McpPoolStatusEvent) => void): () => void {
    this.statusListeners.push(listener);
    return () => {
      const index = this.statusListeners.indexOf(listener);
      if (index >= 0) {
        this.statusListeners.splice(index, 1);
      }
    };
  }

  /** Причина отказа для сервера в статусе `failing`; `undefined`, если сервер не помечен. */
  failingReason(serverId: string): string | undefined {
    return this.failingReasons.get(serverId);
  }

  /** scope-ключ записи: id сессии, путь проекта или `*` (§4.3). */
  scopeKeyFor(record: McpServerRecord, ctx: McpPoolContext): string {
    switch (record.scope) {
      case 'session':
        return ctx.sessionId;
      case 'project':
        return ctx.projectDir;
      case 'shared':
        return '*';
    }
  }

  /**
   * Ленивое подключение по ключу `(serverId, scope-key)`. Одновременные `acquire` одного ключа
   * ждут одно соединение. Отклоняется, если сервер в статусе `failing` (до `resetStatus`),
   * или если не удалось подключиться (ошибка от `McpConnection.connect`; запись при этом
   * удаляется, следующий `acquire` повторит попытку).
   */
  async acquire(record: McpServerRecord, ctx: McpPoolContext): Promise<McpLease> {
    const scopeKey = this.scopeKeyFor(record, ctx);
    const failure = this.failingReasons.get(record.id);
    if (failure !== undefined) {
      throw new McpPoolError('failing', record.id, `server ${record.id} is failing: ${failure}`, {
        scopeKey,
        exitCode: null,
        stderrTail: '',
      });
    }
    const key = poolKey(record.id, scopeKey);
    let entry = this.entries.get(key);
    const samplingEnabled = record.sampling !== 'off';
    if (entry !== undefined && (entry.samplingEnabled !== samplingEnabled ||
        (samplingEnabled && (entry.auth !== record.auth || !isDeepStrictEqual(entry.transport, record.transport))))) {
      // Возможности согласуются заново. Старый транспорт не получает разрешения новой записи.
      void this.dispose(entry).catch(() => {});
      entry = undefined;
    }
    if (entry === undefined) {
      // Запись попадает в карту синхронно: второй acquire того же ключа в этом же тике
      // присоединяется к нему, а не запускает второй процесс.
      entry = this.createEntry(record, ctx, key, scopeKey);
      this.entries.set(key, entry);
    }
    entry.sessions.add(ctx.sessionId);
    if (entry.idleTimer !== undefined) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
    entry.leases += 1;
    let released = false;
    const held = entry;
    try {
      await held.ready;
    } catch (cause) {
      held.leases -= 1;
      throw cause;
    }
    const connection = held.connection;
    if (connection === null) {
      // `ready` резолвится только с живым подключением; это защита от рассинхронизации.
      held.leases -= 1;
      throw new Error(`MCP server "${held.serverId}" pool invariant: ready without connection`);
    }
    return {
      serverId: held.serverId,
      scopeKey: held.scopeKey,
      connection,
      invoke: <T>(fn: (connection: McpConnection) => Promise<T>): Promise<T> =>
        this.invoke(held, fn),
      release: (): void => {
        if (released) {
          return;
        }
        released = true;
        held.leases -= 1;
        if (held.leases === 0 && held.state === 'ready') {
          this.armIdleTimer(held);
        }
      },
    };
  }

  /** `acquire` + `invoke` + `release`: точечный вызов на пуловом соединении (удобно для T2.3). */
  async withConnection<T>(
    record: McpServerRecord,
    ctx: McpPoolContext,
    fn: (connection: McpConnection) => Promise<T>,
  ): Promise<T> {
    const lease = await this.acquire(record, ctx);
    try {
      return await lease.invoke(fn);
    } finally {
      lease.release();
    }
  }

  /** Обновляет корни живых соединений одной сессии, не трогая общие соединения и cwd их процессов. */
  updateSessionCwd(ctx: McpPoolContext): void {
    const cwd = resolve(ctx.cwd);
    for (const entry of this.entries.values()) {
      if (entry.scope !== 'session' || entry.scopeKey !== ctx.sessionId || entry.rootPaths[0] === cwd) {
        continue;
      }
      entry.rootPaths = [cwd, resolve(ctx.projectDir)];
      if (entry.connection !== null) this.notifyRootsChanged(entry.connection);
    }
  }

  /**
   * Закрылись соединения сессии: записи её scope (`session`) закрываются всегда, записи
   * `'project'`/`'shared'` — если сессия была последней, кто их держал (§4.3: «сессия
   * закрылась — её клиенты закрываются»).
   */
  async closeSession(sessionId: string): Promise<void> {
    const disposals: Promise<void>[] = [];
    for (const entry of this.entries.values()) {
      if (!entry.sessions.has(sessionId)) {
        continue;
      }
      entry.sessions.delete(sessionId);
      if (entry.scopeKey === sessionId || entry.sessions.size === 0) {
        disposals.push(this.dispose(entry));
      } else if (entry.connection !== null) {
        disposals.push(entry.connection.notifications.closeSession(sessionId));
      }
    }
    await Promise.all(disposals);
  }

  /** Сброс статуса `failing` (повторная проверка в настройках) и закрытие живых соединений сервера. */
  async resetStatus(serverId: string): Promise<void> {
    this.failingReasons.delete(serverId);
    this.crashTimes.delete(serverId);
    const disposals: Promise<void>[] = [];
    for (const entry of this.entries.values()) {
      if (entry.serverId === serverId) {
        disposals.push(this.dispose(entry));
      }
    }
    await Promise.all(disposals);
  }

  /** Закрытие всех соединений пула (остановка хоста); статусы падений тоже сбрасываются. */
  async close(): Promise<void> {
    const disposals: Promise<void>[] = [];
    for (const entry of this.entries.values()) {
      disposals.push(this.dispose(entry));
    }
    await Promise.all(disposals);
    this.entries.clear();
    this.crashTimes.clear();
    this.failingReasons.clear();
  }

  private createEntry(
    record: McpServerRecord,
    ctx: McpPoolContext,
    key: string,
    scopeKey: string,
  ): PoolEntry {
    const entry: PoolEntry = {
      key,
      serverId: record.id,
      scopeKey,
      scope: record.scope,
      samplingEnabled: record.sampling !== 'off',
      transport: record.transport,
      auth: record.auth,
      state: 'connecting',
      // Корни относятся ко всему соединению: project видит только проект, shared может
      // обслуживать разные проекты и не получает путей вовсе. Worktree виден только в session.
      rootPaths: record.scope === 'session' ? [resolve(ctx.cwd), resolve(ctx.projectDir)]
        : record.scope === 'project' ? [resolve(ctx.projectDir)] : [],
      ready: Promise.resolve(),
      connection: null,
      leases: 0,
      sessions: new Set<string>(),
      idleTimer: undefined,
      exitInfo: null,
      transportErrors: 0,
      error: null,
      errorWaiters: [],
    };
    entry.ready = this.connect(entry, record, ctx);
    return entry;
  }

  private async connect(
    entry: PoolEntry,
    record: McpServerRecord,
    ctx: McpPoolContext,
  ): Promise<void> {
    this.emitStatus('connecting', entry);
    let connection: McpConnection;
    let initialRootPaths: readonly string[];
    try {
      const values = await this.resolveValues(record);
      const connValues: McpConnectionValues =
        record.transport.kind === 'stdio'
          ? // §4.3: cwd stdio — папка сессии из контекста, env записи поверх минимального окружения.
            { env: values, cwd: ctx.cwd }
          : {
              headers: values,
              ...(record.auth === 'oauth' && this.authProvider !== undefined
                ? { authProvider: this.authProvider(record) } : {}),
            };
      initialRootPaths = entry.rootPaths;
      connection = await McpConnection.connect(record, {
        ...connValues,
        rootPaths: () => entry.rootPaths,
        canElicit: () => record.scope === 'session' && entry.state === 'ready' && entry.errorWaiters.length === 1,
      }, this.log);
    } catch (cause) {
      // Упавшее подключение — не падение сервера: падения считаем только по живым соединениям.
      if (entry.state === 'connecting') {
        entry.state = 'gone';
      }
      this.forget(entry);
      throw cause;
    }
    if (entry.state !== 'connecting') {
      // Запись закрыли (closeSession/close), пока мы подключались: такое соединение не держим.
      await connection.close();
      throw new McpPoolError(
        'closed',
        entry.serverId,
        `server ${entry.serverId} was closed while connecting`,
        {
          scopeKey: entry.scopeKey,
          exitCode: null,
          stderrTail: '',
        },
      );
    }
    entry.connection = connection;
    entry.state = 'ready';
    this.watchConnection(entry, record, connection);
    if (entry.rootPaths !== initialRootPaths) this.notifyRootsChanged(connection);
    this.emitStatus('ready', entry);
  }

  private notifyRootsChanged(connection: McpConnection): void {
    void connection.client.sendRootsListChanged().catch(() => {
      this.log?.warn('could not notify MCP server of changed roots', { serverId: connection.serverId });
    });
  }

  /**
   * Подписка на гибель соединения: падение — это только `client.onclose`, который SDK зовёт,
   * когда транспорт действительно закрылся (процесс вышел, сокет HTTP/SSE оборвался). `Client`
   * в SDK 1.30.0 поле `onclose` не использует, оно свободно для наблюдателя.
   *
   * `client.onerror` падением не считается: StdioClientTransport зовёт его на каждую строку
   * stdout, которая не разбирается как JSON-RPC (`processReadBuffer` ловит ошибку и продолжает
   * читать дальше), а Protocol — на ошибки отдельных сообщений. Сервер, печатающий в stdout
   * баннер или лог, жив и здоров, поэтому на `onerror` растём только счётчик шума (без значений,
   * чтобы в журнал не попали секреты из строки), а состояние и статус не меняются.
   *
   * Код выхода SDK теряет (`_process.on('close', _code => …)`), а он нужен сообщению §4.3,
   * поэтому пул сам слушает `exit` дочернего процесса, который транспорт держит в `_process`.
   * `exit` наступает раньше `close`, так что к моменту обработки падения код уже известен.
   */
  private watchConnection(
    entry: PoolEntry,
    record: McpServerRecord,
    connection: McpConnection,
  ): void {
    connection.client.onclose = (): void => {
      this.onConnectionLost(entry, record);
    };
    // Шум в stdout — не падение: соединение живо, инкрементируем только счётчик.
    connection.client.onerror = (): void => {
      entry.transportErrors += 1;
    };
    const transport = connection.client.transport;
    if (transport === undefined) {
      return;
    }
    const child = (transport as unknown as { _process?: ChildProcess })._process;
    if (child !== undefined) {
      child.once('exit', (code: number | null, signal: NodeJS.Signals | null) => {
        if (entry.exitInfo === null) {
          entry.exitInfo = { code, signal };
        }
      });
    }
  }

  private onConnectionLost(entry: PoolEntry, record: McpServerRecord): void {
    // Считаем падением только гибель живого соединения: закрытые пулом записи (`gone`
    // через dispose) приходят сюда же, но новым статусом не становятся.
    if (entry.state !== 'ready') {
      return;
    }
    entry.state = 'gone';
    // Хвост уже вычищен соединением от значений секретов записи (`McpConnection.scrub`).
    const tail = entry.connection?.stderrTail() ?? '';
    const message = `server ${entry.serverId} exited (${exitLabel(entry, record)})${tail === '' ? '' : `: ${tail}`}`;
    entry.error = new McpPoolError('crashed', entry.serverId, message, {
      scopeKey: entry.scopeKey,
      exitCode: entry.exitInfo?.code ?? null,
      stderrTail: tail,
    });
    this.forget(entry);
    this.wakeErrorWaiters(entry);
    this.emitStatus('crashed', entry, message);
    this.countCrash(entry);
    // Добираем остатки соединения (для stdio процесс уже мёртв, для HTTP/SSE закрываем транспорт).
    void entry.connection?.close().catch(() => {});
  }

  /** Окно падений (§4.3): 3 падения за 5 минут — сервер в `failing`, до `resetStatus`. */
  private countCrash(entry: PoolEntry): void {
    const at = this.now();
    const recent = (this.crashTimes.get(entry.serverId) ?? []).filter(
      (time) => at - time < this.crashWindowMs,
    );
    recent.push(at);
    this.crashTimes.set(entry.serverId, recent);
    if (recent.length >= this.crashLimit && !this.failingReasons.has(entry.serverId)) {
      const minutes = this.crashWindowMs / 60000;
      const reason = `crashed ${recent.length} times within ${minutes} min`;
      this.failingReasons.set(entry.serverId, reason);
      this.emitStatus('failing', entry, reason);
    }
  }

  /** Намеренное закрытие записи: простой, закрытие сессии, reset, остановка пула. */
  private async dispose(entry: PoolEntry): Promise<void> {
    if (entry.state === 'gone') {
      return;
    }
    entry.state = 'gone';
    this.forget(entry);
    entry.error = new McpPoolError(
      'closed',
      entry.serverId,
      `server ${entry.serverId} connection was closed by the pool`,
      { scopeKey: entry.scopeKey, exitCode: null, stderrTail: '' },
    );
    this.wakeErrorWaiters(entry);
    // Ждём окончания подключения: процесс надо убить даже если он ещё не запустился.
    await entry.ready.catch(() => {});
    const connection = entry.connection;
    if (connection !== null) {
      await connection.close();
    }
    this.emitStatus('idle-closed', entry);
  }

  private async invoke<T>(
    entry: PoolEntry,
    fn: (connection: McpConnection) => Promise<T>,
  ): Promise<T> {
    const error = entry.error;
    if (error !== null) {
      // Соединение уже погибло/закрыто: новый вызов на этой аренде не едет, следующий acquire — живой.
      throw error;
    }
    const connection = entry.connection;
    if (connection === null) {
      throw new McpPoolError(
        'closed',
        entry.serverId,
        `server ${entry.serverId} is not connected`,
        {
          scopeKey: entry.scopeKey,
          exitCode: null,
          stderrTail: '',
        },
      );
    }
    let rejectGuard: (error: McpPoolError) => void = () => {};
    const guard = new Promise<never>((_resolve, reject) => {
      rejectGuard = reject;
    });
    // Push синхронно до первого await: падение не просочится между проверкой error и гонкой.
    entry.errorWaiters.push(rejectGuard);
    try {
      return await Promise.race([fn(connection), guard]);
    } catch (cause) {
      const crashError = entry.error;
      if (crashError !== null) {
        // §4.3: текущий вызов получает ошибку падения, а не «Connection closed» из SDK.
        throw crashError;
      }
      throw cause;
    } finally {
      // Иначе на долгоживущем соединении копировались бы отработанные reject-еры.
      const index = entry.errorWaiters.indexOf(rejectGuard);
      if (index >= 0) {
        entry.errorWaiters.splice(index, 1);
      }
    }
  }

  private armIdleTimer(entry: PoolEntry): void {
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = undefined;
      void this.dispose(entry);
    }, this.idleTimeoutMs);
  }

  private forget(entry: PoolEntry): void {
    if (entry.idleTimer !== undefined) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
    if (this.entries.get(entry.key) === entry) {
      this.entries.delete(entry.key);
    }
  }

  private wakeErrorWaiters(entry: PoolEntry): void {
    const error = entry.error;
    if (error === null) {
      return;
    }
    for (const reject of entry.errorWaiters.splice(0, entry.errorWaiters.length)) {
      reject(error);
    }
  }

  private emitStatus(status: McpPoolStatus, entry: PoolEntry, reason?: string): void {
    const event: McpPoolStatusEvent = {
      serverId: entry.serverId,
      scopeKey: entry.scopeKey,
      status,
      at: this.now(),
    };
    if (reason !== undefined) {
      event.reason = reason;
    }
    for (const listener of [...this.statusListeners]) {
      try {
        listener(event);
      } catch {
        // Слушатель окна не должен ронять пул.
      }
    }
  }
}
