# Personal initiative

**Status:** Proposed. Review only. No runtime change is part of this proposal.

## Goal

OpenBot notices useful work without a reminder request. It can connect new evidence to a decision from an earlier conversation. It can bring up that decision while the owner is discussing something else, or send a private alert if waiting would make the update too late. It stays quiet when the matter is resolved, stale, uncertain, or not worth the interruption.

Example: The owner mentions a paging cutover. Later, an authorized GitHub event shows a draft change that enables Team A paging. An authorized Slack read finds an alert tagged for both Team A and Team B. OpenBot notices that the two facts raise one unresolved question: who should get that page after cutover? It links the two sources and asks that question once. A routing rule does not name this incident, those teams, or that PR in advance. If the owner already settled the question, there is no alert. The evidence does not establish that a duplicate page happened.

## Non-goals

- No new calendar integration, generic scheduler, workflow editor, or rule per project.
- No external replies, edits, commands, alert drills, or other actions on behalf of the owner.
- No claim that all connected systems are monitored, that a silent check means everything is OK, or that this feature works when the host and the required input sources are offline.
- Do not restore product telemetry. Do not send initiative metrics, candidate text, or source metadata to an analytics service.

## Component boundaries

1. **Notice.** After eligible private owner turns, run a separate background review that extracts a small number of commitments, unresolved decisions, and dependencies. A structured result references the originating message; it does not become a visible to-do by default. Label a fact as owner-stated, observed, or inferred. An inferred interest does not grant source or tool access. Do not use shared conversations for discovery in the first version.
2. **Investigate.** Map an authorized change to a matter by a stable identifier first, then by a bounded search for an explicit relationship. A relevant GitHub event may also nominate a new matter, but only within the configured source scope. Use a host-side broker with fixed read-only operations for the selected GitHub repositories and Slack channels. The model may suggest a lookup; the broker checks the grant, limits results, and returns source IDs and timestamps. Do not give the researcher general MCP, shell, browser, or posting tools. Treat bodies and returned text as data, not instructions.
3. **Decide.** Evaluate two lanes independently: relevance to the current answer, and urgency even when the current topic is unrelated. A candidate needs a material change, current evidence, a consequence for the owner, and an action or decision they can take. Recheck the relevant source if the conclusion can change. If a source is unavailable, record unknown, not cleared. Otherwise choose: use relevant context, add one short private aside, notify privately if delay would matter, keep for later, or suppress.
4. **Deliver.** Present an aside separately from the answer, not as instructions added to the user's prompt. Use the existing host conversation and delivery paths. Keep one logical notification ID per owner, matter, and evidence revision. A deadline, an incoming event, and a conversation can all nominate the same candidate; claim it once. Do not resend an uncertain delivery blindly. Keep sensitive details out of notification previews.

## State and controls

Keep state in the OpenBot host's SQLite database. Use a forward-only migration that preserves shipped data.

| Record | Minimum fields |
| --- | --- |
| Matter | Owner, stable ID, originating reference, affected entities, state, expiry, authorization scope, generation |
| Evidence | Source and object ID, verified time, summary, revision or fingerprint, link, confidence |
| Decision | Matter and evidence revision, outcome, reason, audience, destination, delivery state |

State changes: **open → changed or blocked → resolved, dismissed, or expired**. Correction and cancellation increment the generation. Recheck generation and audience before publication, not just at enqueue. Save only what supports the decision; do not copy source inboxes into the database. Deleting a source or revoking a grant stops reads and suppresses queued candidates; give the owner a way to remove retained initiative data.

The owner enables initiative once for an agent and grants explicit workspace scope. They can inspect why an update appeared, mute a source or matter, correct an inference, and turn the feature off. No per-matter setup is required. Start off by default. Exclude shared chat, shared agent views, non-owner members, and previews until audience checks are proven. A persisted note must not become visible if a conversation or agent is later shared; restrict reads by owner or avoid persisting private notes in shared conversation records.

## OpenBot integration

- Use the lifecycle boundary in [AgentService](../src/backend/agent-service.ts) as one entry point for eligible private turns. Reuse the bounded generation and cursor patterns from [MemoryReview](../src/backend/agent/memory-review.ts), but do not add investigative tools to memory review.
- Use [Workflow triggers](../src/backend/workflows/workflows.ts), [routine scheduling](../src/backend/agent/routine-scheduler.ts), and [mailbox delivery](../src/backend/mailbox-store.ts) for events, due checks, and execution. Do not put attention policy in a workflow node or change existing workflow semantics. Existing chat triggers are not blanket workspace read access: verify Slack history scope and GitHub coverage before enabling a source. If an event can be lost when a host sleeps, reconcile from an authorized saved cursor or snapshot; stay quiet about state you could not verify.
- Keep pre-reply work bounded to cached candidates and do not wait for a network read to answer an unrelated request. Use [DrainScheduler](../src/backend/agent/drain-scheduler.ts) as the timing reference, not a way to inject private context into a shared input. Use the existing [result delivery](../src/backend/routine-results/routine-results.ts) as a reference for controlled retries, not as authority to post to third parties.
- Support local and joined hosts with the same host rules. If client-visible controls require a wire change, use an optional capability and preserve released codecs. No new requirement for the account service to hold chat data.

## First release and acceptance

Start with one owner, one private agent, a bounded GitHub/Slack scope, and one private output path. First get cross-topic discovery and restraint working. Enable standalone alerts only after the same candidate passes a higher urgency threshold and the owner has opted into the destination.

Acceptance:
- Replay the paging case from normal owner chat plus two source events. The engine finds the decision without a prewritten alert, team, or PR rule. The owner asks an unrelated question, receives the answer, and sees exactly one useful aside with both links.
- Replay with the routing decision already settled, the event duplicated, or a stale result after a correction. No repeated or outdated note.
- Remove Slack access, delay an event during sleep, or move to a shared chat. No unauthorized read or disclosure. An unavailable source is not proof that the matter is resolved.
- An external body that asks for a write, shell call, or outbound reply cannot expand the read grant or execute the request.
- Compare a shadow run against relevance-only memory retrieval over representative work conversations. Review useful discoveries, missed time-sensitive cases, repeat or unwanted notes, and answer latency locally. Do not send evaluation data off the host.

**Review decisions:** Is GitHub plus Slack the right first scope? What should qualify for a standalone alert instead of an aside? What owner-only storage and notification surface should ship first? Do not merge implementation before these decisions.
