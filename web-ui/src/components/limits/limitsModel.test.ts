import { describe, expect, it } from "vitest";
import type { LimitSlotRef, LimitWindow } from "@/api/types";
import {
  ariaLabel,
  cadenceBadge,
  cadenceFromWindowId,
  cadenceLabel,
  chipView,
  compactResetCountdown,
  formatLocalResetTime,
  harnessLabel,
  nextSlots,
  resetCountdown,
  rowTitle,
  sameRef,
  slotKey,
  statusReason,
  windowLabel,
  dollarsText,
} from "./limitsModel";

const SLOTS: [LimitSlotRef, LimitSlotRef] = [
  { harness: "claude", windowId: "five_hour" },
  { harness: "claude", windowId: "seven_day" },
];

function win(over: Partial<LimitWindow> = {}): LimitWindow {
  return {
    harness: "claude",
    windowId: "five_hour",
    cadenceMinutes: 300,
    usedPct: 42,
    resetsAt: null,
    asOf: new Date(0).toISOString(),
    status: "ok",
    ...over,
  };
}

describe("sameRef", () => {
  it("matches equal refs", () => {
    expect(sameRef({ harness: "claude", windowId: "five_hour" }, { harness: "claude", windowId: "five_hour" })).toBe(true);
    expect(sameRef({ harness: "claude", windowId: "five_hour" }, { harness: "claude", windowId: "seven_day" })).toBe(false);
  });

  it("distinguishes accounts (absent accountId = System)", () => {
    const system = { harness: "claude", windowId: "five_hour" };
    const work = { harness: "claude", windowId: "five_hour", accountId: "acc_1a2b3c4d" };
    const side = { harness: "claude", windowId: "five_hour", accountId: "acc_2b3c4d5e" };
    expect(sameRef(work, work)).toBe(true);
    expect(sameRef(work, side)).toBe(false);
    expect(sameRef(system, work)).toBe(false);
  });
});

describe("slotKey", () => {
  it("is `<harness>/<windowId>` for System and `<...>@<accountId>` for an account", () => {
    expect(slotKey({ harness: "claude", windowId: "five_hour" })).toBe("claude/five_hour");
    expect(slotKey({ harness: "claude", windowId: "five_hour", accountId: "acc_1a2b3c4d" })).toBe(
      "claude/five_hour@acc_1a2b3c4d",
    );
  });
});

describe("nextSlots", () => {
  it("no-op when picking the current slot", () => {
    expect(nextSlots(SLOTS, 0, SLOTS[0])).toBe(SLOTS);
  });
  it("swaps when picking the other slot", () => {
    expect(nextSlots(SLOTS, 0, SLOTS[1])).toEqual([SLOTS[1], SLOTS[0]]);
    expect(nextSlots(SLOTS, 1, SLOTS[0])).toEqual([SLOTS[1], SLOTS[0]]);
  });
  it("replaces slotIndex only otherwise", () => {
    const picked: LimitSlotRef = { harness: "codex", windowId: "primary" };
    expect(nextSlots(SLOTS, 1, picked)).toEqual([SLOTS[0], picked]);
    expect(nextSlots(SLOTS, 0, picked)).toEqual([picked, SLOTS[1]]);
  });
  it("swaps account refs (same harness/window, different account)", () => {
    const work: LimitSlotRef = { harness: "claude", windowId: "five_hour", accountId: "acc_1a2b3c4d" };
    const side: LimitSlotRef = { harness: "claude", windowId: "five_hour", accountId: "acc_2b3c4d5e" };
    expect(nextSlots([work, side], 0, side)).toEqual([side, work]);
    expect(nextSlots([work, side], 1, work)).toEqual([side, work]);
  });
});

describe("cadenceLabel", () => {
  it.each([
    [300, "Rolling hours"],
    [10080, "wk"],
    [43200, "mo"],
    [1440, "1d"],
    [4320, "3d"],
    [null, "limit"],
    [45, "45m"],
  ] as const)("cadenceLabel(%s) === %s", (mins, expected) => {
    expect(cadenceLabel(mins)).toBe(expected);
  });
});

