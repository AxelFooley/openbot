// @vitest-environment node
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";
import { OpenBotDatabase } from "./openbot-database";
import {
  commitmentDueDetector,
  type DetectorCursor,
  folderDeltaDetector,
  inboxDeltaDetector,
  type ProactivityDetector,
  ProactivityDetectorRunner,
} from "./proactivity/proactivity-detectors";
import { ProactivityStore } from "./proactivity/proactivity-store";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const agentId = "agent-1";

async function harness(options: { now?: Date; detectors?: readonly ProactivityDetector[] } = {}) {
  const root = await mkdtemp(join(tmpdir(), "openbot-proactivity-detectors-"));
  roots.push(root);
  let clock = options.now ?? new Date("2026-12-14T08:00:00.000Z");
  const database = new OpenBotDatabase(root);
  await Effect.runPromise(database.initialize());
  const store = new ProactivityStore({ database, now: () => clock });
  store.setPreferences(agentId, { enabled: true, timezone: "Europe/Rome", topicCooldownHours: 0 });
  const detectors = options.detectors ?? [commitmentDueDetector(store)];
  const runner = new ProactivityDetectorRunner({ store, detectors, now: () => clock });
  return { store, runner, root, setClock: (next: Date) => (clock = next) };
}

describe("proactivity detector runner", () => {
  it("watches a source without a separate approval when autoWatch is on", async () => {
    const { store, runner } = await harness();
    store.upsertCommitment(agentId, {
      dedupeKey: "tax",
      title: "File the tax return",
      nextCheckAt: "2026-12-14T07:00:00.000Z",
    });
    const polled = await runner.runOnce();
    expect(polled.polled).toBe(1);
    expect(polled.proposed).toBe(1);
    expect(store.sources(agentId)[0]?.watchApprovedAt).not.toBeNull();
    expect(store.list(agentId, "ready")).toHaveLength(1);
  });

  it("does not poll a source whose watch was revoked, even with autoWatch on", async () => {
    const { store, runner } = await harness();
    const source = store.registerSource(agentId, { kind: "commitment" });
    store.approveWatch(agentId, source.sourceId, false);
    store.upsertCommitment(agentId, {
      dedupeKey: "tax",
      title: "File the tax return",
      nextCheckAt: "2026-12-14T07:00:00.000Z",
    });
    const result = await runner.runOnce();
    expect(result.polled).toBe(0);
    expect(store.list(agentId)).toHaveLength(0);
  });

  it("leaves a folder source alone until it has a path", async () => {
    const { store } = await harness({ detectors: [folderDeltaDetector()] });
    expect(store.ensureWatchedSource(agentId, "folder")).toBeNull();
  });

  it("stops polling again when the person revokes the watch and autoWatch is off", async () => {
    const { store, runner } = await harness();
    store.setPreferences(agentId, { autoWatch: false });
    const source = store.registerSource(agentId, { kind: "commitment" });
    store.approveWatch(agentId, source.sourceId, true);
    await runner.runOnce();

    store.approveWatch(agentId, source.sourceId, false);
    const after = await runner.runOnce();
    expect(after.polled).toBe(0);
    expect(store.sources(agentId)[0]?.watchApprovedAt).toBeNull();
  });

  it("makes no candidate when a poll finds nothing new, and keeps the cursor", async () => {
    const folder = await mkdtemp(join(tmpdir(), "openbot-watch-"));
    roots.push(folder);
    const { store, runner, setClock } = await harness({
      now: new Date("2026-12-14T08:00:00.000Z"),
      detectors: [folderDeltaDetector()],
    });
    await writeFile(join(folder, "note.txt"), "hello");
    const source = store.registerSource(agentId, { kind: "folder", config: { path: folder } });
    store.approveWatch(agentId, source.sourceId, true);

    const first = await runner.runOnce();
    expect(first.proposed).toBe(1);
    const rawCursor = store.sources(agentId)[0]?.cursorJson ?? "{}";
    expect(rawCursor).toContain("note.txt");
    const cursor: DetectorCursor = JSON.parse(rawCursor);
    expect(cursor.seen?.["note.txt"]).toBeGreaterThan(0);

    setClock(new Date("2026-12-14T08:31:00.000Z"));
    const second = await runner.runOnce();
    expect(second.polled).toBe(1);
    expect(second.proposed).toBe(0);
  });

  it("records a read error on the source and keeps the run going", async () => {
    const { store, runner } = await harness({
      detectors: [
        {
          id: "broken",
          kind: "folder",
          cadenceMinutes: 1,
          async poll() {
            throw new Error("disk unreadable");
          },
        },
      ],
    });
    const source = store.registerSource(agentId, { kind: "folder", config: { path: "/nope" } });
    store.approveWatch(agentId, source.sourceId, true);
    const result = await runner.runOnce();
    expect(result.errors).toEqual([{ sourceId: source.sourceId, error: "disk unreadable" }]);
    expect(store.sources(agentId)[0]?.lastError).toBe("disk unreadable");
  });

  it("skips every source while proactivity is off for the agent", async () => {
    const { store, runner } = await harness();
    const source = store.registerSource(agentId, { kind: "commitment" });
    store.approveWatch(agentId, source.sourceId, true);
    store.setPreferences(agentId, { enabled: false });
    const result = await runner.runOnce();
    expect(result.polled).toBe(0);
    expect(result.skipped).toBe(1);
  });
});

