import { useState } from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ApiInstance } from "@/api";
import { ApiError } from "@/api/errors";
import type { TreeEntry } from "@/api/types";
import { FolderPathPicker } from "./FolderPathPicker";

const TREE: Record<string, TreeEntry[]> = {
  "": [
    { name: "scenes", path: "scenes", type: "dir" },
    { name: "src", path: "src", type: "dir" },
    { name: ".github", path: ".github", type: "dir" },
    { name: "README.md", path: "README.md", type: "file" },
  ],
  scenes: [{ name: "middle", path: "scenes/middle", type: "dir" }],
  "scenes/middle": [],
};

function Harness() {
  const [dir, setDir] = useState("");
  const [error, setError] = useState<string | null>(null);
  const tree = vi.fn(async (_id: string, path: string) => {
    const entries = TREE[path];
    if (!entries) throw new ApiError("dir_not_found", 404);
    return entries;
  });
  const [api] = useState(() => ({ tree }) as unknown as ApiInstance);
  return (
    <>
      <FolderPathPicker api={api} baseKind="project" baseId="p1" initialDir="" onChange={setDir} onError={setError} />
      <span data-testid="dir">{dir}</span>
      <span data-testid="blocked">{error ?? ""}</span>
    </>
  );
}

const input = () => screen.getByRole("combobox", { name: "Folder path" });
const options = () => screen.queryAllByRole("option").map((o) => o.textContent);

describe("FolderPathPicker", () => {
  it("browses down and up by tapping, and filters by typing", async () => {
    render(<Harness />);
    await waitFor(() => expect(options()).toEqual(["scenes", "src"]));

    fireEvent.click(screen.getByRole("option", { name: "scenes" }));
    await waitFor(() => expect(options()).toEqual(["middle"]));
    expect(screen.getByTestId("dir")).toHaveTextContent("scenes");

    fireEvent.click(screen.getByRole("button", { name: "Up to /" }));
    await waitFor(() => expect(options()).toEqual(["scenes", "src"]));

    fireEvent.change(input(), { target: { value: "/sr" } });
    expect(options()).toEqual(["src"]);
    fireEvent.keyDown(input(), { key: "ArrowDown" });
    fireEvent.keyDown(input(), { key: "Enter" });
    expect(input()).toHaveValue("/src/");
    expect(screen.getByTestId("dir")).toHaveTextContent("src");
  });

  it("a missing folder is a note, not an error, and does not block Start", async () => {
    render(<Harness />);
    fireEvent.change(input(), { target: { value: "/scenes/new" } });
    expect(await screen.findByRole("status")).toHaveTextContent("New folder: /scenes/new is created when you start.");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByTestId("blocked")).toBeEmptyDOMElement();
    expect(screen.getByTestId("dir")).toHaveTextContent("scenes/new");
  });

  it.each([
    ["../other", "Pick a folder inside the checkout."],
    [".git/hooks", "Pick a folder inside the checkout."],
    ["/README.md", "/README.md is a file."],
    ["/README.md/", "/README.md is a file."],
  ])("blocks %s", async (typed, message) => {
    render(<Harness />);
    fireEvent.change(input(), { target: { value: typed } });
    expect(await screen.findByRole("alert")).toHaveTextContent(message);
    await waitFor(() => expect(screen.getByTestId("blocked")).toHaveTextContent(message));
  });

  it("says a list that failed to load did not load, without blocking Start", async () => {
    const api = { tree: vi.fn().mockRejectedValue(new Error("offline")) } as unknown as ApiInstance;
    const onError = vi.fn();
    render(
      <FolderPathPicker api={api} baseKind="project" baseId="p1" initialDir="" onChange={vi.fn()} onError={onError} />,
    );
    expect(await screen.findByRole("status")).toHaveTextContent("Couldn't load the folders here.");
    expect(onError).not.toHaveBeenCalledWith(expect.any(String));
  });
});
