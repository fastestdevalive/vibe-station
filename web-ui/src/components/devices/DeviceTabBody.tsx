/** A device tab (and, full screen, the phone surface): one bar over one device, or over a group of them side by side. */
import { useEffect, useRef, useState } from "react";
import { CommentList, CommentSendButton, openCount, useCommentSend, type CommentScope } from "@/components/comments/surface";
import type { ApiInstance } from "@/api";
import type { Device, DevicePoint } from "@/api/types";
import type { BaseRef, CheckoutRef, DeviceTab } from "@/lib/baseLayout";
import { hasScreen, screenRatio } from "@/lib/devices/format";
import { useDevices } from "@/store/devicesStore";
import { selectDevice, useDeviceUiStore } from "@/store/deviceUiStore";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useAgentOf } from "./agent";
import { DeviceBar } from "./DeviceBar";
import { DeviceCell } from "./DeviceCell";
import { DeviceCellHeader } from "./DeviceCellHeader";
import { useDeviceComments, type DeviceComments } from "./deviceComments";
import type { DeviceScreenHandle } from "./DeviceScreen";
import { removeFromGroup } from "./groupActions";
import { useMirror } from "./useMirror";
import "@/styles/devices.css";

/** A group whose cells would be narrower than this shows one device at a time. */
const MIN_CELL_PX = 150;
/** Below this the comment list is under the screen (the kit's breakpoint). */
const STACKED_PX = 560;

