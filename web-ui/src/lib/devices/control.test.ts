import { createMockDevices } from "@/api/mockDevices";
import { describe, expect, it, vi } from "vitest";

describe("mock device control", () => {
  it("lets only a press or nav key take over from an agent, swallowing the whole gesture", async () => {
    vi.useFakeTimers();
    const api = createMockDevices(() => {});
    const id = "avd:Pixel_9";
    const device = async () => (await api.listDevices()).devices.find((d) => d.id === id)!;
    api.__devices.drive(id, "sess-a");
    const socket = api.openDeviceSocket(id);

    socket.send({ type: "input", action: { type: "type", text: "x" } });
    expect((await device()).holder).toMatchObject({ by: "agent" });
    await expect(api.stopDevice(id)).rejects.toMatchObject({ code: "held" });

    socket.send({ type: "touch", phase: "down", x: 0.5, y: 0.5 });
    socket.send({ type: "touch", phase: "up", x: 0.5, y: 0.5 });
    expect((await device()).holder).toEqual({ by: "user", pausedSessionId: "sess-a" });
    // Swallowed: the list did not open the row that was under the finger.
    expect((await device()).screen).toBe("Trips");

    // A nav key takes over too, and is not pressed.
    await api.handBackDevice(id);
    socket.send({ type: "input", action: { type: "press", button: "home" } });
    expect((await device()).holder).toMatchObject({ by: "user" });
    expect((await device()).screen).toBe("Trips");

    await api.handBackDevice(id);
    expect((await device()).holder).toMatchObject({ by: "agent", sessionId: "sess-a", action: "resuming" });
    socket.close();
    await api.stopDevice(id, true);
    expect((await device()).holder).toBeUndefined();
    vi.useRealTimers();
  });
});
