import { useState } from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { ApiInstance } from "@/api";
import { ApiError } from "@/api/errors";
import { WhereField } from "./DraftDialogFields";

const api = {
  listProjectFolders: async () => [],
  listWorktreeFolders: async () => [],
  tree: async (_id: string, path: string) => {
    if (path) throw new ApiError("dir_not_found", 404);
    return [];
  },
} as unknown as ApiInstance;

/** The composer's side of the row: it holds the folder and the error, and the row can change checkout or hide. */
function Harness() {
  const [dir, setDir] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [base, setBase] = useState<"project" | "worktree" | null>("project");
  return (
    <>
      {base ? (
        <WhereField key={base} api={api} baseKind={base} baseId="b" rootLabel="Root" dir={dir} onChange={setDir} onError={setError} />
      ) : null}
      <button type="button" onClick={() => setBase("worktree")}>Other checkout</button>
      <button type="button" onClick={() => setBase(null)}>Clear project</button>
      <span data-testid="state">{JSON.stringify({ dir, error })}</span>
    </>
  );
}

describe("WhereField", () => {
  it.each(["Other checkout", "Clear project"])("drops a refused path and its error on: %s", async (action) => {
    render(<Harness />);
    fireEvent.change(screen.getByRole("combobox", { name: "Folder" }), { target: { value: "?" } });
    fireEvent.change(screen.getByRole("combobox", { name: "Folder path" }), { target: { value: "../x" } });
    await waitFor(() => expect(screen.getByTestId("state")).toHaveTextContent("inside the checkout"));

    fireEvent.click(screen.getByRole("button", { name: action }));

    await waitFor(() => expect(screen.getByTestId("state")).toHaveTextContent('{"dir":"","error":null}'));
  });
});
