import { useEffect, useRef, useState } from "react";
import type { ApiInstance } from "@/api";
import type { Attachment, CliId, Session } from "@/api/types";
import { AttachmentChip } from "@/components/chat/AttachmentChip";
import { Paperclip } from "lucide-react";

/**
 * CLIs with a `UserPromptSubmit` hook that consumes the pending-uploads
 * reference (json-mode-followups item 3, Decision 5). claude + codex — no
 * fallback UX for cursor/opencode/agy, hard-gated: the control simply does
 * not render for them (same shape as `ChatOptionsButton`'s
 * `CHANNEL_TOGGLE_CLIS`).
 */
const TERMINAL_UPLOAD_CLIS = new Set<CliId>(["claude", "codex"]);

interface TerminalAttachmentUploadProps {
  api: ApiInstance;
  /** The tmux/pty agent session rendered in this terminal pane. */
  session: Session;
}

/**
 * Terminal-mode file upload control (item 3, CUJ 2). Unlike JSON-channel
 * attachments (staged as a draft, injected at send time), a terminal session
 * has no composer/send step: the file is uploaded immediately and the daemon
 * writes a pending-uploads reference a claude `UserPromptSubmit` hook reads
 * (and deletes) on the next prompt submitted in the terminal.
 *
 * Renders an attachment icon button and pending `AttachmentChip`s with `onRemove`
 * wired to the `DELETE /sessions/:id/attachments/:uploadId` route.
 */
export function TerminalAttachmentUpload({ api, session }: TerminalAttachmentUploadProps) {
  const [modeCli, setModeCli] = useState<CliId | null>(null);
  const [pending, setPending] = useState<Attachment[]>([]);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const channel = session.channel ?? "tmux";
  // Agent sessions only (a plain terminal has no CLI to read the file);
  // terminal (non-json) channel only — JSON sessions keep their own composer
  // attachment flow untouched.
  const eligible = session.type === "agent" && channel !== "json";

  // The upload gate is per-CLI. Sessions carry their CLI (a no-mode agent has nothing else); older records
  // fall back to the mode's.
  const needsMode = eligible && !session.cli && session.modeId != null;
  useEffect(() => {
    if (!needsMode) return undefined;
    // Reset immediately, before the fetch resolves. This pane slot isn't keyed
    // by session id, so on a tab switch the previous session's mode CLI would
    // otherwise gate the upload against the wrong session.
    setModeCli(null);
    let live = true;
    void api.listModes().then((modes) => {
      if (!live) return;
      const mode = modes.find((m) => m.id === session.modeId);
      setModeCli(mode?.cli ?? null);
    });
    return () => {
      live = false;
    };
  }, [api, session.modeId, needsMode]);

  const cli = session.cli ?? (session.modeId != null ? modeCli : null);
  if (!eligible || !cli || !TERMINAL_UPLOAD_CLIS.has(cli)) return null;

  async function upload(files: File[]) {
    if (files.length === 0) return;
    setUploading(true);
    setError(null);
    try {
      const { attachments } = await api.uploadAttachments(session.id, files);
      setPending((prev) => [...prev, ...attachments]);
    } catch {
      setError("Upload failed.");
    } finally {
      setUploading(false);
    }
  }

  async function remove(uploadId: string) {
    // Optimistic removal — a stale chip (if the DELETE fails) is a smaller
    // cost than a stuck one; the reference is harmless if it lingers and gets
    // consumed by the hook on the next prompt instead.
    setPending((prev) => prev.filter((a) => a.id !== uploadId));
    try {
      await api.deleteAttachment(session.id, uploadId);
    } catch {
      /* best-effort — see comment above */
    }
  }

  return (
    <div className="terminal-attachment-upload">
      <input
        ref={fileInputRef}
        type="file"
        multiple
        style={{ display: "none" }}
        aria-label="Attach files"
        disabled={uploading}
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          void upload(files);
          e.target.value = "";
        }}
      />
      <button
        type="button"
        className="terminal-attachment-upload__btn"
        aria-label="Attach files"
        title="Attach files"
        disabled={uploading}
        onClick={() => fileInputRef.current?.click()}
      >
        <Paperclip size={13} />
      </button>
      {pending.length > 0 ? (
        <div className="terminal-attachment-upload__chips">
          {pending.map((a) => (
            <AttachmentChip key={a.id} attachment={a} onRemove={() => void remove(a.id)} />
          ))}
        </div>
      ) : null}
      {error ? <div className="terminal-attachment-upload__error">{error}</div> : null}
    </div>
  );
}
