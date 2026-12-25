/** One cell's comment surface: its frozen frame, the kit's layer over its screen and the box beside it. */
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from "react";
import type { Device } from "@/api/types";
import type { ApiInstance } from "@/api";
import { ReviewApiError } from "@/api/errors";
import {
  CommentBox,
  CommentLayer,
  commentErrorText,
  describeTarget,
  useSurfaceBox,
  useSurfaceComments,
  type CommentScope,
  type NewComment,
  type SurfaceHit,
} from "@/components/comments/surface";
import { hasScreen } from "@/lib/devices/format";
import { showToast } from "@/lib/toast";
import { setFrozen, useDeviceUiStore } from "@/store/deviceUiStore";
import { openDevice } from "./actions";
import { useAgentOf } from "./agent";
import { createDeviceSurface } from "./commentSurface";
import { keptFrames, type CellComments, type DeviceComments } from "./deviceComments";
import type { DeviceScreenHandle } from "./DeviceScreen";

/** The screen has settled this long after input or a change of app or screen. */
const SETTLE_MS = 700;
/** Else emulators and simulators are read this often; phones, where a read is slow, not at all. */
const FALLBACK_MS = 15_000;
/** Where there is nowhere to comment (a Vibe): an empty scope loads and holds nothing. */
const NO_SCOPE: CommentScope = { scopeKind: "worktree", scopeId: "" };
/** The daemon refuses the picture itself: the comment matters more, so it is saved without. */
const BAD_PICTURE = ["invalid_picture", "picture_too_large", "unknown_picture"];

