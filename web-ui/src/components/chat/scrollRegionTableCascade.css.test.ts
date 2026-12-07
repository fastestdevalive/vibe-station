import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// chat.css makes `.chat-bubble--assistant .workspace-markdown-preview table` a block scroller; the
// ScrollRegion's table reset must out-rank it (equal specificity + later load order = chat.css wins).
describe("ScrollRegion table cascade", () => {
  it("the region's table rule is scoped under .chat-bubble--assistant so it out-ranks chat.css", () => {
    const css = readFileSync(join(__dirname, "scrollRegion.css"), "utf8");
    expect(css).toMatch(/\.chat-bubble--assistant \.scroll-region--md > \.scroll-region__scroller > table \{[^}]*display: table;[^}]*overflow: visible;/s);
  });
});
