# Personal initiative

This feature is off by default. It runs on a single-member OpenBot server. Choose a private agent and do not share its conversation. Only the server owner can activate a check by sending a message to the selected agent's main chat. Agent, routine, channel, and teammate turns do not activate checks.

Set these on the **OpenBot server process** or pass them in your container environment, then restart:

- `OPENBOT_PROACTIVE_AGENT_NAME`: the exact, unique name of the agent you use for private chat. You can set `OPENBOT_PROACTIVE_AGENT_ID` instead.
- `OPENBOT_PROACTIVE_CALENDAR_ICS_URL`: a private HTTPS iCalendar subscription URL. For Google Calendar, use the secret address in iCal format for a calendar you are allowed to read. Treat this URL as a password: never paste it into OpenBot chat or commit it to source. Prefer a separate calendar with only the events you want the agent to track.

When you say “I'm waiting for a rollout decision from Alex before Rollout meeting,” OpenBot remembers the matter if there is exactly one future event named “Rollout meeting.” You do not have to request a reminder or configure a watch. If that event moves earlier and is within a day, a later private main-chat message can bring up the change even if the message is about something else. “I got a rollout decision from Alex” clears the matter. This release recognizes these narrow forms, and supports timed, non-recurring events in UTC or with an IANA timezone. It ignores cancelled, recurring, ambiguous, and all-day events. It does not interpret emails or send standalone push alerts.

The server checks in the background of an eligible chat, at most once per minute when there is an open matter. If the feed is unavailable, OpenBot answers normally without an update. The calendar feed is not passed to the model. Displayed notices are part of the chat history. The only network request this feature makes is a read of the calendar URL you configure. No telemetry is added. Matters remain on the host for up to 14 days; notices are part of the selected conversation. Unset the calendar variable and restart to disable checks.
