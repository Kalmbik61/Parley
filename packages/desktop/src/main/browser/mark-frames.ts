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
 *
 * Пока режим включён, сигнал `onFrames`, отклонённое и истёкшее ожидание заводят проход (спека 3.9): свежий список, новым
 * документам — мир, скрипт и взвод, пропавшие забыты. При выключенном режиме запись, чей вызов отклонён, забывается; при
 * включённом — после отказов подряд (`FAIL_PASSES`), и до следующего `start` заново не заводится.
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
/** Пауза перед проходом: сигналы CDP приходят пачкой, а отклоняющий всё документ не должен крутить проходы без остановки. */
export const PASS_MS = 50;
/** Сколько проходов подряд, без успешного ответа между ними, заводят отказы одного документа. */
const FAIL_PASSES = 3;

export type MarkInspector = Pick<Inspector, 'send' | 'sendAwait' | 'frames' | 'onFrames'>;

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
  /** Круг, в котором документ получил положенное (`pick`, пока main ждёт, иначе `hold`); `null` — проход взведёт. */
  armedIn: number | null;
  /** Вызов в мир отклонён: проход создаст мир заново. */
  stale: boolean;
  /** Отказы вызовов подряд, без успешного ответа между ними. */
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
  /** Документы, чьи записи забыты по отказам: до следующего `start` заново не заводятся. */
  dropped: Doc[];
  /** Таймер подтверждений; есть, пока режим включён. */
  confirm: ReturnType<typeof setInterval> | null;
  /** Отписка от `onFrames`; есть, пока режим включён. */
  unlisten: (() => void) | null;
  /** Назначенный проход. */
  pass: ReturnType<typeof setTimeout> | null;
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
    const sent = inspector
      .send<CallAnswer>(
        id,
        'Runtime.callFunctionOn',
        { functionDeclaration: MARK_CALL_FN, executionContextId: doc.contextId, arguments: [{ value: op }, { value: arg }], returnByValue: true },
        doc.session,
      )
      .catch(() => null);
    // `null` — отказ; молчание (`{}`) документ не губит: застывший фрейм может ожить.
    return withTimeout<CallAnswer | null>(sent, PICK_LIMITS.scriptMs, {}).then((answer) => {
      if (answer === null) lost(id, doc);
      else if (answer.result !== undefined) doc.fails = 0;
      return answer?.result?.value;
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

  /** Вызов в мир документа отклонён: при включённом режиме мир создаётся заново (не больше `FAIL_PASSES` раз подряд), иначе метки документа пропали. */
  function lost(id: number, doc: Doc): void {
    const guest = guests.get(id);
    if (guest === undefined || guest.docs.get(doc.n) !== doc) return;
    if (guest.confirm !== null && (doc.fails += 1) <= FAIL_PASSES) {
      doc.stale = true;
      rearm(guest, doc);
      return;
    }
    guest.docs.delete(doc.n);
    guest.dropped.push(doc);
  }

  function hold(guest: Guest, doc: Doc): void {
    // До установки не взводить: команда из очереди исполнится и тогда, когда запись снята и `cancel` до неё не дойдёт.
    // С победителя `hold` снял бы временный номер.
    if (!doc.ready || doc.n === guest.winner) return;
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
        { functionDeclaration: MARK_CALL_FN, executionContextId: doc.contextId, arguments: [{ value: 'pick' }, { value: until() }], awaitPromise: true, returnByValue: true },
        doc.session,
      )
      .then(
        ({ result, exceptionDetails }) => {
          if (guest.docs.get(doc.n) !== doc) return;
          doc.fails = 0;
          const raw = result?.value;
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

  /** Поставить скрипт в мир документа; до ответа взводящие команды ему не идут. */
  function install(guest: Guest, doc: Doc): void {
    doc.ready = false;
    doc.installed = inspector
      .send<CallAnswer>(guest.id, 'Runtime.callFunctionOn', { functionDeclaration: MARK_INSTALL_FN, executionContextId: doc.contextId, returnByValue: true }, doc.session)
      .then(
        ({ exceptionDetails }) => {
          doc.ready = exceptionDetails === undefined;
          if (doc.ready) return;
          console.warn('[parley] annotate: the mark script failed in a frame');
          guest.docs.delete(doc.n);
        },
        () => void guest.docs.delete(doc.n),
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
      if (guest.dropped.some((item) => sameDoc(item, now))) return null;
      // Тот же документ и тот же мир (отказ мир не погубил): запись и номер прежние.
      const known = [...guest.docs.values()].find((item) => sameDoc(item, now));
      if (known?.contextId === contextId) {
        // Победителю взвод не идёт, а установка сняла бы перехват под редактором: он подождёт нового круга.
        if (!known.stale || known.n === guest.winner) return known;
        known.stale = false;
        // Мир мог остаться без скрипта, где `pick` отвечает `null`, как Esc: до взвода скрипт ставится ещё раз. Установка
        // гасит прежнее ожидание (`cancel()`) — его ответ уже ничего не значит.
        known.wait += 1;
        known.pickedIn = null;
        known.armedIn = null;
        install(guest, known);
        return known;
      }
      // Прежний документ этого фрейма или его мир мёртв.
      for (const old of guest.docs.values()) if (old.frameId === now.frameId) guest.docs.delete(old.n);
      const { session, frameId, loaderId } = now;
      // Счёт отказов — на документ, а не на его мир.
      const fails = known?.fails ?? 0;
      const doc: Doc = { n: (guest.lastDoc += 1), session, frameId, loaderId, contextId, wait: 0, pickedIn: null, armedIn: null, stale: false, fails, ready: false, installed: Promise.resolve() };
      // Запись — до установки: выключение режима посреди неё дойдёт и до этого документа.
      guest.docs.set(doc.n, doc);
      install(guest, doc);
      return doc;
    }
    return null;
  }

  /** Работа над фреймом встаёт в хвост прежней: две сверки разом снимали бы записи друг друга. */
  function armFrame(guest: Guest, round: number, frame: FrameDoc): void {
    const work = async (): Promise<void> => {
      if (guest.round !== round) return;
      const known = [...guest.docs.values()].find((item) => sameDoc(item, frame));
      const doc = known === undefined || known.stale ? await register(guest, round, frame) : known;
      if (doc === null) return;
      await doc.installed;
      if (guest.round !== round || guest.docs.get(doc.n) !== doc || doc.armedIn === round) return;
      // Метку уже приняли, пока документ готовился, — он встаёт на `hold`.
      if (guest.waiter === null) hold(guest, doc);
      else pick(guest, doc);
    };
    const tail = guest.busy.get(frame.frameId) ?? Promise.resolve();
    // Цепочка не отклоняется: иначе фрейм больше не взвёлся бы до конца круга.
    guest.busy.set(frame.frameId, tail.then(work).catch((error: unknown) => console.warn('[parley] annotate: frame work failed', error)));
  }

  /** Проход: свежий список, записи пропавших документов забыты, остальные документы взведены, если ещё нет. */
  async function arm(guest: Guest): Promise<void> {
    const round = guest.round;
    // Забываются только записи старше списка: заведённой, пока он шёл, в нём может не быть.
    const recorded = [...guest.docs.values()];
    const frames = await inspector.frames(guest.id);
    if (guest.round !== round) return;
    for (const doc of recorded) if (!frames.some((frame) => sameDoc(doc, frame))) guest.docs.delete(doc.n);
    for (const frame of frames) armFrame(guest, round, frame);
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
    const guest: Guest = { id: contents.id, docs: new Map(), lastDoc: 0, round: 0, winner: null, busy: new Map(), dropped: [], confirm: null, unlisten: null, pass: null, waiter: null };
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
      guest.dropped = [];
      guest.waiter = answer;
      guest.confirm ??= setInterval(() => {
        for (const doc of guest.docs.values()) {
          // `hold` ждущему или держащему метку снял бы временный номер. Победитель — среди получивших `pick`.
          if (doc.pickedIn !== null) void call(guest.id, doc, 'renew', until());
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
