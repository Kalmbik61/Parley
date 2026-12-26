import { mkdtemp, mkdir, realpath, rm } from "node:fs/promises";
import path from "node:path";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import {
  createTask,
  createWork,
  openTaskProject,
  readOpenRun,
  readTaskByNumber,
  releaseTask,
  takeTask,
  workDb,
  updateMap,
  readStoredMap,
  addSession,
  addRoom,
  HUMAN,
  setProposal,
  resolveProposal,
  submitPlanItem,
  verifyPlanItem,
  proposeCompletion,
  summarizePlanEffects,
  PARLEY,
  SYSTEM,
} from "@parley/core";
import type { RequestInfo } from "../context.js";
import { createPlanHandlers } from "./rooms.js";
import { createPlanEffectsService } from "../rooms/plan-effects.js";
import { resolveRoomProposal } from "../rooms/rooms-service.js";
let root: string;
let project: string;
let workId: string;
let previous: string | undefined;
beforeEach(async () => {
  root = await realpath(await mkdtemp("/private/tmp/parley-human-plan-"));
  project = path.join(root, "project");
  await mkdir(project);
  await mkdir(path.join(root, "home"));
  previous = process.env.PARLEY_HOME;
  process.env.PARLEY_HOME = path.join(root, "home");
  workId = (await createWork(project, { title: "Plan" })).work.id;
  await updateMap(project, workId, (map) => {
    for (const label of ["Lead", "Owner", "Verifier"])
      addSession(map, { provider: "codex", label, task: "Fixture" });
    addRoom(map, {
      creator: HUMAN,
      members: ["s-01", "s-02", "s-03"],
      title: "Plan",
      lead: "s-01",
      mode: "verified",
    });
  });
});
afterEach(async () => {
  if (previous === undefined) delete process.env.PARLEY_HOME;
  else process.env.PARLEY_HOME = previous;
  await rm(root, { recursive: true, force: true });
});
async function accept() {
  await updateMap(project, workId, (map, letters) => {
    const p = setProposal(map, "r-01", "s-01", "Decision", undefined, {
      plan: {
        mode: "verified",
        goal: "Done",
        items: [
          {
            id: 1,
            title: "Work",
            owner: "s-02",
            scope: "src",
            criteria: ["Measured"],
            verifier: "s-03",
          },
        ],
      },
    });
    resolveProposal(map, letters, "r-01", p.proposalId, "accept", {
      rev: p.rev,
      planId: "pl-01",
      planRev: 0,
    });
  });
}
const request = {} as RequestInfo;
function handlers(fail = false) {
  const flush = vi.fn(async () => {
    if (fail) throw new Error("PRIVATE IO");
    return summarizePlanEffects(readStoredMap(project, workId));
  });
  return { flush, all: createPlanHandlers({ start() {}, stop() {}, flush }, { close: async () => {} }) };
}
describe("host-owned human plan actions", () => {
  it("submits as human, preserves exact revision and retries captured effects without another mutation", async () => {
    await accept();
    const h = handlers();
    const result = await h.all["plans.submit"](
      {
        projectPath: project,
        workId,
        planId: "pl-01",
        rev: 0,
        item: 1,
        evidence: { text: "Human evidence", artifacts: [] },
      },
      request,
    );
    expect(result.effects.pendingSnapshots).toBe(1);
    const map = readStoredMap(project, workId);
    expect(map.plans![0]!.items[0]!.log.at(-1)!.by).toBe(HUMAN);
    const before = JSON.stringify(map);
    await h.all["plans.retryEffects"](
      { projectPath: project, workId },
      request,
    );
    expect(JSON.stringify(readStoredMap(project, workId))).toBe(before);
    await expect(
      h.all["plans.verify"](
        {
          projectPath: project,
          workId,
          planId: "pl-01",
          rev: 1,
          item: 1,
          verdict: "verified",
          note: "Pass",
        },
        request,
      ),
    ).rejects.toMatchObject({ code: "conflict" });
  });
  it("returns committed pending counts on flush failure without raw errors or second submission", async () => {
    await accept();
    const h = handlers(true);
    const result = await h.all["plans.submit"](
      {
        projectPath: project,
        workId,
        planId: "pl-01",
        rev: 0,
        item: 1,
        evidence: { text: "Saved", artifacts: [] },
      },
      request,
    );
    expect(result.effects.pendingSnapshots).toBe(1);
    expect(JSON.stringify(result)).not.toContain("PRIVATE");
    expect((readStoredMap(project, workId)).plans![0]!.items[0]!.status).toBe(
      "done",
    );
  });
  it("captures a trusted mode source then one Parley lead notice, with a no-op when unchanged", async () => {
    const h = handlers();
    const result = await h.all["rooms.setMode"](
      {
        projectPath: project,
        workId,
        roomId: "r-01",
        mode: "checklist",
        reason: "Human choice",
      },
      request,
    );
    expect(result.messageId).not.toBeNull();
    const map = readStoredMap(project, workId);
    expect(map.planEffects!.filter((row) => row.kind === "mode")).toHaveLength(
      1,
    );
    expect(map.messages.filter((row) => row.from === PARLEY)).toHaveLength(1);
    const before = JSON.stringify(map);
    await h.all["rooms.setMode"](
      {
        projectPath: project,
        workId,
        roomId: "r-01",
        mode: "checklist",
        reason: "Same",
      },
      request,
    );
    expect(JSON.stringify(readStoredMap(project, workId))).toBe(before);
  });
  // Спека хранилища 6.2: строку режима берём по id, а не по положению — пересчёт плана пишет свои строки раньше неё.
  it("a verified to checklist downgrade that completes the plan reports its own mode line", async () => {
    await accept();
    await updateMap(project, workId, (map, letters) => {
      submitPlanItem(map, letters, "pl-01", 0, 1, "s-02", { text: "Measured", artifacts: [] });
    });
    const result = await handlers().all["rooms.setMode"](
      { projectPath: project, workId, roomId: "r-01", mode: "checklist", reason: "Human choice" },
      request,
    );
    const map = readStoredMap(project, workId);
    // Строка «Plan … completed» легла раньше строки режима — отвечать должна вторая.
    const completed = map.messages.findIndex((row) => row.from === SYSTEM && row.text === "Plan pl-01 completed");
    const line = map.messages.findIndex((row) => row.id === result.messageId);
    expect(completed).toBeGreaterThanOrEqual(0);
    expect(line).toBeGreaterThan(completed);
    expect(map.messages[line]!.text).toContain("switched the room to checklist");
    expect(map.planEffects!.filter((row) => row.kind === "mode").map((row) => row.occurrence)).toEqual([result.messageId]);
  });
  it("completion Return keeps a human room-feed source and one proof-bound Parley lead letter", async () => {
    await accept();
    await updateMap(project, workId, (map, letters) => {
      submitPlanItem(map, letters, "pl-01", 0, 1, "s-02", {
        text: "Measured",
        artifacts: [],
      });
      verifyPlanItem(map, letters, "pl-01", 0, 1, "s-03", "verified", "Independent");
      proposeCompletion(map, "r-01", "s-01", "pl-01", 0, "Summary");
    });
    const before = readStoredMap(project, workId);
    const p = before.rooms[0]!.proposal!;
    const id = await resolveRoomProposal({
      projectPath: project,
      workId,
      roomId: "r-01",
      proposalId: p.id,
      rev: p.rev,
      planId: "pl-01",
      planRev: 0,
      action: "return",
      note: "Revise summary",
    });
    const map = readStoredMap(project, workId);
    expect(map.messages.find((row) => row.id === id)!.to).toEqual([HUMAN]);
    expect(
      map.planEffects!.filter((row) => row.kind === "completion-returned"),
    ).toHaveLength(1);
    const letter = map.messages.find(
      (row) =>
        row.id ===
        map.planEffects!.find((row) => row.kind === "completion-returned")!
          .messageId,
    )!;
    expect(letter.from).toBe(PARLEY);
    expect(letter.to).toEqual(["s-01"]);
  });
});

