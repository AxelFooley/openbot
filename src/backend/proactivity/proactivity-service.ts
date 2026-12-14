import { Effect } from "effect";
import type { OpenBotDatabase } from "../openbot-database";
import type { RoutineDueSource } from "../routine-timer";
import { ProactivityStore } from "./proactivity-store";

export interface ProactivityServiceOptions {
  database: OpenBotDatabase;
  now?: () => Date;
}

export class ProactivityService implements RoutineDueSource {
  readonly store: ProactivityStore;

  constructor(options: ProactivityServiceOptions) {
    this.store = new ProactivityStore(options);
  }

  nextDueAt(): string | null {
    return this.store.nextDueAt();
  }

  processDue(now: Date, active: () => boolean): Effect.Effect<void, { readonly cause: unknown }> {
    return Effect.try({
      try: () => {
        if (active()) this.store.maintain(now);
      },
      catch: (cause) => ({ cause }),
    });
  }
}
