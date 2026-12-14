export interface ProactivityScoreComponents {
  value: number;
  timeSensitivity: number;
  confidence: number;
  actionability: number;
  novelty: number;
  personalFit: number;
  penalty: number;
}

export interface ProactivityPreferences {
  agentId: string;
  enabled: boolean;
  timezone: string;
  wakeStartMinute: number;
  wakeEndMinute: number;
  maxEditionsPerDay: number;
  maxItemsPerEdition: number;
  minScore: number;
  urgentMinScore: number;
  topicCooldownHours: number;
  maxPerHour: number;
  maxPerWeek: number;
  explorationRate: number;
  pushEnabled: boolean;
  pushMinScore: number;
  /** Background reading needs no per-source approval on the owner's own install. */
  autoWatch: boolean;
  updatedAt: string;
}

export const DEFAULT_PROACTIVITY_PREFERENCES: Omit<ProactivityPreferences, "agentId" | "updatedAt"> = {
  enabled: false,
  timezone: "UTC",
  wakeStartMinute: 390,
  wakeEndMinute: 1290,
  maxEditionsPerDay: 2,
  maxItemsPerEdition: 8,
  minScore: 55,
  urgentMinScore: 85,
  topicCooldownHours: 72,
  maxPerHour: 1,
  maxPerWeek: 8,
  explorationRate: 0.05,
  pushEnabled: true,
  pushMinScore: 85,
  autoWatch: true,
};

export interface PushDecision {
  preferences: ProactivityPreferences;
  score: number;
  urgency: "normal" | "urgent";
  now: Date;
  lastPushAt: string | null;
}

/**
 * Push is the most expensive interruption, so it is the narrowest rule: on, at or above the push
 * score, inside the wake window unless urgent, and at most one push an hour.
 */
export function pushAllowed(decision: PushDecision): boolean {
  if (!decision.preferences.pushEnabled) return false;
  if (decision.score < decision.preferences.pushMinScore) return false;
  if (decision.urgency !== "urgent" && !insideWakeWindow(decision.preferences, decision.now)) return false;
  if (!decision.lastPushAt) return true;
  const last = Date.parse(decision.lastPushAt);
  return !Number.isFinite(last) || decision.now.getTime() - last >= 60 * 60_000;
}

// One `acted` outweighs several ignored deliveries: the topic that earned action gets a lower bar.
const LESS_FEEDBACK_WEIGHT = 10;
const ACTED_FEEDBACK_WEIGHT = 8;
const FATIGUE_WEIGHT = 8;
const LESS_WINDOW_DAYS = 30;
const ACTED_WINDOW_DAYS = 90;
const THRESHOLD_FLOOR = 30;
const THRESHOLD_CEILING = 95;

export function fatiguePenalty(deliveriesLastWeek: number, maxPerWeek: number): number {
  return Math.round(FATIGUE_WEIGHT * Math.max(0, deliveriesLastWeek - maxPerWeek / 2));
}

export function effectiveThreshold(
  baseThreshold: number,
  lessFeedback: number,
  actedFeedback: number,
  fatigue: number,
): number {
  const adapted = baseThreshold + LESS_FEEDBACK_WEIGHT * lessFeedback - ACTED_FEEDBACK_WEIGHT * actedFeedback + fatigue;
  return Math.max(THRESHOLD_FLOOR, Math.min(THRESHOLD_CEILING, Math.round(adapted)));
}

export function feedbackWindowStart(now: Date, kind: "less" | "acted"): string {
  const days = kind === "less" ? LESS_WINDOW_DAYS : ACTED_WINDOW_DAYS;
  return new Date(now.getTime() - days * 24 * 60 * 60_000).toISOString();
}

export function explorationEnabled(rate: number, draw: number): boolean {
  return rate > 0 && draw < rate;
}

export function scoreCandidate(components: ProactivityScoreComponents): number {
  const total =
    components.value +
    components.timeSensitivity +
    components.confidence +
    components.actionability +
    components.novelty +
    components.personalFit +
    components.penalty;
  return Math.max(0, Math.min(100, Math.round(total)));
}

export interface LocalClock {
  dateKey: string;
  minute: number;
}

export function localClock(now: Date, timezone: string): LocalClock {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const value = (type: string) => parts.find((part) => part.type === type)?.value ?? "00";
  return {
    dateKey: `${value("year")}-${value("month")}-${value("day")}`,
    minute: Number(value("hour")) * 60 + Number(value("minute")),
  };
}

export function insideWakeWindow(preferences: ProactivityPreferences, now: Date): boolean {
  const { minute } = localClock(now, preferences.timezone);
  const start = preferences.wakeStartMinute;
  const end = preferences.wakeEndMinute;
  if (start === end) return true;
  return start < end ? minute >= start && minute < end : minute >= start || minute < end;
}

export function validTimezone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}
