// @vitest-environment node

import { describe, expect, it } from "vitest";
import { buildAttentionQueue } from "./attention-queue";

const agentId = "agent-1";
const threadId = "thread-1";

function baseSources(overrides: Partial<Parameters<typeof buildAttentionQueue>[0]> = {}) {
  return {
    agents: [{ id: agentId, threadId }],
    tasks: () => [],
    pending: { prompts: [], approvals: [], takeovers: [] },
    unread: () => false,
    latestReply: () => null,
    turnAttachments: () => [],
    ...overrides,
  };
}

describe("attention queue proactive items", () => {
  it("lists a delivered proactive candidate as its own kind", () => {
    const items = buildAttentionQueue(
      baseSources({
        proactive: () => [
          {
            candidateId: "candidate-1",
            title: "Repair is unblocked",
            summary: "The part arrived and the slot closes Friday.",
            updatedAt: "2026-12-14T09:00:00.000Z",
          },
        ],
      }),
    );
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      id: `proactive:${agentId}:candidate-1`,
      kind: "proactive",
      agentId,
      taskId: null,
    });
  });

  it("keeps the queue unchanged when no proactive source is wired", () => {
    const items = buildAttentionQueue(baseSources());
    expect(items.every((item) => item.kind !== "proactive")).toBe(true);
  });
});
