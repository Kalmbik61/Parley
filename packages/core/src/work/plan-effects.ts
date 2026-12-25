import { createHash } from "node:crypto";
import type { BacklogDocument, BacklogWriteOptions, BacklogWriteResult } from "./backlog.js";
import type { UpdateMapOptions } from "./store.js";
import type { LetterTx } from "./letter-store.js";
import { isMember, isRoomClosed, liveLead, RoomRuleError } from "./rooms.js";
import {
  planItemSatisfied,
  planVerifierUnavailable,
  reconcileRoomPlans,
} from "./plans.js";
import { effectTextIs, isSha256, settleEffectText } from "./stored-texts.js";
import { PARLEY, HUMAN, SYSTEM } from "./types.js";
import type {
  Message,
  PlanBacklogIntent,
  PlanEffect,
  PlanItem,
  Room,
  RoomPlan,
  WorkMap,
} from "./types.js";

const WINDOW_MS = 60 * 60 * 1000;
const EFFECT_LIMIT = 30_000;
const EFFECT_BYTES = 4 * 1024 * 1024;
/** Сколько живут отменённые эффекты и записанные строки закончившихся планов (решение 6 части 08). */
const PLAN_EFFECTS_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * Письма плана на комнату за скользящий час: четыре письма (ready, verify, returned, blocked)
 * на каждый из PLAN_ITEM_MAX (30) пунктов (решение 5 части 08). Это литерал намеренно:
 * цикл импортов с plans.ts — при другом порядке загрузки PLAN_ITEM_MAX ещё не инициализирован.
 */
export const PLAN_LETTERS_PER_HOUR = 120;
const KINDS = [
  "ready",
  "verify",
  "returned",
  "blocked",
  "completing",
  "mode",
  "completion-returned",
] as const;
const bounded = (value: unknown, max: number): value is string =>
  typeof value === "string" &&
  value.length <= max &&
  !value.includes("\0") &&
  Buffer.from(value, "utf8").toString("utf8") === value;
const id = (value: unknown, prefix: string): value is string =>
  bounded(value, 128) && new RegExp(`^${prefix}-\\d+$`).test(value);
const date = (value: unknown): value is string =>
  bounded(value, 128) && Number.isFinite(Date.parse(value));
const safe = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0;
const current = (plan: RoomPlan): boolean =>
  ["active", "completing"].includes(plan.status);
/** Текст эффекта: у `queued` он обязателен; отправленный или отменённый держит его (прежний вид) или `textSha256` (спека хранилища 6.2). */
const effectTextShape = (value: PlanEffect): boolean =>
  value.text !== undefined
    ? bounded(value.text, 32768)
    : value.status !== "queued" && isSha256(value.textSha256);
/** Только что собранный эффект: он `queued` и держит текст письма. */
type NewEffect = PlanEffect & { text: string };
const effectKey = (effect: Omit<PlanEffect, "key">): string =>
  `${effect.roomId}/${effect.planId ?? "mode"}/${effect.rev}/${effect.item ?? 0}/${effect.kind}/${effect.occurrence}/${effect.target}`;
