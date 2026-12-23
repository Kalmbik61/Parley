// packages/desktop/src/main/browser/frame-docs.ts
/**
 * Документы дочерних фреймов одного гостя (спека 2026-12-23-browser-annotate-frames-design.md, 3.2): сеансы CDP фреймов
 * других процессов и общий список фреймов из `Page.getFrameTree` всех сеансов. Живёт внутри инспектора: он отдаёт сюда
 * события отладчика и шлёт команды.
 *
 * Сеансы ведутся деревом: пропал сеанс — забыты вложенные в него, а команды, ждущие ответа из них, отклоняются (Electron
 * команду в пропавший сеанс сам не завершает — спайк 2026-12-23, вопрос 1).
 */
import { AGENT_LIMITS } from '@parley/protocol';

/** Документ дочернего фрейма гостя. */
export interface FrameDoc {
  /** Сеанс CDP документа; `null` — сеанс самой страницы. Свой сеанс бывает и у фрейма из процесса страницы (её сайт внутри чужого фрейма). */
  session: string | null;
  frameId: string;
  /** Загрузчик документа (`Frame.loaderId` из `Page.getFrameTree`): у нового документа он другой. */
  loaderId: string;
  /** Сеанс, в чьём документе стоит элемент-владелец (`<iframe>`). */
  ownerSession: string | null;
  /** Адрес документа фрейма, как его знает CDP сейчас. */
  url: string;
}

/** Только фреймы других процессов, без остановки на старте. `Target.*` в `CDP_ALLOWED` не входят. */
const AUTO_ATTACH = { autoAttach: true, waitForDebuggerOnStart: false, flatten: true, filter: [{ type: 'iframe' }, { exclude: true }] };

/** События отладчика — поля, которые здесь читаются. */
interface FrameEvent {
  sessionId?: string;
  targetInfo?: { type?: string };
  frame?: { parentId?: string };
}

interface FrameTree {
  frame?: { id?: string; parentId?: string; loaderId?: string; url?: string };
  childFrames?: FrameTree[];
}

interface Session {
  /** Сеанс, объявивший этот; `null` — страницы. */
  parent: string | null;
  /** `Target.setAutoAttach` и `Page.enable` отработали. */
  ready: Promise<unknown>;
  /** Отказы ждущих команд. */
  pending: Set<(error: Error) => void>;
}

export interface FrameDocs {
  /** Дочерние фреймы сейчас, в порядке дерева. Не бросает. */
  list(): Promise<FrameDoc[]>;
  /** Команда в сеанс: отклоняется, когда сеанс пропал; неизвестный сеанс — отказ без вызова `run`. */
  inSession<T>(session: string | null, run: () => Promise<T>): Promise<T>;
  /** `Target.attachedToTarget`, `Target.detachedFromTarget` и `Page.frame*`; `session` — откуда пришло. */
  event(method: string, params: unknown, session: string | null): void;
  /** Отладчик отцепился или подключился заново. */
  reset(): void;
  onChange(listener: () => void): () => void;
  /** Гость уничтожен. */
  dispose(): void;
}

