import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { LocalDraftComposer } from "./LocalDraftComposer";
import { createMockApi } from "@/api/mock";
import type { ApiInstance } from "@/api";
import type { Session } from "@/api/types";
import { useServerStore } from "@/hooks/useServerStore";
import { loadDraft } from "@/hooks/useComposerDraft";
import { getToast } from "@/lib/toast";
import { ensureDraftTextSync } from "@/components/draftsync";

// A textarea stand-in for the Lexical editor, which cannot be typed into under jsdom.
vi.mock("../chat/SkillEditor", async () => {
  const React = await import("react");
  return {
    SkillEditor: React.forwardRef(function Stub(
      props: { initialText?: string; onChangeText: (text: string) => void },
      ref: React.Ref<unknown>,
    ) {
      const [value, setValue] = React.useState(props.initialText ?? "");
      React.useImperativeHandle(ref, () => ({ setText: setValue, focus: () => {} }));
      return (
        <textarea
          aria-label="Prompt"
          value={value}
          onChange={(e) => {
            setValue(e.target.value);
            props.onChangeText(e.target.value);
          }}
        />
      );
    }),
  };
});

const parent: Session = {
  id: "p1",
  worktreeId: "wt-1",
  projectId: "proj-1",
  modeId: "m1",
  type: "agent",
  isMain: false,
  state: "idle",
  lifecycleState: "idle",
  tmuxName: "t-p1",
  createdAt: "2024-01-01T00:00:00.000Z",
};

beforeEach(() => {
  localStorage.clear();
  useServerStore.getState().replaceAll({ projects: [], worktrees: [], sessions: [parent] });
});

const renderRouted = (ui: Parameters<typeof render>[0]) => render(ui, { wrapper: MemoryRouter });

describe("LocalDraftComposer", () => {
  it("keeps the prompt in the new agent's composer when the first send fails", async () => {
    const api = createMockApi() as unknown as ApiInstance;
    const child: Session = { ...parent, id: "c1", parentSessionId: "p1" };
    vi.spyOn(api, "createSession").mockResolvedValue(child);
    vi.spyOn(api, "sendChat").mockRejectedValue(new Error("offline"));
    localStorage.setItem("vst:localDraft:subagent:p1", "check the new cut");
    const onStarted = vi.fn();
    renderRouted(
      <LocalDraftComposer
        api={api}
        target={{ kind: "subagent", parentSessionId: "p1" }}
        onStarted={onStarted}
      />,
    );

    await userEvent.click(screen.getByRole("button", { name: "Start subagent" }));

    await waitFor(() => expect(onStarted).toHaveBeenCalled());
    expect(loadDraft("c1")).toBe("check the new cut");
    expect(getToast()?.text).toContain("wasn't sent");
  });

  it("creates a subagent directly under its parent with heading and hint", async () => {
    const api = createMockApi() as unknown as ApiInstance;
    const directParent: Session = { ...parent, id: "p-direct", worktreeId: null };
    useServerStore.getState().replaceAll({ projects: [], worktrees: [], sessions: [directParent] });
    const create = vi.spyOn(api, "createDirectSession").mockResolvedValue({ ...directParent, id: "c2", parentSessionId: "p-direct" });
    localStorage.setItem("vst:localDraft:subagent:p-direct", "check the loudness");
    const onStarted = vi.fn();
    renderRouted(
      <LocalDraftComposer
        api={api}
        target={{ kind: "subagent", parentSessionId: "p-direct" }}
        onStarted={onStarted}
      />,
    );

    expect(screen.getByRole("heading", { name: /New subagent/ })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Start subagent" }));
    await waitFor(() => expect(onStarted).toHaveBeenCalled());
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ sourceAgentId: "p-direct", projectId: "proj-1" }));
  });

  it("shares a Vibe draft with other clients and keeps it when the create fails", async () => {
    const api = createMockApi() as unknown as ApiInstance;
    ensureDraftTextSync(api);
    const create = vi.spyOn(api, "createVibeChat").mockRejectedValue(new Error("no harness"));
    const text = async () => (await api.getDraftText("vibe:v1:d1")).text;
    await api.putDraftText("vibe:v1:d1", "from my phone", "phone");
    const view = renderRouted(
      <LocalDraftComposer api={api} target={{ kind: "vibe", vibeId: "v1", draftId: "d1" }} onStarted={vi.fn()} />,
    );
    const box = await screen.findByRole("textbox", { name: "Prompt" });
    await waitFor(() => expect(box).toHaveValue("from my phone"));

    // Another client's edit appears in this open box.
    await act(async () => {
      await api.putDraftText("vibe:v1:d1", "edited on my phone", "phone");
    });
    expect(box).toHaveValue("edited on my phone");

    await userEvent.click(screen.getByRole("button", { name: "Start agent" }));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("no harness"));
    expect(create).toHaveBeenCalled();
    expect(box).toHaveValue("edited on my phone");

    // What is typed here reaches the server (closing the box flushes it).
    await userEvent.type(box, "!");
    view.unmount();
    await waitFor(async () => expect(await text()).toBe("edited on my phone!"));
  });

  it("a successful Start empties the shared draft, with a save still pending", async () => {
    const api = createMockApi() as unknown as ApiInstance;
    ensureDraftTextSync(api);
    vi.spyOn(api, "createVibeChat").mockResolvedValue({ ...parent, id: "c3", vibeId: "v1", worktreeId: null });
    vi.spyOn(api, "sendChat").mockResolvedValue(undefined as never);
    await api.putDraftText("vibe:v1:d1", "plan it", "phone");
    const onStarted = vi.fn();
    const view = renderRouted(
      <LocalDraftComposer api={api} target={{ kind: "vibe", vibeId: "v1", draftId: "d1" }} onStarted={onStarted} />,
    );
    const box = await screen.findByRole("textbox", { name: "Prompt" });
    await waitFor(() => expect(box).toHaveValue("plan it"));

    await userEvent.type(box, "!");
    await userEvent.click(screen.getByRole("button", { name: "Start agent" }));
    await waitFor(() => expect(onStarted).toHaveBeenCalled());
    view.unmount();

    await waitFor(async () => expect((await api.getDraftText("vibe:v1:d1")).text).toBe(""));
  });

  it("asks before discarding a draft whose server text has not loaded yet", async () => {
    const api = createMockApi() as unknown as ApiInstance;
    vi.spyOn(api, "listDraftTexts").mockReturnValue(new Promise(() => {}));
    ensureDraftTextSync(api);
    const onDiscard = vi.fn();
    renderRouted(
      <LocalDraftComposer api={api} target={{ kind: "vibe", vibeId: "v1" }} onStarted={vi.fn()} onDiscard={onDiscard} />,
    );

    await userEvent.click(screen.getByRole("button", { name: "Discard draft" }));

    expect(screen.getByRole("dialog")).toHaveTextContent("Discard draft?");
    expect(onDiscard).not.toHaveBeenCalled();
  });
});