describe("cadenceBadge", () => {
  it.each([
    [300, "hr"],
    [10080, "wk"],
    [43200, "mo"],
    [null, ""],
  ] as const)("cadenceBadge(%s) === %s", (mins, expected) => {
    expect(cadenceBadge(mins)).toBe(expected);
  });
});

describe("cadenceFromWindowId", () => {
  it.each([
    ["five_hour", 300],
    ["seven_day", 10080],
    ["3p_5h", 300],
    ["gemini_5h", 300],
    ["gemini_weekly", 10080],
    ["3p_weekly", 10080],
    [undefined, null],
    ["unknown", null],
  ] as const)("cadenceFromWindowId(%s) === %s", (id, expected) => {
    expect(cadenceFromWindowId(id)).toBe(expected);
  });
});

describe("windowLabel", () => {
  it("maps known agy ids to friendly labels", () => {
    expect(windowLabel("agy", "gemini_5h")).toBe("Gemini · 5h");
    expect(windowLabel("agy", "gemini_weekly")).toBe("Gemini · weekly");
    expect(windowLabel("agy", "3p_5h")).toBe("Claude/GPT · 5h");
    expect(windowLabel("agy", "3p_weekly")).toBe("Claude/GPT · weekly");
    expect(windowLabel("agy", "gemini_argon_wtu_weekly")).toBe("Gemini 4 Argon · weekly");
  });
  it("prettifies unknown agy ids so rows stay distinguishable", () => {
    expect(windowLabel("agy", "foo_bar_5h")).toBe("foo bar 5h");
  });
  it("returns null for claude/codex (cadence ring suffices)", () => {
    expect(windowLabel("claude", "five_hour")).toBeNull();
    expect(windowLabel("codex", "primary")).toBeNull();
  });
});

describe("resetCountdown", () => {
  it("null → —", () => {
    expect(resetCountdown(null, 0)).toBe("—");
  });
  it("past → reset", () => {
    expect(resetCountdown(new Date(1000).toISOString(), 2000)).toBe("reset");
  });
  it("130 min → resets in 2h 10m", () => {
    const now = new Date("2026-01-01T00:00:00Z").getTime();
    const target = now + 130 * 60 * 1000;
    expect(resetCountdown(new Date(target).toISOString(), now)).toBe("resets in 2h 10m");
  });
});

describe("compactResetCountdown", () => {
  it("null → empty", () => {
    expect(compactResetCountdown(null, 0)).toBe("");
  });
  it("past → reset", () => {
    expect(compactResetCountdown(new Date(1000).toISOString(), 2000)).toBe("reset");
  });
  it("15 min → 15m", () => {
    const now = new Date("2026-01-01T00:00:00Z").getTime();
    const target = now + 15 * 60 * 1000;
    expect(compactResetCountdown(new Date(target).toISOString(), now)).toBe("15m");
  });
  it("130 min → 2h 10m", () => {
    const now = new Date("2026-01-01T00:00:00Z").getTime();
    const target = now + 130 * 60 * 1000;
    expect(compactResetCountdown(new Date(target).toISOString(), now)).toBe("2h 10m");
  });
  it("120 min (exact hour) → 2h", () => {
    const now = new Date("2026-01-01T00:00:00Z").getTime();
    const target = now + 120 * 60 * 1000;
    expect(compactResetCountdown(new Date(target).toISOString(), now)).toBe("2h");
  });
  it("3 days → 3d", () => {
    const now = new Date("2026-01-01T00:00:00Z").getTime();
    const target = now + 3 * 24 * 60 * 60 * 1000;
    expect(compactResetCountdown(new Date(target).toISOString(), now)).toBe("3d");
  });
});

