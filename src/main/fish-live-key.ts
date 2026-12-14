import { readFileSync } from "node:fs";
import type { VoiceApiKeyStore } from "./voice-api-key-store";

export const FISH_AUDIO_KEY_VAULT_PATH =
  "/data/.config/OpenBot/agent-api-keys/.vault/agent-b705a172-d938-476a-b428-eebb2e1591a0/FISH_AUDIO_API_KEY";

export interface FishLiveKeySources {
  env?: NodeJS.ProcessEnv;
  vaultPath?: string;
  readFile?: (path: string) => string;
}

export function fishLiveKeySource(keys: VoiceApiKeyStore, options: FishLiveKeySources = {}): () => string | null {
  const env = options.env ?? process.env;
  const vaultPath = options.vaultPath ?? FISH_AUDIO_KEY_VAULT_PATH;
  const readFile = options.readFile ?? ((path: string) => readFileSync(path, "utf8"));
  return () => {
    const saved = keys.get()?.trim();
    if (saved) return saved;
    const fromEnv = env.FISH_AUDIO_API_KEY?.trim();
    if (fromEnv) return fromEnv;
    try {
      return readFile(vaultPath).trim() || null;
    } catch {
      return null;
    }
  };
}
