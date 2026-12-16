import { randomUUID } from "node:crypto";
import type {
  AgentEvent,
  AgentSummary,
  FishLiveAsk,
  FishLiveAudio,
  FishLiveEvent,
  FishLiveLine,
  FishLiveSession,
  FishLiveState,
} from "@openbot/contracts/ipc";
import { FISH_LIVE_PROVIDER_NAME } from "@openbot/contracts/ipc";
import { isDynamicRecord, isString } from "@openbot/contracts/runtime-values";
import { sourceText } from "@openbot/i18n/source";
import { createOpenBotLogger } from "@openbot/logging";
import { Deferred, Effect, Result, Schema } from "effect";
import WebSocket from "ws";
import { RELAY_INSTRUCTIONS, toolText } from "./gemini-live-voice";
import type { LiveVoiceOwner, LiveVoiceRelayed, LiveVoiceReply } from "./live-voice";
import { openBotVoicePersonality } from "./openbot-personality";

const FISH_LIVE_API_URL = "wss://api.fish.audio/v1/realtime";
const FISH_LIVE_MODEL = "realtime-1-mini";
const SESSION_TIMEOUT_MS = 20_000;
const VOICE_NAME_LIMIT = 80;
const HEARD_LINE_LIMIT = 20;
const ANSWER_LIMIT = 100_000;
const ASK_TOOL = "ask_agent";
const EMPTY_REQUEST = "The request is empty.";
const ONLY_ASK_TOOL = "Only ask_agent is available.";
const REASON_LIMIT = 160;
const INPUT_RATE = 24_000;

const logger = createOpenBotLogger("fish-live-voice");

class FishLiveVoiceFailed extends Schema.TaggedError<FishLiveVoiceFailed>()("FishLiveVoiceFailed", {
  cause: Schema.Defect(),
}) {}

const failure = (text: string) => new FishLiveVoiceFailed({ cause: new Error(text) });

const requestWords = (text: string) =>
  text
    .toLocaleLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

export interface FishLiveSocketEvents {
  onOpen(): void;
  onMessage(raw: string): void;
  onClose(code: number, reason: string): void;
  onError(error: Error): void;
  onRejected(status: number): void;
}

export interface FishLiveSocket {
  send(text: string): void;
  close(): void;
}

export type FishLiveSocketFactory = (url: string, apiKey: string, events: FishLiveSocketEvents) => FishLiveSocket;

function rawText(data: unknown): string {
  if (typeof data === "string") return data;
  if (Array.isArray(data)) {
    const chunks: Buffer[] = [];
    for (const part of data) {
      if (Buffer.isBuffer(part)) chunks.push(part);
      else if (part instanceof ArrayBuffer) chunks.push(Buffer.from(part));
      else if (ArrayBuffer.isView(part)) chunks.push(Buffer.from(part.buffer, part.byteOffset, part.byteLength));
      else if (typeof part === "string") chunks.push(Buffer.from(part));
    }
    return Buffer.concat(chunks).toString("utf8");
  }
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("utf8");
  return String(data);
}

const openFishLiveSocket: FishLiveSocketFactory = (url, apiKey, events) => {
  // Fish Audio accepts the key only in the Authorization header, so the main process owns this socket.
  const socket = new WebSocket(url, {
    headers: { Authorization: `Bearer ${apiKey}` },
    handshakeTimeout: SESSION_TIMEOUT_MS,
  });
  socket.on("open", () => events.onOpen());
  socket.on("message", (data) => events.onMessage(rawText(data)));
  socket.on("unexpected-response", (request, response) => {
    events.onRejected(response.statusCode ?? 0);
    request.destroy();
  });
  socket.on("close", (code, reason) => events.onClose(code, reason.toString()));
  socket.on("error", (error) => events.onError(new Error(error.message)));
  return {
    send: (text) => socket.send(text),
    close: () => socket.close(),
  };
};

export interface FishLiveVoiceHooks {
  agent(agentId: string): AgentSummary;
  apiKey(): string | null;
  send(
    agentId: string,
    relayed: LiveVoiceRelayed,
    sender: LiveVoiceOwner["sender"],
    privileged: boolean,
  ): Effect.Effect<string, { readonly cause: unknown }>;
  reply(agentId: string, deliveryId: string): LiveVoiceReply | null;
  emit(event: FishLiveEvent, memberId: string | null): void;
  redact(text: string): string;
  socket?: FishLiveSocketFactory;
  apiUrl?: string;
}

