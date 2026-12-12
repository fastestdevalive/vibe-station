import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_MOTION } from "@/components/chat/motion/motionTokens";
import { __resetSendForTests, hasArmedSend } from "@/components/chat/motion/sendRise";
import {
  __resetPromotionForTests,
  armPromotion,
  disarmPromotion,
  navigateWithPromotion,
  bandCss,
  translateOf,
  PROMOTE_CLASS,
  promoteWithTransition,
  usePromotionHold,
} from "./promotionTransition";
import { useWorkspaceStore } from "@/hooks/useStore";

type Doc = { startViewTransition?: unknown };
const doc = document as unknown as Doc;

/** A draft as DraftComposer renders it: header, card with rows, the composer shell, the hint. */
function draftRoot(): HTMLElement {
  const root = document.createElement("div");
  root.className = "draft-composer";
  root.innerHTML =
    '<div class="draft-composer__stage-inner">' +
    '<img class="draft-composer__logo"><h2 class="draft-composer__caption">New agent</h2>' +
    '<div class="draft-composer__box"><div class="draft-composer__rows"><div class="draft-row">Project</div></div>' +
    '<div class="draft-composer__composer"><div class="chat-composer"><div class="chat-composer__shell">' +
    '<div contenteditable="true">hi</div></div></div></div></div>' +
    '<div class="draft-composer__hint">hint</div></div>';
  document.body.appendChild(root);
  return root;
}

/** WAAPI is absent in jsdom: a recording stub. */
/** `finish()` settles every animation's `finished` (by default they never finish on their own). */
function stubAnimate(): ReturnType<typeof vi.fn> & { finish: () => void } {
  const resolvers: (() => void)[] = [];
  const animate = vi.fn(() => {
    const finished = new Promise<void>((r) => resolvers.push(r));
    return { finished, cancel: vi.fn(), reverse: vi.fn() } as unknown as Animation;
  });
  (HTMLElement.prototype as unknown as { animate: unknown }).animate = animate;
  return Object.assign(animate, { finish: () => resolvers.splice(0).forEach((r) => r()) });
}

function stubVT(): { update: () => Promise<void>; start: ReturnType<typeof vi.fn> } {
  const box: { cb: (() => Promise<void> | void) | null } = { cb: null };
  const start = vi.fn((cb: () => Promise<void>) => {
    box.cb = cb;
    return { finished: new Promise<void>(() => {}), ready: Promise.resolve() };
  });
  doc.startViewTransition = start;
  return { update: async () => void (await box.cb!()), start };
}

afterEach(() => {
  delete doc.startViewTransition;
  delete (HTMLElement.prototype as unknown as { animate?: unknown }).animate;
  document.body.innerHTML = "";
  document.head.querySelectorAll("style[data-vs-band]").forEach((e) => e.remove());
  document.documentElement.classList.remove("vs-promote");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  __resetPromotionForTests();
  __resetSendForTests();
});

