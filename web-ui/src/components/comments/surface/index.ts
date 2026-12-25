/**
 * The shared comment overlay kit: what the browser, video and device surfaces import.
 * A surface imports from here only. Parts take threads and callbacks as props; none of them fetches. Two hooks
 * know the app's stores: `useSurfaceComments(api, scope, kind, key)` for a tab's threads and actions, and
 * `useCommentSend`: `<CommentList footer={<CommentSendButton {...useCommentSend(api, scope)} />} />`.
 * A surface also calls `registerSurfaceKind(kind, { open, name? })` once, so chat cards and composer rows can
 * reach it and name it.
 * Keyboard picking (Tab / Shift+Tab, Alt+Up / Alt+Down, Enter) is `CommentLayer`'s: a surface only adds `step`.
 *
 * A tab is laid out as
 * ```tsx
 * <div className="cm-bar"> … <CommentToggle/> </div>   // a size container: the word "Comment" hides when narrow
 * <div className="cm-split">                           // size container of the two below
 *   <div className="cm-split__row">                    // list beside from 560px, else under
 *     <div className="cm-frame">                       // the box is placed inside this
 *       <div className="cm-stage"> content, <CommentLayer/> </div>
 *       {box && <CommentBox/>}
 *     </div>
 *     {listOpen && <CommentList/>}
 *   </div>
 * </div>
 * ```
 * The parent of `cm-split` is a flex column with a height.
 * `fixture/FixtureDemo.tsx` is a complete wiring against the mock API.
 */
import "./layout.css";

export type {
  AgentInfo,
  AgentOf,
  CommentSurface,
  DescribeTarget,
  PictureUrl,
  PlacedThread,
  StepDirection,
  SurfaceHit,
  SurfacePick,
  TargetLabel,
  ThreadActions,
} from "./types";
export { CommentToggle, type CommentToggleProps } from "./CommentToggle";
export { CommentLayer, type CommentLayerProps } from "./CommentLayer";
export { CommentBox, type BoxNesting, type CommentBoxProps, type ThreadBoxProps, type WriteBoxProps } from "./CommentBox";
export { CommentList, type CommentListProps, type NotFinished } from "./CommentList";
export { CommentSendButton, type CommentSendButtonProps, type SendAgent, type SendDelivery } from "./CommentSendButton";
export { useCommentSend } from "./useCommentSend";
export {
  useSurfaceComments,
  type SurfaceComments,
  type UnfinishedComment,
  type UnfinishedComments,
} from "./useSurfaceComments";
export { commentErrorText, isPictureUploadError, type CommentScope, type NewComment } from "../data/threadActions";
export { useApiOnline } from "../data/useApiOnline";
export { jumpToComment } from "../data/commentJump";
export { registerSurfaceKind, surfaceName, type NamedThread, type SurfaceKind } from "../data/surfaceKinds";
export { useCommentsSync, fetchCommentScope } from "../data/useCommentsSync";
export { useSessionCommentScope } from "../data/useSessionCommentScope";
export { MAX_COMMENTS, MAX_QUOTE_BYTES, MAX_TEXT_BYTES, RICH_SEND_MAX_COMMENTS, truncateUtf8, utf8Bytes } from "../data/limits";
export { CommentRows, type CommentRowsProps } from "./CommentRows";
export { SentCommentsCard, type SentCommentsCardProps } from "./SentCommentsCard";
export { AgentRepliesCard, type AgentRepliesCardProps } from "./AgentRepliesCard";
export { useSurfaceBox, type NewBox, type OpenBox, type SurfaceBoxOptions } from "./useSurfaceBox";
export { PinBadge } from "./Pin";
export { nextInMark } from "./pins";
export { describeTarget, formatTime } from "./describe";
export { openCount, threadStatus, turnProgress, type PinState, type TurnProgress } from "./status";
export { TurnProgressLine } from "./TurnProgressLine";
export { makeRect } from "./rects";
