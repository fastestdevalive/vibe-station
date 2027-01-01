import { afterEach, describe, expect, it, vi } from "vitest";
import { flightTiming, standInFrame } from "./fly";
import { ownOpacity } from "./opacity";
import { createScene, paintScene, stepScene } from "./scene";
import { readTabSources, readTile } from "./sources";

const rect = (left: number, width: number) =>
  ({ left, top: 0, right: left + width, bottom: 20, width, height: 20, x: left, y: 0 }) as DOMRect;
const el = (html: string) => {
  const host = document.createElement("div");
  host.innerHTML = html;
  document.body.append(host);
  return host;
};
afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

describe("what a flight reads and draws", () => {
  it("measures a row's words, not its wide cell, and narrows the name to the tile's label", () => {
    const root = el(
      `<div class="main-stack__tabs"><div data-agent-row="a"><span class="acard__name" data-agent-name>fix</span></div></div>`,
    );
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue(rect(0, 600));
    vi.spyOn(document, "createRange").mockReturnValue({
      selectNodeContents: () => {},
      getBoundingClientRect: () => rect(10, 300),
    } as unknown as Range);
    const [source] = readTabSources(root, rect(0, 600));
    expect(source!.name).toMatchObject({ x: 160, w: 300 });

    const dest = { x: 0, y: 0, w: 38, h: 38, z: 1, label: 120 };
    expect(standInFrame(source!, dest, 0).name.maxWidth).toBe(300);
    expect(standInFrame(source!, dest, 1).name.maxWidth).toBe(120);
  });

  it("reads a pane from its host, not from the split around it", () => {
    const root = el(
      `<div class="main-stack__tabs"><div class="base-group" data-pane-key="agent:a"></div><div data-pane-host data-pane-key="agent:a"></div></div>`,
    );
    const groups = root.querySelectorAll<HTMLElement>("[data-pane-key]");
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue(rect(0, 600));
    groups[0]!.getBoundingClientRect = () => rect(0, 600);
    groups[1]!.getBoundingClientRect = () => rect(10, 500);
    expect(readTabSources(root, rect(0, 600))).toMatchObject([{ id: "a", rect: { x: 10, w: 500 } }]);
  });

  it("takes a round or waiting tile's shape and border", () => {
    const stop = el(`<div class="map-stop is-chat is-need"><span class="map-stop__tile"></span></div>`).firstElementChild!;
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue(rect(0, 38));
    const dest = readTile(stop as HTMLElement, rect(0, 600))!;
    const src = { kind: "tab" as const, rect: { x: 0, y: 0, w: 80, h: 30 }, icon: rect0(), name: rect0() };
    expect(standInFrame(src, dest, 1).box).toMatchObject({ radius: 19, need: true });
    expect(standInFrame(src, dest, 0.3).box.need).toBe(false);
  });

  it("staggers tabs widely and rows closely", () => {
    expect(flightTiming("tab", 40, 1).wait).toBe(90 + 260);
    expect(flightTiming("row", 40, 1).wait).toBe(90 + 130);
    expect(flightTiming("tab", 40, 0).wait).toBe(40 + 180);
    expect(flightTiming("row", 40, 0).wait).toBe(40 + 110);
  });

  it("draws each main from the branch flown to, and ends every item at its own brightness", () => {
    const root = el(`<div class="map-layer"><div class="map-cv">
      <svg>
        <g><path class="map-main" data-main="main:p1" data-from="0" data-to="1000"></path><rect class="map-older"></rect></g>
        <g><path class="map-main" data-main="main:p2" data-from="0" data-to="1000"></path></g>
        <g><g class="map-track" data-place-of="w1" data-main="main:p1" data-x="250" data-y="900"></g></g>
        <g><g class="map-track" data-place-of="w2" data-base="w1" data-main="main:p1" data-x="600" data-y="900"></g></g>
      </svg>
      <div class="map-stop" data-agent="a" data-place-of="w2" style="left: 700px"></div>
      <div class="map-stop is-finished" data-agent="done" data-place-of="w1"></div>
    </div></div>`);
    // jsdom applies no stylesheet of the app's: the one resting rule this needs.
    const style = document.head.appendChild(document.createElement("style"));
    style.textContent = ".map-stop.is-finished { opacity: 0.6; }";
    const scene = createScene(1);
    paintScene(root, scene, new Set(["a"]), 0);
    // Stacked: the fork of the branch underneath, on that branch's own main (not the nearer one by height).
    expect(scene.origins.get("main:p1")).toBe(250);
    expect(scene.origins.get("main:p2")).toBe(1000);
    expect(scene.items.get("branch:w2")!.onWait).toBeLessThanOrEqual(90);

    // Most of the way: the old end still waits for the line to reach it.
    scene.items.get("main:main:p1")!.spring.k = 0.85;
    paintScene(root, scene, new Set(["a"]), 0);
    expect(root.querySelector<SVGElement>(".map-older")!.style.opacity).toBe("0");

    const fin = root.querySelector<HTMLElement>('[data-agent="done"]')!;
    scene.items.get("stop:done")!.spring.k = 0.5;
    paintScene(root, scene, new Set(["a"]), 0);
    expect(Number(fin.style.opacity)).toBeCloseTo(0.45);
    expect(ownOpacity(el(`<div class="map-label is-dimmed"></div>`).firstElementChild as HTMLElement)).toBe(1);
    stepScene(scene, 0, 0);
    style.remove();
  });
});

function rect0() {
  return { x: 0, y: 0, w: 14, h: 14 };
}
