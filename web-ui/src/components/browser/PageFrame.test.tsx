import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { PAGE_FRAME_SANDBOX, PageFrame } from "./PageFrame";

const SRC = "http://127.0.0.1:7422/tok/report.html";
const ORIGIN = "http://127.0.0.1:7422";
const DOC = "doc-1";

function renderFrame(props: Partial<React.ComponentProps<typeof PageFrame>> = {}) {
  return render(<PageFrame src={SRC} title="report.html" {...props} />);
}

function frameEl(): HTMLIFrameElement {
  const frame = document.querySelector<HTMLIFrameElement>("iframe");
  if (!frame) throw new Error("no iframe");
  return frame;
}

function emit(data: unknown, opts: { origin?: string; source?: MessageEventSource | null } = {}) {
  const frame = frameEl();
  const source = "source" in opts ? opts.source : frame.contentWindow;
  act(() => {
    window.dispatchEvent(
      new MessageEvent("message", { data, origin: opts.origin ?? ORIGIN, source: source as MessageEventSource | null }),
    );
  });
}

describe("PageFrame", () => {
  it("uses the named-exception sandbox and refuses the UI's own origin", () => {
    expect(PAGE_FRAME_SANDBOX).toBe(
      "allow-scripts allow-same-origin allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-downloads",
    );
    const { container } = render(<PageFrame src={`${window.location.origin}/evil.html`} title="evil" />);
    expect(container.querySelector("iframe")).toBeNull();
    expect(screen.getByRole("alert")).toHaveTextContent("Refusing to frame the app origin.");
  });

  it("frames a listener page with that sandbox and no `allow` attribute", () => {
    renderFrame();
    expect(frameEl().getAttribute("sandbox")).toBe(PAGE_FRAME_SANDBOX);
    expect(frameEl().getAttribute("allow")).toBeNull();
  });
});

describe("PageFrame liveness", () => {
  const boot = { type: "vst:boot", docId: DOC };

  it("shows 'Still loading…' for a slow page and never gives up on one that boots", () => {
    vi.useFakeTimers();
    const onUnreachable = vi.fn();
    renderFrame({ onUnreachable });
    act(() => vi.advanceTimersByTime(6000));
    expect(screen.getByText("Still loading…")).toBeInTheDocument();
    emit(boot);
    act(() => vi.advanceTimersByTime(30_000));
    expect(screen.queryByText("Still loading…")).toBeNull();
    expect(onUnreachable).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it("asks a known page whether it is still there after a load with no new document", () => {
    vi.useFakeTimers();
    const onUnreachable = vi.fn();
    renderFrame({ onUnreachable });
    const post = vi.spyOn(frameEl().contentWindow!, "postMessage");
    emit(boot);
    fireEvent.load(frameEl());

    // A same-document Back in WebKit: `load` again, and the page answers.
    fireEvent.load(frameEl());
    expect(post).toHaveBeenCalledWith({ type: "vst:ping", docId: DOC }, ORIGIN);
    emit({ type: "vst:alive", docId: DOC });
    act(() => vi.advanceTimersByTime(30_000));
    expect(onUnreachable).not.toHaveBeenCalled();

    fireEvent.load(frameEl());
    act(() => vi.advanceTimersByTime(1000));
    expect(onUnreachable).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it("reports a load without boot, and recovers on a late boot", () => {
    vi.useFakeTimers();
    const onUnreachable = vi.fn();
    const onAlive = vi.fn();
    renderFrame({ onUnreachable, onAlive });
    fireEvent.load(frameEl());
    act(() => vi.advanceTimersByTime(1000));
    expect(onUnreachable).toHaveBeenCalledTimes(1);
    emit(boot);
    expect(onAlive).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });
});
