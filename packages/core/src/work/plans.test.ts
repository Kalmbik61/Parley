import { describe, expect, it } from "vitest";
import {
  addSession,
  parseMap,
  removeSession,
  transitionSession,
} from "./map.js";
import { addRoom, RoomRuleError } from "./rooms.js";
import {
  proposeCompletion,
  resolveProposal,
  setProposal,
} from "./proposals.js";
import {
  activeRoomPlan,
  cancelRoomPlan,
  reconcileRoomPlans,
  savePlanCheckpoint,
  setRoomMode,
  submitPlanItem,
  updatePlanItem,
  verifyPlanItem,
  validateAutonomousDraft,
  proposedRoomPlan,
  acceptRoomPlan,
  PlanConflictError,
  planVerifierUnavailable,
  PLAN_OLD_ARTIFACTS_MAX,
  PLAN_OLD_EVIDENCE_MAX,
} from "./plans.js";
import {
  planItemSatisfied,
  planRemaining,
  planSubmission,
} from "./plan-state.js";
import { ENGINE, HUMAN } from "./types.js";
import type { AutonomousDraft, PlanDraft, WorkMap } from "./types.js";
import { mapLetterTx, type LetterTx, type NewLetter } from "./letter-store.js";
const lt = (map: Parameters<typeof mapLetterTx>[0]) => mapLetterTx(map).letters;
const AT = "2026-10-04T01:00:00.000Z";
function fixture(mode: "checklist" | "verified" = "checklist"): WorkMap {
  const map: WorkMap = {
    schemaVersion: 2,
    work: {
      id: "w-0001",
      title: "Fixture",
      goal: "",
      status: "active",
      createdAt: AT,
      updatedAt: AT,
    },
    rooms: [],
    sessions: [],
    messages: [],
  };
  for (const label of ["Lead", "Owner", "Reviewer"])
    addSession(map, { provider: "codex", label, task: "Fixture" }, AT);
  addRoom(
    map,
    {
      title: "Plan",
      creator: HUMAN,
      members: ["s-01", "s-02", "s-03"],
      lead: "s-01",
      mode,
    },
    AT,
  );
  return map;
}
const input = (mode: PlanDraft["mode"] = "checklist"): PlanDraft => ({
  mode,
  goal: "Accepted complete behavior",
  items: [
    {
      id: 1,
      title: "Implement",
      owner: "s-02",
      scope: "src/a.ts",
      ...(mode === "verified" ? { criteria: ["Works"], verifier: "s-03" } : {}),
    },
    {
      id: 2,
      title: "Integrate",
      owner: "s-01",
      scope: "src/b.ts",
      after: [1],
      ...(mode === "verified"
        ? { criteria: ["Integrated"], verifier: "s-03" }
        : {}),
    },
  ],
  backlog: ["b-001"],
});
function accept(
  map: WorkMap,
  draft = input(map.rooms[0]!.mode as PlanDraft["mode"]),
) {
  const p = setProposal(map, "r-01", "s-01", "Decision", AT, { plan: draft });
  const plan = map.rooms[0]!.proposal!.plan!;
  resolveProposal(
    map,
    lt(map),
    "r-01",
    p.proposalId,
    "accept",
    { rev: p.rev, planId: plan.id, planRev: plan.rev },
    AT,
  );
  return map.plans![0]!;
}
const evidence = { text: "Test passed", artifacts: ["src/a.ts"] };

function autonomousDraft(): PlanDraft & { autonomous: AutonomousDraft } {
  return {
    mode: "autonomous",
    goal: "Engine-owned work",
    items: [
      {
        id: 1,
        title: "Implement",
        owner: ENGINE,
        verifier: ENGINE,
        scope: "src/a.ts",
        criteria: ["Works", "Reviewed"],
      },
    ],
    autonomous: {
      budget: {
        attemptsPerItem: 3,
        repairWaves: 2,
        minutesPerAttempt: 10,
        sessions: 6,
        concurrent: 2,
      },
      checks: [
        {
          id: "ck-spec-01",
          item: 1,
          argv: ["pnpm", "test"],
          cwd: ".",
          env: {},
          inputs: ["test.ts"],
          timeoutMs: 1000,
        },
      ],
      coverage: { 1: { 0: ["ck-spec-01"], 1: ["verifier"] } },
    },
  };
}
function autonomousMap() {
  const map = fixture("verified");
  map.rooms[0]!.mode = "autonomous";
  return map;
}
describe("autonomous plan rules", () => {
  it("creates a room directly in autonomous mode", () => {
    const map = fixture();
    expect(
      addRoom(map, {
        title: "Engine room",
        creator: HUMAN,
        members: ["s-02"],
        lead: "s-02",
        mode: "autonomous",
      }).mode,
    ).toBe("autonomous");
  });
  it("reserves ENGINE ownership and verification for autonomous plans", () => {
    const map = autonomousMap();
    const proposed = proposedRoomPlan(map, "r-01", "s-01", autonomousDraft());
    expect(proposed.items[0]).toMatchObject({
      owner: ENGINE,
      verifier: ENGINE,
      criteria: ["Works", "Reviewed"],
    });
    acceptRoomPlan(map, lt(map), proposed, AT);
    reconcileRoomPlans(map, AT);
    expect(map.plans![0]!.items[0]!.status).toBe("ready");
    for (const mode of ["checklist", "verified"] as const) {
      for (const field of ["owner", "verifier"] as const) {
        const ordinary = input(mode);
        ordinary.items[0]![field] = ENGINE;
        expect(() =>
          proposedRoomPlan(fixture(mode), "r-01", "s-01", ordinary),
        ).toThrow();
      }
    }
  });
  it("rejects legacy mutations by participants and the human by plan mode", () => {
    const map = autonomousMap();
    acceptRoomPlan(
      map,
      lt(map),
      proposedRoomPlan(map, "r-01", "s-01", autonomousDraft()),
      AT,
    );
    // A room mode change must not reopen legacy mutation of the accepted autonomous plan.
    map.rooms[0]!.mode = "verified";
    const before = JSON.stringify(map);
    for (const actor of ["s-01", "s-02", "s-03", HUMAN, ENGINE]) {
      for (const operation of [
        () => updatePlanItem(map, "pl-01", 0, 1, actor, "in_progress"),
        () => submitPlanItem(map, lt(map), "pl-01", 0, 1, actor, evidence),
        () => verifyPlanItem(map, lt(map), "pl-01", 0, 1, actor, "verified", "Checked"),
      ])
        expect(operation).toThrow("autonomous plan is driven by the engine");
    }
    expect(JSON.stringify(map)).toBe(before);
  });
  it("validates a detached autonomous proposal without allocating plan identities", () => {
    const map = autonomousMap();
    const before = JSON.stringify(map);
    expect(() =>
      validateAutonomousDraft(map, "r-01", "s-01", autonomousDraft()),
    ).not.toThrow();
    expect(JSON.stringify(map)).toBe(before);
  });
  it("refuses participant and ENGINE verification even for a done autonomous item", () => {
    const map = autonomousMap();
    const input = autonomousDraft();
    input.items.push({ ...input.items[0]!, id: 2, after: [1] });
    acceptRoomPlan(map, lt(map), proposedRoomPlan(map, "r-01", "s-01", input), AT);
    map.plans![0]!.items[0]!.status = "done";
    map.plans![0]!.items[0]!.evidence = evidence;
    const before = JSON.stringify(map);
    for (const actor of ["s-02", ENGINE])
      expect(() =>
        verifyPlanItem(
          map,
          lt(map),
          "pl-01",
          0,
          1,
          actor,
          "verified",
          "Claimed integrated",
          AT,
        ),
      ).toThrow("autonomous plan is driven by the engine");
    expect(JSON.stringify(map)).toBe(before);
    expect(map.plans![0]!.items[1]!.status).toBe("waiting");
  });
  it.each([
    [
      "owner",
      (d: ReturnType<typeof autonomousDraft>) => {
        d.items[0]!.owner = "s-02";
      },
    ],
    [
      "verifier",
      (d: ReturnType<typeof autonomousDraft>) => {
        d.items[0]!.verifier = "s-03";
      },
    ],
    [
      "coverage item",
      (d: ReturnType<typeof autonomousDraft>) => {
        d.autonomous.coverage[2] = { 0: ["verifier"] };
      },
    ],
    [
      "criterion",
      (d: ReturnType<typeof autonomousDraft>) => {
        d.autonomous.coverage[1]![2] = ["verifier"];
      },
    ],
    [
      "noncanonical criterion",
      (d: ReturnType<typeof autonomousDraft>) => {
        (d.autonomous.coverage[1]! as Record<string, string[]>)["01"] = [
          "verifier",
        ];
      },
    ],
    [
      "unknown check",
      (d: ReturnType<typeof autonomousDraft>) => {
        d.autonomous.coverage[1]![0] = ["missing"];
      },
    ],
    [
      "missing criterion coverage",
      (d: ReturnType<typeof autonomousDraft>) => {
        delete d.autonomous.coverage[1]![1];
      },
    ],
    [
      "empty criterion coverage",
      (d: ReturnType<typeof autonomousDraft>) => {
        d.autonomous.coverage[1]![1] = [];
      },
    ],
    [
      "another item's check",
      (d: ReturnType<typeof autonomousDraft>) => {
        d.items.push({ ...d.items[0]!, id: 2 });
        d.autonomous.coverage[2] = { 0: ["ck-spec-01"], 1: ["verifier"] };
      },
    ],
    [
      "duplicate check",
      (d: ReturnType<typeof autonomousDraft>) => {
        d.autonomous.checks.push(structuredClone(d.autonomous.checks[0]!));
      },
    ],
    [
      "check item",
      (d: ReturnType<typeof autonomousDraft>) => {
        d.autonomous.checks[0]!.item = 2;
      },
    ],
    [
      "unsafe budget",
      (d: ReturnType<typeof autonomousDraft>) => {
        d.autonomous.budget.sessions = Number.MAX_SAFE_INTEGER + 1;
      },
    ],
    [
      "zero budget",
      (d: ReturnType<typeof autonomousDraft>) => {
        d.autonomous.budget.concurrent = 0;
      },
    ],
    [
      "fractional budget",
      (d: ReturnType<typeof autonomousDraft>) => {
        d.autonomous.budget.repairWaves = 1.5;
      },
    ],
    [
      "empty argv",
      (d: ReturnType<typeof autonomousDraft>) => {
        d.autonomous.checks[0]!.argv = [];
      },
    ],
    [
      "invalid timeout",
      (d: ReturnType<typeof autonomousDraft>) => {
        d.autonomous.checks[0]!.timeoutMs = -1;
      },
    ],
  ])("rejects invalid autonomous %s", (_name, mutate) => {
    const draft = autonomousDraft();
    mutate(draft);
    expect(() =>
      validateAutonomousDraft(autonomousMap(), "r-01", "s-01", draft),
    ).toThrow();
  });
  it("uses revision CAS for stale and competing autonomous amendments", () => {
    const map = autonomousMap();
    acceptRoomPlan(
      map,
      lt(map),
      proposedRoomPlan(map, "r-01", "s-01", autonomousDraft()),
      AT,
    );
    const amendment = { ...autonomousDraft(), id: "pl-01", rev: 0 };
    const first = proposedRoomPlan(map, "r-01", "s-01", amendment);
    const competing = proposedRoomPlan(map, "r-01", "s-01", amendment);
    acceptRoomPlan(map, lt(map), first, AT);
    expect(() => acceptRoomPlan(map, lt(map), competing, AT)).toThrow(PlanConflictError);
    expect(() =>
      validateAutonomousDraft(map, "r-01", "s-01", amendment),
    ).toThrow(PlanConflictError);
  });
  it("lets the lead raise through autonomous and only the human lower it", () => {
    const map = fixture();
    for (const mode of ["verified", "autonomous"] as const)
      setRoomMode(map, lt(map), "r-01", "s-01", mode, "Stronger verification", {}, AT);
    for (const mode of ["verified", "checklist", "free"] as const)
      expect(() => setRoomMode(map, lt(map), "r-01", "s-01", mode, "Lower")).toThrow(
        "only the human",
      );
    setRoomMode(map, lt(map), "r-01", HUMAN, "verified", "Human choice", {}, AT);
    expect(map.rooms[0]!.mode).toBe("verified");
  });
});

