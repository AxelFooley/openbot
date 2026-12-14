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

An urgent candidate at or above the urgent score can bypass quiet hours and the ordinary daily budget.
It cannot bypass the enabled check, expiry, evidence freshness, topic mute or the hard daily cap.

Evidence must be checked within 24 hours for a normal candidate and 2 hours for an urgent candidate.
The claim result lists stale candidates under `needsRecheck`. The agent must check the source again and
call `proactivity_recheck_candidate` before those candidates can be claimed.

Feedback changes later decisions. `never` suppresses a topic until a later `more` feedback record.
`less` raises that topic's threshold by 10 points for 30 days. Dismissal suppresses the same evidence
revision unless a later proposal has a new revision or a score at least 15 points higher.

## Tools

- `proactivity_get_preferences` and `proactivity_set_preferences`
- `proactivity_propose_candidate` and `proactivity_list_candidates`
- `proactivity_claim_edition`, `proactivity_confirm_delivery` and `proactivity_release_edition`
- `proactivity_dismiss_candidate`, `proactivity_record_feedback` and `proactivity_recheck_candidate`
- `proactivity_upsert_commitment`

A coordinator routine claims an edition, sends one bundled chat message if the result is `claimed`,
then confirms delivery. A `quiet` result means send nothing and end the routine with
`routine_no_update`. Claims that are not confirmed return to `ready` after 30 minutes.

These tools never contact a third party, spend money, delete data or change an external account.
Prepared work stays reversible. Existing approval rules still govern every external action.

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
