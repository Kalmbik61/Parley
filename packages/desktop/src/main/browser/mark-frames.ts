// packages/desktop/src/main/browser/mark-frames.ts
/**
 * Метки во фреймах гостя (спека 2026-12-23-browser-annotate-frames-design.md, 3.4, 3.5): записи документов дочерних
 * фреймов со скриптом меток, их взвод со сроком, ожидание метки, подтверждение срока, перерисовка и счёт; рамка фрейма во
 * вьюпорте страницы, адрес его документа и данные элемента метки (3.6, 3.7). Метки главного кадра и фреймов сводит в одну
 * `annotate.ts`, там же доли фрейма переводятся в доли страницы.
 *
 * Режим гостя включён от первого `start` до `cancel` или коммита нового документа главного кадра. Каждый `start` и каждое
 * выключение начинают новый круг ожидания: ответы на ожидания прежнего круга ничего не значат, а всё, что проснулось
 * после ожидания в чужом круге, не шлёт ни `pick`, ни `hold`. Записи документов живут и при выключенном режиме: их метки
 * перерисовываются.
 *
 * Номер документа хранит сам скрипт (спека 3.5): сеанс, `frameId`, `loaderId` и `executionContextId` — только адрес, по
 * которому до него доходят вызовы. Ответ `{ kind: 'gone' }` (чужой мир или мир без скрипта) — то же, что отклонённый вызов.
 *
 * Пока режим включён, сигнал `onFrames`, отклонённое и истёкшее ожидание заводят проход (спека 3.9): свежий список, новым
 * документам — мир, скрипт и взвод; отклонившие вызов, которых нет в списке, забыты. При выключенном режиме запись, чей
 * вызов отклонён, забывается; при включённом — после отказов подряд (`FAIL_PASSES`), и до следующего `start` заново не
 * заводится.
 */
import type { WebContents } from 'electron';
import type { AnnotationPin, Rect } from '../../shared/browser-types.js';
import { headerUrl } from '../../shared/context-markdown.js';
import { PICK_LIMITS } from './design-mode.js';
import { nodeInfo, withTimeout, type ElementInfo } from './element-info.js';
import type { FrameDoc } from './frame-docs.js';
import { isRecord, readRect } from './guest-data.js';
import type { Inspector } from './inspector.js';
import { MARK_CALL_FN, MARK_INSTALL_FN } from './page-fns.js';

/** Изолированный мир скрипта меток в документе фрейма: страница фрейма его переменных не видит. */
const WORLD_NAME = 'parley-mark';
/** Пауза перед проходом: сигналы CDP приходят пачкой, а отклоняющий всё документ не должен крутить проходы без остановки. */
export const PASS_MS = 50;
/** Сколько восстановлений подряд, без успешного ответа между ними, заводят отказы одного документа. */
const FAIL_PASSES = 3;

export type MarkInspector = Pick<Inspector, 'send' | 'sendAwait' | 'frames' | 'onFrames'>;

/** Ответ `Runtime.callFunctionOn` с `returnByValue`. */
interface CallAnswer {
  result?: { value?: unknown };
  exceptionDetails?: unknown;
}

/** Что о принятой метке фрейма знает только CDP. */
export interface FrameMarkDetails {
  /** Рамка фрейма во вьюпорте страницы, CSS-пиксели; `null` — узнать не вышло. */
  rect: Rect | null;
  /** Адрес документа фрейма без query и hash; пусто — фрейма в списке нет. */
  url: string;
  info: ElementInfo;
}

interface Doc {
  /** Номер документа: в ключе метки `f<n>a…`, заново не выдаётся; его же хранит скрипт. */
  n: number;
  session: string | null;
  frameId: string;
  loaderId: string;
  contextId: number;
  /** Номер ожидания: ответ на `pick`, после которого ушли `pick` или `hold`, не значит ничего. */
  wait: number;
  /** Круг, в котором ушёл `pick`; `null` — документ на `hold` или ещё не взведён. */
  pickedIn: number | null;
  /** Круг, в котором документ получил положенное (`pick`, пока main ждёт, иначе `hold`); `null` — проход взведёт. */
  armedIn: number | null;
  /** Номер привязки записи: ответ на служебный вызов, отправленный до последней, ничего не значит. */
  bound: number;
  /** Вызов в мир отклонён: проход привяжет фрейм заново. */
  stale: boolean;
  /** Восстановления после отказа подряд, без успешного ответа между ними. */
  fails: number;
}

