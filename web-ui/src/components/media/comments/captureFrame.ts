/** Longest side of a captured still. */
export const CAPTURE_MAX_SIDE = 2000;
/** The picture upload limit; a larger PNG is retried as JPEG. */
export const CAPTURE_MAX_BYTES = 10 * 1024 * 1024;

const toBlob = (canvas: HTMLCanvasElement, type: string, quality?: number) =>
  new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, type, quality));

/** A still of the paused frame, or `null` when there is none to take (not ready, tainted canvas, …). */
export async function captureFrame(video: HTMLVideoElement): Promise<Blob | null> {
  if (video.readyState < 2 || video.seeking || !video.videoWidth || !video.videoHeight) return null;
  try {
    const scale = Math.min(1, CAPTURE_MAX_SIDE / Math.max(video.videoWidth, video.videoHeight));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(video.videoWidth * scale);
    canvas.height = Math.round(video.videoHeight * scale);
    const context = canvas.getContext("2d");
    if (!context) return null;
    context.drawImage(video, 0, 0, canvas.width, canvas.height);
    const png = await toBlob(canvas, "image/png");
    if (!png || png.size <= CAPTURE_MAX_BYTES) return png;
    return await toBlob(canvas, "image/jpeg", 0.9);
  } catch {
    return null;
  }
}
