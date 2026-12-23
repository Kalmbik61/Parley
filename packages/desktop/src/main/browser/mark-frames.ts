// packages/desktop/src/main/browser/mark-frames.ts
/**
 * Метки во фреймах гостя (спека 2026-12-23-browser-annotate-frames-design.md, 3.4, 3.5): записи документов дочерних
 * фреймов со скриптом меток, их взвод со сроком, ожидание метки, подтверждение срока и перерисовка. Метки главного кадра
 * и фреймов сводит в одну `annotate.ts`.
 *
 * Режим гостя включён от первого `start` до `cancel` или коммита нового документа главного кадра. Каждый `start` и каждое
 * выключение начинают новый круг ожидания: ответы на ожидания прежнего круга ничего не значат, а всё, что проснулось
 * после ожидания в чужом круге, не шлёт ни `pick`, ни `hold`. Записи документов живут и при выключенном режиме: их метки
 * перерисовываются.
 */
import type { WebContents } from 'electron';
import type { AnnotationPin } from '../../shared/browser-types.js';
import { PICK_LIMITS } from './design-mode.js';
import { withTimeout } from './element-info.js';
import type { FrameDoc } from './frame-docs.js';
import { isRecord } from './guest-data.js';
import type { Inspector } from './inspector.js';
import { MARK_CALL_FN, MARK_INSTALL_FN } from './page-fns.js';

/** Изолированный мир скрипта меток в документе фрейма: страница фрейма его переменных не видит. */
const WORLD_NAME = 'parley-mark';
/** Сколько несовпадений списка подряд (фрейм сменил документ, пока создавался мир) — и документ оставлен. */
const MATCH_TRIES = 3;

export type MarkInspector = Pick<Inspector, 'send' | 'sendAwait' | 'frames'>;

/** Ответ `Runtime.callFunctionOn` с `returnByValue`. */
interface CallAnswer {
  result?: { value?: unknown };
  exceptionDetails?: unknown;
}

interface Doc {
  /** Номер документа: в ключе метки `f<n>a…`, заново не выдаётся. */
  n: number;
  session: string | null;
  frameId: string;
  loaderId: string;
  contextId: number;
  /** Установка скрипта кончилась. Не встал — запись снята: `pick` в мир без скрипта ответил бы `null`, как Esc. */
  installed: Promise<void>;
  /** Скрипт встал: только тогда документу уходят взводящие команды. */
  ready: boolean;
  /** Номер ожидания: ответ на `pick`, после которого ушли `pick` или `hold`, не значит ничего. */
  wait: number;
  /** Круг, в котором ушёл `pick`; `null` — документ на `hold` или ещё не взведён. */
  pickedIn: number | null;
}

interface Guest {
  id: number;
  docs: Map<number, Doc>;
  lastDoc: number;
  /** Номер круга ожидания: растёт на каждом `start` и на выключении. */
  round: number;
  /** Документ, чья метка принята в этом круге: `hold` ему не уходит. `null` — такого нет или это главный кадр. */
  winner: number | null;
  /** Таймер подтверждений; есть, пока режим включён. */
  confirm: ReturnType<typeof setInterval> | null;
  /** Кому отдать ответ фрейма; `null` — main метку не ждёт. */
  waiter: ((doc: number, raw: unknown) => void) | null;
}

