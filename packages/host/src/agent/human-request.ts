/**
 * «Кто попросил»: идёт ли ход агента по сообщению, которое человек отправил из местного окна (план 2026-12-24, часть 1, раздел 5).
 *
 * CLI записывают указатели хоста как ввод человека, поэтому своим словам вендора верить нельзя. Хост помнит отправленное из окна и
 * сверяет с этим каждый промпт открытого хода из ленты. Любой промпт, которого окно не отправляло (указатель, расписание, гость,
 * телефон, терминал), оставляет ход неподтверждённым: новому пути печати ничего объявлять не нужно.
 *
 * Второй путь — письмо: ход, начатый указателем хоста, подтверждён, если все письма, полученные в нём, человек написал в окне
 * одной этой сессии (задача 4.2д).
 */
import { cleanMultiline, isPointerText } from '@parley/core';
import { refKey } from '@parley/protocol';
import type { SessionRef } from '@parley/protocol';
import type { ActivityService } from '../activity/activity-service.js';
import type { FeedService } from '../feed/feed-service.js';

/** Сколько ждать промпта после отправки: одинаковый текст, пришедший позже, — уже другой ход (например, таймер самого CLI). */
const PROMPT_WAIT_MS = 30_000;
/** Журналы вендоров округляют время начала. */
const CLOCK_SLACK_MS = 1_000;
const SENT_MAX = 50;
/** Сколько ждать исхода отправки: вставка и пауза перед Enter занимают доли секунды. */
const OUTCOME_WAIT_MS = 2_000;

interface Sent {
  text: string;
  at: number;
  /** Агент был свободен: сообщение начинает ход, а не дополняет идущий. */
  idle: boolean;
  /** Ещё не известно, ушло ли сообщение: такое ничего не подтверждает. */
  pending: Promise<void> | null;
}

export interface HumanRequest { text: string; at: string }

export interface HumanRequests {
  /** Окно отправляет сообщение: зовётся до печати. Вернувшейся функцией сообщают исход; до него сообщение ничего не подтверждает. */
  sending(ref: SessionRef, text: string): (submitted: boolean) => void;
  /** В ход попало чужое: прежние отправки его больше не подтверждают. */
  foreign(ref: SessionRef): void;
  /** Агент получил письма, и все они — просьбы человека из окна этой сессии. */
  asked(ref: SessionRef, request: HumanRequest): void;
  /**
   * Агент позвал хост: зовётся до первого ожидания и привязывает вызов к идущему ходу. Вернувшаяся функция отдаёт последнее
   * сообщение человека в этом ходе; `null` — ход начал не человек, это не доказано или ход уже другой.
   */
  begin(ref: SessionRef): () => Promise<HumanRequest | null>;
}

/** Отправитель чистит текст человека, Claude Code оборачивает вставку, Qwen получает пробелы вместо табуляции. */
const plain = (text: string): string => {
  const pasted = /^\s*<pasted_content id="([^"]*)">\n([\s\S]*)\n<\/pasted_content id="\1">\s*$/.exec(text);
  return cleanMultiline(pasted?.[2] ?? text).replace(/\t/g, '  ').trim();
};
/** `- ` перед `/`, `!` и `$` ставит сам хост (`codexPaste`). */
const same = (sent: string, prompt: string): boolean => prompt === sent || (/^[/!$]/.test(sent) && prompt === `- ${sent}`);