export function DeviceTabBody({
  api,
  base,
  tab,
  deviceIds,
  onClose,
  focused = true,
}: {
  api: ApiInstance;
  base?: BaseRef;
  tab?: DeviceTab;
  deviceIds: string[];
  onClose?: () => void;
  /** This tab is the one keys go to (⇧⌘C). */
  focused?: boolean;
}) {
  const list = useDevices(api);
  const handles = useRef(new Map<string, DeviceScreenHandle>());
  const cells = useRef<HTMLDivElement>(null);
  const split = useRef<HTMLDivElement>(null);
  const [splitWidth, setSplitWidth] = useState(0);
  const selected = useDeviceUiStore((s) => s.currentId);
  const [width, setWidth] = useState(0);
  const [fits, setFits] = useState<Record<string, number>>({});
  const devices = deviceIds.flatMap((id) => list?.devices.find((d) => d.id === id) ?? []);
  const group = deviceIds.length > 1;
  const current = devices.find((d) => d.id === selected) ?? devices[0];
  const ripple = (id: string, at: DevicePoint) => handles.current.get(id)?.ripple(at);
  const mirror = useMirror(api, tab?.id, devices, ripple);
  const comments = useDeviceComments(base, devices, () => {
    const box = split.current?.getBoundingClientRect();
    return { x: (box?.right ?? 240) - 240, y: box?.top ?? 0 };
  });
  const frozen = useDeviceUiStore((s) => s.frozen);
  const phone = useIsMobile();
  const checkout: CheckoutRef | null =
    base?.kind === "project" || base?.kind === "worktree" ? { kind: base.kind, id: base.id } : null;

  useEffect(() => {
    const el = cells.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      setWidth(el.clientWidth);
      setSplitWidth(split.current?.clientWidth ?? 0);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [!!current]);

  if (!list || !current) {
    return (
      <div className="dv">
        <div className="empty-state">{list ? "This device is gone." : "Loading…"}</div>
        {onClose ? (
          <button type="button" className="btn btn--secondary dv-btn dv-btn--center" onClick={onClose}>
            Close
          </button>
        ) : null}
      </div>
    );
  }

  const one = group && width > 0 && width < devices.length * MIN_CELL_PX;
  const same = group && !one && !tab?.fit;
  // Every screen is drawn at the scale of the one with the least room for it.
  const shared = same ? devices.filter(hasScreen).flatMap((d) => fits[d.id] ?? []) : [];
  const maxScale = shared.length > 0 ? Math.min(...shared) : undefined;
  // Under the screen (the kit stacks below 560px) a box takes the list's place, or nothing is left of the screen.
  const stacked = phone || (splitWidth > 0 && splitWidth < STACKED_PX);
  const noRoom = stacked && (!!comments.writing || !!comments.open);
  const fit = (d: Device) => (scale: number) => setFits((f) => (f[d.id] === scale ? f : { ...f, [d.id]: scale }));

  return (
    <div className={`dv${one ? " dv--one" : ""}`}>
      <DeviceBar
        api={api}
        devices={devices}
        current={current}
        {...(base && tab ? { tab: { base, id: tab.id, fit: !!tab.fit } } : {})}
        checkout={checkout}
        screen={(id) => handles.current.get(id) ?? null}
        mirror={mirror}
        comment={
          comments.scope
            ? {
                active: comments.active,
                onActiveChange: comments.toggle,
                openCount: openCount(comments.threads),
                hasComments: comments.threads.length > 0,
                listOpen: comments.listOpen,
                onListOpenChange: comments.setListOpen,
                disabled: !devices.some((d) => hasScreen(d) || frozen[d.id]),
                shortcut: focused,
              }
            : null
        }
        {...(onClose ? { onClose } : {})}
      />
      {one ? (
        <div className="dv-switch" role="tablist" aria-label="Device">
          {devices.map((d) => (
            <button key={d.id} type="button" role="tab" aria-selected={d.id === current.id} onClick={() => selectDevice(d.id)}>
              {d.name}
            </button>
          ))}
        </div>
      ) : null}
      <div className="cm-split" ref={split}>
        <div className="cm-split__row">
          <div className="dv-cells" ref={cells}>
            {devices.map((d) => (
              <DeviceCell
                key={d.id}
                api={api}
                device={d}
                machine={list.machine}
                screenRef={(handle) => {
                  if (!handle) return;
                  handles.current.set(d.id, handle);
                  return () => void handles.current.delete(d.id);
                }}
                comments={comments}
                mirror={mirror.source(d)}
                maxScale={maxScale}
                {...(group
                  ? {
                      current: d.id === current.id,
                      grow: same ? screenRatio(d).width : undefined,
                      onFit: fit(d),
                      onSelect: () => selectDevice(d.id),
                      header: (
                        <DeviceCellHeader
                          device={d}
                          current={d.id === current.id}
                          note={mirror.note(d)}
                          onSelect={() => selectDevice(d.id)}
                          onRemove={() => base && tab && removeFromGroup(base, tab.id, d.id)}
                        />
                      ),
                    }
                  : {})}
              />
            ))}
          </div>
          {comments.listOpen && comments.scope && !noRoom ? (
            <DeviceCommentList api={api} scope={comments.scope} comments={comments} />
          ) : null}
        </div>
      </div>
    </div>
  );
}

/** The kit's list for this tab's devices, with its Send button. */
function DeviceCommentList({ api, scope, comments }: { api: ApiInstance; scope: CommentScope; comments: DeviceComments }) {
  const send = useCommentSend(api, scope);
  const agentOf = useAgentOf();
  return (
    <CommentList
      threads={comments.threads}
      actions={comments.actions}
      selectedId={comments.open?.threadId}
      onSelect={(id) => {
        const thread = comments.threads.find((t) => t.id === id);
        if (thread) comments.select(thread);
      }}
      showResolved={comments.showResolved}
      onShowResolvedChange={comments.setShowResolved}
      onClose={() => comments.setListOpen(false)}
      groupOf={comments.nameOf}
      missingIds={comments.missingIds}
      notFinished={comments.notFinished}
      onResume={(id) => {
        const kept = comments.notFinished.find((u) => u.id === id);
        if (kept) comments.resume(kept);
      }}
      onDiscard={comments.discard}
      footer={<CommentSendButton {...send} />}
      agentOf={agentOf}
      pictureUrl={(id) => api.commentPictureUrl(scope.scopeId, scope.scopeKind, id)}
    />
  );
}