function effect(
  room: Room,
  plan: RoomPlan | null,
  item: PlanItem | null,
  kind: PlanEffect["kind"],
  occurrence: string,
  target: string,
  text: string,
  at: string,
): NewEffect {
  const value: Omit<NewEffect, "key"> = {
    roomId: room.id,
    planId: plan?.id ?? null,
    rev: plan?.rev ?? 0,
    item: item?.id ?? null,
    kind,
    occurrence,
    target,
    text,
    createdAt: at,
    status: "queued",
    messageId: null,
  };
  return { ...value, key: effectKey(value) };
}
function actionable(map: WorkMap, room: Room, target: string): boolean {
  return (
    map.work.status === "active" &&
    !isRoomClosed(map, room) &&
    isMember(room, target) &&
    map.sessions.some((row) => row.id === target && row.lifecycle !== "closed")
  );
}
function itemEffect(
  map: WorkMap,
  plan: RoomPlan,
  item: PlanItem,
  at: string,
): NewEffect | null {
  const room = map.rooms.find((row) => row.id === plan.roomId);
  if (!room || !current(plan) || isRoomClosed(map, room)) return null;
  if (
    !planItemSatisfied(plan, item) &&
    !actionable(map, room, item.owner) &&
    item.status !== "blocked" &&
    item.status !== "done"
  )
    return null;
  const header = `Accepted plan ${plan.id}, revision ${plan.rev}, item ${item.id}: ${item.title}`;
  const assignment = `${header}\nScope:\n${item.scope}${plan.mode === "verified" ? `\nCriteria:\n${item.criteria.join("\n")}` : ""}`;
  let kind: PlanEffect["kind"];
  let target: string;
  let text: string;
  if (item.status === "ready") {
    kind = "ready";
    target = item.owner;
    text = `${assignment}\nPerform this accepted assignment; use plan_update and plan_submit with this exact planId/rev/item. A skill named in scope is guidance, not automatic loading.`;
  } else if (
    item.status === "done" &&
    plan.mode === "verified" &&
    !planItemSatisfied(plan, item)
  ) {
    kind = "verify";
    const stand = planVerifierUnavailable(map, room, item);
    target = (stand ? null : item.verifier) ?? liveLead(map, room) ?? "";
    text = `${assignment}\nEvidence:\n${item.evidence?.text ?? ""}\n${item.evidence?.artifacts.join("\n") ?? ""}\n${
      stand
        ? "The named verifier is unavailable. Inspect the result and call plan_verify with this exact planId/rev/item; if you own this item, propose an amended plan with another verifier."
        : "Independently inspect the result and call plan_verify with this exact planId/rev/item."
    }`;
  } else if (item.status === "returned") {
    kind = "returned";
    target = item.owner;
    text = `${assignment}\nReturned for rework: ${item.note ?? ""}\nAddress this note, then call plan_submit with this exact planId/rev/item.`;
  } else if (item.status === "blocked") {
    kind = "blocked";
    target = liveLead(map, room) ?? "";
    text = `${header}\nBlocked: ${item.note ?? "Owner is unavailable."}\nBring an amended decision if this assignment must change.`;
  } else return null;
  return actionable(map, room, target)
    ? effect(room, plan, item, kind, String(item.log.length), target, text, at)
    : null;
}
function completionEffect(
  map: WorkMap,
  plan: RoomPlan,
  at: string,
): NewEffect | null {
  const room = map.rooms.find((row) => row.id === plan.roomId);
  if (!room || plan.status !== "completing") return null;
  const target = liveLead(map, room) ?? "";
  if (!actionable(map, room, target)) return null;
  return effect(
    room,
    plan,
    null,
    "completing",
    plan.items.map((row) => `${row.id}:${row.log.length}`).join(","),
    target,
    `Plan ${plan.id}, revision ${plan.rev} is ready for human completion. Collect remaining work through backlog_list/backlog_suggest, then call propose_completion with this exact planId/rev and a summary.`,
    at,
  );
}
/** Ownership is exact; a record cannot suppress or revive an unrelated letter. */
export function planEffectOwnsLetter(
  effect: PlanEffect,
  message: Message,
): boolean {
  return (
    effect.messageId !== null &&
    message.id === effect.messageId &&
    message.from === PARLEY &&
    message.kind === "note" &&
    message.roomId === effect.roomId &&
    message.to.length === 1 &&
    message.to[0] === effect.target &&
    effectTextIs(effect, message.text)
  );
}
/**
 * `byId` finds the letter that caused a mode or return notice (storage spec 6.2): the letters are not in the map. Code
 * inside a transaction passes `letters.byId`, readers outside one `letterById` of the work.
 */
