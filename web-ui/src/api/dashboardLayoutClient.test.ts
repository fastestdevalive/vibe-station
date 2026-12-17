import { describe, expect, it, vi } from "vitest";
import { ApiError } from "./errors";
import { createDashboardLayoutClient } from "./dashboardLayoutClient";

const JSON_HEADERS = { "Content-Type": "application/json" };
const DOC = {
  expandedWorktrees: ["wt-1"],
  hiddenDirectAgentProjects: [],
  revision: 2,
  updatedAt: "2026-01-01T00:00:00.000Z",
  clientId: "c1",
};

function setup(response: () => Response | Promise<Response>) {
  const apiFetch = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(async () => response());
  return { apiFetch, client: createDashboardLayoutClient({ baseUrl: () => "/api", apiFetch }) };
}

async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (e) {
    return e;
  }
  throw new Error("expected a rejection");
}

describe("dashboardLayoutClient", () => {
  it("get_returns_the_doc", async () => {
    const { client, apiFetch } = setup(() => new Response(JSON.stringify(DOC), { status: 200, headers: JSON_HEADERS }));
    await expect(client.getDashboardLayout()).resolves.toEqual(DOC);
    expect(apiFetch.mock.calls[0]![0]).toBe("/api/dashboard-layout");
  });

  it("get_html_200_is_null", async () => {
    const { client } = setup(
      () => new Response("<html></html>", { status: 200, headers: { "Content-Type": "text/html" } }),
    );
    await expect(client.getDashboardLayout()).resolves.toBeNull();
  });

  it.each([404, 405, 400])("get_%i_is_null", async (status) => {
    const { client } = setup(() => new Response("nope", { status }));
    await expect(client.getDashboardLayout()).resolves.toBeNull();
  });

  it("get_500_throws", async () => {
    const { client } = setup(() => new Response("boom", { status: 500 }));
    const err = await rejectionOf(client.getDashboardLayout());
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(500);
  });

  it("put_sends_body_and_failure_carries_code", async () => {
    const ok = setup(() => new Response(JSON.stringify(DOC), { status: 200, headers: JSON_HEADERS }));
    await expect(ok.client.putDashboardLayout({ expandWorktrees: ["wt-1"] }, "c1")).resolves.toEqual(DOC);
    expect(ok.apiFetch.mock.calls[0]![1]).toEqual({
      method: "PUT",
      headers: JSON_HEADERS,
      body: JSON.stringify({ expandWorktrees: ["wt-1"], clientId: "c1" }),
    });

    const bad = setup(
      () => new Response(JSON.stringify({ code: "conflicting_ids", message: "conflict" }), { status: 400, headers: JSON_HEADERS }),
    );
    const err = (await rejectionOf(
      bad.client.putDashboardLayout({ expandWorktrees: ["wt-1"], collapseWorktrees: ["wt-1"] }, "c1"),
    )) as ApiError;
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(400);
    expect(err.code).toBe("conflicting_ids");
  });
});
