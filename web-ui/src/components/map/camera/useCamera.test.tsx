import { act, render } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useMapViewStore } from "@/store/mapViewStore";
import { useCamera, type CameraControls } from "./useCamera";

let controls: CameraControls;
function Map({ className }: { className: string }) {
  const cvRef = useRef<HTMLDivElement>(null);
  const worldRef = useRef<HTMLDivElement>(null);
  controls = useCamera({
    mapKey: "project:p",
    box: { x0: 0, y0: 0, x1: 100, y1: 100 },
    viewport: { w: 800, h: 600 },
    narrow: false,
    scopeKind: "project",
    cvRef,
    worldRef,
  });
  return (
    <div ref={cvRef}>
      <div ref={worldRef} data-testid="world" className={className} />
    </div>
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  useMapViewStore.setState({ cameraByMap: {} });
});

describe("the map's camera", () => {
  it("keeps the zoomed-out look when React rewrites the world's classes", () => {
    const view = render(<Map className="map-world" />);
    act(() => controls.jumpTo(0, 0, 0.5));
    view.rerender(<Map className="map-world has-focus" />);
    expect(view.getByTestId("world").dataset.zoom).toBe("mid far");
  });

  it("comes back where it was going when the map is left mid-glide", () => {
    vi.stubGlobal("requestAnimationFrame", () => 1);
    vi.stubGlobal("cancelAnimationFrame", () => {});
    const view = render(<Map className="map-world" />);
    act(() => controls.glideTo(300, 200, 1));
    view.unmount();
    expect(useMapViewStore.getState().cameraByMap["project:p"]).toMatchObject({ x: 300, y: 200, z: 1 });
  });
});
