import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMockApi } from "@/api/mock";
import type { ApiInstance } from "@/api";
import { useServerStore } from "@/hooks/useServerStore";
import { useVibesStore } from "@/store/vibesStore";
import { NewVibeDialog } from "./NewVibeDialog";
import { VibePage } from "./VibePage";
import { previewVibeFolder, tildePath } from "./vibeModel";

const toast = vi.hoisted(() => vi.fn());
vi.mock("@/lib/toast", () => ({ showToast: toast }));

vi.mock("@/components/draft/LocalDraftComposer", () => ({ LocalDraftComposer: () => null }));

const phone = vi.hoisted(() => ({ on: false }));
vi.mock("@/hooks/useIsMobile", () => ({ useIsMobile: () => phone.on }));

async function setup() {
  const api = createMockApi() as unknown as ApiInstance;
  const vibe = await api.createVibe({ name: "Research", icon: "beep", defaultCli: "claude" });
  useVibesStore.getState().setVibes([vibe]);
  return { api, vibe };
}

const renderPage = (api: ApiInstance, vibeId: string) =>
  render(
    <MemoryRouter initialEntries={[`/vibes/${vibeId}`]}>
      <Routes>
        <Route path="/vibes/:id" element={<VibePage api={api} vibeId={vibeId} />} />
        <Route path="/vibes" element={<div>vibes list</div>} />
      </Routes>
    </MemoryRouter>,
  );

beforeEach(() => {
  useVibesStore.setState({ vibes: [], loaded: false, external: {} });
  useServerStore.setState({ sessions: [] });
  phone.on = false;
});

describe("previewVibeFolder", () => {
  it("adds a suffix when another Vibe holds the slug", () => {
    expect(previewVibeFolder("My Notes!", [])).toEqual({ path: "~/vibes/my-notes", taken: false });
    expect(previewVibeFolder("x", [{ folder: "/home/u/vibes/x" }, { folder: "~/vibes/x-2" }])).toEqual({
      path: "~/vibes/x-3",
      taken: true,
    });
  });
});

describe("Vibe journeys", () => {
  it("creates a Vibe with a bot icon", async () => {
    const api = createMockApi() as unknown as ApiInstance;
    const onClose = vi.fn();
    render(
      <MemoryRouter>
        <NewVibeDialog api={api} onClose={onClose} />
      </MemoryRouter>,
    );
    await userEvent.type(screen.getByPlaceholderText("Research"), "Planner");
    await userEvent.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(useVibesStore.getState().vibes[0]).toMatchObject({ name: "Planner", folder: "~/vibes/planner" });
  });

  it("adds a memory entry, then deletes the Vibe after showing what is erased", async () => {
    const { api, vibe } = await setup();
    renderPage(api, vibe.id);

    await userEvent.click(await screen.findByRole("button", { name: "Add a memory" }));
    await userEvent.type(screen.getByLabelText("New memory entry"), "likes short answers");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("1 entry · 1/200 lines")).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "More for Research" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Delete Vibe…" }));
    expect(await screen.findByText(/1 memory and 0 topics/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Delete Research" }));
    expect(await screen.findByText("vibes list")).toBeInTheDocument();
  });

  it("on a phone, opens the folder's files full screen and comes back", async () => {
    phone.on = true;
    const { api, vibe } = await setup();
    renderPage(api, vibe.id);

    await userEvent.click(await screen.findByRole("button", { name: "Browse files and artifacts" }));
    expect(await screen.findByRole("dialog", { name: "Files of Research" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Back to the Vibe" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Files of Research" })).not.toBeInTheDocument());
    expect(screen.getByRole("button", { name: "Browse files and artifacts" })).toBeInTheDocument();
  });

  it("on a phone, Escape closes the files view wherever focus is, unless something else took it", async () => {
    phone.on = true;
    const { api, vibe } = await setup();
    renderPage(api, vibe.id);

    await userEvent.click(await screen.findByRole("button", { name: "Browse files and artifacts" }));
    const dialog = await screen.findByRole("dialog", { name: "Files of Research" });
    (document.activeElement as HTMLElement).blur();

    const taken = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    taken.preventDefault();
    act(() => void document.body.dispatchEvent(taken));
    expect(dialog).toBeInTheDocument();

    fireEvent.keyDown(document.body, { key: "Escape" });
    await waitFor(() => expect(dialog).not.toBeInTheDocument());
  });

  it("removes a topic with Undo, without refetching the deleted one", async () => {
    const { api, vibe } = await setup();
    await api.putVibeTopic(vibe.id, "tools", "tmux and zellij");
    // The daemon reports the write (a new `vibe` object) before the delete request resolves.
    const remove = api.deleteVibeTopic.bind(api);
    api.deleteVibeTopic = async (id, name) => {
      const result = await remove(id, name);
      act(() => useVibesStore.getState().setVibes([{ ...vibe }]));
      return result;
    };
    const get = vi.spyOn(api, "getVibeTopic");
    renderPage(api, vibe.id);

    await userEvent.click(await screen.findByRole("button", { name: /^tools/ }));
    await userEvent.click(await screen.findByRole("button", { name: "Remove" }));
    await waitFor(() => expect(toast).toHaveBeenLastCalledWith("Removed topic tools.", expect.objectContaining({ action: expect.anything() })));
    expect(get).toHaveBeenCalledTimes(1);
  });
});

describe("tildePath", () => {
  it("shortens a home directory and leaves other paths alone", () => {
    expect(tildePath("/home/u/vibes/x")).toBe("~/vibes/x");
    expect(tildePath("/Users/u/vibes/x")).toBe("~/vibes/x");
    expect(tildePath("/srv/vibes/x")).toBe("/srv/vibes/x");
  });
});
