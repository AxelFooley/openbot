import { type DynamicRecord, isDynamicRecord } from "@openbot/contracts/runtime-values";
import type { CalendarEventFact, CalendarReader, InboxMessageFact, InboxReader } from "./proactivity-detectors";

/**
 * Live readers for the inbox and calendar detectors. They use the token the person already granted
 * to the Google MCP connector, are read-only, and never call a write endpoint.
 */
const GMAIL_API = "https://gmail.googleapis.com/gmail/v1/users/me";
const CALENDAR_API = "https://www.googleapis.com/calendar/v3/calendars/primary/events";
const REQUEST_TIMEOUT_MS = 15_000;

export interface GoogleAccountToken {
  name: string;
  token: string;
}

type FetchLike = typeof fetch;

async function getJson(fetchImpl: FetchLike, url: string, token: string): Promise<DynamicRecord> {
  const response = await fetchImpl(url, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`Google read failed with HTTP ${response.status}.`);
  const body = await response.json();
  if (!isDynamicRecord(body)) throw new Error("Google read returned an unexpected body.");
  return body;
}

/** New inbox mail after a cursor, from the first account whose grant still works. */
export function gmailInboxReader(
  accounts: () => Promise<readonly GoogleAccountToken[]>,
  fetchImpl: FetchLike = fetch,
): InboxReader {
  return {
    async listSince(sinceSeconds, max) {
      for (const account of await accounts()) {
        try {
          const list = await getJson(
            fetchImpl,
            `${GMAIL_API}/messages?q=${encodeURIComponent(`in:inbox after:${sinceSeconds}`)}&maxResults=${max}`,
            account.token,
          );
          const messages =
            typeof list === "object" && list !== null && "messages" in list && Array.isArray(list.messages)
              ? list.messages
              : [];
          const facts: InboxMessageFact[] = [];
          for (const entry of messages.slice(0, max)) {
            if (typeof entry !== "object" || entry === null || !("id" in entry) || typeof entry.id !== "string")
              continue;
            const message = await getJson(
              fetchImpl,
              `${GMAIL_API}/messages/${encodeURIComponent(entry.id)}?format=metadata&metadataHeaders=Subject&metadataHeaders=From&metadataHeaders=Date`,
              account.token,
            );
            if (typeof message !== "object" || message === null) continue;
            const payload = "payload" in message ? message.payload : null;
            const headers =
              typeof payload === "object" && payload !== null && "headers" in payload ? payload.headers : [];
            const internalDate =
              "internalDate" in message && typeof message.internalDate === "string"
                ? Number(message.internalDate)
                : NaN;
            const snippet = "snippet" in message && typeof message.snippet === "string" ? message.snippet : "";
            facts.push({
              id: entry.id,
              subject: headerOf(headers, "Subject"),
              from: headerOf(headers, "From"),
              snippet: snippet.slice(0, 200),
              receivedAt: new Date(Number.isFinite(internalDate) ? internalDate : Date.now()).toISOString(),
            });
          }
          return facts;
        } catch {}
      }
      return [];
    },
  };
}

function headerOf(headers: unknown, name: string): string {
  if (!Array.isArray(headers)) return "";
  const found = headers.find(
    (entry) =>
      typeof entry === "object" &&
      entry !== null &&
      "name" in entry &&
      "value" in entry &&
      typeof entry.name === "string" &&
      entry.name.toLowerCase() === name.toLowerCase(),
  );
  return found && typeof found === "object" && "value" in found && typeof found.value === "string" ? found.value : "";
}

/** Events created or changed since a cursor on the primary calendar. */
export function googleCalendarReader(
  accounts: () => Promise<readonly GoogleAccountToken[]>,
  fetchImpl: FetchLike = fetch,
): CalendarReader {
  return {
    async changedSince(updatedMin, max) {
      for (const account of await accounts()) {
        try {
          const query = new URLSearchParams({
            updatedMin,
            singleEvents: "true",
            maxResults: String(max),
            orderBy: "updated",
          });
          const answer = await getJson(fetchImpl, `${CALENDAR_API}?${query.toString()}`, account.token);
          const items =
            typeof answer === "object" && answer !== null && "items" in answer && Array.isArray(answer.items)
              ? answer.items
              : [];
          const facts: CalendarEventFact[] = [];
          for (const item of items.slice(0, max)) {
            if (typeof item !== "object" || item === null) continue;
            const id = "id" in item && typeof item.id === "string" ? item.id : "";
            if (!id) continue;
            const start =
              "start" in item && typeof item.start === "object" && item.start !== null
                ? "dateTime" in item.start && typeof item.start.dateTime === "string"
                  ? item.start.dateTime
                  : "date" in item.start && typeof item.start.date === "string"
                    ? item.start.date
                    : ""
                : "";
            facts.push({
              id,
              title: "summary" in item && typeof item.summary === "string" ? item.summary : "(untitled event)",
              start,
              updated: "updated" in item && typeof item.updated === "string" ? item.updated : new Date().toISOString(),
              location: "location" in item && typeof item.location === "string" ? item.location : "",
            });
          }
          return facts;
        } catch {}
      }
      return [];
    },
  };
}
