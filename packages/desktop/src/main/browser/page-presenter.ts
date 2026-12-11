// packages/desktop/src/main/browser/page-presenter.ts
/**
 * Показ страниц сервиса окну (план «страницы сервиса», задача 2.2c).
 *
 * Источник кадров (`PageMirror`) знает гостя, а окно показывает страницу: гость у страницы меняется (упавшую перезагрузили,
 * пустой дали адрес), размер меняется, окно может не успевать рисовать. Модуль держит список показанных страниц и следит,
 * чтобы у каждой шёл один поток с нынешнего гостя в нынешнем размере, а окну уходил только последний кадр.
 *
 * Таймеров здесь нет: единственные часы — `now`. Правило «неподтверждённый кадр старше `FRAME_ACK_MS` не держит следующий»
 * проверяется, когда приходит следующий кадр. Очереди вызовов `mirror.start` и `mirror.stop` ведёт сам источник кадров
 * (по гостю, по порядку), здесь своей очереди нет. Отказы обоих вызовов глотаются: необработанных отказов нет.
 */
import type { WebContents } from 'electron';
import type { PageFrame, PageInputEvent } from '../../shared/browser-types.js';
import type { HumanInput } from './agent-input.js';
import type { PageMirror } from './page-mirror.js';

/** Через сколько неподтверждённый кадр перестаёт держать следующий, мс. */
export const FRAME_ACK_MS = 1_000;

export interface PresentedPage {
  /** Живой гость страницы; гостя нет — `null`. */
  guest: WebContents | null;
  /** Размер страницы: её собственный (`viewport`) или показанная область. */
  size: { width: number; height: number };
  /** Показанная область окна. */
  area: { width: number; height: number };
}

export interface PagePresenter {
  /** Окно показывает страницу: счёт подтверждений начинается заново, поток сверяется (`sync`). */
  shown(workKey: string, pageId: string): void;
  /** Окно страницу убрало: поток остановлен, страница забыта. */
  hidden(workKey: string, pageId: string): void;
  /** Окно нарисовало кадр `seq`. */
  ack(workKey: string, pageId: string, seq: number): void;
  /** Ввод человека. Страница не показана или гостя нет — `false`, ничего не исполняется. */
  input(workKey: string, pageId: string, events: readonly PageInputEvent[]): boolean;
  /** Страница, её гость или размер могли измениться. Без `pageId` — все показанные страницы работы. */
  sync(workKey: string, pageId?: string): void;
  /** Главного окна нет или оно загрузило новый документ: все показы сняты. */
  reset(): void;
}

/** Показанная страница. */
interface Shown {
  workKey: string;
  pageId: string;
  /** Номер последнего отправленного кадра; растёт, пока страница показана. */
  seq: number;
  /** Отправленный и не подтверждённый кадр. */
  unacked: { seq: number; at: number } | null;
  /** Последний кадр, ждущий подтверждения прежнего. */
  pending: Uint8Array | null;
  /** Гость идущего потока. */
  guestId: number | null;
  /** Получатель идущего потока: кадр с чужим получателем (прежний гость, снятый показ) окну не идёт. */
  token: object | null;
}

