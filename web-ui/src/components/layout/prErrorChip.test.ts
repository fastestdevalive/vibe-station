import { describe, expect, it } from "vitest";
import type { PrStatus } from "@/api/types";
import { prErrorChipLabel } from "./prErrorChip";

const status = (over: Partial<PrStatus>): PrStatus => ({
  state: "none",
  checkedAt: "2026-01-01T00:00:00.000Z",
  ...over,
});

describe("prErrorChipLabel", () => {
  it("is silent for healthy, unsupported and transient statuses", () => {
    expect(
      prErrorChipLabel([
        null,
        status({}),
        status({ errorKind: "unsupported" }),
        status({ errorKind: "transient" }),
      ]),
    ).toBeNull();
  });

  it("names a signed-out forge once however many worktrees it covers", () => {
    const gitlab = status({ errorKind: "no_credentials", provider: "gitlab" });
    expect(prErrorChipLabel([gitlab, gitlab, gitlab])).toBe(
      "PR status unavailable — sign in to GitLab",
    );
  });

  it("lists both forges and counts per-repo failures separately", () => {
    expect(
      prErrorChipLabel([
        status({ errorKind: "no_credentials", provider: "gitlab" }),
        status({ errorKind: "no_credentials", provider: "github" }),
        status({ errorKind: "auth", provider: "github" }),
        status({ errorKind: "not_found", provider: "gitlab" }),
      ]),
    ).toBe("PR status unavailable — sign in to GitHub and GitLab; check access for 2 worktrees");
  });
});
