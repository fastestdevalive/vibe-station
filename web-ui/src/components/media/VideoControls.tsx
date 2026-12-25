import { type RefObject } from "react";
import { Expand, Pause, Play, Volume2, VolumeX } from "lucide-react";
import { formatClock } from "./videoFormat";

export const VIDEO_SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2] as const;

interface VideoControlsProps {
  playing: boolean;
  time: number;
  duration: number;
  muted: boolean;
  rate: number;
  speedRef: RefObject<HTMLSelectElement | null>;
  onToggle: () => void;
  onRate: (rate: number) => void;
  onMute: () => void;
  onFullscreen: () => void;
}

/** The control row: play, elapsed — duration, speed, mute, fullscreen. */
export function VideoControls({ playing, time, duration, muted, rate, speedRef, onToggle, onRate, onMute, onFullscreen }: VideoControlsProps) {
  const speeds = [...new Set<number>([...VIDEO_SPEEDS, rate])].sort((x, y) => x - y);
  return (
    <span className="video-player__controls">
      <button type="button" className="video-player__btn video-player__btn--play" aria-label={playing ? "Pause" : "Play"} title={`${playing ? "Pause" : "Play"} (Space)`} onClick={onToggle}>
        {playing ? <Pause size={14} aria-hidden /> : <Play size={14} aria-hidden />}
      </button>
      <span className="video-player__time"><span className="sr-only">Elapsed </span>{formatClock(time)}</span>
      <span className="video-player__spacer" />
      <span className="video-player__time"><span className="sr-only">Duration </span>{formatClock(duration)}</span>
      <select ref={speedRef} className="video-player__speed" aria-label="Playback speed" title="Playback speed" value={String(rate)} onChange={(e) => onRate(Number(e.target.value))}>
        {speeds.map((r) => (
          <option key={r} value={String(r)}>{r}x</option>
        ))}
      </select>
      <button type="button" className="video-player__btn" aria-label={muted ? "Unmute" : "Mute"} aria-pressed={!muted} title={muted ? "Unmute" : "Mute"} onClick={onMute}>
        {muted ? <VolumeX size={15} aria-hidden /> : <Volume2 size={15} aria-hidden />}
      </button>
      <button type="button" className="video-player__btn" aria-label="Fullscreen" title="Fullscreen" onClick={onFullscreen}>
        <Expand size={15} aria-hidden />
      </button>
    </span>
  );
}
