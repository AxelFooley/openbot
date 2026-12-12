import { Effect } from "effect";
import type { ReportStorage } from "./queue";

export function fileReportStorage(_path: string): ReportStorage {
  return {
    read: () => Effect.succeed(null),
    clear: () => Effect.void,
    write: () => Effect.void,
  };
}