describe("room plan state and permissions", () => {
  it("normalizes legacy v2 maps to Free without upgrading schema version", () => {
    const map = fixture();
    delete map.rooms[0]!.mode;
    delete map.plans;
    const parsed = parseMap(JSON.stringify(map), "fixture");
    expect(parsed.schemaVersion).toBe(2);
    expect(parsed.rooms[0]!.mode).toBe("free");
    expect(parsed.plans).toEqual([]);
  });
  it("retains legacy positional proposal at and optional revision resolution", () => {
    const map = fixture();
    map.rooms[0]!.mode = "free";
    const p = setProposal(map, "r-01", "s-01", "Legacy", AT);
    expect(map.rooms[0]!.proposal).toEqual({
      id: p.proposalId,
      from: "s-01",
      text: "Legacy",
      rev: 0,
      at: AT,
    });
    resolveProposal(map, lt(map), "r-01", p.proposalId, "accept");
  });
  it("requires mode-compatible decisions and permits only upward changes by a live lead", () => {
    const map = fixture();
    expect(() => setProposal(map, "r-01", "s-01", "Text", AT)).toThrow();
    expect(() =>
      setRoomMode(map, lt(map), "r-01", "s-02", "verified", "Need verification"),
    ).toThrow();
    setRoomMode(map, lt(map), "r-01", "s-01", "verified", "Need verification");
    expect(map.rooms[0]!.mode).toBe("verified");
    expect(() =>
      setRoomMode(map, lt(map), "r-01", "s-01", "free", "Less ceremony"),
    ).toThrow();
    setRoomMode(map, lt(map), "r-01", HUMAN, "free", "Small task");
    expect(map.rooms[0]!.mode).toBe("free");
    expect(() =>
      setProposal(map, "r-01", "s-01", "Plan", AT, { plan: input() }),
    ).toThrow();
  });
  it("lets the lead raise out of discussion and only the human lower into it", () => {
    const map = fixture();
    map.rooms[0]!.mode = "discussion";
    setRoomMode(map, lt(map), "r-01", "s-01", "free", "Enough talk", {}, AT);
    expect(map.rooms[0]!.mode).toBe("free");
    expect(() =>
      setRoomMode(map, lt(map), "r-01", "s-01", "discussion", "Back", {}, AT),
    ).toThrow("only the human");
    setRoomMode(map, lt(map), "r-01", "s-01", "checklist", "Need a plan", {}, AT);
    expect(() =>
      setRoomMode(map, lt(map), "r-01", "s-01", "discussion", "Back", {}, AT),
    ).toThrow("only the human");
    setRoomMode(map, lt(map), "r-01", HUMAN, "discussion", "Discuss first", {}, AT);
    expect(map.rooms[0]!.mode).toBe("discussion");
  });
  it("rejects a plan draft and any decision in a discussion room without spending ids", () => {
    const map = fixture();
    map.rooms[0]!.mode = "discussion";
    const before = JSON.stringify(map);
    expect(() => proposedRoomPlan(map, "r-01", "s-01", input())).toThrow(
      "plan must match the room mode",
    );
    expect(() => setProposal(map, "r-01", "s-01", "Summary", AT)).toThrow(
      "a discussion room takes no decision",
    );
    expect(() =>
      setProposal(map, "r-01", "s-01", "Summary", AT, { plan: input() }),
    ).toThrow("a discussion room takes no decision");
    expect(JSON.stringify(map)).toBe(before);
    expect(map.rooms[0]!.proposal).toBeNull();
    expect(map.work.proposalSeq).toBeUndefined();
  });
  it("Human discussion transition requires cancellation confirmation and captures cancellation once", () => {
    const map = fixture();
    const plan = accept(map);
    const before = JSON.stringify(map);
    expect(() =>
      setRoomMode(map, lt(map), "r-01", HUMAN, "discussion", "Discuss first"),
    ).toThrow();
    expect(JSON.stringify(map)).toBe(before);
    setRoomMode(
      map,
      lt(map),
      "r-01",
      HUMAN,
      "discussion",
      "Discuss first",
      { confirmCancel: true },
      AT,
    );
    expect(map.plans![0]!.status).toBe("cancelled");
    expect(map.planExports!.at(-1)!.event).toBe("cancelled");
    expect(map.rooms[0]!.proposal).toBeNull();
    expect(() => cancelRoomPlan(map, lt(map), plan.id, 0, HUMAN)).toThrow();
  });
  it.each([
    "cycle",
    "missing",
    "duplicate",
    "limit",
    "owner",
    "criteria",
    "verifier",
  ])("rejects invalid %s without mutating map or reserving IDs", (kind) => {
    const map = fixture("verified");
    const draft = input("verified");
    if (kind === "cycle") draft.items[0]!.after = [2];
    if (kind === "missing") draft.items[0]!.after = [99];
    if (kind === "duplicate") draft.items[1]!.id = 1;
    if (kind === "limit")
      draft.items = Array.from({ length: 31 }, (_, i) => ({
        ...draft.items[0]!,
        id: i + 1,
      }));
    if (kind === "owner") draft.items[0]!.owner = "s-99";
    if (kind === "criteria") draft.items[0]!.criteria = [];
    if (kind === "verifier") draft.items[0]!.verifier = "s-02";
    const before = JSON.stringify(map);
    expect(() =>
      setProposal(map, "r-01", "s-01", "Decision", AT, { plan: draft }),
    ).toThrow();
    expect(JSON.stringify(map)).toBe(before);
  });
  it("acceptance requires displayed proposal+plan revision and revalidates membership", () => {
    const map = fixture();
    const p = setProposal(map, "r-01", "s-01", "Decision", AT, {
      plan: input(),
    });
    const plan = map.rooms[0]!.proposal!.plan!;
    const before = JSON.stringify(map);
    expect(() =>
      resolveProposal(map, lt(map), "r-01", p.proposalId, "accept", { rev: p.rev }, AT),
    ).toThrow();
    expect(JSON.stringify(map)).toBe(before);
    transitionSession(map, "s-02", "closed", { at: AT });
    expect(() =>
      resolveProposal(
        map,
        lt(map),
        "r-01",
        p.proposalId,
        "accept",
        { rev: p.rev, planId: plan.id, planRev: plan.rev },
        AT,
      ),
    ).toThrow();
    expect(map.plans).toBeUndefined();
  });
  it("Checklist advances dependencies by done and auto-completes with captured exports", () => {
    const map = fixture();
    const plan = accept(map);
    expect(plan.items.map((item) => item.status)).toEqual(["ready", "waiting"]);
    submitPlanItem(map, lt(map), plan.id, plan.rev, 1, "s-02", evidence, AT);
    expect(map.plans![0]!.items.map((item) => item.status)).toEqual([
      "done",
      "ready",
    ]);
    submitPlanItem(map, lt(map), plan.id, plan.rev, 2, "s-01", evidence, AT);
    expect(map.plans![0]!.status).toBe("completed");
    expect(map.planExports!.map((item) => item.event)).toEqual([
      "accepted",
      "completed",
    ]);
    const before = JSON.stringify(map);
    expect(() =>
      submitPlanItem(map, lt(map), plan.id, plan.rev, 2, "s-01", evidence),
    ).toThrow();
    expect(JSON.stringify(map)).toBe(before);
  });
  it("Verified unlocks only after independent verification and requires human completion acceptance", () => {
    const map = fixture("verified");
    const plan = accept(map);
    submitPlanItem(map, lt(map), plan.id, 0, 1, "s-02", evidence, AT);
    expect(map.plans![0]!.items[1]!.status).toBe("waiting");
    expect(() =>
      verifyPlanItem(map, lt(map), plan.id, 0, 1, "s-02", "verified", "Own review"),
    ).toThrow();
    verifyPlanItem(
      map,
      lt(map),
      plan.id,
      0,
      1,
      "s-03",
      "returned",
      "Missing regression",
      AT,
    );
    expect(map.plans![0]!.items[0]!.status).toBe("returned");
    submitPlanItem(map, lt(map), plan.id, 0, 1, "s-02", evidence, AT);
    verifyPlanItem(map, lt(map), plan.id, 0, 1, HUMAN, "verified", "Reviewed", AT);
    submitPlanItem(map, lt(map), plan.id, 0, 2, "s-01", evidence, AT);
    verifyPlanItem(map, lt(map), plan.id, 0, 2, "s-03", "verified", "Reviewed", AT);
    expect(map.plans![0]!.status).toBe("completing");
    const p = proposeCompletion(
      map,
      "r-01",
      "s-01",
      plan.id,
      0,
      "Final summary",
      AT,
    );
    resolveProposal(
      map,
      lt(map),
      "r-01",
      p.proposalId,
      "return",
      { rev: p.rev, planId: plan.id, planRev: 0, note: "Explain validation" },
      AT,
    );
    expect(map.plans![0]!.status).toBe("active");
    const second = proposeCompletion(
      map,
      "r-01",
      "s-01",
      plan.id,
      0,
      "Validated summary",
      AT,
    );
    resolveProposal(
      map,
      lt(map),
      "r-01",
      second.proposalId,
      "accept",
      { rev: second.rev, planId: plan.id, planRev: 0 },
      AT,
    );
    expect(map.plans![0]!.status).toBe("completed");
    expect(map.planExports!.at(-1)!.content).toContain("Validated summary");
  });
  it.each(["title", "owner", "scope", "after", "criteria", "verifier"])(
    "amending %s invalidates evidence and dependent checks while old rev is immutable",
    (field) => {
      const map = fixture("verified");
      const plan = accept(map);
      submitPlanItem(map, lt(map), plan.id, 0, 1, "s-02", evidence, AT);
      verifyPlanItem(map, lt(map), plan.id, 0, 1, "s-03", "verified", "Reviewed", AT);
      submitPlanItem(map, lt(map), plan.id, 0, 2, "s-01", evidence, AT);
      const snapshot = map.planExports![0]!.content;
      const draft = input("verified");
      draft.id = plan.id;
      draft.rev = 0;
      if (field === "title") draft.items[0]!.title = "Changed";
      if (field === "owner") draft.items[0]!.owner = "s-01";
      if (field === "scope") draft.items[0]!.scope = "src/other.ts";
      if (field === "after") {
        draft.items.push({
          id: 3,
          title: "Before",
          owner: "s-01",
          scope: "src/c.ts",
          verifier: "s-03",
          criteria: ["Works"],
        });
        draft.items[0]!.after = [3];
      }
      if (field === "criteria") draft.items[0]!.criteria = ["New criterion"];
      if (field === "verifier") draft.items[0]!.verifier = "s-01";
      accept(map, draft);
      const next = map.plans![0]!;
      expect(next.rev).toBe(1);
      expect(next.items[0]!.evidence).toBeNull();
      expect(next.items[1]!.evidence).toBeNull();
      expect(next.items[1]!.status).toBe("waiting");
      expect(map.planExports![0]!.content).toBe(snapshot);
      const before = JSON.stringify(map);
      expect(() =>
        submitPlanItem(map, lt(map), plan.id, 0, 1, "s-02", evidence),
      ).toThrow();
      expect(JSON.stringify(map)).toBe(before);
    },
  );
  it("unchanged assignments preserve evidence across a revision; removing items retains prior snapshot", () => {
    const map = fixture("verified");
    const plan = accept(map);
    submitPlanItem(map, lt(map), plan.id, 0, 1, "s-02", evidence, AT);
    verifyPlanItem(map, lt(map), plan.id, 0, 1, "s-03", "verified", "Reviewed", AT);
    const draft = input("verified");
    draft.id = plan.id;
    draft.rev = 0;
    draft.goal = "Clarified goal";
    accept(map, draft);
    expect(map.plans![0]!.items[0]!.status).toBe("verified");
    expect(map.plans![0]!.items[0]!.evidence).toEqual(evidence);
  });
  it("pending/sleeping members are live; closed/deleted/foreign actors cannot mutate plans", () => {
    const map = fixture();
    transitionSession(map, "s-02", "active", { at: AT });
    transitionSession(map, "s-02", "sleeping", { at: AT });
    const plan = accept(map);
    updatePlanItem(map, plan.id, 0, 1, "s-02", "in_progress", undefined, AT);
    expect(() =>
      submitPlanItem(map, lt(map), plan.id, 0, 1, "s-03", evidence),
    ).toThrow();
    removeSession(map, lt(map), "s-02");
    const before = JSON.stringify(map);
    expect(() =>
      submitPlanItem(map, lt(map), plan.id, 0, 1, "s-02", evidence),
    ).toThrow();
    expect(JSON.stringify(map)).toBe(before);
    reconcileRoomPlans(map, AT);
    expect(map.plans![0]!.items[0]!.status).toBe("blocked");
    transitionSession(map, "s-01", "closed", { at: AT });
    transitionSession(map, "s-03", "closed", { at: AT });
    reconcileRoomPlans(map, AT);
    expect(map.plans![0]!.status).toBe("cancelled");
  });
  it("a submitted item stays done when its owner closes", () => {
    const map = fixture("verified");
    const plan = accept(map);
    submitPlanItem(map, lt(map), plan.id, 0, 1, "s-02", evidence, AT);
    const before = JSON.stringify(map.plans![0]!.items[0]);
    transitionSession(map, "s-02", "closed", { at: AT });
    reconcileRoomPlans(map, AT);
    expect(JSON.stringify(map.plans![0]!.items[0])).toBe(before);
    expect(map.plans![0]!.items[0]!.status).toBe("done");
    verifyPlanItem(map, lt(map), plan.id, 0, 1, "s-03", "verified", "Checked", AT);
    expect(map.plans![0]!.items[0]!.status).toBe("verified");
  });
  it("returned work of a closed owner is still blocked", () => {
    const map = fixture("verified");
    const plan = accept(map);
    submitPlanItem(map, lt(map), plan.id, 0, 1, "s-02", evidence, AT);
    verifyPlanItem(map, lt(map), plan.id, 0, 1, "s-03", "returned", "Fix it", AT);
    expect(map.plans![0]!.items[0]!.status).toBe("returned");
    transitionSession(map, "s-02", "closed", { at: AT });
    reconcileRoomPlans(map, AT);
    const item = map.plans![0]!.items[0]!;
    expect(item.status).toBe("blocked");
    expect(item.note).toBe("Owner is closed or deleted.");
    expect(item.log.at(-1)).toEqual({
      by: "system",
      status: "blocked",
      note: "Owner is closed or deleted.",
      at: AT,
    });
  });
  it("a 0.32.0 item blocked while awaiting verification returns to done, once", () => {
    const map = fixture("verified");
    const plan = accept(map);
    submitPlanItem(map, lt(map), plan.id, 0, 1, "s-02", evidence, AT);
    transitionSession(map, "s-02", "closed", { at: AT });
    const stored = map.plans![0]!.items[0]!;
    // Состояние, которое оставила сверка 0.32.0.
    stored.status = "blocked";
    stored.note = "Owner is closed or deleted.";
    stored.log.push({
      by: "system",
      status: "blocked",
      note: "Owner is closed or deleted.",
      at: AT,
    });
    reconcileRoomPlans(map, AT);
    const item = map.plans![0]!.items[0]!;
    expect(item.status).toBe("done");
    expect(item.note).toBeNull();
    expect(item.evidence).toEqual(evidence);
    expect(item.log.at(-1)).toEqual({ by: "system", status: "done", note: null, at: AT });
    const repaired = JSON.stringify(map);
    reconcileRoomPlans(map, AT);
    expect(JSON.stringify(map)).toBe(repaired);
  });
  it("the verifier is unavailable when closed or out of the room; the human and a missing verifier never are", () => {
    const map = fixture("verified");
    const plan = accept(map);
    const room = map.rooms[0]!;
    const item = plan.items[0]!;
    expect(planVerifierUnavailable(map, room, item)).toBe(false);
    transitionSession(map, "s-03", "closed", { at: AT });
    expect(planVerifierUnavailable(map, room, item)).toBe(true);
    const fresh = fixture("verified");
    const freshPlan = accept(fresh);
    fresh.rooms[0]!.members = fresh.rooms[0]!.members.filter((id) => id !== "s-03");
    expect(planVerifierUnavailable(fresh, fresh.rooms[0]!, freshPlan.items[0]!)).toBe(true);
    expect(planVerifierUnavailable(map, room, { ...item, verifier: HUMAN })).toBe(false);
    expect(planVerifierUnavailable(map, room, { ...item, verifier: null })).toBe(false);
  });
  it("the live lead verifies when the named verifier is unavailable", () => {
    const map = fixture("verified");
    const plan = accept(map);
    submitPlanItem(map, lt(map), plan.id, 0, 1, "s-02", evidence, AT);
    transitionSession(map, "s-03", "closed", { at: AT });
    verifyPlanItem(map, lt(map), plan.id, 0, 1, "s-01", "verified", "Checked by the lead", AT);
    const item = map.plans![0]!.items[0]!;
    expect(item.status).toBe("verified");
    expect(item.log.at(-1)).toEqual({ by: "s-01", status: "verified", note: "Checked by the lead", at: AT });
  });
  it("the lead cannot verify while the named verifier is live", () => {
    const map = fixture("verified");
    const plan = accept(map);
    submitPlanItem(map, lt(map), plan.id, 0, 1, "s-02", evidence, AT);
    const attempt = () =>
      verifyPlanItem(map, lt(map), plan.id, 0, 1, "s-01", "verified", "Lead pass", AT);
    expect(attempt).toThrow(RoomRuleError);
    expect(attempt).toThrow(
      "only the independent verifier, or the live lead when that verifier is unavailable, can verify",
    );
    expect(map.plans![0]!.items[0]!.status).toBe("done");
  });
  it("a lead that owns the item can never verify it, even when the verifier is unavailable", () => {
    const map = fixture("verified");
    const plan = accept(map);
    submitPlanItem(map, lt(map), plan.id, 0, 1, "s-02", evidence, AT);
    verifyPlanItem(map, lt(map), plan.id, 0, 1, "s-03", "verified", "Checked", AT);
    submitPlanItem(map, lt(map), plan.id, 0, 2, "s-01", evidence, AT);
    transitionSession(map, "s-03", "closed", { at: AT });
    const attempt = () =>
      verifyPlanItem(map, lt(map), plan.id, 0, 2, "s-01", "verified", "Self proof", AT);
    expect(attempt).toThrow(RoomRuleError);
    expect(attempt).toThrow("can verify");
    expect(map.plans![0]!.items[1]!.status).toBe("done");
  });
  it("a non-lead member cannot verify in place of an unavailable verifier", () => {
    const map = fixture("verified");
    const plan = accept(map);
    submitPlanItem(map, lt(map), plan.id, 0, 1, "s-02", evidence, AT);
    transitionSession(map, "s-03", "closed", { at: AT });
    expect(() =>
      verifyPlanItem(map, lt(map), plan.id, 0, 1, "s-02", "verified", "Self proof", AT),
    ).toThrow("can verify");
    map.rooms[0]!.members.push("s-04");
    addSession(map, { provider: "codex", label: "Extra", task: "Fixture" }, AT);
    expect(() =>
      verifyPlanItem(map, lt(map), plan.id, 0, 1, "s-04", "verified", "Outsider", AT),
    ).toThrow("can verify");
  });
  it("Human Free transition requires cancellation confirmation and captures cancellation once", () => {
    const map = fixture();
    const plan = accept(map);
    const before = JSON.stringify(map);
    expect(() =>
      setRoomMode(map, lt(map), "r-01", HUMAN, "free", "Small task"),
    ).toThrow();
    expect(JSON.stringify(map)).toBe(before);
    setRoomMode(
      map,
      lt(map),
      "r-01",
      HUMAN,
      "free",
      "Small task",
      { confirmCancel: true },
      AT,
    );
    expect(map.plans![0]!.status).toBe("cancelled");
    expect(map.planExports!.at(-1)!.event).toBe("cancelled");
    expect(() => cancelRoomPlan(map, lt(map), plan.id, 0, HUMAN)).toThrow();
  });
  it("Verified downgrade makes returned items executable and done items satisfy Checklist", () => {
    const map = fixture("verified");
    const plan = accept(map);
    submitPlanItem(map, lt(map), plan.id, 0, 1, "s-02", evidence, AT);
    verifyPlanItem(map, lt(map), plan.id, 0, 1, "s-03", "returned", "Fix", AT);
    setRoomMode(map, lt(map), "r-01", HUMAN, "checklist", "Enough checking", {}, AT);
    expect(map.plans![0]!.mode).toBe("checklist");
    expect(map.plans![0]!.items[0]!.status).toBe("in_progress");
    submitPlanItem(map, lt(map), plan.id, 0, 1, "s-02", evidence, AT);
    submitPlanItem(map, lt(map), plan.id, 0, 2, HUMAN, evidence, AT);
    expect(map.plans![0]!.status).toBe("completed");
  });
  /** A verified plan whose items are verified (1) and done (2): lowering the mode to Checklist completes it. */
  function readyToDowngrade(): { map: WorkMap; planId: string } {
    const map = fixture("verified");
    const plan = accept(map);
    submitPlanItem(map, lt(map), plan.id, 0, 1, "s-02", evidence, AT);
    verifyPlanItem(map, lt(map), plan.id, 0, 1, "s-03", "verified", "Fine", AT);
    submitPlanItem(map, lt(map), plan.id, 0, 2, "s-01", evidence, AT);
    return { map, planId: plan.id };
  }
  it("setRoomMode returns the id of its own system line, and nothing when the mode is already set", () => {
    const map = fixture("checklist");
    const ids = setRoomMode(map, lt(map), "r-01", HUMAN, "verified", "Need review", {}, AT);
    expect(ids).toHaveLength(1);
    const line = map.messages.find((message) => message.id === ids[0]);
    expect(line).toMatchObject({ from: "system", roomId: "r-01", to: [HUMAN] });
    expect(line!.text).toBe("You switched the room to verified: Need review");
    // A letter that arrives afterwards does not become "its own line".
    lt(map).add({ roomId: "r-01", from: "s-02", to: [], text: "later", kind: "note" });
    expect(setRoomMode(map, lt(map), "r-01", HUMAN, "verified", "Same again", {}, AT)).toEqual([]);
  });
  it("setRoomMode lists the plan's own line before the mode line when the downgrade completes the plan", () => {
    const { map } = readyToDowngrade();
    const ids = setRoomMode(map, lt(map), "r-01", HUMAN, "checklist", "Enough checking", {}, AT);
    const texts = ids.map((id) => map.messages.find((message) => message.id === id)?.text);
    expect(texts).toEqual([
      "Plan pl-01 completed",
      "You switched the room to checklist: Enough checking",
    ]);
  });
  it("a plan edit that fails after writing a letter leaves no letter and no read mark behind", () => {
    const { map } = readyToDowngrade();
    const real = lt(map);
    const earlier = real.add({ roomId: "r-01", from: "s-02", to: ["s-01"], text: "ping", kind: "note" });
    const before = JSON.stringify(map);
    let adds = 0;
    // The first line of the downgrade (the plan's completion) is written; at the second letter the call marks an
    // older letter as read and then fails, so the savepoint around the edit has both a letter and a mark to undo.
    const failing: LetterTx = {
      ...real,
      add(letter: NewLetter) {
        adds += 1;
        if (adds < 2) return real.add(letter);
        real.markRead("s-01", [earlier.id], AT);
        throw new Error("write failed");
      },
    };
    expect(() =>
      setRoomMode(map, failing, "r-01", HUMAN, "checklist", "Enough checking", {}, AT),
    ).toThrow("write failed");
    expect(adds).toBe(2);
    expect(JSON.stringify(map)).toBe(before);
    expect(map.messages.at(-1)!.id).toBe(earlier.id);
    expect(map.messages.at(-1)!.readBy).toEqual({});
  });
  it("human-accepted promotion preserves Checklist done honestly; later criteria edits clear its basis", () => {
    const map = fixture();
    const plan = accept(map);
    submitPlanItem(map, lt(map), plan.id, 0, 1, "s-02", evidence, AT);
    setRoomMode(
      map,
      lt(map),
      "r-01",
      HUMAN,
      "verified",
      "Independent review for remaining work",
      {},
      AT,
    );
    const promoted = input("verified");
    promoted.id = plan.id;
    promoted.rev = 0;
    accept(map, promoted);
    expect(map.plans![0]!.items[0]).toMatchObject({
      status: "done",
      acceptedChecklistRevision: 0,
      evidence,
    });
    expect(map.plans![0]!.items[1]!.status).toBe("ready");
    expect(map.planExports!.at(-1)!.content).toContain(
      "no verification claimed",
    );
    const amended = input("verified");
    amended.id = plan.id;
    amended.rev = 1;
    amended.items[0]!.criteria = ["Different requirement"];
    accept(map, amended);
    expect(map.plans![0]!.items[0]!.evidence).toBeNull();
    expect(map.plans![0]!.items[0]!.acceptedChecklistRevision).toBeUndefined();
    expect(map.plans![0]!.items[1]!.status).toBe("waiting");
  });
  it("caller-provided completion basis is discarded and new Verified work requires actual verification", () => {
    const map = fixture("verified");
    const draft = input("verified");
    Object.assign(draft.items[0]!, {
      acceptedChecklistRevision: 0,
      status: "done",
      evidence,
    });
    const plan = accept(map, draft);
    expect(plan.items[0]!.status).toBe("ready");
    expect(plan.items[0]!.acceptedChecklistRevision).toBeUndefined();
  });
});

