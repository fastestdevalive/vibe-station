import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as opusTransport from "./opusStream";
import { pcm16le, useVoiceDraft } from "./useVoiceDraft";

describe("voice draft", () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it("encodes mono samples as signed little-endian PCM at 16 kHz", () => {
    expect([...pcm16le(new Float32Array([-1, 0, 1, 0]), 32000)]).toEqual([0, 192, 0, 64]);
  });

  it("requires both health flags", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: async () => ({ ok: true, models_loaded: false }) }));
    const { result } = renderHook(() => useVoiceDraft("one", false, vi.fn()));
    await act(async () => {});
    expect(result.current.ready).toBe(false);
  });

  it("uploads PCM and appends only a nonempty draft response to the originating session", async () => {
    let resolveUpload!: (value: unknown) => void;
    const fetchMock = vi.fn().mockResolvedValueOnce({ ok: true, json: async () => ({ ok: true, models_loaded: true }) })
      .mockImplementationOnce(() => new Promise((resolve) => { resolveUpload = resolve; }))
      .mockResolvedValue({ ok: true, json: async () => ({ ok: true, models_loaded: true }) });
    vi.stubGlobal("fetch", fetchMock);
    const stop = vi.fn();
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: vi.fn().mockResolvedValue({ getTracks: () => [{ stop }] }) } });
    let processor: { onaudioprocess: ((event: unknown) => void) | null; connect: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn> };
    class AudioContextMock {
      sampleRate = 16000;
      destination = {};
      createMediaStreamSource() { return { connect: vi.fn(), disconnect: vi.fn() }; }
      createScriptProcessor() { processor = { onaudioprocess: null, connect: vi.fn(), disconnect: vi.fn() }; return processor; }
      close() { return Promise.resolve(); }
    }
    vi.stubGlobal("AudioContext", AudioContextMock);
    const append = vi.fn();
    const { result, rerender } = renderHook(({ session }) => useVoiceDraft(session, false, append), { initialProps: { session: "one" } });
    await waitFor(() => expect(result.current.ready).toBe(true));
    await act(async () => { await result.current.toggle(); });
    act(() => processor.onaudioprocess?.({ inputBuffer: { getChannelData: () => new Float32Array([-1, 1]) } }));
    act(() => { void result.current.toggle(); });
    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/voice/health");
    const upload = fetchMock.mock.calls[1];
    if (!upload) throw new Error("Expected a transcription request");
    const [url, options] = upload;
    expect(url).toBe("/api/voice/transcribe");
    expect(options.credentials).toBe("include");
    expect(options.headers["X-VST-CSRF"]).toBe("1");
    expect(JSON.parse(options.body)).toEqual({ audio_b64: "AID/fw==" });
    expect(stop).toHaveBeenCalledOnce();
    rerender({ session: "two" });
    await act(async () => { resolveUpload({ ok: true, json: async () => ({ text: "late", is_draft: true }) }); });
    expect(append).not.toHaveBeenCalled();
  });
  it("captures immediately while the stream opens and replays buffered audio", async () => {
    let resolveStream!: (value: opusTransport.OpusStream | null) => void;
    vi.spyOn(opusTransport, "openOpusStream").mockImplementation(() => new Promise((resolve) => { resolveStream = resolve; }));
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: true, json: async () => ({ ok: true, models_loaded: true }) }));
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: vi.fn().mockResolvedValue({ getTracks: () => [{ stop: vi.fn() }] }) } });
    let processor: { onaudioprocess: ((event: unknown) => void) | null; connect: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn> };
    class AudioContextMock {
      sampleRate = 16000; destination = {};
      createMediaStreamSource() { return { connect: vi.fn(), disconnect: vi.fn() }; }
      createScriptProcessor() { processor = { onaudioprocess: null, connect: vi.fn(), disconnect: vi.fn() }; return processor; }
      close() { return Promise.resolve(); }
    }
    vi.stubGlobal("AudioContext", AudioContextMock);
    const append = vi.fn();
    const { result } = renderHook(() => useVoiceDraft("one", false, append));
    await waitFor(() => expect(result.current.ready).toBe(true));
    await act(async () => { await result.current.toggle(); });
    expect(result.current.phase).toBe("recording");
    act(() => processor.onaudioprocess?.({ inputBuffer: { getChannelData: () => new Float32Array([0.5]) } }));
    const stream = { push: vi.fn(), close: vi.fn(), finish: vi.fn().mockResolvedValue("draft") };
    await act(async () => resolveStream(stream as unknown as opusTransport.OpusStream));
    expect(stream.push).toHaveBeenCalledOnce();
    await act(async () => { await result.current.toggle(); });
    expect(append).toHaveBeenCalledWith("draft");
  });

  it("reports empty recordings without uploading", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ ok: true, models_loaded: true }) });
    vi.stubGlobal("fetch", fetchMock);
    const stop = vi.fn();
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: vi.fn().mockResolvedValue({ getTracks: () => [{ stop }] }) } });
    class AudioContextMock {
      sampleRate = 16000;
      destination = {};
      createMediaStreamSource() { return { connect: vi.fn(), disconnect: vi.fn() }; }
      createScriptProcessor() { return { connect: vi.fn(), disconnect: vi.fn(), onaudioprocess: null }; }
      close() { return Promise.resolve(); }
    }
    vi.stubGlobal("AudioContext", AudioContextMock);
    const { result } = renderHook(() => useVoiceDraft("one", false, vi.fn()));
    await waitFor(() => expect(result.current.ready).toBe(true));
    await act(async () => { await result.current.toggle(); });
    await act(async () => { await result.current.toggle(); });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.current.error).toMatch(/No audio captured/);
    expect(stop).toHaveBeenCalledOnce();
  });

});