const sameDoc = (a: Pick<FrameDoc, 'session' | 'frameId' | 'loaderId'>, b: Pick<FrameDoc, 'session' | 'frameId' | 'loaderId'>): boolean =>
  a.session === b.session && a.frameId === b.frameId && a.loaderId === b.loaderId;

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
  /** Перерисовать метки фреймов: по документу — его пункты списка и ответ скрипта на них. */
  sync(id: number, pins: readonly AnnotationPin[]): Promise<Array<{ pins: AnnotationPin[]; raw: unknown }>>;
} {
  const guests = new Map<number, Guest>();

  const docsOf = (id: number): Doc[] => [...(guests.get(id)?.docs.values() ?? [])];

  /** Служебный вызов скрипта: отказ и молчание дольше `scriptMs` — `undefined`. */
  function call(id: number, doc: Doc, op: string, arg?: unknown): Promise<unknown> {
    return withTimeout<CallAnswer>(
      inspector.send<CallAnswer>(
        id,
        'Runtime.callFunctionOn',
        { functionDeclaration: MARK_CALL_FN, executionContextId: doc.contextId, arguments: [{ value: op }, { value: arg }], returnByValue: true },
        doc.session,
      ),
      PICK_LIMITS.scriptMs,
      {},
    ).then((answer) => answer.result?.value);
  }

  function hold(guest: Guest, doc: Doc): void {
    // До установки не взводить: команда из очереди исполнится и тогда, когда запись снята и `cancel` до неё не дойдёт.
    // С победителя `hold` снял бы временный номер.
    if (!doc.ready || doc.n === guest.winner) return;
    doc.wait += 1;
    doc.pickedIn = null;
    void call(guest.id, doc, 'hold', until());
  }

  function pick(guest: Guest, doc: Doc): void {
    const wait = (doc.wait += 1);
    const round = guest.round;
    doc.pickedIn = round;
    void inspector
      .sendAwait<CallAnswer>(
        guest.id,
        { functionDeclaration: MARK_CALL_FN, executionContextId: doc.contextId, arguments: [{ value: 'pick' }, { value: until() }], awaitPromise: true, returnByValue: true },
        doc.session,
      )
      .then(
        ({ result, exceptionDetails }) => {
          if (guest.docs.get(doc.n) !== doc) return;
          const raw = result?.value;
          // Не метка и не Esc: вызов не вышел или срок взвода истёк. Режим остаётся.
          if (exceptionDetails !== undefined || (isRecord(raw) && raw.kind === 'expired')) return;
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
        () => undefined,
      );
  }

  /** Запись нового документа: список, мир, снова список — иначе мир мог достаться уже другому документу фрейма. */
  async function register(guest: Guest, round: number, listed: FrameDoc): Promise<Doc | null> {
    let frame = listed;
    for (let attempt = 0; attempt < MATCH_TRIES; attempt += 1) {
      const world = await inspector
        .send<{ executionContextId?: unknown }>(guest.id, 'Page.createIsolatedWorld', { frameId: frame.frameId, worldName: WORLD_NAME }, frame.session)
        .catch(() => null);
      const contextId = world?.executionContextId;
      if (guest.round !== round || typeof contextId !== 'number') return null;
      const now = (await inspector.frames(guest.id)).find((item) => item.frameId === frame.frameId);
      if (guest.round !== round || now === undefined) return null;
      if (!sameDoc(now, frame)) {
        frame = now;
        continue;
      }
      // Прежний документ этого фрейма мёртв.
      for (const old of guest.docs.values()) if (old.frameId === now.frameId) guest.docs.delete(old.n);
      const { session, frameId, loaderId } = now;
      const doc: Doc = { n: (guest.lastDoc += 1), session, frameId, loaderId, contextId, wait: 0, pickedIn: null, ready: false, installed: Promise.resolve() };
      // Запись — до установки: выключение режима посреди неё дойдёт и до этого документа.
      guest.docs.set(doc.n, doc);
      doc.installed = inspector
        .send<CallAnswer>(guest.id, 'Runtime.callFunctionOn', { functionDeclaration: MARK_INSTALL_FN, executionContextId: contextId, returnByValue: true }, session)
        .then(
          ({ exceptionDetails }) => {
            doc.ready = exceptionDetails === undefined;
            if (doc.ready) return;
            console.warn('[parley] annotate: the mark script failed in a frame');
            guest.docs.delete(doc.n);
          },
          () => void guest.docs.delete(doc.n),
        );
      return doc;
    }
    return null;
  }

  async function armFrame(guest: Guest, round: number, frame: FrameDoc): Promise<void> {
    const doc = [...guest.docs.values()].find((item) => sameDoc(item, frame)) ?? (await register(guest, round, frame));
    if (doc === null) return;
    await doc.installed;
    if (guest.round !== round || guest.docs.get(doc.n) !== doc) return;
    // Метку уже приняли, пока документ готовился, — он встаёт на `hold`.
    if (guest.waiter === null) hold(guest, doc);
    else pick(guest, doc);
  }

  async function arm(guest: Guest): Promise<void> {
    const round = guest.round;
    const frames = await inspector.frames(guest.id);
    if (guest.round !== round) return;
    for (const frame of frames) void armFrame(guest, round, frame);
  }

  function off(id: number): void {
    const guest = guests.get(id);
    if (guest === undefined) return;
    guest.round += 1;
    guest.winner = null;
    guest.waiter = null;
    if (guest.confirm !== null) clearInterval(guest.confirm);
    guest.confirm = null;
  }

  function guestOf(contents: WebContents): Guest {
    const known = guests.get(contents.id);
    if (known !== undefined) return known;
    const guest: Guest = { id: contents.id, docs: new Map(), lastDoc: 0, round: 0, winner: null, confirm: null, waiter: null };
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
      guest.winner = null;
      guest.waiter = answer;
      guest.confirm ??= setInterval(() => {
        for (const doc of guest.docs.values()) {
          // `hold` ждущему или держащему метку снял бы временный номер. Победитель — среди получивших `pick`.
          if (doc.pickedIn !== null) void call(guest.id, doc, 'renew', until());
          else hold(guest, doc);
        }
      }, PICK_LIMITS.leaseMs / 3);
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
    sync(id, pins) {
      // Свой список получает каждый документ, и пустой тоже: иначе снятая метка осталась бы нарисованной во фрейме.
      return Promise.all(
        docsOf(id).map(async (doc) => {
          const prefix = `f${doc.n}`;
          const own = pins.filter((pin) => pin.key.startsWith(`${prefix}a`));
          const raw = await call(id, doc, 'sync', own.map(({ n, key }) => ({ n, key: key.slice(prefix.length) })));
          return { pins: own, raw };
        }),
      );
    },
  };
}
