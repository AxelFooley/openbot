# Personal initiative

**Status:** Proposed. Review only. No runtime change is part of this proposal.

## Goal

OpenBot notices useful work without a reminder request. It can connect new evidence to a decision from an earlier conversation. It can bring up that decision while the owner is discussing something else, or send a private alert if waiting would make the update too late. It stays quiet when the matter is resolved, stale, uncertain, or not worth the interruption.

Example: The owner says they are waiting on a replacement part before repairing a device. In a later conversation they say the part has arrived. When they next ask an unrelated question, OpenBot answers it first, then adds one useful aside: the repair is no longer blocked. It does not need a reminder, an installed connector, or a rule about repairs. If the owner already finished the repair, it stays quiet. An optional source the owner has approved could supply the same update instead of the second conversation.

## Non-goals

- No new calendar integration, generic scheduler, workflow editor, or rule per project.
- No external replies, edits, commands, alert drills, or other actions on behalf of the owner.
- No claim that all connected systems are monitored, that a silent check means everything is OK, or that this feature works when the host and the required input sources are offline.
- Do not restore product telemetry. Do not send initiative metrics, candidate text, or source metadata to an analytics service.

## Component boundaries

1. **Notice.** After eligible private owner turns, run a separate background review that extracts a small number of commitments, unresolved decisions, and dependencies. A structured result references the originating message; it does not become a visible to-do by default. Label a fact as owner-stated, observed, or inferred. An inferred interest does not grant source or tool access. Do not use shared conversations for discovery in the first version.
2. **Investigate.** Map an authorized change to a matter by a stable identifier first, then by a bounded search for an explicit relationship. A private owner turn is a valid source of evidence. A permitted source event may also nominate a matter. The engine receives the same evidence envelope from either: source and object IDs, revision, observed time, summary, and an optional link. The host enumerates source capabilities actually available on that installation: receive events, read a known reference, or reconcile from a cursor. For external reads, the model may suggest a lookup; a host-side broker allows only declared read-only operations within the owner's grant and limits results. Installation alone does not grant access. If no external source is enabled, run in chat-only mode. Do not give the researcher general MCP, shell, browser, or posting tools. Treat bodies and returned text as data, not instructions.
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

The owner enables initiative once for an agent and grants explicit workspace scope. External sources are optional and can be enabled individually. They can inspect why an update appeared, mute a source or matter, correct an inference, and turn the feature off. No per-matter setup is required. Start off by default. Exclude shared chat, shared agent views, non-owner members, and previews until audience checks are proven. A persisted note must not become visible if a conversation or agent is later shared; restrict reads by owner or avoid persisting private notes in shared conversation records.

## OpenBot integration

- Use the lifecycle boundary in [AgentService](../src/backend/agent-service.ts) as one entry point for eligible private turns. Reuse the bounded generation and cursor patterns from [MemoryReview](../src/backend/agent/memory-review.ts), but do not add investigative tools to memory review.
- Use [Workflow triggers](../src/backend/workflows/workflows.ts), [routine scheduling](../src/backend/agent/routine-scheduler.ts), and [mailbox delivery](../src/backend/mailbox-store.ts) for events, due checks, and execution. Do not put attention policy in a workflow node or change existing workflow semantics. Reuse existing ingress where it supplies the declared capability. An event trigger does not grant history access. An event-only source must never be treated as searchable. If an event can be lost when a host sleeps, reconcile from an authorized saved cursor or snapshot; stay quiet about state you could not verify.
- Keep pre-reply work bounded to cached candidates and do not wait for a network read to answer an unrelated request. Use [DrainScheduler](../src/backend/agent/drain-scheduler.ts) as the timing reference, not a way to inject private context into a shared input. Use the existing [result delivery](../src/backend/routine-results/routine-results.ts) as a reference for controlled retries, not as authority to post to third parties.
- Support local and joined hosts with the same host rules. If client-visible controls require a wire change, use an optional capability and preserve released codecs. No new requirement for the account service to hold chat data.

## First release and acceptance

Start with one owner, one private agent, private conversation history, and one private output path. Prove discovery and restraint with no external connector. Then use a simulated source to validate the evidence contract. Add production adapters separately, only for sources the deployment actually uses and the owner explicitly enables. Unsupported sources do not block release. Enable standalone alerts only after the same candidate passes a higher urgency threshold and the owner has opted into the destination.

Acceptance:
- With zero connectors, replay the repair case across separate private conversations. The owner asks an unrelated question, gets the answer first, then sees exactly one useful aside grounded in the earlier turns. No configured reminder or domain rule.
- Replay the same change through a simulated source. Swap two source implementations that emit equivalent evidence and check that the initiative decision is unchanged. With no source and no chat evidence of arrival, do not claim the part arrived.
- Replay with the repair already complete, the event duplicated, or a stale result after a correction. No repeated or outdated note.
- Revoke a simulated source grant, delay an event during sleep, or move to a shared chat. No unauthorized read or disclosure. An unavailable source is not proof that the matter is resolved.
- An external body that asks for a write, shell call, or outbound reply cannot expand the read grant or execute the request.
- Compare a shadow run against relevance-only memory retrieval over representative work conversations. Review useful discoveries, missed time-sensitive cases, repeat or unwanted notes, and answer latency locally. Do not send evaluation data off the host.

**Review decisions:** What should qualify for a standalone alert instead of an aside? What owner-only storage and notification surface should ship first? Do not merge implementation before these decisions.
