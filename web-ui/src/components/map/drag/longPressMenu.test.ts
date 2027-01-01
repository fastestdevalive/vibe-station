import { act, fireEvent, render } from "@testing-library/react";
import { createElement, createRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApiInstance } from "@/api";
import type { CameraControls } from "../camera/useCamera";
import { ReparentDrag } from "./useReparentDrag";

afterEach(() => void vi.useRealTimers());

describe("Space held", () => {
  it("leaves the drag to the pan: no change of lead starts on the agent under the pointer", () => {
    const cv = document.createElement("div");
    cv.className = "map-cv is-space";
    cv.innerHTML = '<button class="map-stop" data-agent="a"></button>';
    document.body.append(cv);
    const cvRef = { current: cv };
    const view = render(
      createElement(ReparentDrag, { api: {} as ApiInstance, cvRef, controls: {} as CameraControls, narrow: false, onMenu: vi.fn() }),
    );
    const mouse = { pointerType: "mouse", pointerId: 1, button: 0, clientX: 10, clientY: 10 };

    fireEvent.pointerDown(cv.firstElementChild!, mouse);
    fireEvent.pointerMove(window, { ...mouse, clientX: 90, clientY: 90 });
    expect(cv.classList.contains("is-linking")).toBe(false);
    view.unmount();
    cv.remove();
  });
});

describe("long press on a phone", () => {
  it("keeps the menu open when the finger lifts: its click reaches nothing", () => {
    vi.useFakeTimers();
    const cv = document.createElement("div");
    cv.innerHTML = '<button class="map-stop" data-agent="a"></button>';
    const backdrop = document.createElement("div");
    document.body.append(cv, backdrop);
    const closes = vi.fn();
    backdrop.addEventListener("click", closes);
    const onMenu = vi.fn();
    const cvRef = createRef<HTMLDivElement>() as { current: HTMLDivElement };
    cvRef.current = cv as HTMLDivElement;
    const view = render(
      createElement(ReparentDrag, { api: {} as ApiInstance, cvRef, controls: {} as CameraControls, narrow: true, onMenu }),
    );
    const finger = { pointerType: "touch", pointerId: 7, button: 0, clientX: 10, clientY: 10 };

    fireEvent.pointerDown(cv.firstElementChild!, finger);
    act(() => void vi.advanceTimersByTime(900));
    expect(onMenu).toHaveBeenCalledWith(expect.objectContaining({ agentId: "a" }));
    fireEvent.pointerUp(backdrop, finger);
    fireEvent.click(backdrop);
    expect(closes).not.toHaveBeenCalled();

    // A later tap works as ever.
    act(() => void vi.advanceTimersByTime(100));
    fireEvent.click(backdrop);
    expect(closes).toHaveBeenCalledTimes(1);
    view.unmount();
    cv.remove();
    backdrop.remove();
  });
});
