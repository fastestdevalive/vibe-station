import { afterEach, describe, expect, it } from "vitest";
import { asLocalhost, isThisMachine, setOwnAddresses } from "./thisMachine";

describe("this machine's addresses", () => {
  afterEach(() => setOwnAddresses([]));

  it("counts its own network address as localhost, and no other host", () => {
    setOwnAddresses(["192.168.1.20"]);
    expect(asLocalhost(new URL("http://192.168.1.20:5173/a?b=1")).href).toBe("http://localhost:5173/a?b=1");
    for (const foreign of ["http://192.168.1.21:5173/", "http://my-mac.local:5173/"]) {
      expect(isThisMachine(new URL(foreign).hostname)).toBe(false);
      expect(asLocalhost(new URL(foreign)).href).toBe(foreign);
    }
  });
});
