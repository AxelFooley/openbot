import type { DatabaseSync } from "node:sqlite";
import type { OpenBotMigration } from "./migration";

function addProactivity(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS proactivity_preferences (
      agent_id TEXT PRIMARY KEY,
      enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0, 1)),
      timezone TEXT NOT NULL DEFAULT 'UTC',
      wake_start_minute INTEGER NOT NULL DEFAULT 390 CHECK(wake_start_minute BETWEEN 0 AND 1439),
      wake_end_minute INTEGER NOT NULL DEFAULT 1290 CHECK(wake_end_minute BETWEEN 0 AND 1439),
      max_editions_per_day INTEGER NOT NULL DEFAULT 2 CHECK(max_editions_per_day BETWEEN 0 AND 12),
      max_items_per_edition INTEGER NOT NULL DEFAULT 8 CHECK(max_items_per_edition BETWEEN 1 AND 20),
      min_score INTEGER NOT NULL DEFAULT 55 CHECK(min_score BETWEEN 0 AND 100),
      urgent_min_score INTEGER NOT NULL DEFAULT 85 CHECK(urgent_min_score BETWEEN 0 AND 100),
      topic_cooldown_hours INTEGER NOT NULL DEFAULT 72 CHECK(topic_cooldown_hours BETWEEN 0 AND 8760),
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS proactivity_candidates (
      candidate_id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL,
      dedupe_key TEXT NOT NULL,
      topic TEXT NOT NULL,
      title TEXT NOT NULL,
      summary TEXT NOT NULL,
      rationale TEXT NOT NULL,
      evidence_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(evidence_json)),
      source_refs_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(source_refs_json)),
      evidence_revision TEXT NOT NULL DEFAULT '',
      prepared_artifact TEXT,
      score_components_json TEXT NOT NULL CHECK(json_valid(score_components_json)),
      score INTEGER NOT NULL CHECK(score BETWEEN 0 AND 100),
      urgency TEXT NOT NULL DEFAULT 'normal' CHECK(urgency IN ('normal', 'urgent')),
      status TEXT NOT NULL DEFAULT 'ready'
        CHECK(status IN ('ready', 'claimed', 'delivered', 'dismissed', 'suppressed', 'expired')),
      suppression_reason TEXT,
      expires_at TEXT,
      snoozed_until TEXT,
      claim_id TEXT,
      claimed_at TEXT,
      last_checked_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      delivered_at TEXT,
      UNIQUE(agent_id, dedupe_key)
    );
    CREATE INDEX IF NOT EXISTS proactivity_candidates_ready
      ON proactivity_candidates(agent_id, status, score DESC, expires_at);
    CREATE INDEX IF NOT EXISTS proactivity_candidates_topic
      ON proactivity_candidates(agent_id, topic, status, updated_at DESC);
    CREATE INDEX IF NOT EXISTS proactivity_candidates_expiry
      ON proactivity_candidates(status, expires_at) WHERE expires_at IS NOT NULL;
    CREATE TABLE IF NOT EXISTS proactivity_deliveries (
      delivery_id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL,
      edition_id TEXT NOT NULL,
      candidate_id TEXT NOT NULL UNIQUE,
      channel TEXT NOT NULL,
      message_ref TEXT,
      delivered_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS proactivity_deliveries_agent_time
      ON proactivity_deliveries(agent_id, delivered_at DESC);
    CREATE TABLE IF NOT EXISTS proactivity_feedback (
      feedback_id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL,
      candidate_id TEXT,
      topic TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('more', 'less', 'never', 'acted', 'dismissed')),
      note TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS proactivity_feedback_agent_topic
      ON proactivity_feedback(agent_id, topic, created_at DESC);
    CREATE TABLE IF NOT EXISTS proactivity_commitments (
      commitment_id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL,
      dedupe_key TEXT NOT NULL,
      title TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open', 'done', 'dismissed')),
      due_at TEXT,
      next_check_at TEXT,
      source_ref TEXT,
      details_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(details_json)),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(agent_id, dedupe_key)
    );
    CREATE INDEX IF NOT EXISTS proactivity_commitments_due
      ON proactivity_commitments(agent_id, status, next_check_at, due_at);
    CREATE TABLE IF NOT EXISTS proactivity_runs (
      run_id TEXT PRIMARY KEY,
      trigger_kind TEXT NOT NULL,
      started_at TEXT NOT NULL,
      finished_at TEXT NOT NULL,
      expired_count INTEGER NOT NULL DEFAULT 0 CHECK(expired_count >= 0),
      released_claim_count INTEGER NOT NULL DEFAULT 0 CHECK(released_claim_count >= 0),
      ready_count INTEGER NOT NULL DEFAULT 0 CHECK(ready_count >= 0)
    );
  `);
}

export const migration: OpenBotMigration = {
  version: 80,
  name: "proactivity",
  up: addProactivity,
};
