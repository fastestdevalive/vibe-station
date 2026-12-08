import { apiFetch, baseUrl } from "@/api/client";
import type { VoiceHealthResponse, VoiceTranscribeRequest, VoiceTranscript } from "@/api/types";
import { createStandaloneTranscriber, type StandaloneTranscriber } from "../../../voice/moonshine";
import { supportsStandaloneVoice } from "../../../voice/voiceSupport";
import { openOpusStream, type OpusStream } from "./opusStream";
import { useCallback, useEffect, useRef, useState } from "react";

type Phase = "idle" | "recording" | "transcribing";

export { pcm16le } from "./pcm";
import { pcm16le } from "./pcm";

function base64(bytes: Uint8Array): string {
  let result = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    result += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(result);
}

interface VoiceResult {
  text: string;
  modelId: string;
  confidence: number | null;
}

async function requestTranscript(path: "transcribe" | "retranscribe", audio: Uint8Array, signal: AbortSignal): Promise<VoiceResult> {
  const body: VoiceTranscribeRequest = { audio_b64: base64(audio) };
  const request = () => apiFetch(`${baseUrl()}/voice/${path}`, {
    signal, method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const response = await request().catch(async (error: unknown) => {
    if (path === "retranscribe" || signal.aborted) throw error;
    // A mobile link may be reconnecting after the recording socket dropped.
    await new Promise<void>((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", finish);
        resolve();
      };
      const timer = setTimeout(finish, 5500);
      signal.addEventListener("abort", finish, { once: true });
    });
    if (signal.aborted) throw error;
    return request();
  });
  if (!response.ok) throw new Error("Transcription failed.");
  const result: unknown = await response.json();
  if (!result || typeof result !== "object" || !("text" in result) || typeof result.text !== "string" ||
      !("is_draft" in result) || result.is_draft !== true) throw new Error("Invalid transcription response.");
  const transcript = result as Partial<VoiceTranscript>;
  return {
    text: transcript.text ?? "",
    modelId: typeof transcript.model_id === "string" ? transcript.model_id : "",
    confidence: typeof transcript.confidence === "number" ? transcript.confidence : null,
  };
}

interface Recording {
  stream: MediaStream;
  context: AudioContext;
  source: MediaStreamAudioSourceNode;
  processor: ScriptProcessorNode;
  chunks: Float32Array[];
  opus: OpusStream | null;
}

function release(recording: Recording) {
  recording.processor.disconnect();
  recording.source.disconnect();
  recording.stream.getTracks().forEach((track) => track.stop());
  void recording.context.close();
}

export function useVoiceDraft(sessionId: string, disabled: boolean, append: (text: string) => void, replace?: (text: string) => boolean) {
  const [ready, setReady] = useState(false);
  const [retryEnabled, setRetryEnabled] = useState(false);
  const [retryOffered, setRetryOffered] = useState(false);
  const [partial, setPartial] = useState("");
  const [model, setModel] = useState<VoiceResult | null>(null);
  const [alternative, setAlternative] = useState<string | null>(null);
  const retryAudio = useRef<Uint8Array | null>(null);
  const replaceRef = useRef(replace);
  replaceRef.current = replace;
  // Opt-in on-device fallback: explicit load() is the download permission.
  // Never consulted for the server path; owned by the standalone workstream.
  const standaloneRef = useRef<StandaloneTranscriber | null>(null);
  const [standaloneLoaded, setStandaloneLoaded] = useState(false);
  const standaloneSupported = supportsStandaloneVoice();
  const [phase, setPhase] = useState<Phase>("idle");
  const [error, setError] = useState<string | null>(null);
  const recording = useRef<Recording | null>(null);
  const generation = useRef(0);
  const streamAttempt = useRef<AbortController | null>(null);
  const upload = useRef<AbortController | null>(null);
  const [capped, setCapped] = useState(false);
  const appendRef = useRef(append);
  appendRef.current = append;
  const active = useRef(false);
  const phaseRef = useRef<Phase>("idle");
  const setCurrentPhase = (value: Phase) => { phaseRef.current = value; setPhase(value); };

  useEffect(() => {
    active.current = true;
    const currentGeneration = generation;
    const controller = new AbortController();
    setReady(false);
    setRetryEnabled(false);
    setRetryOffered(false);
    setPartial("");
    setModel(null);
    setAlternative(null);
    setPhase("idle");
    setError(null);
    setCapped(false);
    const healthGeneration = generation.current;
    apiFetch(`${baseUrl()}/voice/health`, { signal: controller.signal }).then(async (response) => {
      if (!response.ok) return;
      const health = (await response.json()) as Partial<VoiceHealthResponse>;
      if (active.current && healthGeneration === generation.current &&
          health.ok === true && health.models_loaded === true) {
        setReady(true);
        setRetryEnabled(health.retranscribe === true);
      }
    }).catch(() => {});
    return () => {
      active.current = false;
      retryAudio.current = null;
      standaloneRef.current?.dispose();
      standaloneRef.current = null;
      setStandaloneLoaded(false);
      currentGeneration.current++;
      controller.abort();
      streamAttempt.current?.abort();
      recording.current?.opus?.close();
      upload.current?.abort();
      upload.current = null;
      if (recording.current) release(recording.current);
      recording.current = null;
      phaseRef.current = "idle";
    };
  }, [sessionId]);

  useEffect(() => {
    if (!disabled) return;
    retryAudio.current = null;
    setRetryOffered(false);
    setPartial("");
    setAlternative(null);
    generation.current++;
    streamAttempt.current?.abort();
    recording.current?.opus?.close();
    upload.current?.abort();
    upload.current = null;
    if (recording.current) release(recording.current);
    recording.current = null;
    phaseRef.current = "idle";
    setPhase("idle");
  }, [disabled]);

  const toggle = useCallback(async () => {
    if ((!ready && !standaloneRef.current) || disabled || phaseRef.current === "transcribing") return;
    if (phaseRef.current === "recording") {
      const capture = recording.current;
      const local = standaloneRef.current;
      recording.current = null;
      streamAttempt.current?.abort();
      streamAttempt.current = null;
      if (!capture) return;
      const token = generation.current;
      const total = capture.chunks.reduce((sum, chunk) => sum + chunk.length, 0);
      const samples = new Float32Array(total);
      let offset = 0;
      for (const chunk of capture.chunks) { samples.set(chunk, offset); offset += chunk.length; }
      const audio = pcm16le(samples, capture.context.sampleRate);
      release(capture);
      setCapped(false);
      if (!audio.length) { capture.opus?.close(); setError("No audio captured. Please try again."); setCurrentPhase("idle"); return; }
      const controller = new AbortController();
      upload.current = controller;
      setCurrentPhase("transcribing");
      setPartial("");
      const apply = (result: VoiceResult) => {
        if (!active.current || token !== generation.current || !result.text.trim()) return;
        appendRef.current(result.text);
        setModel(result);
        if (retryEnabled && (audio.length > 20 * 16000 * 2 || (result.confidence !== null && result.confidence < 0.6))) {
          retryAudio.current = audio;
          setRetryOffered(true);
        }
      };
      try {
        if (local && !ready) {
          // Server path unavailable: transcribe the same 16 kHz capture
          // on-device. No confidence is invented; retry stays server-only.
          const pcm = new Int16Array(audio.buffer, audio.byteOffset, audio.length / 2);
          const f32 = new Float32Array(pcm.length);
          for (let i = 0; i < pcm.length; i++) f32[i] = (pcm[i] ?? 0) / 32768;
          const { text } = await local.transcribe(f32);
          apply({ text, modelId: "standalone-moonshine", confidence: null });
          return;
        }
        if (capture.opus) {
          try {
            controller.signal.addEventListener("abort", () => capture.opus?.close(), { once: true });
            const text = await capture.opus.finish();
            apply({ text, modelId: capture.opus.metadata?.modelId ?? "", confidence: capture.opus.metadata?.confidence ?? null });
            return;
          } catch { /* Retry the same recording through the HTTP fallback. */ }
        }
        if (!active.current || token !== generation.current) return;
        apply(await requestTranscript("transcribe", audio, controller.signal));
      } catch {
        if (active.current && token === generation.current) setError("Could not transcribe audio. Please try again.");
      } finally {
        if (upload.current === controller) upload.current = null;
        if (active.current && token === generation.current) setCurrentPhase("idle");
      }
      return;
    }
    const token = ++generation.current;
    retryAudio.current = null;
    setRetryOffered(false);
    setPartial("");
    setModel(null);
    setAlternative(null);
    setError(null);
    setCapped(false);
    // Reserve the control while the browser asks for microphone permission.
    setCurrentPhase("transcribing");
    let stream: MediaStream | undefined;
    let context: AudioContext | undefined;
    try {
      context = new AudioContext();
      if (context.state === "suspended") await context.resume();
      if (!active.current || token !== generation.current) { void context.close(); return; }
      stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1 }, video: false });
      if (!active.current || token !== generation.current) { stream.getTracks().forEach((track) => track.stop()); void context.close(); return; }
      const source = context.createMediaStreamSource(stream);
      const processor = context.createScriptProcessor(4096, 1, 1);
      const chunks: Float32Array[] = [];
      const capture: Recording = { stream, context, source, processor, chunks, opus: null };
      // Reserve 20 ms for the Opus encoder flush packet under the 60 s stream cap.
      let captured = 0;
      const limit = Math.floor(context.sampleRate * 59.98);
      processor.onaudioprocess = (event) => {
        const input = event.inputBuffer.getChannelData(0);
        const remaining = limit - captured;
        if (remaining <= 0) return;
        const chunk = new Float32Array(input.subarray(0, remaining));
        captured += chunk.length;
        chunks.push(chunk);
        capture.opus?.push(chunk, capture.context.sampleRate);
        if (captured >= limit) {
          processor.onaudioprocess = null;
          stream?.getTracks().forEach((track) => track.stop());
          if (active.current && token === generation.current) setCapped(true);
        }
      };
      source.connect(processor);
      processor.connect(context.destination);
      recording.current = capture;
      setCurrentPhase("recording");
      const attempt = new AbortController();
      streamAttempt.current = attempt;
      void openOpusStream(attempt.signal, (text) => {
        if (active.current && token === generation.current && recording.current === capture) setPartial(text);
      }).then((opus) => {
        if (streamAttempt.current === attempt) streamAttempt.current = null;
        if (!opus) return;
        if (!active.current || token !== generation.current || recording.current !== capture) { opus.close(); return; }
        for (const chunk of capture.chunks) opus.push(chunk, capture.context.sampleRate);
        capture.opus = opus;
      });
    } catch {
      stream?.getTracks().forEach((track) => track.stop());
      if (context) void context.close();
      if (active.current && token === generation.current) { setError("Could not access the microphone."); setCurrentPhase("idle"); }
    }
  }, [ready, disabled, retryEnabled]);

  async function loadStandalone() {
    if (standaloneRef.current || disabled || phaseRef.current !== "idle") return;
    setError(null);
    setCurrentPhase("transcribing");
    try {
      const transcriber = createStandaloneTranscriber();
      await transcriber.load();
      if (!active.current) { transcriber.dispose(); return; }
      standaloneRef.current = transcriber;
      setStandaloneLoaded(true);
    } catch {
      if (active.current) setError("Could not load the on-device model.");
    } finally {
      if (active.current) setCurrentPhase("idle");
    }
  }

  async function retranscribe() {
    const audio = retryAudio.current;
    if (!audio || disabled || phaseRef.current !== "idle") return;
    const token = generation.current;
    const controller = new AbortController();
    upload.current = controller;
    setError(null);
    setCurrentPhase("transcribing");
    try {
      const result = await requestTranscript("retranscribe", audio, controller.signal);
      if (!active.current || token !== generation.current) return;
      if (!result.text.trim()) throw new Error("Empty desktop transcript");
      if (replaceRef.current?.(result.text)) setModel(result);
      else setAlternative(result.text);
      retryAudio.current = null;
      setRetryOffered(false);
    } catch {
      if (active.current && token === generation.current) setError("Could not re-transcribe with the desktop model.");
    } finally {
      if (upload.current === controller) upload.current = null;
      if (active.current && token === generation.current) setCurrentPhase("idle");
    }
  }

  return { ready, phase, error, capped, toggle, partial, model, alternative, retryOffered, retranscribe, standaloneSupported, standaloneLoaded, loadStandalone };
}