it("bounds the combined decision/plan text before reserving either identity", () => {
  const map = fixture();
  const draft = input();
  draft.goal = "g".repeat(6_000);
  const before = JSON.stringify(map);
  expect(() =>
    setProposal(map, "r-01", "s-01", "d".repeat(5_000), AT, { plan: draft }),
  ).toThrow("limit");
  expect(JSON.stringify(map)).toBe(before);
});
it("a declared lead outside the room cannot gain plan permissions", () => {
  const map = fixture();
  const outside = addSession(
    map,
    { provider: "claude", label: "Outside", task: "" },
    AT,
  );
  map.rooms[0]!.lead = outside.id;
  const before = JSON.stringify(map);
  expect(() =>
    setProposal(map, "r-01", outside.id, "Decision", AT, { plan: input() }),
  ).toThrow();
  expect(JSON.stringify(map)).toBe(before);
  expect(() =>
    setProposal(map, "r-01", "s-01", "Decision", AT, { plan: input() }),
  ).not.toThrow();
});
it("removed assignments and their latest submitted evidence survive in the accepted amendment journal", () => {
  const map = fixture("verified");
  const plan = accept(map);
  submitPlanItem(map, lt(map), plan.id, 0, 1, "s-02", evidence, AT);
  const next = input("verified");
  next.id = plan.id;
  next.rev = 0;
  next.items = [next.items[1]!];
  next.items[0]!.after = [];
  accept(map, next);
  const markdown = map.planExports!.at(-1)!.content;
  expect(map.plans![0]!.items.map((item) => item.id)).toEqual([2]);
  expect(markdown).toContain("Removed items at this amendment");
  expect(markdown).toContain("Test passed");
  expect(markdown).toContain("Status: done");
});
it("human can return a verified item after completion was proposed, invalidating dependent results", () => {
  const map = fixture("verified");
  const plan = accept(map);
  submitPlanItem(map, lt(map), plan.id, 0, 1, "s-02", evidence, AT);
  verifyPlanItem(map, lt(map), plan.id, 0, 1, "s-03", "verified", "Reviewed", AT);
  submitPlanItem(map, lt(map), plan.id, 0, 2, "s-01", evidence, AT);
  verifyPlanItem(map, lt(map), plan.id, 0, 2, "s-03", "verified", "Reviewed", AT);
  const proposal = proposeCompletion(
    map,
    "r-01",
    "s-01",
    plan.id,
    0,
    "Final",
    AT,
  );
  verifyPlanItem(
    map,
    lt(map),
    plan.id,
    0,
    1,
    HUMAN,
    "returned",
    "Found a regression",
    AT,
  );
  expect(map.plans![0]!.status).toBe("active");
  expect(map.plans![0]!.items.map((item) => item.status)).toEqual([
    "returned",
    "waiting",
  ]);
  expect(map.plans![0]!.items[1]!.evidence).toBeNull();
  expect(map.rooms[0]!.proposal).toBeNull();
  expect(() =>
    resolveProposal(
      map,
      lt(map),
      "r-01",
      proposal.proposalId,
      "accept",
      { rev: proposal.rev, planId: plan.id, planRev: 0 },
      AT,
    ),
  ).toThrow();
});
it.each(["cycle", "basis"])(
  "rejects malformed persisted %s rather than enabling an assignment",
  (kind) => {
    const map = fixture("verified");
    accept(map);
    if (kind === "cycle") map.plans![0]!.items[0]!.after = [2];
    else map.plans![0]!.items[0]!.acceptedChecklistRevision = -1;
    expect(() => parseMap(JSON.stringify(map), "fixture")).toThrow();
  },
);

