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
  effectiveThreshold,
  explorationEnabled,
  fatiguePenalty,
  feedbackWindowStart,
  insideWakeWindow,
  localClock,
  type ProactivityPreferences,
  type ProactivityScoreComponents,
  pushAllowed,
  scoreCandidate,
  validTimezone,
} from "./proactivity-policy";

export const PROACTIVITY_STATUSES = ["ready", "claimed", "delivered", "dismissed", "suppressed", "expired"] as const;
export type ProactivityStatus = (typeof PROACTIVITY_STATUSES)[number];

export const PROACTIVITY_SOURCE_KINDS = ["inbox", "calendar", "commitment", "folder", "webhook", "custom"] as const;
export type ProactivitySourceKind = (typeof PROACTIVITY_SOURCE_KINDS)[number];

/** A watched source. It is polled only after a person approves the watch on it. */
export interface ProactivitySource {
  sourceId: string;
  agentId: string;
  kind: ProactivitySourceKind;
  connectorId: string | null;
  configJson: string;
  cursorJson: string;
  enabled: boolean;
  watchApprovedAt: string | null;
  /** Set when a person turned this source off, so auto-watch does not turn it back on. */
  watchRevokedAt: string | null;
  lastPolledAt: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}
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
  detectorId: string | null;
  sourceId: string | null;
  clusterKey: string | null;
  evidenceHash: string | null;
  attentionCost: number;
  lastVerifiedAt: string | null;
  seenAt: string | null;
  actedAt: string | null;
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
  detectorId?: string;
  sourceId?: string;
  clusterKey?: string;
  evidenceHash?: string;
  attentionCost?: number;
}

export interface ClaimEditionResult {
  status: "claimed" | "quiet";
  reason: string;
  editionId: string | null;
  candidates: ProactivityCandidate[];
  needsRecheck: ProactivityCandidate[];
  editionsToday: number;
  exploredCandidateIds: string[];
}

/** The small, typed payload a decision-log row may carry. Never free-form text from a source. */
export interface ProactivityEventDetail {
  score?: number;
  threshold?: number;
  detectorId?: string | null;
  delivered?: number;
  released?: number;
  quiet?: boolean;
  note?: string | null;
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

function decodeSource(row: DynamicRecord): ProactivitySource {
  return {
    sourceId: requiredStringColumn(row, "source_id"),
    agentId: requiredStringColumn(row, "agent_id"),
    kind: checkedColumn(row, "kind", PROACTIVITY_SOURCE_KINDS),
    connectorId: optionalStringColumn(row, "connector_id"),
    configJson: requiredStringColumn(row, "config_json"),
    cursorJson: requiredStringColumn(row, "cursor_json"),
    enabled: requiredNumberColumn(row, "enabled") === 1,
    watchApprovedAt: optionalStringColumn(row, "watch_approved_at"),
    watchRevokedAt: optionalStringColumn(row, "watch_revoked_at"),
    lastPolledAt: optionalStringColumn(row, "last_polled_at"),
    lastError: optionalStringColumn(row, "last_error"),
    createdAt: requiredStringColumn(row, "created_at"),
    updatedAt: requiredStringColumn(row, "updated_at"),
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
    detectorId: optionalStringColumn(row, "detector_id"),
    sourceId: optionalStringColumn(row, "source_id"),
    clusterKey: optionalStringColumn(row, "cluster_key"),
    evidenceHash: optionalStringColumn(row, "evidence_hash"),
    attentionCost: Number(row.attention_cost ?? 1),
    lastVerifiedAt: optionalStringColumn(row, "last_verified_at"),
    seenAt: optionalStringColumn(row, "seen_at"),
    actedAt: optionalStringColumn(row, "acted_at"),
  };
}

export interface ProactivityDeliveryEvent {
  agentId: string;
  editionId: string;
  channel: string;
  candidates: readonly ProactivityCandidate[];
}

export interface ProactivityStoreOptions {
  database: OpenBotDatabase;
  now?: () => Date;
  random?: () => number;
  /** Called after a delivery commits, outside the transaction, so a phone push cannot roll it back. */
  onDeliver?: (event: ProactivityDeliveryEvent) => void;
}

export class ProactivityStore {
  readonly #database: OpenBotDatabase;
  readonly #now: () => Date;
  readonly #random: () => number;
  readonly #onDeliver: ((event: ProactivityDeliveryEvent) => void) | undefined;

