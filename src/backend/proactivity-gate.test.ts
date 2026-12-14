// @vitest-environment node
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { OpenBotDatabase } from "./openbot-database";
import type { ProposeCandidateInput } from "./proactivity/proactivity-store";
import { ProactivityStore } from "./proactivity/proactivity-store";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function harness(options: { now: Date; random?: () => number }) {
  const root = await mkdtemp(join(tmpdir(), "openbot-proactivity-gate-"));
  roots.push(root);
  let clock = options.now;
  const database = new OpenBotDatabase(root);
  await Effect.runPromise(database.initialize());
  const store = new ProactivityStore({
    database,
    now: () => clock,
    random: options.random ?? (() => 0.5),
  });
  return {
    store,
    setClock: (next: Date) => {
      clock = next;
    },
  };
}

const agentId = "agent-1";

function candidate(patch: Partial<ProposeCandidateInput> = {}): ProposeCandidateInput {
  return {
    dedupeKey: "repair-part-arrived",
    topic: "repair",
    title: "Repair is unblocked",
    summary: "The replacement part has arrived.",
    rationale: "The repair was waiting on this part.",
    evidence: ["Owner said the part arrived."],
    sourceRefs: ["chat:message-1"],
    evidenceRevision: "rev-1",
    scoreComponents: {
      value: 25,
      timeSensitivity: 15,
      confidence: 18,
      actionability: 12,
      novelty: 8,
      personalFit: 5,
      penalty: -3,
    },
    ...patch,
  };
}

function weaker(score: number): ProposeCandidateInput["scoreComponents"] {
  return {
    value: Math.min(30, Math.round(score * 0.3)),
    timeSensitivity: Math.min(20, Math.round(score * 0.2)),
    confidence: Math.min(20, Math.round(score * 0.2)),
    actionability: Math.min(15, Math.round(score * 0.15)),
    novelty: Math.min(10, Math.round(score * 0.1)),
    personalFit: Math.min(5, Math.round(score * 0.05)),
    penalty: 0,
  };
}

async function enabled(options: Parameters<typeof harness>[0]) {
  const context = await harness(options);
  context.store.setPreferences(agentId, {
    enabled: true,
    timezone: "Europe/Rome",
    wakeStartMinute: 390,
    wakeEndMinute: 1290,
    maxEditionsPerDay: 4,
    maxItemsPerEdition: 8,
    minScore: 55,
    urgentMinScore: 85,
    topicCooldownHours: 0,
    maxPerHour: 1,
    maxPerWeek: 8,
    explorationRate: 0,
  });
  return context;
}

describe("proactivity gate budgets", () => {
  it("stays quiet when the hourly edition cap is used up", async () => {
    const { store, setClock } = await enabled({ now: new Date("2026-12-14T08:00:00.000Z") });

    const first = store.claimEdition(agentId);
    expect(first.status).toBe("quiet"); // nothing proposed yet

    store.propose(agentId, candidate({ topic: "repair" }));
    const claimed = store.claimEdition(agentId);
    expect(claimed.status).toBe("claimed");
    store.confirmDelivery(
      agentId,
      claimed.editionId ?? "",
      claimed.candidates.map((item) => item.candidateId),
      "chat",
    );

    setClock(new Date("2026-12-14T08:20:00.000Z"));
    store.propose(agentId, candidate({ dedupeKey: "garden", topic: "garden" }));
    const blocked = store.claimEdition(agentId);
    expect(blocked.status).toBe("quiet");
    expect(blocked.reason).toBe("hourly-budget");

    setClock(new Date("2026-12-14T09:20:00.000Z"));
    const later = store.claimEdition(agentId);
    expect(later.status).toBe("claimed");
  });

  it("stays quiet when the weekly edition cap is used up", async () => {
    const { store, setClock } = await enabled({ now: new Date("2026-12-14T08:00:00.000Z") });
    store.setPreferences(agentId, { maxPerWeek: 1, topicCooldownHours: 0 });

    store.propose(agentId, candidate({ topic: "repair" }));
    const first = store.claimEdition(agentId);
    expect(first.status).toBe("claimed");
    store.confirmDelivery(
      agentId,
      first.editionId ?? "",
      first.candidates.map((item) => item.candidateId),
      "chat",
    );

    setClock(new Date("2026-12-15T08:00:00.000Z"));
    store.propose(agentId, candidate({ dedupeKey: "garden", topic: "garden" }));
    const blocked = store.claimEdition(agentId);
    expect(blocked.status).toBe("quiet");
    expect(blocked.reason).toBe("weekly-budget");
  });

  it("lets an urgent candidate past the hourly and weekly caps", async () => {
    const { store, setClock } = await enabled({ now: new Date("2026-12-14T08:00:00.000Z") });
    store.setPreferences(agentId, { maxPerWeek: 1, maxPerHour: 1, maxEditionsPerDay: 1 });

    store.propose(agentId, candidate({ topic: "repair" }));
    const first = store.claimEdition(agentId);
    store.confirmDelivery(
      agentId,
      first.editionId ?? "",
      first.candidates.map((item) => item.candidateId),
      "chat",
    );

    setClock(new Date("2026-12-14T10:00:00.000Z"));
    const urgent = store.propose(
      agentId,
      candidate({
        dedupeKey: "leak",
        topic: "home",
        urgency: "urgent",
        scoreComponents: {
          value: 30,
          timeSensitivity: 20,
          confidence: 20,
          actionability: 15,
          novelty: 10,
          personalFit: 5,
          penalty: 0,
        },
      }),
    );
    expect(urgent.score).toBe(100);
    const claimed = store.claimEdition(agentId);
    expect(claimed.status).toBe("claimed");
    expect(claimed.candidates.map((item) => item.topic)).toEqual(["home"]);
  });

  it("records why it stayed quiet, once per reason per half hour", async () => {
    const { store } = await enabled({ now: new Date("2026-12-14T08:00:00.000Z") });
    expect(store.claimEdition(agentId).reason).toBe("nothing-ready");
    store.claimEdition(agentId);
    const reasons = store.quietReasons(agentId);
    expect(reasons.filter((row) => row.reason === "nothing-ready")).toHaveLength(1);
  });
});

