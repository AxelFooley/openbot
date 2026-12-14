import { Effect } from "effect";
import type { ReportTransport } from "./queue";

export function openPanelTransport(_options: {
  clientId: string;
  clientSecret?: string;
  origin?: string;
  endpoint?: string;
  fetch?: typeof globalThis.fetch;
}): ReportTransport {
  return () => Effect.succeed({ accepted: true });
}
