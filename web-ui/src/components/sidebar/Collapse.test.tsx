import { act, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Collapse } from "./Collapse";

type Anim = { onfinish: (() => void) | null; cancel: () => void };

const tree = (open: boolean) => (
  <Collapse open={open}>
    <div className="tree-row">row</div>
  </Collapse>
);

describe("Collapse unmount timing", () => {
  afterEach(() => {
    delete (Element.prototype as { animate?: unknown }).animate;
  });

  it("unmounts at once without WAAPI", () => {
    const view = render(tree(true));
    view.rerender(tree(false));
    expect(screen.queryByText("row")).toBeNull();
  });

  it("keeps the rows, inert, until the close finishes; reopening keeps them", () => {
    const anims: Anim[] = [];
    Element.prototype.animate = function () {
      const a: Anim = { onfinish: null, cancel: () => (a.onfinish = null) };
      anims.push(a);
      return a as unknown as Animation;
    };
    const view = render(tree(true));
    expect(anims).toHaveLength(0);

    view.rerender(tree(false));
    expect(screen.getByText("row").closest("[inert]")).not.toBeNull();
    const closing = anims[0]!;
    view.rerender(tree(true));
    expect(closing.onfinish).toBeNull();
    expect(screen.getByText("row").closest("[inert]")).toBeNull();

    anims.length = 0;
    view.rerender(tree(false));
    act(() => anims[0]!.onfinish!());
    expect(screen.queryByText("row")).toBeNull();
  });
});
