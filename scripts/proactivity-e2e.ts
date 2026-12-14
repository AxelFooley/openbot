import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { OpenBotDatabase } from "../src/backend/openbot-database";
import { ProactivityService } from "../src/backend/proactivity/proactivity-service";
import type { ProposeCandidateInput } from "../src/backend/proactivity/proactivity-store";

const checks: { name: string; ok: boolean; detail: string }[] = [];

function check(name: string, ok: boolean, detail: string): void {
  checks.push({ name, ok, detail });
  if (!ok) throw new Error(`${name}: ${detail}`);
}

function candidate(patch: Partial<ProposeCandidateInput>): ProposeCandidateInput {
  return {
    dedupeKey: "repair-part-arrived",
    topic: "repair",
    title: "Repair is unblocked",
    summary: "The replacement part has arrived.",
    rationale: "The repair was waiting on this part.",
    evidence: ["Owner said the part arrived."],
    sourceRefs: ["chat:message-1"],
    evidenceRevision: "rev-1",
    scoreComponents: {
      value: 25,
      timeSensitivity: 15,
      confidence: 18,
      actionability: 12,
      novelty: 8,
      personalFit: 5,
      penalty: -3,
    },
    ...patch,
  };
}

const root = await mkdtemp(join(tmpdir(), "openbot-proactivity-e2e-"));
let clock = new Date("2026-12-14T07:00:00.000Z");
const now = () => clock;
let database = new OpenBotDatabase(root);
await Effect.runPromise(database.initialize());
let service = new ProactivityService({ database, now });
const agentId = "agent-1";

let disabledThrew = false;
try {
  service.store.propose(agentId, candidate({}));
} catch {
  disabledThrew = true;
}
check("disabled by default", disabledThrew, "propose must fail before a person enables proactivity");

service.store.setPreferences(agentId, {
  enabled: true,
  timezone: "Europe/Rome",
  wakeStartMinute: 390,
  wakeEndMinute: 1290,
  maxEditionsPerDay: 1,
  maxItemsPerEdition: 8,
  minScore: 55,
  urgentMinScore: 85,
  topicCooldownHours: 72,
});

const first = service.store.propose(agentId, candidate({}));
const again = service.store.propose(agentId, candidate({ summary: "The replacement part has arrived at home." }));
check("dedupe upsert", first.candidateId === again.candidateId && again.score === 80, `score=${again.score}`);

const weak = service.store.propose(
  agentId,
  candidate({
    dedupeKey: "weak",
    topic: "trivia",
    scoreComponents: {
      value: 5,
      timeSensitivity: 0,
      confidence: 5,
      actionability: 0,
      novelty: 5,
      personalFit: 0,
      penalty: 0,
    },
  }),
);
check("weak suppressed", weak.status === "suppressed" && weak.suppressionReason === "below-threshold", weak.status);

const edition = service.store.claimEdition(agentId);
check("edition claimed", edition.status === "claimed" && edition.candidates.length === 1, edition.reason);
const delivered = service.store.confirmDelivery(
  agentId,
  edition.editionId ?? "",
  edition.candidates.map((item) => item.candidateId),
  "chat",
  "message-2",
);
check("delivery recorded", delivered === 1, `delivered=${delivered}`);

service.store.propose(agentId, candidate({ dedupeKey: "repair-next", evidenceRevision: "rev-2" }));
const cooldown = service.store.claimEdition(agentId);
check("topic cooldown and budget", cooldown.status === "quiet", cooldown.reason);

clock = new Date("2026-12-14T22:30:00.000Z");
service.store.propose(
  agentId,
  candidate({
    dedupeKey: "urgent-leak",
    topic: "home",
    urgency: "urgent",
    scoreComponents: {
      value: 30,
      timeSensitivity: 20,
      confidence: 20,
      actionability: 15,
      novelty: 10,
      personalFit: 5,
      penalty: 0,
    },
  }),
);
const urgent = service.store.claimEdition(agentId);
check("urgent bypasses quiet hours", urgent.status === "claimed" && urgent.reason === "urgent", urgent.reason);
service.store.releaseEdition(agentId, urgent.editionId ?? "");

const stale = service.store.propose(
  agentId,
  candidate({ dedupeKey: "stale", topic: "travel", checkedAt: "2026-12-12T07:00:00.000Z" }),
);
clock = new Date("2026-12-15T07:00:00.000Z");
const recheck = service.store.claimEdition(agentId);
check(
  "stale evidence needs recheck",
  recheck.needsRecheck.some((item) => item.candidateId === stale.candidateId),
  recheck.reason,
);
service.store.recheck(agentId, stale.candidateId, false);
check(
  "failed recheck suppresses",
  service.store.list(agentId, "suppressed").some((item) => item.candidateId === stale.candidateId),
  "stale candidate must be suppressed",
);

service.store.recordFeedback(agentId, "shopping", "never");
const muted = service.store.propose(agentId, candidate({ dedupeKey: "sale", topic: "shopping" }));
check("never feedback suppresses", muted.status === "suppressed", muted.status);

const expiring = service.store.propose(
  agentId,
  candidate({ dedupeKey: "expiring", topic: "weather", expiresAt: "2026-12-15T08:00:00.000Z" }),
);
clock = new Date("2026-12-15T09:00:00.000Z");
const maintained = service.store.maintain(clock);
check("expiry maintenance", maintained.expired >= 1, `expired=${maintained.expired}`);
check(
  "expired status",
  service.store.list(agentId, "expired").some((item) => item.candidateId === expiring.candidateId),
  "candidate must expire",
);

service.store.upsertCommitment(agentId, {
  dedupeKey: "repair",
  title: "Repair the device",
  sourceRef: "chat:message-1",
});
database.close();
database = new OpenBotDatabase(root);
await Effect.runPromise(database.initialize());
service = new ProactivityService({ database, now });
check("restart persistence", service.store.list(agentId).length >= 5, "candidates must survive restart");
check("preferences persist", service.store.preferences(agentId).enabled, "enabled preference must survive restart");
database.close();

const report = { ok: true, root, checks };
await mkdir(join(process.cwd(), ".openbot-build", "proactivity-e2e"), { recursive: true });
await writeFile(
  join(process.cwd(), ".openbot-build", "proactivity-e2e", "report.json"),
  `${JSON.stringify(report, null, 2)}\n`,
);
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
