// @vitest-environment node
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { migrateOpenBotDatabase } from "./openbot-database-schema";

const databases: DatabaseSync[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});

function databaseAt(version: number): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  databases.push(db);
  db.exec("CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)");
  db.exec(`CREATE TEMP TRIGGER stop_at_version BEFORE INSERT ON schema_migrations WHEN new.version > ${version}
    BEGIN SELECT RAISE(ABORT, 'fixture stop'); END;`);
  expect(() => migrateOpenBotDatabase(db)).toThrow(`migration to version ${version + 1} failed`);
  db.exec("DROP TRIGGER stop_at_version");
  return db;
}

function tables(db: DatabaseSync): string[] {
  return db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'proactivity_%' ORDER BY name")
    .all()
    .map((row) => String(row.name));
}

describe("proactivity migration", () => {
  it("adds host tables from schema 79 and keeps existing rows", () => {
    const db = databaseAt(79);
    const before = db.prepare("SELECT COUNT(*) AS count FROM schema_migrations").get();
    migrateOpenBotDatabase(db);
    expect(tables(db)).toEqual([
      "proactivity_candidates",
      "proactivity_commitments",
      "proactivity_deliveries",
      "proactivity_editions",
      "proactivity_events",
      "proactivity_feedback",
      "proactivity_preferences",
      "proactivity_runs",
      "proactivity_sources",
    ]);
    expect(db.prepare("SELECT MAX(version) AS version FROM schema_migrations").get()).toEqual({ version: 81 });
    expect(before).toEqual({ count: 72 });
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
    migrateOpenBotDatabase(db);
    expect(db.prepare("SELECT MAX(version) AS version FROM schema_migrations").get()).toEqual({ version: 81 });
  });

  it("rolls back tables and marker after a late failure, then retries", () => {
    const db = databaseAt(79);
    db.exec(`CREATE TEMP TRIGGER fail_marker BEFORE INSERT ON schema_migrations WHEN new.version = 80
      BEGIN SELECT RAISE(ABORT, 'late failure'); END;`);
    expect(() => migrateOpenBotDatabase(db)).toThrow("migration to version 80 failed");
    expect(tables(db)).toEqual([]);
    expect(db.prepare("SELECT version FROM schema_migrations WHERE version = 80").all()).toEqual([]);
    expect(db.prepare("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
    db.exec("DROP TRIGGER fail_marker");
    migrateOpenBotDatabase(db);
    expect(tables(db)).toHaveLength(9);
  });

  it("rejects newer and incomplete histories", () => {
    const db = databaseAt(79);
    db.exec("INSERT INTO schema_migrations VALUES(82, 'now')");
    expect(() => migrateOpenBotDatabase(db)).toThrow("newer than this application supports");
    db.exec("DELETE FROM schema_migrations WHERE version = 82; DELETE FROM schema_migrations WHERE version = 78");
    expect(() => migrateOpenBotDatabase(db)).toThrow("missing version 78");
    expect(tables(db)).toEqual([]);
  });
});
