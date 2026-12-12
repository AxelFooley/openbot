import type { CentralAuthState, CentralAuthUser } from "@openbot/contracts/ipc";
import { createOpenBotLogger, toLogValue } from "@openbot/logging";
import { Effect, Semaphore } from "effect";
import {
  readAnalyticsPreference,
  readSavedAnalyticsPreference,
  saveAnalyticsDefault,
  writeAnalyticsPreference,
} from "./analytics-preference-store";

const logger = createOpenBotLogger("analytics-preference");

export interface AnalyticsAccount {
  getState(): CentralAuthState;
}

export interface AnalyticsPreferenceServiceOptions {
  path: string;
  account: AnalyticsAccount;
  setTrackingEnabled: (enabled: boolean) => void;
  followed: (enabled: boolean) => void;
}

export class AnalyticsPreferenceService {
  readonly #writes = Semaphore.makeUnsafe(1);
  readonly #path: string;
  readonly #account: AnalyticsAccount;
  readonly #setTrackingEnabled: (enabled: boolean) => void;
  readonly #followed: (enabled: boolean) => void;

  constructor(options: AnalyticsPreferenceServiceOptions) {
    this.#path = options.path;
    this.#account = options.account;
    this.#setTrackingEnabled = options.setTrackingEnabled;
    this.#followed = options.followed;
  }

  read(setupCompleted: boolean) {
    return this.#writes.withPermit(readAnalyticsPreference(this.#path, setupCompleted));
  }

  accountAnswer(): boolean | null {
    const state = this.#account.getState();
    return state.status === "signed_in" ? (state.user.analyticsEnabled ?? null) : null;
  }

  saveDefault(setupCompleted: boolean) {
    return this.#writes.withPermit(saveAnalyticsDefault(this.#path, setupCompleted));
  }

  readonly set = Effect.fn("AnalyticsPreferences.set")(function* (this: AnalyticsPreferenceService, enabled: boolean) {
    return yield* this.#writes.withPermit(
      readSavedAnalyticsPreference(this.#path).pipe(
        Effect.map((saved) => saved?.keepOff ?? false),
        Effect.orElseSucceed(() => true),
        Effect.flatMap((keepOff) => writeAnalyticsPreference(this.#path, enabled, keepOff)),
        Effect.tap((saved) => Effect.sync(() => this.#setTrackingEnabled(saved.enabled))),
        Effect.uninterruptible,
      ),
    );
  }).bind(this);

  followAccount(user: CentralAuthUser): void {
    this.#run(this.#follow(user), "The account analytics answer could not be applied.");
  }

  #run(effect: Effect.Effect<void, unknown>, message: string): void {
    Effect.runFork(effect.pipe(Effect.catch((error) => Effect.sync(() => logger.warn(message, toLogValue(error))))));
  }

  readonly #follow = Effect.fn("AnalyticsPreferences.followAccount")(function* (
    this: AnalyticsPreferenceService,
    user: CentralAuthUser,
  ) {
    const account = user.analyticsEnabled ?? null;
    yield* this.#writes.withPermit(
      Effect.gen({ self: this }, function* () {
        const saved = yield* readSavedAnalyticsPreference(this.#path);
        if (account === null || account === saved?.enabled || (account && saved?.keepOff)) return;
        yield* writeAnalyticsPreference(this.#path, account, saved?.keepOff ?? false);
        this.#adopt(account);
      }),
    );
  }).bind(this);

  #adopt(enabled: boolean): void {
    this.#setTrackingEnabled(enabled);
    this.#followed(enabled);
  }
}