export function currentPlanEffect(
  map: WorkMap,
  value: PlanEffect,
  byId: (id: string) => Message | undefined,
): boolean {
  const room = map.rooms.find((row) => row.id === value.roomId);
  if (!room || !actionable(map, room, value.target)) return false;
  const plan = map.plans?.find(
    (row) =>
      row.id === value.planId &&
      row.roomId === room.id &&
      row.rev === value.rev,
  );
  if (value.kind === "mode" || value.kind === "completion-returned") {
    const found = byId(value.occurrence);
    const source = found?.roomId === room.id ? found : undefined;
    if (!source || liveLead(map, room) !== value.target) return false;
    if (value.kind === "mode")
      return (
        source.from === SYSTEM &&
        source.to.includes(HUMAN) &&
        source.text.includes(
          ` switched the room to ${room.mode ?? "free"}: `,
        ) &&
        effectTextIs(
          value,
          `Room mode changed. ${source.text}\nBring a plan matching the current mode before proceeding.`,
        )
      );
    return (
      plan !== undefined &&
      current(plan) &&
      source.from === HUMAN &&
      source.to.length === 1 &&
      source.to[0] === HUMAN &&
      effectTextIs(
        value,
        `Plan ${plan.id}, revision ${plan.rev}: ${source.text}\nRevise the completion summary or propose an amended decision.`,
      )
    );
  }
  if (!plan || !current(plan)) return false;
  const item =
    value.item === null
      ? null
      : plan.items.find((row) => row.id === value.item);
  if (value.item !== null && !item) return false;
  const expected =
    item === null
      ? completionEffect(map, plan, value.createdAt)
      : itemEffect(map, plan, item!, value.createdAt);
  return (
    expected !== null &&
    expected.key === value.key &&
    effectTextIs(value, expected.text)
  );
}
/** Capture an actual trusted mode/return occurrence; this is not an API accepting caller identities. */
export function capturePlanNotice(
  map: WorkMap,
  letters: LetterTx,
  roomId: string,
  kind: "mode" | "completion-returned",
  sourceId: string,
  planId?: string,
): void {
  const room = map.rooms.find((row) => row.id === roomId);
  const found = letters.byId(sourceId);
  const source = found?.roomId === roomId ? found : undefined;
  if (!room || !source)
    throw new RoomRuleError("plan notice source is unavailable");
  const plan =
    planId === undefined
      ? null
      : (map.plans?.find((row) => row.id === planId && row.roomId === roomId) ??
        null);
  const target = liveLead(map, room) ?? "";
  const text =
    kind === "mode"
      ? `Room mode changed. ${source.text}\nBring a plan matching the current mode before proceeding.`
      : `Plan ${plan?.id}, revision ${plan?.rev}: ${source.text}\nRevise the completion summary or propose an amended decision.`;
  const value = effect(
    room,
    plan,
    null,
    kind,
    sourceId,
    target,
    text,
    source.at,
  );
  if (!currentPlanEffect(map, value, (id) => letters.byId(id)))
    throw new RoomRuleError("plan notice proof is unavailable");
  map.planEffects ??= [];
  if (!map.planEffects.some((row) => row.key === value.key))
    map.planEffects.push(value);
}
export interface PlanReservation {
  changed: boolean;
  queued: number;
  nextDueAt: number | null;
}
/** Called inside a map write (`updateMap`): reserve occurrence and letter together before existing wake sees either. */
export function reservePlanEffects(
  map: WorkMap,
  letters: LetterTx,
  planLetterBudget = PLAN_LETTERS_PER_HOUR,
  at = new Date().toISOString(),
): PlanReservation {
  // Письма не часть черновика: сорвавшийся расчёт забирает их обратно через `savepoint` (спека хранилища 6.2).
  const draft: WorkMap = {
    ...map,
    work: { ...map.work },
    rooms: structuredClone(map.rooms),
    plans: structuredClone(map.plans ?? []),
    planExports: structuredClone(map.planExports ?? []),
    planEffects: structuredClone(map.planEffects ?? []),
    planBacklogIntents: structuredClone(map.planBacklogIntents ?? []),
  };
  const result = letters.savepoint(() => reserve(draft, letters, planLetterBudget, at));
  if (result.changed)
    Object.assign(map, {
      work: draft.work,
      rooms: draft.rooms,
      plans: draft.plans,
      planExports: draft.planExports,
      planEffects: draft.planEffects,
      planBacklogIntents: draft.planBacklogIntents,
    });
  return result;
}
/** Намерение, которое больше не ждёт: карточка закрыта или отозвана у плана человеком. */
export const isSettledIntent = ({ status }: PlanBacklogIntent): boolean =>
  status === "written" || status === "withdrawn";
/**
 * Чистка хранилища эффектов. Без `all`: отменённые эффекты старше срока по `createdAt`, записанные экспорты и конченые намерения
 * бэклога планов, закончившихся (`completedAt ?? cancelledAt`) раньше срока. С `all` (перед ошибкой предела): возраст не
 * важен для эффектов и экспортов; намерения планов, завершённых позже срока, остаются — `reserve` создал бы их заново.
 * План без обеих дат и строки без плана остаются.
 */
