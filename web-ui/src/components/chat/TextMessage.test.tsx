import { describe, it, expect, vi } from "vitest";
import { render, fireEvent, waitFor } from "@testing-library/react";
import { TextMessage } from "./TextMessage";
import { ThinkingBlock } from "./ThinkingBlock";
import { FindMarksProvider } from "./find/FindMarksContext";
import type { ApiInstance } from "@/api";

/** 7B.10 — a sent user message carries the internal `{/name args}` encoding.
 *  It must never surface a brace, and the skill name must read differently
 *  from its arguments. */
describe("TextMessage — sent skill tokens", () => {
  it("renders a token as a chip with separately styled name and args", () => {
    const { container } = render(
      <TextMessage role="user" text="Can you use {/code-review high --fix} to do this." />,
    );
    const chip = container.querySelector(".chat-msg-skill");
    expect(chip).not.toBeNull();
    expect(chip?.querySelector(".chat-msg-skill__name")?.textContent).toBe("/code-review");
    expect(chip?.querySelector(".chat-msg-skill__args")?.textContent).toBe("high --fix");
    // Prose survives on both sides, and no brace leaks.
    expect(container.textContent).toBe("Can you use /code-review high --fix to do this.");
    expect(container.textContent).not.toContain("{");
  });

  it("renders a token with no args without an empty args span", () => {
    const { container } = render(<TextMessage role="user" text="Also use {/simplify}." />);
    expect(container.querySelector(".chat-msg-skill__name")?.textContent).toBe("/simplify");
    expect(container.querySelector(".chat-msg-skill__args")).toBeNull();
    expect(container.textContent).toBe("Also use /simplify.");
  });

  it("renders TWO tokens mid-sentence, each independently", () => {
    const { container } = render(
      <TextMessage
        role="user"
        text="Use {/code-review high} to do this. Also use {/simplify fast}."
      />,
    );
    const chips = container.querySelectorAll(".chat-msg-skill");
    expect(chips.length).toBe(2);
    expect(chips[0]?.querySelector(".chat-msg-skill__name")?.textContent).toBe("/code-review");
    expect(chips[1]?.querySelector(".chat-msg-skill__args")?.textContent).toBe("fast");
  });

  it("unescapes a literal brace and does NOT treat it as a token", () => {
    const { container } = render(<TextMessage role="user" text={"a \\{ literal brace"} />);
    expect(container.querySelector(".chat-msg-skill")).toBeNull();
    expect(container.textContent).toBe("a { literal brace");
  });

  it("leaves an assistant message to the markdown renderer (no chip styling)", () => {
    const { container } = render(<TextMessage role="assistant" text="Use {/code-review high}." />);
    expect(container.querySelector(".chat-msg-skill")).toBeNull();
  });
});

describe("TextMessage — HTML rendering (4.T3)", () => {
  it("renders an assistant html fence as a sandboxed iframe", () => {
    const { container } = render(
      <TextMessage role="assistant" text={"```html\n<h1>Hi</h1>\n```"} />,
    );
    const iframe = container.querySelector("iframe");
    expect(iframe).toBeTruthy();
    expect(iframe?.getAttribute("srcdoc")).toContain("<h1>Hi</h1>");
  });

  it("renders a thinking block html fence as a code block, never an iframe", () => {
    // ThinkingBlock.tsx:90 omits renderHtml (Decision 9), so even when open a
    // closed html fence stays a plain code block.
    const { container } = render(
      <ThinkingBlock defaultOpen text={"```html\n<h1>Hi</h1>\n```"} startedTs="2024-01-01T00:00:00.000Z" />,
    );
    expect(container.querySelector("iframe")).toBeNull();
    expect(container.querySelector(".workspace-md-code-block")).toBeTruthy();
  });

  it("never reaches StreamingMarkdown for a user message (no iframe)", () => {
    const { container } = render(
      <TextMessage role="user" text={"```html\n<h1>Hi</h1>\n```"} />,
    );
    expect(container.querySelector("iframe")).toBeNull();
  });
});

