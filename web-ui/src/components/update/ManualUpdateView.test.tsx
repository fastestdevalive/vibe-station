import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UpdateDialog } from "./UpdateDialog";
import { useUpdateStore } from "@/hooks/useUpdateStore";
import type { DownloadedFile, UpdateStatus } from "@/api/types";
import * as updateApi from "@/api/update";
import * as copyModule from "@/lib/copyText";
import { ApiError } from "@/api/errors";

vi.mock("./refreshStatus", () => ({ refreshUpdateStatus: vi.fn() }));

const D: DownloadedFile = {
  version: "1.2.3",
  kind: "dmg",
  path: "/Users/u/Downloads/vibe-station-1.2.3-aarch64-apple-darwin.dmg",
  sha256: "a".repeat(64),
  size: 1,
};

const BASE: UpdateStatus = {
  current: "1.0.0",
  latest: "1.2.3",
  behindCount: 1,
  updateAvailable: true,
  skipped: [],
  installMethod: "dmg",
  targets: [{ method: "dmg", path: "/Applications/vibe-station.app", auto: false }],
  autoCheck: true,
  platform: "macos-aarch64",
  noAsset: false,
};

function seed(
  status: Partial<UpdateStatus>,
  flags: { canInstall?: boolean; canDownload?: boolean; canOpen?: boolean } = {},
) {
  useUpdateStore.setState({
    status: { ...BASE, ...status },
    canInstall: flags.canInstall ?? true,
    canDownload: flags.canDownload ?? true,
    canOpen: flags.canOpen ?? true,
    remindedFor: null,
    dialogOpen: true,
    restarting: false,
    undoSkipVersion: null,
  });
}