function prune(map: WorkMap, now: number, all: boolean): void {
  const cut = now - PLAN_EFFECTS_KEEP_MS;
  const endedAt = (planId: string, rev: number): number | null => {
    const plan = map.plans?.find((row) => row.id === planId && row.rev === rev);
    const value = plan?.completedAt ?? plan?.cancelledAt ?? null;
    const time = value === null ? NaN : Date.parse(value);
    return Number.isFinite(time) ? time : null;
  };
  map.planEffects = (map.planEffects ?? []).filter(
    (row) =>
      row.status !== "cancelled" || (!all && !(Date.parse(row.createdAt) < cut)),
  );
  map.planExports = (map.planExports ?? []).filter((row) => {
    const ended = endedAt(row.planId, row.rev);
    return row.status !== "written" || ended === null || (!all && !(ended < cut));
  });
  map.planBacklogIntents = (map.planBacklogIntents ?? []).filter((row) => {
    const ended = endedAt(row.planId, row.rev);
    return !isSettledIntent(row) || ended === null || !(ended < cut);
  });
}
function reserve(
  map: WorkMap,
  letters: LetterTx,
  planLetterBudget: number,
  at: string,
): PlanReservation {
  if (!date(at) || !Number.isSafeInteger(planLetterBudget) || planLetterBudget < 1)
    throw new RoomRuleError("invalid plan delivery budget");
  const before = JSON.stringify([
    map.plans,
    map.planExports,
    map.planEffects,
    map.planBacklogIntents,
  ]);
  reconcileRoomPlans(map, at);
  map.planEffects ??= [];
  map.planBacklogIntents ??= [];
  const now = Date.parse(at);
  // Сюда приходят только эффекты пунктов и завершения: разовые `mode` и `completion-returned` не оживают, их ставит
  // `capturePlanNotice`.
  const append = (value: NewEffect | null): void => {
    if (!value) return;
    const row = map.planEffects!.find((found) => found.key === value.key);
    if (row === undefined) {
      map.planEffects!.push(value);
      return;
    }
    // Отменённый эффект снова текущий с тем же текстом: оживает и письмо уходит заново (новое, старое не трогаем).
    // Другой текст — формат сменился обновлением, и повторной рассылки не будет.
    if (row.status === "cancelled" && effectTextIs(row, value.text)) {
      row.status = "queued";
      row.text = value.text;
      delete row.textSha256;
      row.messageId = null;
      row.createdAt = value.createdAt;
    }
  };
  for (const plan of map.plans ?? []) {
    for (const item of plan.items) append(itemEffect(map, plan, item, at));
    append(completionEffect(map, plan, at));
    // Намерение завершения старше срока чистки не создаём заново: `prune` удалил бы записанное и оно вернулось бы.
    if (
      plan.status === "completed" &&
      plan.completedAt !== null &&
      !(Date.parse(plan.completedAt) < now - PLAN_EFFECTS_KEEP_MS)
    )
      for (const backlogId of plan.backlog) {
        const key = `${plan.id}/${plan.rev}/${backlogId}/${plan.completedAt}`;
        if (!map.planBacklogIntents.some((row) => row.key === key))
          map.planBacklogIntents.push({
            key,
            planId: plan.id,
            rev: plan.rev,
            backlogId,
            completedAt: plan.completedAt,
            status: "pending",
          });
      }
  }
  const overLimit = (): boolean =>
    map.planEffects!.length > EFFECT_LIMIT ||
    map.planBacklogIntents!.length > EFFECT_LIMIT ||
    Buffer.byteLength(
      JSON.stringify([map.planEffects, map.planBacklogIntents]),
    ) > EFFECT_BYTES;
  prune(map, now, false);
  if (overLimit()) {
    prune(map, now, true);
    if (overLimit())
      throw new RoomRuleError(
        "plan effect storage limit reached: too many open plan letters in this workspace; ask the human to complete or cancel plans that are no longer worked on",
      );
  }
  // Бюджет считается только по письмам самого плана (по `messageId` эффектов) и отдельно для каждой комнаты: письма
  // «застрял», роя и прочие письма `parley` его не тратят. Окно — запрос `sinceAt` (спека хранилища 6.2).
  const planLetterIds = new Set<string>();
  for (const row of map.planEffects)
    if (row.messageId !== null) planLetterIds.add(row.messageId);
  const recentQuery = {
    from: PARLEY,
    sinceAt: new Date(now - WINDOW_MS).toISOString(),
  };
  const recentCount = letters.count(recentQuery);
  const used = new Map<string, number>();
  const earliest = new Map<string, number>();
  const spend = (roomId: string, sentAt: number): void => {
    used.set(roomId, (used.get(roomId) ?? 0) + 1);
    earliest.set(roomId, Math.min(earliest.get(roomId) ?? sentAt, sentAt));
  };
  if (recentCount > 0)
    for (const row of letters.query({ ...recentQuery, limit: recentCount }))
      if (row.roomId !== null && planLetterIds.has(row.id))
        spend(row.roomId, Date.parse(row.at));
  for (const value of map.planEffects) {
    if (value.status === "cancelled") continue;
    if (!currentPlanEffect(map, value, (id) => letters.byId(id))) {
      value.status = "cancelled";
      // Текст эффекта больше не нужен: письмо, если оно ушло, хранит его само (спека хранилища 6.2).
      settleEffectText(value);
      // Отправленное письмо отменённого эффекта перестаёт быть непрочитанным у адресата (спека хранилища 6.2).
      if (value.messageId !== null) letters.effectCancelled(value.messageId);
      continue;
    }
    if (value.status !== "queued" || (used.get(value.roomId) ?? 0) >= planLetterBudget) continue;
    // Эффект в очереди всегда с текстом: его проверяет `validatePlanEffects`.
    const text = value.text;
    if (text === undefined) throw new RoomRuleError("plan effect text is unavailable");
    const message = letters.add({
      from: PARLEY,
      roomId: value.roomId,
      to: [value.target],
      text,
      kind: "note",
      at,
    });
    value.status = "sent";
    value.messageId = message.id;
    // Письмо отправлено: текст остаётся в нём, а эффекту хватает хэша (спека хранилища 6.2).
    settleEffectText(value);
    spend(value.roomId, now);
  }
  const queued = map.planEffects.filter(
    (row) => row.status === "queued",
  ).length;
  // Место освободится, когда уйдёт из окна самое раннее письмо плана в комнате, где эффекты ждут очереди.
  const waiting = new Set(
    map.planEffects.filter((row) => row.status === "queued").map((row) => row.roomId),
  );
  const nextDueAt = queued
    ? Math.max(
        now + 1,
        Math.min(
          ...[...waiting].flatMap((roomId) => {
            const first = earliest.get(roomId);
            return first === undefined ? [] : [first + WINDOW_MS];
          }),
          now + WINDOW_MS,
        ),
      )
    : null;
  return {
    changed:
      before !==
      JSON.stringify([
        map.plans,
        map.planExports,
        map.planEffects,
        map.planBacklogIntents,
      ]),
    queued,
    nextDueAt,
  };
}
/** Only validated current owned messages escape restart's ordinary stale-unread suppression. */
export function resumablePlanLetter(
  map: WorkMap,
  message: Message,
  recipient: string,
  byId: (id: string) => Message | undefined,
): boolean {
  return (map.planEffects ?? []).some(
    (value) =>
      value.status === "sent" &&
      value.target === recipient &&
      planEffectOwnsLetter(value, message) &&
      currentPlanEffect(map, value, byId),
  );
}
export function cancelledPlanLetter(
  map: WorkMap,
  message: Message,
  byId: (id: string) => Message | undefined,
): boolean {
  return (map.planEffects ?? []).some(
    (value) =>
      planEffectOwnsLetter(value, message) &&
      (value.status === "cancelled" || !currentPlanEffect(map, value, byId)),
  );
}
export function validatePlanEffects(map: WorkMap): void {
  const effects = map.planEffects ?? [];
  const closures = map.planBacklogIntents ?? [];
  if (
    !Array.isArray(effects) ||
    !Array.isArray(closures) ||
    effects.length > EFFECT_LIMIT ||
    closures.length > EFFECT_LIMIT ||
    Buffer.byteLength(JSON.stringify([effects, closures])) > EFFECT_BYTES
  )
    throw new Error("invalid plan effects");
  const keys = new Set<string>();
  for (const value of effects) {
    if (
      !value ||
      !bounded(value.key, 4096) ||
      keys.has(value.key) ||
      !id(value.roomId, "r") ||
      (value.planId !== null && !id(value.planId, "pl")) ||
      !safe(value.rev) ||
      (value.item !== null && (!safe(value.item) || value.item === 0)) ||
      !KINDS.includes(value.kind) ||
      ["ready", "verify", "returned", "blocked"].includes(value.kind) !==
        (value.item !== null) ||
      (value.kind === "mode"
        ? value.planId !== null || value.rev !== 0
        : value.planId === null) ||
      !bounded(value.occurrence, 2048) ||
      !id(value.target, "s") ||
      !effectTextShape(value) ||
      !date(value.createdAt) ||
      !["queued", "sent", "cancelled"].includes(value.status) ||
      (value.messageId !== null && !id(value.messageId, "m")) ||
      (value.status === "queued" && value.messageId !== null) ||
      (value.status === "sent" && value.messageId === null) ||
      value.key !== effectKey(value)
    )
      throw new Error("invalid plan effect");
    keys.add(value.key);
  }
  keys.clear();
  for (const value of closures) {
    if (
      !value ||
      !id(value.planId, "pl") ||
      !safe(value.rev) ||
      !bounded(value.backlogId, 128) ||
      !/^b-\d{3,}$/.test(value.backlogId) ||
      !date(value.completedAt) ||
      value.key !==
        `${value.planId}/${value.rev}/${value.backlogId}/${value.completedAt}` ||
      keys.has(value.key) ||
      !completionProof(map, value) ||
      !["pending", "written", "conflict", "withdrawn"].includes(value.status) ||
      (value.expectedVersion === undefined) !==
        (value.itemFingerprint === undefined) ||
      (value.expectedVersion !== undefined &&
        (!value.expectedVersion ||
          !bounded(value.expectedVersion, 512) ||
          !bounded(value.itemFingerprint, 64) ||
          !/^[a-f0-9]{64}$/.test(value.itemFingerprint))) ||
      (value.code !== undefined &&
        !["backlog-conflict", "backlog-unavailable"].includes(value.code))
    )
      throw new Error("invalid plan backlog intent");
    keys.add(value.key);
  }
}
/** Semantic source proof excludes only completion markers, which this exact captured intent writes. */
export function backlogItemFingerprint(item: {
  title: string;
  details: string;
  section: string | null;
  taken?: string;
  by?: string;
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        item.title,
        item.details,
        item.section,
        item.taken ?? null,
        item.by ?? null,
      ]),
    )
    .digest("hex");
}

