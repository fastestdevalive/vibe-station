import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PlanEntry, SessionPlan } from "../../../api/types";
import { ChatDock } from "../dock/ChatDock";
import { DockRow } from "../dock/DockRow";
import { dismissKey, dismissStorageKey, normaliseEntries } from "./planModel";
import { PlanTray } from "./PlanTray";
import { usePlanView, type UsePlanViewArgs } from "./usePlanUi";

const e = (content: string, status: PlanEntry["status"], priority?: PlanEntry["priority"]): PlanEntry =>
  priority ? { content, status, priority } : { content, status };
const plan = (entries: PlanEntry[]): SessionPlan => ({ entries, eventId: "p", ts: "t" });

/** Owner stand-in: builds the view once, as ChatPane does. */
function Harness(args: UsePlanViewArgs) {
  const view = usePlanView(args);
  return <PlanTray sessionId={args.sessionId} live={args.live} view={view} />;
}

function mount(p: SessionPlan | undefined, opts: { live?: boolean; channel?: string } = {}) {
  const ui = (pl: SessionPlan | undefined, live = opts.live ?? true) => (
    <ChatDock focusComposer={() => {}}>
      <Harness sessionId="s1" channel={opts.channel ?? "json"} live={live} {...(pl ? { plan: pl } : {})} />
    </ChatDock>
  );
  const r = render(ui(p));
  return { ...r, rerenderPlan: (pl: SessionPlan | undefined, live?: boolean) => r.rerender(ui(pl, live)) };
}