describe("TextMessage action row", () => {
  it("shows copy + time under a user bubble, with no tap-time overlay", () => {
    const { container } = render(<TextMessage role="user" text="hi" ts="2026-10-22T14:32:00Z" />);
    expect(container.querySelector(".chat-actions--user .chat-actions__copy")).not.toBeNull();
    expect(container.querySelector(".chat-actions__meta")).not.toBeNull();
    expect(container.querySelector(".chat-bubble__time")).toBeNull();
    expect(container.querySelector(".chat-bubble--clickable")).toBeNull();
  });

  it("copies the sent text plus attachment names", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    const att = [{ id: "1", name: "a.png", path: "/a", size: 1, mime: "image/png" }, { id: "2", name: "b.txt", path: "/b", size: 1, mime: "text/plain" }];
    const { container } = render(<TextMessage role="user" text="see {/x}" attachments={att} ts="2026-10-22T14:32:00Z" />);
    fireEvent.click(container.querySelector(".chat-actions__copy")!);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("see {/x}\n\nAttachments: a.png, b.txt"));
    await waitFor(() => expect(container.querySelector(".chat-actions__sr")!.textContent).toBe("Copied"));
  });

  it("pending bubbles show no time; queued shows Queued; cancelled has no row; assistant has none", () => {
    const pending = render(<TextMessage role="user" text="hi" ts="2026-10-22T14:32:00Z" pending />).container;
    expect(pending.querySelector(".chat-actions__meta")).toBeNull();
    const queued = render(<TextMessage role="user" text="hi" queued />).container;
    expect(queued.querySelector(".chat-actions__meta")?.textContent).toBe("Queued");
    const cancelled = render(<TextMessage role="user" text="hi" ts="2026-10-22T14:32:00Z" noActions />).container;
    expect(cancelled.querySelector(".chat-actions")).toBeNull();
    const agent = render(<TextMessage role="assistant" text="yo" ts="2026-10-22T14:32:00Z" />).container;
    expect(agent.querySelector(".chat-actions")).toBeNull();
  });
});

describe("TextMessage — sent mention tokens (1.T9)", () => {
  it("user text with a mention token renders .chat-mention-chip and no literal {@", () => {
    const { container } = render(
      <TextMessage role="user" text={'Check {@file ["src/app.tsx","app.tsx"]} and {@agent ["s1","Agent Smith"]}'} />,
    );
    const chips = container.querySelectorAll(".chat-mention-chip");
    expect(chips.length).toBe(2);
    expect(chips[0]?.getAttribute("data-kind")).toBe("file");
    expect(chips[0]?.getAttribute("data-mention-id")).toBe("src/app.tsx");
    expect(chips[1]?.getAttribute("data-mention-id")).toBe("s1");
    expect(chips[0]?.querySelector(".chat-mention-chip__label")?.textContent).toBe("app.tsx");
    expect(chips[1]?.getAttribute("data-kind")).toBe("agent");
    expect(chips[1]?.querySelector(".chat-mention-chip__label")?.textContent).toBe("Agent Smith");
    expect(container.textContent).not.toContain("{@");
  });
});

describe("TextMessage — find highlights", () => {
  it("with a find context a user bubble marks hits", () => {
    const { container } = render(
      <FindMarksProvider terms={["hello"]} scope="messages">
        <TextMessage role="user" text="hello world" />
      </FindMarksProvider>,
    );
    const marks = container.querySelectorAll("mark.find-hit");
    expect(marks.length).toBe(1);
    expect(marks[0]?.textContent).toBe("hello");
  });
});
describe("TextMessage — links (Phase 4)", () => {
  it("4.T8 — assistant message containing src/a.ts (with api + worktreeId) renders an <a>; user bubble renders none; renders without Router", () => {
    const mockApi = {
      resolveLink: vi.fn(),
    };
    const { container: assistantContainer } = render(
      <TextMessage
        role="assistant"
        text="Check src/a.ts for details"
        api={mockApi as unknown as ApiInstance}
        worktreeId="wt1"
      />
    );
    const a = assistantContainer.querySelector("a");
    expect(a).toBeTruthy();
    expect(a?.textContent).toBe("src/a.ts");

    const { container: userContainer } = render(
      <TextMessage
        role="user"
        text="Check src/a.ts for details"
        api={mockApi as unknown as ApiInstance}
        worktreeId="wt1"
      />
    );
    expect(userContainer.querySelector("a")).toBeNull();
  });
});
