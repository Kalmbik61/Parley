import type { LetterTx } from "./letter-store.js";
import { maxNumber } from "./map.js";
import {
  addSystemMessage,
  isMember,
  isRoomClosed,
  liveLead,
  AUTONOMOUS_REMOVED,
  requireOpenRoom,
  requireUnarchivedRoom,
  RoomRuleError,
} from "./rooms.js";
import { capturePlanSnapshot } from "./plan-snapshots.js";
import {
  amendmentChanges,
  planItemReady as ready,
  planItemSatisfied,
  planSubmission,
} from "./plan-state.js";
import { isEngineSession } from "./own-session.js";
import { hasDigestOnly } from "./stored-texts.js";
import { ENGINE, HUMAN } from "./types.js";
import type {
  AutonomousDraft,
  PlanDraft,
  PlanEvidence,
  PlanItem,
  PlanItemStatus,
  Room,
  RoomMode,
  RoomPlan,
  WorkMap,
} from "./types.js";

// `planItemSatisfied` живёт в plan-state.ts (источник один); отсюда его по-прежнему импортируют остальные модули.
export { planItemSatisfied } from "./plan-state.js";

export class PlanConflictError extends Error {
  constructor(message = "plan revision or status changed") {
    super(message);
    this.name = "PlanConflictError";
  }
}
export const PLAN_ITEM_MAX = 30;
export const PLAN_TEXT_MAX = 10_000;
/** Сколько последних сдач хранит пункт и до скольких знаков режется текст улик старых сдач. */
export const PLAN_SUBMISSIONS_MAX = 5;
export const PLAN_OLD_EVIDENCE_MAX = 2_000;
/** Сколько путей улик и до скольких знаков каждый путь хранит старая сдача. */
export const PLAN_OLD_ARTIFACTS_MAX = 10;
const PLAN_OLD_ARTIFACT_PATH_MAX = 300;
const text = (value: string, required = true): boolean =>
  typeof value === "string" &&
  (!required || !!value.trim()) &&
  value.length <= PLAN_TEXT_MAX &&
  !value.includes("\0") &&
  Buffer.from(value, "utf8").toString("utf8") === value;
export function planRoom(map: WorkMap, roomId: string): Room {
  const room = map.rooms.find((room) => room.id === roomId);
  if (!room) throw new RoomRuleError("room is not in the map");
  return room;
}
function participant(
  map: WorkMap,
  room: Room,
  actor: string,
  mode = room.mode,
): boolean {
  if (actor === ENGINE) return mode === "autonomous";
  return (
    actor === HUMAN ||
    (isMember(room, actor) &&
      map.sessions.some(
        (session) => session.id === actor && session.lifecycle !== "closed",
      ))
  );
}
/** Названный проверяющий недоступен: сессия закрыта или не в комнате (HUMAN доступен всегда). */
export function planVerifierUnavailable(
  map: WorkMap,
  room: Room,
  item: PlanItem,
): boolean {
  return item.verifier !== null && !participant(map, room, item.verifier);
}
export function requirePlanLead(map: WorkMap, room: Room, actor: string): void {
  if (
    isRoomClosed(map, room) ||
    !participant(map, room, actor) ||
    liveLead(map, room) !== actor
  )
    throw new RoomRuleError("only the live room lead can propose a plan");
}
function liveOwner(
  map: WorkMap,
  room: Room,
  actor: string,
  mode = room.mode,
): boolean {
  return actor !== HUMAN && participant(map, room, actor, mode);
}
const current = (plan: RoomPlan): boolean =>
  plan.status === "active" || plan.status === "completing";
export function activeRoomPlan(
  map: WorkMap,
  roomId: string,
): RoomPlan | undefined {
  return map.plans?.find((plan) => plan.roomId === roomId && current(plan));
}

/**
 * Clone only mutated domain state: failures leave the caller's map unchanged. Letters are not part of the draft: a body
 * that writes them is run in `letters.savepoint`, so a failure takes them back too (storage spec 6.2).
 */