export function useCellComments(
  api: ApiInstance,
  device: Device,
  screen: RefObject<DeviceScreenHandle | null>,
  comments: DeviceComments,
) {
  const { scope } = comments;
  const latest = useRef(device);
  latest.current = device;
  const [surface] = useState(() =>
    createDeviceSurface({
      deviceId: device.id,
      device: () => latest.current,
      ui: (opts) => api.deviceUi(device.id, opts),
      onFrozen: (on) => setFrozen(device.id, on),
      screen: () => screen.current?.element() ?? null,
      snapshot: async () => (await screen.current?.snapshot()) ?? null,
    }),
  );
  const [, setTick] = useState(0);
  useEffect(() => surface.subscribe(() => setTick((n) => n + 1)), [surface]);
  const frame = useSyncExternalStore(surface.subscribe, surface.frame);
  // Unfreezing also drops a `show` or `freeze` that is still reading.
  useEffect(
    () => () => {
      surface.unfreeze?.();
      setFrozen(device.id, false);
    },
    [surface, device.id],
  );
  // The kit's surface entry has no "is the daemon reachable".
  const [online, setOnline] = useState(() => (api.getConnectionState?.() ?? "online") === "online");
  useEffect(() => api.subscribeConnection?.((state) => setOnline(state === "online")), [api]);

  /** The scope of the open new box, fixed when it opened. */
  const boxScope = useRef<CommentScope | null>(null);
  const { box, startNew, resume, setText, openThread, close, abandon, freeze, release } = useSurfaceBox(surface, {
    onAbandon: (b) => {
      const taken = surface.frame() ?? surface.last();
      if (!b.target || !b.text.trim()) return;
      if (taken) keptFrames.set(b.threadId, taken);
      sc.unfinished.keep(b);
      const { scopeKind, scopeId } = boxScope.current ?? used;
      showToast("Your comment is kept in the list.", {
        action: {
          label: "Back to it",
          run: () => {
            // The tab may be gone by now, and in a Space its checkout with it.
            openDevice(device.id);
            useDeviceUiStore.setState({ resumeId: b.threadId, askedScope: { scopeKind, scopeId } });
          },
        },
      });
    },
  });
  // A new comment stays with the checkout it was started in.
  const used = (box?.kind === "new" && boxScope.current) || scope || NO_SCOPE;
  const sc = useSurfaceComments(api, used, "device", device.id);
  const threads = sc.threads;
  const open = box?.kind === "thread" ? threads.find((t) => t.id === box.threadId) : undefined;
  // The list marks these "not on this screen"; only the cell can tell.
  const showing = hasScreen(device) || !!frame;
  const missing = threads.filter((t) => !showing || !surface.rectOf(t)).map((t) => t.id).join("\n");
  useEffect(
    () =>
      comments.hold(device.id, {
        threads,
        actions: sc.actions,
        unfinished: sc.unfinished,
        missing: missing ? missing.split("\n") : [],
      }),
    [device.id, threads, sc.actions, sc.unfinished, missing],
  );
  useEffect(() => {
    if (!sc.error) return;
    showToast(sc.error);
    sc.clearError();
  }, [sc.error]);

  /** Back to the live picture: closes the box, keeping what was typed. */
  const toLive = () => {
    abandon();
    surface.unfreeze?.();
  };
  const closeBox = () => {
    close();
    surface.unfreeze?.();
  };
  // The open thread can be deleted from its own box.
  useEffect(() => {
    if (box?.kind === "thread" && !open) closeBox();
  }, [box, open]);

  const controller = useRef<CellComments | null>(null);
  controller.current = {
    open: (thread) => {
      openThread(thread.id);
      void surface.show(thread, (id) => api.commentPictureUrl(used.scopeId, used.scopeKind, id));
    },
    resume: (kept) => {
      toLive();
      boxScope.current = scope;
      // Without its frame (the app was reloaded) there is no picture: nothing is frozen instead.
      surface.keep(keptFrames.get(kept.threadId) ?? "none");
      keptFrames.delete(kept.threadId);
      sc.unfinished.discard(kept.threadId);
      resume(kept);
    },
    abandon: toLive,
  };
  useEffect(
    () =>
      comments.register(device.id, {
        open: (t) => controller.current!.open(t),
        resume: (k) => controller.current!.resume(k),
        abandon: () => controller.current!.abandon(),
      }),
    [device.id],
  );

  // A comment row in the chat asked for one of this device's, or "Back to it" for an unfinished one.
  useEffect(() => {
    if (!sc.wantedThread) return;
    sc.clearWantedThread();
    comments.select(sc.wantedThread);
  }, [sc.wantedThread]);
  const resumeId = useDeviceUiStore((s) => s.resumeId);
  useEffect(() => {
    const kept = sc.unfinished.items.find((u) => u.threadId === resumeId);
    if (!kept) return;
    useDeviceUiStore.setState({ resumeId: null });
    comments.resume(kept);
  }, [resumeId, sc.unfinished]);

  // What the tab needs to know of the box, for the list and for "one box in the tab".
  const openId = open?.id;
  const writing = box?.kind === "new";
  useEffect(() => {
    if (openId) comments.setOpen({ deviceId: device.id, threadId: openId });
    else comments.setOpen((cur) => (cur?.deviceId === device.id ? null : cur));
    if (writing) {
      comments.others(device.id);
      comments.setWriting(device.id);
    } else comments.setWriting((cur) => (cur === device.id ? null : cur));
  }, [openId, writing, device.id]);

  // A turned screen is another layout: a half-written comment goes to "Not finished".
  const turnedTo = useRef(device.rotation);
  useEffect(() => {
    if (turnedTo.current === device.rotation) return;
    turnedTo.current = device.rotation;
    if (writing) toLive();
  }, [device.rotation]);

  // The tree places pins and the outline; it is read while either is on show.
  const marked = threads.some((t) => !t.resolvedAt && t.target.kind === "device" && t.target.element);
  const wanted = !!scope && device.status === "live" && !frame && (comments.active || marked);
  const reading = useRef(wanted);
  reading.current = wanted;
  const settle = useRef<number | undefined>(undefined);
  const readSoon = () => {
    window.clearTimeout(settle.current);
    settle.current = window.setTimeout(() => {
      if (reading.current && !document.hidden) void surface.refresh();
    }, SETTLE_MS);
  };
  useEffect(() => () => window.clearTimeout(settle.current), []);
  useEffect(() => {
    if (!wanted) return;
    void surface.refresh();
    if (device.kind === "phone") return;
    const timer = window.setInterval(() => {
      if (!document.hidden && !surface.noInfo()) void surface.refresh();
    }, FALLBACK_MS);
    return () => window.clearInterval(timer);
  }, [wanted, comments.active, surface, device.kind]);
  const shownScreen = `${device.app}\n${device.screen}\n${device.rotation}`;
  const readScreen = useRef(shownScreen);
  useEffect(() => {
    if (readScreen.current === shownScreen) return;
    readScreen.current = shownScreen;
    readSoon();
  }, [shownScreen]);

  useEffect(() => {
    const el = screen.current?.element();
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => surface.changed());
    ro.observe(el);
    return () => ro.disconnect();
  }, [surface, device.status, !!frame]);

  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const add = async (text: string) => {
    if (box?.kind !== "new" || !box.target || !boxScope.current || saving) return;
    setSaving(true);
    setSaveError(null);
    const openedBy = surface.openedBy;
    const comment: NewComment = {
      id: box.threadId,
      target: box.target,
      text,
      picture: box.picture?.size ? box.picture : null,
      ...(openedBy ? { openedBy } : {}),
    };
    try {
      await sc.create(comment).catch((e: unknown) => {
        if (!(e instanceof ReviewApiError && BAD_PICTURE.includes(e.code ?? ""))) throw e;
        return sc.create({ ...comment, picture: null });
      });
      keptFrames.delete(comment.id);
      closeBox();
    } catch (e) {
      setSaveError(commentErrorText(e));
    } finally {
      setSaving(false);
    }
  };

  /** A press on a saved frame goes back to live; the pick is made again there. */
  const refused = useRef(false);
  const pickStart = () => {
    if (surface.frame()?.saved) {
      refused.current = true;
      toLive();
      showToast("Back to live. Pick it again.");
      return;
    }
    if (box?.kind !== "new") boxScope.current = scope;
    return freeze();
  };

  const agentOf = useAgentOf();

  let layer: ReactNode = null;
  let boxNode: ReactNode = null;
  if (scope) {
    layer = (
      <CommentLayer
        surface={surface}
        threads={threads}
        active={comments.active}
        onActiveChange={comments.toggle}
        openThreadId={openId}
        pending={box?.kind === "new" ? { pick: box.pick, target: box.target, number: sc.nextNumber } : null}
        showResolved={comments.showResolved}
        onPick={(pick) => {
          if (refused.current) {
            refused.current = false;
            return;
          }
          setSaveError(null);
          boxScope.current ??= scope;
          startNew(pick);
        }}
        onPickStart={pickStart}
        onPickCancel={() => {
          refused.current = false;
          release();
        }}
        onOpenThread={(id) => {
          const thread = threads.find((t) => t.id === id);
          if (thread) comments.select(thread);
        }}
        onScrollBy={(dx, dy, at) => {
          if (!surface.frame()) screen.current?.scroll(dx, dy, at);
        }}
      />
    );
    if (box?.kind === "new") {
      const el = box.target?.kind === "device" ? box.target.element : undefined;
      const label = box.target ? describeTarget(box.target) : { name: "Comment" };
      // The kit's place: `File.kt:NN` for an element with a source line, else the device's name.
      const place = el?.file && surface.outdated() ? `${label.place} · may be out of date` : (label.place ?? device.name);
      // Up / down in the box, as Alt+Up / Alt+Down while picking.
      const hit = box.pick?.hit;
      const parent = hit ? surface.step(hit, "parent") : null;
      const child = hit ? surface.step(hit, "child") : null;
      const repick = (to: SurfaceHit | null) => {
        if (!to) return;
        setSaveError(null);
        startNew({ rect: to.rect, hit: to });
      };
      const nesting =
        parent || child
          ? {
              onParent: () => repick(parent),
              onChild: () => repick(child),
              atOutermost: !parent,
              atInnermost: !child,
            }
          : undefined;
      boxNode = (
        <CommentBox
          key={box.id}
          mode="write"
          anchor={box.target ? surface.rectOf({ target: box.target }) : (box.pick?.rect ?? null)}
          number={sc.nextNumber}
          label={{ ...label, place }}
          initialText={box.text}
          {...(nesting ? { nesting } : {})}
          busy={!box.target || saving}
          offline={!online}
          // A resumed comment whose frame is gone has no picture either.
          warning={box.error ?? saveError ?? (box.noPicture || (!box.pick && !box.picture) ? "No screenshot" : undefined)}
          onTextChange={setText}
          onSubmit={(t) => void add(t)}
          onCancel={closeBox}
        />
      );
    } else if (open) {
      boxNode = (
        <CommentBox
          key={open.id}
          mode="thread"
          anchor={surface.rectOf(open)}
          thread={open}
          actions={sc.actions}
          missing={!surface.rectOf(open)}
          agentOf={agentOf}
          pictureUrl={(id) => api.commentPictureUrl(used.scopeId, used.scopeKind, id)}
          onClose={closeBox}
        />
      );
    }
  }

  return {
    frame,
    onInput: readSoon,
    /** For the strip above the screen. */
    strip: { frame, mode: comments.active, noInfo: surface.noInfo(), writing, onLive: toLive },
    layer,
    box: boxNode,
  };
}
