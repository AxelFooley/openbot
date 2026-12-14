// @vitest-environment node
import { describe, expect, it } from "vitest";
import { type CalendarEventFact, calendarDeltaDetector, inboxDeltaDetector } from "./proactivity/proactivity-detectors";
import type { ProactivitySource } from "./proactivity/proactivity-store";

const agentId = "agent-1";

function source(kind: ProactivitySource["kind"], cursor = "{}"): ProactivitySource {
  return {
    sourceId: "source-1",
    agentId,
    kind,
    connectorId: null,
    configJson: "{}",
    cursorJson: cursor,
    enabled: true,
    watchApprovedAt: "2026-12-14T07:00:00.000Z",
    watchRevokedAt: null,
    lastPolledAt: null,
    lastError: null,
    createdAt: "2026-12-14T07:00:00.000Z",
    updatedAt: "2026-12-14T07:00:00.000Z",
  };
}

describe("inbox delta detector", () => {
  it("turns new mail into facts and moves the cursor forward", async () => {
    const seen: number[] = [];
    const detector = inboxDeltaDetector({
      async listSince(since, max) {
        seen.push(since);
        expect(max).toBe(5);
        return [
          {
            id: "m1",
            subject: "Workshop slot",
            from: "workshop@example.com",
            snippet: "Can you confirm?",
            receivedAt: "2026-12-14T09:12:00.000Z",
          },
        ];
      },
    });
    const result = await detector.poll({
      agentId,
      source: source("inbox"),
      cursor: { since: 1_000 },
      now: new Date("2026-12-14T09:30:00.000Z"),
      limits: { maxItems: 5 },
    });
    expect(seen).toEqual([1_000]);
    expect(result.facts).toHaveLength(1);
    expect(result.facts[0]).toMatchObject({ dedupeKey: "mail:m1", clusterKey: "mail:m1", topic: "inbox" });
    expect(result.cursor?.since).toBeGreaterThan(1_700_000_000);
  });

  it("moves the cursor forward even when the reader finds nothing", async () => {
    const detector = inboxDeltaDetector({
      async listSince() {
        return [];
      },
    });
    const result = await detector.poll({
      agentId,
      source: source("inbox"),
      cursor: { since: 1_000 },
      now: new Date("2026-12-14T09:30:00.000Z"),
      limits: { maxItems: 5 },
    });
    expect(result.facts).toEqual([]);
    expect(result.cursor?.since).toBe(Math.floor(Date.parse("2026-12-14T09:30:00.000Z") / 1000));
  });
});

describe("calendar delta detector", () => {
  it("proposes a new event with its start time in the summary", async () => {
    const events: CalendarEventFact[] = [
      {
        id: "e1",
        title: "Dentist",
        start: "2026-12-16T10:00:00Z",
        updated: "2026-12-14T08:00:00Z",
        location: "Via Roma",
      },
    ];
    const detector = calendarDeltaDetector({
      async changedSince() {
        return events;
      },
    });
    const result = await detector.poll({
      agentId,
      source: source("calendar"),
      cursor: { since: "2026-12-10T00:00:00.000Z" },
      now: new Date("2026-12-14T09:00:00.000Z"),
      limits: { maxItems: 10 },
    });
    expect(result.facts[0]?.title).toBe("Calendar: Dentist");
    expect(result.facts[0]?.clusterKey).toBe("event:e1");
    expect(result.facts[0]?.summary).toContain("Via Roma");
    expect(result.cursor?.since).toBe("2026-12-14T08:00:00Z");
  });
});