function edit<T>(map: WorkMap, body: (draft: WorkMap) => T, letters?: LetterTx): T {
  const draft: WorkMap = {
    ...map,
    work: { ...map.work },
    rooms: structuredClone(map.rooms),
    plans: structuredClone(map.plans ?? []),
    planExports: structuredClone(map.planExports ?? []),
  };
  const result = letters === undefined ? body(draft) : letters.savepoint(() => body(draft));
  map.work = draft.work;
  map.rooms = draft.rooms;
  map.plans = draft.plans!;
  map.planExports = draft.planExports!;
  return result;
}
function validateDraft(
  map: WorkMap,
  room: Room,
  input: PlanDraft,
  decisionTextLength = 0,
): PlanItem[] {
  if (
    !input ||
    !["checklist", "verified", "autonomous"].includes(input.mode) ||
    !text(input.goal) ||
    !Array.isArray(input.items) ||
    input.items.length < 1 ||
    input.items.length > PLAN_ITEM_MAX
  )
    throw new RoomRuleError("invalid plan");
  const items: PlanItem[] = [];
  const ids = new Set<number>();
  let size = input.goal.length + decisionTextLength;
  for (const item of input.items) {
    if (
      !item ||
      !Number.isSafeInteger(item.id) ||
      item.id < 1 ||
      ids.has(item.id) ||
      !text(item.title) ||
      !text(item.scope) ||
      !liveOwner(map, room, item.owner, input.mode) ||
      (input.mode !== "autonomous" && item.verifier === ENGINE) ||
      (input.mode === "autonomous" &&
        (item.owner !== ENGINE || item.verifier !== ENGINE))
    )
      throw new RoomRuleError("invalid plan item or owner");
    ids.add(item.id);
    const after = item.after ?? [];
    const criteria = input.mode !== "checklist" ? (item.criteria ?? []) : [];
    if (
      !Array.isArray(after) ||
      after.length > PLAN_ITEM_MAX ||
      after.some((id) => !Number.isSafeInteger(id) || id < 1) ||
      new Set(after).size !== after.length ||
      !Array.isArray(criteria) ||
      criteria.length > 10 ||
      criteria.some((value) => !text(value))
    )
      throw new RoomRuleError("invalid dependencies or criteria");
    let verifier: string | null = null;
    if (input.mode !== "checklist") {
      if (!criteria.length)
        throw new RoomRuleError("verified items need criteria");
      verifier = item.verifier ?? liveLead(map, room);
      if (
        input.mode !== "autonomous" &&
        verifier === item.owner &&
        [...new Set([...room.members, room.creator])].filter((id) =>
          liveOwner(map, room, id),
        ).length === 1
      )
        verifier = HUMAN;
      if (
        verifier === null ||
        (verifier === item.owner && input.mode !== "autonomous") ||
        !participant(map, room, verifier, input.mode)
      )
        throw new RoomRuleError(
          "verifier must be an independent live participant or human",
        );
    }
    size +=
      item.title.length +
      item.scope.length +
      criteria.reduce((sum, value) => sum + value.length, 0);
    items.push({
      id: item.id,
      title: item.title,
      owner: item.owner,
      scope: item.scope,
      after: [...after].sort((a, b) => a - b),
      criteria: [...criteria],
      verifier,
      status: "waiting",
      evidence: null,
      note: null,
      log: [],
    });
  }
  if (
    size > PLAN_TEXT_MAX ||
    (input.backlog !== undefined &&
      (!Array.isArray(input.backlog) ||
        input.backlog.length > 30 ||
        input.backlog.some((id) => !/^b-\d{3,}$/.test(id)) ||
        new Set(input.backlog).size !== input.backlog.length))
  )
    throw new RoomRuleError("plan text or backlog limit");
  const visited = new Set<number>();
  const pending = new Set<number>();
  const visit = (id: number): void => {
    if (pending.has(id)) throw new RoomRuleError("plan dependency cycle");
    if (visited.has(id)) return;
    const item = items.find((item) => item.id === id);
    if (!item) throw new RoomRuleError("missing dependency");
    pending.add(id);
    for (const after of item.after) visit(after);
    pending.delete(id);
    visited.add(id);
  };
  for (const item of items) visit(item.id);
  return items;
}
/** Проверка входа канала без записи карты и резервирования идентификатора плана. */
export function validateAutonomousDraft(
  map: WorkMap,
  roomId: string,
  from: string,
  input: PlanDraft & { autonomous: AutonomousDraft },
  decisionTextLength = 0,
): void {
  if (input?.mode !== "autonomous")
    throw new RoomRuleError("invalid autonomous draft");
  proposedRoomPlan(
    structuredClone(map),
    roomId,
    from,
    input,
    decisionTextLength,
  );
  const object = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === "object" && !Array.isArray(value);
  const positive = (value: unknown): boolean =>
    Number.isSafeInteger(value) && Number(value) > 0;
  const auto = input.autonomous;
  const limits = [
    "attemptsPerItem",
    "repairWaves",
    "minutesPerAttempt",
    "sessions",
    "concurrent",
  ];
  if (
    !object(auto) ||
    Object.keys(auto).some(
      (key) => !["budget", "checks", "coverage"].includes(key),
    ) ||
    !object(auto.budget) ||
    Object.keys(auto.budget).length !== limits.length ||
    !limits.every((key) =>
      positive((auto.budget as unknown as Record<string, unknown>)[key]),
    ) ||
    !Array.isArray(auto.checks) ||
    auto.checks.length > 10_000 ||
    !object(auto.coverage)
  )
    throw new RoomRuleError("invalid autonomous budget, checks or coverage");
  const checks = new Map<string, number>();
  for (const check of auto.checks) {
    if (
      !object(check) ||
      Object.keys(check).some(
        (key) =>
          !["id", "item", "argv", "cwd", "env", "inputs", "timeoutMs"].includes(
            key,
          ),
      ) ||
      !text(check.id) ||
      check.id === "verifier" ||
      checks.has(check.id) ||
      !input.items.some((item) => item.id === check.item) ||
      !Array.isArray(check.argv) ||
      !check.argv.length ||
      !check.argv.every((arg) => text(arg, false)) ||
      !text(check.argv[0]!) ||
      !text(check.cwd) ||
      !object(check.env) ||
      Object.entries(check.env).some(
        ([key, value]) =>
          !text(key) || typeof value !== "string" || !text(value, false),
      ) ||
      !Array.isArray(check.inputs) ||
      !check.inputs.every((file) => text(file)) ||
      !positive(check.timeoutMs)
    )
      throw new RoomRuleError("invalid autonomous check");
    checks.set(check.id, check.item);
  }
  for (const [id, criteria] of Object.entries(auto.coverage)) {
    const item = input.items.find((item) => String(item.id) === id);
    if (!item || !object(criteria))
      throw new RoomRuleError("invalid autonomous coverage item");
    for (const [index, required] of Object.entries(criteria)) {
      const criterion = Number(index);
      if (
        String(criterion) !== index ||
        !Number.isSafeInteger(criterion) ||
        criterion < 0 ||
        criterion >= item.criteria!.length ||
        !Array.isArray(required) ||
        required.length === 0 ||
        required.some(
          (id) =>
            id !== "verifier" &&
            (typeof id !== "string" || checks.get(id) !== item.id),
        )
      )
        throw new RoomRuleError("invalid autonomous criterion coverage");
    }
  }
  for (const item of input.items)
    for (let criterion = 0; criterion < item.criteria!.length; criterion++)
      if (!auto.coverage[item.id]?.[criterion]?.length)
        throw new RoomRuleError("every autonomous criterion needs coverage");
}
export function proposedRoomPlan(
  map: WorkMap,
  roomId: string,
  from: string,
  input: PlanDraft,
  decisionTextLength = 0,
): RoomPlan {
  const room = requireOpenRoom(map, roomId);
  requirePlanLead(map, room, from);
  if (room.mode === "free" || (room.mode ?? "free") !== input.mode)
    throw new RoomRuleError("plan must match the room mode");
  const items = validateDraft(map, room, input, decisionTextLength);
  const active = activeRoomPlan(map, roomId);
  let id: string;
  let rev: number;
  if (active) {
    if (input.id !== active.id || input.rev !== active.rev)
      throw new PlanConflictError();
    id = active.id;
    rev = active.rev + 1;
  } else {
    if (input.id !== undefined || input.rev !== undefined)
      throw new PlanConflictError();
    // Replacing an unaccepted proposal preserves its reserved plan identity.
    const previous = room.proposal?.plan;
    if (previous?.status === "proposed") {
      id = previous.id;
      rev = previous.rev + 1;
    } else {
      const sequence =
        Math.max(
          map.work.planSeq ?? 0,
          maxNumber(
            (map.plans ?? []).map((plan) => plan.id),
            "pl-",
          ),
        ) + 1;
      if (!Number.isSafeInteger(sequence))
        throw new RoomRuleError("plan identity limit");
      map.work.planSeq = sequence;
      id = `pl-${String(sequence).padStart(2, "0")}`;
      rev = 0;
    }
  }
  return {
    id,
    roomId,
    rev,
    mode: input.mode,
    status: "proposed",
    goal: input.goal,
    items,
    backlog: [...(input.backlog ?? [])],
    acceptedAt: null,
    completedAt: null,
    cancelledAt: null,
    completionSummary: null,
  };
}
export function planItemsComplete(plan: RoomPlan): boolean {
  if (plan.mode === "autonomous") {
    const a = plan.autonomous;
    if (
      !a ||
      plan.items.some((item) => item.status !== "verified") ||
      a.halted ||
      a.integration.suspended ||
      a.integration.candidateHead ||
      a.integration.queue.length ||
      a.ops.some((op) => op.state === "intended") ||
      a.budget.reservations.length ||
      a.attempts.some((attempt) =>
        ["starting", "running", "submitted", "checking", "accepted", "queued"].includes(
          attempt.status,
        ),
      )
    )
      return false;
  }
  return plan.items.every((item) => planItemSatisfied(plan, item));
}
function log(
  item: PlanItem,
  by: string,
  status: PlanItemStatus,
  note: string | null,
  at: string,
): void {
  item.status = status;
  item.note = note;
  if (status !== "done") delete item.acceptedChecklistRevision;
  item.log.push({ by, status, note, at });
}
/** Returns the ids of the letters it wrote (the plan's status line, or none). */
function recalculate(map: WorkMap, letters: LetterTx, plan: RoomPlan, at: string): string[] {
  for (const item of plan.items)
    if (item.status === "waiting" || item.status === "ready")
      item.status = ready(plan, item) ? "ready" : "waiting";
  if (plan.status !== "active" || plan.mode === "autonomous") return [];
  if (planItemsComplete(plan)) {
    if (plan.mode === "verified") {
      plan.status = "completing";
      return [
        addSystemMessage(
          map,
          letters,
          plan.roomId,
          `Plan ${plan.id} is ready for completion`,
          at,
        ).id,
      ];
    }
    plan.status = "completed";
    plan.completedAt = at;
    capturePlanSnapshot(map, plan, "completed");
    return [addSystemMessage(map, letters, plan.roomId, `Plan ${plan.id} completed`, at).id];
  }
  return [];
}
export function acceptRoomPlan(
  map: WorkMap,
  letters: LetterTx,
  proposed: RoomPlan,
  at: string,
): void {
  edit(map, (draft) => {
    const room = planRoom(draft, proposed.roomId);
    if (isRoomClosed(draft, room) || (room.mode ?? "free") !== proposed.mode)
      throw new PlanConflictError("room mode or membership changed");
    const validated = validateDraft(draft, room, proposed);
    const existing = activeRoomPlan(draft, room.id);
    if (
      existing
        ? existing.id !== proposed.id || proposed.rev !== existing.rev + 1
        : draft.plans!.some((plan) => plan.id === proposed.id)
    )
      throw new PlanConflictError();
    const plan = { ...structuredClone(proposed), items: validated };
    plan.status = "active";
    plan.acceptedAt = at;
    if (existing) {
      const { changed, promotionExempt } = amendmentChanges(existing, plan);
      for (const item of plan.items) {
        const previous = existing.items.find((old) => old.id === item.id);
        if (previous && !changed.has(item.id)) {
          item.status = previous.status;
          item.evidence = structuredClone(previous.evidence);
          item.note = previous.note;
          item.log = structuredClone(previous.log);
          if (previous.progress)
            item.progress = structuredClone(previous.progress);
          if (previous.submissions)
            item.submissions = structuredClone(previous.submissions);
          if (promotionExempt.has(item.id))
            item.acceptedChecklistRevision = existing.rev;
          else if (previous.acceptedChecklistRevision !== undefined)
            item.acceptedChecklistRevision = previous.acceptedChecklistRevision;
        } else if (previous) {
          if (previous.submissions)
            item.submissions = structuredClone(previous.submissions);
          item.log = [
            ...structuredClone(previous.log),
            {
              by: HUMAN,
              at,
              status: "waiting",
              note: "Assignment changed; previous evidence invalidated.",
            },
          ];
        }
      }
      draft.plans![draft.plans!.indexOf(existing)] = plan;
    } else draft.plans!.push(plan);
    for (const item of plan.items)
      if (item.status === "waiting" || item.status === "ready")
        item.status = ready(plan, item) ? "ready" : "waiting";
    capturePlanSnapshot(
      draft,
      plan,
      "accepted",
      existing?.items.filter(
        (old) => !plan.items.some((item) => item.id === old.id),
      ) ?? [],
    );
    recalculate(draft, letters, plan, at);
  }, letters);
}
function mutablePlan(
  map: WorkMap,
  id: string,
  rev: number,
  actor: string,
): RoomPlan {
  const plan = map.plans?.find((plan) => plan.id === id);
  // Архивная комната отказывает раньше конфликта ревизии: её план отменён при архивации, и «план изменился»
  // агенту ничего бы не объяснил.
  if (plan) requireOpenRoom(map, plan.roomId);
  if (!plan || plan.rev !== rev || !current(plan))
    throw new PlanConflictError();
  const room = planRoom(map, plan.roomId);
  if (isRoomClosed(map, room) || !participant(map, room, actor, plan.mode))
    throw new RoomRuleError("actor must be a live room participant");
  return plan;
}
function itemOf(plan: RoomPlan, id: number): PlanItem {
  const item = plan.items.find((item) => item.id === id);
  if (!item) throw new PlanConflictError("plan item not found");
  return item;
}
/** Границы позиции на пункте (контракт C1): записи, которых нет в `log`, не должны раздувать карту. */
function checkpointFieldsValid(fields: {
  done: string;
  next: string;
  artifacts: string[];
  blocker: string | null;
}): boolean {
  return (
    text(fields.done) &&
    fields.done.length <= 600 &&
    text(fields.next) &&
    fields.next.length <= 300 &&
    Array.isArray(fields.artifacts) &&
    fields.artifacts.length <= 5 &&
    fields.artifacts.every((path) => text(path) && path.length <= 256) &&
    (fields.blocker === null ||
      (text(fields.blocker) && fields.blocker.length <= 300))
  );
}
/** Позиция проверяющего относится к одной проверке: вердикт, сброс пункта и смена режима её снимают. */
function dropVerifierCheckpoint(item: PlanItem): void {
  if (!item.progress) return;
  delete item.progress.verifier;
  if (!item.progress.owner) delete item.progress;
}
/**
 * Сохраняет последнюю позицию владельца (пункт `in_progress`) или независимого проверяющего (пункт сдан, но не
 * подтверждён). Статус, `note`, `log` и `evidence` не трогает: `occurrence` письма `verify` — длина `log`, и запись
 * позиции не должна поднимать новое поручение. Неверная роль или статус — `RoomRuleError` с понятным текстом;
 * `PlanConflictError` только для устаревшей ревизии: `planTool` прячет его текст от агента.
 */
