/*
 * Drag an agent onto the one it should report to. The agent stays put: the app's drag chip follows the pointer
 * and a line runs from it to the agent. Also opens the agent menu: right-click, menu key, long press.
 * Touch does not drag (a finger moves the map).
 */
import { createElement, useEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import type { ApiInstance } from "@/api";
import { AgentChip } from "@/components/dnd/AgentChip";
import { useServerStore } from "@/hooks/useServerStore";
import { sessionLabel } from "@/lib/sessionLabel";
import { showToast } from "@/lib/toast";
import type { CameraControls } from "../camera/useCamera";
import { leadRefusal, type Refusal } from "./leadRules";
import { setLead } from "./setLead";

export interface MenuAt {
  agentId: string;
  x: number;
  y: number;
  /** The tile it opened from, which takes the focus back. */
  from: HTMLElement;
}

export interface ReparentDragProps {
  api: ApiInstance;
  cvRef: RefObject<HTMLDivElement | null>;
  controls: CameraControls;
  narrow: boolean;
  onUserMove?: () => void;
  onMenu: (at: MenuAt) => void;
}

/** As the app's other drags: a smaller move stays a click. */
const DISTANCE = 4;
const LONG_PRESS_MS = 480;
const SLOP = 8;
const TOUCH_CLICK_MS = 50;

interface Drag {
  id: string;
  x: number;
  y: number;
  note: string;
  refused: boolean;
  /** The line from the pointer to the agent, and the head on the agent. */
  line: { d: string; head: string } | null;
}

type Target = { el: Element; why: Refusal | null; id: string | null };

const DRAFT: Refusal = { reason: "draft", title: "Drafts can't lead", text: "A draft can't lead an agent. Start it first." };

/** What is under the pointer: a tile of the map, or an agent's row in the sidebar. */
function targetAt(x: number, y: number, childId: string): Target | null {
  const el = document.elementFromPoint?.(x, y);
  if (!el) return null;
  const draftRow = el.closest(".draft-row");
  if (draftRow) return { el: draftRow, why: DRAFT, id: null };
  const tile = el.closest<HTMLElement>(".map-stop[data-agent]");
  const row = tile ? null : el.closest<HTMLElement>('[data-ren^="session:"]');
  const id = tile?.dataset.agent ?? row?.dataset.ren?.slice("session:".length);
  if (!id) return null;
  const { sessions } = useServerStore.getState();
  const child = sessions.find((s) => s.id === childId);
  const target = sessions.find((s) => s.id === id);
  if (!child || !target) return null;
  return { el: tile ?? row!, why: leadRefusal(child, target, sessions), id };
}

function useReparentDrag(props: ReparentDragProps): Drag | null {
  const [drag, setDrag] = useState<Drag | null>(null);
  const latest = useRef(props);
  latest.current = props;

  useEffect(() => {
    const cv = latest.current.cvRef.current;
    if (!cv) return undefined;
    let press: { id: string; el: HTMLElement; pointer: number; x: number; y: number; button: number; touch: boolean } | null = null;
    let live: { x: number; y: number; over: Target | null; moved: boolean } | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let frame = 0;

    const stops = () => cv.querySelectorAll<HTMLElement>(".map-stop[data-agent]");
    const mark = (over: Target | null) => {
      for (const e of document.querySelectorAll("[data-lead-drop]")) e.removeAttribute("data-lead-drop");
      over?.el.setAttribute("data-lead-drop", over.why ? "no" : "ok");
    };
    /** The click that follows a drag or a long press must not open anything. A finger's comes later. */
    const eatClick = (wait = 0) => {
      const eat = (e: Event) => {
        e.stopPropagation();
        e.preventDefault();
      };
      window.addEventListener("click", eat, true);
      setTimeout(() => window.removeEventListener("click", eat, true), wait);
    };

    /** The finger that opened the menu is still down: its click comes only when it lifts. */
    let unhold: (() => void) | null = null;
    const hold = (pointer: number) => {
      unhold?.();
      const lift = (e: PointerEvent) => {
        if (e.pointerId !== pointer) return;
        unhold?.();
        if (e.type === "pointerup") eatClick(TOUCH_CLICK_MS);
      };
      unhold = () => {
        window.removeEventListener("pointerup", lift, true);
        window.removeEventListener("pointercancel", lift, true);
        unhold = null;
      };
      window.addEventListener("pointerup", lift, true);
      window.addEventListener("pointercancel", lift, true);
    };

    const draw = () => {
      if (!press || !live) return;
      const { sessions } = useServerStore.getState();
      const child = sessions.find((s) => s.id === press!.id);
      if (!child) return;
      const over = targetAt(live.x, live.y, press.id);
      // Still on the agent it started on: nothing to refuse yet.
      live.over = over && over.id === press.id && !live.moved ? null : over;
      if (!over || over.id !== press.id) live.moved = true;
      mark(live.over);
      const t = live.over;
      const lead = t?.id ? sessions.find((s) => s.id === t.id) : undefined;
      const note = t?.why ? t.why.title : lead ? `reports to ${sessionLabel(lead)}` : "Drop on the new lead";

      const r = cv.getBoundingClientRect();
      const tile = press.el.querySelector(".map-stop__tile") ?? press.el;
      const a = tile.getBoundingClientRect();
      const px = live.x - r.left;
      const py = live.y - r.top;
      const ax = a.left + a.width / 2 - r.left;
      const down = live.y > a.top + a.height / 2 ? 1 : -1;
      const ay = a.top + a.height / 2 - r.top + (down * a.height) / 2;
      const k = Math.max(20, Math.abs(py - ay) * 0.4);
      setDrag({
        id: press.id,
        x: live.x,
        y: live.y,
        note,
        refused: !!t?.why,
        line: {
          d: `M${px} ${py}C${px} ${py - down * k},${ax} ${ay + down * k},${ax} ${ay + down * 10}`,
          head: `translate(${ax} ${ay + down * 2}) rotate(${-down * 90})`,
        },
      });
    };

    /** Near the canvas's edge the map moves under the pointer; over an agent it holds still. */
    const edge = () => {
      frame = requestAnimationFrame(edge);
      if (!live || live.over) return;
      const r = cv.getBoundingClientRect();
      const x = live.x - r.left;
      const y = live.y - r.top;
      if (x < 0 || y < 0 || x > r.width || y > r.height) return;
      const m = latest.current.narrow ? 18 : 36;
      const push = (p: number, size: number) => (p < m ? m - p : p > size - m ? size - m - p : 0) * 0.25;
      const dx = push(x, r.width);
      const dy = push(y, r.height);
      if (!dx && !dy) return;
      const { controls, onUserMove } = latest.current;
      const c = controls.getCamera();
      onUserMove?.();
      controls.setFrame({ x: c.x + dx, y: c.y + dy, z: c.z, home: false });
      draw();
    };

    const start = () => {
      if (!press) return;
      live = { x: press.x, y: press.y, over: null, moved: false };
      cv.classList.add("is-linking");
      press.el.classList.add("is-src");
      const { sessions } = useServerStore.getState();
      const child = sessions.find((s) => s.id === press!.id);
      for (const e of stops()) {
        const t = sessions.find((s) => s.id === e.dataset.agent);
        e.classList.toggle("is-nolead", !!child && !!t && t.id !== child.id && !!leadRefusal(child, t, sessions));
      }
      latest.current.controls.stop();
      frame = requestAnimationFrame(edge);
    };

    const end = () => {
      clearTimeout(timer);
      cancelAnimationFrame(frame);
      if (live) {
        latest.current.controls.persist();
        cv.classList.remove("is-linking");
        for (const e of stops()) e.classList.remove("is-src", "is-nolead");
        mark(null);
        setDrag(null);
      }
      press = null;
      live = null;
    };

    const openMenu = (el: HTMLElement, x: number, y: number) =>
      latest.current.onMenu({ agentId: el.dataset.agent!, x, y, from: el });

    const onDown = (e: PointerEvent) => {
      if (press) return end(); // a second finger
      if (cv.classList.contains("is-space")) return; // Space held: the drag pans the map
      const el = (e.target as Element).closest<HTMLElement>(".map-stop[data-agent]");
      if (!el || (e.button !== 0 && e.button !== 2)) return;
      const touch = e.pointerType === "touch";
      // Ctrl-click is the right click of a Mac trackpad.
      const button = e.ctrlKey && e.button === 0 ? 2 : e.button;
      press = { id: el.dataset.agent!, el, pointer: e.pointerId, x: e.clientX, y: e.clientY, button, touch };
      if (touch)
        timer = setTimeout(() => {
          hold(press!.pointer);
          openMenu(el, press!.x, press!.y);
          press = null;
        }, LONG_PRESS_MS);
    };

    const onMove = (e: PointerEvent) => {
      if (!press || e.pointerId !== press.pointer) return;
      if (!live) {
        if (Math.hypot(e.clientX - press.x, e.clientY - press.y) < (press.touch ? SLOP : DISTANCE)) return;
        if (press.touch || press.button !== 0) return end();
        start();
      }
      if (!live) return;
      e.preventDefault();
      live.x = e.clientX;
      live.y = e.clientY;
      draw();
    };

    const onUp = (e: PointerEvent) => {
      if (!press || e.pointerId !== press.pointer) return;
      const p = press;
      if (live) {
        const over = live.over;
        eatClick();
        end();
        if (!over) return;
        // A refused drop says why (setLead shows it); a draft's row has no agent to name.
        if (over.id) setLead(latest.current.api, p.id, over.id);
        else showToast(over.why!.text);
        return;
      }
      end();
      if (p.button === 2) {
        eatClick();
        openMenu(p.el, e.clientX, e.clientY);
      }
    };

    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && live) {
        e.preventDefault();
        e.stopPropagation();
        eatClick();
        return end();
      }
      if (!(e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey) || (e.key === "m" && !e.metaKey && !e.ctrlKey))) return;
      const el = (e.target as Element).closest?.<HTMLElement>(".map-stop[data-agent]");
      if (!el || !cv.contains(el)) return;
      e.preventDefault();
      const r = el.getBoundingClientRect();
      openMenu(el, r.right, r.bottom + 6);
    };

    cv.addEventListener("pointerdown", onDown);
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", end);
    window.addEventListener("keydown", onKey, true);
    return () => {
      unhold?.();
      end();
      cv.removeEventListener("pointerdown", onDown);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", end);
      window.removeEventListener("keydown", onKey, true);
    };
  }, []);

  return drag;
}

/** The drag's own layer: only it re-renders while the pointer moves. */
export function ReparentDrag(props: ReparentDragProps) {
  const drag = useReparentDrag(props);
  if (!drag) return null;
  return createElement(
    "div",
    null,
    createElement(
      "svg",
      { className: `map-lead-line${drag.refused ? " is-no" : ""}`, "aria-hidden": true },
      createElement("path", { d: drag.line?.d }),
      createElement("path", { className: "map-lead-line__head", d: "M1 0L-11 -6L-8.4 0L-11 6Z", transform: drag.line?.head }),
    ),
    createPortal(createElement(AgentChip, { sessionId: drag.id, at: { x: drag.x, y: drag.y }, note: drag.note, hidden: false }), document.body),
  );
}