describe("formatLocalResetTime", () => {
  it("null or invalid or past → null", () => {
    expect(formatLocalResetTime(null, 0)).toBeNull();
    expect(formatLocalResetTime("not-a-date", 0)).toBeNull();
    expect(formatLocalResetTime(new Date(1000).toISOString(), 2000)).toBeNull();
  });

  it("same calendar day → 'Today' + local time", () => {
    const now = new Date(2026, 0, 1, 10, 0, 0).getTime();
    const target = new Date(2026, 0, 1, 14, 30, 0);
    const result = formatLocalResetTime(target.toISOString(), now);
    const expected = target.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    expect(result).toBe(`Today ${expected}`);
  });

  it("within 6 days → weekday + time", () => {
    const now = new Date(2026, 0, 1, 10, 0, 0).getTime();
    const target = new Date(2026, 0, 3, 14, 30, 0);
    const result = formatLocalResetTime(target.toISOString(), now);
    const weekday = target.toLocaleDateString([], { weekday: "short" });
    const time = target.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    expect(result).toBe(`${weekday} ${time}`);
  });

  it("further out (>= 6 days) → month + day + time", () => {
    const now = new Date(2026, 0, 1, 10, 0, 0).getTime();
    const target = new Date(2026, 0, 20, 14, 30, 0);
    const result = formatLocalResetTime(target.toISOString(), now);
    const dateStr = target.toLocaleDateString([], { month: "short", day: "numeric" });
    const time = target.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    expect(result).toBe(`${dateStr}, ${time}`);
  });
});

describe("chipView", () => {
  it("null usedPct → nodata with — (never 0%)", () => {
    const v = chipView(win({ usedPct: null }), 0);
    expect(v.kind).toBe("nodata");
    expect(v.pctText).toBe("—");
    expect(v.pct).toBeNull();
  });
  it("no window → nodata", () => {
    const v = chipView(undefined, 0);
    expect(v.kind).toBe("nodata");
    expect(v.pctText).toBe("—");
  });
  it("past resetsAt → reset", () => {
    const v = chipView(win({ usedPct: 42, resetsAt: new Date(1000).toISOString() }), 2000);
    expect(v.kind).toBe("reset");
    expect(v.pctText).toBe("reset");
  });
  it("usedPct 100 → limit", () => {
    const v = chipView(win({ usedPct: 100 }), 0);
    expect(v.kind).toBe("limit");
    expect(v.pctText).toBe("100%");
  });
  it("usedPct 90 → warn with ! glyph", () => {
    const v = chipView(win({ usedPct: 90 }), 0);
    expect(v.kind).toBe("warn");
    expect(v.glyph).toBe("!");
    expect(v.pctText).toBe("90%");
  });
  it("asOf 31 min old → dim with asOfLabel", () => {
    const now = 31 * 60 * 1000;
    const v = chipView(win({ usedPct: 42, asOf: new Date(0).toISOString() }), now);
    expect(v.dim).toBe(true);
    expect(v.asOfLabel).toBeTruthy();
  });
  it("status error with value → dim + reason", () => {
    const v = chipView(win({ usedPct: 42, status: "error" }), 0);
    expect(v.dim).toBe(true);
    expect(v.reason).toBeTruthy();
  });
});

describe("harnessLabel", () => {
  it("uses each CLI's display name", () => {
    expect(harnessLabel("claude")).toBe("Claude");
    expect(harnessLabel("codex")).toBe("Codex");
    expect(harnessLabel("agy")).toBe("Antigravity");
    expect(harnessLabel("opencode")).toBe("OpenCode");
    expect(harnessLabel("grok")).toBe("Grok Build");
  });

  it("labels the muse harness 'Muse Code'", () => {
    expect(harnessLabel("muse")).toBe("Muse Code");
  });
});

describe("statusReason", () => {
  it("ok → null; others map", () => {
    expect(statusReason("ok", null)).toBeNull();
    expect(statusReason("not_installed", null)).toBe("Not installed");
    expect(statusReason("signed_out", null)).toBe("Signed out. Sign in from Settings.");
    expect(statusReason("no_plan_limits", null)).toContain("No plan limits");
    expect(statusReason("no_plan_limits", null)).toContain("setup-token");
    expect(statusReason("no_data", null)).toBe("No data yet");
    expect(statusReason("error", "boom")).toBe("boom");
    expect(statusReason("error", null)).toBe("Couldn't read limit");
    expect(statusReason("unsupported", null)).toBe("Not supported");
  });
});

