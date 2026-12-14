import type { FishLiveAsk, FishLiveAudio, FishLiveSession } from "@openbot/contracts/ipc";
import { FISH_LIVE_PROVIDER_NAME } from "@openbot/contracts/ipc";
import { sourceText } from "@openbot/i18n/source";
import { Effect } from "effect";
import type { LiveVoiceOwner } from "../backend/agent/live-voice";
import type { AgentService } from "../backend/agent-service";
import type { VoiceApiKeyStore } from "./voice-api-key-store";

type FishLiveService = Pick<
  AgentService,
  "fishLiveAvailable" | "startFishLive" | "askFishLive" | "appendFishLiveAudio" | "cancelFishLive" | "stopFishLive"
>;

function keySaveError(cause: unknown): Error {
  const unavailable = sourceText("error.app.secretStorageUnavailable");
  return new Error(
    cause instanceof Error && cause.message === unavailable
      ? unavailable
      : sourceText("error.voice.cloud.keySaveFailed", { provider: FISH_LIVE_PROVIDER_NAME }),
  );
}

export interface FishLiveHost {
  available(): boolean;
  setKey(key: string | null): Effect.Effect<void, { readonly cause: unknown }>;
  start(agentId: string, owner: LiveVoiceOwner | null): Effect.Effect<FishLiveSession, { readonly cause: unknown }>;
  ask(input: FishLiveAsk, memberId: string | null): Effect.Effect<void, { readonly cause: unknown }>;
  appendAudio(input: FishLiveAudio, memberId: string | null): Effect.Effect<void, { readonly cause: unknown }>;
  cancel(sessionId: string, memberId: string | null): Effect.Effect<void>;
  stop(sessionId: string, memberId: string | null): Effect.Effect<void>;
}

export function fishLiveHost(service: FishLiveService, keys: VoiceApiKeyStore): FishLiveHost {
  return {
    available: () => service.fishLiveAvailable(),
    setKey: (key) => keys.set(key).pipe(Effect.mapError(({ cause }) => ({ cause: keySaveError(cause) }))),
    start: (agentId, owner) => service.startFishLive(agentId, owner),
    ask: (input, memberId) => service.askFishLive(input, memberId),
    appendAudio: (input, memberId) => service.appendFishLiveAudio(input, memberId),
    cancel: (sessionId, memberId) => service.cancelFishLive(sessionId, memberId),
    stop: (sessionId, memberId) => service.stopFishLive(sessionId, memberId),
  };
}
