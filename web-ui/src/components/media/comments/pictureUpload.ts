import type { ApiInstance } from "@/api";

/** The still could not be uploaded: the comment is not saved without the writer knowing. */
export class PictureUploadError extends Error {
  readonly reason: unknown;
  constructor(reason: unknown) {
    super("picture upload failed");
    this.reason = reason;
  }
}

/** The shared `create` uploads and saves in one call: this marks which of the two failed. */
export function markUploadFailures(api: ApiInstance): ApiInstance {
  const marked = Object.create(api) as ApiInstance;
  marked.uploadCommentPicture = (...args) =>
    api.uploadCommentPicture(...args).catch((e: unknown) => {
      throw new PictureUploadError(e);
    });
  return marked;
}