export function savePlanCheckpoint(
  map: WorkMap,
  id: string,
  rev: number,
  itemId: number,
  actor: string,
  input: {
    done: string;
    next: string;
    artifacts?: string[];
    blocker?: string | null;
  },
  at = new Date().toISOString(),
): { role: "owner" | "verifier"; submission: number | null } {
  return edit(map, (draft) => {
    const plan = mutablePlan(draft, id, rev, actor);
    // Пункты автономного плана ведёт движок через attempt_*: позиции там не нужны.
    if (plan.mode === "autonomous")
      throw new RoomRuleError("checkpoints are not used in autonomous plans");
    const item = itemOf(plan, itemId);
    let role: "owner" | "verifier";
    if (actor === item.owner) {
      if (item.status !== "in_progress")
        throw new RoomRuleError(
          ["ready", "returned", "blocked"].includes(item.status)
            ? "start the item with plan_update(in_progress) first"
            : `the item is ${item.status}, not in progress`,
        );
      role = "owner";
    } else if (
      plan.mode === "verified" &&
      actor !== HUMAN &&
      actor === item.verifier
    ) {
      if (item.status !== "done" || planItemSatisfied(plan, item))
        throw new RoomRuleError(
          "the owner has not submitted the item for review",
        );
      role = "verifier";
    } else
      throw new RoomRuleError(
        "only the item owner or its independent verifier can save a checkpoint",
      );
    const fields = {
      done: input.done,
      next: input.next,
      artifacts: input.artifacts ?? [],
      blocker: input.blocker || null,
    };
    if (!checkpointFieldsValid(fields))
      throw new RoomRuleError(
        "invalid checkpoint: done 1..600 characters, next 1..300, up to 5 artifacts of 1..256, blocker up to 300",
      );
    const submission = role === "verifier" ? planSubmission(item) : null;
    item.progress = {
      ...item.progress,
      [role]: {
        by: actor,
        at,
        submission,
        ...fields,
        artifacts: [...fields.artifacts],
      },
    };
    return { role, submission };
  });
}
export function updatePlanItem(
  map: WorkMap,
  id: string,
  rev: number,
  itemId: number,
  actor: string,
  status: "in_progress" | "blocked",
  note?: string,
  at = new Date().toISOString(),
): void {
  edit(map, (draft) => {
    const plan = mutablePlan(draft, id, rev, actor);
    if (plan.mode === "autonomous")
      throw new RoomRuleError("autonomous plan is driven by the engine");
    const item = itemOf(plan, itemId);
    if (
      plan.status !== "active" ||
      !["ready", "in_progress", "returned", "blocked"].includes(item.status) ||
      (status === "in_progress" && !ready(plan, item))
    )
      throw new PlanConflictError();
    if (actor !== HUMAN && actor !== item.owner)
      throw new RoomRuleError("only the owner can update an item");
    if (
      !["in_progress", "blocked"].includes(status) ||
      (note !== undefined && !text(note)) ||
      (status === "blocked" && note === undefined)
    )
      throw new RoomRuleError("blocked items need a note");
    log(item, actor, status, note ?? null, at);
  });
}
export function submitPlanItem(
  map: WorkMap,
  letters: LetterTx,
  id: string,
  rev: number,
  itemId: number,
  actor: string,
  evidence: PlanEvidence,
  at = new Date().toISOString(),
): void {
  edit(map, (draft) => {
    const plan = mutablePlan(draft, id, rev, actor);
    if (plan.mode === "autonomous")
      throw new RoomRuleError("autonomous plan is driven by the engine");
    const item = itemOf(plan, itemId);
    if (
      plan.status !== "active" ||
      !["ready", "in_progress", "returned"].includes(item.status)
    )
      throw new PlanConflictError();
    if (actor !== HUMAN && actor !== item.owner)
      throw new RoomRuleError("only the owner can submit an item");
    if (
      !evidence ||
      !text(evidence.text) ||
      !Array.isArray(evidence.artifacts) ||
      evidence.artifacts.length > 30 ||
      evidence.artifacts.some(
        (file) =>
          typeof file !== "string" ||
          file.length > 1024 ||
          !file ||
          file.includes("\0") ||
          Buffer.from(file, "utf8").toString("utf8") !== file,
      ) ||
      evidence.text.length +
        evidence.artifacts.reduce((sum, file) => sum + file.length, 0) >
        PLAN_TEXT_MAX
    )
      throw new RoomRuleError("invalid evidence");
    item.evidence = structuredClone(evidence);
    const submissions = (item.submissions ??= []);
    for (const older of submissions) {
      older.evidence.text = older.evidence.text.slice(0, PLAN_OLD_EVIDENCE_MAX);
      older.evidence.artifacts = older.evidence.artifacts
        .slice(0, PLAN_OLD_ARTIFACTS_MAX)
        .map((file) => file.slice(0, PLAN_OLD_ARTIFACT_PATH_MAX));
    }
    submissions.push({
      n: (submissions.at(-1)?.n ?? 0) + 1,
      by: actor,
      at,
      evidence: structuredClone(evidence),
      verdict: null,
      verdictBy: null,
      verdictAt: null,
      note: null,
    });
    if (submissions.length > PLAN_SUBMISSIONS_MAX)
      submissions.splice(0, submissions.length - PLAN_SUBMISSIONS_MAX);
    log(item, actor, "done", null, at);
    recalculate(draft, letters, plan, at);
  }, letters);
}
export function verifyPlanItem(
  map: WorkMap,
  letters: LetterTx,
  id: string,
  rev: number,
  itemId: number,
  actor: string,
  verdict: "verified" | "returned",
  note: string,
  at = new Date().toISOString(),
): void {
  edit(map, (draft) => {
    const plan = mutablePlan(draft, id, rev, actor);
    if (plan.mode === "autonomous")
      throw new RoomRuleError("autonomous plan is driven by the engine");
    const item = itemOf(plan, itemId);
    const humanReturn =
      actor === HUMAN &&
      verdict === "returned" &&
      ["done", "verified"].includes(item.status);
    if (
      plan.mode !== "verified" ||
      (!humanReturn && (plan.status !== "active" || item.status !== "done"))
    )
      throw new PlanConflictError();
    const itemRoom = planRoom(draft, plan.roomId);
    // Исполнитель никогда не проверяет свой пункт, даже будучи ведущим: эта проверка первая.
    if (
      actor !== HUMAN &&
      (actor === item.owner ||
        (actor !== item.verifier &&
          !(
            liveLead(draft, itemRoom) === actor &&
            planVerifierUnavailable(draft, itemRoom, item)
          )))
    )
      throw new RoomRuleError(
        "only the independent verifier, or the live lead when that verifier is unavailable, can verify",
      );
    if (!["verified", "returned"].includes(verdict) || !text(note))
      throw new RoomRuleError("verification needs a note");
    log(item, actor, verdict, note, at);
    dropVerifierCheckpoint(item);
    const last = item.submissions?.at(-1);
    // Возврат человека не затирает вердикт проверяющего: у него свои поля.
    if (last)
      Object.assign(
        last,
        humanReturn
          ? { returnedBy: actor, returnedAt: at, returnNote: note }
          : { verdict, verdictBy: actor, verdictAt: at, note },
      );
    if (humanReturn) {
      plan.status = "active";
      plan.completionSummary = null;
      const room = planRoom(draft, plan.roomId);
      if (room.proposal?.kind === "completion") room.proposal = null;
      const invalid = new Set([item.id]);
      let grew = true;
      while (grew) {
        grew = false;
        for (const dependent of plan.items)
          if (
            !invalid.has(dependent.id) &&
            dependent.after.some((id) => invalid.has(id))
          ) {
            invalid.add(dependent.id);
            grew = true;
            dependent.evidence = null;
            dropVerifierCheckpoint(dependent);
            log(
              dependent,
              HUMAN,
              "waiting",
              "Dependency returned; previous evidence invalidated.",
              at,
            );
          }
      }
    }
    recalculate(draft, letters, plan, at);
  }, letters);
}
export function cancelRoomPlan(
  map: WorkMap,
  letters: LetterTx,
  id: string,
  rev: number,
  actor: string,
  at = new Date().toISOString(),
): void {
  edit(map, (draft) => {
    const plan = mutablePlan(draft, id, rev, actor);
    if (actor !== HUMAN)
      throw new RoomRuleError("only the human can cancel a plan");
    cancelPlan(draft, letters, plan, at);
  }, letters);
}
/** Отмена живого плана: статус, слот решения, снимок и строка ленты — общий шаг `cancelRoomPlan` и архивации комнаты. */
function cancelPlan(draft: WorkMap, letters: LetterTx, plan: RoomPlan, at: string): void {
  assertNoRetiredPlan(draft, plan.roomId);
  markCancelled(draft, letters, plan, at);
}
function markCancelled(draft: WorkMap, letters: LetterTx, plan: RoomPlan, at: string): void {
  plan.status = "cancelled";
  plan.cancelledAt = at;
  planRoom(draft, plan.roomId).proposal = null;
  capturePlanSnapshot(draft, plan, "cancelled");
  addSystemMessage(draft, letters, plan.roomId, `Plan ${plan.id} cancelled`, at);
}
/** Незакрытый план снятого режима Autonomous. Решает режим плана, а не комнаты: комнату могли перевести раньше. */
export const openRetiredPlan = (plan: RoomPlan): boolean => plan.mode === "autonomous" && current(plan);
/** Комнату с таким планом нельзя убрать или перевести: за ним стоят сессии и копии, которые закроет `closeRetiredPlan`. */
export function assertNoRetiredPlan(map: WorkMap, roomId: string): void {
  if (map.plans?.some((plan) => plan.roomId === roomId && openRetiredPlan(plan)))
    throw new RoomRuleError("retired-plan-open: close the Autonomous plan first");
}
/**
 * Незакрытые сессии, которые движок завёл для плана. Сессия, созданная перед самым обрывом, в план попасть не успела:
 * её узнают по подписи `<план>/<попытка>/<роль>/<операция>`.
 */