it("downgrade removes the verifier queue and promotion basis while keeping done and reloadable state", () => {
  const map = fixture();
  const plan = accept(map);
  submitPlanItem(map, lt(map), plan.id, 0, 1, "s-02", evidence, AT);
  setRoomMode(map, lt(map), "r-01", HUMAN, "verified", "Review remaining", {}, AT);
  const promoted = input("verified");
  promoted.id = plan.id;
  promoted.rev = 0;
  accept(map, promoted);
  setRoomMode(map, lt(map), "r-01", HUMAN, "checklist", "Enough review", {}, AT);
  const reloaded = parseMap(JSON.stringify(map), "fixture");
  expect(reloaded.plans![0]!.items[0]!.status).toBe("done");
  expect(
    reloaded.plans![0]!.items[0]!.acceptedChecklistRevision,
  ).toBeUndefined();
  expect(
    reloaded.plans![0]!.items.every(
      (item) => item.verifier === null && !item.criteria.length,
    ),
  ).toBe(true);
  const amended = input();
  amended.id = plan.id;
  amended.rev = 1;
  accept(map, amended);
  expect(map.plans![0]!.items[0]!.status).toBe("done");
});

it("captures artifact paths verbatim as evidence text without resolving or reading them", () => {
  const map = fixture();
  const plan = accept(map);
  const artifacts = [
    "/private/tmp/result.md",
    "../shared/report.md",
    "C:\\reports\\result.txt",
    "nested/line\nname",
  ];
  submitPlanItem(
    map,
    lt(map),
    plan.id,
    0,
    1,
    "s-02",
    { text: "Reproduced 🛠️", artifacts },
    AT,
  );
  expect(map.plans![0]!.items[0]!.evidence).toEqual({
    text: "Reproduced 🛠️",
    artifacts,
  });
  submitPlanItem(map, lt(map), plan.id, 0, 2, "s-01", evidence, AT);
  for (const value of artifacts)
    expect(map.planExports!.at(-1)!.content).toContain(value);
});
it.each(["goal", "evidence", "summary"])(
  "rejects non-roundtrippable UTF-8 %s before mutating or capturing another payload",
  (field) => {
    const map = fixture(field === "summary" ? "verified" : "checklist");
    if (field === "goal") {
      const draft = input();
      draft.goal = "Bad \ud800";
      const before = JSON.stringify(map);
      expect(() => accept(map, draft)).toThrow();
      expect(JSON.stringify(map)).toBe(before);
      return;
    }
    const plan = accept(map);
    if (field === "evidence") {
      const before = JSON.stringify(map);
      expect(() =>
        submitPlanItem(
          map,
          lt(map),
          plan.id,
          0,
          1,
          "s-02",
          { text: "Bad \ud800", artifacts: [] },
          AT,
        ),
      ).toThrow();
      expect(JSON.stringify(map)).toBe(before);
      return;
    }
    submitPlanItem(map, lt(map), plan.id, 0, 1, "s-02", evidence, AT);
    verifyPlanItem(map, lt(map), plan.id, 0, 1, "s-03", "verified", "Reviewed", AT);
    submitPlanItem(map, lt(map), plan.id, 0, 2, "s-01", evidence, AT);
    verifyPlanItem(map, lt(map), plan.id, 0, 2, "s-03", "verified", "Reviewed", AT);
    const before = JSON.stringify(map);
    expect(() =>
      proposeCompletion(map, "r-01", "s-01", plan.id, 0, "Bad \ud800", AT),
    ).toThrow();
    expect(JSON.stringify(map)).toBe(before);
  },
);

