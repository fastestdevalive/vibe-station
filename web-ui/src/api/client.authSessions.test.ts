import { describe, it, expect, vi } from "vitest";
import { createClientApi } from "./client";
import { ApiError } from "./errors";

vi.stubGlobal("window", {
  location: { origin: "http://localhost:3000" },
});

const revokeAnswering = (status: number) => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("{}", { status })));
  return createClientApi().revokeAuthSession("tok-1");
};

describe("revokeAuthSession", () => {
  it("rejects a revoke that was not saved, and accepts success or an already-gone session", async () => {
    await expect(revokeAnswering(500)).rejects.toBeInstanceOf(ApiError);
    await expect(revokeAnswering(200)).resolves.toBeUndefined();
    await expect(revokeAnswering(404)).resolves.toBeUndefined();
  });
});
