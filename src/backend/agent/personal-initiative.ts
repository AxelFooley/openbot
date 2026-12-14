import { createHash, randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import type { ConversationMessage } from "@openbot/contracts/ipc";

const FEED_LIMIT = 1024 * 1024;
const MAX_MATTERS = 32;
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

interface Event {
  uid: string;
  title: string;
  start: number;
}

interface Matter {
  owner: string;
  uid: string;
  title: string;
  decision: string;
  contact: string;
  originalStart: number;
  lastNoticeStart: number | null;
  expires: number;
}

export interface InitiativeTurn {
  owner: string;
  text: string;
  timezone?: string | undefined;
  allowed: () => boolean;
  publish: (message: ConversationMessage) => void;
}

const OPEN =
  /^I(?:(?:['’]m| am) waiting (?:for|on)| still need| need) (.{1,120}?) from (.{1,60}?) before (.{1,120}?)[.!]?$/iu;
const CLOSED = /^I (?:got|received) (.{1,120}?) from (.{1,60}?)[.!]?$/iu;
const normalize = (text: string) => text.trim().toLowerCase();
const clean = (text: string) => text.replace(/[\p{Cc}\p{Cf}]/gu, " ").trim();

function dateTime(value: string, zone: string | null): number {
  const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z)?$/u.exec(value);
  if (!match) return Number.NaN;
  const iso = `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}Z`;
  const wall = Date.parse(iso);
  if (!Number.isFinite(wall) || new Date(wall).toISOString() !== iso.replace(/Z$/u, ".000Z")) return Number.NaN;
  if (match[7]) return wall;
  if (!zone) return Number.NaN;
  try {
    const format = new Intl.DateTimeFormat("sv-SE", {
      timeZone: zone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    let candidate = wall;
    for (let i = 0; i < 3; i++) {
      const current = Date.parse(`${format.format(new Date(candidate)).replace(" ", "T")}Z`);
      if (current === wall) return candidate;
      if (!Number.isFinite(current)) break;
      candidate += wall - current;
    }
  } catch {
    // An unknown timezone is not evidence.
  }
  return Number.NaN;
}

export function readInitiativeCalendar(value: string): Event[] | null {
  const text = value
    .replace(/\r?\n[ \t]/gu, "")
    .replace(/\r\n/gu, "\n")
    .trim();
  if (!text.startsWith("BEGIN:VCALENDAR\n") || !text.endsWith("\nEND:VCALENDAR")) return null;
  const events: Event[] = [];
  const blocked = new Set<string>();
  for (const match of text.matchAll(/^BEGIN:VEVENT\n([\s\S]*?)^END:VEVENT$/gmu)) {
    const body = match[1] ?? "";
    const uid = /^UID:([^\n]{1,250})$/mu.exec(body)?.[1];
    if (!uid) continue;
    if (/^(?:RRULE|RDATE|EXDATE|RECURRENCE-ID)[;:]|^STATUS:CANCELLED$/imu.test(body)) {
      blocked.add(uid);
      continue;
    }
    const title = /^SUMMARY(?:;[^:\n]*)?:([^\n]{1,200})$/mu.exec(body)?.[1];
    const start = /^DTSTART(?:;TZID="?([^:"\n]+)"?)?:([^\n]+)$/mu.exec(body);
    if (!title || !start?.[2]) continue;
    const time = dateTime(start[2], start[1] ?? null);
    if (Number.isFinite(time)) events.push({ uid, title: clean(title.replace(/\\([,;\\])/gu, "$1")), start: time });
  }
  const counts = new Map<string, number>();
  for (const event of events) counts.set(event.uid, (counts.get(event.uid) ?? 0) + 1);
  return events.filter((event) => !blocked.has(event.uid) && counts.get(event.uid) === 1);
}

function decodeState(value: unknown): Matter[] {
  if (!Array.isArray(value)) return [];
  return value
    .slice(0, MAX_MATTERS)
    .filter(
      (entry): entry is Matter =>
        typeof entry === "object" &&
        entry !== null &&
        typeof entry.owner === "string" &&
        typeof entry.uid === "string" &&
        typeof entry.title === "string" &&
        typeof entry.decision === "string" &&
        typeof entry.contact === "string" &&
        Number.isFinite(entry.originalStart) &&
        Number.isFinite(entry.expires) &&
        (entry.lastNoticeStart === null || Number.isFinite(entry.lastNoticeStart)),
    );
}

async function fetchCalendar(url: URL): Promise<Event[] | null> {
  const response = await fetch(url, { signal: AbortSignal.timeout(4000), redirect: "error", cache: "no-store" });
  if (!response.ok || !response.body) return null;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return readInitiativeCalendar(text + decoder.decode());
      total += value.byteLength;
      if (total > FEED_LIMIT) return null;
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export class PersonalInitiative {
  #tail: Promise<void> = Promise.resolve();
  #calendar: { at: number; events: Event[] } | null = null;
  #lastAttempt = 0;

  constructor(
    private readonly url: URL,
    private readonly statePath: string,
    private readonly readCalendar = fetchCalendar,
    private readonly now = Date.now,
  ) {}

  observe(turn: InitiativeTurn): Promise<void> {
    const task = this.#tail.then(() => this.#observe(turn));
    // Calendar or file failure must never delay or fail the chat, or log identifiers.
    this.#tail = task.catch(() => undefined);
    return this.#tail;
  }

  async #observe(turn: InitiativeTurn): Promise<void> {
    if (!turn.allowed()) return;
    const now = this.now();
    const text = clean(turn.text);
    const opened = OPEN.exec(text);
    const closed = CLOSED.exec(text);
    let matters = await this.#load();
    matters = matters.filter((matter) => matter.owner === turn.owner && matter.expires > now);
    if (closed?.[1] && closed[2]) {
      const decision = normalize(closed[1]);
      const contact = normalize(closed[2]);
      await this.#save(
        matters.filter((matter) => normalize(matter.decision) !== decision || normalize(matter.contact) !== contact),
      );
      return;
    }
    if (!opened && matters.length === 0) return;
    if (!this.#calendar || now - this.#calendar.at >= MINUTE) {
      if (now - this.#lastAttempt < MINUTE) return;
      this.#lastAttempt = now;
      this.#calendar = null;
      const events = await this.readCalendar(this.url);
      if (!events) return;
      this.#calendar = { at: this.now(), events };
    }
    if (!turn.allowed()) return;
    const eligibleNow = this.now();
    if (opened?.[1] && opened[2] && opened[3]) {
      const decision = opened[1];
      const contact = opened[2];
      const title = normalize(opened[3]);
      const matches = this.#calendar.events.filter(
        (event) => normalize(event.title) === title && event.start > eligibleNow,
      );
      const event = matches.length === 1 ? matches[0] : undefined;
      if (event && !matters.some((matter) => matter.uid === event.uid)) {
        matters.push({
          owner: turn.owner,
          uid: event.uid,
          title: opened[3],
          decision,
          contact,
          originalStart: event.start,
          lastNoticeStart: null,
          expires: eligibleNow + 14 * DAY,
        });
        await this.#save(matters.slice(-MAX_MATTERS));
      }
      return;
    }
    const candidate = matters
      .flatMap((matter) => {
        const event = this.#calendar?.events.find((item) => item.uid === matter.uid);
        if (
          !event ||
          event.start <= eligibleNow ||
          event.start > eligibleNow + DAY ||
          event.start >= matter.originalStart ||
          event.start === matter.lastNoticeStart
        )
          return [];
        return [{ matter, event }];
      })
      .sort((a, b) => a.event.start - b.event.start)[0];
    if (!candidate) return;
    let time: string;
    const zone = turn.timezone ?? "UTC";
    try {
      time =
        new Intl.DateTimeFormat("en-GB", {
          dateStyle: "medium",
          timeStyle: "short",
          timeZone: zone,
        }).format(new Date(candidate.event.start)) + ` (${zone})`;
    } catch {
      time = new Date(candidate.event.start).toISOString();
    }
    if (!turn.allowed()) return;
    const row: ConversationMessage = {
      id:
        "initiative-" +
        createHash("sha256")
          .update(JSON.stringify([turn.owner, candidate.matter.uid, candidate.event.start]))
          .digest("hex")
          .slice(0, 40),
      author: "assistant",
      source: "system",
      status: "completed",
      createdAt: new Date().toISOString(),
      text: `Calendar update: ${candidate.matter.title} moved earlier to ${time}. You last said you were waiting for ${candidate.matter.decision} from ${candidate.matter.contact}.`,
    };
    turn.publish(row);
    candidate.matter.lastNoticeStart = candidate.event.start;
    await this.#save(matters);
  }

  async #load(): Promise<Matter[]> {
    try {
      return decodeState(JSON.parse(await readFile(this.statePath, "utf8")));
    } catch (error) {
      if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return [];
      throw error;
    }
  }

  async #save(matters: Matter[]): Promise<void> {
    const staged = `${this.statePath}.${randomUUID()}.tmp`;
    try {
      await writeFile(staged, JSON.stringify(matters), { mode: 0o600, flag: "wx" });
      await rename(staged, this.statePath);
    } finally {
      await rm(staged, { force: true });
    }
  }
}

export function personalInitiativeUrl(raw: string | undefined): URL | null {
  if (!raw) return null;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" && !url.username && !url.password ? url : null;
  } catch {
    return null;
  }
}
