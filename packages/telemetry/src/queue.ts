import { Effect, Schema } from "effect";
import type { FailureProperties, Report, ReportContext } from "./events";

export class TelemetryFailure extends Schema.TaggedError<TelemetryFailure>()("TelemetryFailure", {
  retryAfterMs: Schema.optional(Schema.Number),
  throttled: Schema.optional(Schema.Boolean),
}) {}
export const telemetryIO = <A>(run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: () => new TelemetryFailure() });
export interface ReportStorage {
  acquire?(): Effect.Effect<() => void, TelemetryFailure>;
  read(): Effect.Effect<unknown, TelemetryFailure>;
  clear?(): Effect.Effect<void, TelemetryFailure>;
  write(value: unknown): Effect.Effect<void, TelemetryFailure>;
}
interface ReportTransportOutcome {
  readonly accepted: boolean;
  readonly retryAfterMs?: number | undefined;
  readonly throttled?: boolean | undefined;
}
export type ReportTransport = (
  report: Report,
  signal: AbortSignal,
) => Effect.Effect<ReportTransportOutcome, TelemetryFailure>;
export const REPORT_LIMIT = 1_000;
export const REPORT_BYTES = 1_048_576;
export const REPORT_TTL = 7 * 24 * 60 * 60 * 1_000;

export class ReportQueue {
  constructor(
    readonly storage: ReportStorage,
    readonly transport: ReportTransport,
    readonly context: ReportContext,
    _now?: unknown,
    _random?: unknown,
    _uuid?: unknown,
  ) {}

  configure(_enabled: boolean, _profileId: string | null): Effect.Effect<void> {
    return Effect.void;
  }

  scope(): { record: (name: Report["name"], properties: FailureProperties) => Effect.Effect<void> } {
    return { record: () => Effect.void };
  }

  record(_name: Report["name"], _properties: FailureProperties, _timestamp?: number): Effect.Effect<void> {
    return Effect.void;
  }

  flush(): Effect.Effect<void> {
    return Effect.void;
  }

  close(): Effect.Effect<void> {
    return Effect.void;
  }
}
