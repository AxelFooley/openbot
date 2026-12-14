import { Effect } from "effect";
import { z } from "zod";
import type { ProactivityService } from "../proactivity/proactivity-service";
import { PROACTIVITY_STATUSES } from "../proactivity/proactivity-store";
import { openBotToolFailure, openBotToolResult } from "./routine-tools";
import { toolStep } from "./tool-operation";

const id = z.string().trim().min(1).max(200);
const topic = z.string().trim().min(1).max(120);
const timestamp = z.string().datetime({ offset: true });

const preferencesSchema = z.strictObject({
  enabled: z.boolean().optional(),
  timezone: z.string().trim().min(1).max(80).optional(),
  wakeStartMinute: z.number().int().min(0).max(1439).optional(),
  wakeEndMinute: z.number().int().min(0).max(1439).optional(),
  maxEditionsPerDay: z.number().int().min(0).max(12).optional(),
  maxItemsPerEdition: z.number().int().min(1).max(20).optional(),
  minScore: z.number().int().min(0).max(100).optional(),
  urgentMinScore: z.number().int().min(0).max(100).optional(),
  topicCooldownHours: z.number().int().min(0).max(8760).optional(),
  maxPerHour: z.number().int().min(0).max(24).optional().describe("Hard cap on editions an hour; 0 disables it."),
  maxPerWeek: z.number().int().min(0).max(200).optional().describe("Hard cap on editions a week; 0 disables it."),
  autoWatch: z
    .boolean()
    .optional()
    .describe("Read granted sources in the background without a separate per-source approval."),
  explorationRate: z
    .number()
    .min(0)
    .max(1)
    .optional()
    .describe("Chance per edition of trying one below-threshold candidate from a topic never delivered."),
});

const proposeSchema = z.strictObject({
  dedupeKey: id.describe("Stable key for the same matter and evidence revision."),
  topic,
  title: z.string().trim().min(1).max(200),
  summary: z.string().trim().min(1).max(2000),
  rationale: z.string().trim().min(1).max(2000).describe("Why this is worth the person's attention now."),
  evidence: z.array(z.string().trim().min(1).max(1000)).max(20).default([]),
  sourceRefs: z.array(z.string().trim().min(1).max(500)).max(20).default([]),
  evidenceRevision: z.string().max(200).optional(),
  preparedArtifact: z.string().max(500).optional().describe("Path or reference to reversible prepared work."),
  scoreComponents: z.strictObject({
    value: z.number().min(0).max(30),
    timeSensitivity: z.number().min(0).max(20),
    confidence: z.number().min(0).max(20),
    actionability: z.number().min(0).max(15),
    novelty: z.number().min(0).max(10),
    personalFit: z.number().min(0).max(5),
    penalty: z.number().min(-30).max(0),
  }),
  urgency: z.enum(["normal", "urgent"]).optional(),
  expiresAt: timestamp.optional(),
  checkedAt: timestamp.optional().describe("When the evidence was last checked against its source."),
  detectorId: z.string().trim().min(1).max(120).optional().describe("Which detector produced this candidate."),
  sourceId: z.string().trim().min(1).max(200).optional().describe("Which watched source it came from."),
  clusterKey: z.string().trim().min(1).max(200).optional().describe("Same story seen elsewhere, for dedupe."),
  evidenceHash: z.string().trim().max(200).optional().describe("Cheap novelty check independent of the revision."),
  attentionCost: z.number().int().min(0).max(3).optional().describe("0 digest, 1 normal, 3 urgent."),
});

const listSchema = z.strictObject({
  status: z.enum(PROACTIVITY_STATUSES).optional(),
  limit: z.number().int().min(1).max(100).optional(),
});

const confirmSchema = z.strictObject({
  editionId: id,
  candidateIds: z.array(id).min(1).max(20),
  channel: z.string().trim().min(1).max(80).default("chat"),
  messageRef: z.string().max(500).optional(),
});

const watchSchema = z.strictObject({
  kind: z.enum(["inbox", "calendar", "commitment", "folder", "webhook", "custom"]),
  connectorId: z.string().trim().min(1).max(200).optional(),
  path: z.string().trim().min(1).max(1000).optional().describe("Folder to watch, for kind folder."),
});

const commitmentSchema = z.strictObject({
  dedupeKey: id,
  title: z.string().trim().min(1).max(300),
  status: z.enum(["open", "done", "dismissed"]).optional(),
  dueAt: timestamp.optional(),
  nextCheckAt: timestamp.optional(),
  sourceRef: z.string().max(500).optional(),
  detailsJson: z.string().max(4000).optional().describe("JSON object text with commitment details."),
});

