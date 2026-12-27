import { expect, it, vi } from "vitest";
import { useDevicesStore } from "@/store/devicesStore";
import { jumpToTurn } from "./turnJump";

it("uncovers the chat: leaves browser fullscreen and closes the full-screen device", () => {
  const exit = vi.fn(async () => undefined);
  Object.defineProperty(document, "fullscreenElement", { configurable: true, value: document.body });
  Object.defineProperty(document, "exitFullscreen", { configurable: true, value: exit });
  useDevicesStore.getState().setSurface("avd:Pixel_9");

  jumpToTurn("sess-main", "turn-1", 1);

  expect(exit).toHaveBeenCalled();
  expect(useDevicesStore.getState().surfaceId).toBeNull();
  Reflect.deleteProperty(document, "fullscreenElement");
  Reflect.deleteProperty(document, "exitFullscreen");
});
