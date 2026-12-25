import { useState, type SyntheticEvent, type VideoHTMLAttributes } from "react";
import { claimPlayback, releasePlayback } from "./videoPlayback";

export interface BufferedRange {
  start: number;
  end: number;
}

export function isBuffered(time: number, ranges: BufferedRange[]): boolean {
  return ranges.some((r) => time >= r.start - 0.01 && time <= r.end + 0.01);
}

function bufferedRanges(el: HTMLVideoElement): BufferedRange[] {
  const b = el.buffered;
  if (!b) return [];
  return Array.from({ length: b.length }, (_, i) => ({ start: b.start(i), end: b.end(i) }));
}

type Handler = (e: SyntheticEvent<HTMLVideoElement>) => void;

/** What the controls and timeline show, kept in step by the element's own events (spread `videoEvents` on it). */
export function useVideoState() {
  const [playing, setPlaying] = useState(false);
  const [started, setStarted] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [muted, setMuted] = useState(true);
  const [rate, setRate] = useState(1);
  const [buffered, setBuffered] = useState<BufferedRange[]>([]);

  const readBuffered: Handler = (e) => setBuffered(bufferedRanges(e.currentTarget));
  const readDuration: Handler = (e) => setDuration(e.currentTarget.duration);
  const videoEvents: VideoHTMLAttributes<HTMLVideoElement> = {
    onPlay: (e) => {
      claimPlayback(e.currentTarget);
      setPlaying(true);
      setStarted(true);
    },
    onPause: (e) => {
      releasePlayback(e.currentTarget);
      setPlaying(false);
    },
    onEnded: () => setPlaying(false),
    onTimeUpdate: (e) => {
      setTime(e.currentTarget.currentTime);
      readBuffered(e);
    },
    onSeeking: () => {
      setStarted(true);
      setWaiting(true);
    },
    onSeeked: (e) => {
      setWaiting(false);
      setTime(e.currentTarget.currentTime);
      readBuffered(e);
    },
    onWaiting: () => setWaiting(true),
    onPlaying: () => setWaiting(false),
    onProgress: readBuffered,
    onLoadedMetadata: readDuration,
    onDurationChange: readDuration,
    onVolumeChange: (e) => setMuted(e.currentTarget.muted),
    onRateChange: (e) => setRate(e.currentTarget.playbackRate),
  };

  return {
    videoEvents,
    playing,
    started,
    waiting,
    time,
    duration,
    muted,
    rate,
    buffered,
    setTime,
    setRate,
    setWaiting,
    /** The element was replaced without a `pause` event. */
    resetPlaying: () => setPlaying(false),
  };
}
