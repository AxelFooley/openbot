import { Effect } from "effect";
import type { OpenBotDatabase } from "../openbot-database";
import type { ForkRoutineRun, RoutineDueSource } from "../routine-timer";
import { type ProactivityDetector, ProactivityDetectorRunner } from "./proactivity-detectors";
import { type ProactivityDeliveryEvent, ProactivityStore } from "./proactivity-store";

export interface ProactivityServiceOptions {
  database: OpenBotDatabase;
  now?: () => Date;
  detectors?: readonly ProactivityDetector[];
  /** Set false to stop source polling while keeping the gate and stored state. */
  pollSources?: boolean;
  /** Binds the host push transport; called after a delivery commits. */
  onDeliver?: (event: ProactivityDeliveryEvent) => void;
}

export class ProactivityService implements RoutineDueSource {
  readonly store: ProactivityStore;
  readonly detectors: ProactivityDetectorRunner;
  readonly #pollSources: boolean;

  constructor(options: ProactivityServiceOptions) {
    this.store = new ProactivityStore({
      database: options.database,
      ...(options.now === undefined ? {} : { now: options.now }),
      ...(options.onDeliver === undefined ? {} : { onDeliver: options.onDeliver }),
    });
    this.detectors = new ProactivityDetectorRunner({
      store: this.store,
      ...(options.detectors === undefined ? {} : { detectors: options.detectors }),
      ...(options.now === undefined ? {} : { now: options.now }),
    });
    this.#pollSources = options.pollSources ?? true;
  }

  nextDueAt(): string | null {
    return this.store.nextDueAt();
  }

  /**
   * One wake does two things: keep the store healthy, then poll watched sources whose cadence is due.
   * Polling never writes a message and never calls a model; it only proposes candidates.
   */
  processDue(
    now: Date,
    active: () => boolean,
    _forkRun?: ForkRoutineRun,
  ): Effect.Effect<void, { readonly cause: unknown }> {
    return Effect.try({
      try: () => {
        if (!active()) return;
        this.store.maintain(now);
      },
      catch: (cause) => ({ cause }),
    }).pipe(
      Effect.flatMap(() =>
        this.#pollSources
          ? Effect.tryPromise({
              try: () => (active() ? this.detectors.runOnce() : Promise.resolve(null)),
              catch: (cause) => ({ cause }),
            }).pipe(Effect.asVoid)
          : Effect.void,
      ),
    );
  }
}
