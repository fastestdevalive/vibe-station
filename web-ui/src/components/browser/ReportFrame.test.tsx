import { act, render, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { createMockApi } from "@/api/mock";
import { ReportFrame } from "./ReportFrame";
import { useReportTarget } from "./useReportTarget";

type Api = ReturnType<typeof createMockApi>;

function Harness({ api }: { api: Api }) {
  const report = useReportTarget({
    api,
    targetKey: "k",
    scopeKind: "worktree",
    scopeId: "wt-1",
    path: "report.html",
    pathKind: "repo",
    changeSignal: "",
  });
  return report.target ? (
    <ReportFrame
      api={api}
      report={report}
      target={report.target}
      scopeKind="worktree"
      scopeId="wt-1"
      path="report.html"
      pathKind="repo"
    />
  ) : null;
}

describe("agent commands on a rendered report", () => {
  it("posts vst:cmd into the report frame and returns the page's result", async () => {
    const api = createMockApi();
    const result = vi.spyOn(api, "reportBrowserCommandResult");
    const { container } = render(<Harness api={api} />);
    await waitFor(() => expect(container.querySelector("iframe")).not.toBeNull());
    const frame = container.querySelector("iframe")!;
    const origin = new URL(frame.src).origin;
    const emit = (data: object) =>
      act(() => {
        window.dispatchEvent(
          new MessageEvent("message", { data: { docId: "d1", ...data }, origin, source: frame.contentWindow }),
        );
      });
    emit({ type: "vst:ready", pathname: new URL(frame.src).pathname });
    const post = vi.spyOn(frame.contentWindow!, "postMessage");
    const targetId = (await api.listBrowserTargets()).targets[0]!.targetId;
    act(() => {
      api.__test.emit({ type: "browser:command", requestId: "r1", targetId, command: { type: "snapshot" }, args: {} });
    });
    expect(post).toHaveBeenCalledWith(expect.objectContaining({ type: "vst:cmd", requestId: "r1", docId: "d1" }), origin);
    emit({ type: "vst:cmd-result", requestId: "r1", ok: true, data: { snapshot: "tree", screenshotPath: "/etc/hosts" } });
    expect(result).toHaveBeenCalledWith({ requestId: "r1", ok: true, data: { snapshot: "tree" } });
  });
});