export function retiredPlanSessions(map: WorkMap, plan: RoomPlan): string[] {
  const known = new Set<unknown>([
    ...plan.autonomous!.attempts.flatMap((attempt) => [attempt.worker, attempt.verifier]),
    ...plan.autonomous!.ops
      .filter((op) => op.kind === "create-session")
      .map((op) => op.result?.sessionId),
  ]);
  return map.sessions
    .filter(
      (session) =>
        session.lifecycle !== "closed" &&
        (known.has(session.id) ||
          (isEngineSession(session) && session.label.startsWith(`${plan.id}/`))),
    )
    .map((session) => session.id);
}
/**
 * Человек закрывает план снятого режима. Только запись: сессии уже закрыты, копии удалены (`rooms/retired-plans.ts`).
 * Работа и комната могут быть в архиве. Повтор для закрытого плана ничего не меняет.
 */
export function closeRetiredPlan(
  map: WorkMap,
  letters: LetterTx,
  id: string,
  rev: number,
  at = new Date().toISOString(),
): void {
  edit(map, (draft) => {
    const plan = draft.plans!.find((row) => row.id === id && row.mode === "autonomous");
    if (!plan || plan.rev !== rev) throw new PlanConflictError();
    if (plan.status === "cancelled") return;
    if (!current(plan)) throw new PlanConflictError();
    if (retiredPlanSessions(draft, plan).length > 0)
      throw new RoomRuleError("sessions of the Autonomous plan are still open");
    const note = "Autonomous mode was removed; the human closed the plan.";
    const auto = plan.autonomous!;
    for (const op of auto.ops)
      if (op.state === "intended") {
        op.state = "failed";
        op.settledAt = at;
        op.result = { reason: note };
      }
    auto.budget.reservations = [];
    for (const attempt of auto.attempts)
      if (["starting", "running", "submitted", "checking"].includes(attempt.status)) {
        attempt.status = "aborted";
        attempt.endedAt = at;
        attempt.log.push({ at, by: HUMAN, status: "aborted", note, op: null });
      }
    markCancelled(draft, letters, plan, at);
  }, letters);
}
/**
 * Архивация комнаты (`archiveRoom`) отменяет её живой план так же, как человек (`cancelRoomPlan`), но без ревизии и
 * без проверок участника и «комната жива»: комнату архивирует человек целиком, а у закрытой комнаты живых участников
 * нет вовсе. Плана нет — карта не трогается (`edit` подменил бы `map.rooms` копией).
 */
