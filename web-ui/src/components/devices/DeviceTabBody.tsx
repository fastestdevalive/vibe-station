/** A device tab (and, full screen, the phone surface): one bar over one device, or over a group of them side by side. */
import { useEffect, useRef, useState } from "react";
import { useListToggle } from "@/components/comments/list/useListToggle";
import { openCount } from "@/components/comments/surface";
import type { ApiInstance } from "@/api";
import type { Device, DevicePoint } from "@/api/types";
import type { BaseRef, CheckoutRef, DeviceTab } from "@/lib/baseLayout";
import { hasScreen, screenRatio } from "@/lib/devices/format";
import { useDevices } from "@/store/devicesStore";
import { selectDevice, useDeviceUiStore } from "@/store/deviceUiStore";
import { DeviceBar } from "./DeviceBar";
import { DeviceCell } from "./DeviceCell";
import { DeviceCellHeader } from "./DeviceCellHeader";
import { useDeviceComments } from "./deviceComments";
import type { DeviceScreenHandle } from "./DeviceScreen";
import { removeFromGroup } from "./groupActions";
import { useMirror } from "./useMirror";
import "@/styles/devices.css";

/** A group whose cells would be narrower than this shows one device at a time. */
const MIN_CELL_PX = 150;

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
  /** This tab is the one keys go to (C, ⇧⌘C). */
  focused?: boolean;
}) {
  const list = useDevices(api);
  const handles = useRef(new Map<string, DeviceScreenHandle>());
  const cells = useRef<HTMLDivElement>(null);
  const split = useRef<HTMLDivElement>(null);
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
  // The count button opens the list at the first of this tab's devices that has comments.
  const onDevice = (id: string) => comments.threads.filter((t) => t.key === id);
  const commented =
    devices.find((d) => onDevice(d.id).some((t) => !t.resolvedAt)) ?? devices.find((d) => onDevice(d.id).length > 0);
  const count = useListToggle(comments.scope?.scopeId ?? "", commented ? onDevice(commented.id) : [], comments.notFinished);
  const checkout: CheckoutRef | null =
    base?.kind === "project" || base?.kind === "worktree" ? { kind: base.kind, id: base.id } : null;

  useEffect(() => {
    const el = cells.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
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
                listOpen: count.listOpen,
                onListOpenChange: count.setListOpen,
                disabled: !devices.some((d) => hasScreen(d) || frozen[d.id]),
                shortcut: focused,
                // Keys typed into a device screen are preventDefault-ed there, so they never toggle.
                bareKey: true,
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
        </div>
      </div>
    </div>
  );
}