it("autonomous completion is idempotent and rejects unsettled or halted acceptance", () => {
  const map = autonomousMap();
  acceptRoomPlan(map, lt(map), proposedRoomPlan(map, "r-01", "s-01", autonomousDraft()), AT);
  const plan = map.plans![0]!;
  plan.autonomous = {
    budget: {
      limits: {
        attemptsPerItem: 3,
        repairWaves: 2,
        minutesPerAttempt: 10,
        sessions: 6,
        concurrent: 2,
      },
      spent: { attempts: 0, repairWaves: 0, sessions: 0, verifiers: 0, minutes: 0, launches: 0 },
      reservations: [],
    },
    integration: {
      branch: "integration",
      baseSha: "a".repeat(40),
      verifiedHead: "a".repeat(40),
      candidateHead: null,
      queue: [],
      suspended: null,
    },
    checks: [],
    coverage: {},
    criteriaVersion: {},
    attempts: [],
    ops: [
      {
        key: "op-0001",
        kind: "cleanup",
        attemptId: null,
        payload: { purpose: "completion", dir: "/integration" },
        state: "done",
        at: AT,
        settledAt: AT,
        result: { removed: true },
      },
    ],
    halted: null,
    seq: { attempt: 0, receipt: 0, check: 0, op: 1 },
  };
  plan.items.forEach((item) => {
    item.status = "verified";
  });
  expect(() =>
    proposeCompletion(map, "r-01", "s-01", plan.id, plan.rev, "By a session", AT),
  ).toThrow("only the engine");
  const card = proposeCompletion(
    map,
    "r-01",
    "s-01",
    plan.id,
    plan.rev,
    "Verified head and budget",
    AT,
    ENGINE,
  );
  const before = JSON.stringify(map);
  expect(
    proposeCompletion(
      map,
      "r-01",
      "s-01",
      plan.id,
      plan.rev,
      "Verified head and budget",
      AT,
      ENGINE,
    ),
  ).toEqual(card);
  expect(JSON.stringify(map)).toBe(before);
  for (const blocked of ["halted", "queue", "candidate", "intended"] as const) {
    const draft = structuredClone(map),
      a = draft.plans![0]!.autonomous!;
    if (blocked === "halted") a.halted = { reason: "human", at: AT, detail: "Paused" };
    if (blocked === "queue") a.integration.queue.push("at-0001");
    if (blocked === "candidate") a.integration.candidateHead = a.integration.verifiedHead;
    if (blocked === "intended")
      a.ops.push({
        key: "op-0001",
        kind: "cleanup",
        attemptId: null,
        payload: {},
        state: "intended",
        at: AT,
        settledAt: null,
        result: null,
      });
    const snapshot = JSON.stringify(draft);
    expect(() =>
      resolveProposal(
        draft,
        lt(draft),
        "r-01",
        card.proposalId,
        "accept",
        { rev: card.rev, planId: plan.id, planRev: plan.rev },
        AT,
      ),
    ).toThrow();
    expect(JSON.stringify(draft)).toBe(snapshot);
  }
  resolveProposal(
    map,
    lt(map),
    "r-01",
    card.proposalId,
    "accept",
    { rev: card.rev, planId: plan.id, planRev: plan.rev },
    AT,
  );
  expect(map.plans![0]!.status).toBe("completed");
});

it("leaves a closed autonomous room to the engine instead of cancelling before cleanup", () => {
  const map = autonomousMap();
  acceptRoomPlan(map, lt(map), proposedRoomPlan(map, "r-01", "s-01", autonomousDraft()), AT);
  for (const session of map.sessions) session.lifecycle = "closed";
  const before = JSON.stringify(map);
  reconcileRoomPlans(map, AT);
  expect(JSON.stringify(map)).toBe(before);
  expect(map.plans![0]!.status).toBe("active");
});

