/** Which split tabs show a file that can render as a live HTML report; `BrowserTabLayer` draws those too. */
import type { ArtifactRow } from "@/api/types";
import { isHtmlPath } from "@/components/preview/htmlDocument";
import type { CheckoutRef, TabDescriptor } from "@/lib/baseLayout";

export type ReportTab = Extract<TabDescriptor, { kind: "file" | "artifact"; checkout: CheckoutRef }>;

/** `rows`: the artifacts of each checkout (an artifact tab only has a row id). */
export function isReportTab(
  tab: TabDescriptor,
  rows: Record<string, { rows: ArtifactRow[] } | undefined>,
): tab is ReportTab {
  if (!("checkout" in tab)) return false;
  const t = tab as ReportTab;
  if (t.checkout.kind === "vibe") return false;
  if (t.kind === "file") return isHtmlPath(t.path);
  if (t.kind !== "artifact") return false;
  const row = rows[t.checkout.id]?.rows.find((r) => r.id === t.artifactId);
  return !!row && isHtmlPath(row.path);
}