export function cancelActiveRoomPlan(
  map: WorkMap,
  letters: LetterTx,
  roomId: string,
  at: string,
): void {
  if (activeRoomPlan(map, roomId) === undefined) return;
  edit(map, (draft) => {
    cancelPlan(draft, letters, activeRoomPlan(draft, roomId)!, at);
  }, letters);
}
/**
 * Switches the room mode. Returns the ids of the letters it wrote, in order (none when the mode is already set): a
 * recalculated plan may add its own lines before the "switched the room" line, which is always the last one.
 */
export function setRoomMode(
  map: WorkMap,
  letters: LetterTx,
  roomId: string,
  actor: string,
  mode: RoomMode,
  reason: string,
  options: { confirmCancel?: boolean } = {},
  at = new Date().toISOString(),
): string[] {
  return edit(map, (draft) => {
    const written: string[] = [];
    const room = requireUnarchivedRoom(draft, roomId);
    const previous = room.mode ?? "free";
    const order = ["discussion", "free", "checklist", "verified"];
    if (mode === "autonomous") throw new RoomRuleError(AUTONOMOUS_REMOVED);
    if (!order.includes(mode) || !text(reason) || /[\r\n]/.test(reason))
      throw new RoomRuleError("mode change needs a one-line reason");
    if (actor !== HUMAN) {
      requireOpenRoom(draft, roomId);
      requirePlanLead(draft, room, actor);
      if (order.indexOf(mode) < order.indexOf(previous))
        throw new RoomRuleError("only the human can lower room mode");
    } else if (previous !== "autonomous" && isRoomClosed(draft, room))
      throw new RoomRuleError("room is closed");
    if (previous === mode) return written;
    assertNoRetiredPlan(draft, roomId);
    const plan = activeRoomPlan(draft, roomId);
    if ((mode === "free" || mode === "discussion") && plan) {
      if (!options.confirmCancel)
        throw new RoomRuleError("confirm active plan cancellation");
      plan.status = "cancelled";
      plan.cancelledAt = at;
      capturePlanSnapshot(draft, plan, "cancelled");
    }
    room.mode = mode;
    room.proposal = null;
    if (previous === "verified" && mode === "checklist" && plan) {
      plan.mode = "checklist";
      plan.status = "active";
      for (const item of plan.items) {
        if (item.status === "verified") item.status = "done";
        else if (item.status === "returned") item.status = "in_progress";
        item.criteria = [];
        item.verifier = null;
        delete item.acceptedChecklistRevision;
        dropVerifierCheckpoint(item);
      }
      written.push(...recalculate(draft, letters, plan, at));
    }
    written.push(
      addSystemMessage(
        draft,
        letters,
        roomId,
        `${actor === HUMAN ? "You" : actor} switched the room to ${mode}: ${reason}`,
        at,
      ).id,
    );
    return written;
  }, letters);
}
const OWNER_CLOSED_NOTE = "Owner is closed or deleted.";
/** P23 consumes transitions for delivery; closed owners never retain an actionable assignment. */
export function reconcileRoomPlans(
  map: WorkMap,
  at = new Date().toISOString(),
): void {
  edit(map, (draft) => {
    for (const plan of draft.plans!.filter(current)) {
      // План снятого режима закрывает только человек: у него могли остаться сессии и копии на диске.
      if (plan.mode === "autonomous") continue;
      const room = planRoom(draft, plan.roomId);
      if (isRoomClosed(draft, room)) {
        plan.status = "cancelled";
        plan.cancelledAt = at;
        room.proposal = null;
        capturePlanSnapshot(draft, plan, "cancelled");
        continue;
      }
      for (const item of plan.items) {
        if (liveOwner(draft, room, item.owner, plan.mode)) continue;
        // Сданный пункт ждёт проверяющего: закрытие исполнителя его не блокирует.
        if (item.status === "done") continue;
        if (item.status === "blocked") {
          // Пункт, который 0.32.0 заблокировал при ожидании проверки, возвращается в `done` с прежними уликами.
          const last = item.log[item.log.length - 1];
          if (
            last?.by === "system" &&
            last.status === "blocked" &&
            last.note === OWNER_CLOSED_NOTE &&
            item.log[item.log.length - 2]?.status === "done"
          )
            log(item, "system", "done", null, at);
          continue;
        }
        if (!planItemSatisfied(plan, item))
          log(item, "system", "blocked", OWNER_CLOSED_NOTE, at);
      }
    }
  });
}

