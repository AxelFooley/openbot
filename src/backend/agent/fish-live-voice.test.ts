// @vitest-environment node

import type { AgentEvent, AgentSummary, FishLiveEvent } from "@openbot/contracts/ipc";
import { Effect } from "effect";
import { describe, expect, it, vi } from "vitest";
import { type FishLiveSocket, type FishLiveSocketEvents, FishLiveVoice } from "./fish-live-voice";

class FakeSocket implements FishLiveSocket {
  readonly sent: string[] = [];
  closed = false;

  send(text: string): void {
    this.sent.push(text);
  }

  close(): void {
    this.closed = true;
  }
}

function testAgent(agentId: string): AgentSummary {
  return {
    id: agentId,
    name: "Arya",
    title: "Operations",
    description: "Handles daily checks.",
    notifications: false,
    provider: "codex",
    model: "test-model",
    reasoningEffort: "medium",
    threadId: null,
    workspacePath: "/workspace",
    preview: "",
    updatedAt: null,
    avatarSeed: "arya",
    avatarHue: null,
    avatarUrl: null,
  };
}

async function startVoice() {
  const socket = new FakeSocket();
  let events: FishLiveSocketEvents | null = null;
  let url = "";
  let apiKey = "";
  const emitted: FishLiveEvent[] = [];
  const send = vi.fn((_agentId: string, _relayed: unknown, _sender: unknown) => Effect.succeed("delivery-1"));
  const reply = vi.fn(() => ({ success: true, text: "The answer is 42." }));
  const voice = new FishLiveVoice({
    agent: testAgent,
    apiKey: () => "test-key",
    send,
    reply,
    emit: (event) => {
      emitted.push(event);
    },
    redact: (text) => text,
    socket: (nextUrl, key, nextEvents) => {
      url = nextUrl;
      apiKey = key;
      events = nextEvents;
      return socket;
    },
  });
  const started = Effect.runPromise(voice.start("agent-1"));
  const opened = await vi.waitFor(() => {
    if (!events) throw new Error("Fish socket was not created.");
    return events;
  });
  opened.onOpen();
  opened.onMessage(JSON.stringify({ type: "session.updated", event_id: "event-1" }));
  const session = await started;
  return { voice, socket, opened, emitted, send, reply, session, url, apiKey };
}

