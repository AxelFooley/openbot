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
  clusterKey?: string;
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
  /** Epoch seconds for the inbox or an ISO time for the calendar. */
  since?: number | string;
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

/** One message the person's inbox reader already fetched; the detector never touches a mailbox itself. */
export interface InboxMessageFact {
  id: string;
  subject: string;
  from: string;
  snippet: string;
  receivedAt: string;
}

export interface InboxReader {
  /** Messages that arrived after `sinceSeconds` (epoch seconds), newest first. */
  listSince(sinceSeconds: number, max: number): Promise<InboxMessageFact[]>;
}

/**
 * New mail since the last poll. The reader owns the connector grant, so this detector can only see
 * what the person already allowed the agent to read, and it never marks, moves or replies.
 */
export function inboxDeltaDetector(reader: InboxReader): ProactivityDetector {
  return {
    id: "inbox-delta",
    kind: "inbox",
    cadenceMinutes: 20,
    async poll(context) {
      const since =
        typeof context.cursor.since === "number"
          ? context.cursor.since
          : Math.floor(context.now.getTime() / 1000) - 24 * 3600;
      const messages = await reader.listSince(since, context.limits.maxItems);
      const newest = messages
        .map((message) => Math.floor(Date.parse(message.receivedAt) / 1000))
        .filter((value) => Number.isFinite(value));
      const nextSince = newest.length > 0 ? Math.max(since, ...newest) : Math.floor(context.now.getTime() / 1000);
      return {
        cursor: { since: nextSince },
        facts: messages.map((message) => ({
          dedupeKey: `mail:${message.id}`,
          clusterKey: `mail:${message.id}`,
          topic: "inbox",
          title: `Mail: ${message.subject || "(no subject)"}`,
          summary: `${message.from || "Someone"} wrote about ${message.subject || "a message with no subject"}.`,
          rationale: "New mail arrived in a mailbox the person asked the agent to watch.",
          evidence: [`${message.from || "Someone"}: ${message.subject || "(no subject)"} at ${message.receivedAt}.`],
          sourceRefs: [`gmail:${message.id}`],
          evidenceRevision: message.id,
          scoreComponents: boundedScore({
            value: 18,
            timeSensitivity: 8,
            confidence: 18,
            actionability: 8,
            novelty: 9,
            personalFit: 3,
            penalty: 0,
          }),
        })),
      };
    },
  };
}

export interface CalendarEventFact {
  id: string;
  title: string;
  start: string;
  updated: string;
  location: string;
}

export interface CalendarReader {
  /** Events created or changed since `updatedMin`, newest first. */
  changedSince(updatedMin: string, max: number): Promise<CalendarEventFact[]>;
}

/** A new or moved event on a calendar the person chose to watch. */
export function calendarDeltaDetector(reader: CalendarReader): ProactivityDetector {
  return {
    id: "calendar-delta",
    kind: "calendar",
    cadenceMinutes: 30,
    async poll(context) {
      const since =
        typeof context.cursor.since === "string"
          ? context.cursor.since
          : new Date(context.now.getTime() - 7 * 24 * 60 * 60_000).toISOString();
      const events = await reader.changedSince(since, context.limits.maxItems);
      const stamps = events.map((event) => event.updated).filter((value) => Number.isFinite(Date.parse(value)));
      const nextSince = stamps.length > 0 ? (stamps.sort().at(-1) ?? since) : context.now.toISOString();
      return {
        cursor: { since: nextSince },
        facts: events.map((event) => ({
          dedupeKey: `event:${event.id}:${event.updated}`,
          clusterKey: `event:${event.id}`,
          topic: "calendar",
          title: `Calendar: ${event.title}`,
          summary: `${event.title} starts ${event.start}${event.location ? ` at ${event.location}` : ""}.`,
          rationale: "An event was created or changed on a watched calendar.",
          evidence: [`${event.title} starts ${event.start}, updated ${event.updated}.`],
          sourceRefs: [`calendar:${event.id}`],
          evidenceRevision: event.updated,
          scoreComponents: boundedScore({
            value: 22,
            timeSensitivity: 18,
            confidence: 20,
            actionability: 8,
            novelty: 7,
            personalFit: 3,
            penalty: 0,
          }),
          urgency: "normal" as const,
        })),
      };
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
          clusterKey: `file:${path}:${Math.round(stats.mtimeMs)}`,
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

export interface DetectorReaders {
  inbox?: InboxReader;
  calendar?: CalendarReader;
}

export function defaultDetectors(
  store: ProactivityStore,
  readers: DetectorReaders = {},
): readonly ProactivityDetector[] {
  return [
    commitmentDueDetector(store),
    folderDeltaDetector(),
    ...(readers.inbox ? [inboxDeltaDetector(readers.inbox)] : []),
    ...(readers.calendar ? [calendarDeltaDetector(readers.calendar)] : []),
  ];
}

export interface DetectorRunnerOptions {
  store: ProactivityStore;
  detectors?: readonly ProactivityDetector[];
  readers?: DetectorReaders;
  now?: () => Date;
}

function parseCursor(raw: string): DetectorCursor {
  try {
    const value = JSON.parse(raw || "{}");
    if (!isDynamicRecord(value)) return {};
    const since = isNumber(value.since) || isString(value.since) ? value.since : undefined;
    return { seen: parseSeen(value.seen), ...(since === undefined ? {} : { since }) };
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
    this.#detectors = options.detectors ?? defaultDetectors(this.#store, options.readers);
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
      for (const agentId of this.#store.enabledAgentIds()) {
        for (const detector of this.#detectors) {
          if (detector.kind === "custom" || detector.kind === "webhook") continue;
          this.#store.ensureWatchedSource(agentId, detector.kind);
        }
      }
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