describe("карточки плана в базе", () => {
  /** Проект с карточками в базе и ждущее человека решение с планом, который их берёт. */
  async function proposed(titles: string[]) {
    const db = workDb();
    const { id: projectId } = await openTaskProject(db, project);
    db.prepare("UPDATE task_projects SET mode = 'db', generation = 1 WHERE id = ?").run(projectId);
    let key = 0;
    const command = () => ({ projectId, commandId: `c-${++key}`, actor: HUMAN, generation: 1 });
    const cards: string[] = [];
    for (const title of titles) cards.push((await createTask(db, command(), { title })).task.number);
    await updateMap(project, workId, (map) => {
      setProposal(map, "r-01", "s-01", "Plan", undefined, {
        plan: {
          mode: "verified",
          goal: "Done",
          items: [{ id: 1, title: "Work", owner: "s-02", scope: "src", criteria: ["Measured"], verifier: "s-03" }],
          backlog: cards,
        },
      });
    });
    const { id: proposalId, rev } = readStoredMap(project, workId).rooms[0]!.proposal!;
    const input = { projectPath: project, workId, roomId: "r-01", proposalId, rev, planId: "pl-01", planRev: 0, action: "accept" as const };
    const task = (number: string) => readTaskByNumber(db, projectId, number)!;
    return { db, cards, input, task, command, run: (number: string) => readOpenRun(db, task(number).id) };
  }

  it("одна занятая карточка отклоняет весь набор: план не принят, свободная не взята", async () => {
    const { db, cards: [free, busy], input, task, command, run } = await proposed(["Free", "Busy"]);
    await takeTask(db, command(), task(busy!).id, { projectPath: project, workId, sessionId: "s-01" });
    const before = JSON.stringify(readStoredMap(project, workId));
    await expect(resolveRoomProposal(input)).rejects.toMatchObject({
      code: "conflict", data: { code: "task-conflict" }, message: expect.stringContaining(`card ${busy} already belongs to ${workId}/s-01`),
    });
    expect(JSON.stringify(readStoredMap(project, workId))).toBe(before);
    expect([run(free!), task(free!).column]).toEqual([null, "backlog"]);

    await releaseTask(db, command(), run(busy!)!);
    await resolveRoomProposal(input);
    expect(readStoredMap(project, workId).plans![0]).toMatchObject({ status: "active", backlog: [free, busy] });
    for (const number of [free!, busy!]) expect(run(number)).toMatchObject({ kind: "plan", initiator: "pl-01", owner: `${workId}/r-01` });
  });

  it("возврат решения карточек не берёт", async () => {
    const { cards: [card], input, run, task } = await proposed(["Card"]);
    await resolveRoomProposal({ ...input, action: "return", note: "Rework" });
    expect([run(card!), task(card!).column]).toEqual([null, "backlog"]);
  });

  it("служба эффектов закрывает карточку после принятого завершения", async () => {
    const { cards: [card], input, run, task } = await proposed(["Card"]);
    await resolveRoomProposal(input);
    let completion: { proposalId: string; rev: number } | undefined;
    await updateMap(project, workId, (map, letters) => {
      submitPlanItem(map, letters, "pl-01", 0, 1, "s-02", { text: "Evidence", artifacts: [] });
      verifyPlanItem(map, letters, "pl-01", 0, 1, "s-03", "verified", "Checked");
      completion = proposeCompletion(map, "r-01", "s-01", "pl-01", 0, "Done");
    });
    await resolveRoomProposal({ ...input, proposalId: completion!.proposalId, rev: completion!.rev });
    const entry = { projectPath: project, map: readStoredMap(project, workId) };
    const service = createPlanEffectsService({ snapshot: () => ({ entries: [entry], damaged: [] }), entry: () => entry, onChange: () => () => {} } as never);
    expect((await service.flush(project, workId)).pendingBacklog).toBe(0);
    service.stop();
    expect(task(card!)).toMatchObject({ column: "done", closed: { kind: "accepted" } });
    expect(run(card!)).toBeNull();
  });
});
