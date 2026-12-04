import { randomUUID } from 'node:crypto';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import {
  LoggingMessageNotificationSchema,
  ProgressNotificationSchema,
  PromptListChangedNotificationSchema,
  ResourceListChangedNotificationSchema,
  ResourceUpdatedNotificationSchema,
  ToolListChangedNotificationSchema,
} from '@modelcontextprotocol/sdk/types.js';
import type { ProgressToken } from '@modelcontextprotocol/sdk/types.js';
import type { McpServerRecord } from '@parley/core';
import type { Log } from '../log.js';
import type { McpPool, McpPoolContext } from './pool.js';

export type McpCatalog = 'tools' | 'resources' | 'prompts';

/** Храним и текущую загрузку: параллельные запросы не повторяют обход страниц. */
export class CatalogCache<T> {
  private current: Promise<T[]> | undefined;

  get(load: () => Promise<T[]>): Promise<T[]> {
    if (this.current === undefined) {
      const pending = load().catch((cause) => {
        if (this.current === pending) this.clear();
        throw cause;
      });
      this.current = pending;
    }
    return this.current;
  }

  clear(): void {
    this.current = undefined;
  }
}

export interface McpProgressEvent {
  serverId: string;
  callId: string;
  progress: number;
  total?: number;
  message?: string;
}

export interface McpResourceUpdateEvent {
  serverId: string;
  uri: string;
}

export interface McpResourceSubscription {
  /** Забирает последнее изменение с момента подписки или предыдущего чтения. */
  takeUpdate(): McpResourceUpdateEvent | undefined;
  unsubscribe(): Promise<void>;
}

type Listener<T> = (event: T) => void;

interface Subscriber {
  sessionId: string;
  notify: Listener<McpResourceUpdateEvent>;
  unsubscribe: () => Promise<void>;
}

interface ResourceWatch {
  subscribers: Set<Subscriber>;
  ready: Promise<unknown>;
  stopping?: Promise<void>;
}

/** Наблюдатель окна не должен ронять вызов или мешать соседнему подписчику. */
function deliver<T>(listener: Listener<T>, event: T): void {
  try {
    void Promise.resolve(listener(event)).catch(() => {});
  } catch {
    // Исключение обработчика не относится к соединению MCP.
  }
}

/** Обработчики и подписки принадлежат одному живому MCP-соединению. */
export class McpNotifications {
  private readonly progress = new Map<
    ProgressToken, { callId: string; listener: Listener<McpProgressEvent> }
  >();
  private readonly resources = new Map<string, ResourceWatch>();
  private closed = false;

  constructor(
    private readonly client: Client,
    private readonly serverId: string,
    invalidate: (catalog: McpCatalog) => void,
    log?: Log,
  ) {
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => invalidate('tools'));
    client.setNotificationHandler(ResourceListChangedNotificationSchema, () => invalidate('resources'));
    client.setNotificationHandler(PromptListChangedNotificationSchema, () => invalidate('prompts'));
    client.setNotificationHandler(LoggingMessageNotificationSchema, ({ params: { level } }) => {
      // data и logger целиком под контролем сервера и могут содержать секреты.
      const severity = level === 'emergency' || level === 'alert' || level === 'critical' || level === 'error'
        ? 'error'
        : level === 'warning' ? 'warn' : 'info';
      log?.[severity]('MCP server notification', { serverId, mcpLevel: level });
    });
    client.setNotificationHandler(ProgressNotificationSchema, ({ params }) => {
      const { progressToken, progress, total, message } = params;
      const observer = this.progress.get(progressToken);
      if (observer === undefined) return;
      deliver(observer.listener, {
        serverId,
        callId: observer.callId,
        progress,
        ...(total === undefined ? {} : { total }),
        ...(message === undefined ? {} : { message }),
      });
    });
    client.setNotificationHandler(ResourceUpdatedNotificationSchema, ({ params: { uri } }) => {
      const watch = this.resources.get(uri);
      if (watch === undefined) return;
      for (const subscriber of watch.subscribers) {
        subscriber.notify({ serverId, uri });
      }
    });
  }

  async withProgress<T>(
    callId: string,
    listener: Listener<McpProgressEvent> | undefined,
    send: (progressToken?: string) => Promise<T>,
  ): Promise<T> {
    if (listener === undefined) return send();
    // SDK удаляет onprogress при получении ответа, даже если уведомление из того же чанка
    // ещё ждёт своей микрозадачи. Держим свой токен до завершения Promise запроса.
    const token = randomUUID();
    this.progress.set(token, { callId, listener });
    try {
      return await send(token);
    } finally {
      this.progress.delete(token);
    }
  }

  async subscribe(
    sessionId: string,
    uri: string,
    onUpdated?: Listener<McpResourceUpdateEvent>,
  ): Promise<McpResourceSubscription | undefined> {
    if (this.closed || this.client.getServerCapabilities()?.resources?.subscribe !== true) {
      return undefined;
    }
    const existing = this.resources.get(uri);
    if (existing?.stopping !== undefined) {
      await existing.stopping;
      return this.subscribe(sessionId, uri, onUpdated);
    }
    const watch: ResourceWatch = existing ?? {
      subscribers: new Set(),
      ready: this.client.subscribeResource({ uri }),
    };
    this.resources.set(uri, watch);

    let update: McpResourceUpdateEvent | undefined;
    const subscriber: Subscriber = {
      sessionId,
      notify: (event) => {
        update = event;
        if (onUpdated !== undefined) deliver(onUpdated, { ...event });
      },
      unsubscribe: async () => {
        update = undefined;
        if (!watch.subscribers.delete(subscriber) || watch.subscribers.size > 0) return;
        // Следующий подписчик ждёт отписки, чтобы запросы для одного URI не обогнали друг друга.
        watch.stopping = watch.ready
          .then(async () => {
            if (!this.closed) await this.client.unsubscribeResource({ uri });
          }, () => {})
          .finally(() => {
            this.resources.delete(uri);
          });
        await watch.stopping;
      },
    };
    watch.subscribers.add(subscriber);
    try {
      await watch.ready;
    } catch (cause) {
      if (this.resources.get(uri) === watch && watch.stopping === undefined) {
        this.resources.delete(uri);
      }
      throw cause;
    }
    return {
      takeUpdate: () => {
        const latest = update;
        update = undefined;
        return latest;
      },
      unsubscribe: subscriber.unsubscribe,
    };
  }

  async closeSession(sessionId: string): Promise<void> {
    const pending: Promise<void>[] = [];
    for (const watch of this.resources.values()) {
      for (const subscriber of watch.subscribers) {
        if (subscriber.sessionId === sessionId) pending.push(subscriber.unsubscribe());
      }
    }
    await Promise.allSettled(pending);
  }

  close(): void {
    this.closed = true;
    this.progress.clear();
    for (const watch of this.resources.values()) watch.subscribers.clear();
    this.resources.clear();
  }
}

/** Явная подписка на текущем соединении пула. После переподключения нужна новая подписка. */
export async function subscribeResource(
  pool: McpPool,
  record: McpServerRecord,
  ctx: McpPoolContext,
  uri: string,
  onUpdated?: Listener<McpResourceUpdateEvent>,
): Promise<McpResourceSubscription | undefined> {
  return pool.withConnection(record, ctx, (connection) =>
    connection.notifications.subscribe(ctx.sessionId, uri, onUpdated),
  );
}
