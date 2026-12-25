import { afterEach, describe, expect, it, vi } from "vitest";
import { installFrameFocusGuard, onPageFrameFocus } from "./frameFocus";

afterEach(() => {
  document.body.innerHTML = "";
});

describe("onPageFrameFocus", () => {
  it("reports the active page frame on window blur and on that frame's own vst:focus only", () => {
    const [a, b] = [document.createElement("iframe"), document.createElement("iframe")];
    for (const f of [a, b]) {
      f.setAttribute("data-page-frame", "");
      document.body.appendChild(f);
    }
    const cb = vi.fn();
    const off = onPageFrameFocus(cb);
    const say = (source: Window | null) =>
      window.dispatchEvent(new MessageEvent("message", { data: { type: "vst:focus", docId: "d" }, source }));

    say(a.contentWindow);
    expect(cb).not.toHaveBeenCalled();
    b.focus();
    say(a.contentWindow);
    expect(cb).not.toHaveBeenCalled();
    say(b.contentWindow);
    say(b.contentWindow);
    window.dispatchEvent(new Event("blur"));
    a.focus();
    say(a.contentWindow);
    expect(cb.mock.calls).toEqual([
      [b, "message"],
      [b, "blur"],
      [a, "message"],
    ]);
    off();
  });
});

describe("installFrameFocusGuard", () => {
  it("moves a script's focus on a page frame to the frame's host", () => {
    const host = document.createElement("div");
    host.setAttribute("data-page-frame-host", "");
    host.tabIndex = -1;
    const frame = document.createElement("iframe");
    frame.setAttribute("data-page-frame", "");
    host.appendChild(frame);
    document.body.appendChild(host);
    const off = installFrameFocusGuard();
    frame.focus();
    expect(document.activeElement).toBe(host);
    off();
  });
});
