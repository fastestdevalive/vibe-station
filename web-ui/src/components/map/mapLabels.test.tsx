import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { createMockApi } from "@/api/mock";
import type { Project, Session, Vibe } from "@/api/types";
import { PaneOutletProvider } from "@/components/layout/paneOutlets";
import { useServerStore } from "@/hooks/useServerStore";
import { useVibesStore } from "@/store/vibesStore";
import { LINE_ART } from "@/components/vibes/vibeLines";
import { MapView } from "./MapView";
import { vibeColorCss } from "./model/vibeColor";

const BOT = Object.keys(LINE_ART)[0]!;
const now = "2026-01-01T00:00:00.000Z";
const project = { id: "p1", name: "p1", path: "/p", prefix: "p", isGit: true, defaultBranch: "main", createdAt: now } as Project;
const agent = (id: string, over: Partial<Session> = {}) =>
  ({ id, name: id, type: "agent", cli: "claude", projectId: "p1", worktreeId: null, dir: "", state: "idle", createdAt: now, ...over }) as Session;

describe("agent labels on the map", () => {
  it("draws the name alone for a finished agent, and marks the ground each name stands on", () => {
    useServerStore.getState().replaceAll({
      projects: [project],
      worktrees: [],
      sessions: [agent("Upgrade dependencies", { state: "done" }), agent("In the folder", { dir: "docs" })],
    });
    render(
      <PaneOutletProvider>
        <MapView api={createMockApi()} base={{ kind: "project", id: "p1", dir: "" }} isMobile={false} />
      </PaneOutletProvider>,
    );
    const direct = screen.getByTestId("map-agent-Upgrade dependencies");
    expect(direct).toHaveAccessibleName("Upgrade dependencies, done, on main");
    expect(direct.querySelector(".map-stop__nm")!.textContent).toBe("Upgrade dependencies");
    expect(direct).toHaveClass("on-plate");
    expect(direct).not.toHaveClass("in-folder");
    expect(screen.getByTestId("map-agent-In the folder")).toHaveClass("in-folder");
  });

  it("gives a Vibe's box its avatar and line colour", () => {
    useServerStore.getState().replaceAll({
      projects: [project],
      worktrees: [],
      sessions: [agent("lead"), agent("helper", { projectId: "vibes", vibeId: "v1", parentSessionId: "lead" })],
    });
    useVibesStore.setState({ vibes: [{ id: "v1", name: "Research", icon: BOT, createdAt: now } as Vibe] });
    render(
      <PaneOutletProvider>
        <MapView api={createMockApi()} base={{ kind: "project", id: "p1", dir: "" }} isMobile={false} />
      </PaneOutletProvider>,
    );
    const box = screen.getByText("Research").closest(".map-outb")!;
    expect(box.querySelector(".vibe-avatar--bot")).not.toBeNull();
    const stroke = [...document.querySelectorAll(".map-track path")].map((p) => p.getAttribute("stroke"));
    expect(stroke).toContain(vibeColorCss(BOT));
    expect(vibeColorCss(BOT)).toMatch(/^var\(--vibe-line-/);
  });
});
