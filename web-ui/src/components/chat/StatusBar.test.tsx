import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { SessionMeta } from "@/api/types";
import { StatusBar, turnLabel } from "./StatusBar";

function meta(extra: Partial<SessionMeta> = {}): SessionMeta {
  return {
    sessionId: "s1",
    channel: "json",
    cli: "claude",
    turnState: "idle",
    queueDepth: 0,
    queuedTurnIds: [],
    editingTurnIds: [],
    ...extra,
  };
}

describe("StatusBar (5.T2)", () => {
  it("3.T1 — exported turnLabel() busy strings carry no trailing ellipsis (the WorkingIndicator's dots convey continuation)", () => {
    expect(turnLabel("thinking", 0)).toBe("Thinking");
    expect(turnLabel("responding", 0)).toBe("Responding");
    expect(turnLabel("tool", 0)).toBe("Running tool");
    expect(turnLabel("queued", 3)).toBe("Queued (3)");
    expect(turnLabel("error", 0)).toBe("Error");
    expect(turnLabel("idle", 0)).toBe("Ready");
    expect(turnLabel(undefined, 0)).toBe("Ready");
  });

  it("renders no channel toggle (it moved to the pane's Chat options button) and keeps the trailing controls", () => {
    render(<StatusBar meta={meta()} trailingControls={<button type="button">Find</button>} />);
    expect(screen.queryByRole("button", { name: /Terminal/i })).toBeNull();
    expect(screen.getByRole("button", { name: "Find" })).toBeInTheDocument();
  });

  // ── phone-width chat controls ─────────────────────────────────────
  it("sizes chat overlay buttons to 40x40 on phone viewports via CSS", () => {
    const cssPath = resolve(__dirname, "../../styles/chat.css");
    const cssContent = readFileSync(cssPath, "utf-8");
    const mediaMatch = cssContent.match(/@media\s*\(max-width:\s*640px\)\s*\{([\s\S]*?)\n\}/);
    expect(mediaMatch).not.toBeNull();
    const mediaBlock = mediaMatch![1]!;
    expect(mediaBlock).toMatch(
      /\.chat-font-overlay\s+\.terminal-font-overlay__btn\s*\{\s*width:\s*40px;\s*height:\s*40px;?\s*\}/,
    );
    // The channel toggle's trigger no longer lives in the overlay (Chat options owns it): no dead rule for it.
    expect(cssContent).not.toMatch(/\.chat-font-overlay\s+\.channel-toggle-button/);
  });
});
