import { describe, expect, it } from "vitest";
import { mutationEntryDefaultOpen } from "./toolEntryDefaults";

describe("mutationEntryDefaultOpen", () => {
  it("expands mutation rows when compact is off", () => {
    expect(
      mutationEntryDefaultOpen({
        compactToolBlocks: false,
        isBash: false,
        isReadOnly: false,
        isMutation: true,
      }),
    ).toBe(true);
  });

  it("collapses mutation rows when compact is on", () => {
    expect(
      mutationEntryDefaultOpen({
        compactToolBlocks: true,
        isBash: false,
        isReadOnly: false,
        isMutation: true,
      }),
    ).toBe(false);
  });

  it("keeps bash rows collapsed regardless of compact", () => {
    expect(
      mutationEntryDefaultOpen({
        compactToolBlocks: false,
        isBash: true,
        isReadOnly: false,
        isMutation: true,
      }),
    ).toBe(false);
  });

  it("keeps read-only rows collapsed regardless of compact", () => {
    expect(
      mutationEntryDefaultOpen({
        compactToolBlocks: false,
        isBash: false,
        isReadOnly: true,
        isMutation: false,
      }),
    ).toBe(false);
  });
});