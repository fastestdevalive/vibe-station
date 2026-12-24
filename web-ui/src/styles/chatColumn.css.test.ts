import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const css = readFileSync(resolve(__dirname, "chat.css"), "utf8");
const tokens = readFileSync(resolve(__dirname, "tokens.css"), "utf8");
const outline = readFileSync(resolve(__dirname, "../components/chat/outline/outline.css"), "utf8");

/** Body of the first rule whose selector list is exactly `selector`. */
function rule(src: string, selector: string): string {
  const re = new RegExp(`(?:^|\\n)${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\{([^}]*)\\}`);
  const m = re.exec(src);
  if (!m) throw new Error(`rule not found: ${selector}`);
  return m[1]!;
}

describe("chat column (Decision 9)", () => {
  it("the list and the footer take the SAME left/right edges from the one shared token set", () => {
    const list = rule(css, ".chat-message-list");
    expect(list).toMatch(/box-sizing:\s*border-box/);
    expect(list).toMatch(/padding-left:\s*calc\(var\(--chat-col-l\) \+ var\(--chat-msg-inset\)\)/);
    expect(list).toMatch(/padding-right:\s*calc\(var\(--chat-col-pad-r\) \+ var\(--chat-msg-inset\)\)/);
    expect(rule(css, ".chat-pane")).toMatch(/--chat-msg-inset:\s*12px/);
    const foot = rule(css, ".chat-pane__footer");
    expect(foot).toMatch(/box-sizing:\s*border-box/);
    expect(foot).toMatch(/padding-left:\s*var\(--chat-col-l\)/);
    expect(foot).toMatch(/padding-right:\s*var\(--chat-col-pad-r\)/);
  });

  it("one width token, fixed px, pane-width based (cqw) so a scrollbar cannot shift the edges", () => {
    const root = rule(tokens, ":root");
    const pane = rule(css, ".chat-pane");
    const w = /--chat-col-w:\s*([^;]+);/.exec(root)![1]!;
    expect(w).toMatch(/^\d+px$/);
    expect(pane).not.toMatch(/--chat-col-w:/);
    expect(pane).toMatch(/--chat-col-l:\s*max\(var\(--chat-gutter-left\),\s*calc\(\(100cqw - var\(--chat-col-w\)\) \/ 2\)\)/);
    expect(pane).toContain("--chat-col-vis: min(var(--chat-col-w)");
    expect(css).not.toContain("--chat-font-scale");
    expect(w).not.toMatch(/\d(em|rem|ch)\b/);
  });

  it("side gutters are an equal 16px (the turn chain is an overlay and reserves no space)", () => {
    const root = rule(tokens, ":root");
    expect(root).toMatch(/--chat-gutter-left:\s*16px/);
    expect(root).toMatch(/--chat-gutter-right:\s*16px/);
    expect(css).not.toMatch(/--chat-gutter-left:\s*(clamp|[2-9]\d)/);
  });

  it("terminal agent column shares --chat-col-w and side gutters with Rich Chat (no --term-col-w)", () => {
    const capped = rule(css, ".terminal-host.terminal-host--capped");
    expect(capped).toContain("align-self: center");
    expect(capped).toContain("width: min(var(--chat-col-w), calc(100% - var(--chat-gutter-left) - var(--chat-gutter-right)))");
    expect(css).not.toContain("--term-col-w");
  });

  it("no second width token anywhere (old --chat-col / --chat-composer-w are gone)", () => {
    const dock = readFileSync(resolve(__dirname, "../components/chat/dock/dock.css"), "utf8");
    for (const src of [css, dock]) {
      expect(src).not.toMatch(/--chat-composer-w/);
      expect(src).not.toMatch(/--chat-col\b(?!-)/);
    }
    expect(dock).not.toMatch(/max\(--chat|--chat-col-w/);
  });

  it("footer children, dock, and composer are border-box, full width of the column, with no own cap or inline padding", () => {
    const dock = readFileSync(resolve(__dirname, "../components/chat/dock/dock.css"), "utf8");
    expect(css).toMatch(/\.chat-pane__footer > \*:not\(\.channel-toggle-button\)\s*\{[^}]*box-sizing:\s*border-box;[^}]*width:\s*100%;[^}]*max-width:\s*none;[^}]*margin-inline:\s*0/);
    const d = rule(dock, ".chat-dock");
    expect(d).toMatch(/box-sizing:\s*border-box/);
    expect(d).toMatch(/width:\s*100%/);
    expect(d).toMatch(/padding-inline:\s*0/);
    expect(rule(css, ".chat-composer")).toMatch(/box-sizing:\s*border-box;[^]*padding:\s*var\(--chat-card-gap, 6px\) 0 var\(--space-3\)/);
    expect(rule(css, ".chat-composer__shell")).toMatch(/box-sizing:\s*border-box/);
  });

  it("has no wide-block bleed: the viewport defines no --chat-bleed", () => {
    expect(css).not.toContain("--chat-bleed");
  });

  it("wide blocks keep the column width and scroll inside", () => {
    const m = /^\.file-edit\s*\{([^}]*)\}/m.exec(css)!;
    expect(m[1]).toContain("width: 100%");
    expect(m[1]).toContain("max-width: 100%");
    expect(m[1]).toContain("min-width: 0");
    expect(m[1]).not.toContain("left: 50%");
    expect(css).toMatch(/\.chat-bubble--assistant \.workspace-md-code-block > pre,[^{]*\{[^}]*overflow-x: auto/);
  });

  it("tables keep their width (fit-content), cells keep 12ch, and scroll inside the block", () => {
    const t = /\.chat-bubble--assistant \.workspace-markdown-preview table\s*\{([^}]*)\}/g;
    const all = [...css.matchAll(t)].map((m) => m[1]).join("\n");
    expect(all).toContain("width: fit-content");
    expect(all).toContain("overflow-x: auto");
    const cell = /table th,\s*\.chat-bubble--assistant \.workspace-markdown-preview table td\s*\{([^}]*)\}/.exec(css)!;
    expect(cell[1]).toContain("min-width: 12ch");
    expect(cell[1]).toContain("overflow-wrap: normal");
  });

  it("centres the jump button on the column", () => {
    const body = rule(css, ".chat-jump-to-bottom");
    expect(body).toContain("left: 50%");
    expect(body).not.toMatch(/\bright:/);
  });

  it("never targets the beats rail and drops the dead composer CSS", () => {
    expect(css).not.toMatch(/\.chainbtn|\.ol\b/);
    expect(css).not.toContain(".chat-composer__stop-btn");
    expect(css).not.toContain("state-label--working");
  });

  it("leaves the beats-rail rule untouched", () => {
    const body = rule(outline, ".chainbtn");
    const hash = createHash("sha256").update(body.replace(/\s+/g, " ").trim()).digest("hex");
    expect(hash).toBe("35948e74de895c5278b394be699a9395d6c624227511907263b7ff46b5402fd8");
  });

  it("the draft composer box is exactly the chat composer's width (draft -> live morph)", () => {
    const draft = readFileSync(resolve(__dirname, "../components/draft/DraftComposer.css"), "utf8");
    const root = rule(tokens, ":root");
    const colW = /--chat-col-w:\s*([^;]+);/.exec(root)![1]!.trim();
    expect(rule(draft, ".draft-composer__stage-inner")).toContain(`width: min(${colW}, 100%)`);
    const gutter = /--chat-gutter-left:\s*([^;]+);/.exec(root)![1]!.trim();
    // The chat gutter plus the slot border the chat column sits inside (no draft is rendered in a slot).
    expect(rule(draft, ".draft-composer__body")).toMatch(
      new RegExp(`padding:\\s*var\\(--space-6\\) calc\\(${gutter} \\+ var\\(--agent-slot-border-w\\)\\)`),
    );
  });

  it("every draft insets its box like the agent pane slot it lands in, so the moving composer never changes width (M2)", () => {
    const draft = readFileSync(resolve(__dirname, "../components/draft/DraftComposer.css"), "utf8");
    // The slot's status border is the token the draft adds to its gutter.
    expect(rule(css, ".agent-pane-slot")).toContain("border: var(--agent-slot-border-w) solid transparent");
    // Tab drafts sit in a `.pane-shell`, /draft/* in the dashboard pane: neither is inside a slot, so the base does it.
    expect(rule(draft, ".draft-composer--short .draft-composer__body")).toContain(
      "padding: var(--space-3) calc(16px + var(--agent-slot-border-w)) var(--space-6)",
    );
    expect(draft).toContain("padding-inline: calc(8px + var(--agent-slot-border-w))");
    // The dashboard pane's own right border (`.pane`, workspace.css) is taken back out on that side.
    expect(rule(draft, ".pane-dashboard:not(:last-child) .draft-composer__body")).toContain(
      "padding-right: calc(16px + var(--agent-slot-border-w) - var(--border-width))",
    );
  });
});
