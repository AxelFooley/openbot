import type {
  DismissProactiveCandidateInput,
  SetProactivityPreferencesInput,
  SetProactivitySourceWatchInput,
  WatchProactivitySourceInput,
} from "@openbot/contracts/ipc";
import { type DynamicRecord, isDynamicRecord, isString } from "@openbot/contracts/runtime-values";

/** Small, strict parsers: the renderer never hands a store row straight to the host. */

function recordOf(value: unknown, message: string): DynamicRecord {
  if (!isDynamicRecord(value)) throw new Error(message);
  return value;
}

export function parseProactivityAgent(value: unknown): string {
  if (!isString(value) || value.length === 0 || value.length > 200) throw new Error("Invalid agent id.");
  return value;
}

export function parseProactivityPreferences(value: unknown): SetProactivityPreferencesInput {
  const record = recordOf(value, "Invalid proactivity preferences request.");
  if (typeof record.agentId !== "string") throw new Error("Invalid proactivity preferences request.");
  const number = (key: string): void => {
    const item = record[key];
    if (item !== undefined && (typeof item !== "number" || !Number.isFinite(item) || item < 0 || item > 10_000))
      throw new Error(`Invalid proactivity preference ${key}.`);
  };
  number("minScore");
  number("maxEditionsPerDay");
  for (const key of ["enabled", "pushEnabled", "autoWatch"]) {
    const item = record[key];
    if (item !== undefined && typeof item !== "boolean") throw new Error(`Invalid proactivity preference ${key}.`);
  }
  return {
    agentId: record.agentId,
    ...(typeof record.enabled === "boolean" ? { enabled: record.enabled } : {}),
    ...(typeof record.pushEnabled === "boolean" ? { pushEnabled: record.pushEnabled } : {}),
    ...(typeof record.autoWatch === "boolean" ? { autoWatch: record.autoWatch } : {}),
    ...(typeof record.minScore === "number" ? { minScore: record.minScore } : {}),
    ...(typeof record.maxEditionsPerDay === "number" ? { maxEditionsPerDay: record.maxEditionsPerDay } : {}),
  };
}

export function parseProactivitySourceWatch(value: unknown): SetProactivitySourceWatchInput {
  const record = recordOf(value, "Invalid proactivity source request.");
  const agentId = record.agentId;
  const sourceId = record.sourceId;
  const watching = record.watching;
  if (typeof agentId !== "string" || typeof sourceId !== "string" || typeof watching !== "boolean")
    throw new Error("Invalid proactivity source request.");
  return { agentId, sourceId, watching };
}

export function parseProactivityWatchSource(value: unknown): WatchProactivitySourceInput {
  const record = recordOf(value, "Invalid proactivity watch request.");
  const agentId = record.agentId;
  const kind = record.kind;
  const path = record.path;
  if (typeof agentId !== "string" || typeof kind !== "string") throw new Error("Invalid proactivity watch request.");
  return typeof path === "string" ? { agentId, kind, path } : { agentId, kind };
}

export function parseProactivityDismiss(value: unknown): DismissProactiveCandidateInput {
  const record = recordOf(value, "Invalid proactivity dismiss request.");
  const agentId = record.agentId;
  const candidateId = record.candidateId;
  const snoozeUntil = record.snoozeUntil;
  if (typeof agentId !== "string" || typeof candidateId !== "string")
    throw new Error("Invalid proactivity dismiss request.");
  return typeof snoozeUntil === "string" ? { agentId, candidateId, snoozeUntil } : { agentId, candidateId };
}