export function completeRoomPlan(
  map: WorkMap,
  id: string,
  rev: number,
  action: "accept" | "return",
  summary: string,
  at: string,
): void {
  edit(map, (draft) => {
    const plan = mutablePlan(draft, id, rev, HUMAN);
    if (
      plan.mode !== "verified" ||
      plan.status !== "completing" ||
      !planItemsComplete(plan)
    )
      throw new PlanConflictError();
    if (action === "return") {
      plan.status = "active";
      plan.completionSummary = null;
      return;
    }
    plan.status = "completed";
    plan.completedAt = at;
    plan.completionSummary = summary;
    capturePlanSnapshot(draft, plan, "completed");
  });
}

/** Поле `progress` необязательно: карты без него валидны, а записанные позиции держат те же пределы, что и ввод. */
function storedProgressValid(progress: PlanItem["progress"]): boolean {
  if (progress === undefined) return true;
  if (
    typeof progress !== "object" ||
    progress === null ||
    Array.isArray(progress)
  )
    return false;
  return (["owner", "verifier"] as const).every((role) => {
    const checkpoint = progress[role];
    return (
      checkpoint === undefined ||
      (typeof checkpoint === "object" &&
        checkpoint !== null &&
        typeof checkpoint.by === "string" &&
        !!checkpoint.by &&
        typeof checkpoint.at === "string" &&
        (checkpoint.submission === null ||
          (Number.isSafeInteger(checkpoint.submission) &&
            checkpoint.submission >= 0)) &&
        checkpointFieldsValid(checkpoint))
    );
  });
}

