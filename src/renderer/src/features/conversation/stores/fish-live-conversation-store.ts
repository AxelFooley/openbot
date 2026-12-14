import type { FishLiveEvent, OpenBotDesktopApi } from "@openbot/contracts/ipc";
import { toast } from "@openbot/ui";
import type { VoicePhase, VoiceTalkMode } from "@openbot/ui/features/conversation/VoicePill";
import { currentText } from "@openbot/ui/text";
import { createStore, onCleanup } from "solid-js";
import { SPEECH_LEVEL_COUNT } from "../../speech/speech-playback";
import { voiceCaptureError } from "../voice-status";

const INPUT_RATE = 24_000;
const OUTPUT_RATE = 24_000;
const CAPTURE_FRAMES = 4_096;
const LEVEL_INTERVAL_MS = 80;
const LEVEL_FLOOR_DB = -60;
const LEVEL_RANGE_DB = 50;
const BARGE_IN_RMS = 0.08;

export type FishLivePort = Pick<
  OpenBotDesktopApi["voice"],
  "startFishLive" | "appendFishLiveAudio" | "stopFishLive" | "cancelFishLive" | "onFishLiveEvent"
>;

function fishLivePort(): FishLivePort {
  return window.openbot.voice;
}

type LiveStep = "starting" | "listening" | "thinking" | "speaking";

interface LiveState {
  step: LiveStep;
  muted: boolean;
  talking: boolean;
  error: string | null;
  levels: number[];
}

function quietLevels(): number[] {
  return new Array(SPEECH_LEVEL_COUNT).fill(0);
}

function loudness(analyser: AnalyserNode, samples: Float32Array<ArrayBuffer>): number {
  analyser.getFloatTimeDomainData(samples);
  let sum = 0;
  for (const sample of samples) sum += sample * sample;
  const rms = Math.sqrt(sum / samples.length);
  const db = rms > 0 ? 20 * Math.log10(rms) : Number.NEGATIVE_INFINITY;
  return Math.min(1, Math.max(0, (db - LEVEL_FLOOR_DB) / LEVEL_RANGE_DB));
}

function inputRms(samples: Float32Array): number {
  let sum = 0;
  for (const sample of samples) sum += sample * sample;
  return Math.sqrt(sum / Math.max(1, samples.length));
}

function downsampled(input: Float32Array, rate: number): Int16Array<ArrayBuffer> {
  const ratio = rate / INPUT_RATE;
  const output = new Int16Array(Math.floor(input.length / ratio));
  for (let index = 0; index < output.length; index += 1) {
    const start = Math.floor(index * ratio);
    const end = Math.min(input.length, Math.floor((index + 1) * ratio));
    let sum = 0;
    for (let at = start; at < end; at += 1) sum += input[at] ?? 0;
    const sample = end > start ? sum / (end - start) : (input[start] ?? 0);
    output[index] = Math.round(Math.max(-1, Math.min(1, sample)) * 0x7fff);
  }
  return output;
}

function pcmSamples(data: string): Float32Array<ArrayBuffer> {
  const binary = atob(data);
  const samples = new Float32Array(Math.floor(binary.length / 2));
  for (let index = 0; index < samples.length; index += 1) {
    const value = binary.charCodeAt(index * 2) | (binary.charCodeAt(index * 2 + 1) << 8);
    samples[index] = (value >= 0x8000 ? value - 0x10000 : value) / 0x8000;
  }
  return samples;
}

