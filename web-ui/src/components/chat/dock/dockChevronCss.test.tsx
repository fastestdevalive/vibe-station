import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { ChatDock } from "./ChatDock";
import { DockRow } from "./DockRow";

const read = (p: string) => readFileSync(resolve(__dirname, p), "utf8");
const dockCss = read("dock.css");

describe("shared dock chevron slot", () => {
  it("is the LAST child of every row head, whatever count / trailing / custom head the row carries", () => {
    const { container } = render(
      <ChatDock focusComposer={() => {}}>
        <DockRow id="plan" ariaLabel="p" label="x" count="1 of 3" trailing={<button>✕</button>}>
          <div>l</div>
        </DockRow>
        <DockRow
          id="subagents"
          ariaLabel="s"
          label=""
          count="9"
          renderHead={() => <span className="chips">chips +N</span>}
        >
          <div>l</div>
        </DockRow>
        <DockRow id="queued" ariaLabel="q" label="x">
          <div>l</div>
        </DockRow>
      </ChatDock>,
    );
    const heads = container.querySelectorAll(".chat-dock-row__head");
    expect(heads.length).toBe(3);
    heads.forEach((h) => {
      const last = h.lastElementChild as HTMLElement;
      expect(last.className).toContain("chat-dock-row__chevron");
      expect(h.querySelectorAll(".chat-dock-row__chevron").length).toBe(1);
    });
  });

  it("pins one fixed-width slot and one right padding in CSS", () => {
    expect(dockCss).toMatch(/--dock-chevron-slot:\s*20px/);
    expect(dockCss).toMatch(/--dock-chevron-pad:\s*6px/);
    const slot = dockCss.match(/\.chat-dock-row__chevron\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(slot).toMatch(/flex:\s*none/);
    expect(slot).toMatch(/width:\s*var\(--dock-chevron-slot\)/);
    const head = dockCss.match(/\.chat-dock-row__head\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(head).toMatch(/padding-inline-end:\s*var\(--dock-chevron-pad\)/);
  });
});

describe("one card gap above the composer", () => {
  const sources = {
    dock: dockCss,
    composer: read("../composer.css"),
    fresh: read("../../../styles/fresh-dialog.css"),
    tasks: read("../../../styles/tasks.css"),
  };
  it("defines the token once on the footer", () => {
    expect(dockCss).toMatch(/\.chat-pane__footer\s*\{\s*--chat-card-gap:\s*6px/);
  });
  it("dock rows, after-stack, banner, steer notice and reset bar all read it", () => {
    expect(dockCss.match(/\.chat-dock__rows\s*\{[^}]*gap:\s*var\(--dock-card-gap\)/)).toBeTruthy();
    expect(dockCss.match(/\.chat-dock__after\s*\{[^}]*gap:\s*var\(--dock-card-gap\)[^}]*margin-top:\s*var\(--dock-card-gap\)/)).toBeTruthy();
    expect(sources.composer).toMatch(/\.chat-steer-notice[^{]*\+[^{]*\{[^}]*margin-top:\s*var\(--chat-card-gap/);
    expect(sources.fresh).toMatch(/\.chat-pane__composer > \.reset-pending-bar\s*\{[^}]*margin:\s*0;/);
    expect(dockCss).toMatch(/\+ \.chat-pane__composer > :is\(\.account-banner, \.chat-steer-notice, \.reset-pending-bar\):first-child\s*\{\s*margin-top:\s*var\(--chat-card-gap\)/);
  });
  it("the task tray shell is a full-width dock card and adds no margin of its own", () => {
    expect(sources.tasks).toMatch(/\.task-tray__shell\s*\{[^}]*margin:\s*0;[^}]*border-radius:\s*var\(--radius-lg\)/);
  });
});
