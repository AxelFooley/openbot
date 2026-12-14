import type { DatabaseSync } from "node:sqlite";
import { databaseRows, requiredStringColumn } from "../database/database-rows";
import type { OpenBotMigration } from "./migration";

/**
 * Phase 1 of the proactive layer (`specs/proactivity-spec-v1.md`): hourly and weekly delivery
 * budgets, per-topic adaptive thresholds, an append-only decision log and a why-quiet record.
 * The candidate inbox UI and detector grants land in later migrations.
 */
function hasColumn(db: DatabaseSync, table: string, column: string): boolean {
  const rows = databaseRows(db.prepare(`PRAGMA table_info(${table})`).all());
  return rows.some((row) => requiredStringColumn(row, "name") === column);
}

function addColumn(db: DatabaseSync, table: string, column: string, definition: string): void {
  if (hasColumn(db, table, column)) return;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

function addProactivityV2(db: DatabaseSync): void {
  addColumn(
    db,
    "proactivity_preferences",
    "max_per_hour",
    "INTEGER NOT NULL DEFAULT 1 CHECK(max_per_hour BETWEEN 0 AND 24)",
  );
  addColumn(
    db,
    "proactivity_preferences",
    "max_per_week",
    "INTEGER NOT NULL DEFAULT 8 CHECK(max_per_week BETWEEN 0 AND 200)",
  );
  addColumn(
    db,
    "proactivity_preferences",
    "exploration_rate",
    "REAL NOT NULL DEFAULT 0.05 CHECK(exploration_rate >= 0 AND exploration_rate <= 1)",
  );
  addColumn(db, "proactivity_preferences", "push_enabled", "INTEGER NOT NULL DEFAULT 1 CHECK(push_enabled IN (0, 1))");
  addColumn(db, "proactivity_preferences", "auto_watch", "INTEGER NOT NULL DEFAULT 1 CHECK(auto_watch IN (0, 1))");
  addColumn(
    db,
    "proactivity_preferences",
    "push_min_score",
    "INTEGER NOT NULL DEFAULT 85 CHECK(push_min_score BETWEEN 0 AND 100)",
  );

  addColumn(db, "proactivity_candidates", "detector_id", "TEXT");
  addColumn(db, "proactivity_candidates", "source_id", "TEXT");
  addColumn(db, "proactivity_candidates", "cluster_key", "TEXT");
  addColumn(db, "proactivity_candidates", "evidence_hash", "TEXT");
  addColumn(
    db,
    "proactivity_candidates",
    "attention_cost",
    "INTEGER NOT NULL DEFAULT 1 CHECK(attention_cost BETWEEN 0 AND 3)",
  );
  addColumn(db, "proactivity_candidates", "last_verified_at", "TEXT");
  addColumn(db, "proactivity_candidates", "seen_at", "TEXT");
  addColumn(db, "proactivity_candidates", "acted_at", "TEXT");

  db.exec(`
    CREATE TABLE IF NOT EXISTS proactivity_sources (
      source_id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL,
      kind TEXT NOT NULL
        CHECK(kind IN ('inbox', 'calendar', 'commitment', 'folder', 'webhook', 'custom')),
      connector_id TEXT,
      config_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(config_json)),
      cursor_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(cursor_json)),
      enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0, 1)),
      watch_approved_at TEXT,
      watch_revoked_at TEXT,
      last_polled_at TEXT,
      last_error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(agent_id, kind, connector_id)
    );
    CREATE INDEX IF NOT EXISTS proactivity_sources_agent
      ON proactivity_sources(agent_id, enabled, last_polled_at);

    CREATE TABLE IF NOT EXISTS proactivity_editions (
      edition_id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL,
      channel TEXT NOT NULL DEFAULT 'chat',
      claimed_at TEXT NOT NULL,
      delivered_at TEXT,
      released_at TEXT,
      item_count INTEGER NOT NULL DEFAULT 0 CHECK(item_count >= 0),
      outcome TEXT NOT NULL DEFAULT 'claimed'
        CHECK(outcome IN ('claimed', 'delivered', 'quiet', 'released', 'failed')),
      reason TEXT
    );
    CREATE INDEX IF NOT EXISTS proactivity_editions_agent_time
      ON proactivity_editions(agent_id, claimed_at DESC);

    CREATE TABLE IF NOT EXISTS proactivity_events (
      event_id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL,
      candidate_id TEXT,
      edition_id TEXT,
      kind TEXT NOT NULL,
      reason TEXT,
      detail_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(detail_json)),
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS proactivity_events_agent_time
      ON proactivity_events(agent_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS proactivity_events_candidate
      ON proactivity_events(agent_id, candidate_id, created_at DESC);

    CREATE INDEX IF NOT EXISTS proactivity_deliveries_channel_time
      ON proactivity_deliveries(agent_id, channel, delivered_at DESC);
  `);
}

export const migration: OpenBotMigration = {
  version: 81,
  name: "proactivity-v2",
  up: addProactivityV2,
};
