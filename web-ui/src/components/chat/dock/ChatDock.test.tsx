import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatDock } from "./ChatDock";
import { DockRow } from "./DockRow";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const row = (id: "plan" | "subagents" | "queued") => (
  <DockRow id={id} ariaLabel={`row ${id}`} label={id}>
    <div>list {id}</div>
  </DockRow>
);

function mockMedia(matches: boolean) {
  const orig = window.matchMedia;
  window.matchMedia = ((q: string) => ({
    matches,
    media: q,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
  return () => (window.matchMedia = orig);
}

afterEach(() => vi.restoreAllMocks());

describe("ChatDock", () => {
  it("keeps one row open at a time", () => {
    render(
      <ChatDock focusComposer={() => {}}>
        {row("plan")}
        {row("queued")}
      </ChatDock>,
    );
    fireEvent.click(screen.getByRole("button", { name: "row plan" }));
    expect(screen.getByText("list plan")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "row queued" }));
    expect(screen.queryByText("list plan")).toBeNull();
    expect(screen.getByText("list queued")).toBeTruthy();
    expect(screen.getByRole("button", { name: "row queued" }).getAttribute("aria-expanded")).toBe("true");
  });

  it("first Esc closes the open row and focuses its trigger, a further Esc goes to the composer", () => {
    const focus = vi.fn();
    render(
      <ChatDock focusComposer={focus}>
        {row("plan")}
      </ChatDock>,
    );
    const btn = screen.getByRole("button", { name: "row plan" });
    fireEvent.click(btn);
    fireEvent.keyDown(screen.getByText("list plan"), { key: "Escape" });
    expect(screen.queryByText("list plan")).toBeNull();
    expect(focus).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(btn);
    fireEvent.keyDown(btn, { key: "Escape" });
    expect(focus).toHaveBeenCalledTimes(1);
  });

  it("Esc outside a dock trigger with nothing open does not steal focus", () => {
    const focus = vi.fn();
    const { container } = render(
      <ChatDock focusComposer={focus}>
        {row("plan")}
      </ChatDock>,
    );
    fireEvent.keyDown(container.querySelector(".chat-dock__rows")!, { key: "Escape" });
    expect(focus).not.toHaveBeenCalled();
  });

  it("keyboard / IME / focus state never changes the dock: an open list stays open", () => {
    const listeners: Array<() => void> = [];
    const vp = {
      height: 800,
      addEventListener: (_: string, l: () => void) => listeners.push(l),
      removeEventListener: () => {},
    };
    Object.defineProperty(window, "visualViewport", { configurable: true, value: vp });
    const { container } = render(
      <ChatDock focusComposer={() => {}}>
        {row("plan")}
        {row("queued")}
      </ChatDock>,
    );
    fireEvent.click(screen.getByRole("button", { name: "row plan" }));
    const before = container.innerHTML;
    act(() => {
      vp.height = 400;
      listeners.forEach((l) => l());
      window.dispatchEvent(new Event("resize"));
    });
    fireEvent.focusIn(document.body);
    expect(screen.getByText("list plan")).toBeTruthy();
    expect(container.innerHTML).toBe(before);
    Object.defineProperty(window, "visualViewport", { configurable: true, value: undefined });
  });

  it("source pin: no dock file reads keyboard / viewport / focus state or a compact mode", () => {
    for (const f of ["ChatDock.tsx", "DockRow.tsx", "dockContext.ts", "dock.css"]) {
      const src = readFileSync(resolve(__dirname, f), "utf8");
      expect(src, f).not.toMatch(/useVirtualKeyboardVisible|visualViewport|data-compact|useIsMobile|:focus-within/);
    }
  });
});

describe("DockRow without a provider", () => {
  it("keeps its own open state", () => {
    render(row("plan"));
    const btn = screen.getByRole("button", { name: "row plan" });
    fireEvent.click(btn);
    expect(screen.getByText("list plan")).toBeTruthy();
    fireEvent.click(btn);
    expect(screen.queryByText("list plan")).toBeNull();
  });

  it("renders trailing outside the row button", () => {
    render(
      <DockRow id="plan" ariaLabel="r" label="x" trailing={<button type="button">Dismiss</button>} />,
    );
    const row = screen.getByRole("button", { name: "r" });
    expect(row.contains(screen.getByRole("button", { name: "Dismiss" }))).toBe(false);
  });
});

describe("dock row card, list join and hover/pressed/focus (board 2c)", () => {
  const css = readFileSync(resolve(__dirname, "dock.css"), "utf8");
  const rule = (sel: string): string => {
    const i = css.indexOf(`${sel} {`);
    expect(i, sel).toBeGreaterThanOrEqual(0);
    return css.slice(i, css.indexOf("}", i));
  };

  it("the row is the card; an open list joins it with a hairline and carries no margin", () => {
    expect(rule(".chat-dock-row")).toMatch(/border:\s*var\(--border-width\) solid var\(--border-default\)/);
    expect(rule(".chat-dock-row")).toMatch(/background:\s*var\(--bg-card\)/);
    expect(rule(".chat-dock-row__head")).not.toMatch(/border:/);
    const list = rule(".chat-dock-row__list");
    expect(list).toMatch(/border-top:\s*var\(--border-width\) solid var\(--border-subtle\)/);
    expect(list).not.toMatch(/margin/);
  });

  it("hover is one treatment on the whole head, only where a pointer can hover; nothing else has its own", () => {
    expect(css).toMatch(/@media \(hover: hover\) \{\s*\.chat-dock-row__head\[data-interactive="true"\]:hover \{\s*background: var\(--bg-hover\)/);
    expect(css).not.toMatch(/\.chat-dock-row__button:hover\s*\{[^}]*background:\s*var/);
    expect(css).toMatch(/:has\(> \.chat-dock-row__button:active\)\s*\{\s*background: var\(--bg-active\)/);
    expect(css).not.toMatch(/transition:\s*background/);
  });

  it("Dismiss has no box of its own on hover", () => {
    const plan = readFileSync(resolve(__dirname, "../plan/plan.css"), "utf8");
    const i = plan.indexOf(".plan-tray__dismiss:hover {");
    expect(plan.slice(i, plan.indexOf("}", i))).not.toMatch(/background/);
  });

  it("a non-interactive bar (nothing to open) is marked so it has no hover", () => {
    const { container } = render(<DockRow id="subagents" ariaLabel="s" label="x" hasList={false} interactive={false} renderHead={() => <span>chips</span>} />);
    expect(container.querySelector(".chat-dock-row__head")!.getAttribute("data-interactive")).toBe("false");
    expect(container.querySelector(".chat-dock-row__chevron svg")).toBeNull(); // empty slot is kept so counts align
  });

  it("renderHead bars toggle on a click in empty space, but not on a control inside", () => {
    const { container } = render(
      <DockRow id="subagents" ariaLabel="s" label={null} hasList renderHead={() => <button type="button">chip</button>}>
        <div>the list</div>
      </DockRow>,
    );
    const head = container.querySelector(".chat-dock-row__head")!;
    fireEvent.click(screen.getByRole("button", { name: "chip" }), { detail: 1 });
    expect(screen.queryByText("the list")).toBeNull();
    fireEvent.click(head, { detail: 1 });
    expect(screen.getByText("the list")).toBeTruthy();
  });

  it("every row carries a 14px-slot icon and a visible title at every size", () => {
    const css = readFileSync(resolve(__dirname, "dock.css"), "utf8");
    const titled = (id: "plan" | "subagents" | "queued", title: string) => (
      <DockRow id={id} ariaLabel={`row ${id}`} icon={<svg data-testid={`ic-${id}`} />} title={title} label="x" count="2">
        <div>list</div>
      </DockRow>
    );
    for (const narrow of [false, true]) {
      const restore = mockMedia(narrow);
      const r = render(
        <ChatDock focusComposer={() => {}}>
          {titled("plan", "Plan")}
          {titled("subagents", "Subagents")}
          {titled("queued", "Queued")}
        </ChatDock>,
      );
      for (const [id, t] of [["plan", "Plan"], ["subagents", "Subagents"], ["queued", "Queued"]] as const) {
        const rowEl = r.container.querySelector(`[data-dock-row="${id}"]`)!;
        expect(rowEl.querySelector(".chat-dock-row__icon [data-testid]")).not.toBeNull();
        expect(rowEl.querySelector(".chat-dock-row__title")!.textContent).toBe(t);
      }
      expect(r.container.querySelectorAll(".chat-dock__rows > .chat-dock-row").length).toBe(3);
      r.unmount();
      restore();
    }
    expect(css).not.toMatch(/chat-dock-row__title[^{}]*\{[^}]*display:\s*none/);
  });
});

describe("non-row strips stay outside the cards", () => {
  it("renders `after` outside .chat-dock__rows", () => {
    const { container } = render(
      <ChatDock focusComposer={() => {}} after={<div data-testid="strip">sched</div>}>
        <div data-testid="row" />
      </ChatDock>,
    );
    const rows = container.querySelector(".chat-dock__rows")!;
    expect(rows.contains(screen.getByTestId("row"))).toBe(true);
    expect(rows.contains(screen.getByTestId("strip"))).toBe(false);
    const css = readFileSync(resolve(__dirname, "dock.css"), "utf8");
    expect(css).toMatch(/\.chat-dock__after \{[^}]*flex-direction: column/);
  });
});

describe("short panes: cards keep their size, the dock scrolls", () => {
  const css = readFileSync(resolve(__dirname, "dock.css"), "utf8");
  it("dock children never shrink", () => {
    expect(css).toMatch(/\.chat-dock > \* \{\s*flex-shrink: 0;/);
  });
  it("the open chevron rotates the glyph, never the 20px slot", () => {
    expect(css).toMatch(/\.chat-dock-row\[data-open="true"\] \.chat-dock-row__chevron > svg \{\s*transform: rotate\(90deg\)/);
    expect(css).not.toMatch(/data-open="true"\] \.chat-dock-row__chevron \{/);
  });
});
