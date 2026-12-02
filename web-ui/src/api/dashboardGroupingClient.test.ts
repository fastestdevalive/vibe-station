import { describe, expect, it, vi } from "vitest";
import { ApiError } from "./errors";
import { createDashboardGroupingClient } from "./dashboardGroupingClient";

const JSON_HEADERS = { "Content-Type": "application/json" };
const DOC = { grouping: "worktrees", revision: 2, updatedAt: "2026-01-01T00:00:00.000Z", clientId: "c1" };

function setup(response: () => Response | Promise<Response>) {
  const apiFetch = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(async () => response());
  return { apiFetch, client: createDashboardGroupingClient({ baseUrl: () => "/api", apiFetch }) };
}

async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (e) {
    return e;
  }
  throw new Error("expected a rejection");
}

describe("dashboardGroupingClient", () => {
  it("get_returns_the_doc", async () => {
    const { client, apiFetch } = setup(() => new Response(JSON.stringify(DOC), { status: 200, headers: JSON_HEADERS }));
    await expect(client.getDashboardGrouping()).resolves.toEqual(DOC);
    expect(apiFetch.mock.calls[0]![0]).toBe("/api/dashboard-grouping");
  });

  it("get_html_200_is_null", async () => {
    const { client } = setup(
      () => new Response("<html></html>", { status: 200, headers: { "Content-Type": "text/html" } }),
    );
    await expect(client.getDashboardGrouping()).resolves.toBeNull();
  });

  it.each([404, 405, 400])("get_%i_is_null", async (status) => {
    const { client } = setup(() => new Response("nope", { status }));
    await expect(client.getDashboardGrouping()).resolves.toBeNull();
  });

  it("get_500_throws", async () => {
    const { client } = setup(() => new Response("boom", { status: 500 }));
    const err = await rejectionOf(client.getDashboardGrouping());
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(500);
  });

  it("get_network_failure_throws", async () => {
    const { client } = setup(() => Promise.reject(new TypeError("offline")));
    await expect(client.getDashboardGrouping()).rejects.toThrow("offline");
  });

  it("put_sends_body_and_failure_carries_code", async () => {
    const ok = setup(() => new Response(JSON.stringify(DOC), { status: 200, headers: JSON_HEADERS }));
    await expect(ok.client.putDashboardGrouping("worktrees", "c1")).resolves.toEqual(DOC);
    expect(ok.apiFetch.mock.calls[0]![1]).toEqual({
      method: "PUT",
      headers: JSON_HEADERS,
      body: JSON.stringify({ grouping: "worktrees", clientId: "c1" }),
    });

    const bad = setup(
      () => new Response(JSON.stringify({ error: "bad_grouping", message: "unknown grouping" }), { status: 400, headers: JSON_HEADERS }),
    );
    const err = (await rejectionOf(bad.client.putDashboardGrouping("agents", "c1"))) as ApiError;
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(400);
    expect(err.code).toBe("bad_grouping");
  });
});
