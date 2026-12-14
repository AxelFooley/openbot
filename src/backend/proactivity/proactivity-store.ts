import { randomUUID } from "node:crypto";
import type { DynamicRecord } from "@openbot/contracts/runtime-values";
import { isDynamicRecord, isNumber } from "@openbot/contracts/runtime-values";
import {
  checkedColumn,
  databaseRow,
  databaseRows,
  optionalStringColumn,
  requiredNumberColumn,
  requiredStringColumn,
} from "../database/database-rows";
import { withTransaction } from "../database/sqlite-transaction";
import type { OpenBotDatabase } from "../openbot-database";
import {
  DEFAULT_PROACTIVITY_PREFERENCES,
  insideWakeWindow,
  localClock,
  type ProactivityPreferences,
  type ProactivityScoreComponents,
  scoreCandidate,
  validTimezone,
} from "./proactivity-policy";

export const PROACTIVITY_STATUSES = ["ready", "claimed", "delivered", "dismissed", "suppressed", "expired"] as const;
export type ProactivityStatus = (typeof PROACTIVITY_STATUSES)[number];
type ProactivityUrgency = "normal" | "urgent";
export type ProactivityFeedbackKind = "more" | "less" | "never" | "acted" | "dismissed";

export interface ProactivityCandidate {
  candidateId: string;
  agentId: string;
  dedupeKey: string;
  topic: string;
  title: string;
  summary: string;
  rationale: string;
  evidence: string[];
  sourceRefs: string[];
  evidenceRevision: string;
  preparedArtifact: string | null;
  scoreComponents: ProactivityScoreComponents;
  score: number;
  urgency: ProactivityUrgency;
  status: ProactivityStatus;
  suppressionReason: string | null;
  expiresAt: string | null;
  snoozedUntil: string | null;
  claimId: string | null;
  claimedAt: string | null;
  lastCheckedAt: string;
  createdAt: string;
  updatedAt: string;
  lastSeenAt: string;
  deliveredAt: string | null;
}

export interface ProposeCandidateInput {
  dedupeKey: string;
  topic: string;
  title: string;
  summary: string;
  rationale: string;
  evidence: string[];
  sourceRefs: string[];
  evidenceRevision?: string;
  preparedArtifact?: string;
  scoreComponents: ProactivityScoreComponents;
  urgency?: ProactivityUrgency;
  expiresAt?: string;
  checkedAt?: string;
}

export interface ClaimEditionResult {
  status: "claimed" | "quiet";
  reason: string;
  editionId: string | null;
  candidates: ProactivityCandidate[];
  needsRecheck: ProactivityCandidate[];
  editionsToday: number;
}

export interface ProactivityCommitment {
  commitmentId: string;
  agentId: string;
  dedupeKey: string;
  title: string;
  status: "open" | "done" | "dismissed";
  dueAt: string | null;
  nextCheckAt: string | null;
  sourceRef: string | null;
  detailsJson: string;
  createdAt: string;
  updatedAt: string;
}

const CLAIM_STALE_MS = 30 * 60_000;
const NORMAL_FRESH_MS = 24 * 60 * 60_000;
const URGENT_FRESH_MS = 2 * 60 * 60_000;

function parseStringArray(value: string): string[] {
  const parsed = JSON.parse(value);
  return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
}

function parseScoreComponents(value: string): ProactivityScoreComponents {
  const parsed = JSON.parse(value);
  if (!isDynamicRecord(parsed)) throw new Error("Invalid proactivity score components.");
  const number = (key: string): number => {
    const item = parsed[key];
    if (!isNumber(item)) throw new Error(`Invalid proactivity score component ${key}.`);
    return item;
  };
  return {
    value: number("value"),
    timeSensitivity: number("timeSensitivity"),
    confidence: number("confidence"),
    actionability: number("actionability"),
    novelty: number("novelty"),
    personalFit: number("personalFit"),
    penalty: number("penalty"),
  };
}