describe("plan item checkpoints", () => {
  const save = { done: "Parser done", next: "Wire the tests" };
  const full = {
    done: "Parser done",
    next: "Wire the tests",
    artifacts: ["src/a.ts", "docs/notes.md"],
    blocker: "Waiting for a fixture",
  };
  const edge = (length: number) => "x".repeat(length);
  /** Plan accepted, item 1 started by its owner s-02. */
  function started(mode: "checklist" | "verified" = "verified") {
    const map = fixture(mode);
    const plan = accept(map);
    updatePlanItem(map, plan.id, 0, 1, "s-02", "in_progress", undefined, AT);
    return { map, plan };
  }
  /** Verified plan, item 1 submitted by s-02 and waiting for s-03. */
  function submitted() {
    const { map, plan } = started();
    submitPlanItem(map, lt(map), plan.id, 0, 1, "s-02", evidence, AT);
    return { map, plan };
  }
  const item1 = (map: WorkMap) => map.plans![0]!.items[0]!;

  it("owner saves the latest position without touching status, note, log or evidence", () => {
    const { map, plan } = started();
    const before = JSON.stringify(map);
    const logLength = item1(map).log.length;
    expect(savePlanCheckpoint(map, plan.id, 0, 1, "s-02", full, AT)).toEqual({
      role: "owner",
      submission: null,
    });
    expect(item1(map).progress).toEqual({
      owner: {
        by: "s-02",
        at: AT,
        submission: null,
        done: "Parser done",
        next: "Wire the tests",
        artifacts: ["src/a.ts", "docs/notes.md"],
        blocker: "Waiting for a fixture",
      },
    });
    expect(item1(map).log).toHaveLength(logLength);
    // Everything else, including plan effects and the verified count, is byte-for-byte the same.
    delete item1(map).progress;
    expect(JSON.stringify(map)).toBe(before);
  });
  it("defaults artifacts and blocker and overwrites the previous checkpoint", () => {
    const { map, plan } = started();
    savePlanCheckpoint(map, plan.id, 0, 1, "s-02", full, AT);
    savePlanCheckpoint(
      map,
      plan.id,
      0,
      1,
      "s-02",
      { done: "Second", next: "Third" },
      "2026-10-04T02:00:00.000Z",
    );
    expect(item1(map).progress!.owner).toEqual({
      by: "s-02",
      at: "2026-10-04T02:00:00.000Z",
      submission: null,
      done: "Second",
      next: "Third",
      artifacts: [],
      blocker: null,
    });
  });
  it("verifier saves a checkpoint bound to the current submission without verifying", () => {
    const { map, plan } = submitted();
    const logLength = item1(map).log.length;
    expect(planSubmission(item1(map))).toBe(logLength);
    const before = JSON.stringify(map);
    expect(savePlanCheckpoint(map, plan.id, 0, 1, "s-03", full, AT)).toEqual({
      role: "verifier",
      submission: logLength,
    });
    expect(item1(map).progress!.verifier).toMatchObject({
      by: "s-03",
      submission: logLength,
      done: "Parser done",
    });
    expect(item1(map).progress!.owner).toBeUndefined();
    expect(item1(map).status).toBe("done");
    expect(item1(map).log).toHaveLength(logLength);
    delete item1(map).progress;
    expect(JSON.stringify(map)).toBe(before);
  });
  it("self-verification is impossible: the owner cannot save a verifier checkpoint", () => {
    const { map, plan } = submitted();
    expect(() =>
      savePlanCheckpoint(map, plan.id, 0, 1, "s-02", save, AT),
    ).toThrow(RoomRuleError);
    // Even when the item names the owner as its own verifier.
    item1(map).verifier = "s-02";
    const before = JSON.stringify(map);
    expect(() =>
      savePlanCheckpoint(map, plan.id, 0, 1, "s-02", save, AT),
    ).toThrow(RoomRuleError);
    expect(JSON.stringify(map)).toBe(before);
  });
  it("the human never saves a verifier checkpoint, even as the named verifier", () => {
    const { map, plan } = submitted();
    item1(map).verifier = HUMAN;
    const before = JSON.stringify(map);
    expect(() =>
      savePlanCheckpoint(map, plan.id, 0, 1, HUMAN, save, AT),
    ).toThrow(RoomRuleError);
    expect(JSON.stringify(map)).toBe(before);
  });
  it("rejects outsiders, other members and the human with a rule error and leaves the map intact", () => {
    const { map, plan } = started();
    const outsider = addSession(
      map,
      { provider: "claude", label: "Outside", task: "" },
      AT,
    );
    const before = JSON.stringify(map);
    for (const actor of [outsider.id, "s-01", "s-03", HUMAN])
      expect(() =>
        savePlanCheckpoint(map, plan.id, 0, 1, actor, save, AT),
      ).toThrow(RoomRuleError);
    expect(JSON.stringify(map)).toBe(before);
  });
  it("a checklist item has no verifier path", () => {
    const { map, plan } = started("checklist");
    const before = JSON.stringify(map);
    expect(() =>
      savePlanCheckpoint(map, plan.id, 0, 1, "s-03", save, AT),
    ).toThrow(RoomRuleError);
    expect(JSON.stringify(map)).toBe(before);
    submitPlanItem(map, lt(map), plan.id, 0, 1, "s-02", evidence, AT);
    expect(() =>
      savePlanCheckpoint(map, plan.id, 0, 1, "s-03", save, AT),
    ).toThrow(RoomRuleError);
    expect(item1(map).progress).toBeUndefined();
  });
  it("a stale revision or unknown plan is a conflict, never a rule error", () => {
    const { map, plan } = started();
    const before = JSON.stringify(map);
    expect(() =>
      savePlanCheckpoint(map, plan.id, 1, 1, "s-02", save, AT),
    ).toThrow(PlanConflictError);
    expect(() =>
      savePlanCheckpoint(map, "pl-99", 0, 1, "s-02", save, AT),
    ).toThrow(PlanConflictError);
    expect(JSON.stringify(map)).toBe(before);
  });
  it("owner needs an item in progress and the message says how to start it", () => {
    const map = fixture();
    const plan = accept(map);
    const attempt = () =>
      savePlanCheckpoint(map, plan.id, 0, 1, "s-02", save, AT);
    expect(attempt).toThrow(RoomRuleError);
    expect(attempt).toThrow("start the item with plan_update(in_progress)");
    updatePlanItem(map, plan.id, 0, 1, "s-02", "blocked", "No access", AT);
    expect(attempt).toThrow(RoomRuleError);
    updatePlanItem(map, plan.id, 0, 1, "s-02", "in_progress", undefined, AT);
    submitPlanItem(map, lt(map), plan.id, 0, 1, "s-02", evidence, AT);
    expect(attempt).toThrow(RoomRuleError);
    expect(item1(map).progress).toBeUndefined();
  });
  it("verifier needs a submitted item that is not yet verified", () => {
    const map = fixture("verified");
    const plan = accept(map);
    const attempt = () =>
      savePlanCheckpoint(map, plan.id, 0, 1, "s-03", save, AT);
    expect(attempt).toThrow(RoomRuleError);
    submitPlanItem(map, lt(map), plan.id, 0, 1, "s-02", evidence, AT);
    verifyPlanItem(map, lt(map), plan.id, 0, 1, "s-03", "verified", "Reviewed", AT);
    expect(attempt).toThrow(RoomRuleError);
    expect(item1(map).progress).toBeUndefined();
  });
  it("a plan that is no longer active takes no checkpoints", () => {
    const { map, plan } = started();
    cancelRoomPlan(map, lt(map), plan.id, 0, HUMAN, AT);
    expect(() =>
      savePlanCheckpoint(map, plan.id, 0, 1, "s-02", save, AT),
    ).toThrow();
    expect(item1(map).progress).toBeUndefined();
  });

  it.each([
    ["empty done", { ...save, done: "" }],
    ["blank done", { ...save, done: "   " }],
    ["long done", { ...save, done: edge(601) }],
    ["empty next", { ...save, next: "" }],
    ["long next", { ...save, next: edge(301) }],
    ["too many artifacts", { ...save, artifacts: Array(6).fill("a") }],
    ["empty artifact", { ...save, artifacts: [""] }],
    ["long artifact", { ...save, artifacts: [edge(257)] }],
    ["long blocker", { ...save, blocker: edge(301) }],
    ["blank blocker", { ...save, blocker: "   " }],
    ["NUL in done", { ...save, done: "bad\0text" }],
    ["lone surrogate in next", { ...save, next: "bad \ud800" }],
    ["lone surrogate in artifact", { ...save, artifacts: ["a\ud800"] }],
  ])("rejects %s without changing the map", (_name, value) => {
    const { map, plan } = started();
    const before = JSON.stringify(map);
    expect(() =>
      savePlanCheckpoint(map, plan.id, 0, 1, "s-02", value, AT),
    ).toThrow(RoomRuleError);
    expect(JSON.stringify(map)).toBe(before);
  });
  it("stores an empty blocker as null", () => {
    const { map, plan } = started();
    savePlanCheckpoint(
      map,
      plan.id,
      0,
      1,
      "s-02",
      { ...save, blocker: "" },
      AT,
    );
    expect(item1(map).progress!.owner!.blocker).toBeNull();
  });
  it("accepts every bound exactly", () => {
    const { map, plan } = started();
    savePlanCheckpoint(
      map,
      plan.id,
      0,
      1,
      "s-02",
      {
        done: edge(600),
        next: edge(300),
        artifacts: Array(5).fill(edge(256)),
        blocker: edge(300),
      },
      AT,
    );
    expect(item1(map).progress!.owner!.artifacts).toHaveLength(5);
  });

  it("old maps without progress stay valid and stored checkpoints round-trip", () => {
    const { map, plan } = submitted();
    expect(() => parseMap(JSON.stringify(map), "fixture")).not.toThrow();
    savePlanCheckpoint(map, plan.id, 0, 1, "s-03", full, AT);
    const reloaded = parseMap(JSON.stringify(map), "fixture");
    expect(reloaded.plans![0]!.items[0]!.progress).toEqual(item1(map).progress);
  });
  type Stored = Record<string, unknown>;
  it.each([
    ["long done", (c: Stored) => (c.done = edge(601))],
    ["empty next", (c: Stored) => (c.next = "")],
    ["six artifacts", (c: Stored) => (c.artifacts = Array(6).fill("a"))],
    ["long blocker", (c: Stored) => (c.blocker = edge(301))],
    ["missing blocker", (c: Stored) => delete c.blocker],
    ["negative submission", (c: Stored) => (c.submission = -1)],
  ])("rejects a stored checkpoint with %s", (_name, damage) => {
    const { map, plan } = started();
    savePlanCheckpoint(map, plan.id, 0, 1, "s-02", full, AT);
    damage(item1(map).progress!.owner as unknown as Stored);
    expect(() => parseMap(JSON.stringify(map), "fixture")).toThrow();
  });
  it("rejects stored progress that is not an object of checkpoints", () => {
    const { map } = started();
    (item1(map) as unknown as { progress: unknown }).progress = [];
    expect(() => parseMap(JSON.stringify(map), "fixture")).toThrow();
  });

  describe("lifecycle", () => {
    function amend(map: WorkMap, change: (draft: PlanDraft) => void): void {
      const draft = input("verified");
      draft.id = map.plans![0]!.id;
      draft.rev = map.plans![0]!.rev;
      change(draft);
      accept(map, draft);
    }
    it("an amendment keeps the checkpoint of an unchanged item awaiting review", () => {
      const { map, plan } = submitted();
      savePlanCheckpoint(map, plan.id, 0, 1, "s-03", full, AT);
      const kept = structuredClone(item1(map).progress);
      amend(map, (draft) => (draft.goal = "Clarified goal"));
      expect(map.plans![0]!.rev).toBe(1);
      expect(item1(map).status).toBe("done");
      expect(item1(map).progress).toEqual(kept);
    });
    it("an amendment keeps the owner checkpoint of an unchanged item in progress", () => {
      const { map, plan } = started();
      savePlanCheckpoint(map, plan.id, 0, 1, "s-02", full, AT);
      const kept = structuredClone(item1(map).progress);
      amend(map, (draft) => (draft.goal = "Clarified goal"));
      expect(item1(map).status).toBe("in_progress");
      expect(item1(map).progress).toEqual(kept);
    });
    it("an amendment drops checkpoints of changed items", () => {
      const { map, plan } = started();
      savePlanCheckpoint(map, plan.id, 0, 1, "s-02", full, AT);
      amend(map, (draft) => (draft.items[0]!.scope = "src/other.ts"));
      expect(item1(map).status).toBe("ready");
      expect(item1(map).progress).toBeUndefined();
    });
    it("an amendment drops the verifier checkpoint of a reset item", () => {
      const { map, plan } = submitted();
      savePlanCheckpoint(map, plan.id, 0, 1, "s-03", full, AT);
      amend(map, (draft) => (draft.items[0]!.criteria = ["New criterion"]));
      expect(item1(map).progress).toBeUndefined();
    });
    it("verification drops only the verifier checkpoint", () => {
      for (const verdict of ["verified", "returned"] as const) {
        const { map, plan } = started();
        savePlanCheckpoint(map, plan.id, 0, 1, "s-02", full, AT);
        submitPlanItem(map, lt(map), plan.id, 0, 1, "s-02", evidence, AT);
        savePlanCheckpoint(map, plan.id, 0, 1, "s-03", save, AT);
        verifyPlanItem(map, lt(map), plan.id, 0, 1, "s-03", verdict, "Seen", AT);
        expect(item1(map).progress?.verifier).toBeUndefined();
        expect(item1(map).progress?.owner).toMatchObject({ by: "s-02" });
      }
    });
    it("verification leaves no empty progress object behind", () => {
      const { map, plan } = submitted();
      savePlanCheckpoint(map, plan.id, 0, 1, "s-03", save, AT);
      verifyPlanItem(map, lt(map), plan.id, 0, 1, "s-03", "verified", "Seen", AT);
      expect(item1(map).progress).toBeUndefined();
    });
    it("a resubmission makes the earlier verifier position differ from the current submission", () => {
      const { map, plan } = submitted();
      savePlanCheckpoint(map, plan.id, 0, 1, "s-03", save, AT);
      const old = item1(map).progress!.verifier!;
      verifyPlanItem(map, lt(map), plan.id, 0, 1, "s-03", "returned", "Again", AT);
      submitPlanItem(map, lt(map), plan.id, 0, 1, "s-02", evidence, AT);
      expect(old.submission).not.toBe(planSubmission(item1(map)));
      expect(item1(map).progress?.verifier).toBeUndefined();
      savePlanCheckpoint(map, plan.id, 0, 1, "s-03", save, AT);
      expect(item1(map).progress!.verifier!.submission).toBe(
        planSubmission(item1(map)),
      );
    });
    it("a human return drops the verifier checkpoint of reset dependents", () => {
      const { map, plan } = submitted();
      verifyPlanItem(map, lt(map), plan.id, 0, 1, "s-03", "verified", "Reviewed", AT);
      submitPlanItem(map, lt(map), plan.id, 0, 2, "s-01", evidence, AT);
      savePlanCheckpoint(map, plan.id, 0, 2, "s-03", save, AT);
      expect(map.plans![0]!.items[1]!.progress?.verifier).toBeDefined();
      verifyPlanItem(map, lt(map), plan.id, 0, 1, HUMAN, "returned", "Regression", AT);
      expect(map.plans![0]!.items[1]!.status).toBe("waiting");
      expect(map.plans![0]!.items[1]!.progress).toBeUndefined();
    });
    it("moving verified to checklist drops verifier checkpoints and keeps the owner's", () => {
      const { map, plan } = started();
      savePlanCheckpoint(map, plan.id, 0, 1, "s-02", full, AT);
      submitPlanItem(map, lt(map), plan.id, 0, 1, "s-02", evidence, AT);
      savePlanCheckpoint(map, plan.id, 0, 1, "s-03", save, AT);
      setRoomMode(map, lt(map), "r-01", HUMAN, "checklist", "Enough checking", {}, AT);
      expect(item1(map).status).toBe("done");
      expect(item1(map).progress?.verifier).toBeUndefined();
      expect(item1(map).progress?.owner).toMatchObject({ by: "s-02" });
    });
  });

  it("autonomous plan refuses checkpoints with a usable message", () => {
    const map = autonomousMap();
    acceptRoomPlan(map, lt(map), proposedRoomPlan(map, "r-01", "s-01", autonomousDraft()), AT);
    const plan = map.plans![0]!;
    const before = JSON.stringify(map);
    const attempt = () =>
      savePlanCheckpoint(map, plan.id, plan.rev, plan.items[0]!.id, "s-01", save, AT);
    expect(attempt).toThrow(RoomRuleError);
    expect(attempt).toThrow("checkpoints are not used in autonomous plans");
    expect(JSON.stringify(map)).toBe(before);
  });
});

