/** One device in a tab: in a group its header, then its strip and its screen or a placeholder. */
import { useCallback, useRef, useState, type ReactNode, type Ref } from "react";
import type { ApiInstance } from "@/api";
import type { Device } from "@/api/types";
import { usePictureSrc } from "@/components/comments/surface";
import { clockTime, hasScreen } from "@/lib/devices/format";
import type { StreamPhase } from "@/lib/devices/stream";
import { DevicePlaceholder } from "./DevicePlaceholder";
import { DeviceScreen, type DeviceScreenHandle } from "./DeviceScreen";
import { DeviceStrip } from "./DeviceStrip";
import type { DeviceComments } from "./deviceComments";
import { useCellComments } from "./useCellComments";
import type { MirrorSource } from "./useMirror";

export function DeviceCell({
  api,
  device,
  machine,
  screenRef,
  header,
  current,
  grow,
  mirror,
  maxScale,
  onFit,
  onSelect,
  comments,
}: {
  api: ApiInstance;
  device: Device;
  machine: string;
  screenRef: Ref<DeviceScreenHandle>;
  /** In a group only. */
  header?: ReactNode;
  current?: boolean;
  /** "Same scale": the cell's share of the width is the device's width. */
  grow?: number | undefined;
  mirror?: MirrorSource | undefined;
  maxScale?: number | undefined;
  onFit?: (scale: number) => void;
  onSelect?: () => void;
  comments: DeviceComments;
}) {
  const [phase, setPhase] = useState<StreamPhase>("connecting");
  const [error, setError] = useState<string | null>(null);
  const [flash, setFlash] = useState(0);
  const stoppedAt = useRef("");
  const handle = useRef<DeviceScreenHandle | null>(null);
  const attach = useCallback(
    (next: DeviceScreenHandle | null) => {
      handle.current = next;
      const done = typeof screenRef === "function" ? screenRef(next) : undefined;
      return () => {
        handle.current = null;
        done?.();
      };
    },
    [screenRef],
  );
  const comment = useCellComments(api, device, handle, comments);
  const frozenUrl = usePictureSrc(comment.frame?.url);

  const stale = device.status === "disconnected" || phase === "reconnecting" || phase === "ended";
  if (!stale) stoppedAt.current = "";
  else if (!stoppedAt.current) stoppedAt.current = clockTime(new Date());

  return (
    <section
      className={`dv-cell${current ? " dv-cell--on" : ""}`}
      aria-label={device.name}
      style={grow ? { flexGrow: grow } : undefined}
      onPointerDownCapture={onSelect}
    >
      {header}
      <DeviceStrip
        api={api}
        device={device}
        phase={phase}
        error={error}
        pictureAt={stoppedAt.current}
        flash={flash}
        {...(comments.scope ? { comment: comment.strip } : {})}
      />
      <div className="cm-frame">
        <div className="cm-stage">
          {hasScreen(device) || comment.frame ? (
            <DeviceScreen
              ref={attach}
              api={api}
              device={device}
              interactive={!comment.frame && !stale && !device.locked && !device.viewOnly}
              onBlocked={() => setFlash((n) => n + 1)}
              onPhase={setPhase}
              onError={setError}
              frozen={!!comment.frame}
              frozenUrl={frozenUrl}
              onInput={comment.onInput}
              mirror={mirror}
              maxScale={maxScale}
              {...(onFit ? { onFit } : {})}
            />
          ) : (
            <DevicePlaceholder api={api} device={device} machine={machine} />
          )}
          {hasScreen(device) || comment.frame ? comment.layer : null}
        </div>
        {comment.box}
      </div>
    </section>
  );
}