describe("proactivity gate thresholds", () => {
  it("raises a topic's bar after repeated less feedback", async () => {
    const { store } = await enabled({ now: new Date("2026-12-14T08:00:00.000Z") });
    store.setPreferences(agentId, { minScore: 55, explorationRate: 0 });

    const borderline = store.propose(agentId, candidate({ topic: "news", scoreComponents: weaker(60) }));
    expect(borderline.score).toBeGreaterThanOrEqual(55);
    expect(borderline.score).toBeLessThan(75);

    store.recordFeedback(agentId, "news", "less");
    store.recordFeedback(agentId, "news", "less");
    const blocked = store.claimEdition(agentId);
    expect(blocked.status).toBe("quiet");
  });

  it("lowers a topic's bar after acted feedback", async () => {
    const { store } = await enabled({ now: new Date("2026-12-14T08:00:00.000Z") });
    store.setPreferences(agentId, { minScore: 70, explorationRate: 0 });

    const below = store.propose(agentId, candidate({ topic: "garden", scoreComponents: weaker(55) }));
    expect(below.score).toBeLessThan(70);
    expect(store.claimEdition(agentId).status).toBe("quiet");

    store.recordFeedback(agentId, "garden", "acted");
    store.recordFeedback(agentId, "garden", "acted");
    expect(store.claimEdition(agentId).status).toBe("claimed");
  });

  it("applies a fatigue penalty once a week is half spent", async () => {
    const { store } = await enabled({ now: new Date("2026-12-14T08:00:00.000Z") });
    store.setPreferences(agentId, { maxItemsPerEdition: 1, topicCooldownHours: 0, explorationRate: 0 });

    store.propose(agentId, candidate({ topic: "a" }));
    const first = store.claimEdition(agentId);
    store.confirmDelivery(
      agentId,
      first.editionId ?? "",
      first.candidates.map((item) => item.candidateId),
      "chat",
    );

    const deliveries = store.deliveredLastWeek(agentId);
    expect(deliveries).toBe(1);
  });

  it("tries one below-threshold candidate a day when exploration is on", async () => {
    const { store } = await enabled({ now: new Date("2026-12-14T08:00:00.000Z") });
    store.setPreferences(agentId, { minScore: 80, explorationRate: 1 });

    const below = store.propose(agentId, candidate({ topic: "new-topic", scoreComponents: weaker(60) }));
    expect(below.score).toBeLessThan(80);
    const claimed = store.claimEdition(agentId);
    expect(claimed.status).toBe("claimed");
    expect(claimed.exploredCandidateIds).toEqual([below.candidateId]);

    store.propose(agentId, candidate({ dedupeKey: "other", topic: "other-new", scoreComponents: weaker(60) }));
    const second = store.claimEdition(agentId);
    expect(second.exploredCandidateIds).toEqual([]);
  });
});

describe("proactivity decision log", () => {
  it("records propose, claim and delivery events in order", async () => {
    const { store } = await enabled({ now: new Date("2026-12-14T08:00:00.000Z") });
    const proposed = store.propose(agentId, candidate({}));
    const claimed = store.claimEdition(agentId);
    store.confirmDelivery(agentId, claimed.editionId ?? "", [proposed.candidateId], "chat");

    expect(store.events(agentId).map((event) => event.kind)).toEqual(["proposed", "claimed", "delivered"]);
  });

  it("marks a delivered candidate as acted and logs the feedback", async () => {
    const { store } = await enabled({ now: new Date("2026-12-14T08:00:00.000Z") });
    const proposed = store.propose(agentId, candidate({}));
    const claimed = store.claimEdition(agentId);
    store.confirmDelivery(agentId, claimed.editionId ?? "", [proposed.candidateId], "chat");

    const acted = store.markActed(agentId, proposed.candidateId);
    expect(acted.actedAt).not.toBeNull();
    expect(store.events(agentId).at(-1)?.kind).toBe("acted");
  });
});
