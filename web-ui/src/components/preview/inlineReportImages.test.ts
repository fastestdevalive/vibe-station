import { describe, expect, it, vi } from "vitest";
import { inlineReportImages, reportImagePath } from "./inlineReportImages";

describe("report images in the static preview", () => {
  it("only reaches image files in the report's folder or below", () => {
    expect(reportImagePath("img/a%20b.jpg?v=1", "reports/x")).toBe("reports/x/img/a b.jpg");
    for (const src of ["../a.png", "%2e%2e/a.png", "/a.png", "https://h/a.png", "data:image/png;base64,AA", ".env.png", "a.txt"]) {
      expect(reportImagePath(src, "reports")).toBeNull();
    }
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
