import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { popupUrl, toAppUrl, toListenerUrl } from "./nav";

const BRIDGE_JS = readFileSync(resolve(__dirname, "../../../../../rust/vst-browser/assets/bridge.js"), "utf8");

type Msg = Record<string, unknown>;
type BridgeGlobals = {
  __VST_DOC_ID__?: string;
  __VST_PARENT_ORIGINS__?: string[];
  __vstReceive?: (message: unknown) => void;
  VstBridge?: { postMessage?: (message: string) => void };
};
const w = window as unknown as BridgeGlobals;

// The bridge never disconnects its observer (it lives as long as the page), so the test does.
const observers: MutationObserver[] = [];
const RealObserver = window.MutationObserver;
window.MutationObserver = class extends RealObserver {
  constructor(callback: MutationCallback) {
    super(callback);
    observers.push(this);
  }
};
afterAll(() => observers.forEach((observer) => observer.disconnect()));

function runBridge(docId: string): void {
  // Each run stands for a new document: the start-once marker does not carry over.
  delete (window as unknown as { __VST_BRIDGE__?: unknown }).__VST_BRIDGE__;
  w.__VST_DOC_ID__ = docId;
  new Function(BRIDGE_JS)();
}

describe("injected bridge commands (native transport)", () => {
  const posted: Msg[] = [];
  let receive: (message: unknown) => void;
  let seq = 0;
  const send = (msg: Msg) => receive({ docId: "doc-native", ...msg });
  const mine = (type: string) => posted.filter((p) => p.docId === "doc-native" && p.type === type);

  async function run(command: Msg): Promise<{ ok: boolean; data: Record<string, unknown> }> {
    const requestId = `r${++seq}`;
    send({ type: "vst:cmd", requestId, command });
    return vi.waitFor(() => {
      const match = mine("vst:cmd-result").find((p) => p.requestId === requestId);
      if (!match) throw new Error("no cmd-result yet");
      return match as unknown as { ok: boolean; data: Record<string, unknown> };
    });
  }

  beforeAll(() => {
    w.VstBridge = { postMessage: (message) => posted.push(JSON.parse(message) as Msg) };
    runBridge("doc-native");
    receive = w.__vstReceive!;
  });

  it("boots, and returns the current page URL for a bare url command", async () => {
    expect(mine("vst:boot")).toHaveLength(1);
    expect((await run({ type: "url" })).data.url).toBe(window.location.href);
  });

  it("presses a chord and scrolls by ref, distance or page", async () => {
    document.body.innerHTML = '<input id="box">';
    const input = document.getElementById("box") as HTMLInputElement;
    const scrollIntoView = vi.fn();
    const scrollBy = vi.fn();
    const pageScroll = vi.spyOn(window, "scrollBy").mockImplementation(() => undefined);
    Object.assign(input, { scrollIntoView, scrollBy });
    input.focus();
    let seen: KeyboardEvent | undefined;
    input.addEventListener("keydown", (e) => (seen = e));
    await run({ type: "press", key: "Control+K" });
    expect(seen).toMatchObject({ key: "k", ctrlKey: true });

    await run({ type: "snapshot" });
    await run({ type: "scroll", refId: "e1" });
    expect(scrollIntoView).toHaveBeenCalledWith(expect.objectContaining({ block: "center" }));
    await run({ type: "scroll", refId: "e1", dy: -50 });
    expect(scrollBy).toHaveBeenCalledWith(expect.objectContaining({ top: -50 }));
    await run({ type: "scroll", dy: -400 });
    expect(pageScroll).toHaveBeenCalledWith(expect.objectContaining({ top: -400 }));
  });

  it("separates table cells in the selected quote", async () => {
    document.body.innerHTML = "<table><tbody><tr><td>alpha</td><td>beta</td></tr></tbody></table>";
    const range = document.createRange();
    range.selectNodeContents(document.querySelector("tr")!);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
    await vi.waitFor(() => expect(mine("vst:selection").at(-1)?.quote).toBe("alpha beta"));
  });

  it("never prints a password in the snapshot", async () => {
    document.body.innerHTML = '<form id="f"><input type="password" value="hunter2"></form>';
    const { snapshot } = (await run({ type: "snapshot" })).data;
    expect(snapshot).toContain('value="[hidden]"');
    expect(snapshot).not.toContain("hunter2");
  });

  it("names what is at a point and reports a marked element that is gone", async () => {
    // jsdom has neither layout nor these.
    vi.stubGlobal("CSS", { escape: (v: string) => v });
    document.body.innerHTML = '<div><button aria-label="Export data">x</button></div>';
    const button = document.querySelector("button")!;
    button.getBoundingClientRect = () => new DOMRect(10, 10, 80, 20);
    document.elementFromPoint = () => button;
    const ask = async (request: Msg) => {
      const requestId = `p${++seq}`;
      send({ type: "vst:page", requestId, ...request });
      return vi.waitFor(() => {
        const reply = mine("vst:page-result").find((p) => p.requestId === requestId);
        if (!reply) throw new Error("no page-result yet");
        return reply.data as Msg;
      });
    };

    const { hit } = (await ask({ op: "hit", x: 20, y: 20 })) as { hit: { element: { name: string; selector: string } } };
    expect(hit.element.name).toBe("Export data");
    expect((await ask({ op: "locate", items: [{ selector: hit.element.selector }, { selector: "#gone" }] })).rects).toEqual([
      expect.objectContaining({ x: 10, width: 80 }),
      null,
    ]);
    vi.unstubAllGlobals();
  });

  it("reports push, replace and back", async () => {
    history.pushState({}, "", "/one");
    history.pushState({}, "", "/two");
    history.replaceState({}, "", "/three");
    send({ type: "vst:history", dir: "back" });
    await vi.waitFor(() => expect(mine("vst:nav").map((m) => m.kind)).toEqual(["push", "push", "replace", "pop"]));
    expect(mine("vst:nav").at(-1)?.path).toBe("/one");
  });
});