export function createPagePresenter(deps: {
  mirror: PageMirror;
  input: HumanInput;
  /** Страница на сейчас; страницы нет в хранилище — `null`. */
  page(workKey: string, pageId: string): PresentedPage | null;
  /** Плотность пикселей экрана главного окна. */
  scaleFactor(): number;
  /** Кадр — главному окну. */
  send(frame: PageFrame): void;
  /** Снять показ страницы в реестре (`HumanPages.unpresent`); зовёт только `reset`. */
  unpresent(workKey: string, pageId: string): void;
  now?: () => number;
}): PagePresenter {
  const now = deps.now ?? Date.now;
  const shownPages = new Map<string, Shown>();
  const keyOf = (workKey: string, pageId: string): string => JSON.stringify([workKey, pageId]);

  /** Остановка потока гостя; отказ не выходит наружу. */
  const stopStream = (guestId: number): void => {
    try {
      void Promise.resolve(deps.mirror.stop(guestId)).catch(() => undefined);
    } catch {
      /* синхронный отказ источника тоже не интересен */
    }
  };

  const startStream = (guestId: number, size: { width: number; height: number }, sink: (jpeg: Buffer) => void): void => {
    try {
      void Promise.resolve(deps.mirror.start(guestId, { width: size.width, height: size.height, dpr: deps.scaleFactor() }, sink)).catch(
        () => undefined,
      );
    } catch {
      /* следующий `sync` попробует снова */
    }
  };

  const emit = (entry: Shown, jpeg: Uint8Array): void => {
    entry.seq += 1;
    entry.unacked = { seq: entry.seq, at: now() };
    entry.pending = null;
    deps.send({ workKey: entry.workKey, pageId: entry.pageId, seq: entry.seq, jpeg });
  };

  const onFrame = (entry: Shown, token: object, jpeg: Uint8Array): void => {
    if (shownPages.get(keyOf(entry.workKey, entry.pageId)) !== entry || entry.token !== token) return;
    const held = entry.unacked !== null && now() - entry.unacked.at < FRAME_ACK_MS;
    if (held) {
      entry.pending = jpeg;
      return;
    }
    emit(entry, jpeg);
  };

  /** Поток страницы остановлен: гость больше не идёт, кадры прежнего получателя не пройдут. */
  const release = (entry: Shown): void => {
    entry.token = null;
    if (entry.guestId !== null) stopStream(entry.guestId);
    entry.guestId = null;
  };

  const syncOne = (entry: Shown): void => {
    const page = deps.page(entry.workKey, entry.pageId);
    if (page === null) {
      release(entry);
      shownPages.delete(keyOf(entry.workKey, entry.pageId));
      return;
    }
    const guest = page.guest;
    if (guest === null) {
      release(entry);
      return;
    }
    if (entry.guestId !== null && entry.guestId !== guest.id) stopStream(entry.guestId);
    const scale = Math.min(1, page.area.width / page.size.width, page.area.height / page.size.height);
    const width = page.size.width * scale;
    const height = page.size.height * scale;
    entry.guestId = guest.id;
    if (!(Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0)) {
      // Размер без площади: потока не будет, пока `sync` не увидит нормальный.
      entry.token = null;
      stopStream(guest.id);
      return;
    }
    const token = {};
    entry.token = token;
    startStream(guest.id, { width, height }, (jpeg) => onFrame(entry, token, jpeg));
  };

  return {
    shown(workKey, pageId) {
      const key = keyOf(workKey, pageId);
      let entry = shownPages.get(key);
      if (entry) {
        entry.unacked = null;
        entry.pending = null;
      } else {
        entry = { workKey, pageId, seq: 0, unacked: null, pending: null, guestId: null, token: null };
        shownPages.set(key, entry);
      }
      syncOne(entry);
    },
    hidden(workKey, pageId) {
      const key = keyOf(workKey, pageId);
      const entry = shownPages.get(key);
      if (!entry) return;
      shownPages.delete(key);
      release(entry);
    },
    ack(workKey, pageId, seq) {
      const entry = shownPages.get(keyOf(workKey, pageId));
      if (!entry || entry.unacked === null || entry.unacked.seq !== seq) return;
      entry.unacked = null;
      const pending = entry.pending;
      if (pending) emit(entry, pending);
    },
    input(workKey, pageId, events) {
      if (!shownPages.has(keyOf(workKey, pageId))) return false;
      const guest = deps.page(workKey, pageId)?.guest ?? null;
      if (guest === null) return false;
      try {
        void Promise.resolve(deps.input.send(guest, events)).catch(() => undefined);
      } catch {
        /* ввод человека не отклоняется: отказ глотается */
      }
      return true;
    },
    sync(workKey, pageId) {
      for (const entry of [...shownPages.values()]) {
        if (entry.workKey !== workKey || (pageId !== undefined && entry.pageId !== pageId)) continue;
        syncOne(entry);
      }
    },
    reset() {
      const all = [...shownPages.values()];
      shownPages.clear();
      for (const entry of all) {
        release(entry);
        try {
          deps.unpresent(entry.workKey, entry.pageId);
        } catch {
          /* один отказ не оставляет остальные показанными */
        }
      }
    },
  };
}
