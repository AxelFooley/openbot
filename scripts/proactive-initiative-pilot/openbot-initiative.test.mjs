import assert from "node:assert/strict";
import { test } from "node:test";
import { emptyState, hearOwner, markResolved, observe, pickAside, recordDelivered } from "./openbot-initiative.mjs";

const owner = "owner";
const baseline = {
  ownerId: owner,
  id: "cal-1",
  title: "Rollout meeting",
  startsAt: "2026-12-14T12:00:00Z",
  allowed: true,
};
const friday = {
  id: "fri",
  ownerId: owner,
  role: "owner",
  audience: "private",
  at: "2026-12-11T13:00:00Z",
  text: "I'm waiting for a rollout decision from Alex before Rollout meeting.",
};
const monday = {
  id: "mon",
  ownerId: owner,
  role: "owner",
  audience: "private",
  at: "2026-12-14T09:05:00Z",
  timeZone: "Europe/Amsterdam",
  text: "How do I read a JSON file in TypeScript?",
};
const event = {
  ownerId: owner,
  eventId: "cal-1",
  startsAt: "2026-12-14T09:30:00Z",
  observedAt: "2026-12-14T09:00:00Z",
  source: "demo-calendar:cal-1",
  status: "active",
  revision: 1,
};
const grants = [{ ownerId: owner, eventId: "cal-1", readCalendar: true }];

function setup(record = event) {
  const state = emptyState();
  assert.equal(hearOwner(state, friday, [baseline]), true);
  assert.equal(observe(state, record, grants), true);
  return state;
}
test("finds independent news on an unrelated turn without a reminder request", () => {
  const aside = pickAside(setup(), monday, grants);
  assert.match(aside.text, /moved earlier to .*10:30/);
  assert.match(aside.text, /rollout decision from Alex is still marked open/);
  assert.equal(aside.source, event.source);
});
test("stays quiet after the owner marks the decision resolved", () => {
  const state = setup();
  const aside = pickAside(state, monday, grants);
  assert.equal(markResolved(state, { ownerId: owner, matterKey: aside.matterKey }), true);
  assert.equal(pickAside(state, monday, grants), null);
});
test("stays quiet in a different owner's chat, a shared chat, or after access is revoked", () => {
  const state = setup();
  assert.equal(pickAside(state, { ...monday, ownerId: "another" }, grants), null);
  assert.equal(pickAside(state, { ...monday, audience: "shared" }, grants), null);
  assert.equal(pickAside(state, monday, []), null);
});
test("deduplicates replay and suppresses repeat delivery after serializing state", () => {
  const state = setup();
  assert.equal(observe(state, event, grants), false);
  assert.equal(recordDelivered(state, pickAside(state, monday, grants)), true);
  assert.equal(pickAside(JSON.parse(JSON.stringify(state)), monday, grants), null);
});
test("does not speak for old evidence, no earlier start, or unknown or cancelled status", () => {
  for (const change of [
    { observedAt: "2026-12-14T08:00:00Z" },
    { startsAt: baseline.startsAt },
    { status: "unknown" },
    { status: "cancelled" },
  ]) {
    assert.equal(pickAside(setup({ ...event, ...change }), monday, grants), null);
  }
});
test("rejects ambiguous calendar binding and untrusted or out-of-scope input", () => {
  const state = emptyState();
  assert.equal(hearOwner(state, friday, [baseline, { ...baseline, id: "other" }]), false);
  assert.equal(hearOwner(state, { ...friday, role: "connector" }, [baseline]), false);
  assert.equal(hearOwner(state, friday, [baseline]), true);
  assert.equal(observe(state, event, []), false);
  assert.equal(pickAside(state, monday, grants), null);
});
test("a later cancellation supersedes an earlier notification candidate", () => {
  const state = setup();
  assert.ok(pickAside(state, monday, grants));
  assert.equal(observe(state, { ...event, revision: 2, status: "cancelled" }, grants), true);
  assert.equal(observe(state, event, grants), false);
  assert.equal(pickAside(state, monday, grants), null);
});
