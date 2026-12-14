// @vitest-environment node
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { OpenBotDatabase } from "./openbot-database";
import type { ProactivityDeliveryEvent, ProposeCandidateInput } from "./proactivity/proactivity-store";
import { ProactivityStore } from "./proactivity/proactivity-store";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const agentId = "agent-1";

async function harness(now = new Date("2026-12-14T08:00:00.000Z")) {
  const root = await mkdtemp(join(tmpdir(), "openbot-proactivity-delivery-"));
  roots.push(root);
  let clock = now;
  const deliveries: ProactivityDeliveryEvent[] = [];
  const database = new OpenBotDatabase(root);
  await Effect.runPromise(database.initialize());
  const store = new ProactivityStore({
    database,
    now: () => clock,
    onDeliver: (event) => deliveries.push(event),
  });
  store.setPreferences(agentId, {
    enabled: true,
    timezone: "Europe/Rome",
    topicCooldownHours: 0,
    maxPerHour: 0,
    maxPerWeek: 0,
  });
  return { store, deliveries, setClock: (next: Date) => (clock = next) };
}

function candidate(patch: Partial<ProposeCandidateInput> = {}): ProposeCandidateInput {
  return {
    dedupeKey: "repair",
    topic: "repair",
    title: "Repair is unblocked",
    summary: "The part has arrived.",
    rationale: "The repair was waiting on it.",
    evidence: ["Owner said the part arrived."],
    sourceRefs: ["chat:1"],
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

function deliverOnce(store: ProactivityStore) {
  const edition = store.claimEdition(agentId);
  store.confirmDelivery(
    agentId,
    edition.editionId ?? "",
    edition.candidates.map((item) => item.candidateId),
    "chat",
  );
  return edition.candidates[0];
}

describe("proactivity delivery hook", () => {
  it("calls the transport after a delivery commits", async () => {
    const { store, deliveries } = await harness();
    store.propose(agentId, candidate());
    const delivered = deliverOnce(store);
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]?.candidates.map((item) => item.candidateId)).toEqual([delivered?.candidateId]);
  });
});

describe("proactivity push policy", () => {
  it("pushes an urgent high-score delivery once, then rate limits it", async () => {
    const { store } = await harness();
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
    expect(store.shouldPush(agentId, urgent)).toBe(true);
    store.recordPush(agentId, urgent.candidateId);
    expect(store.shouldPush(agentId, urgent)).toBe(false);
  });

  it("does not push below the push score or outside the wake window", async () => {
    const { store, setClock } = await harness();
    const normal = store.propose(agentId, candidate());
    expect(normal.score).toBeLessThan(85);
    expect(store.shouldPush(agentId, normal)).toBe(false);

    setClock(new Date("2026-12-14T23:30:00.000Z"));
    expect(store.shouldPush(agentId, normal)).toBe(false);
  });

  it("honours the person turning push off", async () => {
    const { store } = await harness();
    store.setPreferences(agentId, { pushEnabled: false, pushMinScore: 0 });
    const normal = store.propose(agentId, candidate());
    expect(store.shouldPush(agentId, normal)).toBe(false);
  });
});

describe("proactivity cross-agent dedupe", () => {
  it("suppresses the same story after another agent delivered it", async () => {
    const { store } = await harness();
    store.setPreferences("agent-2", { enabled: true, timezone: "Europe/Rome", topicCooldownHours: 0 });
    const first = store.propose("agent-2", candidate({ clusterKey: "workshop-story" }));
    const edition = store.claimEdition("agent-2");
    store.confirmDelivery("agent-2", edition.editionId ?? "", [first.candidateId], "chat");

    const second = store.propose(agentId, candidate({ dedupeKey: "repair-2", clusterKey: "workshop-story" }));
    expect(second.status).toBe("suppressed");
    expect(second.suppressionReason).toBe("cluster-overlap");
  });

  it("suppresses the same evidence hash inside one agent", async () => {
    const { store } = await harness();
    const first = store.propose(agentId, candidate({ evidenceHash: "hash-1" }));
    const edition = store.claimEdition(agentId);
    store.confirmDelivery(agentId, edition.editionId ?? "", [first.candidateId], "chat");

    const second = store.propose(agentId, candidate({ dedupeKey: "repair-again", evidenceHash: "hash-1" }));
    expect(second.status).toBe("suppressed");
    expect(second.suppressionReason).toBe("duplicate-evidence");
  });
});

describe("proactivity ignore sweep", () => {
  it("records ignored once for a delivery nobody opened after three days", async () => {
    const { store, setClock } = await harness();
    store.propose(agentId, candidate());
    deliverOnce(store);

    setClock(new Date("2026-12-18T08:00:00.000Z"));
    store.maintain(new Date("2026-12-18T08:00:00.000Z"));
    store.maintain(new Date("2026-12-18T08:05:00.000Z"));
    const ignored = store.events(agentId).filter((event) => event.kind === "ignored");
    expect(ignored).toHaveLength(1);
    expect(store.metrics(agentId).ignored).toBe(1);
  });
});
