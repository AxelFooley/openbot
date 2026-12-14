import { isDynamicRecord, isNumber, isOneOf, isString } from "./runtime-values";

/** The proactive layer as the renderer sees it: preferences, candidates, watched sources and numbers. */

export const PROACTIVE_CANDIDATE_STATUSES = [
  "ready",
  "claimed",
  "delivered",
  "dismissed",
  "suppressed",
  "expired",
] as const;
export const PROACTIVE_SOURCE_KINDS = ["inbox", "calendar", "commitment", "folder", "webhook", "custom"] as const;

export interface ProactivityPreferencesView {
  enabled: boolean;
  timezone: string;
  wakeStartMinute: number;
  wakeEndMinute: number;
  maxEditionsPerDay: number;
  maxPerHour: number;
  maxPerWeek: number;
  minScore: number;
  urgentMinScore: number;
  pushEnabled: boolean;
  pushMinScore: number;
  autoWatch: boolean;
  topicCooldownHours: number;
  explorationRate: number;
}

export interface ProactiveCandidateView {
  candidateId: string;
  topic: string;
  title: string;
  summary: string;
  rationale: string;
  evidence: string[];
  sourceRefs: string[];
  score: number;
  urgency: "normal" | "urgent";
  status: string;
  suppressionReason: string | null;
  deliveredAt: string | null;
  actedAt: string | null;
  updatedAt: string;
}

export interface ProactiveSourceView {
  sourceId: string;
  kind: string;
  enabled: boolean;
  watching: boolean;
  watchApprovedAt: string | null;
  lastPolledAt: string | null;
  lastError: string | null;
}

export interface ProactivityMetricsView {
  delivered: number;
  acted: number;
  dismissed: number;
  ignored: number;
  editions: number;
  quietEditions: number;
  precision: number | null;
}

export interface ProactivitySnapshot {
  preferences: ProactivityPreferencesView;
  candidates: ProactiveCandidateView[];
  sources: ProactiveSourceView[];
  quietReasons: { editionId: string; reason: string; claimedAt: string }[];
  metrics: ProactivityMetricsView;
}

export interface SetProactivitySourceWatchInput {
  agentId: string;
  sourceId: string;
  watching: boolean;
}

export interface WatchProactivitySourceInput {
  agentId: string;
  kind: string;
  path?: string;
}

export interface DismissProactiveCandidateInput {
  agentId: string;
  candidateId: string;
  snoozeUntil?: string;
}

export interface SetProactivityPreferencesInput {
  agentId: string;
  enabled?: boolean;
  pushEnabled?: boolean;
  autoWatch?: boolean;
  minScore?: number;
  maxEditionsPerDay?: number;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => isString(item));
}

export function isProactivityPreferencesView(value: unknown): value is ProactivityPreferencesView {
  return (
    isDynamicRecord(value) &&
    typeof value.enabled === "boolean" &&
    isString(value.timezone) &&
    isNumber(value.wakeStartMinute) &&
    isNumber(value.wakeEndMinute) &&
    isNumber(value.maxEditionsPerDay) &&
    isNumber(value.maxPerHour) &&
    isNumber(value.maxPerWeek) &&
    isNumber(value.minScore) &&
    isNumber(value.urgentMinScore) &&
    typeof value.pushEnabled === "boolean" &&
    typeof value.autoWatch === "boolean" &&
    isNumber(value.pushMinScore) &&
    isNumber(value.topicCooldownHours) &&
    isNumber(value.explorationRate)
  );
}

export function isProactiveCandidateView(value: unknown): value is ProactiveCandidateView {
  return (
    isDynamicRecord(value) &&
    isString(value.candidateId) &&
    isString(value.topic) &&
    isString(value.title) &&
    isString(value.summary) &&
    isString(value.rationale) &&
    isStringArray(value.evidence) &&
    isStringArray(value.sourceRefs) &&
    isNumber(value.score) &&
    isOneOf(["normal", "urgent"] as const, value.urgency) &&
    isString(value.status) &&
    (value.suppressionReason === null || isString(value.suppressionReason)) &&
    (value.deliveredAt === null || isString(value.deliveredAt)) &&
    (value.actedAt === null || isString(value.actedAt)) &&
    isString(value.updatedAt)
  );
}

export function isProactiveSourceView(value: unknown): value is ProactiveSourceView {
  return (
    isDynamicRecord(value) &&
    isString(value.sourceId) &&
    isString(value.kind) &&
    typeof value.enabled === "boolean" &&
    typeof value.watching === "boolean" &&
    (value.watchApprovedAt === null || isString(value.watchApprovedAt)) &&
    (value.lastPolledAt === null || isString(value.lastPolledAt)) &&
    (value.lastError === null || isString(value.lastError))
  );
}

export function isProactivityMetricsView(value: unknown): value is ProactivityMetricsView {
  return (
    isDynamicRecord(value) &&
    isNumber(value.delivered) &&
    isNumber(value.acted) &&
    isNumber(value.dismissed) &&
    isNumber(value.ignored) &&
    isNumber(value.editions) &&
    isNumber(value.quietEditions) &&
    (value.precision === null || isNumber(value.precision))
  );
}

export function isProactivitySnapshot(value: unknown): value is ProactivitySnapshot {
  return (
    isDynamicRecord(value) &&
    isProactivityPreferencesView(value.preferences) &&
    Array.isArray(value.candidates) &&
    value.candidates.every(isProactiveCandidateView) &&
    Array.isArray(value.sources) &&
    value.sources.every(isProactiveSourceView) &&
    Array.isArray(value.quietReasons) &&
    isProactivityMetricsView(value.metrics)
  );
}
