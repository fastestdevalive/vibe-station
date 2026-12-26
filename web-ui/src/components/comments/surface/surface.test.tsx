import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { useUnfinishedStore } from "../data/unfinished";
import { useCommentStore } from "../data/useCommentStore";
import { useCommentsListStore } from "../data/useCommentsListStore";
import { FixtureTab } from "./fixture/FixtureTab";
import { createFixtureSurface } from "./fixture/fixtureSurface";
import { createFixtureApi, seedFixture } from "./fixture/seed";

const layer = () => screen.getByTestId("comment-layer").firstElementChild as HTMLElement;

/** jsdom has no layout: the page sits at 0,0, so client coordinates are page coordinates. */
function click(x: number, y: number) {
  fireEvent.pointerDown(layer(), { clientX: x, clientY: y, button: 0 });
  fireEvent.pointerUp(layer(), { clientX: x, clientY: y, button: 0 });
}

async function addComment(text: string) {
  const field = await screen.findByRole("textbox", { name: /New comment on/ });
  fireEvent.change(field, { target: { value: text } });
  const add = screen.getByRole("button", { name: "Add comment" });
  await waitFor(() => expect(add).toBeEnabled());
  fireEvent.click(add);
}

describe("comment overlay kit on the fixture surface", () => {
  beforeEach(() => {
    localStorage.clear();
    useCommentStore.getState().reset();
    useCommentsListStore.setState({ byScope: {} });
    useUnfinishedStore.setState({ items: [] });
  });

  it("pick → box → add → pin, then a second comment on the same element merges", async () => {
    render(<FixtureTab initialListOpen />);
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));

    click(30, 120); // the "Time zone" field
    await addComment("Show the city list");
    await screen.findByRole("button", { name: "Comment 1, open: Show the city list" });
    const list = screen.getByRole("region", { name: "Comments" });
    expect(within(list).getByText("Field")).toBeInTheDocument();
    // Attached to the agent: the composer shows it.
    expect(screen.getByText("1 comment attached")).toBeInTheDocument();

    click(30, 120);
    await addComment("And sort it");
    const joined = await screen.findByRole("button", { name: "2 comments: 1, 2" });
    expect(joined).toHaveTextContent("1+1");
    // Each click opens the next.
    fireEvent.click(joined);
    expect(screen.getByRole("dialog", { name: "Comment 1" })).toBeInTheDocument();
    fireEvent.click(joined);
    expect(screen.getByRole("dialog", { name: "Comment 2" })).toBeInTheDocument();
  });

  it("freezes while writing, and asks before Esc throws text away", async () => {
    const surface = createFixtureSurface();
    render(<FixtureTab surface={surface} />);
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    click(200, 400); // nothing there: a point
    const field = await screen.findByRole("textbox", { name: /New comment on/ });
    expect(surface.frozen()).toBe(true);
    await waitFor(() => expect(screen.getByText("Point")).toBeInTheDocument());

    fireEvent.change(field, { target: { value: "here" } });
    fireEvent.keyDown(field, { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(surface.frozen()).toBe(false);
  });

  it("the box moves the pick to the containing element and keeps the text", async () => {
    render(<FixtureTab />);
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    click(30, 120); // the "Time zone" field, inside the "Notifications" group
    const field = await screen.findByRole("textbox", { name: "New comment on Field" });
    fireEvent.change(field, { target: { value: "all of these" } });
    fireEvent.click(await screen.findByRole("button", { name: "Comment on the containing element" }));
    expect(await screen.findByRole("textbox", { name: "New comment on Group" })).toHaveValue("all of these");
  });

  it("a drag picks a region", async () => {
    render(<FixtureTab />);
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    fireEvent.pointerDown(layer(), { clientX: 40, clientY: 300, button: 0 });
    fireEvent.pointerMove(layer(), { clientX: 140, clientY: 360 });
    fireEvent.pointerUp(layer(), { clientX: 140, clientY: 360 });
    await waitFor(() => expect(screen.getByText("Region")).toBeInTheDocument());
  });

  it("clamps a drag to the layer, and takes a thin drag as a click", async () => {
    render(<FixtureTab />);
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    layer().getBoundingClientRect = () => ({ left: 0, top: 0, right: 420, bottom: 640, width: 420, height: 640, x: 0, y: 0 }) as DOMRect;
    const drag = (from: [number, number], to: [number, number]) => {
      fireEvent.pointerDown(layer(), { clientX: from[0], clientY: from[1], button: 0 });
      fireEvent.pointerMove(layer(), { clientX: to[0], clientY: to[1] });
      fireEvent.pointerUp(layer(), { clientX: to[0], clientY: to[1] });
    };
    drag([200, 400], [300, 403]);
    await waitFor(() => expect(screen.getByText("Point")).toBeInTheDocument());
    drag([400, 600], [900, 900]);
    await waitFor(() => expect(screen.getByText("Region")).toBeInTheDocument());
    expect(document.querySelector(".cm-ob")).toHaveStyle({ width: "28px", height: "48px" });
  });

  it("edits only a draft: the field closes once the message is on its way", async () => {
    const api = createFixtureApi();
    await seedFixture(api);
    render(<FixtureTab api={api} initialListOpen />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Edit comment 3" }), { target: { value: "changed" } });
    act(() => void api.__commentThreads.send("sess-fixture", ["fx-2"], "turn-2"));
    await waitFor(() => expect(screen.queryByRole("textbox", { name: "Edit comment 3" })).not.toBeInTheDocument());
    expect(screen.queryByText("changed")).not.toBeInTheDocument();
  });

  it("keeps a comment whose target left the page: no pin, and its box says so", async () => {
    const api = createFixtureApi();
    const surface = createFixtureSurface();
    const turn = await seedFixture(api);
    render(<FixtureTab api={api} surface={surface} turn={turn} initialListOpen />);
    await screen.findByRole("button", { name: /^Comment 3, open/ });
    act(() => surface.remove("save"));
    expect(screen.queryByRole("button", { name: /^Comment 3, open/ })).not.toBeInTheDocument();
    const list = screen.getByRole("region", { name: "Comments" });
    fireEvent.click(within(list).getByRole("button", { name: /^Comment 3, / }));
    expect(await within(screen.getByRole("dialog", { name: "Comment 3" })).findByText(/Not on this page now\./)).toBeInTheDocument();
  });

  it("turn card: the agent's answer and resolve show, and a reply becomes a draft", async () => {
    const api = createFixtureApi();
    const turn = await seedFixture(api);
    render(<FixtureTab api={api} turn={turn} />);
    const card = await screen.findByRole("region", { name: "Replies to 2 comments" });
    expect(within(card).getByText("Replied")).toBeInTheDocument();
    expect(within(card).getByText("Resolved")).toBeInTheDocument();
    fireEvent.click(within(card).getByRole("button", { name: "Reply" }));
    fireEvent.change(within(card).getByRole("textbox"), { target: { value: "Names too" } });
    fireEvent.click(within(card).getByRole("button", { name: "Add reply" }));
    await within(card).findByText("Your reply is not sent yet");
  });

  it("typing a reply in the box keeps the focus there when the turn card opens its field", async () => {
    const api = createFixtureApi();
    const turn = await seedFixture(api);
    render(<FixtureTab api={api} turn={turn} initialListOpen />);
    const list = screen.getByRole("region", { name: "Comments" });
    fireEvent.click(await within(list).findByRole("button", { name: /^Comment 1, / }));
    const card = within(await screen.findByRole("dialog", { name: "Comment 1" })).getByRole("article", { name: "Comment 1, replied" });
    const field = within(card).getByRole("textbox", { name: "Reply to comment 1" });
    field.focus();
    fireEvent.change(field, { target: { value: "I" } });
    expect(within(screen.getByRole("region", { name: /^Replies to/ })).getByRole("textbox")).toHaveValue("I");
    expect(field).toHaveFocus();
  });

  it("walks the outline with Tab and Alt+Up / Alt+Down, and Enter comments on it", async () => {
    render(<FixtureTab />);
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    const press = async (key: string, altKey = false) => {
      await act(async () => void fireEvent.keyDown(layer(), { key, altKey }));
    };
    const outlined = () => document.querySelector(".cm-lab")?.textContent ?? "";
    expect(document.activeElement).toBe(layer());
    await press("Tab"); // Settings
    await press("Tab"); // Export data
    await press("Tab"); // Time zone
    await press("ArrowUp", true);
    expect(outlined()).toContain("Notifications");
    await press("ArrowDown", true);
    expect(outlined()).toContain("Time zone");
    await press("Enter");
    await addComment("by keyboard");
    await screen.findByRole("button", { name: "Comment 1, open: by keyboard" });
  });

  it("the list's Send button sends the attached drafts; detached, it asks who to attach to", async () => {
    render(<FixtureTab initialListOpen />);
    fireEvent.click(screen.getByRole("button", { name: "Comment" }));
    click(30, 120);
    await addComment("Show the city list");
    const list = screen.getByRole("region", { name: "Comments" });
    await within(list).findByRole("button", { name: /^Send 1 to (?!…)/ });
    fireEvent.click(within(list).getByRole("button", { name: "Choose where to send" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Detach" }));
    // The button is relabelled before the action that did it finishes, and stays disabled until then.
    const press = async (name: string | RegExp) => {
      const button = await within(list).findByRole("button", { name });
      await waitFor(() => expect(button).toBeEnabled());
      fireEvent.click(button);
    };
    await press("Attach 1 to…");
    fireEvent.click(screen.getByRole("menuitemradio"));
    await press(/^Send 1 to (?!…)/);
    // Nothing left to send: the footer goes.
    await waitFor(() => expect(within(list).queryByRole("button", { name: /^Send / })).not.toBeInTheDocument());
    expect(screen.queryByText("1 comment attached")).not.toBeInTheDocument();
  });
});
