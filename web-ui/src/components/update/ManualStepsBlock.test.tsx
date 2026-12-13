import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { InstallResult, UpdateTarget } from "@/api/types";
import { ManualStepsBlock } from "./ManualStepsBlock";

const CMD = "curl -fsSL https://example.test/install.sh | sudo sh -s -- --install-dir /usr/local/bin";

describe("ManualStepsBlock", () => {
  it("captions the sudo command of an unwritable curl copy and lists it after 'Not updated'", async () => {
    const user = userEvent.setup();
    const onCopy = vi.fn();
    const result: InstallResult = {
      version: "1.2.3",
      updated: ["/home/u/.local/bin/vst"],
      manual: [{ kind: "command", text: CMD }],
    };
    const targets: UpdateTarget[] = [
      { method: "curl", path: "/home/u/.local/bin/vst", auto: true },
      { method: "curl", path: "/usr/local/bin/vst", auto: true },
    ];
    const { container } = render(
      <ManualStepsBlock
        result={result}
        targets={targets}
        onCopyCommand={onCopy}
        copiedCommand={false}
      />,
    );
    expect(screen.queryByText(/Verified package/)).toBeNull();
    const heading = screen.getByText("Not updated (manual update required):");
    const caption = screen.getByText("Run this to update them:");
    const code = screen.getByText(CMD);
    expect(
      heading.compareDocumentPosition(caption) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      heading.compareDocumentPosition(code) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(container.querySelectorAll(".update-dialog__step-list li")).toHaveLength(0);
    await user.click(screen.getByRole("button", { name: "Copy command" }));
    expect(onCopy).toHaveBeenCalledWith(CMD);
  });

  it("drops the daemon's legacy deb steps (DownloadedFileBlock shows the package)", () => {
    const debPath = "/home/u/Downloads/vibe-station-1.2.3-x.deb";
    const result: InstallResult = {
      version: "1.2.3",
      updated: [],
      debPath,
      manual: [
        { kind: "command", text: `sudo apt install ${debPath}`, compat: true },
        { kind: "text", text: "Then quit and relaunch vibe-station.", compat: true },
      ],
    };
    const { container } = render(
      <ManualStepsBlock result={result} targets={[]} onCopyCommand={() => {}} copiedCommand={false} />,
    );
    expect(screen.queryByText(/sudo apt install/)).toBeNull();
    expect(screen.queryByText("Then quit and relaunch vibe-station.")).toBeNull();
    expect(screen.queryByText("Run this to update them:")).toBeNull();
    expect(container.querySelectorAll(".update-dialog__step-list li")).toHaveLength(0);
  });

  it("omits targets of the downloaded kind", () => {
    const result: InstallResult = { version: "1.2.3", updated: [], manual: [] };
    const targets: UpdateTarget[] = [
      { method: "dmg", path: "/Applications/vibe-station.app", auto: false },
      { method: "curl", path: "/usr/local/bin/vst", auto: false },
    ];
    render(
      <ManualStepsBlock
        result={result}
        targets={targets}
        downloadedKind="dmg"
        onCopyCommand={vi.fn()}
        copiedCommand={false}
      />,
    );
    expect(screen.getByText("Not updated (manual update required):")).toBeInTheDocument();
    expect(screen.getByText("/usr/local/bin/vst (curl)")).toBeInTheDocument();
    expect(screen.queryByText("/Applications/vibe-station.app (dmg)")).toBeNull();
  });

  // R2F-03: an empty container took a layout gap (12px shift before vs after restart).
  it("renders nothing when nothing is left to show", () => {
    const result: InstallResult = { version: "1.2.3", updated: [], manual: [] };
    const { container } = render(
      <ManualStepsBlock
        result={result}
        targets={[{ method: "dmg", path: "/Applications/vibe-station.app", auto: false }]}
        downloadedKind="dmg"
        onCopyCommand={vi.fn()}
        copiedCommand={false}
      />,
    );
    expect(container.firstChild).toBeNull();
  });
});