export interface PlanEffectsIO {
  readMap(projectPath: string, workId: string): Promise<WorkMap>;
  updateMap(
    projectPath: string,
    workId: string,
    mutate: (map: WorkMap) => void,
    options?: UpdateMapOptions,
  ): Promise<WorkMap>;
  readBacklog(projectPath: string): Promise<BacklogDocument>;
  completeBacklogItem(
    projectPath: string,
    id: string,
    done: string,
    options?: BacklogWriteOptions,
  ): Promise<BacklogWriteResult>;
}
export interface PlanBacklogFlushResult {
  written: string[];
  failed: {
    planId: string;
    rev: number;
    backlogId: string;
    code: "backlog-conflict" | "backlog-unavailable";
  }[];
}
function completionProof(map: WorkMap, value: PlanBacklogIntent): boolean {
  return (
    map.plans?.some(
      (plan) =>
        plan.id === value.planId &&
        plan.rev === value.rev &&
        plan.status === "completed" &&
        plan.completedAt === value.completedAt &&
        plan.backlog.includes(value.backlogId),
    ) ?? false
  );
}
class NoPlanChange extends Error {}
async function updateIntent(
  io: PlanEffectsIO,
  projectPath: string,
  workId: string,
  captured: PlanBacklogIntent,
  mutate: (value: PlanBacklogIntent) => void,
): Promise<void> {
  try {
    await io.updateMap(
      projectPath,
      workId,
      (map) => {
        const value = map.planBacklogIntents?.find(
          (row) => row.key === captured.key,
        );
        if (
          !value ||
          isSettledIntent(value) ||
          !completionProof(map, value)
        )
          throw new NoPlanChange();
        const before = JSON.stringify(value);
        mutate(value);
        if (before === JSON.stringify(value)) throw new NoPlanChange();
      },
      { touch: false },
    );
  } catch (error) {
    if (!(error instanceof NoPlanChange)) throw error;
  }
}
/** Общая папка проекта, чьи карточки в базе; `null` — они в файлах. Папку не разобрать — причину назовёт запись файла. */
async function storedCards(projectPath: string): Promise<string | null> {
  const [{ workDb }, { taskProjectPath }, { dbTaskProject }] =
    await Promise.all([
      import("./db.js"),
      import("./task-events.js"),
      import("./task-backlog-view.js"),
    ]);
  try {
    const shared = await taskProjectPath(projectPath);
    return dbTaskProject(workDb(), shared) ? shared : null;
  } catch {
    return null;
  }
}
/**
 * Итог плана для карточек в базе. Подтверждение намерения и карточка пишутся одной транзакцией, поэтому повтор после
 * сбоя видит либо оба изменения, либо ни одного, а записанное намерение второй раз не исполняется.
 */