describe("one story across agents", () => {
  it("suppresses the same inbox message after another agent delivered it", async () => {
    const root = await mkdtemp(join(tmpdir(), "openbot-shared-inbox-"));
    roots.push(root);
    const database = new OpenBotDatabase(root);
    await Effect.runPromise(database.initialize());
    const store = new ProactivityStore({ database, now: () => new Date("2026-12-14T09:00:00.000Z") });
    const reader = {
      async listSince() {
        return [
          {
            id: "m1",
            subject: "Workshop slot",
            from: "workshop@example.com",
            snippet: "Confirm?",
            receivedAt: "2026-12-14T08:59:00.000Z",
          },
        ];
      },
    };
    const runner = new ProactivityDetectorRunner({ store, detectors: [inboxDeltaDetector(reader)] });

    for (const id of ["agent-1", "agent-2"]) {
      store.setPreferences(id, { enabled: true, timezone: "Europe/Rome", topicCooldownHours: 0 });
    }

    await runner.runOnce();
    const first = store.claimEdition("agent-1");
    expect(first.status).toBe("claimed");
    store.confirmDelivery(
      "agent-1",
      first.editionId ?? "",
      first.candidates.map((item) => item.candidateId),
      "chat",
    );

    await runner.runOnce();
    const second = store.claimEdition("agent-2");
    expect(second.status).toBe("quiet");
    const held = store.list("agent-2", "suppressed");
    expect(held[0]?.suppressionReason).toBe("cluster-overlap");
    database.close();
  });
});

describe("proactivity metrics", () => {
  it("computes precision from acted and delivered", async () => {
    const { store } = await harness();
    store.propose(agentId, {
      dedupeKey: "one",
      topic: "repair",
      title: "Repair unblocked",
      summary: "Part arrived.",
      rationale: "Waiting on this.",
      evidence: ["part"],
      sourceRefs: ["chat:1"],
      scoreComponents: {
        value: 25,
        timeSensitivity: 15,
        confidence: 18,
        actionability: 12,
        novelty: 8,
        personalFit: 5,
        penalty: -3,
      },
    });
    const edition = store.claimEdition(agentId);
    store.confirmDelivery(
      agentId,
      edition.editionId ?? "",
      edition.candidates.map((item) => item.candidateId),
      "chat",
    );
    store.markActed(agentId, edition.candidates[0]?.candidateId ?? "");

    const metrics = store.metrics(agentId);
    expect(metrics.delivered).toBe(1);
    expect(metrics.acted).toBe(1);
    expect(metrics.precision).toBe(1);
  });
});
