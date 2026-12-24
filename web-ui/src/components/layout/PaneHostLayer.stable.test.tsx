import { act, render } from "@testing-library/react";
import { StrictMode, useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { onFocusPane } from "@/lib/focusPane";
import { PaneOutlet, PaneOutletProvider } from "./paneOutlets";
import { PaneHostLayer, type PaneKey } from "./PaneHostLayer";

/**
 * A pane mounts once and keeps its DOM wherever its outlet goes. A remount closes and reopens the terminal's stream
 * (docs/agent-guide/workspace-layout.md "Terminal"), which is what this file guards.
 */

let mounts: string[] = [];
let unmounts: string[] = [];
let connectedAtMount: boolean[] = [];

function Pane({ paneKey }: { paneKey: PaneKey }) {
  useEffect(() => {
    mounts.push(paneKey);
    connectedAtMount.push(document.querySelector(`[data-testid="${paneKey}"]`)?.isConnected ?? false);
    return () => void unmounts.push(paneKey);
  }, [paneKey]);
  return (
    <div data-testid={paneKey}>
      <div data-testid={`${paneKey}-scroller`} />
      <input data-testid={`${paneKey}-input`} />
    </div>
  );
}

/** `left` / `right` are two places in different parents, like two splits. */
function App({ left, right, refocus = true }: { left?: PaneKey; right?: PaneKey; refocus?: boolean }) {
  return (
    <PaneOutletProvider>
      <section data-testid="left">{left ? <PaneOutlet paneKey={left} /> : null}</section>
      <section data-testid="right">
        <div>{right ? <PaneOutlet paneKey={right} /> : null}</div>
      </section>
      <PaneHostLayer
        paneKeys={["terminal:a", "agent:b"]}
        renderPane={(k) => <Pane paneKey={k} />}
        refocusOnShow={refocus}
      />
    </PaneOutletProvider>
  );
}

let focusCalls: string[] = [];
let off: () => void;
beforeEach(() => {
  mounts = [];
  unmounts = [];
  connectedAtMount = [];
  focusCalls = [];
  off = onFocusPane((k) => focusCalls.push(k));
});
afterEach(() => off());

/** `rerender` + the microtask that settles where the pane ended up. */
const settle = () => act(async () => {});

describe("PaneHostLayer stable host", () => {
  it("runs the mount effect once across outlet -> holder -> other outlet, keeping the same DOM", async () => {
    const { rerender, getByTestId, unmount } = render(<App left="terminal:a" />);
    const node = getByTestId("terminal:a");
    expect(getByTestId("left").contains(node)).toBe(true);

    rerender(<App />);
    expect(node.isConnected).toBe(true);
    expect(getByTestId("left").contains(node)).toBe(false);

    rerender(<App right="terminal:a" />);
    expect(getByTestId("right").contains(node)).toBe(true);

    rerender(<App left="terminal:a" />); // straight from one split to the other
    expect(getByTestId("left").contains(node)).toBe(true);

    expect(mounts).toEqual(["terminal:a"]);
    expect(unmounts).toEqual([]);
    expect(connectedAtMount).toEqual([true]);

    unmount();
    expect(unmounts).toEqual(["terminal:a"]);
    expect(node.isConnected).toBe(false);
  });

  it("swaps two panes through one outlet, as a tab switch does", async () => {
    const { rerender, getByTestId } = render(<App left="terminal:a" />);
    rerender(<App left="agent:b" />);
    rerender(<App left="terminal:a" />);
    await settle();
    expect(mounts).toEqual(["terminal:a", "agent:b"]);
    expect(unmounts).toEqual([]);
    expect(getByTestId("left").contains(getByTestId("terminal:a"))).toBe(true);
    expect(getByTestId("left").contains(getByTestId("agent:b"))).toBe(false);
  });

  it("asks a pane for focus when it is shown again, not on its first show", async () => {
    const { rerender } = render(<App left="terminal:a" />);
    await settle();
    rerender(<App left="agent:b" />);
    await settle();
    expect(focusCalls).toEqual([]);
    rerender(<App left="terminal:a" />);
    await settle();
    expect(focusCalls).toEqual(["terminal:a"]);
  });

  it("sends no focus request when the caller opts out (canvas tiles)", async () => {
    const { rerender } = render(<App left="terminal:a" refocus={false} />);
    await settle();
    rerender(<App refocus={false} />);
    await settle();
    rerender(<App left="terminal:a" refocus={false} />);
    await settle();
    expect(focusCalls).toEqual([]);
  });

  it("keeps scroll offsets and the caret when moved between outlets without moveBefore", () => {
    // jsdom has no layout: give elements a size so the host counts as laid out.
    const width = vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(100);
    const { rerender, getByTestId } = render(<App left="terminal:a" />);
    const scroller = getByTestId("terminal:a-scroller");
    const input = getByTestId("terminal:a-input");
    // Like a browser: taking the node out of the document zeroes its offset.
    let top = 0;
    let parentAtWrite: Element | null = null;
    const home = () => scroller.closest("section, .pane-holder--offscreen");
    Object.defineProperty(scroller, "scrollTop", {
      get: () => (home() === parentAtWrite ? top : 0),
      set: (v: number) => {
        top = v;
        parentAtWrite = home();
      },
    });
    scroller.scrollTop = 120;
    scroller.dispatchEvent(new Event("scroll"));
    input.focus();

    rerender(<App right="terminal:a" />);

    expect(home()).toBe(getByTestId("right"));
    expect(scroller.scrollTop).toBe(120);
    expect(document.activeElement).toBe(input);
    width.mockRestore();
  });

  it("places the pane under StrictMode's double effects", () => {
    const { getByTestId } = render(
      <StrictMode>
        <App left="terminal:a" />
      </StrictMode>,
    );
    expect(getByTestId("left").contains(getByTestId("terminal:a"))).toBe(true);
  });
});
