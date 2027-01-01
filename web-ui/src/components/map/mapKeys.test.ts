/* The map's keys act only while focus is in the map canvas. */
import { renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { stopToward, useMapKeys } from "./useMapKeys";

const at = (x: number, y: number) => ({ x, y, w: 40, h: 40 });
const nodes = { a: at(0, 0), b: at(200, 10), c: at(40, 120) };

function setup() {
  document.body.innerHTML = `
    <div id="cv" tabindex="0">
      <button class="map-stop" data-agent="a">A</button><button class="map-stop" data-agent="b">B</button>
      <input id="field" /><div role="menu"><button id="item">x</button></div><div role="dialog"><button id="ok">ok</button></div>
    </div>
    <div id="pane" tabindex="0"></div>`;
  const cv = document.getElementById("cv")!;
  const controls = { zoomIn: vi.fn(), zoomOut: vi.fn(), glideTo: vi.fn(), getCamera: () => ({ x: 100, y: 100, z: 1, home: false }) };
  const calls = { onFind: vi.fn(), onFit: vi.fn(), ...controls };
  renderHook(() =>
    useMapKeys({ current: cv }, { layout: { nodes }, viewport: { w: 800, h: 600 }, controls, onFind: calls.onFind, onFit: calls.onFit }),
  );
  const press = (on: Element, key: string, extra: KeyboardEventInit = {}) =>
    on.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...extra }));
  const el = (id: string) => document.getElementById(id)!;
  return { cv, calls, press, el };
}

afterEach(() => {
  document.body.innerHTML = "";
});

describe("map keys", () => {
  it("act with focus in the canvas", () => {
    const { cv, calls, press } = setup();
    for (const key of ["/", "f", "+", "-"]) press(cv, key);
    for (const f of [calls.onFind, calls.onFit, calls.zoomIn, calls.zoomOut]) expect(f).toHaveBeenCalledTimes(1);
  });

  it("are ignored outside the canvas, in a field, a menu or a dialog, and with a modifier", () => {
    const { cv, calls, press, el } = setup();
    for (const target of [el("pane"), document.body, el("field"), el("item"), el("ok")]) {
      for (const key of ["/", "f", "+", "-", "ArrowRight"]) expect(press(target, key)).toBe(true);
    }
    press(cv, "f", { metaKey: true });
    for (const f of [calls.onFind, calls.onFit, calls.zoomIn, calls.zoomOut]) expect(f).not.toHaveBeenCalled();
  });

  it("move between agents with the arrows, and Escape steps back to the canvas", () => {
    const { cv, press } = setup();
    const a = cv.querySelector<HTMLElement>('[data-agent="a"]')!;
    a.focus();
    press(a, "ArrowRight");
    expect(document.activeElement?.getAttribute("data-agent")).toBe("b");
    press(document.activeElement!, "Escape");
    expect(document.activeElement).toBe(cv);
    expect(stopToward(nodes, nodes.a, [0, 1])).toBe("c");
    expect(stopToward(nodes, nodes.a, [-1, 0])).toBeNull();
  });
});
