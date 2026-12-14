import { Effect } from "effect";
import type { OpenBotDatabase } from "../openbot-database";
import type { ForkRoutineRun, RoutineDueSource } from "../routine-timer";
import { type DetectorReaders, type ProactivityDetector, ProactivityDetectorRunner } from "./proactivity-detectors";
import { type ProactivityDeliveryEvent, ProactivityStore } from "./proactivity-store";

export interface ProactivityServiceOptions {
  database: OpenBotDatabase;
  now?: () => Date;
  detectors?: readonly ProactivityDetector[];
  readers?: DetectorReaders;
  /** Set false to stop source polling while keeping the gate and stored state. */
  pollSources?: boolean;
  /** Binds the host push transport; called after a delivery commits. */
  onDeliver?: (event: ProactivityDeliveryEvent) => void;
}

export class ProactivityService implements RoutineDueSource {
  readonly store: ProactivityStore;
  readonly detectors: ProactivityDetectorRunner;
  readonly #pollSources: boolean;
  readonly #listeners = new Set<(event: ProactivityDeliveryEvent) => void>();
  readonly #onDeliver: ((event: ProactivityDeliveryEvent) => void) | undefined;

  constructor(options: ProactivityServiceOptions) {
    this.#onDeliver = options.onDeliver;
    this.store = new ProactivityStore({
      database: options.database,
      ...(options.now === undefined ? {} : { now: options.now }),
      onDeliver: (event) => {
        for (const listener of this.#listeners) listener(event);
        this.#onDeliver?.(event);
      },
    });
    this.detectors = new ProactivityDetectorRunner({
      store: this.store,
      ...(options.detectors === undefined ? {} : { detectors: options.detectors }),
      ...(options.readers === undefined ? {} : { readers: options.readers }),
      ...(options.now === undefined ? {} : { now: options.now }),
    });
    this.#pollSources = options.pollSources ?? true;
  }

  /** Subscribe to committed deliveries. Used by the host to push to a phone; returns the unsubscribe. */
  onDelivery(listener: (event: ProactivityDeliveryEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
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