describe("ManualUpdateView", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("downloading: shows progress and no Install button", () => {
    seed({ install: { stage: "downloading", pct: 40, startedBy: "ui" } });
    render(<UpdateDialog />);
    expect(screen.getByText("Downloading… 40%")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Install" })).toBeNull();
  });

  it("done: Install and Show in Finder open the saved dmg", async () => {
    const user = userEvent.setup();
    const open = vi.spyOn(updateApi, "openDownloaded").mockResolvedValue();
    seed({ downloaded: D });
    render(<UpdateDialog />);

    expect(screen.getByText(/Saved to/)).toBeInTheDocument();
    expect(screen.getByText(D.path)).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Download .dmg" })).toBeNull();

    expect(screen.getByText("Install opens the disk image.")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Install" }));
    expect(open).toHaveBeenLastCalledWith("install");
    expect(await screen.findByRole("status")).toHaveTextContent(
      "Opened on the host computer — finish installing there.",
    );
    await user.click(screen.getByRole("button", { name: "Show in Finder" }));
    expect(open).toHaveBeenLastCalledWith("reveal");
    expect(await screen.findByRole("status")).toHaveTextContent("Shown on the host computer.");
  });

  it("deb: Show in folder and Copy command with the quoted path", async () => {
    const user = userEvent.setup();
    const copy = vi.spyOn(copyModule, "copyText").mockResolvedValue(true);
    const path = "/home/u/Downloads/vibe-station-1.2.3-x.deb";
    seed({
      downloaded: { ...D, kind: "deb", path },
      installMethod: "deb",
      targets: [{ method: "deb", path: "/usr/bin/vst", auto: false }],
    });
    render(<UpdateDialog />);

    expect(screen.getByRole("button", { name: "Show in folder" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Copy command" }));
    expect(copy).toHaveBeenCalledWith(`sudo apt install '${path}'`);
  });

  it("phone: names the host, one Close button, no open buttons or Download again", () => {
    seed({ downloaded: D }, { canInstall: false, canDownload: true, canOpen: false });
    render(<UpdateDialog />);

    expect(screen.getByText(/on the host/)).toBeInTheDocument();
    expect(screen.queryByText("Install opens the disk image.")).toBeNull();
    expect(screen.getByText("On the host computer, open the disk image.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Install" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Show in Finder" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Download again" })).toBeNull();
    expect(document.querySelectorAll(".update-dialog__footer .btn")).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Close" })).toBeInTheDocument();
  });

  it("remote browser: on-the-host copy and a Skip link, no Install/Show/Download again", () => {
    seed({ downloaded: D }, { canInstall: true, canDownload: true, canOpen: false });
    render(<UpdateDialog />);

    expect(screen.getByText(/on the host/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Skip this version" })).toHaveClass("update-dialog__link");
    expect(screen.queryByRole("button", { name: "Download again" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Install" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Show in Finder" })).toBeNull();
  });

  it("remote deb: the first step tells the user to act on the host", () => {
    seed(
      { downloaded: { ...D, kind: "deb", path: "/home/u/Downloads/vibe-station-1.2.3-x.deb" }, installMethod: "deb" },
      { canOpen: false },
    );
    render(<UpdateDialog />);

    expect(
      screen.getByText("On the host computer, open it in the software installer or run the command above."),
    ).toBeInTheDocument();
    expect(screen.queryByText(/^Install opens it/)).toBeNull();
  });

  it("download_changed: hides Install, Download again becomes primary", async () => {
    const user = userEvent.setup();
    vi.spyOn(updateApi, "openDownloaded").mockRejectedValue(
      new ApiError("download_changed", 409, "download_changed"),
    );
    seed({ downloaded: D });
    render(<UpdateDialog />);

    await user.click(screen.getByRole("button", { name: "Install" }));
    expect(
      await screen.findByText("The downloaded file changed after it was verified — download it again."),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Install" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Show in Finder" })).toBeNull();
    expect(screen.getByRole("button", { name: "Download again" })).toHaveClass("btn--primary");
    // R2F-02: no "verified" claim or install steps for a file that failed its check.
    expect(screen.queryByText(/downloaded and verified/i)).toBeNull();
    expect(screen.getByText("The saved file can't be opened")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Close" })).toBeInTheDocument();
    expect(document.querySelectorAll(".update-dialog__footer .btn")).toHaveLength(2);
    expect(screen.getByText(/Was saved to/)).toBeInTheDocument();
    expect(screen.queryByText("Install opens the disk image.")).toBeNull();
  });

  it("deb download_changed hides the apt command", async () => {
    const user = userEvent.setup();
    vi.spyOn(updateApi, "openDownloaded").mockRejectedValue(
      new ApiError("download_changed", 409, "download_changed"),
    );
    seed({
      downloaded: { ...D, kind: "deb", path: "/home/u/Downloads/vibe-station-1.2.3-x.deb" },
      installMethod: "deb",
      targets: [{ method: "deb", path: "/usr/bin/vst", auto: false }],
    });
    render(<UpdateDialog />);
    expect(screen.getByRole("button", { name: "Copy command" })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Install" }));
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Copy command" })).toBeNull();
    expect(screen.queryByText(/sudo apt install/)).toBeNull();
    expect(screen.getByText("The saved file can't be opened")).toBeInTheDocument();
  });

  it("a new download after download_changed offers Install again", async () => {
    const user = userEvent.setup();
    vi.spyOn(updateApi, "openDownloaded").mockRejectedValue(
      new ApiError("download_changed", 409, "download_changed"),
    );
    seed({ downloaded: D });
    render(<UpdateDialog />);
    await user.click(screen.getByRole("button", { name: "Install" }));
    expect(await screen.findByRole("alert")).toBeInTheDocument();

    act(() => {
      useUpdateStore.getState().setStatus({ ...BASE, downloaded: { ...D, sha256: "b".repeat(64) } });
    });
    expect(screen.getByRole("button", { name: "Install" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Download again" })).toBeNull();
    // R2F-01/02: the stale error and the stale-file copy are gone with the new file.
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText(/Downloaded and verified/)).toBeInTheDocument();
    expect(screen.getByText("Install opens the disk image.")).toBeInTheDocument();
  });

  it("a new download clears the Opened notice", async () => {
    const user = userEvent.setup();
    vi.spyOn(updateApi, "openDownloaded").mockResolvedValue();
    seed({ downloaded: D });
    render(<UpdateDialog />);
    await user.click(screen.getByRole("button", { name: "Install" }));
    expect(await screen.findByRole("status")).toBeInTheDocument();

    act(() => {
      useUpdateStore.getState().setStatus({ ...BASE, downloaded: { ...D, path: D.path.replace(".dmg", "-3.dmg") } });
    });
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("Skip/close then reopen drops the notice", async () => {
    const user = userEvent.setup();
    vi.spyOn(updateApi, "openDownloaded").mockResolvedValue();
    seed({ downloaded: D });
    render(<UpdateDialog />);
    await user.click(screen.getByRole("button", { name: "Install" }));
    expect(await screen.findByRole("status")).toBeInTheDocument();

    act(() => useUpdateStore.getState().setDialogOpen(false));
    act(() => useUpdateStore.getState().setDialogOpen(true));
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("after Install opens the package the primary button becomes Done", async () => {
    const user = userEvent.setup();
    vi.spyOn(updateApi, "openDownloaded").mockResolvedValue();
    seed({ downloaded: D });
    render(<UpdateDialog />);
    await user.click(screen.getByRole("button", { name: "Install" }));
    expect(await screen.findByRole("status")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Install" })).toBeNull();
    expect(screen.getByRole("button", { name: "Done" })).toHaveClass("btn--primary");
  });

  it("Download again (file gone) forces a fresh download", async () => {
    const user = userEvent.setup();
    vi.spyOn(updateApi, "openDownloaded").mockRejectedValue(new ApiError("x", 409, "download_missing"));
    const install = vi.spyOn(updateApi, "installUpdate").mockReturnValue(new Promise(() => {}));
    seed({ downloaded: D });
    render(<UpdateDialog />);
    await user.click(screen.getByRole("button", { name: "Install" }));
    await user.click(await screen.findByRole("button", { name: "Download again" }));
    expect(install).toHaveBeenCalledWith({ force: true });
  });

  it("no empty manual-steps container when nothing is left to show", () => {
    seed({ downloaded: D, lastResult: { version: "1.2.3", updated: [], manual: [] } });
    render(<UpdateDialog />);
    expect(document.querySelector(".update-dialog__manual-steps")).toBeNull();
  });

  it("an unknown package kind shows only its path: no command, steps or Install/Show", () => {
    const path = "/home/u/Downloads/vibe-station-1.2.3-x.msi";
    seed({ downloaded: { ...D, kind: "msi", path } });
    render(<UpdateDialog />);
    expect(screen.getByText(path)).toBeInTheDocument();
    expect(screen.queryByText(/sudo apt install/)).toBeNull();
    expect(document.querySelectorAll(".update-dialog__step-list li")).toHaveLength(0);
    expect(screen.queryByRole("button", { name: "Install" })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Show in/ })).toBeNull();
  });

  it.each([
    ["download_changed", "The downloaded file changed after it was verified — download it again."],
    ["cannot_open_on_host", "Couldn't open it on the host computer — open the file there manually."],
    ["not_on_host", "Open it from the host computer."],
  ])("error %s shows its recovery copy", async (code, copy) => {
    const user = userEvent.setup();
    vi.spyOn(updateApi, "openDownloaded").mockRejectedValue(new ApiError("x", 409, code));
    seed({ downloaded: D });
    render(<UpdateDialog />);

    await user.click(screen.getByRole("button", { name: "Install" }));
    expect(await screen.findByText(copy)).toBeInTheDocument();
  });
});
