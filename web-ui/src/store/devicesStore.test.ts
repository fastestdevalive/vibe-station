import { describe, expect, it } from "vitest";
import type { ApiInstance } from "@/api";
import type { Device } from "@/api/types";
import { applyDevice, bindDevices, useDevicesStore } from "./devicesStore";

const device = (status: Device["status"]) => ({ id: "avd:a", name: "A", status }) as Device;
const list = (status: Device["status"]) => ({ machine: "m", devices: [device(status)], notices: [], recording: [] });

describe("applyDevice", () => {
  it("drops an answer that a newer list from the socket has overtaken", async () => {
    let changed: (e: unknown) => void = () => {};
    const api = {
      on: (type: string, handler: (e: unknown) => void) => {
        if (type === "devices:changed") changed = handler;
        return () => {};
      },
      listDevices: async () => list("booting"),
    } as unknown as ApiInstance;
    bindDevices(api);
    await Promise.resolve();
    const status = () => useDevicesStore.getState().list?.devices[0]?.status;

    await applyDevice(async () => {
      changed({ type: "devices:changed", list: list("stopped") });
      return device("booting");
    });
    expect(status()).toBe("stopped");

    await applyDevice(async () => device("live"));
    expect(status()).toBe("live");
  });
});