describe("promoteWithTransition", () => {
  it("navigates synchronously when View Transitions are unsupported", () => {
    const navigate = vi.fn();
    promoteWithTransition({ navigate, sessionId: "s1", rich: true, draftRoot: draftRoot() });
    expect(navigate).toHaveBeenCalledTimes(1);
  });

  it("navigates synchronously for a Terminal agent even with View Transitions", () => {
    const { start } = stubVT();
    const navigate = vi.fn();
    promoteWithTransition({ navigate, sessionId: "s1", rich: false, draftRoot: draftRoot() });
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(start).not.toHaveBeenCalled();
  });

  it("names the composer (shell + shortcut bar), the card above it and the band above that; the message is not part of it", async () => {
    const root = draftRoot();
    let namesAtStart: string[] = [];
    const vt = stubVT();
    vt.start.mockImplementation((cb: () => Promise<void>) => {
      namesAtStart = [...root.querySelectorAll<HTMLElement>("*")]
        .filter((e) => e.style.viewTransitionName)
        .map((e) => `${e.className}=${e.style.viewTransitionName}`);
      vt.update = async () => void (await cb());
      return { finished: new Promise<void>(() => {}), ready: Promise.resolve() };
    });
    // rAF never runs inside a real update callback (rendering is paused); the wait must not depend on it.
    vi.spyOn(window, "requestAnimationFrame").mockImplementation(() => 1);
    const navigate = vi.fn();
    promoteWithTransition({ navigate, sessionId: "s1", rich: true, draftRoot: root });
    expect(navigate).not.toHaveBeenCalled();
    expect(namesAtStart).toEqual([
      "draft-composer__stage-inner=vs-composer-band",
      "draft-composer__box=vs-composer-card",
      "chat-composer__shell=vs-composer",
      "draft-composer__hint=vs-composer-hint",
    ]);
    // The first message rises in place through MessageList (an armed own send).
    expect(hasArmedSend("s1")).toBe(true);

    const pane = document.createElement("div");
    pane.className = "chat-pane";
    pane.dataset.sessionId = "s1";
    pane.innerHTML = '<div class="chat-bubble chat-bubble--user">hi</div><div class="chat-composer__shell"></div>';
    navigate.mockImplementation(() => document.body.appendChild(pane));
    await vt.update();
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(root.querySelector<HTMLElement>(".chat-composer__shell")!.style.viewTransitionName).toBe("");
    expect(pane.querySelector<HTMLElement>(".chat-composer__shell")!.style.viewTransitionName).toBe("vs-composer");
    expect(pane.querySelector<HTMLElement>(".chat-bubble--user")!.style.viewTransitionName).toBe("");
  });

  it("moves the composer WITH its chrome: shell and shortcut bar are named on both sides, nothing is hidden", async () => {
    const root = draftRoot();
    const hint = document.createElement("div");
    hint.className = "chat-composer__hint draft-composer__hint";
    root.querySelector(".draft-composer__stage-inner")!.appendChild(hint);
    const vt = stubVT();
    let namesAtStart: string[] = [];
    vt.start.mockImplementation((cb: () => Promise<void>) => {
      namesAtStart = [...root.querySelectorAll<HTMLElement>("*")].filter((e) => e.style.viewTransitionName).map((e) => e.style.viewTransitionName);
      vt.update = async () => void (await cb());
      return { finished: new Promise<void>(() => {}), ready: Promise.resolve() };
    });
    const pane = document.createElement("div");
    pane.className = "chat-pane";
    pane.dataset.sessionId = "s1";
    pane.innerHTML =
      '<div class="chat-composer"><div class="chat-composer__shell"><div class="ed">editor</div></div><div class="chat-composer__hint">hint</div></div>';
    promoteWithTransition({ navigate: () => document.body.appendChild(pane), sessionId: "s1", rich: true, draftRoot: root });
    expect(namesAtStart).toEqual(["vs-composer-band", "vs-composer-card", "vs-composer", "vs-composer-hint"]);
    await vt.update();
    expect(pane.querySelector<HTMLElement>(".chat-composer__shell")!.style.viewTransitionName).toBe("vs-composer");
    expect(pane.querySelector<HTMLElement>(".chat-composer__hint")!.style.viewTransitionName).toBe("vs-composer-hint");
    // The landed composer's own chrome is never hidden for the capture.
    expect(pane.querySelector("[data-vs-landing]")).toBeNull();
    expect(document.documentElement.classList.contains("vs-move")).toBe(false);
  });

  it("still navigates if startViewTransition throws", () => {
    doc.startViewTransition = () => {
      throw new Error("nope");
    };
    const navigate = vi.fn();
    promoteWithTransition({ navigate, sessionId: "s1", rich: true, draftRoot: draftRoot() });
    expect(navigate).toHaveBeenCalledTimes(1);
  });

  it("falls back to the one on-screen draft when the caller's ref went stale (a remount)", () => {
    const live = draftRoot();
    const stale = document.createElement("div"); // never attached
    const { start } = stubVT();
    promoteWithTransition({ navigate: vi.fn(), sessionId: "s1", rich: true, draftRoot: stale });
    expect(start).toHaveBeenCalledTimes(1);
    expect(live.querySelector<HTMLElement>(".chat-composer__shell")!.style.viewTransitionName).toBe("vs-composer");
  });
});