export function createFishLiveConversation(deps: { agentId: string; serverId: string; port?: FishLivePort }) {
  const port = deps.port ?? fishLivePort();
  const [state, setState] = createStore<LiveState>({
    step: "starting",
    muted: false,
    talking: false,
    error: null,
    levels: quietLevels(),
  });
  let disposed = false;
  let failed = false;
  let starting = false;
  let sessionId: string | null = null;
  let ready = false;
  const endedEarly = new Map<string, string | null>();
  let microphone: MediaStream | undefined;
  let context: AudioContext | undefined;
  let capture: ScriptProcessorNode | undefined;
  let captureSource: MediaStreamAudioSourceNode | undefined;
  let captureSink: GainNode | undefined;
  let output: GainNode | undefined;
  let microphoneMeter: AnalyserNode | undefined;
  let replyMeter: AnalyserNode | undefined;
  let meterTimer: ReturnType<typeof setInterval> | undefined;
  const playing = new Set<AudioBufferSourceNode>();
  let playAt = 0;
  let turnDone = true;
  let silenced = false;
  let step: LiveStep = "starting";
  let muted = false;
  let pushToTalk = false;
  let talking = false;

  function setStep(next: LiveStep): void {
    step = next;
    setState((draft) => {
      draft.step = next;
    });
  }

  const endedToastId = `fish-live-ended-${deps.serverId}-${deps.agentId}`;

  function fail(message: string | null): void {
    failed = true;
    release();
    setStep("listening");
    muted = true;
    setState((draft) => {
      draft.muted = true;
      draft.error = message;
      draft.levels = quietLevels();
    });
  }

  function failEnded(error: string | null): void {
    const { t, errorMessage } = currentText();
    fail(null);
    toast.error(
      error ? errorMessage(new Error(error), t("error.voice.live.disconnected")) : t("error.voice.live.disconnected"),
      { id: endedToastId },
    );
  }

  const stopEvents = port.onFishLiveEvent((event: FishLiveEvent) => {
    if (disposed) return;
    if (event.sessionId !== sessionId) {
      if (event.type === "ended" && starting) endedEarly.set(event.sessionId, event.error);
      return;
    }
    if (event.type === "ended") {
      sessionId = null;
      failEnded(event.error);
      return;
    }
    if (event.type === "audio") {
      if (silenced) return;
      turnDone = false;
      play(event.audio);
      return;
    }
    if (event.type === "state") {
      if (event.state === "speaking") {
        if (silenced) return;
        turnDone = false;
        setStep("speaking");
        return;
      }
      if (event.state === "thinking") {
        if (step !== "speaking") setStep("thinking");
        return;
      }
      turnDone = true;
      silenced = false;
      if (playing.size === 0) setStep("listening");
      return;
    }
  });

  function sendAudio(pcm: Uint8Array): void {
    const current = sessionId;
    if (!current) return;
    void port.appendFishLiveAudio({ sessionId: current, audio: pcm }).catch(() => undefined);
  }

  function play(data: string): void {
    if (!context || !output) return;
    const samples = pcmSamples(data);
    if (samples.length === 0) return;
    const buffer = context.createBuffer(1, samples.length, OUTPUT_RATE);
    buffer.copyToChannel(samples, 0);
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(output);
    const at = Math.max(context.currentTime, playAt);
    source.start(at);
    playAt = at + buffer.duration;
    playing.add(source);
    source.onended = () => {
      playing.delete(source);
      if (playing.size === 0 && turnDone && step === "speaking") setStep("listening");
    };
    if (step !== "speaking") setStep("speaking");
  }

  function stopPlayback(): void {
    for (const source of playing) {
      source.onended = null;
      try {
        source.stop();
      } catch {}
    }
    playing.clear();
    playAt = 0;
  }

  function startCapture(): void {
    if (capture || !context || !microphone) return;
    const audio = context;
    captureSource = audio.createMediaStreamSource(microphone);
    capture = audio.createScriptProcessor(CAPTURE_FRAMES, 1, 1);
    captureSink = audio.createGain();
    captureSink.gain.value = 0;
    capture.addEventListener("audioprocess", (event) => {
      if (muted || !ready) return;
      const samples = event.inputBuffer.getChannelData(0);
      if (step === "speaking" && playing.size > 0 && !silenced && inputRms(samples) >= BARGE_IN_RMS) interrupt();
      const pcm = downsampled(samples, audio.sampleRate);
      if (pcm.length === 0) return;
      sendAudio(new Uint8Array(pcm.buffer));
    });
    captureSource.connect(capture);
    capture.connect(captureSink);
    captureSink.connect(audio.destination);
  }

  function startMeter(): void {
    const samples = new Float32Array(512);
    meterTimer = setInterval(() => {
      const analyser = step === "speaking" ? replyMeter : microphoneMeter;
      const level = analyser && !(step !== "speaking" && muted) ? loudness(analyser, samples) : 0;
      setState((draft) => {
        draft.levels = [...draft.levels.slice(1), level];
      });
    }, LEVEL_INTERVAL_MS);
  }

  async function start(): Promise<void> {
    failed = false;
    silenced = false;
    turnDone = true;
    try {
      microphone = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        video: false,
      });
    } catch (error) {
      if (!disposed) fail(voiceCaptureError(error));
      return;
    }
    if (disposed) {
      release();
      return;
    }
    for (const track of microphone.getAudioTracks()) track.enabled = !muted;
    try {
      context = new AudioContext();
      microphoneMeter = context.createAnalyser();
      microphoneMeter.fftSize = 512;
      context.createMediaStreamSource(microphone).connect(microphoneMeter);
      output = context.createGain();
      replyMeter = context.createAnalyser();
      replyMeter.fftSize = 512;
      output.connect(replyMeter);
      output.connect(context.destination);
      starting = true;
      endedEarly.clear();
      const session = await port.startFishLive({ agentId: deps.agentId }, deps.serverId).finally(() => {
        starting = false;
      });
      if (disposed) {
        void port.stopFishLive({ sessionId: session.sessionId }).catch(() => undefined);
        return;
      }
      if (endedEarly.has(session.sessionId)) {
        failEnded(endedEarly.get(session.sessionId) ?? null);
        endedEarly.clear();
        return;
      }
      endedEarly.clear();
      sessionId = session.sessionId;
      ready = true;
      startCapture();
      startMeter();
      setStep("listening");
    } catch (error) {
      if (disposed) return;
      const { t, errorMessage } = currentText();
      fail(errorMessage(error, t("conversation.voice.error")));
    }
  }

  function release(): void {
    if (meterTimer) clearInterval(meterTimer);
    meterTimer = undefined;
    if (sessionId) void port.stopFishLive({ sessionId }).catch(() => undefined);
    sessionId = null;
    ready = false;
    stopPlayback();
    capture?.disconnect();
    captureSource?.disconnect();
    captureSink?.disconnect();
    capture = undefined;
    captureSource = undefined;
    captureSink = undefined;
    for (const track of microphone?.getTracks() ?? []) track.stop();
    microphone = undefined;
    microphoneMeter = undefined;
    replyMeter = undefined;
    output = undefined;
    void context?.close().catch(() => undefined);
    context = undefined;
    silenced = false;
    turnDone = true;
  }

  function applyMute(next: boolean): void {
    muted = next;
    for (const track of microphone?.getAudioTracks() ?? []) track.enabled = !muted;
    setState((draft) => {
      draft.muted = muted;
    });
    if (!muted && failed && !disposed) {
      failed = false;
      toast.dismiss(endedToastId);
      setState((draft) => {
        draft.error = null;
      });
      setStep("starting");
      void start();
    }
  }

  function toggleMute(): void {
    applyMute(!muted);
  }

  function setTalking(next: boolean): void {
    talking = next;
    setState((draft) => {
      draft.talking = next;
    });
  }

  function setTalkMode(mode: VoiceTalkMode): void {
    const push = mode === "push";
    if (push === pushToTalk) return;
    pushToTalk = push;
    setTalking(false);
    if (push !== muted) applyMute(push);
  }

  function startTalking(): void {
    if (!pushToTalk || talking) return;
    setTalking(true);
    interrupt();
    if (muted) applyMute(false);
  }

  function stopTalking(): void {
    if (!pushToTalk || !talking) return;
    setTalking(false);
    if (!muted) applyMute(true);
  }

  function cancelTalking(): void {
    stopTalking();
  }

  function interrupt(): void {
    if (step !== "speaking") return;
    stopPlayback();
    silenced = true;
    const current = sessionId;
    if (current) void port.cancelFishLive({ sessionId: current }).catch(() => undefined);
    setStep("listening");
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    toast.dismiss(endedToastId);
    stopEvents();
    release();
  }
  onCleanup(dispose);

  void start();

  const phase = (): VoicePhase => state.step;
  return {
    phase,
    muted: () => state.muted,
    talking: () => state.talking,
    error: () => state.error,
    downloadProgress: () => null,
    levels: () => state.levels,
    toggleMute,
    setTalkMode,
    startTalking,
    stopTalking,
    cancelTalking,
    interrupt,
  };
}