interface FishSession {
  readonly id: string;
  readonly agentId: string;
  readonly owner: LiveVoiceOwner | null;
  readonly calls: Set<string>;
  readonly ready: Deferred.Deferred<void, FishLiveVoiceFailed>;
  readonly heard: FishLiveLine[];
  socket: FishLiveSocket | null;
  readyDone: boolean;
  opened: boolean;
  updateSent: boolean;
  closed: boolean;
  state: FishLiveState;
  userLine: string;
  assistantLine: string;
}

interface PendingAsk {
  readonly session: FishSession;
  readonly callIds: string[];
  deliveryId: string | null;
  readonly words: string;
}

export function fishLiveSetup(agentName: string) {
  return {
    instructions: `${RELAY_INSTRUCTIONS}\n\n${openBotVoicePersonality(agentName)}`,
    output_modalities: ["audio"],
    tools: [
      {
        type: "function",
        name: ASK_TOOL,
        description: "Pass the user's spoken request to the agent. The result is the agent's answer.",
        parameters: {
          type: "object",
          properties: { request: { type: "string", description: "The user's request, verbatim." } },
          required: ["request"],
        },
      },
    ],
    // Live verification on 14 Dec 2026: Fish accepts this OpenAI Realtime audio config and returns session.updated.
    // Fish normalizes turn_detection to its semantic_vad (create_response and interrupt_response true), which
    // creates a response when the user stops speaking, so no client-side endpointer or response.create is needed.
    audio: {
      input: {
        format: { type: "audio/pcm", rate: INPUT_RATE },
        turn_detection: {
          type: "server_vad",
          threshold: 0.5,
          prefix_padding_ms: 300,
          silence_duration_ms: 500,
          create_response: true,
          interrupt_response: true,
        },
      },
      output: { format: { type: "audio/pcm", rate: INPUT_RATE } },
    },
  };
}

export class FishLiveVoice {
  readonly #hooks: FishLiveVoiceHooks;
  readonly #sessions = new Map<string, FishSession>();
  readonly #asks = new Set<PendingAsk>();
  readonly #starts = new Map<string | null, number>();

  constructor(hooks: FishLiveVoiceHooks) {
    this.#hooks = hooks;
  }

  available(): boolean {
    return this.#hooks.apiKey() !== null;
  }