function decodeCandidate(row: DynamicRecord): ProactivityCandidate {
  return {
    candidateId: requiredStringColumn(row, "candidate_id"),
    agentId: requiredStringColumn(row, "agent_id"),
    dedupeKey: requiredStringColumn(row, "dedupe_key"),
    topic: requiredStringColumn(row, "topic"),
    title: requiredStringColumn(row, "title"),
    summary: requiredStringColumn(row, "summary"),
    rationale: requiredStringColumn(row, "rationale"),
    evidence: parseStringArray(requiredStringColumn(row, "evidence_json")),
    sourceRefs: parseStringArray(requiredStringColumn(row, "source_refs_json")),
    evidenceRevision: requiredStringColumn(row, "evidence_revision"),
    preparedArtifact: optionalStringColumn(row, "prepared_artifact"),
    scoreComponents: parseScoreComponents(requiredStringColumn(row, "score_components_json")),
    score: requiredNumberColumn(row, "score"),
    urgency: checkedColumn(row, "urgency", ["normal", "urgent"] as const),
    status: checkedColumn(row, "status", PROACTIVITY_STATUSES),
    suppressionReason: optionalStringColumn(row, "suppression_reason"),
    expiresAt: optionalStringColumn(row, "expires_at"),
    snoozedUntil: optionalStringColumn(row, "snoozed_until"),
    claimId: optionalStringColumn(row, "claim_id"),
    claimedAt: optionalStringColumn(row, "claimed_at"),
    lastCheckedAt: requiredStringColumn(row, "last_checked_at"),
    createdAt: requiredStringColumn(row, "created_at"),
    updatedAt: requiredStringColumn(row, "updated_at"),
    lastSeenAt: requiredStringColumn(row, "last_seen_at"),
    deliveredAt: optionalStringColumn(row, "delivered_at"),
  };
}

export interface ProactivityStoreOptions {
  database: OpenBotDatabase;
  now?: () => Date;
}

export class ProactivityStore {
  readonly #database: OpenBotDatabase;
  readonly #now: () => Date;

  constructor(options: ProactivityStoreOptions) {
    this.#database = options.database;
    this.#now = options.now ?? (() => new Date());
  }