describe("FishLiveVoice", () => {
  it("sends session.update on open with auth header and audio config", async () => {
    const { voice, socket, url, apiKey, session } = await startVoice();
    expect(url).toBe("wss://api.fish.audio/v1/realtime?model=realtime-1-mini");
    expect(apiKey).toBe("test-key");
    const update = JSON.parse(socket.sent[0] ?? "{}");
    expect(update.type).toBe("session.update");
    expect(update.session.output_modalities).toEqual(["audio"]);
    expect(update.session.tools[0]).toMatchObject({
      type: "function",
      name: "ask_agent",
      parameters: { required: ["request"] },
    });
    expect(update.session.instructions).toContain("Arya");
    expect(update.session.audio.input.format).toEqual({ type: "audio/pcm", rate: 24_000 });
    expect(update.session.audio.input.turn_detection).toMatchObject({
      type: "server_vad",
      create_response: true,
      interrupt_response: true,
    });
    await Effect.runPromise(voice.stop(session.sessionId, null));
  });

  it("forwards audio, delegates ask_agent tool calls and emits audio deltas", async () => {
    const { voice, socket, opened, emitted, send, session } = await startVoice();

    await Effect.runPromise(
      voice.appendAudio({ sessionId: session.sessionId, audio: new Uint8Array([1, 2, 3, 4]) }, null),
    );
    expect(JSON.parse(socket.sent.at(-1) ?? "{}")).toEqual({
      type: "input_audio_buffer.append",
      audio: "AQIDBA==",
    });

    opened.onMessage(
      JSON.stringify({
        type: "conversation.item.input_audio_transcription.completed",
        transcript: "What is the weather?",
      }),
    );
    opened.onMessage(
      JSON.stringify({
        type: "response.function_call_arguments.done",
        call_id: "call-1",
        name: "ask_agent",
        arguments: JSON.stringify({ request: "What is the weather?" }),
      }),
    );
    opened.onMessage(
      JSON.stringify({
        type: "response.output_item.done",
        item: {
          type: "function_call",
          call_id: "call-1",
          name: "ask_agent",
          arguments: JSON.stringify({ request: "What is the weather?" }),
        },
      }),
    );
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(send.mock.calls[0]?.[0]).toBe("agent-1");
    expect(send.mock.calls[0]?.[1]).toEqual({
      shown: "What is the weather?",
      request: "What is the weather?",
      heard: [{ role: "user", text: "What is the weather?" }],
    });

    await vi.waitFor(() =>
      expect(
        socket.sent.some((raw) => {
          const message = JSON.parse(raw);
          return message.type === "conversation.item.create" && message.item?.type === "function_call_output";
        }),
      ).toBe(true),
    );
    const output = socket.sent
      .map((raw) => JSON.parse(raw))
      .find((message) => message.type === "conversation.item.create");
    expect(output.item).toEqual({
      type: "function_call_output",
      call_id: "call-1",
      output: "The answer is 42.",
    });
    const outputIndex = socket.sent.findIndex((raw) => JSON.parse(raw).type === "conversation.item.create");
    expect(JSON.parse(socket.sent[outputIndex + 1] ?? "{}")).toEqual({ type: "response.create" });

    opened.onMessage(JSON.stringify({ type: "response.output_audio.delta", delta: "AAAA" }));
    expect(emitted).toContainEqual({ type: "audio", sessionId: session.sessionId, audio: "AAAA" });

    await Effect.runPromise(voice.cancel(session.sessionId, null));
    expect(JSON.parse(socket.sent.at(-1) ?? "{}")).toEqual({ type: "response.cancel" });

    await Effect.runPromise(voice.stop(session.sessionId, null));
    expect(socket.closed).toBe(true);
    expect(emitted).toContainEqual({ type: "ended", sessionId: session.sessionId, error: null });
  });

  it("calls the agent once and waits for observe reply before answering the model", async () => {
    const socket = new FakeSocket();
    let events: FishLiveSocketEvents | null = null;
    let answered = false;
    const send = vi.fn(() => Effect.succeed("delivery-2"));
    const reply = vi.fn(() => (answered ? { success: true, text: "Verbatim answer." } : null));
    const voice = new FishLiveVoice({
      agent: testAgent,
      apiKey: () => "test-key",
      send,
      reply,
      emit: () => undefined,
      redact: (text) => text,
      socket: (_url, _key, nextEvents) => {
        events = nextEvents;
        return socket;
      },
    });
    const started = Effect.runPromise(voice.start("agent-1"));
    const opened = await vi.waitFor(() => {
      if (!events) throw new Error("Fish socket was not created.");
      return events;
    });
    opened.onOpen();
    opened.onMessage(JSON.stringify({ type: "session.updated" }));
    const session = await started;
    opened.onMessage(
      JSON.stringify({
        type: "response.output_item.done",
        item: {
          type: "function_call",
          call_id: "call-2",
          name: "ask_agent",
          arguments: JSON.stringify({ request: "Say hello" }),
        },
      }),
    );
    await vi.waitFor(() => expect(reply).toHaveBeenCalled());
    expect(socket.sent.some((raw) => JSON.parse(raw).type === "conversation.item.create")).toBe(false);
    answered = true;
    const turnCompleted: AgentEvent = {
      type: "turn-completed",
      agentId: "agent-1",
      threadId: "thread-1",
      turnId: "turn-1",
      status: "completed",
    };
    await vi.waitFor(() => {
      voice.observe(turnCompleted);
      const output = socket.sent
        .map((raw) => JSON.parse(raw))
        .find((message) => message.type === "conversation.item.create");
      expect(output?.item).toEqual({
        type: "function_call_output",
        call_id: "call-2",
        output: "Verbatim answer.",
      });
    });
    expect(JSON.parse(socket.sent.at(-1) ?? "{}")).toEqual({ type: "response.create" });
    await Effect.runPromise(voice.stop(session.sessionId, null));
  });
});
