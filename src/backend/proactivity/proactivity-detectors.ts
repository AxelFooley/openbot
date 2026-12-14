import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { isDynamicRecord, isNumber, isString } from "@openbot/contracts/runtime-values";
import type { ProactivityScoreComponents } from "./proactivity-policy";
import type { ProactivitySource, ProactivitySourceKind, ProactivityStore } from "./proactivity-store";

/**
 * Discovery is separate from interruption. A detector reads one watched source with a cursor and
 * returns facts; it never writes a message, never acts, and never decides that something is worth
 * interrupting. The host gate makes that call later, from the candidate store.
 */
export interface DetectorFact {
  dedupeKey: string;
  topic: string;
  title: string;
  summary: string;
  rationale: string;
  evidence: string[];
  sourceRefs: string[];
  evidenceRevision: string;
  scoreComponents: ProactivityScoreComponents;
  urgency?: "normal" | "urgent";
  expiresAt?: string;
}

/** The one cursor shape the built-in detectors use: the last modification time seen per entry. */
export interface DetectorCursor {
  seen?: Readonly<Record<string, number>>;
}

export interface DetectorContext {
  agentId: string;
  source: ProactivitySource;
  cursor: DetectorCursor;
  now: Date;
  limits: { maxItems: number };
}

export interface ProactivityDetector {
  readonly id: string;
  readonly kind: ProactivitySourceKind;
  readonly cadenceMinutes: number;
  poll(context: DetectorContext): Promise<{ cursor?: DetectorCursor; facts: DetectorFact[] }>;
}

const FACT_LIMIT = 10;

function boundedScore(components: ProactivityScoreComponents): ProactivityScoreComponents {
  return {
    value: Math.max(0, Math.min(30, components.value)),
    timeSensitivity: Math.max(0, Math.min(20, components.timeSensitivity)),
    confidence: Math.max(0, Math.min(20, components.confidence)),
    actionability: Math.max(0, Math.min(15, components.actionability)),
    novelty: Math.max(0, Math.min(10, components.novelty)),
    personalFit: Math.max(0, Math.min(5, components.personalFit)),
    penalty: Math.max(-30, Math.min(0, components.penalty)),
  };
}

/** A commitment with a check time that has passed, read from the host store alone. */
export function commitmentDueDetector(store: ProactivityStore): ProactivityDetector {
  return {
    id: "commitment-due",
    kind: "commitment",
    cadenceMinutes: 15,
    async poll(context) {
      const due = store.dueCommitments(context.agentId, context.now, context.limits.maxItems);
      const facts: DetectorFact[] = due
        .map((commitment) => ({
          dedupeKey: `commitment:${commitment.commitmentId}:${commitment.nextCheckAt ?? ""}`,
          topic: "commitments",
          title: commitment.title,
          summary: `A commitment you are tracking is due for a check: ${commitment.title}.`,
          rationale: "Its next check time has passed, so the person may want a status or a nudge.",
          evidence: [`Commitment due at ${commitment.nextCheckAt ?? "an earlier time"}.`],
          sourceRefs: commitment.sourceRef ? [commitment.sourceRef] : ["proactivity:commitments"],
          evidenceRevision: commitment.updatedAt,
          scoreComponents: boundedScore({
            value: 22,
            timeSensitivity: 15,
            confidence: 20,
            actionability: 12,
            novelty: 5,
            personalFit: 3,
            penalty: 0,
          }),
        }))
        .slice(0, context.limits.maxItems);
      return { cursor: {}, facts };
    },
  };
}

const FOLDER_SEEN_LIMIT = 500;

/** Files added or changed in a folder the person chose to watch. Read-only. */
export function folderDeltaDetector(readDirectory: typeof readdir = readdir): ProactivityDetector {
  return {
    id: "folder-delta",
    kind: "folder",
    cadenceMinutes: 30,
    async poll(context) {
      const config = parseConfig(context.source.configJson);
      const folder = config.path;
      if (!folder) throw new Error("This folder source has no path configured.");
      const entries = await readDirectory(folder, { withFileTypes: true });
      const seen = parseSeen(context.cursor.seen);
      const nextSeen: Record<string, number> = {};
      const facts: DetectorFact[] = [];
      for (const entry of entries.slice(0, FOLDER_SEEN_LIMIT)) {
        if (!entry.isFile()) continue;
        const path = join(folder, entry.name);
        const stats = await stat(path);
        nextSeen[entry.name] = stats.mtimeMs;
        const previous = seen[entry.name];
        if (previous !== undefined && previous >= stats.mtimeMs) continue;
        if (facts.length >= context.limits.maxItems) break;
        facts.push({
          dedupeKey: `file:${entry.name}:${Math.round(stats.mtimeMs)}`,
          topic: "files",
          title: previous === undefined ? `New file: ${entry.name}` : `Changed file: ${entry.name}`,
          summary: `${entry.name} is ${previous === undefined ? "new" : "changed"} in a folder you asked the agent to watch.`,
          rationale: "The person chose to watch this folder, so a new or changed file may need a look.",
          evidence: [`${entry.name} modified at ${new Date(stats.mtimeMs).toISOString()}.`],
          sourceRefs: [`file:${path}`],
          evidenceRevision: String(Math.round(stats.mtimeMs)),
          scoreComponents: boundedScore({
            value: 20,
            timeSensitivity: 5,
            confidence: 20,
            actionability: 10,
            novelty: 8,
            personalFit: 3,
            penalty: 0,
          }),
        });
      }
      return { cursor: { seen: nextSeen }, facts: facts.slice(0, FACT_LIMIT) };
    },
  };
}

