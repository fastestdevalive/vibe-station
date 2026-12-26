import { useEffect, useMemo, useState } from "react";
import type { ApiInstance } from "@/api";
import type { ArtifactScopeKind, CommentThread } from "@/api/types";
import { showToast } from "@/lib/toast";
import { useCommentFocus } from "../data/commentFocus";
import { useCommentScope } from "../data/commentSelectors";
import { commentErrorText, createComment, threadActions } from "../data/threadActions";
import { useUnfinishedStore, type Unfinished } from "../data/unfinished";
import { useApiOnline } from "../data/useApiOnline";
import { useCommentScopeLoad } from "../data/useCommentsSync";
import { useWritingMark } from "../list/useListToggle";
import { CommentBox, describeTarget } from "../surface";
import { useAgentOf } from "./useAgentOf";

/** With nothing on screen any comment of the file can be shown; only a diff comment still asks for its diff. */
const fits = (t: Pick<CommentThread, "target" | "key">, path: string, viewScope: string): boolean =>
  t.key === path && (t.target.kind !== "text" || t.target.surface !== "diff" || viewScope === t.target.diff?.scope);

/**
 * A preview with nothing to point at (file gone, too large, report frame unavailable) still opens the thread asked
 * for, docked with its message, so it can be read and resolved.
 */
export function DockedThread({
  api,
  scopeKind,
  scopeId,
  path,
  viewScope,
  contentMissing,
}: {
  api: ApiInstance;
  scopeKind: ArtifactScopeKind;
  scopeId: string;
  path: string;
  viewScope: string;
  /** The content itself is gone, not just out of view: the thread says so. */
  contentMissing: boolean;
}) {
  useCommentScopeLoad(api, scopeKind, scopeId);
  const scope = useCommentScope(scopeId);
  const wanted = useCommentFocus((s) => s.threadId);
  const [open, setOpen] = useState<{ id: string; path: string } | null>(null);
  const actions = useMemo(() => threadActions(api, (m) => showToast(m)), [api]);
  const agentOf = useAgentOf();
  // The whole entry: emptied text drops it from the store, and the box stays for more typing.
  const [writing, setWriting] = useState<{ item: Unfinished; path: string } | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const t = wanted ? scope?.threads.find((x) => x.id === wanted) : undefined;
    // Not while a save is under way: the request waits for it.
    if (saving || !t || !fits(t, path, viewScope)) return;
    setOpen({ id: t.id, path });
    // It takes the write box's place; what was typed stays under "Not finished".
    setWriting(null);
  }, [wanted, scope, path, viewScope, saving]);

  const thread = open?.path === path ? scope?.threads.find((t) => t.id === open.id) : undefined;
  // Taken only once the box is on screen.
  useEffect(() => {
    if (thread && !writing && useCommentFocus.getState().threadId === thread.id) useCommentFocus.getState().focus(null);
  }, [thread, wanted, writing]);

  // A "Not finished" comment on this file, asked for by the list: written here, as there is nothing to point at.
  const online = useApiOnline(api);
  const items = useUnfinishedStore((s) => s.items);
  const toResume = useCommentFocus((s) => s.unfinishedId);
  const [saveError, setSaveError] = useState<string | null>(null);
  useEffect(() => {
    if (!toResume || useCommentFocus.getState().unfinishedId !== toResume) return;
    const u = items.find((x) => x.id === toResume);
    if (!u || u.scopeId !== scopeId || !fits(u, path, viewScope)) return;
    useCommentFocus.getState().resumeUnfinished(null);
    setSaveError(null);
    setWriting({ item: u, path });
  }, [toResume, items, scopeId, path, viewScope]);
  useWritingMark(scopeId, writing?.path === path ? writing.item.id : undefined);

  if (writing?.path === path) {
    const { item } = writing;
    const done = () => {
      useUnfinishedStore.getState().remove(item.id);
      setWriting(null);
    };
    return (
      <CommentBox
        key={item.id}
        mode="write"
        anchor={null}
        number={scope?.nextNumber ?? 1}
        label={describeTarget(item.target)}
        initialText={item.text}
        busy={saving}
        offline={!online}
        warning={saveError ?? undefined}
        onTextChange={(text) => useUnfinishedStore.getState().keep({ ...item, text })}
        onSubmit={(text) => {
          setSaving(true);
          setSaveError(null);
          createComment(api, { scopeKind, scopeId }, { id: item.id, target: item.target, text })
            .then(done)
            .catch((e: unknown) => setSaveError(commentErrorText(e)))
            .finally(() => setSaving(false));
        }}
        onCancel={done}
      />
    );
  }

  return thread ? (
    <CommentBox
      key={thread.id}
      mode="thread"
      anchor={null}
      thread={thread}
      actions={actions}
      missing={contentMissing}
      agentOf={agentOf}
      pictureUrl={(id) => api.commentPictureUrl(scopeId, scopeKind, id)}
      onClose={() => setOpen(null)}
    />
  ) : null;
}