  get #db() {
    return this.#database.connection;
  }

  preferences(agentId: string): ProactivityPreferences {
    const row = databaseRow(this.#db.prepare("SELECT * FROM proactivity_preferences WHERE agent_id = ?").get(agentId));
    if (!row) {
      return { agentId, ...DEFAULT_PROACTIVITY_PREFERENCES, updatedAt: this.#now().toISOString() };
    }
    return {
      agentId,
      enabled: requiredNumberColumn(row, "enabled") === 1,
      timezone: requiredStringColumn(row, "timezone"),
      wakeStartMinute: requiredNumberColumn(row, "wake_start_minute"),
      wakeEndMinute: requiredNumberColumn(row, "wake_end_minute"),
      maxEditionsPerDay: requiredNumberColumn(row, "max_editions_per_day"),
      maxItemsPerEdition: requiredNumberColumn(row, "max_items_per_edition"),
      minScore: requiredNumberColumn(row, "min_score"),
      urgentMinScore: requiredNumberColumn(row, "urgent_min_score"),
      topicCooldownHours: requiredNumberColumn(row, "topic_cooldown_hours"),
      updatedAt: requiredStringColumn(row, "updated_at"),
    };
  }

  setPreferences(
    agentId: string,
    patch: Partial<Omit<ProactivityPreferences, "agentId" | "updatedAt">>,
  ): ProactivityPreferences {
    const next = { ...this.preferences(agentId), ...patch, agentId, updatedAt: this.#now().toISOString() };
    if (!validTimezone(next.timezone)) throw new Error(`Unknown timezone: ${next.timezone}`);
    this.#db
      .prepare(
        `INSERT INTO proactivity_preferences
          (agent_id, enabled, timezone, wake_start_minute, wake_end_minute, max_editions_per_day,
           max_items_per_edition, min_score, urgent_min_score, topic_cooldown_hours, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(agent_id) DO UPDATE SET
           enabled = excluded.enabled, timezone = excluded.timezone,
           wake_start_minute = excluded.wake_start_minute, wake_end_minute = excluded.wake_end_minute,
           max_editions_per_day = excluded.max_editions_per_day,
           max_items_per_edition = excluded.max_items_per_edition, min_score = excluded.min_score,
           urgent_min_score = excluded.urgent_min_score, topic_cooldown_hours = excluded.topic_cooldown_hours,
           updated_at = excluded.updated_at`,
      )
      .run(
        agentId,
        next.enabled ? 1 : 0,
        next.timezone,
        next.wakeStartMinute,
        next.wakeEndMinute,
        next.maxEditionsPerDay,
        next.maxItemsPerEdition,
        next.minScore,
        next.urgentMinScore,
        next.topicCooldownHours,
        next.updatedAt,
      );
    return next;
  }

  propose(agentId: string, input: ProposeCandidateInput): ProactivityCandidate {
    const preferences = this.preferences(agentId);
    if (!preferences.enabled) throw new Error("Proactivity is off for this agent. A person must turn it on first.");
    const now = this.#now();
    const stamp = now.toISOString();
    const score = scoreCandidate(input.scoreComponents);
    return withTransaction(this.#db, () => {
      this.#expire(now);
      const existing = this.#byDedupe(agentId, input.dedupeKey);
      const revision = input.evidenceRevision ?? "";
      let status: ProactivityStatus = "ready";
      let suppressionReason: string | null = null;
      if (existing?.status === "delivered" && existing.evidenceRevision === revision) {
        status = "delivered";
      } else if (
        existing &&
        (existing.status === "dismissed" || existing.status === "suppressed") &&
        existing.evidenceRevision === revision &&
        score < existing.score + 15
      ) {
        status = existing.status;
        suppressionReason = existing.suppressionReason ?? "dismissed";
      } else if (this.#topicBlocked(agentId, input.topic, now)) {
        status = "suppressed";
        suppressionReason = "topic-feedback";
      } else if (score < preferences.minScore && !(input.urgency === "urgent" && score >= preferences.urgentMinScore)) {
        status = "suppressed";
        suppressionReason = "below-threshold";
      }
      const candidateId = existing?.candidateId ?? randomUUID();
      this.#db
        .prepare(
          `INSERT INTO proactivity_candidates
            (candidate_id, agent_id, dedupe_key, topic, title, summary, rationale, evidence_json,
             source_refs_json, evidence_revision, prepared_artifact, score_components_json, score, urgency,
             status, suppression_reason, expires_at, snoozed_until, claim_id, claimed_at, last_checked_at,
             created_at, updated_at, last_seen_at, delivered_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?, ?, ?)
           ON CONFLICT(agent_id, dedupe_key) DO UPDATE SET
             topic = excluded.topic, title = excluded.title, summary = excluded.summary,
             rationale = excluded.rationale, evidence_json = excluded.evidence_json,
             source_refs_json = excluded.source_refs_json, evidence_revision = excluded.evidence_revision,
             prepared_artifact = excluded.prepared_artifact,
             score_components_json = excluded.score_components_json, score = excluded.score,
             urgency = excluded.urgency, status = excluded.status,
             suppression_reason = excluded.suppression_reason, expires_at = excluded.expires_at,
             claim_id = NULL, claimed_at = NULL, last_checked_at = excluded.last_checked_at,
             updated_at = excluded.updated_at, last_seen_at = excluded.last_seen_at`,
        )
        .run(
          candidateId,
          agentId,
          input.dedupeKey,
          input.topic,
          input.title,
          input.summary,
          input.rationale,
          JSON.stringify(input.evidence),
          JSON.stringify(input.sourceRefs),
          revision,
          input.preparedArtifact ?? null,
          JSON.stringify(input.scoreComponents),
          score,
          input.urgency ?? "normal",
          status,
          suppressionReason,
          input.expiresAt ?? null,
          input.checkedAt ?? stamp,
          existing?.createdAt ?? stamp,
          stamp,
          stamp,
          existing?.deliveredAt ?? null,
        );
      const saved = this.#byDedupe(agentId, input.dedupeKey);
      if (!saved) throw new Error("Candidate was not saved.");
      return saved;
    });
  }

  list(agentId: string, status?: ProactivityStatus, limit = 50): ProactivityCandidate[] {
    this.maintain(this.#now());
    const rows = status
      ? databaseRows(
          this.#db
            .prepare(
              "SELECT * FROM proactivity_candidates WHERE agent_id = ? AND status = ? ORDER BY score DESC, updated_at DESC LIMIT ?",
            )
            .all(agentId, status, limit),
        )
      : databaseRows(
          this.#db
            .prepare(
              "SELECT * FROM proactivity_candidates WHERE agent_id = ? ORDER BY score DESC, updated_at DESC LIMIT ?",
            )
            .all(agentId, limit),
        );
    return rows.map(decodeCandidate);
  }

  claimEdition(agentId: string): ClaimEditionResult {
    const now = this.#now();
    const preferences = this.preferences(agentId);
    return withTransaction(this.#db, () => {
      this.#expire(now);
      this.#releaseStaleClaims(now);
      const editionsToday = this.#editionsToday(preferences, now);
      const quiet = (reason: string, needsRecheck: ProactivityCandidate[] = []): ClaimEditionResult => ({
        status: "quiet",
        reason,
        editionId: null,
        candidates: [],
        needsRecheck,
        editionsToday,
      });
      if (!preferences.enabled) return quiet("disabled");
      const ready = databaseRows(
        this.#db
          .prepare(
            `SELECT * FROM proactivity_candidates
             WHERE agent_id = ? AND status = 'ready'
               AND (snoozed_until IS NULL OR snoozed_until <= ?)
               AND (expires_at IS NULL OR expires_at > ?)
             ORDER BY urgency = 'urgent' DESC, score DESC, created_at ASC`,
          )
          .all(agentId, now.toISOString(), now.toISOString()),
      ).map(decodeCandidate);
      const fresh: ProactivityCandidate[] = [];
      const needsRecheck: ProactivityCandidate[] = [];
      for (const candidate of ready) {
        const age = now.getTime() - Date.parse(candidate.lastCheckedAt);
        const limit = candidate.urgency === "urgent" ? URGENT_FRESH_MS : NORMAL_FRESH_MS;
        if (!Number.isFinite(age) || age > limit) needsRecheck.push(candidate);
        else fresh.push(candidate);
      }
      const urgent = fresh.filter(
        (candidate) => candidate.urgency === "urgent" && candidate.score >= preferences.urgentMinScore,
      );
      const inWindow = insideWakeWindow(preferences, now);
      if (!inWindow && urgent.length === 0) return quiet("quiet-hours", needsRecheck);
      const pool = inWindow ? fresh : urgent;
      const eligible = pool.filter((candidate) => {
        const threshold = preferences.minScore + this.#lessFeedbackPenalty(agentId, candidate.topic, now);
        if (
          candidate.score < threshold &&
          !(candidate.urgency === "urgent" && candidate.score >= preferences.urgentMinScore)
        )
          return false;
        if (this.#topicBlocked(agentId, candidate.topic, now)) {
          this.#suppress(candidate.candidateId, "topic-feedback", now);
          return false;
        }
        if (this.#topicInCooldown(preferences, candidate.topic, now)) return false;
        return true;
      });
      if (eligible.length === 0)
        return quiet(needsRecheck.length > 0 ? "needs-recheck" : "nothing-ready", needsRecheck);
      const urgentBypass = !inWindow || eligible.some((candidate) => candidate.urgency === "urgent");
      if (editionsToday >= preferences.maxEditionsPerDay && !urgentBypass) return quiet("daily-budget", needsRecheck);
      if (editionsToday >= preferences.maxEditionsPerDay + 1) return quiet("daily-budget", needsRecheck);
      const editionId = randomUUID();
      const claimed = eligible.slice(0, preferences.maxItemsPerEdition);
      for (const candidate of claimed) {
        this.#db
          .prepare(
            "UPDATE proactivity_candidates SET status = 'claimed', claim_id = ?, claimed_at = ?, updated_at = ? WHERE candidate_id = ? AND status = 'ready'",
          )
          .run(editionId, now.toISOString(), now.toISOString(), candidate.candidateId);
      }
      return {
        status: "claimed",
        reason: urgentBypass && !inWindow ? "urgent" : "ready",
        editionId,
        candidates: claimed.map((candidate) => ({
          ...candidate,
          status: "claimed" as const,
          claimId: editionId,
          claimedAt: now.toISOString(),
        })),
        needsRecheck,
        editionsToday,
      };
    });
  }

  confirmDelivery(
    agentId: string,
    editionId: string,
    candidateIds: readonly string[],
    channel: string,
    messageRef?: string,
  ): number {
    const now = this.#now();
    return withTransaction(this.#db, () => {
      let delivered = 0;
      for (const candidateId of candidateIds) {
        const candidate = this.#byId(agentId, candidateId);
        if (candidate?.status !== "claimed" || candidate.claimId !== editionId) continue;
        this.#db
          .prepare(
            "INSERT OR IGNORE INTO proactivity_deliveries (delivery_id, agent_id, edition_id, candidate_id, channel, message_ref, delivered_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
          )
          .run(randomUUID(), agentId, editionId, candidateId, channel, messageRef ?? null, now.toISOString());
        this.#db
          .prepare(
            "UPDATE proactivity_candidates SET status = 'delivered', delivered_at = ?, claim_id = NULL, claimed_at = NULL, updated_at = ? WHERE candidate_id = ?",
          )
          .run(now.toISOString(), now.toISOString(), candidateId);
        delivered += 1;
      }
      return delivered;
    });
  }

  releaseEdition(agentId: string, editionId: string): number {
    const result = this.#db
      .prepare(
        "UPDATE proactivity_candidates SET status = 'ready', claim_id = NULL, claimed_at = NULL, updated_at = ? WHERE agent_id = ? AND claim_id = ? AND status = 'claimed'",
      )
      .run(this.#now().toISOString(), agentId, editionId);
    return Number(result.changes);
  }

  dismiss(agentId: string, candidateId: string, snoozeUntil?: string): ProactivityCandidate {
    const candidate = this.#require(agentId, candidateId);
    const now = this.#now();
    if (snoozeUntil) {
      this.#db
        .prepare(
          "UPDATE proactivity_candidates SET status = 'ready', snoozed_until = ?, claim_id = NULL, claimed_at = NULL, updated_at = ? WHERE candidate_id = ?",
        )
        .run(snoozeUntil, now.toISOString(), candidateId);
    } else {
      this.#db
        .prepare(
          "UPDATE proactivity_candidates SET status = 'dismissed', suppression_reason = 'dismissed', claim_id = NULL, claimed_at = NULL, updated_at = ? WHERE candidate_id = ?",
        )
        .run(now.toISOString(), candidateId);
      this.recordFeedback(agentId, candidate.topic, "dismissed", candidateId);
    }
    return this.#require(agentId, candidateId);
  }

  recordFeedback(
    agentId: string,
    topic: string,
    kind: ProactivityFeedbackKind,
    candidateId?: string,
    note?: string,
  ): void {
    this.#db
      .prepare(
        "INSERT INTO proactivity_feedback (feedback_id, agent_id, candidate_id, topic, kind, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(randomUUID(), agentId, candidateId ?? null, topic, kind, note ?? null, this.#now().toISOString());
    if (kind === "never") {
      this.#db
        .prepare(
          "UPDATE proactivity_candidates SET status = 'suppressed', suppression_reason = 'topic-feedback', updated_at = ? WHERE agent_id = ? AND topic = ? AND status IN ('ready', 'claimed')",
        )
        .run(this.#now().toISOString(), agentId, topic);
    }
  }

  recheck(agentId: string, candidateId: string, stillValid: boolean, evidenceRevision?: string): ProactivityCandidate {
    this.#require(agentId, candidateId);
    const now = this.#now();
    this.#db
      .prepare(
        `UPDATE proactivity_candidates SET last_checked_at = ?, updated_at = ?,
           evidence_revision = COALESCE(?, evidence_revision),
           status = CASE WHEN ? = 1 AND status IN ('ready', 'suppressed') THEN 'ready'
                         WHEN ? = 0 THEN 'suppressed' ELSE status END,
           suppression_reason = CASE WHEN ? = 0 THEN 'recheck-failed' ELSE suppression_reason END
         WHERE candidate_id = ?`,
      )
      .run(
        now.toISOString(),
        now.toISOString(),
        evidenceRevision ?? null,
        stillValid ? 1 : 0,
        stillValid ? 1 : 0,
        stillValid ? 1 : 0,
        candidateId,
      );
    return this.#require(agentId, candidateId);
  }

  upsertCommitment(
    agentId: string,
    input: {
      dedupeKey: string;
      title: string;
      status?: "open" | "done" | "dismissed";
      dueAt?: string;
      nextCheckAt?: string;
      sourceRef?: string;
      detailsJson?: string;
    },
  ): ProactivityCommitment {
    const now = this.#now().toISOString();
    const existing = databaseRow(
      this.#db
        .prepare("SELECT * FROM proactivity_commitments WHERE agent_id = ? AND dedupe_key = ?")
        .get(agentId, input.dedupeKey),
    );
    const id = existing ? requiredStringColumn(existing, "commitment_id") : randomUUID();
    this.#db
      .prepare(
        `INSERT INTO proactivity_commitments
          (commitment_id, agent_id, dedupe_key, title, status, due_at, next_check_at, source_ref, details_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(agent_id, dedupe_key) DO UPDATE SET
           title = excluded.title, status = excluded.status, due_at = excluded.due_at,
           next_check_at = excluded.next_check_at, source_ref = excluded.source_ref,
           details_json = excluded.details_json, updated_at = excluded.updated_at`,
      )
      .run(
        id,
        agentId,
        input.dedupeKey,
        input.title,
        input.status ?? "open",
        input.dueAt ?? null,
        input.nextCheckAt ?? null,
        input.sourceRef ?? null,
        input.detailsJson ?? "{}",
        existing ? requiredStringColumn(existing, "created_at") : now,
        now,
      );
    const row = databaseRow(this.#db.prepare("SELECT * FROM proactivity_commitments WHERE commitment_id = ?").get(id));
    if (!row) throw new Error("Commitment was not saved.");
    return {
      commitmentId: requiredStringColumn(row, "commitment_id"),
      agentId,
      dedupeKey: requiredStringColumn(row, "dedupe_key"),
      title: requiredStringColumn(row, "title"),
      status: checkedColumn(row, "status", ["open", "done", "dismissed"] as const),
      dueAt: optionalStringColumn(row, "due_at"),
      nextCheckAt: optionalStringColumn(row, "next_check_at"),
      sourceRef: optionalStringColumn(row, "source_ref"),
      detailsJson: requiredStringColumn(row, "details_json"),
      createdAt: requiredStringColumn(row, "created_at"),
      updatedAt: requiredStringColumn(row, "updated_at"),
    };
  }

  maintain(now: Date): { expired: number; releasedClaims: number; ready: number } {
    return withTransaction(this.#db, () => {
      const expired = this.#expire(now);
      const releasedClaims = this.#releaseStaleClaims(now);
      const row = databaseRow(
        this.#db.prepare("SELECT COUNT(*) AS count FROM proactivity_candidates WHERE status = 'ready'").get(),
      );
      const ready = row ? requiredNumberColumn(row, "count") : 0;
      this.#db
        .prepare(
          "INSERT INTO proactivity_runs (run_id, trigger_kind, started_at, finished_at, expired_count, released_claim_count, ready_count) VALUES (?, 'scheduler', ?, ?, ?, ?, ?)",
        )
        .run(randomUUID(), now.toISOString(), now.toISOString(), expired, releasedClaims, ready);
      return { expired, releasedClaims, ready };
    });
  }

  nextDueAt(): string | null {
    const row = databaseRow(
      this.#db
        .prepare(
          `SELECT MIN(due) AS due FROM (
             SELECT expires_at AS due FROM proactivity_candidates
               WHERE status IN ('ready', 'claimed') AND expires_at IS NOT NULL
             UNION ALL
             SELECT snoozed_until AS due FROM proactivity_candidates
               WHERE status = 'ready' AND snoozed_until IS NOT NULL
             UNION ALL
             SELECT strftime('%Y-%m-%dT%H:%M:%fZ', claimed_at, '+30 minutes') AS due
               FROM proactivity_candidates WHERE status = 'claimed' AND claimed_at IS NOT NULL
           )`,
        )
        .get(),
    );
    const due = row ? optionalStringColumn(row, "due") : null;
    const enabled = databaseRow(
      this.#db.prepare("SELECT COUNT(*) AS count FROM proactivity_preferences WHERE enabled = 1").get(),
    );
    if (enabled && requiredNumberColumn(enabled, "count") > 0) {
      const periodic = new Date(this.#now().getTime() + 15 * 60_000).toISOString();
      return due && due < periodic ? due : periodic;
    }
    return due;
  }

  #byDedupe(agentId: string, dedupeKey: string): ProactivityCandidate | null {
    const row = databaseRow(
      this.#db
        .prepare("SELECT * FROM proactivity_candidates WHERE agent_id = ? AND dedupe_key = ?")
        .get(agentId, dedupeKey),
    );
    return row ? decodeCandidate(row) : null;
  }

  #byId(agentId: string, candidateId: string): ProactivityCandidate | null {
    const row = databaseRow(
      this.#db
        .prepare("SELECT * FROM proactivity_candidates WHERE agent_id = ? AND candidate_id = ?")
        .get(agentId, candidateId),
    );
    return row ? decodeCandidate(row) : null;
  }

  #require(agentId: string, candidateId: string): ProactivityCandidate {
    const candidate = this.#byId(agentId, candidateId);
    if (!candidate) throw new Error("Proactive candidate not found for this agent.");
    return candidate;
  }

  #expire(now: Date): number {
    const result = this.#db
      .prepare(
        "UPDATE proactivity_candidates SET status = 'expired', claim_id = NULL, claimed_at = NULL, updated_at = ? WHERE status IN ('ready', 'claimed') AND expires_at IS NOT NULL AND expires_at <= ?",
      )
      .run(now.toISOString(), now.toISOString());
    return Number(result.changes);
  }

  #releaseStaleClaims(now: Date): number {
    const cutoff = new Date(now.getTime() - CLAIM_STALE_MS).toISOString();
    const result = this.#db
      .prepare(
        "UPDATE proactivity_candidates SET status = 'ready', claim_id = NULL, claimed_at = NULL, updated_at = ? WHERE status = 'claimed' AND claimed_at IS NOT NULL AND claimed_at <= ?",
      )
      .run(now.toISOString(), cutoff);
    return Number(result.changes);
  }

  #suppress(candidateId: string, reason: string, now: Date): void {
    this.#db
      .prepare(
        "UPDATE proactivity_candidates SET status = 'suppressed', suppression_reason = ?, updated_at = ? WHERE candidate_id = ?",
      )
      .run(reason, now.toISOString(), candidateId);
  }

  #topicBlocked(agentId: string, topic: string, now: Date): boolean {
    const row = databaseRow(
      this.#db
        .prepare(
          `SELECT kind, created_at FROM proactivity_feedback
           WHERE agent_id = ? AND topic = ? AND kind IN ('never', 'more')
           ORDER BY created_at DESC LIMIT 1`,
        )
        .get(agentId, topic),
    );
    return (
      row !== null &&
      requiredStringColumn(row, "kind") === "never" &&
      requiredStringColumn(row, "created_at") <= now.toISOString()
    );
  }

  #lessFeedbackPenalty(agentId: string, topic: string, now: Date): number {
    const since = new Date(now.getTime() - 30 * 24 * 60 * 60_000).toISOString();
    const row = databaseRow(
      this.#db
        .prepare(
          "SELECT COUNT(*) AS count FROM proactivity_feedback WHERE agent_id = ? AND topic = ? AND kind = 'less' AND created_at >= ?",
        )
        .get(agentId, topic, since),
    );
    return row && requiredNumberColumn(row, "count") > 0 ? 10 : 0;
  }

  #topicInCooldown(preferences: ProactivityPreferences, topic: string, now: Date): boolean {
    if (preferences.topicCooldownHours === 0) return false;
    const since = new Date(now.getTime() - preferences.topicCooldownHours * 60 * 60_000).toISOString();
    const delivered = databaseRow(
      this.#db
        .prepare(
          `SELECT COUNT(*) AS count FROM proactivity_deliveries AS d
           JOIN proactivity_candidates AS c ON c.candidate_id = d.candidate_id
           WHERE d.agent_id = ? AND c.topic = ? AND d.delivered_at >= ?`,
        )
        .get(preferences.agentId, topic, since),
    );
    if (delivered && requiredNumberColumn(delivered, "count") > 0) return true;
    const dismissed = databaseRow(
      this.#db
        .prepare(
          "SELECT COUNT(*) AS count FROM proactivity_feedback WHERE agent_id = ? AND topic = ? AND kind = 'dismissed' AND created_at >= ?",
        )
        .get(preferences.agentId, topic, since),
    );
    return dismissed !== null && requiredNumberColumn(dismissed, "count") > 0;
  }

  #editionsToday(preferences: ProactivityPreferences, now: Date): number {
    const today = localClock(now, preferences.timezone).dateKey;
    const since = new Date(now.getTime() - 48 * 60 * 60_000).toISOString();
    const rows = databaseRows(
      this.#db
        .prepare(
          "SELECT edition_id, MIN(delivered_at) AS first_at FROM proactivity_deliveries WHERE agent_id = ? AND delivered_at >= ? GROUP BY edition_id",
        )
        .all(preferences.agentId, since),
    );
    return rows.filter(
      (row) => localClock(new Date(requiredStringColumn(row, "first_at")), preferences.timezone).dateKey === today,
    ).length;
  }
}
