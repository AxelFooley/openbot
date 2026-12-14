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
};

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
