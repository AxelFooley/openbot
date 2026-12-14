import { isProactiveSourceView, isProactivitySnapshot } from "@openbot/contracts/ipc";
import { guardedDecoder } from "@openbot/contracts/ipc-decoding";

export const decodeProactivitySnapshot = guardedDecoder(isProactivitySnapshot, "Proactivity snapshot response");
export const decodeProactiveSourceView = guardedDecoder(isProactiveSourceView, "Proactivity source response");
