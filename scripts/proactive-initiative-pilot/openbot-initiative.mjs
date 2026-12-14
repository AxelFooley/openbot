// First-slice harness. Inputs are normalized demo data, not raw connector records.
const DAY = 86_400_000;
const MINUTE = 60_000;

export function emptyState() {
  return { matters: {}, surfaced: {} };
}

export function hearOwner(state, message, calendarLinks) {
  if (message.role !== "owner" || message.audience !== "private") return false;
  const match = /^I(?:'m| am) waiting for (.+?) from (.+?) before (.+?)[.!]?$/iu.exec(message.text.trim());
  if (!match) return false;
  const [, decision, contact, meeting] = match;
  const matches = calendarLinks.filter(
    (event) =>
      event.ownerId === message.ownerId &&
      event.allowed === true &&
      event.title.toLowerCase() === meeting.toLowerCase(),
  );
  if (matches.length !== 1) return false;
  const event = matches[0];
  const baseline = Date.parse(event.startsAt);
  if (!Number.isFinite(baseline) || !Number.isFinite(Date.parse(message.at))) return false;
  const key = JSON.stringify([message.ownerId, event.id, contact.toLowerCase(), decision.toLowerCase()]);
  const existing = Object.hasOwn(state.matters, key) ? state.matters[key] : undefined;
  if (existing) return false;
  state.matters[key] = {
    key,
    ownerId: message.ownerId,
    eventId: event.id,
    eventTitle: event.title,
    decision,
    contact,
    sourceMessageId: message.id,
    baseline,
    lastRevision: -1,
    observed: null,
    resolved: false,
  };
  return true;
}

export function observe(state, record, grants) {
  // The host gives the harness capabilities; event text cannot grant access.
  if (!grants.some((g) => g.ownerId === record.ownerId && g.eventId === record.eventId && g.readCalendar === true))
    return false;
  if (!Number.isSafeInteger(record.revision) || !Number.isFinite(Date.parse(record.observedAt))) return false;
  const startsAt = Date.parse(record.startsAt);
  if (record.status === "active" && !Number.isFinite(startsAt)) return false;
  if (!["active", "cancelled", "unknown"].includes(record.status)) return false;
  let changed = false;
  for (const matter of Object.values(state.matters)) {
    if (
      matter.ownerId !== record.ownerId ||
      matter.eventId !== record.eventId ||
      record.revision <= matter.lastRevision
    )
      continue;
    matter.lastRevision = record.revision;
    matter.observed = {
      revision: record.revision,
      status: record.status,
      startsAt,
      observedAt: Date.parse(record.observedAt),
      source: record.source,
    };
    changed = true;
  }
  return changed;
}

export function markResolved(state, { ownerId, matterKey }) {
  const match = Object.hasOwn(state.matters, matterKey) ? state.matters[matterKey] : null;
  if (match?.ownerId !== ownerId) return false;
  match.resolved = true;
  return true;
}

export function pickAside(state, turn, grants) {
  const now = Date.parse(turn.at);
  if (turn.role !== "owner" || turn.audience !== "private" || !Number.isFinite(now)) return null;
  const eligible = Object.values(state.matters)
    .filter((m) => {
      const event = m.observed;
      const grant = grants.find(
        (g) => g.ownerId === turn.ownerId && g.eventId === m.eventId && g.readCalendar === true,
      );
      return (
        grant &&
        m.ownerId === turn.ownerId &&
        !m.resolved &&
        event?.status === "active" &&
        event.startsAt < m.baseline &&
        event.startsAt > now &&
        event.startsAt - now <= DAY &&
        event.observedAt <= now &&
        now - event.observedAt <= 30 * MINUTE &&
        !Object.hasOwn(state.surfaced, JSON.stringify([m.key, event.startsAt]))
      );
    })
    .sort((a, b) => a.observed.startsAt - b.observed.startsAt || a.key.localeCompare(b.key));
  const m = eligible[0];
  if (!m) return null;
  const time = new Intl.DateTimeFormat("en-GB", {
    timeZone: turn.timeZone ?? "UTC",
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(m.observed.startsAt));
  return {
    id: JSON.stringify([m.key, m.observed.startsAt]),
    matterKey: m.key,
    revision: m.lastRevision,
    source: m.observed.source,
    text: `${m.eventTitle} moved earlier to ${time}. ${m.decision} from ${m.contact} is still marked open.`,
  };
}

export function recordDelivered(state, aside) {
  if (!aside || Object.hasOwn(state.surfaced, aside.id)) return false;
  state.surfaced[aside.id] = true;
  return true;
}
