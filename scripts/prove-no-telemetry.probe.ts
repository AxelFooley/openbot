// Proof that the patched transport cannot emit: hand it a fetch spy and call it.
import { Effect } from "effect";
import type { Report } from "../packages/telemetry/src/events";
import { ReportQueue } from "../packages/telemetry/src/queue";
import { openPanelTransport } from "../packages/telemetry/src/transport";

let calls = 0;
const rejectNetwork = () => {
  calls++;
  throw new Error("The telemetry probe must not make a network call");
};
const spyFetch: typeof globalThis.fetch = Object.assign(async () => rejectNetwork(), {
  preconnect: rejectNetwork,
});

const transport = openPanelTransport({
  clientId: "probe",
  clientSecret: "probe",
  endpoint: "https://analytics.openbot.run/v1/track",
  fetch: spyFetch,
});

const storage = {
  acquire: () => Effect.succeed(() => {}),
  read: () => Effect.succeed(null),
  clear: () => Effect.void,
  write: () => Effect.void,
};

const context = {
  surface: "desktop",
  platform: "linux",
  app_version: "0.88.0",
  event_schema_version: 1,
} as const;
const report: Report = {
  ...context,
  id: "00000000-0000-0000-0000-000000000001",
  timestamp: "2026-01-01T00:00:00.000Z",
  profileId: "probe",
  name: "system_operation_failed",
  properties: { operation: "other", source: "system", cause_code: "unknown", severity: "error" },
};
const queue = new ReportQueue(storage, transport, context);

await Effect.runPromise(queue.record(report.name, report.properties));
await Effect.runPromise(queue.flush());
await Effect.runPromise(queue.configure(true, "account-123"));
const result = await Effect.runPromise(transport(report, new AbortController().signal));
await Effect.runPromise(queue.close());

process.stdout.write(`${JSON.stringify({ fetch_calls: calls, transport_result: result })}\n`);
if (calls !== 0) {
  process.stderr.write("FAIL: transport attempted a network call\n");
  process.exit(1);
}
process.stdout.write("PASS: transport emitted nothing and never touched fetch\n");
