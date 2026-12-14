### Changed

- Proactive delivery now has hourly and weekly edition caps on top of the daily budget. A candidate
  below the threshold waits for the gate instead of being suppressed when it is proposed, so a topic
  can still be delivered later when its own feedback history lowers the bar.
- A topic's score threshold adapts from its feedback: each `less` raises it, each `acted` lowers it,
  and a fatigue penalty applies once half the weekly budget is spent. One optional exploration slot a
  day may try a topic that has never been delivered.

### Added

- An append-only decision log (`proactivity_events`) and a why-quiet record (`proactivity_editions`),
  so a person can see that the agent was silent on purpose and why.
- Acted feedback is stored for the gate today; the control that records it from chat lands with the
  candidate inbox.

### Added

- Watched sources with a separate watch permission: a connector grant alone never starts background
  reading, and a person approves or revokes each source in that agent's own chat. The detector runner
  polls only approved sources, records cursors and read errors, and proposes candidates instead of
  messaging.
- Built-in `commitment-due` and `folder-delta` detectors, both read-only.
- Push policy (`pushEnabled`, `pushMinScore`, one push an hour, wake window unless urgent) and an
  `onDeliver` hook where the host push transport binds.
- Cross-agent `clusterKey` dedupe, same-agent `evidenceHash` dedupe, and a 72-hour ignore sweep.
- `proactivity_metrics` with precision, and a `proactive` attention-queue kind so a delivered
  candidate appears in the Tasks queue.

### Added

- Live `inbox-delta` and `calendar-delta` detectors, reading through the existing Google MCP grant,
  and a `folder-delta` and `commitment-due` pair already on the branch.
- Push delivery bound in the shipped host: `onProactiveDelivery` on the agent service, a `proactive`
  push kind, and `PushNotificationService.notifyProactive` with level, mute and token checks.
- A Proactivity panel in the agent settings: candidates with snooze and dismiss, the watched-source
  list with its own watch switch and last read error, precision, and why the agent stayed quiet.

### Changed

- Background reading no longer needs a per-source approval on the owner's own install. With
  `autoWatch` on (default), granted sources are watched as soon as proactivity is enabled; a source a
  person turns off stays off, and the per-source switch remains as an off control.
