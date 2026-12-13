import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_MOTION } from "@/components/chat/motion/motionTokens";
import { CHAT_COMPOSER_PLACEHOLDER } from "@/components/chat/composerCopy";
import { startCollapse } from "./promotionCollapse";

function draftRoot(): HTMLElement {
  const root = document.createElement("div");
  root.className = "draft-composer";
  root.innerHTML =
    '<div class="draft-composer__body"><div class="draft-composer__stage-inner">' +
    '<img class="draft-composer__logo"><h2 class="draft-composer__caption">New agent</h2>' +
    '<div class="draft-composer__box"><div class="draft-composer__rows"><div class="draft-row">Project</div></div>' +
    '<div class="draft-composer__composer"><div class="chat-composer__shell"><div class="chat-skill-editor"><div class="chat-skill-editor__content" contenteditable="true">hi</div></div><div class="chat-composer__toolbar">toolbar</div></div></div></div>' +
    '<div class="draft-composer__hint">hint</div></div><div class="draft-quote-line">q</div></div>';
  document.body.appendChild(root);
  return root;
}

type Call = {
  el: HTMLElement;
  frames: Keyframe[];
  opts: KeyframeAnimationOptions;
  anim: { cancel: ReturnType<typeof vi.fn>; reverse: ReturnType<typeof vi.fn>; startTime: number | null };
};

function recordAnimate(): Call[] {
  const calls: Call[] = [];
  (HTMLElement.prototype as unknown as { animate: unknown }).animate = function (
    this: HTMLElement,
    frames: Keyframe[],
    opts: KeyframeAnimationOptions,
  ) {
    const anim = { finished: Promise.resolve(), cancel: vi.fn(), reverse: vi.fn(), startTime: null as number | null };
    calls.push({ el: this, frames, opts, anim });
    return anim;
  };
  return calls;
}

afterEach(() => {
  delete (HTMLElement.prototype as unknown as { animate?: unknown }).animate;
  delete (document as unknown as { timeline?: unknown }).timeline;
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

describe("startCollapse", () => {
  it("returns null without a composer shell to keep", () => {
    recordAnimate();
    const root = document.createElement("div");
    root.innerHTML = '<div class="draft-composer__stage-inner"><div class="draft-composer__box"></div></div>';
    expect(startCollapse(root)).toBeNull();
  });

  it("keeps the card's look; only the composer grows over the card's gutters, pinned; nothing collapses here", () => {
    const calls = recordAnimate();
    Object.defineProperty(document, "timeline", { value: { currentTime: 123 }, configurable: true });
    const root = draftRoot();
    const shell = root.querySelector<HTMLElement>(".chat-composer__shell")!;
    // The shell sits 200px lower before phase 1 than at its end (a large value, to see the pin's sign).
    vi.spyOn(shell, "getBoundingClientRect")
      .mockReturnValueOnce({ top: 500 } as DOMRect)
      .mockReturnValueOnce({ top: 300 } as DOMRect);
    const c = startCollapse(root);
    expect(c).not.toBeNull();
    const by = (sel: string) => calls.find((k) => k.el.matches(sel))!;
    // M3: the rows collapse together with the move (View Transition band), never before it.
    for (const sel of [".draft-composer__logo", ".draft-composer__caption", ".draft-composer__rows"]) {
      expect(calls.some((k) => k.el.matches(sel)), sel).toBe(false);
    }
    // Faded: the quote line and the typed prompt. The composer's chrome (toolbar, shortcut bar) stays visible.
    for (const sel of [".draft-quote-line", ".chat-skill-editor__content"]) expect(by(sel).frames[1]).toEqual({ opacity: 0 });
    for (const sel of [".draft-composer__hint", ".chat-composer__toolbar"]) expect(calls.some((k) => k.el.matches(sel))).toBe(false);
    // The chat composer's placeholder takes the prompt's place, where the editor renders its placeholder.
    const ghost = root.querySelector<HTMLElement>(".chat-skill-editor > .chat-skill-editor__placeholder[data-vs-placeholder]")!;
    expect(ghost.textContent).toBe(CHAT_COMPOSER_PLACEHOLDER);
    expect(by("[data-vs-placeholder]").frames).toEqual([{ opacity: 0 }, { opacity: 1 }]);
    // Owner: the card keeps its background and border until it collapses (in the move). Only its bottom corners
    // (under the composer) take the shell's radius; no background, border or opacity is animated on it.
    const boxFrames = by(".draft-composer__box").frames;
    expect(Object.keys(boxFrames[1]!).sort()).toEqual(["borderBottomLeftRadius", "borderBottomRightRadius"]);
    expect(calls.filter((k) => k.el.matches(".draft-composer__box"))).toHaveLength(1);
    // The composer grows over the side and bottom gutters (and the card's border there); the gutter above stays.
    const inset = by(".draft-composer__composer").frames[1]!;
    expect(inset).toMatchObject({ paddingLeft: "0px", paddingRight: "0px", paddingBottom: "0px" });
    expect(inset).not.toHaveProperty("paddingTop");
    expect(inset.marginLeft).toMatch(/^-/);
    // The pin is `top` on a relative stage (main thread, the same frames as the heights), never a compositor translate.
    expect(by(".draft-composer__stage-inner").frames).toEqual([{ top: "0px" }, { top: "200px" }]);
    expect(root.querySelector<HTMLElement>(".draft-composer__stage-inner")!.style.position).toBe("relative");
    // One curve and one start time for all of them, so the pin cancels the reflow at every frame; they stay settled.
    for (const k of calls) expect(k.opts).toMatchObject({ duration: DEFAULT_MOTION.durCollapse, easing: DEFAULT_MOTION.easeMove, fill: "forwards" });
    const starts = new Set(calls.map((k) => k.anim.startTime));
    expect(starts.size).toBe(1);
    expect([...starts][0]).toBe(123);
    // The shell itself never animates, and the measuring pass left no end-state styles behind.
    expect(calls.some((k) => k.el === shell)).toBe(false);
    expect(root.querySelector<HTMLElement>(".draft-composer__box")!.style.backgroundColor).toBe("");
    expect(root.querySelector<HTMLElement>(".draft-composer__rows")!.getAttribute("style")).toBeNull();
    // Its disabled (submitting) controls must not look dimmed next to the chat composer's (motion.css).
    expect(root.hasAttribute("data-vs-promoting")).toBe(true);
    // The pin's offset must not make the body grow a scrollbar (it would narrow the shell, M2).
    expect(root.querySelector<HTMLElement>(".draft-composer__body")!.style.overflowY).toBe("hidden");
  });

  it("restore plays everything back, then removes the held inline styles", async () => {
    const calls = recordAnimate();
    const root = draftRoot();
    const c = startCollapse(root)!;
    c.restore();
    c.restore(); // idempotent
    for (const k of calls) expect(k.anim.reverse).toHaveBeenCalledTimes(1);
    await Promise.resolve();
    await Promise.resolve();
    for (const k of calls) expect(k.anim.cancel).toHaveBeenCalled();
    expect(root.querySelector<HTMLElement>(".draft-composer__stage-inner")!.style.position).toBe("");
    expect(root.querySelector("[data-vs-placeholder]")).toBeNull();
    expect(root.hasAttribute("data-vs-promoting")).toBe(false);
    expect(root.querySelector<HTMLElement>(".draft-composer__body")!.style.overflowY).toBe("");
  });
});