  readonly start = Effect.fn("FishLiveVoice.start")(function* (
    this: FishLiveVoice,
    agentId: string,
    owner: LiveVoiceOwner | null = null,
  ) {
    const agent = yield* Effect.try({
      try: () => this.#hooks.agent(agentId),
      catch: (cause) => new FishLiveVoiceFailed({ cause }),
    });
    const key = this.#hooks.apiKey();
    if (!key) return yield* failure(sourceText("error.voice.cloud.keyRequired", { provider: FISH_LIVE_PROVIDER_NAME }));
    const memberId = owner?.memberId ?? null;
    for (const session of [...this.#sessions.values()])
      if ((session.owner?.memberId ?? null) === memberId) this.#close(session, null, true);
    const start = (this.#starts.get(memberId) ?? 0) + 1;
    this.#starts.set(memberId, start);
    const name = this.#hooks
      .redact(agent.name.replace(/["\s]+/g, " ").trim())
      .slice(0, VOICE_NAME_LIMIT)
      .trim();
    const setup = fishLiveSetup(name);
    const url = new URL(this.#hooks.apiUrl ?? FISH_LIVE_API_URL);
    url.searchParams.set("model", FISH_LIVE_MODEL);
    const session: FishSession = {
      id: randomUUID(),
      agentId: agent.id,
      owner,
      calls: new Set(),
      ready: Deferred.makeUnsafe<void, FishLiveVoiceFailed>(),
      heard: [],
      socket: null,
      readyDone: false,
      opened: false,
      updateSent: false,
      closed: false,
      state: "listening",
      userLine: "",
      assistantLine: "",
    };
    this.#sessions.set(session.id, session);
    let socket: FishLiveSocket | null = null;
    let socketOpened = false;
    const sendRaw = (payload: unknown) => {
      if (!socket) return;
      try {
        socket.send(JSON.stringify(payload));
      } catch (cause) {
        logger.warn("Could not send a Fish live voice message.", {
          error: cause instanceof Error ? cause.message : String(cause),
        });
      }
    };
    const sendUpdate = () => {
      if (session.updateSent || !session.opened) return;
      session.updateSent = true;
      sendRaw({ type: "session.update", session: setup });
    };
    const failReady = (text: string) => {
      if (session.readyDone) return;
      session.readyDone = true;
      Deferred.doneUnsafe(session.ready, Effect.fail(failure(text)));
    };
    const events: FishLiveSocketEvents = {
      onOpen: () => {
        session.opened = true;
        socketOpened = true;
        if (socket) sendUpdate();
      },
      onMessage: (raw) => this.#onMessage(session, raw),
      onClose: (code, reason) => {
        if (session.closed) return;
        if (!session.readyDone) {
          failReady(
            code === 1008 || code === 1007 ? refusalText(code) : sourceText("error.voice.fishLive.connectionLost"),
          );
          return;
        }
        const detail = reason.trim();
        this.#close(
          session,
          detail
            ? sourceText("error.voice.fishLive.failed", { reason: this.#safeReason(detail, key) })
            : sourceText("error.voice.fishLive.connectionLost"),
          true,
        );
      },
      onError: (error) => {
        if (session.closed) return;
        logger.warn("Fish live voice socket error.", { reason: this.#safeReason(error.message, key) });
        const text = sourceText("error.voice.speech.providerUnreachable", { provider: FISH_LIVE_PROVIDER_NAME });
        if (!session.readyDone) {
          failReady(text);
          return;
        }
        this.#close(session, text, true);
      },
      onRejected: (status) => {
        if (session.closed) return;
        const text = refusalText(status);
        if (!session.readyDone) {
          failReady(text);
          return;
        }
        this.#close(session, text, true);
      },
    };
    const factory = this.#hooks.socket ?? openFishLiveSocket;
    try {
      socket = factory(url.toString(), key, events);
    } catch {
      this.#close(session, null, false);
      return yield* failure(
        sourceText("error.voice.speech.providerUnreachable", { provider: FISH_LIVE_PROVIDER_NAME }),
      );
    }
    session.socket = socket;
    if (socketOpened) sendUpdate();
    const ready = yield* Effect.result(
      Deferred.await(session.ready).pipe(
        Effect.timeoutOrElse({
          duration: SESSION_TIMEOUT_MS,
          orElse: () => Effect.fail(failure(sourceText("error.voice.fishLive.timedOut"))),
        }),
      ),
    );
    if (Result.isFailure(ready)) {
      this.#close(session, null, false);
      return yield* Effect.fail(ready.failure);
    }
    if (session.closed || !this.#sessions.has(session.id) || start !== this.#starts.get(memberId)) {
      this.#close(session, null, false);
      return yield* failure(sourceText("error.voice.live.disconnected"));
    }
    return { sessionId: session.id } satisfies FishLiveSession;
  });

  readonly ask = Effect.fn("FishLiveVoice.ask")(function* (
    this: FishLiveVoice,
    input: FishLiveAsk,
    memberId: string | null = null,
  ) {
    const session = this.#sessions.get(input.sessionId);
    if (!session || (session.owner?.memberId ?? null) !== memberId)
      return yield* failure(sourceText("error.voice.live.disconnected"));
    if (session.calls.has(input.callId)) return;
    session.calls.add(input.callId);
    yield* this.#ask(session, input.callId, input.request, input.heard);
  });

  readonly appendAudio = Effect.fn("FishLiveVoice.appendAudio")(function* (
    this: FishLiveVoice,
    input: FishLiveAudio,
    memberId: string | null = null,
  ) {
    const session = this.#sessions.get(input.sessionId);
    if (!session || (session.owner?.memberId ?? null) !== memberId)
      return yield* failure(sourceText("error.voice.live.disconnected"));
    if (!session.socket || session.closed) return yield* failure(sourceText("error.voice.live.disconnected"));
    const audio = Buffer.from(input.audio.buffer, input.audio.byteOffset, input.audio.byteLength).toString("base64");
    this.#send(session, { type: "input_audio_buffer.append", audio });
  });

  cancel(sessionId: string, memberId: string | null = null): Effect.Effect<void> {
    return Effect.sync(() => {
      const session = this.#sessions.get(sessionId);
      if (!session || (session.owner?.memberId ?? null) !== memberId) return;
      this.#send(session, { type: "response.cancel" });
    });
  }

  stop(sessionId: string, memberId: string | null = null): Effect.Effect<void> {
    return Effect.sync(() => {
      const session = this.#sessions.get(sessionId);
      if (session && (session.owner?.memberId ?? null) === memberId) this.#close(session, null, true);
    });
  }

  observe(event: AgentEvent): void {
    if (this.#asks.size === 0) return;
    if (event.type === "queue-changed" || event.type === "turn-completed") this.#settle();
  }

  dispose(): void {
    for (const session of [...this.#sessions.values()]) this.#close(session, null, true);
  }

  #ask(
    session: FishSession,
    callId: string,
    requestInput: string,
    heardInput: readonly FishLiveLine[],
  ): Effect.Effect<void, FishLiveVoiceFailed> {
    return Effect.gen({ self: this }, function* () {
      if (!this.#sessions.has(session.id)) return;
      const request = requestInput.trim();
      if (!request) {
        this.#toolAnswer(session, [callId], { success: false, text: EMPTY_REQUEST });
        return;
      }
      const words = requestWords(request);
      const same = [...this.#asks].find((ask) => ask.session === session && ask.words === words);
      if (same) {
        same.callIds.push(callId);
        return;
      }
      const pending: PendingAsk = { session, callIds: [callId], deliveryId: null, words };
      this.#asks.add(pending);
      this.#setState(session, "thinking");
      const heard = heardLines(heardInput);
      const said = heard.flatMap((line) => (line.role === "user" ? [line.text] : [])).join("\n");
      const sent = yield* this.#hooks
        .send(
          session.agentId,
          { shown: said || request, request, heard },
          session.owner?.sender,
          session.owner?.privileged ?? true,
        )
        .pipe(Effect.result);
      if (!this.#asks.has(pending)) return;
      if (Result.isFailure(sent)) {
        this.#asks.delete(pending);
        const cause = sent.failure.cause;
        this.#toolAnswer(session, pending.callIds, {
          success: false,
          text: cause instanceof Error ? cause.message : String(cause),
        });
        return;
      }
      pending.deliveryId = sent.success;
      this.#settle();
    });
  }

  #settle(): void {
    for (const ask of [...this.#asks]) {
      if (ask.deliveryId === null) continue;
      const reply = this.#hooks.reply(ask.session.agentId, ask.deliveryId);
      if (!reply) continue;
      this.#asks.delete(ask);
      this.#toolAnswer(ask.session, ask.callIds, reply);
    }
  }

  #toolAnswer(session: FishSession, callIds: readonly string[], reply: LiveVoiceReply): void {
    if (!this.#sessions.has(session.id)) return;
    const text = toolText({ ...reply, text: this.#hooks.redact(reply.text) }).slice(0, ANSWER_LIMIT);
    for (const callId of callIds) {
      this.#send(session, {
        type: "conversation.item.create",
        item: { type: "function_call_output", call_id: callId, output: text },
      });
      this.#hooks.emit(
        { type: "answer", sessionId: session.id, callId, success: reply.success, text },
        session.owner?.memberId ?? null,
      );
    }
    this.#send(session, { type: "response.create" });
  }

  #send(session: FishSession, payload: unknown): void {
    if (!session.socket || session.closed) return;
    try {
      session.socket.send(JSON.stringify(payload));
    } catch (cause) {
      logger.warn("Could not send a Fish live voice message.", {
        error: cause instanceof Error ? cause.message : String(cause),
      });
    }
  }

  #setState(session: FishSession, state: FishLiveState): void {
    if (!this.#sessions.has(session.id) || session.state === state) return;
    session.state = state;
    this.#hooks.emit({ type: "state", sessionId: session.id, state }, session.owner?.memberId ?? null);
  }

  #hasPendingAsk(session: FishSession): boolean {
    for (const ask of this.#asks) if (ask.session === session) return true;
    return false;
  }

  #onMessage(session: FishSession, raw: string): void {
    if (session.closed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    if (!isDynamicRecord(parsed) || !isString(parsed.type)) return;
    const type = parsed.type;
    if (type === "session.updated") {
      if (!session.readyDone) {
        session.readyDone = true;
        Deferred.doneUnsafe(session.ready, Effect.void);
      }
      return;
    }
    if (type === "error") {
      const message = this.#errorMessage(parsed.error);
      const text = this.#errorText(message);
      logger.warn("Fish Audio reported an error.", { message: text.slice(0, 1_000) });
      if (!session.readyDone) {
        session.readyDone = true;
        Deferred.doneUnsafe(session.ready, Effect.fail(failure(text)));
        this.#close(session, null, false);
        return;
      }
      this.#close(session, text, true);
      return;
    }
    if (type === "response.output_audio.delta") {
      const audio = isString(parsed.delta) ? parsed.delta : null;
      if (!audio) return;
      this.#setState(session, "speaking");
      this.#hooks.emit({ type: "audio", sessionId: session.id, audio }, session.owner?.memberId ?? null);
      return;
    }
    if (type === "response.output_audio_transcript.delta") {
      const delta = isString(parsed.delta) ? parsed.delta : isString(parsed.text) ? parsed.text : null;
      if (!delta) return;
      session.assistantLine += delta;
      this.#setState(session, "speaking");
      this.#hooks.emit(
        { type: "transcript", sessionId: session.id, role: "assistant", text: delta, final: false },
        session.owner?.memberId ?? null,
      );
      return;
    }
    if (type === "response.output_audio_transcript.done") {
      const text = isString(parsed.transcript) ? parsed.transcript : session.assistantLine;
      session.assistantLine = "";
      if (text.trim()) this.#rememberLine(session, "assistant", text.trim());
      this.#hooks.emit(
        { type: "transcript", sessionId: session.id, role: "assistant", text, final: true },
        session.owner?.memberId ?? null,
      );
      return;
    }
    if (type === "conversation.item.input_audio_transcription.delta") {
      const delta = isString(parsed.delta) ? parsed.delta : isString(parsed.text) ? parsed.text : null;
      if (!delta) return;
      session.userLine += delta;
      this.#hooks.emit(
        { type: "transcript", sessionId: session.id, role: "user", text: delta, final: false },
        session.owner?.memberId ?? null,
      );
      return;
    }
    if (
      type === "conversation.item.input_audio_transcription.completed" ||
      type === "conversation.item.input_audio_transcription.done"
    ) {
      const text = isString(parsed.transcript) ? parsed.transcript : session.userLine;
      session.userLine = "";
      if (text.trim()) this.#rememberLine(session, "user", text.trim());
      this.#hooks.emit(
        { type: "transcript", sessionId: session.id, role: "user", text, final: true },
        session.owner?.memberId ?? null,
      );
      return;
    }
    if (type === "response.function_call_arguments.done" || type === "response.output_item.done") {
      const item = isDynamicRecord(parsed.item) ? parsed.item : null;
      if (type === "response.output_item.done" && item?.type !== "function_call") return;
      this.#onToolCall(
        session,
        isString(parsed.call_id) ? parsed.call_id : isString(item?.call_id) ? item.call_id : null,
        isString(parsed.name) ? parsed.name : isString(item?.name) ? item.name : null,
        isString(parsed.arguments) ? parsed.arguments : isString(item?.arguments) ? item.arguments : null,
      );
      return;
    }
    if (type === "response.done" || type === "response.cancelled") {
      this.#setState(session, this.#hasPendingAsk(session) ? "thinking" : "listening");
      return;
    }
  }

  #onToolCall(session: FishSession, callId: string | null, name: string | null, rawArguments: string | null): void {
    if (!callId || !name || rawArguments === null || session.calls.has(callId)) return;
    session.calls.add(callId);
    if (name !== ASK_TOOL) {
      this.#toolAnswer(session, [callId], { success: false, text: ONLY_ASK_TOOL });
      return;
    }
    let request = "";
    try {
      const args = JSON.parse(rawArguments);
      if (isDynamicRecord(args) && isString(args.request)) request = args.request;
      else if (isString(args)) request = args;
    } catch {}
    if (!request.trim()) {
      this.#toolAnswer(session, [callId], { success: false, text: EMPTY_REQUEST });
      return;
    }
    const heard = this.#takeHeard(session);
    Effect.runFork(
      this.#ask(session, callId, request, heard).pipe(
        Effect.catch((failure) =>
          Effect.sync(() => {
            logger.warn("Fish live voice could not pass a request to the agent.", {
              reason: this.#safeReason(this.#causeText(failure.cause), this.#hooks.apiKey() ?? ""),
            });
          }),
        ),
      ),
    );
  }

  #rememberLine(session: FishSession, role: FishLiveLine["role"], text: string): void {
    session.heard.push({ role, text });
    if (session.heard.length > HEARD_LINE_LIMIT) session.heard.splice(0, session.heard.length - HEARD_LINE_LIMIT);
  }

  #takeHeard(session: FishSession): FishLiveLine[] {
    const lines = [...session.heard];
    const user = session.userLine.trim();
    const assistant = session.assistantLine.trim();
    if (user) lines.push({ role: "user", text: user });
    if (assistant) lines.push({ role: "assistant", text: assistant });
    session.heard.length = 0;
    session.userLine = "";
    session.assistantLine = "";
    return heardLines(lines);
  }

  #errorMessage(error: unknown): string {
    if (isString(error)) return error;
    if (!isDynamicRecord(error)) return "";
    if (isString(error.message)) return error.message;
    if (isString(error.code)) return error.code;
    return isString(error.type) ? error.type : "";
  }

  #errorText(message: string): string {
    const redacted = this.#hooks.redact(message);
    const key = this.#hooks.apiKey() ?? "";
    const safe = (key ? redacted.replaceAll(key, "…") : redacted).trim();
    if (/\b401\b|\b403\b|unauthori[sz]ed|\bapi[-_ ]?key\b|auth/i.test(safe))
      return sourceText("error.voice.cloud.keyRejected", { provider: FISH_LIVE_PROVIDER_NAME });
    if (/\b429\b|rate limit|too many requests/i.test(safe))
      return sourceText("error.voice.cloud.rateLimited", { provider: FISH_LIVE_PROVIDER_NAME });
    if (/\bquota\b|insufficient/i.test(safe))
      return sourceText("error.voice.cloud.quotaExceeded", { provider: FISH_LIVE_PROVIDER_NAME });
    if (!safe) return sourceText("error.voice.fishLive.badAnswer");
    return sourceText("error.voice.fishLive.failed", { reason: Array.from(safe).slice(0, REASON_LIMIT).join("") });
  }

