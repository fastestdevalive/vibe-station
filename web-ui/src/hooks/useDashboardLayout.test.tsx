import { renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { resetDashboardLayoutStore, seedDashboardLayoutStore } from "@/store/dashboardLayoutStore";
import { useDashboardLayout } from "./useDashboardLayout";

beforeEach(() => {
  resetDashboardLayoutStore();
});

describe("useDashboardLayout offline", () => {
  it("is true only when the store is offline", () => {
    seedDashboardLayoutStore({ hasDoc: true, layoutStatus: "ready", online: false });
    expect(renderHook(() => useDashboardLayout()).result.current.offline).toBe(true);
    seedDashboardLayoutStore({ online: true });
    const online = renderHook(() => useDashboardLayout()).result.current;
    expect(online.offline).toBe(false);
    expect(online.disabled).toBe(false);
  });

  it("an online fetch error is disabled but not offline", () => {
    seedDashboardLayoutStore({ hasDoc: true, layoutStatus: "error", online: true });
    const r = renderHook(() => useDashboardLayout()).result.current;
    expect(r.disabled).toBe(true);
    expect(r.offline).toBe(false);
  });
});