describe("the card (M3: it keeps its look and collapses INTO the composer during the move)", () => {
  const stage = { left: 320, top: 338, width: 744, bottom: 573 };
  const card = { left: 320, top: 404, width: 744, bottom: 545 };
  const oldShell = { left: 320, top: 465, width: 744, bottom: 545 };
  const newShell = { left: 320, top: 754, width: 744, bottom: 834 };

  it("bandCss: the card's bottom edge is the composer's top edge at both ends and its height goes to 0", () => {
    const css = bandCss(stage, card, oldShell, newShell);
    expect(css).toContain("@keyframes vs-card-move{from{transform:translate(320px,404px);width:744px;height:61px}");
    expect(css).toContain("to{transform:translate(320px,754px);width:744px;height:0px}}");
    // Bottom = top + height = the composer's top, old and new: on the shared curve it is at every frame.
    expect(404 + 61).toBe(oldShell.top);
    // Constant width: the snapshot is never scaled.
    expect(css).not.toMatch(/vs-card-move[^}]*width:(?!744px)/);
    expect(css).toContain("::view-transition-group(vs-composer-card){animation-name:vs-card-move}");
  });

  it("bandCss: the logo/caption band rides on the card's top edge at its own height", () => {
    const css = bandCss(stage, card, oldShell, newShell);
    expect(css).toContain("@keyframes vs-band-move{from{transform:translate(320px,338px);width:744px;height:66px}");
    expect(css).toContain("to{transform:translate(320px,688px);width:744px;height:66px}}");
    expect(688 + 66).toBe(newShell.top);
  });

  it("bandCss follows the composer's own x move (fluid columns)", () => {
    const css = bandCss({ ...stage, left: 8 }, { ...card, left: 8 }, { ...oldShell, left: 8 }, { ...newShell, left: 10 });
    expect(css).toContain("to{transform:translate(10px,754px)");
  });

  it("bandCss gives the card group the card's backdrop blur, clipped to its top corners", () => {
    expect(bandCss(stage, card, oldShell, newShell, { backdropFilter: "blur(14px)", radius: "12px" })).toContain(
      "::view-transition-group(vs-composer-card){backdrop-filter:blur(14px);border-radius:12px 12px 0 0}",
    );
    expect(bandCss(stage, card, oldShell, newShell, { backdropFilter: "none", radius: "12px" })).not.toContain("backdrop-filter");
  });

  it("injects the band keyframes inside the update callback and removes them when the transition ends", async () => {
    const root = draftRoot();
    let finish!: () => void;
    const vt = stubVT();
    vt.start.mockImplementation((cb: () => Promise<void>) => {
      vt.update = async () => void (await cb());
      return { finished: new Promise<void>((r) => (finish = r)), ready: Promise.resolve() };
    });
    const pane = document.createElement("div");
    pane.className = "chat-pane";
    pane.dataset.sessionId = "s1";
    pane.innerHTML = '<div class="chat-composer"><div class="chat-composer__shell"></div></div>';
    const navigate = vi.fn(() => document.body.appendChild(pane));
    promoteWithTransition({ navigate, sessionId: "s1", rich: true, draftRoot: root });
    // Nothing waits for anything at navigation: the transition starts with the navigation.
    expect(vt.start).toHaveBeenCalledTimes(1);
    expect(document.querySelector("style[data-vs-band]")).toBeNull();
    await vt.update();
    expect(document.querySelector("style[data-vs-band]")!.textContent).toContain("@keyframes vs-card-move");
    finish();
    await new Promise((r) => setTimeout(r, 0));
    expect(document.querySelector("style[data-vs-band]")).toBeNull();
    expect(root.querySelector<HTMLElement>(".draft-composer__stage-inner")!.style.viewTransitionName).toBe("");
  });

  it("reduced motion: an instant swap, no transition at all (a page cross-fade would blend the two composers)", () => {
    vi.stubGlobal("matchMedia", (q: string) => ({ matches: q.includes("reduce"), media: q }) as unknown as MediaQueryList);
    const { start } = stubVT();
    const navigate = vi.fn();
    promoteWithTransition({ navigate, sessionId: "s1", rich: true, draftRoot: draftRoot() });
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(start).not.toHaveBeenCalled();
    // The first message still fades in (M7: opacity only).
    expect(hasArmedSend("s1")).toBe(true);
    expect(document.documentElement.classList.contains(PROMOTE_CLASS)).toBe(false);
  });

  it("scopes the no-cross-fade rules to the transition: the class is on <html> until it finishes", async () => {
    let finish!: () => void;
    const vt = stubVT();
    vt.start.mockImplementation((cb: () => Promise<void>) => {
      vt.update = async () => void (await cb());
      return { finished: new Promise<void>((r) => (finish = r)), ready: Promise.resolve() };
    });
    promoteWithTransition({ navigate: vi.fn(), sessionId: "s1", rich: true, draftRoot: draftRoot() });
    expect(document.documentElement.classList.contains(PROMOTE_CLASS)).toBe(true);
    await vt.update();
    expect(document.documentElement.classList.contains(PROMOTE_CLASS)).toBe(true);
    finish();
    await new Promise((r) => setTimeout(r, 0));
    expect(document.documentElement.classList.contains(PROMOTE_CLASS)).toBe(false);
  });

});