  #safeReason(text: string, key: string): string {
    const redacted = this.#hooks.redact(text);
    const safe = (key ? redacted.split(key).join("…") : redacted).trim();
    return Array.from(safe || "unknown")
      .slice(0, REASON_LIMIT)
      .join("");
  }

  #causeText(cause: unknown): string {
    return cause instanceof Error ? cause.message : String(cause);
  }

  #close(session: FishSession, error: string | null, announce: boolean): void {
    if (!this.#sessions.delete(session.id)) return;
    session.closed = true;
    if (!session.readyDone) {
      session.readyDone = true;
      Deferred.doneUnsafe(session.ready, Effect.fail(failure(error ?? sourceText("error.voice.live.disconnected"))));
    }
    for (const ask of [...this.#asks]) if (ask.session === session) this.#asks.delete(ask);
    const socket = session.socket;
    session.socket = null;
    try {
      socket?.close();
    } catch {}
    if (announce) this.#hooks.emit({ type: "ended", sessionId: session.id, error }, session.owner?.memberId ?? null);
  }
}

function refusalText(status: number): string {
  if (status === 401 || status === 403)
    return sourceText("error.voice.cloud.keyRejected", { provider: FISH_LIVE_PROVIDER_NAME });
  if (status === 429) return sourceText("error.voice.cloud.rateLimited", { provider: FISH_LIVE_PROVIDER_NAME });
  if (status === 404) return sourceText("error.voice.fishLive.unavailable");
  return sourceText("error.voice.fishLive.failed", { reason: `HTTP ${status}` });
}

function heardLines(lines: readonly FishLiveLine[]): FishLiveLine[] {
  return lines
    .map((line) => ({ role: line.role, text: line.text.trim() }))
    .filter((line) => line.text)
    .slice(-HEARD_LINE_LIMIT);
}