function parseConfig(raw: string): { path?: string } {
  let value: unknown;
  try {
    value = JSON.parse(raw || "{}");
  } catch {
    return {};
  }
  if (!isDynamicRecord(value) || !isString(value.path)) return {};
  return { path: value.path };
}

function parseSeen(value: unknown): Record<string, number> {
  if (!isDynamicRecord(value)) return {};
  const seen: Record<string, number> = {};
  for (const [name, mtime] of Object.entries(value)) if (isNumber(mtime)) seen[name] = mtime;
  return seen;
}

export function defaultDetectors(store: ProactivityStore): readonly ProactivityDetector[] {
  return [commitmentDueDetector(store), folderDeltaDetector()];
}

export interface DetectorRunnerOptions {
  store: ProactivityStore;
  detectors?: readonly ProactivityDetector[];
  now?: () => Date;
}

function parseCursor(raw: string): DetectorCursor {
  try {
    const value = JSON.parse(raw || "{}");
    return { seen: parseSeen(isDynamicRecord(value) ? value.seen : undefined) };
  } catch {
    return {};
  }
}

export interface DetectorRunResult {
  polled: number;
  proposed: number;
  skipped: number;
  errors: { sourceId: string; error: string }[];
}

/**
 * Polls every watched source whose cadence is due, proposes what it found and records the cursor.
 * A poll with no new facts makes no candidate, so a quiet source costs nothing beyond the read.
 */
export class ProactivityDetectorRunner {
  readonly #store: ProactivityStore;
  readonly #detectors: readonly ProactivityDetector[];
  readonly #now: () => Date;
  #running = false;

  constructor(options: DetectorRunnerOptions) {
    this.#store = options.store;
    this.#detectors = options.detectors ?? defaultDetectors(this.#store);
    this.#now = options.now ?? (() => new Date());
  }

  detectorFor(kind: ProactivitySourceKind): ProactivityDetector | null {
    return this.#detectors.find((detector) => detector.kind === kind) ?? null;
  }

  async runOnce(): Promise<DetectorRunResult> {
    const result: DetectorRunResult = { polled: 0, proposed: 0, skipped: 0, errors: [] };
    if (this.#running) return result;
    this.#running = true;
    try {
      const now = this.#now();
      const sources = this.#store.pollableSources(now, (source) => {
        const detector = this.detectorFor(source.kind);
        return detector?.cadenceMinutes ?? 60;
      });
      for (const source of sources) {
        const detector = this.detectorFor(source.kind);
        if (!detector) {
          result.skipped += 1;
          continue;
        }
        const preferences = this.#store.preferences(source.agentId);
        if (!preferences.enabled) {
          result.skipped += 1;
          continue;
        }
        const cursor = parseCursor(source.cursorJson);
        try {
          const outcome = await detector.poll({
            agentId: source.agentId,
            source,
            cursor,
            now,
            limits: { maxItems: preferences.maxItemsPerEdition },
          });
          this.#store.recordPoll(source.agentId, source.sourceId, {
            cursor: outcome.cursor,
            error: null,
            polledAt: now,
          });
          result.polled += 1;
          for (const fact of outcome.facts.slice(0, preferences.maxItemsPerEdition)) {
            this.#store.propose(source.agentId, {
              ...fact,
              evidence: fact.evidence.slice(0, 20),
              sourceRefs: fact.sourceRefs.slice(0, 20),
              detectorId: detector.id,
              sourceId: source.sourceId,
              checkedAt: now.toISOString(),
            });
            result.proposed += 1;
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : "The source could not be read.";
          this.#store.recordPoll(source.agentId, source.sourceId, { error: message.slice(0, 500), polledAt: now });
          result.errors.push({ sourceId: source.sourceId, error: message });
        }
      }
      return result;
    } finally {
      this.#running = false;
    }
  }
}