function validSubmissions(value: unknown): boolean {
  // Длину не ограничиваем: запись режет историю до PLAN_SUBMISSIONS_MAX, а длинную чужую читаем как есть.
  if (!Array.isArray(value)) return false;
  const orNull = (field: unknown): boolean =>
    field === null || typeof field === "string";
  return value.every(
    (entry) =>
      !!entry &&
      Number.isSafeInteger(entry.n) &&
      entry.n >= 1 &&
      typeof entry.by === "string" &&
      typeof entry.at === "string" &&
      !!entry.evidence &&
      typeof entry.evidence.text === "string" &&
      Array.isArray(entry.evidence.artifacts) &&
      entry.evidence.artifacts.every((file: unknown) => typeof file === "string") &&
      [null, "verified", "returned"].includes(entry.verdict) &&
      orNull(entry.verdictBy) &&
      orNull(entry.verdictAt) &&
      orNull(entry.note) &&
      [entry.returnedBy, entry.returnedAt, entry.returnNote].every(
        (field: unknown) => field === undefined || orNull(field),
      ),
  );
}

/** Stored historical plans may reference departed participants; validate data, not present-day permissions. */
export function validatePlanStorage(map: WorkMap): void {
  if (
    map.work.planSeq !== undefined &&
    (!Number.isSafeInteger(map.work.planSeq) || map.work.planSeq < 0)
  )
    throw new Error("invalid stored plan sequence");
  if (
    !Array.isArray(map.plans) ||
    map.plans.length > 10_000 ||
    (map.planExports !== undefined &&
      (!Array.isArray(map.planExports) || map.planExports.length > 30_000))
  )
    throw new Error("invalid stored plans");
  const ids = new Set<string>();
  for (const plan of map.plans) {
    if (
      !plan ||
      !/^pl-\d+$/.test(plan.id) ||
      ids.has(plan.id) ||
      !map.rooms.some((room) => room.id === plan.roomId) ||
      !["checklist", "verified", "autonomous"].includes(plan.mode) ||
      !["proposed", "active", "completing", "completed", "cancelled"].includes(
        plan.status,
      ) ||
      !Number.isSafeInteger(plan.rev) ||
      plan.rev < 0 ||
      !text(plan.goal) ||
      !Array.isArray(plan.items) ||
      plan.items.length < 1 ||
      plan.items.length > PLAN_ITEM_MAX ||
      !Array.isArray(plan.backlog) ||
      plan.backlog.some((id) => !/^b-\d{3,}$/.test(id))
    )
      throw new Error("invalid stored plan");
    ids.add(plan.id);
    const itemIds = new Set(plan.items.map((item) => item.id));
    if (itemIds.size !== plan.items.length)
      throw new Error("invalid stored plan item");
    for (const item of plan.items)
      if (
        !Number.isSafeInteger(item.id) ||
        item.id < 1 ||
        !text(item.title) ||
        !text(item.scope) ||
        typeof item.owner !== "string" ||
        !Array.isArray(item.after) ||
        item.after.some((id) => !itemIds.has(id)) ||
        !Array.isArray(item.criteria) ||
        item.criteria.some((value) => !text(value)) ||
        (item.verifier !== null && typeof item.verifier !== "string") ||
        ![
          "waiting",
          "ready",
          "in_progress",
          "done",
          "blocked",
          "verified",
          "returned",
        ].includes(item.status) ||
        !Array.isArray(item.log) ||
        !storedProgressValid(item.progress) ||
        (item.submissions !== undefined && !validSubmissions(item.submissions)) ||
        (item.acceptedChecklistRevision !== undefined &&
          (plan.mode !== "verified" ||
            item.status !== "done" ||
            item.evidence === null ||
            plan.acceptedAt === null ||
            !Number.isSafeInteger(item.acceptedChecklistRevision) ||
            item.acceptedChecklistRevision < 0 ||
            item.acceptedChecklistRevision >= plan.rev))
      )
        throw new Error("invalid stored plan item");
    const seen = new Set<number>();
    const visiting = new Set<number>();
    const visit = (id: number): void => {
      if (visiting.has(id)) throw new Error("stored plan dependency cycle");
      if (seen.has(id)) return;
      visiting.add(id);
      for (const dependency of plan.items.find((item) => item.id === id)!.after)
        visit(dependency);
      visiting.delete(id);
      seen.add(id);
    };
    for (const item of plan.items) visit(item.id);
  }
  for (const room of map.rooms)
    if (
      map.plans.filter((plan) => plan.roomId === room.id && current(plan))
        .length > 1
    )
      throw new Error("multiple active plans in room");
  for (const intent of map.planExports ?? [])
    if (
      !intent ||
      typeof intent.file !== "string" ||
      !/^w-\d+-r-\d+-pl-\d+-rev-\d+-(accepted|completed|cancelled)\.md$/.test(
        intent.file,
      ) ||
      !["pending", "written"].includes(intent.status) ||
      (!hasDigestOnly(intent) &&
        (typeof intent.content !== "string" ||
          Buffer.byteLength(intent.content) > 1024 * 1024))
    )
      throw new Error("invalid snapshot intent");
}
