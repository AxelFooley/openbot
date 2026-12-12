import { Effect } from "effect";
import type { ReportStorage } from "./queue";

export function indexedReportStorage(_name: string): ReportStorage {
  return {
    acquire: () => Effect.succeed(() => {}),
    read: () => Effect.succeed(null),
    clear: () => Effect.void,
    write: () => Effect.void,
  };
}
