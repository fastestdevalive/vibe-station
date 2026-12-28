import { describe, expect, it, vi } from "vitest";
import { inlineReportImages, reportImagePath } from "./inlineReportImages";

describe("report images in the static preview", () => {
  it("only reaches image files in the report's folder or below", () => {
    expect(reportImagePath("img/a%20b.jpg?v=1", "reports/x")).toBe("reports/x/img/a b.jpg");
    for (const src of ["../a.png", "%2e%2e/a.png", "/a.png", "https://h/a.png", "data:image/png;base64,AA", ".env.png", "a.txt"]) {
      expect(reportImagePath(src, "reports")).toBeNull();
    }
  });

  it("asks the file route for a path that cannot climb out once it is in a URL", async () => {
    const load = vi.fn(async () => new Blob(["x"]));
    await inlineReportImages('<img src="%252e%252e/a%23b.png">', "reports", load);
    expect(load).toHaveBeenCalledWith("reports/%252e%252e/a%23b.png");
  });

  it("embeds what it can read and leaves a missing file alone", async () => {
    const load = vi.fn(async (path: string) => {
      if (path.endsWith("gone.png")) throw new Error("404");
      return new Blob(["x"]);
    });
    const out = await inlineReportImages('<img src="a.png"><img src="gone.png">', "", load);
    expect(out).toContain('src="data:image/png;base64,eA=="');
    expect(out).toContain('src="gone.png"');
  });
});
