# Proactivity

Proactivity is a host-owned candidate inbox and delivery gate. It separates discovery from delivery:

```text
routine or agent turn -> propose candidate -> host scoring and deduplication
                      -> claim edition -> chat delivery -> confirm delivery
```

The host stores state in `openbot.db` (migration 80): preferences, candidates, deliveries, feedback,
commitments and maintenance runs. Candidates carry evidence, source references, an evidence revision,
score components, urgency, expiry and status. The host computes the score from the components. A model
cannot set the final score directly.

## Defaults and consent

Proactivity is off for each agent until a person turns it on in that agent's OpenBot chat. Only a
person's message in the agent chat can change preferences or record feedback. Proactivity tools do not
run for a team member's message, in a channel, or in an external chat.

Default preferences:

| Setting | Default |
| --- | --- |
| Wake window | 06:30-21:30 in the configured timezone |
| Editions | At most 2 per day, plus 1 urgent edition |
| Items per edition | 8 |
| Minimum score | 55 |
| Urgent score | 85 |
| Topic cooldown | 72 hours after delivery or dismissal |
| Editions per hour | 1 |
| Editions per week | 8 |
| Exploration rate | 0.05 per edition, at most one a day |

An urgent candidate at or above the urgent score can bypass quiet hours, the hourly and weekly caps,
and the ordinary daily budget. It cannot bypass the enabled check, expiry, evidence freshness, topic
mute or the hard daily cap.

Evidence must be checked within 24 hours for a normal candidate and 2 hours for an urgent candidate.
The claim result lists stale candidates under `needsRecheck`. The agent must check the source again and
call `proactivity_recheck_candidate` before those candidates can be claimed.

Feedback changes later decisions. `never` suppresses a topic until a later `more` feedback record.
Each `less` record from the last 30 days raises that topic's threshold by 10 points, each `acted`
record from the last 90 days lowers it by 8, and a fatigue penalty of 8 points per delivery above half
the weekly budget applies to every topic. The threshold is clamped to 30-95, so one bad week cannot
mute a topic forever. Dismissal suppresses the same evidence revision unless a later proposal has a
new revision or a score at least 15 points higher.

A candidate below its threshold stays `ready` and waits for the gate; it is not suppressed when it is
proposed, because a later `acted` on the same topic can lower the bar. With `explorationRate` above
zero, one edition a day may include a single below-threshold candidate from a topic that has never
been delivered, labelled in the claim result under `exploredCandidateIds`.

## Tools

- `proactivity_get_preferences` and `proactivity_set_preferences`
- `proactivity_propose_candidate` and `proactivity_list_candidates`
- `proactivity_claim_edition`, `proactivity_confirm_delivery` and `proactivity_release_edition`
- `proactivity_dismiss_candidate`, `proactivity_record_feedback` and `proactivity_recheck_candidate`
- `proactivity_upsert_commitment`

A coordinator routine claims an edition, sends one bundled chat message if the result is `claimed`,
then confirms delivery. A `quiet` result means send nothing and end the routine with
`routine_no_update`. Claims that are not confirmed return to `ready` after 30 minutes.

Every claim returns `reason`. A quiet one names the budget or window that stopped it (`quiet-hours`,
`hourly-budget`, `weekly-budget`, `daily-budget`, `topic-cooldown`, `nothing-ready`, `needs-recheck`),
and the same reason is stored once per half hour in `proactivity_editions`, so a person can read why
the agent was silent. `proactivity_events` is the append-only decision log: proposed, suppressed,
claimed, delivered, snoozed, dismissed, acted, exploration and budget-blocked rows, each with the
candidate or edition it belongs to.

These tools never contact a third party, spend money, delete data or change an external account.
Prepared work stays reversible. Existing approval rules still govern every external action.

## Watched sources

Discovery can run on the host instead of inside a routine. A source is registered disabled and is
polled only after a person approves the watch in that agent's own chat:

- With `autoWatch` on, which is the default, a source the agent can already read is watched without a
  separate approval: the person enabled proactivity, so that is the consent. An explicit off stays off;
  auto-watch never turns a revoked source back on.
- `proactivity_watch_source` registers and approves one source, or revokes it on the next call.
- `proactivity_unwatch_source` revokes a watch.
- `proactivity_list_sources` shows each source with its approval, last poll and last read error.

A detector reads one source with a cursor and returns facts. It cannot send, post, pay or change an
external system. A poll that finds nothing new makes no candidate, and a read error is recorded on the
source without stopping the run. Built-in detectors are `commitment-due`, `folder-delta`, `inbox-delta`
and `calendar-delta`. The last two read through the token the person already granted to the Google MCP
connector, one page at a time, and never call a write endpoint.

## Delivery surfaces

A confirmed delivery of a high-score candidate can push to a phone. The host subscribes to
`onProactiveDelivery` and sends with the `proactive` push kind, honoring the person's level, mute and
token. A delivered candidate also appears in the attention queue as a `proactive` item for 72 hours,
or until it is acted on. The renderer shows the candidate inbox and the watch list inside the agent's
routines panel.

## Push

`pushAllowed` is the narrowest rule in the product: push is on, the candidate is at or above
`pushMinScore` (default 85), it is inside the wake window unless urgent, and no push went out in the
last hour. `proactivity_confirm_delivery` records an event, and the host's `onDeliver` hook is where a
push transport binds. Delivery of a proactive message itself still rides the coordinator routine's
chat message.

## Dedupe across agents

A candidate with a `clusterKey` is suppressed as `cluster-overlap` when any other agent on this
install delivered the same cluster in the last 7 days. A candidate whose `evidenceHash` was already
delivered by this agent in the last 30 days is suppressed as `duplicate-evidence`. Both rows stay in
the store with their reason, so the person can see why nothing new arrived.

## Metrics

`proactivity_metrics` returns delivered, acted, dismissed, ignored, editions, quiet editions and
`precision` (acted divided by delivered). After 72 hours a delivery nobody opened or acted on is
recorded once as `ignored`, which keeps precision honest rather than counting messages sent.

## Scheduler

`ProactivityService` is a `RoutineDueSource` on the existing routine timer. It expires candidates,
releases stale claims and records a maintenance run. When at least one agent has proactivity on, it
wakes at least every 15 minutes. Discovery stays in routines, webhooks, workflows and agent turns;
the scheduler does not read sources or call a model.

## Privacy

Candidate evidence and source references stay in the host database. Keep secrets and raw inbox copies
out of candidates. Store the smallest summary and reference that support the decision. Source access
still needs its own owner grant in the connector or routine that reads it; proposing a candidate does
not grant access to a source.

## Current limits

This change is the backend vertical slice. It runs on the host, including a joined server host, because
the agent service and routine timer run there. It does not add a settings screen, a candidate inbox UI,
a Team API capability, mobile controls, automatic source discovery, or direct chat transport. Delivery
uses the claim and confirm tools from a coordinator routine. Those surfaces are follow-up work; the
host gate and stored state are the contract they should use.