interface Guest {
  id: number;
  docs: Map<number, Doc>;
  lastDoc: number;
  /** Номер круга ожидания: растёт на каждом `start` и на выключении. */
  round: number;
  /** Документ, чья метка принята в этом круге: `hold` ему не уходит. `null` — такого нет или это главный кадр. */
  winner: number | null;
  /** По фрейму — хвост его работ этого круга: они идут по одной. Новый круг прежних не ждёт. */
  busy: Map<string, Promise<void>>;
  /** Номера документов, чьи записи забыты по отказам: до следующего `start` заново не заводятся. */
  dropped: Set<number>;
  /** Таймер подтверждений; есть, пока режим включён. */
  confirm: ReturnType<typeof setInterval> | null;
  /** Отписка от `onFrames`; есть, пока режим включён. */
  unlisten: (() => void) | null;
  /** Назначенный проход. */
  pass: ReturnType<typeof setTimeout> | null;
  /** Кому отдать ответ фрейма; `null` — main метку не ждёт. */
  waiter: ((doc: number, raw: unknown) => void) | null;
}

/** Скрипта с номером записи в мире нет (`MARK_CALL_FN`). */
const isGone = (value: unknown): boolean => isRecord(value) && value.kind === 'gone';

const until = (): number => Date.now() + PICK_LIMITS.leaseMs;