async function flushPlanTasks(
  projectPath: string,
  workId: string,
  shared: string,
  excludedKeys?: ReadonlySet<string>,
): Promise<PlanBacklogFlushResult> {
  const { readMap, updateMap } = await import("./store.js");
  const { finishPlanTask, isPlanTaskWithdrawn } = await import("./task-commands.js");
  const { TaskStoreError } = await import("./task-store.js");
  const { dbTaskProject } = await import("./task-backlog-view.js");
  const db = (await import("./db.js")).workDb();
  const result: PlanBacklogFlushResult = { written: [], failed: [] };
  const write = (key: string, mutate: (map: WorkMap, intent: PlanBacklogIntent) => void) =>
    updateMap(
      projectPath,
      workId,
      (map) => {
        const intent = map.planBacklogIntents?.find((row) => row.key === key);
        if (!intent || isSettledIntent(intent)) throw new NoPlanChange();
        const before = JSON.stringify(intent);
        mutate(map, intent);
        if (before === JSON.stringify(intent)) throw new NoPlanChange();
      },
      { touch: false },
    ).catch((error: unknown) => {
      if (!(error instanceof NoPlanChange)) throw error;
    });
  for (const { key, planId, rev, backlogId, status } of (
    await readMap(projectPath, workId)
  ).planBacklogIntents ?? []) {
    // Конфликт сам не повторяется, но карточка, отозванная человеком, плану уже не вернётся: такое намерение кончено.
    const excluded = excludedKeys?.has(key) ?? false;
    if (excluded && status !== "conflict") continue;
    try {
      await write(key, (map, intent) => {
        const project = dbTaskProject(db, shared);
        if (!project) throw new Error("task project moved");
        const plan = map.plans?.find((row) => row.id === planId);
        if (!plan || !completionProof(map, intent))
          throw new TaskStoreError("task-conflict");
        // Итог появляется только с решением человека о завершении; план-чеклист завершается без него.
        const accepted = plan.completionSummary !== null;
        const held = { projectPath, workId, plan };
        if (isPlanTaskWithdrawn(db, project, held, backlogId)) intent.status = "withdrawn";
        else if (excluded) throw new NoPlanChange();
        else {
          finishPlanTask(db, project, held, backlogId, accepted);
          intent.status = "written";
        }
        delete intent.code;
      });
      if (!excluded) result.written.push(key);
    } catch (error) {
      if (excluded) continue;
      const conflict =
        error instanceof TaskStoreError &&
        ["task-conflict", "task-not-found"].includes(error.code);
      const code = conflict ? "backlog-conflict" : "backlog-unavailable";
      await write(key, (_map, intent) => {
        intent.status = conflict ? "conflict" : "pending";
        intent.code = code;
      }).catch(() => {
        /* The original durable intent survives an acknowledgement/storage failure. */
      });
      result.failed.push({ planId, rev, backlogId, code });
    }
  }
  return result;
}
/** Map preparation/ack and shared Markdown write are separate sequential transactions.
 * A persisted pre-write version proves safe retry; changed unchecked data is never blindly rebased.
 */