export function createHumanRequests(deps: {
  activity: Pick<ActivityService, 'get'>;
  feed: Pick<FeedService, 'openTurn'>;
  now?: () => number;
}): HumanRequests {
  const now = deps.now ?? Date.now;
  const sent = new Map<string, Sent[]>();
  /** Когда сессия последний раз получила чужое и последняя её просьба письмом: годятся только полученные в открытом ходе. */
  const spoiled = new Map<string, number>();
  const letters = new Map<string, { request: HumanRequest; received: number }>();

  /** Агент мог позвать хост раньше, чем отправка вернула исход. */
  async function outcomes(key: string): Promise<void> {
    const pending = (sent.get(key) ?? []).flatMap((entry) => entry.pending ?? []);
    if (pending.length === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([Promise.all(pending), new Promise((resolve) => { timer = setTimeout(resolve, OUTCOME_WAIT_MS); })]);
    clearTimeout(timer);
  }

  const openTurn = (ref: SessionRef): ReturnType<FeedService['openTurn']> => deps.feed.openTurn(ref).catch(() => null);

  return {
    sending(ref, text) {
      const key = refKey(ref);
      const live = deps.activity.get(ref)?.activity;
      const idle = live !== undefined && live.activity !== 'blocked' && (live.activity !== 'working' || live.heldByBackground);
      let settled = (): void => undefined;
      const entry: Sent = { text: plain(text), at: now(), idle, pending: new Promise((resolve) => { settled = resolve; }) };
      sent.set(key, [...(sent.get(key) ?? []), entry].slice(-SENT_MAX));
      return (submitted) => {
        entry.pending = null;
        settled();
        if (submitted) return;
        const rest = (sent.get(key) ?? []).filter((item) => item !== entry);
        if (rest.length === 0) sent.delete(key);
        else sent.set(key, rest);
      };
    },

    foreign(ref) {
      sent.delete(refKey(ref));
      spoiled.set(refKey(ref), now());
    },

    asked(ref, request) {
      letters.set(refKey(ref), { request, received: now() });
    },

    begin(ref) {
      const calledAt = now();
      const known = new Set(sent.get(refKey(ref)));
      // Письмо годится, только полученное до вызова.
      const letter = letters.get(refKey(ref));
      if (known.size === 0 && letter === undefined) return async () => null;
      const started = openTurn(ref);
      return async () => {
        const own = await started;
        // Пока журнал читался, мог открыться следующий ход: вызов сделан раньше него.
        if (own === null || Date.parse(own.startedAt) > calledAt) return null;
        await outcomes(refKey(ref));
        const turn = await openTurn(ref);
        // Читаем после ожидания: чужое письмо могло прийти, пока перечитывался журнал.
        const left = [...(sent.get(refKey(ref)) ?? [])];
        if (turn === null || turn.startedAt !== own.startedAt) return null;
        const { items } = turn;
        let latest: HumanRequest | null = null;
        // Указатели в ходе и время того, которым он начат (идём с конца, поэтому решает самый ранний промпт).
        let pointers = false;
        let pointerAt: number | null = null;
        for (let i = items.length - 1; i >= 0; i -= 1) {
          const item = items[i]!;
          if (item.kind === 'turn') break;
          if (item.kind !== 'prompt') {
            // Работа агента раньше указателя в том же ходе: ход начал не он.
            if (item.kind === 'text' || item.kind === 'tool' || item.kind === 'agent') pointerAt = null;
            continue;
          }
          const at = Date.parse(item.at);
          const text = plain(item.text);
          const match = left.findLastIndex((entry) => same(entry.text, text) && at >= entry.at - CLOCK_SLACK_MS
            && (!entry.idle || at <= entry.at + PROMPT_WAIT_MS));
          const before = items.slice(0, i).findLast((row) => row.kind === 'turn' || row.kind === 'prompt');
          // Qwen и OpenCode закрывают ход самим промптом, посланным вдогонку: черта с его временем — не конец хода.
          const skipOwnTurn = (): void => { if (before?.kind === 'turn' && before.at === item.at) i = items.indexOf(before); };
          if (match < 0) {
            if (!isPointerText(item.text)) return null;
            pointers = true;
            // Посланный вдогонку указатель ход не начинал: его начало должно найтись раньше.
            pointerAt = before?.kind === 'turn' && before.at === item.at ? null : at;
            skipOwnTurn();
            continue;
          }
          pointerAt = null;
          const entry = left.splice(match, 1)[0]!;
          if (entry.pending !== null) return null;
          // Дополнение, посланное после вызова, на него уже не отвечает.
          if (known.has(entry)) latest ??= { text: entry.text, at: new Date(entry.at).toISOString() };
          if (entry.idle) {
            // Указатель посреди хода из окна приносит почту, о которой человек не просил.
            if (pointers) return null;
            // Ход начат сообщением, которое ушло уже после вызова.
            if (!known.has(entry)) return null;
            // Отправка уже начала прежний ход: тот же текст ещё раз прислал не человек.
            const used = items.slice(0, i).some((row) => row.kind === 'prompt' && same(entry.text, plain(row.text))
              && Date.parse(row.at) >= entry.at - CLOCK_SLACK_MS);
            // Агент только казался свободным: в этом же ходе уже был чужой промпт.
            return used || (before?.kind === 'prompt' && before.at >= turn.startedAt) ? null : latest;
          }
          skipOwnTurn();
        }
        const startedAt = Date.parse(turn.startedAt);
        // Лента хранит только хвост: самый ранний уцелевший указатель не начало хода, если пришёл заметно позже него.
        if (pointerAt === null || pointerAt - startedAt > CLOCK_SLACK_MS) return null;
        if (letter === undefined || letter.received < startedAt) return null;
        return (spoiled.get(refKey(ref)) ?? -Infinity) >= startedAt - CLOCK_SLACK_MS ? null : letter.request;
      };
    },
  };
}
