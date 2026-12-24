import { describe, expect, it } from "vitest";
import type { PrStatus } from "@/api/types";
import { badgeFor } from "./statusBadge";

const pr = (state: PrStatus["state"]): PrStatus => ({ state, checkedAt: "" });
const open = pr("open");
const merged = pr("merged");
/** The matrix's "draft / closed / none / unset" group. */
const others = [pr("draft"), pr("closed"), pr("none"), null];
const all = [open, merged, ...others];

const b = (shape: string, tone: string) => ({ shape, tone });

describe("badgeFor: every row of docs/STATUS-INDICATORS.md", () => {
  it("needs_approval is red on any PR", () => {
    for (const p of all) expect(badgeFor("needs_approval", p)).toEqual(b("alert", "red"));
  });
  it("working spins on any PR, tinted only by open/merged", () => {
    expect(badgeFor("working", open)).toEqual(b("spinner", "green"));
    expect(badgeFor("working", merged)).toEqual(b("spinner", "purple"));
    for (const p of others) expect(badgeFor("working", p)).toEqual(b("spinner", "fg"));
  });
  it("not_started wins over any PR", () => {
    for (const p of all) expect(badgeFor("spawning", p)).toEqual(b("starting", "muted"));
  });
  it.each(["waiting_for_human", "idle"] as const)("%s: PR beats it", (status) => {
    expect(badgeFor(status, open)).toEqual(b("dot", "green"));
    expect(badgeFor(status, merged)).toEqual(b("check", "purple"));
    for (const p of others) {
      expect(badgeFor(status, p)).toEqual(status === "idle" ? null : b("alert", "red"));
    }
  });
  it.each(["done", "exited"] as const)("%s keeps its mark and inherits the PR colour", (status) => {
    expect(badgeFor(status, open)).toEqual(b(status, "green"));
    expect(badgeFor(status, merged)).toEqual(b(status, "purple"));
    for (const p of others) expect(badgeFor(status, p)).toEqual(b(status, "muted"));
  });
  it("none (drafting, or a place with no agent) shows only the branch PR", () => {
    expect(badgeFor("none", open)).toEqual(b("dot", "green"));
    expect(badgeFor("none", merged)).toEqual(b("check", "purple"));
    for (const p of others) expect(badgeFor("none", p)).toBeNull();
  });
});