export async function flushPlanBacklog(
  projectPath: string,
  workId: string,
  options: {
    io?: PlanEffectsIO;
    excludedKeys?: ReadonlySet<string>;
    writesTasks?: boolean;
  } = {},
): Promise<PlanBacklogFlushResult> {
  const stored = options.io ? null : await storedCards(projectPath);
  // Карточки в базе меняет только хост: другой процесс оставляет намерение ему.
  if (stored)
    return options.writesTasks
      ? flushPlanTasks(projectPath, workId, stored, options.excludedKeys)
      : { written: [], failed: [] };
  const io: PlanEffectsIO = options.io ?? {
    ...(await import("./store.js")),
    ...(await import("./backlog.js")),
  };
  const initial = await io.readMap(projectPath, workId);
  const result: PlanBacklogFlushResult = { written: [], failed: [] };
  for (const captured of initial.planBacklogIntents?.filter(
    (row) => !isSettledIntent(row) && !options.excludedKeys?.has(row.key),
  ) ?? []) {
    let conflict = false;
    let value = captured;
    try {
      if (!completionProof(initial, captured))
        throw new RoomRuleError("completion proof changed");
      let document = await io.readBacklog(projectPath);
      let item = document.items.find((row) => row.id === value.backlogId);
      if (!item) {
        conflict = true;
        throw new RoomRuleError("backlog item changed");
      }
      if (value.expectedVersion === undefined && item.checked) {
        // Another flusher must persist its preparation before its Markdown write; reread that proof.
        const latest = await io.readMap(projectPath, workId);
        const prepared = latest.planBacklogIntents?.find(
          (row) => row.key === captured.key,
        );
        if (prepared && completionProof(latest, prepared)) {
          if (prepared.status === "written") {
            result.written.push(prepared.key);
            continue;
          }
          value = prepared;
        }
        if (value.expectedVersion === undefined) {
          conflict = true;
          throw new RoomRuleError("backlog item was already closed");
        }
      }
      if (value.expectedVersion === undefined) {
        const expectedVersion = document.version;
        const itemFingerprint = backlogItemFingerprint(item);
        await updateIntent(io, projectPath, workId, captured, (current) => {
          if (current.expectedVersion !== undefined) return;
          current.expectedVersion = expectedVersion;
          current.itemFingerprint = itemFingerprint;
          current.status = "pending";
          delete current.code;
        });
        const current = await io.readMap(projectPath, workId);
        const prepared = current.planBacklogIntents?.find(
          (row) => row.key === captured.key,
        );
        if (!prepared || !completionProof(current, prepared))
          throw new RoomRuleError("completion proof changed");
        if (prepared.status === "written") {
          result.written.push(prepared.key);
          continue;
        }
        value = prepared;
        document = await io.readBacklog(projectPath);
        item = document.items.find((row) => row.id === value.backlogId);
      }
      const done = value.completedAt.slice(0, 10);
      if (
        !item ||
        backlogItemFingerprint(item) !== value.itemFingerprint ||
        (item.checked
          ? item.done !== done
          : document.version !== value.expectedVersion)
      ) {
        conflict = true;
        throw new RoomRuleError("backlog item changed");
      }
      if (!item.checked)
        // Завершение плана подтверждает человек.
        await io.completeBacklogItem(projectPath, value.backlogId, done, {
          actor: "human",
          expectedVersion: value.expectedVersion!,
        });
      await updateIntent(io, projectPath, workId, value, (current) => {
        if (
          current.expectedVersion !== value.expectedVersion ||
          current.itemFingerprint !== value.itemFingerprint
        )
          throw new RoomRuleError("completion proof changed");
        current.status = "written";
        delete current.code;
      });
      result.written.push(value.key);
    } catch (error) {
      // A concurrent writer or a lost write reply may have committed this exact prepared intent.
      // Confirm its original semantic payload and completion date; never rebase unchecked data.
      const nativeConflict =
        error instanceof (await import("./store.js")).SharedStateError &&
        error.code === "backlog-conflict";
      if (nativeConflict) {
        conflict = true;
        try {
          const latest = await io.readMap(projectPath, workId);
          const prepared = latest.planBacklogIntents?.find(
            (row) => row.key === captured.key,
          );
          if (prepared && completionProof(latest, prepared)) {
            if (prepared.status === "written") {
              result.written.push(prepared.key);
              continue;
            }
            if (prepared.expectedVersion !== undefined) {
              const document = await io.readBacklog(projectPath);
              const item = document.items.find(
                (row) => row.id === prepared.backlogId,
              );
              if (
                item?.checked &&
                item.done === prepared.completedAt.slice(0, 10) &&
                backlogItemFingerprint(item) === prepared.itemFingerprint
              ) {
                await updateIntent(
                  io,
                  projectPath,
                  workId,
                  prepared,
                  (current) => {
                    current.status = "written";
                    delete current.code;
                  },
                );
                result.written.push(prepared.key);
                continue;
              }
            }
          }
        } catch {
          /* Keep the original intent available when acknowledgement cannot be recorded. */
        }
      }
      const code = conflict
        ? ("backlog-conflict" as const)
        : ("backlog-unavailable" as const);
      try {
        await updateIntent(io, projectPath, workId, captured, (value) => {
          value.status = conflict ? "conflict" : "pending";
          value.code = code;
        });
      } catch {
        /* The original durable intent survives an acknowledgement/storage failure. */
      }
      result.failed.push({
        planId: captured.planId,
        rev: captured.rev,
        backlogId: captured.backlogId,
        code,
      });
    }
  }
  return result;
}
export interface PlanEffectsSummary {
  queued: number;
  pendingSnapshots: number;
  pendingBacklog: number;
  conflictCount: number;
  conflicts: (
    | {
        planId: string;
        rev: number;
        backlogId: string;
        code: "backlog-conflict" | "backlog-unavailable";
      }
    | {
        planId: string;
        rev: number;
        code: "snapshot-conflict" | "snapshot-unavailable";
      }
  )[];
}
export function summarizePlanEffects(map: WorkMap): PlanEffectsSummary {
  const conflicts = (map.planBacklogIntents ?? []).filter(
    (row) => row.code !== undefined,
  );
  return {
    queued: (map.planEffects ?? []).filter((row) => row.status === "queued")
      .length,
    pendingSnapshots: (map.planExports ?? []).filter(
      (row) => row.status === "pending",
    ).length,
    pendingBacklog: (map.planBacklogIntents ?? []).filter(
      (row) => !isSettledIntent(row),
    ).length,
    conflictCount: conflicts.length,
    conflicts: conflicts.slice(0, 100).map((row) => ({
      planId: row.planId,
      rev: row.rev,
      backlogId: row.backlogId,
      code: row.code!,
    })),
  };
}
/** Always invoked after updateMap returns; snapshot bytes remain the accepted captured revision. */
export async function flushPlanEffects(
  projectPath: string,
  workId: string,
  options: {
    excludedSnapshotFiles?: ReadonlySet<string>;
    excludedBacklogKeys?: ReadonlySet<string>;
    /** Хост: ему можно менять карточки в базе. */
    writesTasks?: boolean;
  } = {},
): Promise<{
  effects: PlanEffectsSummary;
  backlogFailures?: PlanBacklogFlushResult["failed"];
  snapshotFailures: {
    file: string;
    code: "snapshot-conflict" | "snapshot-invalid" | "snapshot-write-failed";
  }[];
}> {
  const snapshots = await (
    await import("./plan-snapshots.js")
  ).flushPlanSnapshots(projectPath, workId, {
    ...(options.excludedSnapshotFiles
      ? { excludedFiles: options.excludedSnapshotFiles }
      : {}),
  });
  const backlog = await flushPlanBacklog(projectPath, workId, {
    ...(options.excludedBacklogKeys
      ? { excludedKeys: options.excludedBacklogKeys }
      : {}),
    ...(options.writesTasks ? { writesTasks: true } : {}),
  });
  const map = await (await import("./store.js")).readMap(projectPath, workId);
  return {
    effects: summarizePlanEffects(map),
    snapshotFailures: snapshots.failed,
    backlogFailures: backlog.failed,
  };
}
