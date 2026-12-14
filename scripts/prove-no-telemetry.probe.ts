// Proof that the patched transport cannot emit: hand it a fetch spy and call it.
import { openPanelTransport } from "../packages/telemetry/src/transport.ts";
import { ReportQueue } from "../packages/telemetry/src/queue.ts";
import { Effect } from "effect";

let calls = 0;
const spyFetch = (() => {
  calls++;
  throw new Error("fetch must never be called");
}) as unknown as typeof globalThis.fetch;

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

const queue = new ReportQueue(storage as never, transport, {
  surface: "desktop",
  platform: "linux",
  app_version: "0.88.0",
  event_schema_version: "probe",
} as never);

await Effect.runPromise(queue.record("probe_event", {} as never));
await Effect.runPromise(queue.flush());
await Effect.runPromise(queue.configure(true, "account-123"));
const result = await Effect.runPromise(transport());
queue.close();

console.log(JSON.stringify({ fetch_calls: calls, transport_result: result }));
if (calls !== 0) {
  console.error("FAIL: transport attempted a network call");
  process.exit(1);
}
console.log("PASS: transport emitted nothing and never touched fetch");