describe("planRemaining agrees with acceptRoomPlan", () => {
  const wide = (): PlanDraft => ({
    mode: "verified",
    goal: "Accepted complete behavior",
    items: [
      ["Parse", "s-02", "src/a.ts", []],
      ["Wire", "s-01", "src/b.ts", [1]],
      ["Docs", "s-02", "docs", [2]],
      ["Cache", "s-01", "src/c.ts", []],
      ["Bench", "s-02", "src/d.ts", [4]],
      ["Audit", "s-02", "src/e.ts", []],
    ].map(([title, owner, scope, after], index) => ({
      id: index + 1,
      title: title as string,
      owner: owner as string,
      scope: scope as string,
      after: after as number[],
      criteria: [`${title} works`],
      verifier: "s-03",
    })),
  });
  /** Verified plan: 1 verified, 2 returned, 3 waiting, 4 in progress, 5 waiting, 6 done and awaiting verification. */
  function midway(): WorkMap {
    const map = fixture("verified");
    const plan = accept(map, wide());
    updatePlanItem(map, plan.id, 0, 1, "s-02", "in_progress", undefined, AT);
    submitPlanItem(map, lt(map), plan.id, 0, 1, "s-02", evidence, AT);
    verifyPlanItem(map, lt(map), plan.id, 0, 1, "s-03", "verified", "Reviewed", AT);
    updatePlanItem(map, plan.id, 0, 2, "s-01", "in_progress", undefined, AT);
    submitPlanItem(map, lt(map), plan.id, 0, 2, "s-01", evidence, AT);
    verifyPlanItem(map, lt(map), plan.id, 0, 2, "s-03", "returned", "Redo", AT);
    updatePlanItem(map, plan.id, 0, 4, "s-01", "in_progress", undefined, AT);
    updatePlanItem(map, plan.id, 0, 6, "s-02", "in_progress", undefined, AT);
    submitPlanItem(map, lt(map), plan.id, 0, 6, "s-02", evidence, AT);
    return map;
  }
  /** Draft the amendment, plan what is left, accept it on a copy and compare with what really happened. */
  function agree(map: WorkMap, change: (draft: PlanDraft) => void) {
    const active = activeRoomPlan(map, "r-01")!;
    const amended = draftOf(active);
    change(amended);
    const probe = structuredClone(map);
    const proposal = setProposal(probe, "r-01", "s-01", "Decision", AT, {
      plan: amended,
    });
    const proposed = probe.rooms[0]!.proposal!.plan!;
    const remaining = planRemaining(activeRoomPlan(probe, "r-01"), proposed);
    resolveProposal(
      probe,
      lt(probe),
      "r-01",
      proposal.proposalId,
      "accept",
      { rev: proposal.rev, planId: proposed.id, planRev: proposed.rev },
      AT,
    );
    const accepted = activeRoomPlan(probe, "r-01")!;
    const left = accepted.items.filter(
      (row) => !planItemSatisfied(accepted, row),
    );
    expect(remaining.items.map((entry) => [entry.item.id, entry.status])).toEqual(
      left.map((row) => [row.id, row.status]),
    );
    expect(remaining.doneHidden).toBe(accepted.items.length - left.length);
    expect(remaining.removed.map((row) => row.id)).toEqual(
      active.items
        .filter(
          (old) =>
            !accepted.items.some((row) => row.id === old.id) &&
            !planItemSatisfied(active, old),
        )
        .map((old) => old.id),
    );
    return remaining;
  }
  /** The accepted plan as a draft for the next revision. */
  function draftOf(active: NonNullable<ReturnType<typeof activeRoomPlan>>) {
    return {
      id: active.id,
      rev: active.rev,
      mode: active.mode,
      goal: active.goal,
      items: active.items.map((row) => ({
        id: row.id,
        title: row.title,
        owner: row.owner,
        scope: row.scope,
        after: [...row.after],
        criteria: [...row.criteria],
        verifier: row.verifier,
      })),
    } as PlanDraft;
  }

  it("an amendment that changes nothing leaves exactly the unsatisfied items", () => {
    const remaining = agree(midway(), () => {});
    expect(remaining.items.map((entry) => entry.item.id)).toEqual([
      2, 3, 4, 5, 6,
    ]);
    expect(remaining.doneHidden).toBe(1);
  });
  it("rewording a verified item resets it and everything downstream", () => {
    const remaining = agree(midway(), (draft) => {
      draft.items[0]!.scope = "src/a2.ts";
    });
    expect(remaining.items.map((entry) => entry.mark)).toEqual([
      "redo",
      "changed",
      "changed",
      null,
      null,
      null,
    ]);
  });
  it("dropping unfinished items and adding new ones", () => {
    const remaining = agree(midway(), (draft) => {
      draft.items = draft.items.filter((row) => row.id !== 3 && row.id !== 5);
      draft.items.push({
        id: 7,
        title: "Release",
        owner: "s-01",
        scope: "src/f.ts",
        after: [1, 4],
        criteria: ["Shipped"],
        verifier: "s-03",
      });
    });
    expect(remaining.removed.map((row) => row.id)).toEqual([3, 5]);
    expect(remaining.items.find((entry) => entry.item.id === 7)).toMatchObject({
      status: "waiting",
      mark: "new",
    });
  });
  it("dropping a verified item does not list it as removed", () => {
    const remaining = agree(midway(), (draft) => {
      draft.items = draft.items.filter((row) => row.id !== 1);
      draft.items[0]!.after = [];
    });
    expect(remaining.removed).toEqual([]);
    expect(remaining.doneHidden).toBe(0);
  });
  it("Checklist to Verified promotion hides the carried-over done items", () => {
    const map = fixture();
    const plan = accept(map);
    submitPlanItem(map, lt(map), plan.id, 0, 1, "s-02", evidence, AT);
    setRoomMode(map, lt(map), "r-01", HUMAN, "verified", "Review it", {}, AT);
    const promoted = input("verified");
    promoted.id = plan.id;
    promoted.rev = 0;
    const probe = structuredClone(map);
    const proposal = setProposal(probe, "r-01", "s-01", "Decision", AT, {
      plan: promoted,
    });
    const proposed = probe.rooms[0]!.proposal!.plan!;
    const remaining = planRemaining(activeRoomPlan(probe, "r-01"), proposed);
    resolveProposal(
      probe,
      lt(probe),
      "r-01",
      proposal.proposalId,
      "accept",
      { rev: proposal.rev, planId: proposed.id, planRev: proposed.rev },
      AT,
    );
    const accepted = activeRoomPlan(probe, "r-01")!;
    expect(accepted.items[0]!.status).toBe("done");
    expect(remaining.doneHidden).toBe(1);
    expect(
      remaining.items.map((entry) => [entry.item.id, entry.status]),
    ).toEqual(
      accepted.items
        .filter((row) => !planItemSatisfied(accepted, row))
        .map((row) => [row.id, row.status]),
    );
  });
  it("an autonomous proposal lists its items without marks and does not model acceptance", () => {
    const map = autonomousMap();
    const result = planRemaining(
      undefined,
      proposedRoomPlan(map, "r-01", "s-01", autonomousDraft()),
    );
    expect(result.base).toBeNull();
    expect(result.doneHidden).toBe(0);
    expect(result.removed).toEqual([]);
    expect(result.items.map((entry) => entry.mark)).toEqual([null]);
  });
});

