import type {
  ProactiveCandidateView,
  ProactiveSourceView,
  ProactivityMetricsView,
  ProactivityPreferencesView,
  ProactivitySnapshot,
} from "@openbot/contracts/ipc";
import type { ProactivityPreferences } from "./proactivity-policy";
import type { ProactivityCandidate, ProactivityCommitment, ProactivitySource } from "./proactivity-store";

/** Renderer-safe shapes: the store row keeps internals out of the window. */
export function preferencesView(preferences: ProactivityPreferences): ProactivityPreferencesView {
  return {
    enabled: preferences.enabled,
    timezone: preferences.timezone,
    wakeStartMinute: preferences.wakeStartMinute,
    wakeEndMinute: preferences.wakeEndMinute,
    maxEditionsPerDay: preferences.maxEditionsPerDay,
    maxPerHour: preferences.maxPerHour,
    maxPerWeek: preferences.maxPerWeek,
    minScore: preferences.minScore,
    urgentMinScore: preferences.urgentMinScore,
    pushEnabled: preferences.pushEnabled,
    pushMinScore: preferences.pushMinScore,
    autoWatch: preferences.autoWatch,
    topicCooldownHours: preferences.topicCooldownHours,
    explorationRate: preferences.explorationRate,
  };
}

export function candidateView(candidate: ProactivityCandidate): ProactiveCandidateView {
  return {
    candidateId: candidate.candidateId,
    topic: candidate.topic,
    title: candidate.title,
    summary: candidate.summary,
    rationale: candidate.rationale,
    evidence: candidate.evidence.slice(0, 5),
    sourceRefs: candidate.sourceRefs.slice(0, 5),
    score: candidate.score,
    urgency: candidate.urgency,
    status: candidate.status,
    suppressionReason: candidate.suppressionReason,
    deliveredAt: candidate.deliveredAt,
    actedAt: candidate.actedAt,
    updatedAt: candidate.updatedAt,
  };
}

export function sourceView(source: ProactivitySource): ProactiveSourceView {
  return {
    sourceId: source.sourceId,
    kind: source.kind,
    enabled: source.enabled,
    watching: source.enabled && source.watchApprovedAt !== null,
    watchApprovedAt: source.watchApprovedAt,
    lastPolledAt: source.lastPolledAt,
    lastError: source.lastError,
  };
}

export function snapshotView(input: {
  preferences: ProactivityPreferences;
  candidates: readonly ProactivityCandidate[];
  sources: readonly ProactivitySource[];
  quietReasons: ProactivitySnapshot["quietReasons"];
  metrics: ProactivityMetricsView;
}): ProactivitySnapshot {
  return {
    preferences: preferencesView(input.preferences),
    candidates: input.candidates.map(candidateView),
    sources: input.sources.map(sourceView),
    quietReasons: input.quietReasons,
    metrics: input.metrics,
  };
}

export type { ProactivityCommitment };
