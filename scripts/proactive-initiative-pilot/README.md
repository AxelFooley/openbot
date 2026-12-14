# OpenBot: first initiative slice

Runnable fixture, not installed into the desktop or hosted runtime. No network, credentials, scheduler, or user data.

Run: `node --test openbot-initiative.test.mjs`

The owner says a decision is open. An authorized calendar event moves earlier. A later owner turn is unrelated. The candidate function returns one private aside while the decision is still marked open; callers should append the aside independently of the answer to the user's question. The rule does not require the user to request a reminder.

The prototype uses a deliberately narrow sentence recognizer and an exact, unique calendar title join. Calendar input is normalized and versioned, and a grant must be supplied by the host. Evidence older than 30 minutes is refused; source-unavailable stays unknown. The delivery record is only marked after outcome is known and survives serialization in the test. This is not a transactional outbox: two workers can pick the same aside if not serialized.

Integration targets in OpenBot: use the existing owner conversation boundaries, add an opt-in Google Calendar adapter to provide normalized fresh observations, store the candidate and dedupe state on the host scoped to its private owner conversation, and carry the aside to the existing reply path as its own item. Recheck the latest candidate before sending, and ensure the first live end-to-end test includes one authorized calendar change, a distinct owner question, acknowledged delivery, and restart/replay. Do not pass an unaudited note into shared conversations. No repository code, app state, Team API, or live claims are changed by this fixture.