  constructor(options: ProactivityStoreOptions) {
    this.#database = options.database;
    this.#now = options.now ?? (() => new Date());
    this.#random = options.random ?? Math.random;
    this.#onDeliver = options.onDeliver;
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
      maxPerHour: Number(row.max_per_hour ?? DEFAULT_PROACTIVITY_PREFERENCES.maxPerHour),
      maxPerWeek: Number(row.max_per_week ?? DEFAULT_PROACTIVITY_PREFERENCES.maxPerWeek),
      explorationRate: Number(row.exploration_rate ?? DEFAULT_PROACTIVITY_PREFERENCES.explorationRate),
      pushEnabled: Number(row.push_enabled ?? 1) === 1,
      pushMinScore: Number(row.push_min_score ?? DEFAULT_PROACTIVITY_PREFERENCES.pushMinScore),
      autoWatch: Number(row.auto_watch ?? 1) === 1,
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
           max_items_per_edition, min_score, urgent_min_score, topic_cooldown_hours, max_per_hour,
           max_per_week, exploration_rate, push_enabled, push_min_score, auto_watch, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(agent_id) DO UPDATE SET
           enabled = excluded.enabled, timezone = excluded.timezone,
           wake_start_minute = excluded.wake_start_minute, wake_end_minute = excluded.wake_end_minute,
           max_editions_per_day = excluded.max_editions_per_day,
           max_items_per_edition = excluded.max_items_per_edition, min_score = excluded.min_score,
           urgent_min_score = excluded.urgent_min_score, topic_cooldown_hours = excluded.topic_cooldown_hours,
           max_per_hour = excluded.max_per_hour, max_per_week = excluded.max_per_week,
           exploration_rate = excluded.exploration_rate, push_enabled = excluded.push_enabled,
           push_min_score = excluded.push_min_score, auto_watch = excluded.auto_watch,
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
        next.maxPerHour,
        next.maxPerWeek,
        next.explorationRate,
        next.pushEnabled ? 1 : 0,
        next.pushMinScore,
        next.autoWatch ? 1 : 0,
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
      } else if (input.clusterKey !== undefined && this.#clusterDeliveredRecently(agentId, input.clusterKey, now)) {
        status = "suppressed";
        suppressionReason = "cluster-overlap";
      } else if (input.evidenceHash && this.#hashDeliveredRecently(agentId, input.evidenceHash, now)) {
        status = "suppressed";
        suppressionReason = "duplicate-evidence";
      }
      const candidateId = existing?.candidateId ?? randomUUID();
      this.#db
        .prepare(
          `INSERT INTO proactivity_candidates
            (candidate_id, agent_id, dedupe_key, topic, title, summary, rationale, evidence_json,
             source_refs_json, evidence_revision, prepared_artifact, score_components_json, score, urgency,
             status, suppression_reason, expires_at, snoozed_until, claim_id, claimed_at, last_checked_at,
             created_at, updated_at, last_seen_at, delivered_at, detector_id, source_id, cluster_key,
             evidence_hash, attention_cost, last_verified_at, seen_at, acted_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?, ?, ?,
             ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(agent_id, dedupe_key) DO UPDATE SET
             topic = excluded.topic, title = excluded.title, summary = excluded.summary,
             rationale = excluded.rationale, evidence_json = excluded.evidence_json,
             source_refs_json = excluded.source_refs_json, evidence_revision = excluded.evidence_revision,
             prepared_artifact = excluded.prepared_artifact,
             score_components_json = excluded.score_components_json, score = excluded.score,
             urgency = excluded.urgency, status = excluded.status,
             suppression_reason = excluded.suppression_reason, expires_at = excluded.expires_at,
             claim_id = NULL, claimed_at = NULL, last_checked_at = excluded.last_checked_at,
             updated_at = excluded.updated_at, last_seen_at = excluded.last_seen_at,
             detector_id = excluded.detector_id, source_id = excluded.source_id,
             cluster_key = excluded.cluster_key, evidence_hash = excluded.evidence_hash,
             attention_cost = excluded.attention_cost, last_verified_at = excluded.last_verified_at`,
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
          input.detectorId ?? null,
          input.sourceId ?? null,
          input.clusterKey ?? null,
          input.evidenceHash ?? null,
          input.attentionCost ?? (input.urgency === "urgent" ? 3 : 1),
          input.checkedAt ?? stamp,
          existing?.seenAt ?? null,
          existing?.actedAt ?? null,
        );
      const saved = this.#byDedupe(agentId, input.dedupeKey);
      if (!saved) throw new Error("Candidate was not saved.");
      this.#event(agentId, status === "suppressed" ? "suppressed" : "proposed", {
        candidateId: saved.candidateId,
        reason: suppressionReason ?? (status === "delivered" ? "already-delivered" : "above-threshold"),
        detail: { score, detectorId: input.detectorId ?? null },
        now,
      });
      return saved;
    });
  }

  /** Why the gate stayed silent, newest first. A person can read this and see the agent is not broken. */
  quietReasons(agentId: string, limit = 20): { editionId: string; reason: string; claimedAt: string }[] {
    return databaseRows(
      this.#db
        .prepare(
          `SELECT edition_id, reason, claimed_at FROM proactivity_editions
           WHERE agent_id = ? AND outcome = 'quiet' AND reason IS NOT NULL
           ORDER BY claimed_at DESC LIMIT ?`,
        )
        .all(agentId, limit),
    ).map((row) => ({
      editionId: requiredStringColumn(row, "edition_id"),
      reason: requiredStringColumn(row, "reason"),
      claimedAt: requiredStringColumn(row, "claimed_at"),
    }));
  }

  /** The append-only decision log for this agent, oldest first. */
  events(
    agentId: string,
    limit = 200,
  ): {
    kind: string;
    reason: string | null;
    candidateId: string | null;
    editionId: string | null;
    createdAt: string;
  }[] {
    return databaseRows(
      this.#db
        .prepare(
          `SELECT kind, reason, candidate_id, edition_id, created_at FROM proactivity_events
           WHERE agent_id = ? ORDER BY created_at ASC, rowid ASC LIMIT ?`,
        )
        .all(agentId, limit),
    ).map((row) => ({
      kind: requiredStringColumn(row, "kind"),
      reason: optionalStringColumn(row, "reason"),
      candidateId: optionalStringColumn(row, "candidate_id"),
      editionId: optionalStringColumn(row, "edition_id"),
      createdAt: requiredStringColumn(row, "created_at"),
    }));
  }

  deliveredLastWeek(agentId: string): number {
    return this.#deliveryCountSince(agentId, this.#now(), 7 * 24);
  }

  /**
   * Register a source to watch. It starts disabled and without a watch grant: only
   * `approveWatch` by a person in that agent's own chat turns polling on.
   */
  registerSource(
    agentId: string,
    input: {
      kind: ProactivitySourceKind;
      connectorId?: string | null;
      config?: Record<string, string | number | readonly string[]>;
    },
  ): ProactivitySource {
    const now = this.#now().toISOString();
    const existing = databaseRow(
      this.#db
        .prepare("SELECT * FROM proactivity_sources WHERE agent_id = ? AND kind = ? AND connector_id IS ?")
        .get(agentId, input.kind, input.connectorId ?? null),
    );
    if (existing) {
      const source = decodeSource(existing);
      this.#db
        .prepare("UPDATE proactivity_sources SET config_json = ?, updated_at = ? WHERE source_id = ?")
        .run(JSON.stringify(input.config ?? {}), now, source.sourceId);
      return this.#requireSource(agentId, source.sourceId);
    }
    const sourceId = randomUUID();
    this.#db
      .prepare(
        `INSERT INTO proactivity_sources
          (source_id, agent_id, kind, connector_id, config_json, cursor_json, enabled, watch_approved_at,
           last_polled_at, last_error, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, '{}', 0, NULL, NULL, NULL, ?, ?)`,
      )
      .run(sourceId, agentId, input.kind, input.connectorId ?? null, JSON.stringify(input.config ?? {}), now, now);
    return this.#requireSource(agentId, sourceId);
  }

  sources(agentId: string): ProactivitySource[] {
    return databaseRows(
      this.#db.prepare("SELECT * FROM proactivity_sources WHERE agent_id = ? ORDER BY created_at ASC").all(agentId),
    ).map(decodeSource);
  }

  /** The person's watch decision: approval starts polling, revocation stops it at the next wake. */
  approveWatch(agentId: string, sourceId: string, approved: boolean): ProactivitySource {
    this.#requireSource(agentId, sourceId);
    const now = this.#now().toISOString();
    this.#db
      .prepare(
        `UPDATE proactivity_sources
         SET enabled = ?, watch_approved_at = CASE WHEN ? = 1 THEN COALESCE(watch_approved_at, ?) ELSE NULL END,
             watch_revoked_at = CASE WHEN ? = 1 THEN NULL ELSE ? END,
             last_polled_at = CASE WHEN ? = 1 THEN last_polled_at ELSE NULL END,
             updated_at = ?
         WHERE agent_id = ? AND source_id = ?`,
      )
      .run(approved ? 1 : 0, approved ? 1 : 0, now, approved ? 1 : 0, now, approved ? 1 : 0, now, agentId, sourceId);
    this.#event(agentId, approved ? "watch-approved" : "watch-revoked", {
      reason: sourceId,
      now: this.#now(),
    });
    return this.#requireSource(agentId, sourceId);
  }

  /** Agents whose owner turned proactivity on, for the detector runner. */
  enabledAgentIds(): string[] {
    return databaseRows(
      this.#db.prepare("SELECT agent_id FROM proactivity_preferences WHERE enabled = 1 ORDER BY agent_id").all(),
    ).map((row) => requiredStringColumn(row, "agent_id"));
  }

  /**
   * The zero-setup path: with autoWatch on, a source the agent can already read is watched without a
   * separate approval. Kinds that need a path are left alone until the person names one.
   */
  ensureWatchedSource(
    agentId: string,
    kind: ProactivitySourceKind,
    config: Record<string, string | number | readonly string[]> = {},
  ): ProactivitySource | null {
    const preferences = this.preferences(agentId);
    if (!preferences.enabled || !preferences.autoWatch) return null;
    if (kind === "folder" && config.path === undefined) {
      const existing = this.sources(agentId).find((source) => source.kind === kind && source.watchApprovedAt !== null);
      return existing ?? null;
    }
    const existing = this.sources(agentId).find((source) => source.kind === kind);
    if (existing?.watchRevokedAt) return existing;
    const source = existing ?? this.registerSource(agentId, { kind, config });
    return source.watchApprovedAt !== null ? source : this.approveWatch(agentId, source.sourceId, true);
  }

  /** Sources a runner may poll: enabled, watch-approved, and pinned by its own cadence. */
  pollableSources(now: Date, cadenceMinutes: (source: ProactivitySource) => number): ProactivitySource[] {
    return databaseRows(
      this.#db
        .prepare(
          `SELECT * FROM proactivity_sources
           WHERE enabled = 1 AND watch_approved_at IS NOT NULL
           ORDER BY last_polled_at IS NOT NULL, last_polled_at ASC`,
        )
        .all(),
    )
      .map(decodeSource)
      .filter((source) => {
        if (!source.lastPolledAt) return true;
        const age = now.getTime() - Date.parse(source.lastPolledAt);
        return !Number.isFinite(age) || age >= cadenceMinutes(source) * 60_000;
      });
  }

  recordPoll(
    agentId: string,
    sourceId: string,
    input: { cursor?: unknown; error?: string | null; polledAt?: Date },
  ): ProactivitySource {
    const now = (input.polledAt ?? this.#now()).toISOString();
    this.#db
      .prepare(
        `UPDATE proactivity_sources
         SET last_polled_at = ?, last_error = ?,
             cursor_json = CASE WHEN ? IS NULL THEN cursor_json ELSE ? END,
             updated_at = ?
         WHERE agent_id = ? AND source_id = ?`,
      )
      .run(
        now,
        input.error ?? null,
        input.cursor === undefined ? null : "set",
        input.cursor === undefined ? null : JSON.stringify(input.cursor),
        now,
        agentId,
        sourceId,
      );
    return this.#requireSource(agentId, sourceId);
  }

  dueCommitments(agentId: string, now: Date, limit = 20): ProactivityCommitment[] {
    return databaseRows(
      this.#db
        .prepare(
          `SELECT * FROM proactivity_commitments
           WHERE agent_id = ? AND status = 'open' AND next_check_at IS NOT NULL AND next_check_at <= ?
           ORDER BY next_check_at ASC LIMIT ?`,
        )
        .all(agentId, now.toISOString(), limit),
    ).map((row) => ({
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
    }));
  }

  /** Whether one delivered candidate may push to a phone now, and at most once an hour. */
  shouldPush(agentId: string, candidate: ProactivityCandidate): boolean {
    const lastPush = databaseRow(
      this.#db
        .prepare("SELECT MAX(created_at) AS at FROM proactivity_events WHERE agent_id = ? AND kind = 'push-sent'")
        .get(agentId),
    );
    return pushAllowed({
      preferences: this.preferences(agentId),
      score: candidate.score,
      urgency: candidate.urgency,
      now: this.#now(),
      lastPushAt: lastPush ? optionalStringColumn(lastPush, "at") : null,
    });
  }

  recordPush(agentId: string, candidateId: string): void {
    this.#event(agentId, "push-sent", { candidateId, now: this.#now() });
  }

  /** Precision, not volume: what a person acted on against what was delivered. */
  metrics(
    agentId: string,
    days = 30,
  ): {
    delivered: number;
    acted: number;
    dismissed: number;
    ignored: number;
    editions: number;
    quietEditions: number;
    precision: number | null;
  } {
    const since = new Date(this.#now().getTime() - days * 24 * 60 * 60_000).toISOString();
    const count = (sql: string): number => {
      const row = databaseRow(this.#db.prepare(sql).get(agentId, since));
      return row ? requiredNumberColumn(row, "count") : 0;
    };
    const delivered = count(
      "SELECT COUNT(*) AS count FROM proactivity_deliveries WHERE agent_id = ? AND delivered_at >= ?",
    );
    const acted = count(
      "SELECT COUNT(*) AS count FROM proactivity_candidates WHERE agent_id = ? AND acted_at IS NOT NULL AND acted_at >= ?",
    );
    const dismissed = count(
      `SELECT COUNT(*) AS count FROM proactivity_feedback
       WHERE agent_id = ? AND kind = 'dismissed' AND created_at >= ?`,
    );
    const ignored = Math.max(0, delivered - acted - dismissed);
    const editions = count(
      `SELECT COUNT(*) AS count FROM proactivity_editions
       WHERE agent_id = ? AND outcome = 'delivered' AND claimed_at >= ?`,
    );
    const quietEditions = count(
      `SELECT COUNT(*) AS count FROM proactivity_editions
       WHERE agent_id = ? AND outcome = 'quiet' AND claimed_at >= ?`,
    );
    return {
      delivered,
      acted,
      dismissed,
      ignored,
      editions,
      quietEditions,
      precision: delivered > 0 ? Math.round((acted / delivered) * 100) / 100 : null,
    };
  }

  /** The same story already delivered, by this agent or another one on the same install. */
  #clusterDeliveredRecently(agentId: string, clusterKey: string, now: Date): boolean {
    const since = new Date(now.getTime() - 7 * 24 * 60 * 60_000).toISOString();
    const row = databaseRow(
      this.#db
        .prepare(
          `SELECT COUNT(*) AS count FROM proactivity_candidates
           WHERE cluster_key = ? AND agent_id <> ? AND status = 'delivered'
             AND delivered_at IS NOT NULL AND delivered_at >= ?`,
        )
        .get(clusterKey, agentId, since),
    );
    return row !== null && requiredNumberColumn(row, "count") > 0;
  }

  #hashDeliveredRecently(agentId: string, evidenceHash: string, now: Date): boolean {
    const since = new Date(now.getTime() - 30 * 24 * 60 * 60_000).toISOString();
    const row = databaseRow(
      this.#db
        .prepare(
          `SELECT COUNT(*) AS count FROM proactivity_candidates
           WHERE agent_id = ? AND evidence_hash = ? AND status = 'delivered'
             AND delivered_at IS NOT NULL AND delivered_at >= ?`,
        )
        .get(agentId, evidenceHash, since),
    );
    return row !== null && requiredNumberColumn(row, "count") > 0;
  }

  /** Delivered and never opened or acted on after three days: weak signal, used for precision. */
  #sweepIgnored(now: Date): number {
    const cutoff = new Date(now.getTime() - 72 * 60 * 60_000).toISOString();
    const rows = databaseRows(
      this.#db
        .prepare(
          `SELECT c.candidate_id FROM proactivity_candidates AS c
           WHERE c.status = 'delivered' AND c.acted_at IS NULL AND c.seen_at IS NULL
             AND c.delivered_at IS NOT NULL AND c.delivered_at <= ?
             AND NOT EXISTS (
               SELECT 1 FROM proactivity_events AS e
               WHERE e.agent_id = c.agent_id AND e.candidate_id = c.candidate_id AND e.kind = 'ignored'
             )
           LIMIT 200`,
        )
        .all(cutoff),
    );
    for (const row of rows) {
      const candidateId = requiredStringColumn(row, "candidate_id");
      const candidate = databaseRow(
        this.#db.prepare("SELECT agent_id FROM proactivity_candidates WHERE candidate_id = ?").get(candidateId),
      );
      if (!candidate) continue;
      this.#event(requiredStringColumn(candidate, "agent_id"), "ignored", { candidateId, now });
    }
    return rows.length;
  }

  #requireSource(agentId: string, sourceId: string): ProactivitySource {
    const row = databaseRow(
      this.#db.prepare("SELECT * FROM proactivity_sources WHERE agent_id = ? AND source_id = ?").get(agentId, sourceId),
    );
    if (!row) throw new Error("Proactivity source not found for this agent.");
    return decodeSource(row);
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
      const quiet = (reason: string, needsRecheck: ProactivityCandidate[] = []): ClaimEditionResult => {
        this.#recordQuietEdition(agentId, reason, now);
        return {
          status: "quiet",
          reason,
          editionId: null,
          candidates: [],
          needsRecheck,
          editionsToday,
          exploredCandidateIds: [],
        };
      };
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
      const fatigue = fatiguePenalty(this.#deliveryCountSince(agentId, now, 7 * 24), preferences.maxPerWeek);
      let explorationAvailable = this.#explorationAvailableToday(agentId, preferences, now);
      const explored: string[] = [];
      const eligible = pool.filter((candidate) => {
        if (this.#topicBlocked(agentId, candidate.topic, now)) {
          this.#suppress(candidate.candidateId, "topic-feedback", now);
          this.#event(agentId, "topic-muted", {
            candidateId: candidate.candidateId,
            reason: "topic-feedback",
            now,
          });
          return false;
        }
        if (this.#topicInCooldown(preferences, candidate.topic, now)) return false;
        if (candidate.clusterKey !== null && this.#clusterDeliveredRecently(agentId, candidate.clusterKey, now)) {
          this.#suppress(candidate.candidateId, "cluster-overlap", now);
          this.#event(agentId, "suppressed", {
            candidateId: candidate.candidateId,
            reason: "cluster-overlap",
            now,
          });
          return false;
        }
        if (candidate.urgency === "urgent" && candidate.score >= preferences.urgentMinScore) return true;
        const threshold = this.#threshold(agentId, preferences, candidate.topic, now, fatigue);
        if (candidate.score >= threshold) return true;
        if (
          explorationAvailable &&
          inWindow &&
          candidate.urgency !== "urgent" &&
          explorationEnabled(preferences.explorationRate, this.#random()) &&
          !this.#topicEverDelivered(preferences, candidate.topic)
        ) {
          explorationAvailable = false;
          explored.push(candidate.candidateId);
          this.#event(agentId, "exploration", {
            candidateId: candidate.candidateId,
            reason: `score ${candidate.score} below threshold ${threshold}`,
            detail: { score: candidate.score, threshold },
            now,
          });
          return true;
        }
        return false;
      });
      if (eligible.length === 0)
        return quiet(needsRecheck.length > 0 ? "needs-recheck" : "nothing-ready", needsRecheck);
      const urgentBypass = !inWindow || eligible.some((candidate) => candidate.urgency === "urgent");
      if (!urgentBypass) {
        if (preferences.maxPerHour > 0 && this.#editionCountSince(agentId, now, 1) >= preferences.maxPerHour)
          return quiet("hourly-budget", needsRecheck);
        if (preferences.maxPerWeek > 0 && this.#editionCountSince(agentId, now, 7 * 24) >= preferences.maxPerWeek)
          return quiet("weekly-budget", needsRecheck);
      }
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
        this.#event(agentId, "claimed", {
          candidateId: candidate.candidateId,
          editionId,
          reason: explored.includes(candidate.candidateId) ? "exploration" : "ready",
          now,
        });
      }
      this.#db
        .prepare(
          `INSERT INTO proactivity_editions
            (edition_id, agent_id, channel, claimed_at, item_count, outcome, reason)
           VALUES (?, ?, 'chat', ?, ?, 'claimed', ?)`,
        )
        .run(editionId, agentId, now.toISOString(), claimed.length, explored.length > 0 ? "exploration" : "ready");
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
        exploredCandidateIds: explored,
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
    const deliveredCandidates: ProactivityCandidate[] = [];
    const delivered = withTransaction(this.#db, () => {
      let count = 0;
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
        count += 1;
        deliveredCandidates.push({ ...this.#require(agentId, candidateId), status: "delivered" });
      }
      if (count > 0) {
        this.#db
          .prepare(
            "UPDATE proactivity_editions SET delivered_at = ?, outcome = 'delivered', item_count = ? WHERE edition_id = ?",
          )
          .run(now.toISOString(), count, editionId);
        this.#event(agentId, "delivered", { editionId, reason: channel, detail: { delivered: count }, now });
      }
      return count;
    });
    if (delivered > 0 && this.#onDeliver) {
      this.#onDeliver({ agentId, editionId, channel, candidates: deliveredCandidates });
    }
    return delivered;
  }

  releaseEdition(agentId: string, editionId: string): number {
    const now = this.#now();
    const result = this.#db
      .prepare(
        "UPDATE proactivity_candidates SET status = 'ready', claim_id = NULL, claimed_at = NULL, updated_at = ? WHERE agent_id = ? AND claim_id = ? AND status = 'claimed'",
      )
      .run(now.toISOString(), agentId, editionId);
    const released = Number(result.changes);
    if (released > 0) {
      this.#db
        .prepare("UPDATE proactivity_editions SET released_at = ?, outcome = 'released' WHERE edition_id = ?")
        .run(now.toISOString(), editionId);
      this.#event(agentId, "released", { editionId, detail: { released }, now });
    }
    return released;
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
      this.#event(agentId, "snoozed", { candidateId, reason: snoozeUntil, now });
    } else {
      this.#db
        .prepare(
          "UPDATE proactivity_candidates SET status = 'dismissed', suppression_reason = 'dismissed', claim_id = NULL, claimed_at = NULL, updated_at = ? WHERE candidate_id = ?",
        )
        .run(now.toISOString(), candidateId);
      this.recordFeedback(agentId, candidate.topic, "dismissed", candidateId);
      this.#event(agentId, "dismissed", { candidateId, reason: "dismissed", now });
    }
    return this.#require(agentId, candidateId);
  }

  /** Mark a delivered candidate as acted on, from an explicit signal or a later detected change. */
  markActed(agentId: string, candidateId: string): ProactivityCandidate {
    const candidate = this.#require(agentId, candidateId);
    const now = this.#now();
    if (!candidate.deliveredAt) throw new Error("Only a delivered candidate can be marked as acted on.");
    this.#db
      .prepare(
        "UPDATE proactivity_candidates SET acted_at = ?, updated_at = ? WHERE candidate_id = ? AND acted_at IS NULL",
      )
      .run(now.toISOString(), now.toISOString(), candidateId);
    this.#db
      .prepare(
        "INSERT INTO proactivity_feedback (feedback_id, agent_id, candidate_id, topic, kind, note, created_at) VALUES (?, ?, ?, ?, 'acted', NULL, ?)",
      )
      .run(randomUUID(), agentId, candidateId, candidate.topic, now.toISOString());
    this.#event(agentId, "acted", { candidateId, reason: "marked", now });
    return this.#require(agentId, candidateId);
  }

  /** Point a person's feedback at a topic and log it: the gate reads these rows for its threshold. */
  recordFeedback(
    agentId: string,
    topic: string,
    kind: ProactivityFeedbackKind,
    candidateId?: string,
    note?: string,
  ): void {
    const now = this.#now();
    this.#db
      .prepare(
        "INSERT INTO proactivity_feedback (feedback_id, agent_id, candidate_id, topic, kind, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(randomUUID(), agentId, candidateId ?? null, topic, kind, note ?? null, now.toISOString());
    this.#event(agentId, `feedback-${kind}`, { candidateId, reason: topic, detail: { note: note ?? null }, now });
    if (kind === "never") {
      this.#db
        .prepare(
          "UPDATE proactivity_candidates SET status = 'suppressed', suppression_reason = 'topic-feedback', updated_at = ? WHERE agent_id = ? AND topic = ? AND status IN ('ready', 'claimed')",
        )
        .run(now.toISOString(), agentId, topic);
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

  maintain(now: Date): { expired: number; releasedClaims: number; ready: number; ignored: number } {
    return withTransaction(this.#db, () => {
      const ignored = this.#sweepIgnored(now);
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
      return { expired, releasedClaims, ready, ignored };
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

  /** The bar this topic has to clear today: base threshold adapted by its own feedback history. */
  #threshold(agentId: string, preferences: ProactivityPreferences, topic: string, now: Date, fatigue: number): number {
    return effectiveThreshold(
      preferences.minScore,
      this.#feedbackCount(agentId, topic, "less", now),
      this.#feedbackCount(agentId, topic, "acted", now),
      fatigue,
    );
  }

  #feedbackCount(agentId: string, topic: string, kind: "less" | "acted", now: Date): number {
    const row = databaseRow(
      this.#db
        .prepare(
          "SELECT COUNT(*) AS count FROM proactivity_feedback WHERE agent_id = ? AND topic = ? AND kind = ? AND created_at >= ?",
        )
        .get(agentId, topic, kind, feedbackWindowStart(now, kind)),
    );
    return row ? requiredNumberColumn(row, "count") : 0;
  }

  #deliveryCountSince(agentId: string, now: Date, hours: number): number {
    const since = new Date(now.getTime() - hours * 60 * 60_000).toISOString();
    const row = databaseRow(
      this.#db
        .prepare("SELECT COUNT(*) AS count FROM proactivity_deliveries WHERE agent_id = ? AND delivered_at >= ?")
        .get(agentId, since),
    );
    return row ? requiredNumberColumn(row, "count") : 0;
  }

  #editionCountSince(agentId: string, now: Date, hours: number): number {
    const since = new Date(now.getTime() - hours * 60 * 60_000).toISOString();
    const row = databaseRow(
      this.#db
        .prepare(
          "SELECT COUNT(DISTINCT edition_id) AS count FROM proactivity_deliveries WHERE agent_id = ? AND delivered_at >= ?",
        )
        .get(agentId, since),
    );
    return row ? requiredNumberColumn(row, "count") : 0;
  }

  #explorationAvailableToday(agentId: string, preferences: ProactivityPreferences, now: Date): boolean {
    if (preferences.explorationRate <= 0) return false;
    const today = localClock(now, preferences.timezone).dateKey;
    const since = new Date(now.getTime() - 48 * 60 * 60_000).toISOString();
    const rows = databaseRows(
      this.#db
        .prepare(
          "SELECT created_at FROM proactivity_events WHERE agent_id = ? AND kind = 'exploration' AND created_at >= ?",
        )
        .all(agentId, since),
    );
    return !rows.some(
      (row) => localClock(new Date(requiredStringColumn(row, "created_at")), preferences.timezone).dateKey === today,
    );
  }

  #topicEverDelivered(preferences: ProactivityPreferences, topic: string): boolean {
    const row = databaseRow(
      this.#db
        .prepare(
          `SELECT COUNT(*) AS count FROM proactivity_deliveries AS d
           JOIN proactivity_candidates AS c ON c.candidate_id = d.candidate_id
           WHERE d.agent_id = ? AND c.topic = ?`,
        )
        .get(preferences.agentId, topic),
    );
    return row !== null && requiredNumberColumn(row, "count") > 0;
  }

  #recordQuietEdition(agentId: string, reason: string, now: Date): void {
    const recent = databaseRow(
      this.#db
        .prepare(
          `SELECT edition_id FROM proactivity_editions
           WHERE agent_id = ? AND outcome = 'quiet' AND reason = ? AND claimed_at >= ?
           LIMIT 1`,
        )
        .get(agentId, reason, new Date(now.getTime() - 30 * 60_000).toISOString()),
    );
    if (recent) return;
    this.#db
      .prepare(
        `INSERT INTO proactivity_editions (edition_id, agent_id, channel, claimed_at, item_count, outcome, reason)
         VALUES (?, ?, 'chat', ?, 0, 'quiet', ?)`,
      )
      .run(randomUUID(), agentId, now.toISOString(), reason);
    this.#event(agentId, "budget-blocked", { reason, now, detail: { quiet: true } });
  }

  #event(
    agentId: string,
    kind: string,
    input: {
      candidateId?: string | null;
      editionId?: string | null;
      reason?: string | null;
      detail?: ProactivityEventDetail;
      now: Date;
    },
  ): void {
    this.#db
      .prepare(
        `INSERT INTO proactivity_events (event_id, agent_id, candidate_id, edition_id, kind, reason, detail_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        randomUUID(),
        agentId,
        input.candidateId ?? null,
        input.editionId ?? null,
        kind,
        input.reason ?? null,
        JSON.stringify(input.detail ?? {}),
        input.now.toISOString(),
      );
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
