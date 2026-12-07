import { useCallback, useEffect, useRef, useState } from "react";
import { apiFetch, baseUrl } from "@/api/client";

export function useVoicePlayback(scope: string) {
  const [error, setError] = useState<string | null>(null);
  const generation = useRef(0);
  const request = useRef<AbortController | null>(null);
  const playing = useRef<{ audio: HTMLAudioElement; url: string } | null>(null);
  const clear = useCallback(() => {
    const current = playing.current;
    if (!current) return;
    playing.current = null;
    current.audio.onended = null;
    current.audio.onerror = null;
    current.audio.pause();
    URL.revokeObjectURL(current.url);
  }, []);
  useEffect(() => {
    setError(null);
    const currentGeneration = generation;
    return () => {
      currentGeneration.current++;
      request.current?.abort();
      request.current = null;
      clear();
    };
  }, [scope, clear]);
  const play = useCallback(async (text: string) => {
    const token = ++generation.current;
    request.current?.abort();
    clear();
    setError(null);
    const controller = new AbortController();
    request.current = controller;
    try {
      const response = await apiFetch(`${baseUrl()}/voice/speak`, {
        method: "POST", signal: controller.signal,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: text.slice(0, 128) }),
      });
      if (!response.ok) throw new Error("Speech unavailable");
      const blob = await response.blob();
      if (token !== generation.current) return;
      const url = URL.createObjectURL(blob);
      const audio = new Audio(url);
      const current = { audio, url };
      playing.current = current;
      const finish = () => { if (playing.current === current && token === generation.current) clear(); };
      audio.onended = finish;
      audio.onerror = finish;
      await audio.play();
    } catch {
      if (token === generation.current) { clear(); setError("Could not play status."); }
    } finally {
      if (request.current === controller) request.current = null;
    }
  }, [clear]);
  return { play, error };
}
