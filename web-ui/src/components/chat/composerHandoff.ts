import type { ApiInstance } from "@/api";
import type { Attachment } from "@/api/types";
import { readDraftText, setDraftText } from "@/components/draftsync";

/** Fired (cancelable) by `replaceComposer`; detail `ComposerReplaceDetail`. */
export const COMPOSER_REPLACE_EVENT = "vst:composer-replace";

/** Fired by `readComposer`; a mounted composer fills `content` in. */
export const COMPOSER_READ_EVENT = "vst:composer-read";

export interface ComposerReadDetail {
  sessionId: string;
  content?: ComposerContent;
}

/** `text` is in draft form. */
export interface ComposerContent {
  text: string;
  attachments: Attachment[];
}

export interface ComposerReplaceDetail {
  sessionId: string;
  content: ComposerContent;
}

/** Content for a composer that is not mounted yet. In memory: a reload keeps only the text. */
const waiting = new Map<string, ComposerContent>();

/**
 * Replace what a session's composer holds: text and attachments. A mounted composer claims the event
 * (`preventDefault`); otherwise the draft text is saved and the composer takes the rest when it mounts.
 */
export function replaceComposer(api: ApiInstance, sessionId: string, content: ComposerContent): void {
  const ev = new CustomEvent<ComposerReplaceDetail>(COMPOSER_REPLACE_EVENT, { detail: { sessionId, content }, cancelable: true });
  window.dispatchEvent(ev);
  if (ev.defaultPrevented) return;
  waiting.set(sessionId, content);
  setDraftText(api, sessionId, content.text);
}

/** What a session's composer holds now: from the mounted one, else what waits for it. */
export function readComposer(api: ApiInstance, sessionId: string): ComposerContent {
  const detail: ComposerReadDetail = { sessionId };
  window.dispatchEvent(new CustomEvent<ComposerReadDetail>(COMPOSER_READ_EVENT, { detail }));
  return detail.content ?? waiting.get(sessionId) ?? { text: readDraftText(api, sessionId), attachments: [] };
}

export function takeComposerContent(sessionId: string): ComposerContent | undefined {
  const content = waiting.get(sessionId);
  waiting.delete(sessionId);
  return content;
}
