import type { ApiInstance } from "@/api";
import { SessionHarnessIcon } from "@/components/agent/SessionHarnessIcon";
import {
  CommentBox,
  CommentLayer,
  CommentList,
  CommentSendButton,
  CommentToggle,
  describeTarget,
  openCount,
  useCommentSend,
  type AgentOf,
  type CommentScope,
} from "@/components/comments/surface";
import { useServerStore } from "@/hooks/useServerStore";
import { sessionLabel } from "@/lib/sessionLabel";
import type { VideoCommenting, VideoCommentingArgs } from "./useVideoCommenting";

/** The kit's parts, fed from one video's state. */

const NO_PICTURE = "No picture. Adding saves it without one.";
const RETAKEN = "The video changed: the picture is from the new one.";

export function VideoToggle({ kit, shortcut }: { kit: VideoCommenting; shortcut: boolean }) {
  return (
    <CommentToggle
      active={kit.active}
      onActiveChange={kit.setActive}
      openCount={openCount(kit.threads) + kit.unfinishedCount}
      hasComments={kit.threads.length > 0 || kit.unfinishedCount > 0}
      listOpen={kit.listOpen}
      onListOpenChange={kit.setListOpen}
      shortcut={shortcut}
    />
  );
}

/** Lies over the picture. */
export function VideoLayer({ kit }: { kit: VideoCommenting }) {
  if (!kit.surface) return null;
  const { newBox, box } = kit;
  return (
    <CommentLayer
      surface={kit.surface}
      threads={kit.threads}
      active={kit.active}
      onActiveChange={kit.setActive}
      openThreadId={kit.openId}
      pending={newBox ? { pick: newBox.pick, target: newBox.target, number: kit.nextNumber } : null}
      showResolved={kit.showResolved}
      onPick={box.startNew}
      onPickStart={box.freeze}
      onPickCancel={box.release}
      onOpenThread={kit.select}
    />
  );
}

function useCardProps({ api, scope, scopeId }: VideoCommentingArgs) {
  const sessions = useServerStore((s) => s.sessions);
  const agentOf: AgentOf = (id) => {
    const session = sessions.find((s) => s.id === id);
    return session && { name: sessionLabel(session), icon: <SessionHarnessIcon session={session} size={12} /> };
  };
  return { agentOf, pictureUrl: (pictureId: string) => api.commentPictureUrl(scopeId, scope, pictureId) };
}

/** Writing a comment, or reading one. Goes right after the picture's stage, which it never leaves. */
export function VideoBox({ kit, ...args }: { kit: VideoCommenting } & VideoCommentingArgs) {
  const card = useCardProps(args);
  const { newBox, openThread, box } = kit;
  if (newBox) {
    return (
      <CommentBox
        key={newBox.id}
        mode="write"
        anchor={kit.newAnchor}
        number={kit.nextNumber}
        label={newBox.target ? describeTarget(newBox.target, true) : { name: "Comment" }}
        initialText={newBox.text}
        busy={!newBox.target || kit.saving || kit.stillPending}
        offline={!kit.online}
        // No still is said first, whatever else went wrong.
        warning={newBox.error ?? ([kit.noStill && NO_PICTURE, kit.stillRetaken && RETAKEN, kit.saveError].filter(Boolean).join(" ") || undefined)}
        onTextChange={box.setText}
        onSubmit={(text) => void kit.add(text)}
        onCancel={kit.discard}
      />
    );
  }
  if (!openThread) return null;
  return <CommentBox key={openThread.id} mode="thread" anchor={kit.openAnchor} thread={openThread} actions={kit.actions} onClose={box.close} {...card} />;
}

export function VideoList({ kit, ...args }: { kit: VideoCommenting } & VideoCommentingArgs) {
  const card = useCardProps(args);
  return (
    <CommentList
      threads={kit.threads}
      actions={kit.actions}
      selectedId={kit.openId}
      onSelect={kit.select}
      showResolved={kit.showResolved}
      onShowResolvedChange={kit.setShowResolved}
      onClose={() => kit.setListOpen(false)}
      notFinished={kit.notFinished}
      onResume={kit.resume}
      onDiscard={kit.drop}
      footer={
        <>
          {kit.error ? (
            <div className="comment-list-error" role="alert">
              {kit.error}
              <button type="button" className="cm-btn cm-btn--link" onClick={kit.clearError}>
                Dismiss
              </button>
            </div>
          ) : null}
          <Send api={args.api} scopeKind={args.scope} scopeId={args.scopeId} />
        </>
      }
      {...card}
    />
  );
}

/** The way on when the picture won't upload. The box's own Add tries the upload again. */
export function VideoWithoutPicture({ kit }: { kit: VideoCommenting }) {
  const text = kit.newBox?.text.trim();
  if (!kit.newBox || !kit.uploadFailed || kit.noStill) return null;
  return (
    <span className="video-comments__retry">
      <button type="button" className="cm-btn" disabled={!text || kit.saving || !kit.online} onClick={() => text && void kit.add(text, { withoutPicture: true })}>
        Add without picture
      </button>
    </span>
  );
}

/** The list's footer, wired as on text surfaces (its own component: the list mounts only while open). */
function Send({ api, ...scope }: { api: ApiInstance } & CommentScope) {
  return <CommentSendButton {...useCommentSend(api, scope)} />;
}
