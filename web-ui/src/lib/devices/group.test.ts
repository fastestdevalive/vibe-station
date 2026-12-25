import { describe, expect, it } from "vitest";
import { addTab, deviceTab, isDeviceTab, normalize, visibleTabs, type BaseLayoutV1 } from "@/lib/baseLayout";
import { addDevices, addition, detachDevices, removeDevice, splitIntoTabs } from "@/lib/devices/group";

const layout = (...ids: string[]): BaseLayoutV1 =>
  ids.reduce((l, id) => addTab(deviceTab(id))(l), normalize({ version: 1, root: null, groups: {}, tabs: {} }, false));

const shown = (l: BaseLayoutV1) =>
  visibleTabs(l, Object.keys(l.groups)[0]!).flatMap((t) => (isDeviceTab(t) ? [[t.id, t.deviceIds]] : []));

describe("device groups", () => {
  it("adds devices, moving them out of their own tabs, up to four", () => {
    let l = addDevices("device:a", ["b"], "device:+g")(layout("a", "b", "c", "d", "e"));
    expect(shown(l)).toEqual([
      ["device:+g", ["a", "b"]],
      ["device:c", ["c"]],
      ["device:d", ["d"]],
      ["device:e", ["e"]],
    ]);
    l = addDevices("device:+g", ["c", "d"], "device:+unused")(l);
    const group = l.tabs["device:+g"];
    expect(isDeviceTab(group) && addition(group, ["e"]).full).toBe(true);
    expect(shown(addDevices("device:+g", ["e"], "device:+x")(l))).toEqual(shown(l));
  });

  it("turns back into single tabs when devices leave or are split", () => {
    const l = addDevices("device:a", ["b", "c"], "device:+g")(layout("a", "b", "c"));
    expect(shown(removeDevice("device:+g", "b")(l))).toEqual([["device:+g", ["a", "c"]]]);
    expect(shown(removeDevice("device:+g", "b")(removeDevice("device:+g", "c")(l)))).toEqual([["device:a", ["a"]]]);
    expect(shown(detachDevices(["a", "c"])(l))).toEqual([["device:b", ["b"]]]);
    expect(shown(splitIntoTabs("device:+g")(l)).map(([id]) => id)).toEqual(["device:a", "device:b", "device:c"]);
  });
});