describe("injected bridge framed transport", () => {
  it("talks only to a listed parent, whatever the referrer says", () => {
    const parent = { postMessage: vi.fn() };
    vi.spyOn(window, "parent", "get").mockReturnValue(parent as unknown as Window);
    vi.spyOn(document, "referrer", "get").mockReturnValue(`${window.location.origin}/previous`);
    w.__VST_PARENT_ORIGINS__ = ["http://ui.test"];
    runBridge("doc-framed");

    const ready = parent.postMessage.mock.calls.filter(([m]) => (m as Msg).type === "vst:ready");
    expect(ready.map(([, origin]) => origin)).toEqual(["http://ui.test"]);

    const command = (origin: string, requestId: string) => {
      const event = new MessageEvent("message", {
        origin,
        data: { docId: "doc-framed", type: "vst:cmd", requestId, command: { type: "eval", js: "window.__hit = 1" } },
      });
      Object.defineProperty(event, "source", { value: parent });
      window.dispatchEvent(event);
    };
    command("http://evil.test", "r1");
    expect((window as unknown as { __hit?: number }).__hit).toBeUndefined();
    command("http://ui.test", "r2");
    expect((window as unknown as { __hit?: number }).__hit).toBe(1);
    vi.restoreAllMocks();
  });
});

describe("listener ↔ app URL mapping", () => {
  const listener = "http://127.0.0.1:4100";

  it("swaps the origin for dev targets and drops the token for reports", () => {
    expect(toAppUrl(`${listener}/a?b=1#c`, listener, "http://localhost:3000")).toBe("http://localhost:3000/a?b=1#c");
    expect(toAppUrl(`${listener}/tok/r.html#c`, listener, null)).toBe("/r.html#c");
  });

  it("keeps only links to the app's own origin in the frame", () => {
    const target = "http://localhost:3000";
    expect(toListenerUrl("http://127.0.0.1:3000/x", listener, target)).toBe(`${listener}/x`);
    expect(toListenerUrl("http://localhost:3001/x", listener, target)).toBeNull();
    expect(toListenerUrl("https://example.com/x", listener, target)).toBeNull();
  });
});

describe("new windows", () => {
  const LISTENER = "http://localhost:17000";
  it("asks the parent only for pages on this machine, under the app's own address", () => {
    expect(popupUrl(`${LISTENER}/a?b=1`, LISTENER, "http://localhost:3000")).toBe("http://localhost:3000/a?b=1");
    expect(popupUrl("http://127.0.0.1:4000/x", LISTENER, "http://localhost:3000")).toBe("http://127.0.0.1:4000/x");
    expect(popupUrl("https://example.com/", LISTENER, "http://localhost:3000")).toBeNull();
    // A report's own files have no app address.
    expect(popupUrl(`${LISTENER}/tok/r.html`, LISTENER, null)).toBeNull();
  });
});