describe("armPromotion (phase 1: the collapse)", () => {
  it("starts the collapse at Start press when the transition will run", () => {
    stubVT();
    const animate = stubAnimate();
    armPromotion(true, draftRoot());
    expect(animate).toHaveBeenCalled();
  });

  it("does not collapse without View Transitions, for a Terminal agent, or under reduced motion", () => {
    const animate = stubAnimate();
    armPromotion(true, draftRoot()); // no VT
    stubVT();
    armPromotion(false, draftRoot()); // Terminal
    vi.stubGlobal("matchMedia", (q: string) => ({ matches: q.includes("reduce"), media: q }) as unknown as MediaQueryList);
    armPromotion(true, draftRoot()); // reduced motion
    expect(animate).not.toHaveBeenCalled();
  });

  it("navigation waits until the collapse has actually finished", async () => {
    const { start } = stubVT();
    const anim = stubAnimate();
    armPromotion(true, draftRoot());
    navigateWithPromotion("s1", vi.fn(), "redirect");
    await Promise.resolve();
    expect(start).not.toHaveBeenCalled();
    anim.finish();
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1));
  });

  it("the wait is bounded: the collapse's remaining time plus a small slack, even if it never reports finished", () => {
    vi.useFakeTimers();
    const { start } = stubVT();
    stubAnimate();
    armPromotion(true, draftRoot());
    navigateWithPromotion("s1", vi.fn(), "redirect");
    vi.advanceTimersByTime(DEFAULT_MOTION.durCollapse + 49);
    expect(start).not.toHaveBeenCalled();
    vi.advanceTimersByTime(2);
    expect(start).toHaveBeenCalledTimes(1);
  });

  it("a failed Start plays the collapse back", () => {
    stubVT();
    const anims: { reverse: ReturnType<typeof vi.fn> }[] = [];
    (HTMLElement.prototype as unknown as { animate: unknown }).animate = vi.fn(() => {
      const a = { finished: Promise.resolve(), cancel: vi.fn(), reverse: vi.fn() };
      anims.push(a);
      return a;
    });
    armPromotion(true, draftRoot());
    expect(anims.length).toBeGreaterThan(0);
    disarmPromotion();
    expect(anims.every((a) => a.reverse.mock.calls.length === 1)).toBe(true);
  });
});

describe("navigateWithPromotion", () => {
  it("unarmed: navigates plainly", () => {
    const { start } = stubVT();
    const navigate = vi.fn();
    navigateWithPromotion("s1", navigate);
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(start).not.toHaveBeenCalled();
  });

  it("armed: the first navigation plays the transition; another source in flight runs right after it, a repeat is dropped", async () => {
    draftRoot();
    const vt = stubVT();
    armPromotion(true, null);
    const order: string[] = [];
    const redirect = vi.fn(() => order.push("redirect"));
    const onStarted = vi.fn(() => order.push("started"));
    navigateWithPromotion("s1", redirect, "redirect"); // Workspace's stale-draft redirect fires first
    navigateWithPromotion("s1", redirect, "redirect"); // the effect re-runs before the update callback: dropped
    navigateWithPromotion("s1", onStarted, "started"); // the composer's onStarted: queued, never lost
    expect(order).toEqual([]);
    expect(vt.start).toHaveBeenCalledTimes(1);
    await vt.update();
    expect(order).toEqual(["redirect", "started"]);
    // Afterwards it is unarmed: a later call just navigates.
    navigateWithPromotion("s1", onStarted);
    expect(onStarted).toHaveBeenCalledTimes(2);
  });

  it("disarm after a failed Start leaves later navigations plain", () => {
    const { start } = stubVT();
    armPromotion(true, draftRoot());
    disarmPromotion();
    const navigate = vi.fn();
    navigateWithPromotion("s1", navigate);
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(start).not.toHaveBeenCalled();
  });
});

