/** The sample app a mock device shows: a list, a detail page, home and recents. Colours are the picture's own. */
import type { Device, DeviceButton, DevicePoint, TouchPhase, UiElement } from "./types";

export interface MockScreen {
  view: "trips" | "detail" | "home" | "recents";
  trip: number;
  scroll: number;
  typed: string;
  /** Where the list starts, as a fraction of the picture (set when painted: it depends on the orientation). */
  top: number;
  light: boolean;
  down: (DevicePoint & { moved: boolean; lastY: number }) | null;
}

const TRIPS = ["Kyoto temples", "Lisbon trams", "Oslo fjords", "Hoi An lanterns", "Cusco ridge", "Tasman coast", "Atlas pass", "Bled lake"];
const ROW = 0.11;
const TOP = 0.2;

export const newMockScreen = (): MockScreen => ({ view: "trips", trip: 0, scroll: 0, typed: "", top: TOP, light: false, down: null });

const clampScroll = (n: number, top: number) => Math.min(Math.max(0, TRIPS.length * ROW - (1 - top - 0.05)), Math.max(0, n));

export function mockWheel(s: MockScreen, dy: number): void {
  if (s.view === "trips") s.scroll = clampScroll(s.scroll + dy, s.top);
}

export function mockTouch(s: MockScreen, phase: TouchPhase, at: DevicePoint): void {
  if (phase === "down") {
    s.down = { x: at.x, y: at.y, moved: false, lastY: at.y };
    return;
  }
  const down = s.down;
  if (!down) return;
  if (Math.abs(at.y - down.y) > 0.01 || Math.abs(at.x - down.x) > 0.02) down.moved = true;
  if (down.moved) mockWheel(s, down.lastY - at.y);
  down.lastY = at.y;
  if (phase === "move") return;
  s.down = null;
  if (phase === "cancel" || down.moved) return;
  if (s.view === "trips" && at.y > s.top) {
    const hit = Math.floor((at.y - s.top + s.scroll) / ROW);
    if (hit >= 0 && hit < TRIPS.length) {
      s.trip = hit;
      s.view = "detail";
    }
  } else if (s.view === "detail" && at.y < s.top) s.view = "trips";
  else if (s.view === "home" || s.view === "recents") s.view = "trips";
}

export function mockPress(s: MockScreen, button: DeviceButton): void {
  if (button === "home") s.view = "home";
  else if (button === "recents") s.view = "recents";
  else if (button === "back") s.view = s.view === "detail" ? "trips" : "home";
}

/** What the accessibility tree of the sample app would say: the rows that are on screen have the same id. */
export function mockElements(s: MockScreen): UiElement[] {
  const el = (id: string, name: string, role: string, x: number, y: number, w: number, h: number): UiElement => ({
    ...(id ? { id } : {}),
    name,
    role,
    rect: { x, y, w, h },
    depth: 0,
    clickable: true,
  });
  if (s.view === "detail") return [el("back", "Trips", "button", 0, 0.04, 0.4, s.top - 0.04)];
  if (s.view !== "trips") return [];
  const rows = TRIPS.flatMap((trip, i) => {
    const y = s.top + i * ROW - s.scroll;
    return y + ROW / 2 > s.top && y + ROW / 2 < 1 ? [el("", "Trip", "group", 0.02, y, 0.96, ROW), { ...el("trip_row", trip, "button", 0.04, y, 0.92, ROW), depth: 1 }] : [];
  });
  return [el("search", "Search trips", "field", 0.04, s.top - 0.06, 0.92, 0.05), ...rows];
}

export function paintMockScreen(ctx: CanvasRenderingContext2D, w: number, h: number, s: MockScreen, device: Device): void {
  const u = Math.min(w, h) / 412;
  const text = (value: string, x: number, y: number, size: number, colour = "#e8eaed", weight = 400) => {
    ctx.fillStyle = colour;
    ctx.font = `${weight} ${size * u}px system-ui, sans-serif`;
    ctx.fillText(value, x, y);
  };
  const block = (x: number, y: number, bw: number, bh: number, colour: string) => {
    ctx.fillStyle = colour;
    ctx.fillRect(x, y, bw, bh);
  };

  s.top = Math.max(TOP * h, 130 * u) / h;
  const top = s.top * h;
  block(0, 0, w, h, s.view === "home" ? "#1f3b33" : "#111316");
  const now = new Date();
  text(`${now.getHours()}:${String(now.getMinutes()).padStart(2, "0")}`, 24 * u, 26 * u, 14, "#e8eaed", 600);

  if (s.view === "trips") {
    TRIPS.forEach((trip, i) => {
      const y = top + (i * ROW - s.scroll) * h;
      block(16 * u, y + 4 * u, w - 32 * u, ROW * h - 8 * u, "#1c1f24");
      text(trip, 32 * u, y + (ROW * h) / 2 + 6 * u, 17, "#e8eaed", 500);
    });
    block(0, 36 * u, w, top - 36 * u, "#111316");
    text("Daytrips", 20 * u, 76 * u, 28, "#e8eaed", 600);
    text(s.typed || "Search trips", 24 * u, top - 14 * u, 16, s.typed ? "#e8eaed" : "#80868b");
  } else if (s.view === "detail") {
    text("‹  Trips", 20 * u, 76 * u, 18, "#8ab4f8");
    block(16 * u, top, w - 32 * u, h * 0.3, "#2b4a63");
    text(TRIPS[s.trip] ?? "", 20 * u, top + h * 0.3 + 40 * u, 24, "#e8eaed", 600);
    text("3 stops · 6 hours", 20 * u, top + h * 0.3 + 68 * u, 15, "#9aa0a6");
  } else if (s.view === "home") {
    for (let i = 0; i < 8; i += 1) block(32 * u + (i % 4) * ((w - 64 * u) / 4), h * 0.6 + Math.floor(i / 4) * 90 * u, 52 * u, 52 * u, "#3c6e5f");
  } else {
    block(w * 0.15, h * 0.2, w * 0.7, h * 0.55, "#1c1f24");
    text("Daytrips", w * 0.15 + 16 * u, h * 0.2 + 32 * u, 16, "#e8eaed", 600);
  }
  text(device.name, 20 * u, h - 14 * u, 11, "#5f6368");
  if (s.light) {
    // The light look: the same picture with its brightness inverted.
    ctx.globalCompositeOperation = "difference";
    block(0, 0, w, h, "#ffffff");
    ctx.globalCompositeOperation = "source-over";
  }
}