export const PROACTIVITY_TOOL_DEFINITIONS = [
  {
    name: "proactivity_get_preferences",
    description: "Read this agent's proactive delivery preferences. Proactivity is off until a person turns it on.",
    shape: {},
  },
  {
    name: "proactivity_set_preferences",
    description:
      "Change proactive delivery preferences: enabled, timezone, wake window minutes, daily edition budget, items per edition, score thresholds and topic cooldown. Only a person's message in this OpenBot chat can change them.",
    shape: preferencesSchema.shape,
  },
  {
    name: "proactivity_propose_candidate",
    description:
      "Propose one proactive candidate with evidence, provenance and score components. The host computes the score, deduplicates by dedupeKey, and suppresses weak, dismissed or muted topics. This never contacts anyone or spends money.",
    shape: proposeSchema.shape,
  },
  {
    name: "proactivity_list_candidates",
    description: "List this agent's proactive candidates, optionally by status.",
    shape: listSchema.shape,
  },
  {
    name: "proactivity_claim_edition",
    description:
      "Ask the host delivery gate for the next edition. It enforces enabled state, quiet hours, daily budget, topic cooldown, expiry and evidence freshness. A quiet result means send nothing; needsRecheck items must be checked against their source first.",
    shape: {},
  },
  {
    name: "proactivity_confirm_delivery",
    description:
      "Confirm that claimed candidates were actually delivered in chat. Call only after the message is sent. This records the delivery for budget and cooldown.",
    shape: confirmSchema.shape,
  },
  {
    name: "proactivity_release_edition",
    description: "Release a claimed edition without delivery, so its candidates can be claimed again.",
    shape: { editionId: id },
  },
  {
    name: "proactivity_dismiss_candidate",
    description: "Dismiss one candidate, or snooze it until a time. Dismissal suppresses the same evidence revision.",
    shape: { candidateId: id, snoozeUntil: timestamp.optional() },
  },
  {
    name: "proactivity_record_feedback",
    description:
      "Record the person's feedback on a topic: more, less, never, acted or dismissed. Only a person's message in this OpenBot chat can record feedback.",
    shape: {
      topic,
      kind: z.enum(["more", "less", "never", "acted", "dismissed"]),
      candidateId: id.optional(),
      note: z.string().max(1000).optional(),
    },
  },
  {
    name: "proactivity_recheck_candidate",
    description:
      "Record a fresh source check for one candidate. stillValid false suppresses it; true makes it eligible again.",
    shape: { candidateId: id, stillValid: z.boolean(), evidenceRevision: z.string().max(200).optional() },
  },
  {
    name: "proactivity_list_sources",
    description: "List the sources this agent watches, with their watch approval, last poll and last read error.",
    shape: {},
  },
  {
    name: "proactivity_watch_source",
    description:
      "Start watching one source in the background, for example a folder. Only a person's message in this OpenBot chat can approve a watch, and the same call revokes it. Reading is all a source can do.",
    shape: watchSchema.shape,
  },
  {
    name: "proactivity_unwatch_source",
    description: "Stop polling one watched source. Only a person's message in this OpenBot chat can revoke a watch.",
    shape: { sourceId: id },
  },
  {
    name: "proactivity_metrics",
    description:
      "Read this agent's proactive delivery precision: delivered, acted, dismissed, ignored, editions, quiet editions and the precision ratio.",
    shape: {},
  },
  {
    name: "proactivity_mark_acted",
    description:
      "Record that the person acted on a delivered candidate. Only for a real action you can point at, such as the reply being sent or the document opened.",
    shape: { candidateId: id },
  },
  {
    name: "proactivity_upsert_commitment",
    description: "Save or update one open commitment, goal or dependency for later proactive checks.",
    shape: commitmentSchema.shape,
  },
] as const;

export const PROACTIVITY_TOOL_NAMES: ReadonlySet<string> = new Set(
  PROACTIVITY_TOOL_DEFINITIONS.map((tool) => tool.name),
);

const PERSON_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "proactivity_set_preferences",
  "proactivity_record_feedback",
  "proactivity_watch_source",
  "proactivity_unwatch_source",
]);

