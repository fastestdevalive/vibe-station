import { createMockDevices } from "@/api/mockDevices";
import { screenRatio } from "@/lib/devices/format";
import { describe, expect, it } from "vitest";
import { addTab, contentPlacement, deviceTab, normalize, parseBaseLayout, visibleTabs, type BaseLayoutV1 } from "@/lib/baseLayout";

const empty: BaseLayoutV1 = { version: 1, root: null, groups: {}, tabs: {} };

describe("device tab", () => {
  it("is drawn, survives the stored round trip and opens beside the agent like other content", () => {
    const start = normalize(empty);
    const main = Object.keys(start.groups)[0]!;
    expect(contentPlacement(start, main).split).toBe(true);
    const next = addTab(deviceTab("avd:Pixel_9"), { groupId: main })(start);
    const read = parseBaseLayout(JSON.parse(JSON.stringify(next))).layout!;
    expect(visibleTabs(read, main).map((t) => t.id)).toContain("device:avd:Pixel_9");
    // A split that already holds a device takes the next one.
    expect(contentPlacement(read, main)).toEqual({ groupId: main, split: false });
  });
});

describe("mock devices", () => {
  it("send width and height upright, with the turn in `rotation`, like the daemon", async () => {
    const api = createMockDevices(() => {});
    api.__devices.patch("avd:Pixel_9", { rotation: 90 });
    const device = (await api.listDevices()).devices.find((d) => d.id === "avd:Pixel_9")!;
    expect([device.width, device.height]).toEqual([412, 915]);
    expect(screenRatio(device)).toEqual({ width: 915, height: 412 });
  });
});