describe("usePromotionHold (tab drafts)", () => {
  it("holds the tab draft's view until the transition's update callback releases it", async () => {
    vi.useFakeTimers();
    const vt = stubVT();
    stubAnimate();
    const { result } = renderHook(() => usePromotionHold("d1"));
    expect(result.current).toBe(false);
    act(() => armPromotion(true, draftRoot(), "d1"));
    expect(result.current).toBe(true);
    act(() => navigateWithPromotion("d1", () => {}, "flip"));
    act(() => void vi.advanceTimersByTime(300)); // the collapse's remaining time (+ slack)
    expect(vt.start).toHaveBeenCalledTimes(1);
    expect(result.current).toBe(true);
    // The live pane is there once the slot switches, so the callback's wait ends at once.
    const pane = document.createElement("div");
    pane.className = "chat-pane";
    pane.dataset.sessionId = "d1";
    pane.innerHTML = '<div class="chat-composer__shell"></div>';
    document.body.appendChild(pane);
    await act(async () => {
      await vt.update();
    });
    expect(result.current).toBe(false);
  });

  it("is released when Start fails, and never held when nothing animates", () => {
    stubVT();
    stubAnimate();
    const { result } = renderHook(() => usePromotionHold("d1"));
    act(() => armPromotion(true, draftRoot(), "d1"));
    expect(result.current).toBe(true);
    act(() => disarmPromotion());
    expect(result.current).toBe(false);
    act(() => armPromotion(false, draftRoot(), "d1")); // Terminal agent: no transition, no hold
    expect(result.current).toBe(false);
  });
});

describe("no transition: the draft stays until the chat pane can render its composer", () => {
  afterEach(() => {
    useWorkspaceStore.setState({ sessionStates: {} });
    vi.useRealTimers();
  });

  it("waits (timers only, bounded) while the session is spawning, then navigates once", () => {
    vi.useFakeTimers();
    useWorkspaceStore.setState({ sessionStates: { s1: "not_started" } as never });
    const navigate = vi.fn();
    promoteWithTransition({ navigate, sessionId: "s1", rich: true, draftRoot: draftRoot() });
    expect(navigate).not.toHaveBeenCalled();
    vi.advanceTimersByTime(48);
    expect(navigate).not.toHaveBeenCalled();
    useWorkspaceStore.setState({ sessionStates: { s1: "working" } as never });
    vi.advanceTimersByTime(16);
    expect(navigate).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1000);
    expect(navigate).toHaveBeenCalledTimes(1);
  });

  it("never holds longer than its bound", () => {
    vi.useFakeTimers();
    useWorkspaceStore.setState({ sessionStates: { s1: "not_started" } as never });
    const navigate = vi.fn();
    promoteWithTransition({ navigate, sessionId: "s1", rich: true, draftRoot: draftRoot() });
    vi.advanceTimersByTime(400);
    expect(navigate).toHaveBeenCalledTimes(1);
  });

  it("a Rich Chat tab draft is held for that wait too (its slot would otherwise switch to \"Starting…\")", () => {
    armPromotion(true, draftRoot(), "s1");
    const { result } = renderHook(() => usePromotionHold("s1"));
    expect(result.current).toBe(true);
    act(() => disarmPromotion());
    expect(result.current).toBe(false);
  });
});

describe("the move starts on a settled frame", () => {
  it("holds the transition's animations at their first frame until two frames come close together", async () => {
    const pause = vi.fn();
    const play = vi.fn();
    const fake = { effect: { pseudoElement: "::view-transition-group(vs-composer)" }, pause, play };
    const other = { effect: { pseudoElement: null }, pause: vi.fn(), play: vi.fn() };
    Object.defineProperty(document, "getAnimations", { value: () => [fake, other], configurable: true });
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => (frames.push(cb), frames.length));
    const vt = stubVT();
    promoteWithTransition({ navigate: vi.fn(), sessionId: "s1", rich: true, draftRoot: draftRoot() });
    expect(vt.start).toHaveBeenCalled();
    await Promise.resolve();
    await Promise.resolve();
    expect(pause).toHaveBeenCalledTimes(1);
    expect(other.pause).not.toHaveBeenCalled();
    // A stalled frame (108ms after the previous one) does not start it; a settled one does.
    frames.shift()!(0);
    frames.shift()!(108);
    expect(play).not.toHaveBeenCalled();
    frames.shift()!(124);
    expect(play).toHaveBeenCalledTimes(1);
    delete (document as unknown as { getAnimations?: unknown }).getAnimations;
  });
});

describe("translateOf (card bottom re-anchored on the composer group's painted keyframes)", () => {
  it("reads the translation of computed transform keyframes", () => {
    expect(translateOf("matrix(1, 0, 0, 1, 12, 569)")).toEqual({ x: 12, y: 569 });
    expect(translateOf("matrix3d(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 4.5, 817, 0, 1)")).toEqual({ x: 4.5, y: 817 });
    expect(translateOf("none")).toEqual({ x: 0, y: 0 });
    expect(translateOf("translate(1px, 2px)")).toBeNull();
    expect(translateOf(undefined)).toBeNull();
  });
});