export const handleProactivityTool = Effect.fn("ProactivityTools.handle")(function* (
  tool: string,
  args: unknown,
  proactivity: ProactivityService | null,
  agentId: string,
  personChat: boolean,
  redact: (text: string) => string,
) {
  if (!PROACTIVITY_TOOL_NAMES.has(tool)) return null;
  if (!proactivity) return openBotToolFailure("Proactivity is unavailable.");
  if (PERSON_ONLY_TOOLS.has(tool) && !personChat) {
    return openBotToolFailure(
      "Only a person's message in your OpenBot chat can change proactivity preferences or record feedback. Do not retry in this turn.",
    );
  }
  const store = proactivity.store;
  const operation = Effect.gen(function* () {
    switch (tool) {
      case "proactivity_get_preferences":
        return openBotToolResult(store.preferences(agentId));
      case "proactivity_set_preferences": {
        const input = yield* toolStep(() => preferencesSchema.parse(args ?? {}));
        return openBotToolResult(store.setPreferences(agentId, input));
      }
      case "proactivity_propose_candidate": {
        const input = yield* toolStep(() => proposeSchema.parse(args));
        return openBotToolResult(store.propose(agentId, input));
      }
      case "proactivity_list_candidates": {
        const input = yield* toolStep(() => listSchema.parse(args ?? {}));
        return openBotToolResult(store.list(agentId, input.status, input.limit));
      }
      case "proactivity_claim_edition":
        return openBotToolResult(store.claimEdition(agentId));
      case "proactivity_confirm_delivery": {
        const input = yield* toolStep(() => confirmSchema.parse(args));
        return openBotToolResult({
          delivered: store.confirmDelivery(
            agentId,
            input.editionId,
            input.candidateIds,
            input.channel,
            input.messageRef,
          ),
        });
      }
      case "proactivity_release_edition": {
        const input = yield* toolStep(() => z.strictObject({ editionId: id }).parse(args));
        return openBotToolResult({ released: store.releaseEdition(agentId, input.editionId) });
      }
      case "proactivity_dismiss_candidate": {
        const input = yield* toolStep(() =>
          z.strictObject({ candidateId: id, snoozeUntil: timestamp.optional() }).parse(args),
        );
        return openBotToolResult(store.dismiss(agentId, input.candidateId, input.snoozeUntil));
      }
      case "proactivity_record_feedback": {
        const input = yield* toolStep(() =>
          z
            .strictObject({
              topic,
              kind: z.enum(["more", "less", "never", "acted", "dismissed"]),
              candidateId: id.optional(),
              note: z.string().max(1000).optional(),
            })
            .parse(args),
        );
        store.recordFeedback(agentId, input.topic, input.kind, input.candidateId, input.note);
        return openBotToolResult({ recorded: true });
      }
      case "proactivity_list_sources":
        return openBotToolResult({ sources: store.sources(agentId) });
      case "proactivity_watch_source": {
        const input = yield* toolStep(() => watchSchema.parse(args ?? {}));
        const existing = store.sources(agentId).find((source) => source.kind === input.kind);
        const source =
          existing ??
          store.registerSource(agentId, {
            kind: input.kind,
            connectorId: input.connectorId ?? null,
            config: input.path ? { path: input.path } : {},
          });
        const watching = source.watchApprovedAt !== null;
        return openBotToolResult({
          source: store.approveWatch(agentId, source.sourceId, !watching),
          watching: !watching,
          existed: existing !== undefined,
        });
      }
      case "proactivity_unwatch_source": {
        const input = yield* toolStep(() => z.strictObject({ sourceId: id }).parse(args));
        return openBotToolResult({ source: store.approveWatch(agentId, input.sourceId, false) });
      }
      case "proactivity_metrics":
        return openBotToolResult(store.metrics(agentId));
      case "proactivity_mark_acted": {
        const input = yield* toolStep(() => z.strictObject({ candidateId: id }).parse(args));
        return openBotToolResult(store.markActed(agentId, input.candidateId));
      }
      case "proactivity_recheck_candidate": {
        const input = yield* toolStep(() =>
          z
            .strictObject({
              candidateId: id,
              stillValid: z.boolean(),
              evidenceRevision: z.string().max(200).optional(),
            })
            .parse(args),
        );
        return openBotToolResult(store.recheck(agentId, input.candidateId, input.stillValid, input.evidenceRevision));
      }
      default: {
        const input = yield* toolStep(() => commitmentSchema.parse(args));
        return openBotToolResult(store.upsertCommitment(agentId, input));
      }
    }
  });
  return yield* operation.pipe(
    Effect.catch((failure) =>
      Effect.succeed(
        openBotToolFailure(redact(failure instanceof Error ? failure.message : "Proactivity operation failed.")),
      ),
    ),
  );
});
