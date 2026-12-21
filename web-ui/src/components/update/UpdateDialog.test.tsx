import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, it, expect, beforeEach, vi } from "vitest";
import { UpdateDialog } from "./UpdateDialog";
import { useUpdateStore } from "@/hooks/useUpdateStore";
import type { DownloadedFile, UpdateStatus } from "@/api/types";
import * as updateApi from "@/api/update";
import * as copyModule from "@/lib/copyText";
import { ApiError } from "@/api/errors";
import { afterEach } from "vitest";

const BASE_STATUS: UpdateStatus = {
  current: "1.0.0",
  latest: "1.2.3",
  behindCount: 1,
  updateAvailable: true,
  skipped: [],
  installMethod: "curl",
  targets: [{ method: "curl", path: "/usr/local/bin/vst", auto: true }],
  autoCheck: true,
  platform: "linux-x86_64",
  noAsset: false,
};

const DMG: DownloadedFile = {
  version: "1.2.3",
  kind: "dmg",
  path: "/Users/u/Downloads/vibe-station-1.2.3-aarch64-apple-darwin.dmg",
  sha256: "a".repeat(64),
  size: 1,
};

vi.mock("./refreshStatus", () => ({ refreshUpdateStatus: vi.fn() }));

describe("UpdateDialog", () => {
  beforeEach(() => {
    useUpdateStore.setState({
      status: BASE_STATUS,
      canInstall: true,
      canDownload: true,
      canOpen: true,
      remindedFor: null,
      dialogOpen: true,
      restarting: false,
      undoSkipVersion: null,
    });
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("idle -> click Update now calls installUpdate and updates status", async () => {
    const user = userEvent.setup();
    const installSpy = vi.spyOn(updateApi, "installUpdate").mockResolvedValue({
      ...BASE_STATUS,
      install: { stage: "downloading", pct: 10, startedBy: "ui" },
    });

    render(<UpdateDialog />);

    expect(screen.getByText("Update available")).toBeInTheDocument();
    expect(screen.getByText("Vibe Station v1.2.3")).toBeInTheDocument();
    const updateBtn = screen.getByRole("button", { name: "Update now" });
    await user.click(updateBtn);

    expect(installSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Downloading… 10%")).toBeInTheDocument();
  });

  it("jumps to progress when 409 or store update sets in-flight install", () => {
    useUpdateStore.setState({
      status: {
        ...BASE_STATUS,
        install: { stage: "downloading", pct: 50, startedBy: "cli" },
      },
    });

    render(<UpdateDialog />);

    expect(screen.getByText("Updating…")).toBeInTheDocument();
    expect(screen.getByText("Started from CLI")).toBeInTheDocument();
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "50");
  });

  it.each(["verifying", "installing"] as const)(
    "progress bar stays at 100 while %s",
    (stage) => {
      useUpdateStore.setState({
        status: { ...BASE_STATUS, install: { stage, pct: 0, startedBy: "ui" } },
      });
      render(<UpdateDialog />);
      expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "100");
    },
  );

  it("cancel calls cancelUpdate and returns to idle", async () => {
    const user = userEvent.setup();
    const cancelSpy = vi.spyOn(updateApi, "cancelUpdate").mockResolvedValue({
      ...BASE_STATUS,
      install: undefined,
    });

    useUpdateStore.setState({
      status: {
        ...BASE_STATUS,
        install: { stage: "downloading", pct: 30, startedBy: "ui" },
      },
    });

    render(<UpdateDialog />);

    const cancelBtn = screen.getByRole("button", { name: "Cancel" });
    await user.click(cancelBtn);

    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Update available")).toBeInTheDocument();
  });

  it("no-asset state shows View release only and does not offer Update now", () => {
    useUpdateStore.setState({
      status: {
        ...BASE_STATUS,
        noAsset: true,
        releaseUrl: "https://github.com/fastestdevalive/vibe-station/releases/tag/v1.2.3",
      },
    });

    render(<UpdateDialog />);

    expect(screen.getByText(/No prebuilt v1.2.3 for linux-x86_64/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Update now" })).toBeNull();
    const viewRel = screen.getByRole("link", { name: "View release" });
    expect(viewRel).toHaveAttribute(
      "href",
      "https://github.com/fastestdevalive/vibe-station/releases/tag/v1.2.3",
    );
  });

  it("Esc closes dialog and does not call skipUpdate", async () => {
    const user = userEvent.setup();
    const skipSpy = vi.spyOn(updateApi, "skipUpdate");

    render(<UpdateDialog />);

    await user.keyboard("{Escape}");
    expect(useUpdateStore.getState().dialogOpen).toBe(false);
    expect(skipSpy).not.toHaveBeenCalled();
  });

  it("done + daemon restartPending shows impact list and Restart daemon", async () => {
    const user = userEvent.setup();
    vi.spyOn(updateApi, "restartDaemon").mockResolvedValue({
      kind: "impact",
      impact: [{ sessionId: "sess-1", name: "Worker 1", kind: "working" }],
    });

    useUpdateStore.setState({
      status: {
        ...BASE_STATUS,
        restartPending: { kind: "daemon", version: "1.2.3" },
      },
    });

    render(<UpdateDialog />);

    expect(screen.getByText("Restart the daemon to finish the update.")).toBeInTheDocument();
    expect(await screen.findByText(/Worker 1 \(agent is working\)/)).toBeInTheDocument();
    expect(screen.getByText("Restarting will interrupt:")).toBeInTheDocument();
    const restartBtn = screen.getByRole("button", { name: "Restart daemon" });
    expect(restartBtn).toBeInTheDocument();

    // Now clicking restart calls restartDaemon with confirm: false
    const restartCall = vi.spyOn(updateApi, "restartDaemon").mockResolvedValue({ kind: "accepted" });
    await user.click(restartBtn);
    expect(restartCall).toHaveBeenCalledWith({ confirm: false });
  });

  it("done + 409 busy shows Restart anyway and Later buttons", async () => {
    const user = userEvent.setup();
    vi.spyOn(updateApi, "restartDaemon").mockResolvedValueOnce({
      kind: "impact",
      impact: [],
    }).mockResolvedValueOnce({
      kind: "busy",
      impact: [{ sessionId: "sess-2", name: "PTY", kind: "pty" }],
    });

    useUpdateStore.setState({
      status: {
        ...BASE_STATUS,
        restartPending: { kind: "daemon", version: "1.2.3" },
      },
    });

    render(<UpdateDialog />);

    const restartBtn = await screen.findByRole("button", { name: "Restart daemon" });
    await user.click(restartBtn);

    expect(await screen.findByRole("button", { name: "Restart anyway" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Later" })).toBeInTheDocument();

    // Clicking restart anyway calls restartDaemon with confirm: true
    const restartAnywayCall = vi.spyOn(updateApi, "restartDaemon").mockResolvedValue({ kind: "accepted" });
    await user.click(screen.getByRole("button", { name: "Restart anyway" }));
    expect(restartAnywayCall).toHaveBeenCalledWith({ confirm: true });
  });

  it("done + kind: 'app' shows Quit & relaunch text and no restart button", () => {
    useUpdateStore.setState({
      status: {
        ...BASE_STATUS,
        restartPending: { kind: "app", version: "1.2.3" },
      },
    });

    render(<UpdateDialog />);

    expect(screen.getByText("Quit & relaunch vibe-station to finish.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Restart daemon" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Restart anyway" })).toBeNull();
    expect(screen.getByRole("button", { name: "Done" })).toBeInTheDocument();
  });

  it("manual-step state renders for a downloaded dmg: steps, not-updated copies, Skip", async () => {
    const user = userEvent.setup();
    const skipSpy = vi.spyOn(updateApi, "skipUpdate").mockResolvedValue({
      ...BASE_STATUS,
      skipped: ["1.2.3"],
    });

    useUpdateStore.setState({
      status: {
        ...BASE_STATUS,
        downloaded: DMG,
        lastResult: {
          version: "1.2.3",
          updated: [],
          // The daemon's compat step for older clients: dropped here.
          manual: [{ kind: "text", text: `Downloaded and verified ${DMG.path}`, compat: true }],
          downloaded: DMG,
        },
        targets: [{ method: "dmg", path: "/Applications/vibe-station.app", auto: false }],
      },
    });

    render(<UpdateDialog />);

    expect(screen.getByText("Ready to install")).toBeInTheDocument();
    expect(screen.getByText(/Downloaded and verified ✓/)).toBeInTheDocument();
    expect(screen.getByText("Install opens the disk image.")).toBeInTheDocument();
    expect(
      screen.getByText("Quit vibe-station (Cmd+Q), then drag vibe-station to Applications (Replace)."),
    ).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Download .dmg" })).toBeNull();
    // The compat step (with the path) is dropped; only the header subtitle says "verified".
    expect(screen.queryByText(/Downloaded and verified \//)).toBeNull();
    // The downloaded dmg's own target is not repeated under "Not updated" (R1F-05).
    expect(screen.queryByText("/Applications/vibe-station.app (dmg)")).toBeNull();

    await user.click(screen.getByRole("button", { name: "Skip this version" }));
    expect(skipSpy).toHaveBeenCalledWith("1.2.3");
  });

  it("manual-step state renders for a downloaded deb and Copy command writes the quoted command", async () => {
    const user = userEvent.setup();
    const copySpy = vi.spyOn(copyModule, "copyText").mockResolvedValue(true);
    const debPath = "/home/user/Downloads/vibe-station_1.2.3_amd64.deb";

    useUpdateStore.setState({
      status: {
        ...BASE_STATUS,
        downloaded: { ...DMG, kind: "deb", path: debPath },
        lastResult: {
          version: "1.2.3",
          updated: [],
          debPath,
          manual: [
            { kind: "command", text: `sudo apt install ${debPath}`, compat: true },
            { kind: "text", text: "Then quit and relaunch vibe-station.", compat: true },
          ],
        },
        targets: [{ method: "deb", path: "/usr/bin/vst", auto: false }],
      },
    });

    render(<UpdateDialog />);

    expect(screen.getByText(/Downloaded and verified ✓/)).toBeInTheDocument();
    expect(screen.getByText(debPath)).toBeInTheDocument();
    expect(screen.getAllByText(/sudo apt install/)).toHaveLength(1);
    expect(screen.getAllByText("Then quit and relaunch vibe-station.")).toHaveLength(1);
    expect(screen.queryByText("/usr/bin/vst (deb)")).toBeNull();
    expect(screen.getByRole("button", { name: "Show in folder" })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Copy command" }));
    expect(copySpy).toHaveBeenCalledWith(`sudo apt install '${debPath}'`);
  });

  it("lists updated vs not-updated copies in coexistence state", () => {
    useUpdateStore.setState({
      status: {
        ...BASE_STATUS,
        downloaded: DMG,
        lastResult: {
          version: "1.2.3",
          updated: ["/home/user/.local/bin/vst"],
          manual: [],
          downloaded: DMG,
        },
        targets: [
          { method: "curl", path: "/home/user/.local/bin/vst", auto: true },
          { method: "dmg", path: "/Applications/vibe-station.app", auto: false },
          { method: "curl", path: "/usr/local/bin/vst", auto: false },
        ],
      },
    });

    render(<UpdateDialog />);

    expect(screen.getByText("Updated:")).toBeInTheDocument();
    expect(screen.getByText("/home/user/.local/bin/vst")).toBeInTheDocument();
    expect(screen.getByText("Not updated (manual update required):")).toBeInTheDocument();
    // The downloaded dmg's own target is explained by DownloadedFileBlock, not listed again (R1F-05).
    expect(screen.queryByText("/Applications/vibe-station.app (dmg)")).toBeNull();
    expect(screen.getByText("/usr/local/bin/vst (curl)")).toBeInTheDocument();
  });

  it("phone available view: Download on host starts a package-only install", async () => {
    const user = userEvent.setup();
    const installSpy = vi.spyOn(updateApi, "installUpdate").mockResolvedValue({
      ...BASE_STATUS,
      install: { stage: "downloading", pct: 5, startedBy: "ui" },
    });
    useUpdateStore.setState({
      canInstall: false,
      canDownload: true,
      status: {
        ...BASE_STATUS,
        installMethod: "dmg",
        targets: [{ method: "dmg", path: "/Applications/vibe-station.app", auto: false }],
      },
    });

    render(<UpdateDialog />);

    expect(screen.getByText("Downloads to the host computer's Downloads folder")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Update now" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Download on host" }));
    expect(installSpy).toHaveBeenCalledTimes(1);
  });

  it("phone available view without canDownload stays read-only", () => {
    useUpdateStore.setState({ canInstall: false, canDownload: false });

    render(<UpdateDialog />);

    expect(screen.getByText("Update available — install from your computer")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Download on host" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Update now" })).toBeNull();
  });

  const RESTART_PENDING = { ...BASE_STATUS, restartPending: { kind: "daemon" as const, version: "1.2.3" } };

  /** Real client path: `fetch` returns the daemon's JSON bodies; `restartDaemon` is NOT mocked. */
  function stubRestartFetch(status: number, body: unknown) {
    const fn = vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
      const req = JSON.parse(String(init?.body ?? "{}")) as { dryRun?: boolean };
      if (req.dryRun) return new Response(JSON.stringify({ impact: [] }), { status: 200 });
      return new Response(JSON.stringify(body), { status });
    });
    vi.stubGlobal("fetch", fn);
    return fn;
  }

  it("real 409 restart_busy body reaches Restart anyway", async () => {
    const user = userEvent.setup();
    stubRestartFetch(409, { error: "restart_busy", impact: [{ sessionId: "s1", name: "A", kind: "working" }] });
    useUpdateStore.setState({ status: RESTART_PENDING });
    render(<UpdateDialog />);
    await user.click(await screen.findByRole("button", { name: "Restart daemon" }));
    expect(await screen.findByRole("button", { name: "Restart anyway" })).toBeInTheDocument();
  });

  it("real 409 tauri_hosted shows relaunch copy and hides Restart daemon", async () => {
    const user = userEvent.setup();
    stubRestartFetch(409, { error: "tauri_hosted" });
    useUpdateStore.setState({ status: RESTART_PENDING });
    render(<UpdateDialog />);
    await user.click(await screen.findByRole("button", { name: "Restart daemon" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Quit & relaunch vibe-station to finish.");
    expect(screen.queryByRole("button", { name: /Restart daemon|Retry/ })).toBeNull();
  });

  it("real 409 restart_in_progress shows the overlay (store.restarting)", async () => {
    const user = userEvent.setup();
    stubRestartFetch(409, { error: "restart_in_progress" });
    useUpdateStore.setState({ status: RESTART_PENDING });
    render(<UpdateDialog />);
    await user.click(await screen.findByRole("button", { name: "Restart daemon" }));
    await vi.waitFor(() => expect(useUpdateStore.getState().restarting).toBe(true));
  });

  it("real 403 mobile_read_only shows read-only copy", async () => {
    const user = userEvent.setup();
    stubRestartFetch(403, { error: "mobile_read_only" });
    useUpdateStore.setState({ status: RESTART_PENDING });
    render(<UpdateDialog />);
    await user.click(await screen.findByRole("button", { name: "Restart daemon" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Restart from your computer.");
  });

  it("real 409 update_in_progress re-fetches the snapshot and jumps to progress", async () => {
    const user = userEvent.setup();
    const running = { ...BASE_STATUS, install: { stage: "downloading", pct: 7, startedBy: "cli" }, canInstall: true };
    const fn = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      if (String(url).includes("/update/check")) return new Response(JSON.stringify(running), { status: 200 });
      const req = JSON.parse(String(init?.body ?? "{}")) as { dryRun?: boolean };
      if (req.dryRun) return new Response(JSON.stringify({ impact: [] }), { status: 200 });
      return new Response(JSON.stringify({ error: "update_in_progress" }), { status: 409 });
    });
    vi.stubGlobal("fetch", fn);
    useUpdateStore.setState({ status: RESTART_PENDING });
    render(<UpdateDialog />);
    await user.click(await screen.findByRole("button", { name: "Restart daemon" }));
    expect(await screen.findByText("Downloading… 7%")).toBeInTheDocument();
  });

  it("unknown restart error shows code and Retry", async () => {
    const user = userEvent.setup();
    stubRestartFetch(500, { error: "boom" });
    useUpdateStore.setState({ status: RESTART_PENDING });
    render(<UpdateDialog />);
    await user.click(await screen.findByRole("button", { name: "Restart daemon" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't restart (boom)");
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
  });

  it("Mobile (canInstall=false) restart-pending: no Restart button, no restart POST", async () => {
    const restartSpy = vi.spyOn(updateApi, "restartDaemon");
    useUpdateStore.setState({ status: RESTART_PENDING, canInstall: false });
    render(<UpdateDialog />);
    expect(screen.queryByRole("button", { name: /Restart daemon/ })).toBeNull();
    expect(screen.getByText("Restart from your computer to finish.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Close" })).toBeInTheDocument();
    expect(restartSpy).not.toHaveBeenCalled();
  });

  it("Later in restart-confirm keeps the dialog on Restart daemon", async () => {
    const user = userEvent.setup();
    stubRestartFetch(409, { error: "restart_busy", impact: [{ sessionId: "s1", kind: "pty" }] });
    useUpdateStore.setState({ status: RESTART_PENDING });
    render(<UpdateDialog />);
    await user.click(await screen.findByRole("button", { name: "Restart daemon" }));
    await user.click(await screen.findByRole("button", { name: "Later" }));
    expect(screen.getByRole("button", { name: "Restart daemon" })).toBeInTheDocument();
  });

  it("install rejecting with 422 no_asset renders reason copy", async () => {
    const user = userEvent.setup();
    vi.spyOn(updateApi, "installUpdate").mockRejectedValue(
      new ApiError("No update is available", 422, "no_asset"),
    );
    render(<UpdateDialog />);
    await user.click(screen.getByRole("button", { name: "Update now" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("No prebuilt");
  });

  it("real fetch 422 no_asset body renders in the dialog", async () => {
    const user = userEvent.setup();
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ error: "no_asset", message: "No update is available" }), { status: 422 }),
      ),
    );
    render(<UpdateDialog />);
    await user.click(screen.getByRole("button", { name: "Update now" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("No prebuilt");
  });

  it("cancel rejecting with 409 not_cancellable shows Too late to cancel", async () => {
    const user = userEvent.setup();
    vi.spyOn(updateApi, "cancelUpdate").mockRejectedValue(
      new ApiError("not_cancellable", 409, "not_cancellable"),
    );
    useUpdateStore.setState({
      status: { ...BASE_STATUS, install: { stage: "downloading", pct: 50, startedBy: "ui" } },
    });
    render(<UpdateDialog />);
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Too late to cancel");
  });

  it("checksum_mismatch offers Retry and View release; permission_denied has no Retry", () => {
    useUpdateStore.setState({
      status: {
        ...BASE_STATUS,
        releaseUrl: "https://example.test/r",
        lastError: { kind: "install", reason: "checksum_mismatch", message: "raw" },
      },
    });
    const { unmount } = render(<UpdateDialog />);
    expect(screen.getByText("Download failed verification. Nothing was changed.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "View release" })).toHaveAttribute("href", "https://example.test/r");
    unmount();

    useUpdateStore.setState({
      status: {
        ...BASE_STATUS,
        lastError: { kind: "install", reason: "permission_denied", message: "cannot write to /usr/local/bin: denied" },
      },
    });
    render(<UpdateDialog />);
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });

  it("only non-running copies updated -> installed + Done, no Update now", async () => {
    const user = userEvent.setup();
    useUpdateStore.setState({
      status: {
        ...BASE_STATUS,
        lastResult: { version: "1.2.3", updated: ["/home/u/.local/bin/vst"], manual: [] },
      },
    });
    render(<UpdateDialog />);
    expect(screen.getByText("v1.2.3 installed")).toBeInTheDocument();
    expect(screen.getByText("/home/u/.local/bin/vst")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Update now" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Done" }));
    expect(useUpdateStore.getState().dialogOpen).toBe(false);
  });

  it("W09b: progressbar has an accessible name", () => {
    useUpdateStore.setState({
      status: { ...BASE_STATUS, install: { stage: "downloading", pct: 40, startedBy: "ui" } },
    });
    render(<UpdateDialog />);
    expect(screen.getByRole("progressbar", { name: "Update progress" })).toBeInTheDocument();
  });

  it("W09c: restart-pending title names restartPending.version, not latest", () => {
    useUpdateStore.setState({
      status: { ...BASE_STATUS, latest: "1.3.0", restartPending: { kind: "daemon", version: "1.2.3" } },
    });
    render(<UpdateDialog />);
    expect(screen.getByText("v1.2.3 installed")).toBeInTheDocument();
  });

  it("W09c: restart-pending title is not 'v installed' when latest is absent", () => {
    useUpdateStore.setState({
      status: { ...BASE_STATUS, latest: undefined, restartPending: { kind: "daemon", version: "1.2.3" } },
    });
    render(<UpdateDialog />);
    expect(screen.getByText("v1.2.3 installed")).toBeInTheDocument();
  });

  it("W09d: idle subtitle shows the install-method label, not the raw enum", () => {
    useUpdateStore.setState({ status: { ...BASE_STATUS, installMethod: "curl-appimage" } });
    render(<UpdateDialog />);
    expect(screen.getByText(/Install script \(AppImage\)/)).toBeInTheDocument();
    expect(screen.queryByText(/curl-appimage/)).toBeNull();
  });

  it("W09e: install vanishing with no outcome (not cancelled here) shows 'Cancelled from another client'", () => {
    const installing = { ...BASE_STATUS, install: { stage: "downloading" as const, pct: 30, startedBy: "cli" as const } };
    useUpdateStore.setState({ status: installing });
    render(<UpdateDialog />);
    expect(screen.queryByText("Cancelled from another client")).toBeNull();
    act(() => useUpdateStore.getState().setStatus(BASE_STATUS));
    expect(screen.getByText("Cancelled from another client")).toBeInTheDocument();
  });

  it("W09e: cancelling from this tab does not show the notice", async () => {
    const user = userEvent.setup();
    const installing = { ...BASE_STATUS, install: { stage: "downloading" as const, pct: 30, startedBy: "ui" as const } };
    vi.spyOn(updateApi, "cancelUpdate").mockResolvedValue(BASE_STATUS);
    useUpdateStore.setState({ status: installing });
    render(<UpdateDialog />);
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(await screen.findByRole("button", { name: "Update now" })).toBeInTheDocument();
    expect(screen.queryByText("Cancelled from another client")).toBeNull();
  });

  it("W09e: a successful install (lastResult) does not show the notice", () => {
    const installing = { ...BASE_STATUS, install: { stage: "installing" as const, pct: 99, startedBy: "ui" as const } };
    useUpdateStore.setState({ status: installing });
    render(<UpdateDialog />);
    act(() =>
      useUpdateStore.getState().setStatus({
        ...BASE_STATUS,
        lastResult: { version: "1.2.3", updated: ["/usr/local/bin/vst"], manual: [] },
      }),
    );
    expect(screen.queryByText("Cancelled from another client")).toBeNull();
  });

  it("dialog compare link ends at the latest tag", () => {
    useUpdateStore.setState({
      status: {
        ...BASE_STATUS,
        behindCount: 2,
        releaseUrl: "https://github.com/fastestdevalive/vibe-station/releases/tag/v1.2.3",
      },
    });
    render(<UpdateDialog />);
    const href = screen.getByRole("link", { name: /2 releases since v1\.0\.0/ }).getAttribute("href")!;
    expect(href.endsWith("/compare/v1.0.0...v1.2.3")).toBe(true);
  });

  describe("calm footer: at most two buttons per state", () => {
    const footerButtons = () => document.querySelectorAll(".update-dialog__footer .btn").length;
    const cases: Array<[string, Partial<UpdateStatus>]> = [
      ["available", {}],
      ["installing", { install: { stage: "downloading", pct: 5, startedBy: "ui" } }],
      ["downloaded", { downloaded: DMG, targets: [{ method: "dmg", path: "/A/v.app", auto: false }] }],
      ["done", { lastResult: { version: "1.2.3", updated: ["/bin/vst"], manual: [] } }],
      ["error", { lastError: { kind: "install", reason: "write_failed", message: "x" } }],
      ["restart", { restartPending: { kind: "daemon", version: "1.2.3" } }],
      ["noAsset", { noAsset: true, releaseUrl: "https://example.test/r" }],
    ];
    it.each(cases)("%s", (_name, over) => {
      useUpdateStore.setState({ status: { ...BASE_STATUS, ...over } });
      render(<UpdateDialog />);
      expect(footerButtons()).toBeGreaterThan(0);
      expect(footerButtons()).toBeLessThanOrEqual(2);
    });
  });

  it("available: Later reminds for this version, Skip is a link that skips", async () => {
    const user = userEvent.setup();
    const skip = vi.spyOn(updateApi, "skipUpdate").mockResolvedValue({ ...BASE_STATUS, skipped: ["1.2.3"] });
    const { unmount } = render(<UpdateDialog />);
    expect(screen.getByRole("button", { name: "Skip this version" })).toHaveClass("update-dialog__link");
    await user.click(screen.getByRole("button", { name: "Later" }));
    expect(useUpdateStore.getState().remindedFor).toBe("1.2.3");
    expect(useUpdateStore.getState().dialogOpen).toBe(false);
    unmount();

    useUpdateStore.setState({ dialogOpen: true, remindedFor: null });
    render(<UpdateDialog />);
    await user.click(screen.getByRole("button", { name: "Skip this version" }));
    expect(skip).toHaveBeenCalledWith("1.2.3");
  });

  it("Update now installs without force", async () => {
    const user = userEvent.setup();
    const install = vi.spyOn(updateApi, "installUpdate").mockReturnValue(new Promise(() => {}));
    render(<UpdateDialog />);
    await user.click(screen.getByRole("button", { name: "Update now" }));
    expect(install).toHaveBeenCalledWith(undefined);
  });

  it("error: Retry + Close, View release is a text link", () => {
    useUpdateStore.setState({
      status: {
        ...BASE_STATUS,
        releaseUrl: "https://example.test/r",
        lastError: { kind: "install", reason: "write_failed", message: "x" },
      },
    });
    render(<UpdateDialog />);
    expect(screen.getByRole("button", { name: "Retry" })).toHaveClass("btn--primary");
    expect(screen.getByRole("button", { name: "Close" })).toBeInTheDocument();
    expect(document.querySelectorAll(".update-dialog__footer .btn").length).toBeLessThanOrEqual(2);
  });

  describe("round-1 fixes", () => {
    it("opening the dialog re-reads the snapshot without forcing a check", async () => {
      const { refreshUpdateStatus } = await import("./refreshStatus");
      vi.mocked(refreshUpdateStatus).mockClear();
      render(<UpdateDialog />);
      expect(refreshUpdateStatus).toHaveBeenCalledTimes(1);
    });

    it("a verified saved package outranks an install error: Install stays, the error is a muted notice", () => {
      useUpdateStore.setState({
        status: {
          ...BASE_STATUS,
          downloaded: DMG,
          targets: [{ method: "dmg", path: "/A/v.app", auto: false }],
          lastError: { kind: "install", reason: "write_failed", message: "x" },
        },
      });
      render(<UpdateDialog />);
      expect(screen.getByText("Ready to install")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Install" })).toBeInTheDocument();
      expect(screen.getByText(/Last attempt failed/)).toBeInTheDocument();
    });

    it("the error view does not repeat the title or the unchanged-version line", () => {
      useUpdateStore.setState({
        status: { ...BASE_STATUS, lastError: { kind: "install", reason: "write_failed", message: "x" } },
      });
      render(<UpdateDialog />);
      expect(screen.getAllByText(/Update failed/)).toHaveLength(1); // the dialog title only
      expect(screen.getAllByText(/unchanged/)).toHaveLength(1); // the subtitle only
      expect(screen.getByRole("alert").className).toContain("update-dialog__error-box");
    });

    it("manual steps without a saved package: titled Manual update required, steps shown once", () => {
      useUpdateStore.setState({
        status: {
          ...BASE_STATUS,
          targets: [{ method: "deb", path: "/usr/bin/vst", auto: false }],
          lastResult: {
            version: "1.2.3",
            updated: [],
            manual: [{ kind: "text", text: "Update /usr/bin/vst (.deb package) manually." }],
          },
        },
      });
      render(<UpdateDialog />);
      expect(screen.getByText("Manual update required")).toBeInTheDocument();
      expect(screen.getAllByText(/\/usr\/bin\/vst/)).toHaveLength(1);
      expect(screen.getByRole("button", { name: "Close" })).toHaveClass("btn--primary");
    });

    it("downloaded: the per-target 'update manually' step is not repeated", () => {
      useUpdateStore.setState({
        status: {
          ...BASE_STATUS,
          downloaded: DMG,
          targets: [{ method: "dmg", path: "/Applications/vibe-station.app", auto: false }],
          lastResult: {
            version: "1.2.3",
            updated: [],
            manual: [{ kind: "text", text: "Update /Applications/vibe-station.app (dmg) manually." }],
            downloaded: DMG,
          },
        },
      });
      render(<UpdateDialog />);
      expect(screen.queryByText(/manually\./)).toBeNull();
    });

    it("available with only manual targets says one line instead of per-row 'update manually'", () => {
      useUpdateStore.setState({
        status: {
          ...BASE_STATUS,
          targets: [{ method: "deb", path: "/usr/bin/vst", auto: false }],
        },
      });
      render(<UpdateDialog />);
      expect(screen.getByText("You'll get a package to install.")).toBeInTheDocument();
      expect(screen.queryByText(/update manually/)).toBeNull();
    });
  });
});
