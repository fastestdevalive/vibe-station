import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, it, expect } from "vitest";
import type { SupportedCli } from "@/api/types";
import { askCaveatsOf, askUnsupportedOf } from "./AskCaveat";
import { PermissionChip } from "./PermissionChip";

const CAVEAT = "Asks before shell commands only.";

function chip(over: Partial<React.ComponentProps<typeof PermissionChip>>) {
  return (
    <PermissionChip
      effectiveLevel="ask"
      permissionChoice="ask"
      inheritLabel="Use default"
      onSelectChoice={() => undefined}
      {...over}
    />
  );
}

describe("Ask caveat", () => {
  it("shows the caveat in the permissions popover when Ask is in effect", async () => {
    render(chip({ askCaveat: CAVEAT }));
    await userEvent.click(screen.getByRole("button", { name: /Permissions/ }));
    expect(screen.getByRole("note")).toHaveTextContent(CAVEAT);
  });

  it("shows nothing for Auto-approve, an unsupported Ask, or a harness without a caveat", async () => {
    const { rerender } = render(chip({ askCaveat: CAVEAT, effectiveLevel: "auto_approve" }));
    await userEvent.click(screen.getByRole("button", { name: /Permissions/ }));
    expect(screen.queryByRole("note")).toBeNull();
    rerender(chip({ askCaveat: CAVEAT, cannotAskReason: "Can't ask here." }));
    expect(screen.queryByRole("note")).toBeNull();
    rerender(chip({ askCaveat: null }));
    expect(screen.queryByRole("note")).toBeNull();
  });

  it("collects distinct caveats from supported cells only", () => {
    const base = { id: "agy", supportsJson: true } as SupportedCli;
    expect(
      askCaveatsOf([
        { ...base, askCaveatJson: CAVEAT },
        { ...base, askCaveatJson: CAVEAT },
        { ...base, askCaveatTmux: "ignored", askUnsupportedTmux: "can't ask" },
        { ...base },
      ]),
    ).toEqual([CAVEAT]);
    expect(askCaveatsOf(null)).toEqual([]);
  });

  it("ignores the Rich Chat cell of a harness that has no Rich Chat", () => {
    const pi = { id: "pi", supportsJson: false, askUnsupportedJson: "pi only runs in Terminal." } as SupportedCli;
    expect(askUnsupportedOf([pi])).toEqual([]);
    expect(askUnsupportedOf([{ ...pi, supportsJson: true }])).toEqual(["pi only runs in Terminal."]);
    expect(askCaveatsOf([{ ...pi, askUnsupportedJson: undefined, askCaveatJson: CAVEAT }])).toEqual([]);
  });
});