export function createMarkFrames(inspector: MarkInspector): {
  /** Включить режим (если выключен) и ждать метку: документы фреймов взведены, `answer` получит ответ фрейма. */
  start(contents: WebContents, answer: (doc: number, raw: unknown) => void): void;
  /** Main больше не ждёт метку. С `winner` (`null` — главный кадр) остальным документам уходит `hold`. */
  stopWaiting(id: number, winner?: number | null): void;
  /** Выключить режим без вызовов в документы. */
  off(id: number): void;
  /** Выключить режим и снять перехватчики во всех записанных документах. */
  cancel(id: number): Promise<void>;
  unhover(id: number): void;
  /** Перед снимком: `unhover` во все записанные документы; true — живая метка есть хоть в одном. */
  marked(id: number): Promise<boolean>;
  /** Рамка, адрес и данные элемента принятой метки документа `doc`; `key` — ключ скрипта, `null` — у рамки области. */
  describe(id: number, doc: number, key: string | null): Promise<FrameMarkDetails>;
  /** Перерисовать метки фреймов: по документу — его пункты списка, ответ скрипта на них и рамка фрейма (`null` — нет). */
  sync(id: number, pins: readonly AnnotationPin[]): Promise<Array<{ pins: AnnotationPin[]; raw: unknown; rect: Rect | null }>>;
} {
  const guests = new Map<number, Guest>();

  const docsOf = (id: number): Doc[] => [...(guests.get(id)?.docs.values() ?? [])];

  /** Служебный вызов скрипта: отказ, `gone` и молчание дольше `scriptMs` — `undefined`. */
  function call(id: number, doc: Doc, op: string, arg?: unknown): Promise<unknown> {
    const { bound } = doc;
    const sent = inspector
      .send<CallAnswer>(
        id,
        'Runtime.callFunctionOn',
        { functionDeclaration: MARK_CALL_FN, executionContextId: doc.contextId, arguments: [{ value: op }, { value: arg }, { value: doc.n }], returnByValue: true },
        doc.session,
      )
      .catch(() => null);
    // `null` — отказ; молчание (`{}`) документ не губит: застывший фрейм может ожить.
    return withTimeout<CallAnswer | null>(sent, PICK_LIMITS.scriptMs, {}).then((answer) => {
      const value = answer?.result?.value;
      // Пока ждали, запись привязали заново: вызов был до восстановления, повторно его не считать. Адрес при этом может
      // остаться прежним (тот же мир).
      const current = doc.bound === bound;
      if (answer === null || isGone(value)) {
        if (current) lost(id, doc);
        return undefined;
      }
      if (current && answer.result !== undefined) doc.fails = 0;
      return value;
    });
  }

  function schedule(guest: Guest): void {
    if (guest.confirm === null) return;
    guest.pass ??= setTimeout(() => {
      guest.pass = null;
      void arm(guest);
    }, PASS_MS);
  }

  /** Не метка и не Esc: режим остаётся, проход взведёт документ заново. */
  function rearm(guest: Guest, doc: Doc): void {
    doc.armedIn = null;
    schedule(guest);
  }

  /** Вызов в мир документа отклонён: при включённом режиме фрейм привязывается заново (не больше `FAIL_PASSES` раз подряд), иначе запись забыта. Отказы, пока восстановление уже назначено, — тот же отказ. */
  function lost(id: number, doc: Doc): void {
    const guest = guests.get(id);
    if (guest === undefined || guest.docs.get(doc.n) !== doc) return;
    if (guest.confirm !== null && (doc.stale || (doc.fails += 1) <= FAIL_PASSES)) {
      doc.stale = true;
      rearm(guest, doc);
      return;
    }
    guest.docs.delete(doc.n);
    guest.dropped.add(doc.n);
  }

  function hold(guest: Guest, doc: Doc): void {
    // С победителя `hold` снял бы временный номер.
    if (doc.n === guest.winner) return;
    doc.wait += 1;
    doc.pickedIn = null;
    // Пока main ждёт метку, `hold` снимает лишь временный номер или держит срок: `pick` за проходом.
    if (guest.waiter === null) doc.armedIn = guest.round;
    void call(guest.id, doc, 'hold', until());
  }

  function pick(guest: Guest, doc: Doc): void {
    const wait = (doc.wait += 1);
    const round = guest.round;
    doc.pickedIn = round;
    doc.armedIn = round;
    void inspector
      .sendAwait<CallAnswer>(
        guest.id,
        { functionDeclaration: MARK_CALL_FN, executionContextId: doc.contextId, arguments: [{ value: 'pick' }, { value: until() }, { value: doc.n }], awaitPromise: true, returnByValue: true },
        doc.session,
      )
      .then(
        ({ result, exceptionDetails }) => {
          if (guest.docs.get(doc.n) !== doc) return;
          const raw = result?.value;
          if (isGone(raw)) {
            if (guest.round === round && doc.wait === wait) lost(guest.id, doc);
            return;
          }
          doc.fails = 0;
          // Не метка и не Esc: скрипт бросил исключение — повтор бросил бы снова.
          if (exceptionDetails !== undefined) return;
          if (isRecord(raw) && raw.kind === 'expired') {
            if (guest.round === round && doc.wait === wait) rearm(guest, doc);
            return;
          }
          if (guest.round !== round) {
            // Метка прежнего круга наружу не идёт. Пока `pick` этого круга не ушёл, `hold` снимает временный номер; ушёл —
            // новое ожидание не трогать (ответ на него может быть уже в пути): номер снимет `sync` или следующий `hold`.
            // Выключенный режим ничего не взводит.
            if (isRecord(raw) && guest.confirm !== null && doc.pickedIn !== guest.round) hold(guest, doc);
            return;
          }
          if (doc.wait !== wait) return;
          if (guest.waiter !== null) guest.waiter(doc.n, raw);
          // Поздняя метка: `hold` снимает с документа временный номер.
          else if (raw !== null) hold(guest, doc);
        },
        // Отклонённое ожидание (документ или сеанс пропал) — тоже не Esc.
        () => {
          if (guest.round === round && doc.wait === wait) lost(guest.id, doc);
        },
      );
  }

  /**
   * Привязка: мир фрейма из списка и скрипт в нём. Какой там документ, отвечает номер скрипта, а не список. Запись
   * появляется только после ответа установки, поэтому взводящие команды не уходят в мир без скрипта.
   */
  async function bind(guest: Guest, round: number, { session, frameId, loaderId }: FrameDoc): Promise<Doc | null> {
    const world = await inspector
      .send<{ executionContextId?: unknown }>(guest.id, 'Page.createIsolatedWorld', { frameId, worldName: WORLD_NAME }, session)
      .catch(() => null);
    const contextId = world?.executionContextId;
    if (guest.round !== round || typeof contextId !== 'number') return null;
    const proposed = (guest.lastDoc += 1);
    const answer = await inspector
      .send<CallAnswer>(guest.id, 'Runtime.callFunctionOn', { functionDeclaration: MARK_INSTALL_FN, executionContextId: contextId, arguments: [{ value: proposed }], returnByValue: true }, session)
      .catch(() => null);
    if (guest.round !== round || answer === null) return null;
    if (answer.exceptionDetails !== undefined) {
      console.warn('[parley] annotate: the mark script failed in a frame');
      return null;
    }
    const n = answer.result?.value;
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > guest.lastDoc) return null;
    const known = guest.docs.get(n);
    // Тот же документ: новые только адрес и номер привязки, ожидание, взвод и счёт отказов не трогать.
    if (known !== undefined) return known.frameId === frameId ? Object.assign(known, { session, loaderId, contextId, stale: false, bound: known.bound + 1 }) : null;
    if (guest.dropped.has(n)) return null;
    let fails = 0;
    for (const old of guest.docs.values()) {
      if (old.frameId !== frameId) continue;
      // Отказы идут за фреймом того же загрузчика: мир, теряющий скрипт, иначе крутил бы проходы без конца.
      if (old.loaderId === loaderId) fails = old.fails;
      guest.docs.delete(old.n);
    }
    const doc: Doc = { n, session, frameId, loaderId, contextId, wait: 0, pickedIn: null, armedIn: null, bound: 0, stale: false, fails };
    guest.docs.set(n, doc);
    return doc;
  }

  /** Работа над фреймом встаёт в хвост прежней: две привязки разом снимали бы записи друг друга. */
  function armFrame(guest: Guest, round: number, frame: FrameDoc): void {
    const work = async (): Promise<void> => {
      if (guest.round !== round) return;
      // Список — подсказка: фрейм по прежнему адресу обходится без CDP, всё прочее — привязка.
      const known = [...guest.docs.values()].find((item) => item.session === frame.session && item.frameId === frame.frameId && item.loaderId === frame.loaderId);
      const doc = known === undefined || known.stale ? await bind(guest, round, frame) : known;
      if (doc === null) return;
      if (guest.round !== round || guest.docs.get(doc.n) !== doc || doc.armedIn === round) return;
      // Метку уже приняли, пока документ привязывался, — он встаёт на `hold`.
      if (guest.waiter === null) hold(guest, doc);
      else pick(guest, doc);
    };
    const tail = guest.busy.get(frame.frameId) ?? Promise.resolve();
    // Цепочка не отклоняется: иначе фрейм больше не взвёлся бы до конца круга.
    guest.busy.set(frame.frameId, tail.then(work).catch((error: unknown) => console.warn('[parley] annotate: frame work failed', error)));
  }

  /** Проход: свежий список, записи пропавших документов забыты, документы из списка взведены, если ещё нет. */
  async function arm(guest: Guest): Promise<void> {
    const round = guest.round;
    // Забываются только записи старше списка: заведённой, пока он шёл, в нём может не быть.
    const recorded = [...guest.docs.values()];
    const frames = await inspector.frames(guest.id);
    if (guest.round !== round) return;
    // Одного списка мало: неполный или от застывшего фрейма отнял бы у живого документа ожидание. Забывается запись, чей
    // вызов уже отклонён; сменился ли документ на прежнем адресе, ответит привязка.
    for (const doc of recorded) if (doc.stale && !frames.some((frame) => frame.session === doc.session && frame.frameId === doc.frameId)) guest.docs.delete(doc.n);
    for (const frame of frames) armFrame(guest, round, frame);
  }

  /**
   * Рамка содержимого `<iframe>` фрейма во вьюпорте страницы (спека фреймов 3.6). В сеансе страницы `DOM.getBoxModel` уже
   * считает от него; в сеансе другого процесса — от угла корневого фрейма этого сеанса, и его рамка прибавляется.
   */
  async function frameRect(id: number, frames: readonly FrameDoc[], frame: FrameDoc | undefined): Promise<Rect | null> {
    if (frame === undefined) return null;
    const { frameId, ownerSession } = frame;
    const owner = await inspector.send<{ backendNodeId?: number }>(id, 'DOM.getFrameOwner', { frameId }, ownerSession);
    const { model } = await inspector.send<{ model: { content: number[] } }>(id, 'DOM.getBoxModel', { backendNodeId: owner.backendNodeId }, ownerSession);
    const xs = model.content.filter((_, index) => index % 2 === 0);
    const ys = model.content.filter((_, index) => index % 2 === 1);
    const x = Math.min(...xs);
    const y = Math.min(...ys);
    const rect = readRect({ x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y });
    if (rect === null || ownerSession === null) return rect;
    const root = frames.find((item) => item.session === ownerSession && item.ownerSession !== ownerSession);
    const origin = await frameRect(id, frames, root);
    return origin === null ? null : { ...rect, x: rect.x + origin.x, y: rect.y + origin.y };
  }

  /** Роль, имя и React элемента метки: узел отдаёт сам скрипт (`target(key)`), а не точка (спека фреймов 3.7). */
  async function elementOf(guest: Guest, doc: Doc, key: string): Promise<ElementInfo> {
    const { session, contextId } = doc;
    const round = guest.round;
    const live = (): boolean => guest.round === round && guest.docs.get(doc.n) === doc;
    // Прямой `send`, а не `call`: узел нужен ссылкой, и ответ не узел запись не губит.
    const { result } = await inspector.send<{ result?: { objectId?: unknown; subtype?: unknown } }>(
      guest.id,
      'Runtime.callFunctionOn',
      { functionDeclaration: MARK_CALL_FN, executionContextId: contextId, arguments: [{ value: 'target' }, { value: key }, { value: doc.n }], returnByValue: false },
      session,
    );
    const objectId = result?.objectId;
    if (typeof objectId !== 'string') return {};
    try {
      // Не узел — и `{ kind: 'gone' }` чужого мира тоже приходит объектом.
      if (result?.subtype !== 'node' || !live()) return {};
      const { node } = await inspector.send<{ node?: { backendNodeId?: unknown } }>(guest.id, 'DOM.describeNode', { objectId }, session);
      if (typeof node?.backendNodeId !== 'number' || !live()) return {};
      return await nodeInfo(inspector, guest.id, node.backendNodeId, session);
    } finally {
      // Без `await`: молчащее освобождение не должно отнимать уже прочитанное по сроку `infoMs`.
      void inspector.send(guest.id, 'Runtime.releaseObject', { objectId }, session).catch(() => undefined);
    }
  }

  function off(id: number): void {
    const guest = guests.get(id);
    if (guest === undefined) return;
    guest.round += 1;
    guest.busy.clear();
    guest.winner = null;
    guest.waiter = null;
    if (guest.confirm !== null) clearInterval(guest.confirm);
    guest.confirm = null;
    if (guest.pass !== null) clearTimeout(guest.pass);
    guest.pass = null;
    guest.unlisten?.();
    guest.unlisten = null;
  }

  function guestOf(contents: WebContents): Guest {
    const known = guests.get(contents.id);
    if (known !== undefined) return known;
    const guest: Guest = { id: contents.id, docs: new Map(), lastDoc: 0, round: 0, winner: null, busy: new Map(), dropped: new Set(), confirm: null, unlisten: null, pass: null, waiter: null };
    guests.set(guest.id, guest);
    // По коммиту, а не по началу перехода: скачивание и отменённый переход документ не меняют, и режим остаётся.
    contents.on('did-navigate', () => {
      off(guest.id);
      guest.docs.clear();
    });
    contents.on('render-process-gone', () => {
      off(guest.id);
      guest.docs.clear();
    });
    contents.once('destroyed', () => {
      off(guest.id);
      guest.docs.clear();
      guests.delete(guest.id);
    });
    return guest;
  }

  return {
    start(contents, answer) {
      const guest = guestOf(contents);
      guest.round += 1;
      guest.busy.clear();
      guest.winner = null;
      guest.dropped.clear();
      guest.waiter = answer;
      guest.confirm ??= setInterval(() => {
        for (const doc of guest.docs.values()) {
          // `hold` ждущему или держащему метку снял бы временный номер. Запись победителя могла быть заведена заново.
          if (doc.pickedIn !== null || doc.n === guest.winner) void call(guest.id, doc, 'renew', until());
          else hold(guest, doc);
        }
      }, PICK_LIMITS.leaseMs / 3);
      // До списка: первый `frames` подключает сеансы фреймов, и они объявляются сигналом.
      guest.unlisten ??= inspector.onFrames(guest.id, () => schedule(guest));
      void arm(guest);
    },
    stopWaiting(id, winner) {
      const guest = guests.get(id);
      if (guest === undefined) return;
      guest.waiter = null;
      if (winner === undefined) return;
      guest.winner = winner;
      for (const doc of guest.docs.values()) hold(guest, doc);
    },
    off,
    async cancel(id) {
      off(id);
      await Promise.all(docsOf(id).map((doc) => call(id, doc, 'cancel')));
    },
    unhover(id) {
      for (const doc of docsOf(id)) void call(id, doc, 'unhover');
    },
    async marked(id) {
      // Оба вызова разом: зависший документ держит не дольше `scriptMs`, и его метки не считаются.
      const counts = await Promise.all(docsOf(id).map(async (doc) => (await Promise.all([call(id, doc, 'unhover'), call(id, doc, 'count')]))[1]));
      return counts.some((count) => typeof count === 'number' && count >= 1);
    },
    async describe(id, n, key) {
      const guest = guests.get(id);
      const doc = guest?.docs.get(n);
      if (guest === undefined || doc === undefined) return { rect: null, url: '', info: {} };
      const round = guest.round;
      let url = '';
      const place = async (): Promise<Rect | null> => {
        const frames = await inspector.frames(id);
        // По `frameId`: после перезагрузки того же фрейма элемент-владелец на месте, и адрес, как правило, тот же.
        const frame = frames.find((item) => item.frameId === doc.frameId);
        if (guest.round !== round || frame === undefined) return null;
        url = headerUrl(frame.url);
        return frameRect(id, frames, frame);
      };
      const [rect, info] = await Promise.all([
        withTimeout(place(), PICK_LIMITS.scriptMs, null),
        key === null ? {} : withTimeout(elementOf(guest, doc, key), PICK_LIMITS.infoMs, {}),
      ]);
      return { rect, url, info };
    },
    sync(id, pins) {
      let listed: Promise<FrameDoc[]> | undefined;
      // Свой список получает каждый документ, и пустой тоже: иначе снятая метка осталась бы нарисованной во фрейме.
      return Promise.all(
        docsOf(id).map(async (doc) => {
          const prefix = `f${doc.n}`;
          const own = pins.filter((pin) => pin.key.startsWith(`${prefix}a`));
          const drawn = call(id, doc, 'sync', own.map(({ n, key }) => ({ n, key: key.slice(prefix.length) })));
          // Рамка нужна только перевести свои метки; список фреймов — один на перерисовку.
          const placed =
            own.length === 0
              ? null
              : withTimeout(
                  (listed ??= inspector.frames(id)).then((frames) => frameRect(id, frames, frames.find((item) => item.frameId === doc.frameId))),
                  PICK_LIMITS.scriptMs,
                  null,
                );
          const [raw, rect] = await Promise.all([drawn, placed]);
          return { pins: own, raw, rect };
        }),
      );
    },
  };
}