export function createFrameDocs(deps: {
  /** Команда CDP в сеанс (`null` — страницы) с общим сроком. */
  send(method: string, params: Record<string, unknown>, session: string | null): Promise<unknown>;
  /** Гостевые документы под стражем: его `Target.setAutoAttach` не заменяем и его сеансы не ведём. */
  isProtected(): boolean;
}): FrameDocs {
  const sessions = new Map<string, Session>();
  const pagePending = new Set<(error: Error) => void>();
  const listeners = new Set<() => void>();
  /**
   * Последнее удачное дерево сеанса (`null` — страницы): его отдаёт сеанс, молчащий дольше срока команды. Запись — эпоха
   * кэша: стирание убирает её целиком, и ответ на запрос, ушедший раньше, пишет уже мимо кэша.
   */
  const lastTrees = new Map<string | null, { tree?: FrameTree | undefined }>();
  let autoAttach: Promise<unknown> | null = null;

  const gone = (): Error => new Error('The frame session is gone.');

  function changed(): void {
    for (const listener of listeners) {
      try {
        listener();
      } catch (error) {
        console.warn('[parley] frames listener failed', error);
      }
    }
  }

  function drop(id: string): void {
    const session = sessions.get(id);
    if (session === undefined) return;
    sessions.delete(id);
    lastTrees.delete(id);
    for (const reject of session.pending) reject(gone());
    // О вложенных событий может не быть: при перезагрузке страницы приходит только верхний (спайк, вопрос 7).
    for (const [child, record] of sessions) if (record.parent === id) drop(child);
  }

  function forget(): void {
    for (const id of sessions.keys()) drop(id);
    for (const reject of pagePending) reject(gone());
    pagePending.clear();
    lastTrees.delete(null);
  }

  function inSession<T>(id: string | null, run: () => Promise<T>): Promise<T> {
    const pending = id === null ? pagePending : sessions.get(id)?.pending;
    if (pending === undefined) return Promise.reject(new Error(`unknown frame session: ${id}`));
    return new Promise<T>((resolve, reject) => {
      pending.add(reject);
      run().then(
        (result) => {
          pending.delete(reject);
          resolve(result);
        },
        (error: unknown) => {
          pending.delete(reject);
          if (id !== null && String(error).includes('Session with given id not found')) drop(id);
          reject(error instanceof Error ? error : new Error(String(error)));
        },
      );
    });
  }

  const command = (id: string | null, method: string, params: Record<string, unknown>): Promise<unknown> =>
    inSession(id, () => deps.send(method, params, id));

  function add(id: string, parent: string | null): void {
    const session: Session = { parent, ready: Promise.resolve(), pending: new Set() };
    sessions.set(id, session);
    session.ready = Promise.all([
      command(id, 'Target.setAutoAttach', AUTO_ATTACH).catch(() => {}),
      command(id, 'Page.enable', {}).catch(() => {}),
    ]);
  }

  async function list(): Promise<FrameDoc[]> {
    if (!deps.isProtected()) {
      autoAttach ??= command(null, 'Target.setAutoAttach', AUTO_ATTACH).catch(() => {});
      await autoAttach;
      // Вложенный сеанс объявляется до ответа родителя. Проходов — не больше глубины: страница не заставит ждать вечно.
      for (let level = 0; level < AGENT_LIMITS.frameDepth; level += 1) await Promise.all([...sessions.values()].map((session) => session.ready));
    }
    const ids = [null, ...sessions.keys()];
    const trees = await Promise.all(
      ids.map((id) => {
        // До запроса: стирание, пока идёт ответ, оставит эту запись вне кэша.
        const cache = lastTrees.get(id) ?? {};
        lastTrees.set(id, cache);
        return command(id, 'Page.getFrameTree', {}).then(
          (result) => (cache.tree = (result as { frameTree?: FrameTree }).frameTree),
          // Молчание застывшего фрейма — не его пропажа; прочий отказ — дерева нет: прежний `loaderId` выдал бы чужой мир
          // за свой. Текст срока — из `command` инспектора.
          (error: unknown) => {
            if (!String(error).includes('CDP command timed out')) lastTrees.delete(id);
            return lastTrees.get(id)?.tree;
          },
        );
      }),
    );
    const main = trees[0]?.frame?.id;
    if (main === undefined) return [];

    type Node = Omit<FrameDoc, 'ownerSession'> & { parentId: string | undefined };
    const nodes = new Map<string, Node>();
    const collect = (tree: FrameTree, parentId: string | undefined, session: string | null): void => {
      const { id: frameId, loaderId, url } = tree.frame ?? {};
      if (frameId === undefined || loaderId === undefined) return;
      nodes.set(frameId, { frameId, parentId, loaderId, url: url ?? '', session });
      for (const child of tree.childFrames ?? []) collect(child, frameId, session);
    };
    trees.forEach((tree, index) => {
      const id = ids[index] ?? null;
      // Сеанс мог пропасть, пока шли ответы.
      if (tree !== undefined && (id === null || sessions.has(id))) collect(tree, tree.frame?.parentId, id);
    });

    // Общего порядка соседей из разных процессов CDP не даёт: сперва фреймы сеанса родителя, затем отдельные — по подключению.
    const children = new Map<string, Node[]>();
    for (const node of nodes.values()) {
      if (node.parentId === undefined) continue;
      const siblings = children.get(node.parentId);
      if (siblings === undefined) children.set(node.parentId, [node]);
      else siblings.push(node);
    }
    const docs: FrameDoc[] = [];
    const visit = (parentId: string, ownerSession: string | null, level: number): void => {
      if (level > AGENT_LIMITS.frameDepth) return;
      for (const { session, frameId, loaderId, url } of children.get(parentId) ?? []) {
        if (docs.length >= AGENT_LIMITS.frames) return;
        docs.push({ session, frameId, loaderId, ownerSession, url });
        visit(frameId, session, level + 1);
      }
    };
    visit(main, null, 1);
    return docs;
  }

  return {
    list,
    inSession,
    event(method, params, from) {
      // Чужой сеанс: вторая сессия самой страницы (`openSession`) или фрейм под стражем.
      if (from !== null && !sessions.has(from)) return;
      const data = (params ?? {}) as FrameEvent;
      if (method === 'Target.attachedToTarget') {
        if (data.targetInfo?.type !== 'iframe' || data.sessionId === undefined || deps.isProtected()) return;
        add(data.sessionId, from);
      } else if (method === 'Target.detachedFromTarget') {
        if (data.sessionId === undefined || !sessions.has(data.sessionId)) return;
        drop(data.sessionId);
      } else if (method === 'Page.frameNavigated') {
        if (data.frame === undefined) return;
        // Новый документ главного кадра: прежних фреймов и их сеансов больше нет.
        if (from === null && data.frame.parentId === undefined) {
          forget();
          return;
        }
      } else if (method !== 'Page.frameDetached') {
        return;
      }
      // Фреймы сеанса сменились: прежнее дерево молчанием уже не оправдать.
      lastTrees.delete(from);
      changed();
    },
    reset() {
      forget();
      autoAttach = null;
      changed();
    },
    onChange(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    dispose() {
      listeners.clear();
      forget();
    },
  };
}