function mockReducedMotion(on: boolean) {
  const orig = window.matchMedia;
  window.matchMedia = ((q: string) => ({
    matches: on && q.includes("prefers-reduced-motion"),
    media: q,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
  return () => (window.matchMedia = orig);
}

beforeEach(() => localStorage.clear());

describe("PlanTray", () => {
  it("renders nothing for tmux, empty and missing plans", () => {
    expect(mount(plan([e("a", "pending")]), { channel: "tmux" }).container.querySelector(".plan-tray")).toBeNull();
    expect(mount(plan([])).container.querySelector(".plan-tray")).toBeNull();
    expect(mount(undefined).container.querySelector(".plan-tray")).toBeNull();
  });

  it("live: shows the running entry and 'n of m'", () => {
    mount(plan([e("one", "completed"), e("two", "in_progress"), e("three", "pending")]));
    const row = screen.getByRole("button", { name: "Plan, 1 of 3 done" });
    expect(within(row).getByText("two")).toBeTruthy();
    expect(within(row).getByText("1 of 3")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Dismiss plan" })).toBeNull();
  });

  it("row head: progress icon in the 14px slot and a visible 'Plan' title before the step", () => {
    const { container } = mount(plan([e("one", "completed"), e("two", "in_progress")]));
    const head = container.querySelector(".chat-dock-row__head")!;
    expect(head.querySelector(".chat-dock-row__icon svg.lucide-list-todo")).not.toBeNull();
    expect(head.querySelector(".chat-dock-row__title")!.textContent).toBe("Plan");
    expect(head.querySelector(".chat-dock-row__mark")).not.toBeNull();
    expect(head.querySelector(".chat-dock-row__count")!.textContent).toBe("1 of 2");
  });

  it("two running: '<first> and 1 more'", () => {
    mount(plan([e("one", "in_progress"), e("two", "in_progress")]));
    expect(screen.getByText("one and 1 more")).toBeTruthy();
  });

  it("no running entry: muted 'Next <first pending>'", () => {
    const { container } = mount(plan([e("one", "completed"), e("two", "pending")]));
    expect(screen.getByText("Next two")).toBeTruthy();
    expect(container.querySelector('[data-muted="true"]')).toBeTruthy();
  });

  it("leftover in_progress while not working renders stopped, with Dismiss and no spinner", () => {
    const { container } = mount(plan([e("one", "completed"), e("two", "in_progress")]), { live: false });
    expect(screen.getByText("Stopped at: two")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Dismiss plan" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /^Plan, / }));
    expect(container.querySelector('[data-mark="spinner"]')).toBeNull();
    expect(container.querySelector('[data-mark="half"]')).toBeTruthy();
  });

  it("spinner only while live; static half mark under reduced motion", () => {
    const { container, unmount } = mount(plan([e("two", "in_progress")]));
    fireEvent.click(screen.getByRole("button", { name: /^Plan, / }));
    expect(container.querySelector('[data-mark="spinner"]')).toBeTruthy();
    unmount();
    localStorage.clear(); // the first mount persisted "open"
    const restore = mockReducedMotion(true);
    const r = mount(plan([e("two", "in_progress")]));
    fireEvent.click(screen.getByRole("button", { name: /^Plan, / }));
    expect(r.container.querySelector('[data-mark="spinner"]')).toBeNull();
    expect(r.container.querySelector('[data-mark="half"]')).toBeTruthy();
    restore();
  });

  it("all done: 'Done', dismissable only when not live; a finished plan skips the chip", () => {
    const done = plan([e("a", "completed"), e("b", "cancelled")]);
    const live = mount(done, { live: true });
    expect(screen.getByText("Done")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Dismiss plan" })).toBeNull();
    live.unmount();

    mount(done, { live: false });
    fireEvent.click(screen.getByRole("button", { name: "Dismiss plan" }));
    expect(screen.queryByText("Done")).toBeNull();
    expect(screen.queryByRole("button", { name: /Show plan/ })).toBeNull();
  });

  it("an unfinished plan: Dismiss leaves the 'Plan 1 of 2' chip; a click brings the row back", () => {
    mount(plan([e("a", "completed"), e("b", "pending")]), { live: false });
    fireEvent.click(screen.getByRole("button", { name: "Dismiss plan" }));
    expect(screen.queryByText("Stopped at: b")).toBeNull();
    const chip = screen.getByRole("button", { name: "Show plan, 1 of 2 done" });
    expect(chip.textContent).toBe("Plan 1 of 2");
    fireEvent.click(chip);
    expect(screen.getByText("Stopped at: b")).toBeTruthy();
  });

  it("a dismissed plan's restore chip renders beside another row", () => {
    const entries = [e("a", "completed"), e("b", "pending")];
    // The older plain-string format (just the dismissed plan's key) still reads as a chip.
    localStorage.setItem(dismissStorageKey("s1"), dismissKey(normaliseEntries(entries)));
    const orig = window.matchMedia;
    window.matchMedia = ((q: string) => ({
      matches: true,
      media: q,
      addEventListener: () => {},
      removeEventListener: () => {},
    })) as unknown as typeof window.matchMedia;
    const { container } = render(
      <ChatDock focusComposer={() => {}}>
        <Harness sessionId="s1" channel="json" live={false} plan={plan(entries)} />
        <DockRow id="queued" label="q" ariaLabel="Queued" />
      </ChatDock>,
    );
    expect(screen.getByRole("button", { name: /Show plan/ })).toBeTruthy();
    expect(container.querySelector(".chat-dock")!.hasAttribute("data-compact")).toBe(false);
    window.matchMedia = orig;
  });

  it("open list: completed muted without strikethrough marks, cancelled is a dash, priorities only when mixed", () => {
    const { container, rerenderPlan } = mount(
      plan([e("a", "completed", "high"), e("b", "cancelled", "high"), e("c", "pending", "high")]),
    );
    fireEvent.click(screen.getByRole("button", { name: /^Plan, / }));
    expect(container.querySelector('[data-mark="done"]')).toBeTruthy();
    expect(container.querySelector('[data-mark="cancelled"]')).toBeTruthy();
    expect(container.querySelector('[data-mark="ring"]')).toBeTruthy();
    expect(container.querySelector(".plan-prio")).toBeNull();
    rerenderPlan(plan([e("a", "completed", "high"), e("b", "cancelled", "low"), e("c", "pending", "high")]));
    expect(container.querySelectorAll(".plan-prio").length).toBe(3);
  });

  it("folds a leading completed run over 3 and expands on click", () => {
    mount(plan([e("1", "completed"), e("2", "completed"), e("3", "completed"), e("4", "completed"), e("5", "in_progress")]));
    fireEvent.click(screen.getByRole("button", { name: /^Plan, / }));
    expect(screen.getByRole("button", { name: "4 steps done" })).toBeTruthy();
    expect(screen.queryByText("1")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "4 steps done" }));
    expect(screen.getByText("1")).toBeTruthy();
  });

  it("one polite live region, updated only with the done count", () => {
    const { container, rerenderPlan } = mount(plan([e("a", "in_progress"), e("b", "pending")]));
    const region = container.querySelector('[aria-live="polite"]')!;
    expect(container.querySelectorAll('[aria-live="polite"]').length).toBe(1);
    expect(region.textContent).toBe("Plan: 0 of 2 done");
    rerenderPlan(plan([e("a", "completed"), e("b", "pending")]));
    expect(container.querySelectorAll('[aria-live="polite"]').length).toBe(1);
    expect(region.textContent).toBe("Plan: 1 of 2 done");
  });

  it("index keys survive an activeForm content swap (same DOM node, text changes)", () => {
    const { container, rerenderPlan } = mount(plan([e("Fix bug", "in_progress"), e("Ship", "pending")]));
    fireEvent.click(screen.getByRole("button", { name: /^Plan, / }));
    const li = container.querySelector('.plan-entry[data-status="in_progress"]')!;
    rerenderPlan(plan([e("Fixing bug", "in_progress"), e("Ship", "pending")]));
    const after = container.querySelector('.plan-entry[data-status="in_progress"]')!;
    expect(after).toBe(li);
    expect(after.textContent).toContain("Fixing bug");
  });

  it("animates a status change only when the text at that index is unchanged", () => {
    const { container, rerenderPlan } = mount(plan([e("a", "in_progress"), e("b", "pending")]));
    fireEvent.click(screen.getByRole("button", { name: /^Plan, / }));
    rerenderPlan(plan([e("a", "completed"), e("b", "in_progress")]));
    expect(container.querySelectorAll(".plan-entry--changed").length).toBe(2);
    rerenderPlan(plan([e("a", "completed"), e("z", "completed")]));
    const lis = container.querySelectorAll(".plan-entry");
    expect(lis[1]!.classList.contains("plan-entry--changed")).toBe(false);
  });

  it("long entries clamp to 2 lines and toggle on click; collapsed row has a title", () => {
    const long = "word ".repeat(80).trim();
    const { container } = mount(plan([e(long, "in_progress")]));
    expect(container.querySelector(".plan-tray__text")?.getAttribute("title")).toBe(long);
    fireEvent.click(screen.getByRole("button", { name: /^Plan, / }));
    const text = container.querySelector(".plan-entry__text")!;
    expect(text.getAttribute("data-clamp")).toBe("on");
    fireEvent.click(text);
    expect(text.getAttribute("data-clamp")).toBe("off");
  });

  it("keeps the running entry in view on plan change unless the user scrolled", () => {
    const spy = vi.fn();
    (Element.prototype as unknown as { scrollIntoView: unknown }).scrollIntoView = spy;
    const { container, rerenderPlan } = mount(plan([e("a", "in_progress"), e("b", "pending")]));
    fireEvent.click(screen.getByRole("button", { name: /^Plan, / }));
    expect(spy).toHaveBeenCalled();
    spy.mockClear();
    fireEvent.wheel(container.querySelector(".plan-list")!);
    rerenderPlan(plan([e("a", "completed"), e("b", "in_progress")]));
    expect(spy).not.toHaveBeenCalled();
    delete (Element.prototype as unknown as { scrollIntoView?: unknown }).scrollIntoView;
  });

  it("renders plan text as plain text", () => {
    const { container } = mount(plan([e("<b>bold</b> **x**", "in_progress")]));
    expect(container.querySelector(".plan-tray__text b")).toBeNull();
    expect(screen.getByText("<b>bold</b> **x**")).toBeTruthy();
  });

  it("restores the persisted open state and persists changes", () => {
    localStorage.setItem("vst.plan.open.s1", "1");
    const { container } = mount(plan([e("a", "in_progress")]));
    expect(container.querySelector(".plan-list")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /^Plan, / }));
    expect(container.querySelector(".plan-list")).toBeNull();
    expect(localStorage.getItem("vst.plan.open.s1")).toBeNull();
    act(() => {});
  });
});
