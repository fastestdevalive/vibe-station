/** Module singleton: the one video that is playing. Starting another pauses it. */
let playing: HTMLVideoElement | null = null;

export function claimPlayback(el: HTMLVideoElement): void {
  if (playing && playing !== el) playing.pause();
  playing = el;
}

export function releasePlayback(el: HTMLVideoElement): void {
  if (playing === el) playing = null;
}