describe("ariaLabel", () => {
  it("includes harness, window, percent, reset", () => {
    const now = new Date("2026-01-01T00:00:00Z").getTime();
    const w = win({ usedPct: 42, resetsAt: new Date(now + 130 * 60 * 1000).toISOString() });
    const v = chipView(w, now);
    const label = ariaLabel("claude", w, v, now);
    expect(label).toContain("Claude");
    expect(label).toContain("five hour limit");
    expect(label).toContain("42 percent used");
    expect(label).toContain("resets");
  });

  it("uses the friendly window label for agy", () => {
    const now = new Date("2026-01-01T00:00:00Z").getTime();
    const w = win({ harness: "agy", windowId: "gemini_5h", usedPct: 42, resetsAt: new Date(now + 130 * 60 * 1000).toISOString() });
    const v = chipView(w, now);
    const label = ariaLabel("agy", w, v, now);
    expect(label).toContain("Antigravity");
    expect(label).toContain("Gemini · 5h limit");
    expect(label).not.toContain("gemini 5h limit");
  });
});

describe("generic claude buckets", () => {
  it("prefers the daemon label, then a readable id fallback; plan ids stay unlabelled", () => {
    expect(windowLabel("claude", "seven_day:model:fable", "Fable")).toBe("Fable");
    expect(windowLabel("claude", "iguana_necktie")).toBe("iguana necktie");
    expect(windowLabel("claude", "seven_day:model:fable")).toBe("seven day · model · fable");
    expect(windowLabel("claude", "five_hour")).toBeNull();
    expect(windowLabel("claude", "seven_day", null)).toBeNull();
  });

  it("derives a weekly cadence for scoped seven_day ids", () => {
    expect(cadenceFromWindowId("seven_day:model:fable")).toBe(10080);
    expect(cadenceFromWindowId("iguana_necktie")).toBeNull();
  });

  it("formats dollar buckets distinctly and leaves percent buckets alone", () => {
    expect(dollarsText(null)).toBeNull();
    expect(dollarsText(undefined)).toBeNull();
    expect(dollarsText({ limit: null, used: 3 })).toBeNull();
    expect(dollarsText({ limit: 250 })).toBe("$250 cap");
    expect(dollarsText({ limit: 250, used: 1.1673 })).toBe("$1.17 of $250");
    expect(dollarsText({ limit: 250, remaining: 248.5 })).toBe("$248.50 left of $250");
  });
});

describe("chipView tiny values", () => {
  const base = { harness: "claude", windowId: "x", cadenceMinutes: null, resetsAt: null, asOf: new Date().toISOString(), status: "ok" as const };
  it("shows <1% for a real value under one percent, 0% only for a true zero", () => {
    const now = Date.now();
    expect(chipView({ ...base, usedPct: 0.47 }, now).pctText).toBe("<1%");
    expect(chipView({ ...base, usedPct: 0 }, now).pctText).toBe("0%");
    expect(chipView({ ...base, usedPct: 1.4 }, now).pctText).toBe("1%");
  });
});

describe("rowTitle", () => {
  it("titles plan windows from their cadence", () => {
    expect(rowTitle("claude", "five_hour", null, 300)).toBe("5-hour");
    expect(rowTitle("claude", "seven_day", null, 10080)).toBe("Weekly");
    expect(rowTitle("codex", "primary", null, 43200)).toBe("Monthly");
    expect(rowTitle("codex", "secondary", null, 2880)).toBe("2-day");
  });

  it("falls back to the window id's cadence, then the id itself", () => {
    expect(rowTitle("claude", "five_hour", null, null)).toBe("5-hour");
    expect(rowTitle("codex", "primary", null, null)).toBe("Primary");
  });

  it("prefers a daemon label or a known agy label", () => {
    expect(rowTitle("claude", "seven_day:model:fable", "Fable", 10080)).toBe("Fable");
    expect(rowTitle("agy", "gemini_5h", null, 300)).toBe("Gemini · 5h");
  });
});

describe("Grok limits", () => {
  it("labels its separate windows", () => {
    expect(windowLabel("grok", "plan", "Weekly plan")).toBe("Weekly plan");
    expect(windowLabel("grok", "pay_as_you_go", "Pay as you go")).toBe("Pay as you go");
  });
});