describe("history of plan item submissions", () => {
  const submitOnce = (map: WorkMap, planId: string, text = "Test passed") =>
    submitPlanItem(map, lt(map), planId, 0, 1, "s-02", { text, artifacts: [] }, AT);
  const returnOnce = (map: WorkMap, planId: string) =>
    verifyPlanItem(map, lt(map), planId, 0, 1, "s-03", "returned", "Again", AT);

  it("two submissions stay in order, evidence points to the latest", () => {
    const map = fixture("verified");
    const plan = accept(map);
    expect(map.plans![0]!.items[0]!.submissions).toBeUndefined();
    submitOnce(map, plan.id, "first");
    returnOnce(map, plan.id);
    submitOnce(map, plan.id, "second");
    const item = map.plans![0]!.items[0]!;
    expect(item.submissions!.map((entry) => [entry.n, entry.by, entry.evidence.text])).toEqual([
      [1, "s-02", "first"],
      [2, "s-02", "second"],
    ]);
    expect(item.evidence!.text).toBe("second");
  });

  it("verify and the human's return land on the latest submission", () => {
    const map = fixture("verified");
    const plan = accept(map);
    submitOnce(map, plan.id, "first");
    returnOnce(map, plan.id);
    submitOnce(map, plan.id, "second");
    const item = () => map.plans![0]!.items[0]!;
    expect(item().submissions![0]).toMatchObject({
      verdict: "returned",
      verdictBy: "s-03",
      verdictAt: AT,
      note: "Again",
    });
    expect(item().submissions![1]).toMatchObject({ verdict: null, verdictBy: null, verdictAt: null, note: null });
    verifyPlanItem(map, lt(map), plan.id, 0, 1, "s-03", "verified", "Fine", AT);
    expect(item().submissions![1]).toMatchObject({ verdict: "verified", verdictBy: "s-03", note: "Fine" });
    verifyPlanItem(map, lt(map), plan.id, 0, 1, HUMAN, "returned", "Regression", AT);
    // Возврат человека не затирает вердикт проверяющего: он пишет только свои поля.
    expect(item().submissions![1]).toMatchObject({
      verdict: "verified",
      verdictBy: "s-03",
      note: "Fine",
      returnedBy: HUMAN,
      returnedAt: AT,
      returnNote: "Regression",
    });
    expect(item().submissions![0]!.verdictBy).toBe("s-03");
    expect(item().submissions![0]).not.toHaveProperty("returnedBy");
  });

  it("a human return on a submission without a verdict sets only the return fields", () => {
    const map = fixture("verified");
    const plan = accept(map);
    submitOnce(map, plan.id, "first");
    verifyPlanItem(map, lt(map), plan.id, 0, 1, HUMAN, "returned", "No", AT);
    expect(map.plans![0]!.items[0]!.submissions![0]).toMatchObject({
      verdict: null,
      verdictBy: null,
      verdictAt: null,
      note: null,
      returnedBy: HUMAN,
      returnedAt: AT,
      returnNote: "No",
    });
  });

  it("stored return fields survive normalisation and a malformed one is rejected", () => {
    const map = fixture("verified");
    const plan = accept(map);
    submitOnce(map, plan.id, "first");
    verifyPlanItem(map, lt(map), plan.id, 0, 1, HUMAN, "returned", "No", AT);
    const reread = parseMap(JSON.stringify(map), "fixture");
    expect(reread.plans![0]!.items[0]!.submissions![0]!.returnNote).toBe("No");
    (map.plans![0]!.items[0]!.submissions![0] as unknown as { returnedBy: unknown }).returnedBy = 7;
    expect(() => parseMap(JSON.stringify(map), "fixture")).toThrow();
  });

  it("older submissions stay bounded in text and in paths over many submits, the newest stays whole", () => {
    const map = fixture("verified");
    const plan = accept(map);
    const paths = Array.from({ length: 12 }, (_, i) => `src/${i}/${"p".repeat(395)}`);
    for (let i = 1; i <= 12; i++) {
      submitPlanItem(map, lt(map), plan.id, 0, 1, "s-02", { text: "t".repeat(3000), artifacts: paths }, AT);
      const submissions = map.plans![0]!.items[0]!.submissions!;
      for (const older of submissions.slice(0, -1)) {
        expect(older.evidence.text.length).toBeLessThanOrEqual(PLAN_OLD_EVIDENCE_MAX);
        expect(older.evidence.artifacts.length).toBeLessThanOrEqual(PLAN_OLD_ARTIFACTS_MAX);
        for (const file of older.evidence.artifacts) expect(file.length).toBeLessThanOrEqual(300);
      }
      const newest = submissions.at(-1)!;
      expect(newest.evidence.text).toHaveLength(3000);
      expect(newest.evidence.artifacts).toEqual(paths);
      returnOnce(map, plan.id);
    }
    expect(map.plans![0]!.items[0]!.submissions).toHaveLength(5);
  });

  it("a sixth submission drops the oldest and the numbers keep growing", () => {
    const map = fixture("verified");
    const plan = accept(map);
    for (let i = 1; i <= 6; i++) {
      submitOnce(map, plan.id, `try ${i}`);
      if (i < 6) returnOnce(map, plan.id);
    }
    const item = map.plans![0]!.items[0]!;
    expect(item.submissions!.map((entry) => entry.n)).toEqual([2, 3, 4, 5, 6]);
  });

  it("older evidence is cut to 2000 characters and the newest is not", () => {
    const map = fixture("verified");
    const plan = accept(map);
    const long = "x".repeat(5000);
    submitOnce(map, plan.id, long);
    returnOnce(map, plan.id);
    submitOnce(map, plan.id, long);
    const item = map.plans![0]!.items[0]!;
    expect(item.submissions![0]!.evidence.text).toHaveLength(2000);
    expect(item.submissions![1]!.evidence.text).toHaveLength(5000);
    expect(item.evidence!.text).toHaveLength(5000);
  });

  it("a map without the field reads fine and the history starts on the next submit", () => {
    const map = fixture("verified");
    const plan = accept(map);
    submitOnce(map, plan.id, "first");
    for (const item of map.plans![0]!.items) delete item.submissions;
    const reread = parseMap(JSON.stringify(map), "fixture");
    expect(reread.plans![0]!.items[0]!.submissions).toBeUndefined();
    returnOnce(reread, plan.id);
    submitOnce(reread, plan.id, "second");
    expect(reread.plans![0]!.items[0]!.submissions!.map((entry) => entry.n)).toEqual([1]);
  });

  it("an unchanged item keeps its submissions through an amendment", () => {
    const map = fixture("verified");
    const plan = accept(map);
    submitOnce(map, plan.id, "first");
    const before = structuredClone(map.plans![0]!.items[0]!.submissions);
    const p = setProposal(map, "r-01", "s-01", "Amend", AT, {
      plan: { ...input("verified"), id: plan.id, rev: 0 },
    });
    const amended = map.rooms[0]!.proposal!.plan!;
    resolveProposal(map, lt(map), "r-01", p.proposalId, "accept", { rev: p.rev, planId: amended.id, planRev: amended.rev }, AT);
    expect(map.plans![0]!.items[0]!.submissions).toEqual(before);
  });

  it("an amendment that changes the assignment keeps the submissions", () => {
    const map = fixture("verified");
    const plan = accept(map);
    submitOnce(map, plan.id, "first");
    const before = structuredClone(map.plans![0]!.items[0]!.submissions);
    const draft = input("verified");
    draft.items[0]!.owner = "s-01";
    const p = setProposal(map, "r-01", "s-01", "Amend", AT, { plan: { ...draft, id: plan.id, rev: 0 } });
    const amended = map.rooms[0]!.proposal!.plan!;
    resolveProposal(map, lt(map), "r-01", p.proposalId, "accept", { rev: p.rev, planId: amended.id, planRev: amended.rev }, AT);
    const item = map.plans![0]!.items[0]!;
    expect(item.owner).toBe("s-01");
    expect(item.status).not.toBe("done");
    expect(item.submissions).toEqual(before);
  });

  it("a human return that clears a dependent's evidence keeps the dependent's submissions", () => {
    const map = fixture("verified");
    const plan = accept(map);
    submitOnce(map, plan.id, "first");
    verifyPlanItem(map, lt(map), plan.id, 0, 1, "s-03", "verified", "Fine", AT);
    submitPlanItem(map, lt(map), plan.id, 0, 2, "s-01", { text: "second item", artifacts: [] }, AT);
    const before = structuredClone(map.plans![0]!.items[1]!.submissions);
    expect(before).toHaveLength(1);
    verifyPlanItem(map, lt(map), plan.id, 0, 1, HUMAN, "returned", "Regression", AT);
    const dependent = map.plans![0]!.items[1]!;
    expect(dependent.evidence).toBeNull();
    expect(dependent.submissions).toEqual(before);
  });

  it.each([
    ["not an array", "oops"],
    ["a record of the wrong shape", [{ n: 1 }]],
    ["a verdict out of the set", [{ n: 1, by: "s-02", at: AT, evidence, verdict: "maybe", verdictBy: null, verdictAt: null, note: null }]],
  ])("normalisation rejects a malformed submissions value: %s", (_name, value) => {
    const map = fixture("verified");
    accept(map);
    (map.plans![0]!.items[0] as unknown as { submissions: unknown }).submissions = value;
    expect(() => parseMap(JSON.stringify(map), "fixture")).toThrow();
  });

  it("a stored history longer than the limit is read, not rejected", () => {
    const map = fixture("verified");
    accept(map);
    const long = Array.from({ length: 6 }, (_, i) => ({ n: i + 1, by: "s-02", at: AT, evidence, verdict: null, verdictBy: null, verdictAt: null, note: null }));
    (map.plans![0]!.items[0] as unknown as { submissions: unknown }).submissions = long;
    const reread = parseMap(JSON.stringify(map), "fixture");
    expect(reread.plans![0]!.items[0]!.submissions).toHaveLength(6);
  });
});
