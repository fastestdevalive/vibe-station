import type { ApiInstance } from "@/api";
import type { CommentThread } from "@/api/types";
import { showToast } from "@/lib/toast";
import { attachSome, commentErrorText, type CommentScope } from "../data/threadActions";
import { useCommentStore } from "../data/useCommentStore";
import { fetchCommentScope } from "../data/useCommentsSync";
import { currentTarget } from "../surface/describe";

/** Delete a row's unsent text, with Undo: a comment comes back with its id and number, a reply on its thread. */
export async function deleteDraftWithUndo(api: ApiInstance, scope: CommentScope, thread: CommentThread): Promise<void> {
  const draft = thread.messages.find((m) => m.state === "draft");
  if (!draft) return;
  const previous = draft.attachedTo;
  const fail = (e: unknown) => showToast(commentErrorText(e));
  const capable = () => useCommentStore.getState().byScope[scope.scopeId]?.attachByIds === true;
  const settle = () => fetchCommentScope(api, scope.scopeKind, scope.scopeId);
  /** Where a restored comment goes: the scope may be attached elsewhere by now, and nothing is pulled back. */
  const home = () => {
    if (!previous) return null;
    const threads = useCommentStore.getState().byScope[scope.scopeId]?.threads ?? [];
    const others = threads.filter((t) => t.id !== thread.id).flatMap((t) => t.messages);
    return others.find((m) => m.state === "draft" && m.attachedTo)?.attachedTo ?? previous;
  };
  try {
    const { threadDeleted } = await api.deleteCommentDraft(thread.id);
    const undo = async () => {
      if (threadDeleted) {
        if (thread.target.kind === "unknown") return;
        const to = home();
        const some = capable() && !!to;
        const created = await api.createCommentThread(scope.scopeId, scope.scopeKind, {
          id: thread.id,
          target: currentTarget(thread),
          text: draft.text,
          number: thread.number,
          ...(thread.pictureId ? { pictureId: thread.pictureId } : {}),
          attach: some ? false : !!previous && !capable(),
        });
        useCommentStore.getState().upsertThread(created);
        if (some) await attachSome(api, scope, to, [thread.id]);
      } else {
        useCommentStore.getState().upsertThread(await api.putCommentDraft(thread.id, draft.text));
        if (capable()) await attachSome(api, scope, home(), [thread.id]);
      }
      await settle();
    };
    showToast(threadDeleted ? "Comment deleted." : "Reply deleted.", { action: { label: "Undo", run: () => void undo().catch(fail) } });
  } catch (e) {
    fail(e);
  }
}
