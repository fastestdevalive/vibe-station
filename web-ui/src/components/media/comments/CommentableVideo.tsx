import { useContext, useState, type FocusEvent } from "react";
import { createPortal } from "react-dom";
import { SplitTabContext } from "@/lib/splitTabContext";
import { VideoPlayer, type VideoPlayerProps } from "../VideoPlayer";
import { useVideoCommenting, type VideoCommentingArgs } from "./useVideoCommenting";
import { VideoBox, VideoLayer, VideoToggle, VideoWithoutPicture } from "./videoKitParts";
import "./videoComments.css";

type PlayerProps = Pick<VideoPlayerProps, "label" | "onOpenFile">;

export type CommentableVideoProps = VideoCommentingArgs &
  PlayerProps & {
    /** `tab`: the file tab, with the toggle in the tab's bar (`barSlot`). `chat`: the toggle sits in the caption row. */
    variant: "tab" | "chat";
    barSlot?: HTMLElement | null;
  };

/** A video that takes comments on its frames. */
export function CommentableVideo({ variant, barSlot, label, onOpenFile, ...args }: CommentableVideoProps) {
  const kit = useVideoCommenting(args);
  // Several chat videos can be on screen: only the focused one answers the shortcut.
  const [focused, setFocused] = useState(false);
  // In the file tab: only the split with the keyboard, and only while its tab is in front.
  const split = useContext(SplitTabContext);
  const tabListens = split.focused && split.shown !== false;
  const focus = {
    onFocus: () => setFocused(true),
    onBlur: (e: FocusEvent) => !e.currentTarget.contains(e.relatedTarget) && setFocused(false),
  };
  const { api, scope, scopeId, location } = args;

  // On the failed card the toggle stays only while it has comments to show.
  const toggle = !kit.failed || kit.threads.length > 0 || kit.unfinishedCount > 0;

  const player = (
    <VideoPlayer
      api={api}
      scope={scope}
      scopeId={scopeId}
      path={location.path}
      absolute={location.absolute}
      label={label}
      onOpenFile={onOpenFile}
      comments={kit.playerComments}
      commenting={kit.active}
      onPlayingChange={kit.setPlaying}
      onFailedChange={kit.setFailed}
      onFileChanged={kit.fileChanged}
      slots={{
        overlay: <VideoLayer kit={kit} />,
        below: <VideoBox kit={kit} {...args} />,
        after: <VideoWithoutPicture kit={kit} />,
        caption: variant === "chat" && toggle ? <VideoToggle kit={kit} scopeId={scopeId} shortcut={focused} /> : undefined,
      }}
    />
  );

  if (variant === "chat") {
    return (
      <span className="video-comments video-comments--chat" data-video-fullscreen {...focus}>
        {player}
      </span>
    );
  }
  return (
    <div className="video-comments" {...focus}>
      {barSlot && toggle ? createPortal(<VideoToggle kit={kit} scopeId={scopeId} shortcut={tabListens} />, barSlot) : null}
      <div className="cm-split">
        <div className="cm-split__row">
          <div className="preview-video">{player}</div>
        </div>
      </div>
    </div>
  );
}
