import type { ApiInstance } from "@/api";
import type { FileScope } from "@/api/types";
import { useArtifactsStore } from "@/components/artifacts/artifactsStore";
import { useArtifactScope } from "@/components/artifacts/useArtifactsSync";
import { FilePreviewPane } from "@/components/layout/FilePreviewPane";
import { CommitTabBody } from "@/components/tools/CommitTabBody";
import { pinTab, type BaseRef, type CheckoutRef, type TabDescriptor } from "@/lib/baseLayout";
import { useBaseLayoutStore } from "@/store/baseLayoutStore";
import "@/styles/tools.css";

type ContentTab = Extract<TabDescriptor, { kind: "file" | "diff" | "commit" | "artifact" }>;

const isContentTab = (t: TabDescriptor): t is ContentTab =>
  "checkout" in t && (t.kind === "file" || t.kind === "diff" || t.kind === "commit" || t.kind === "artifact");

function ArtifactBody({ api, checkout, scope, artifactId, onCommentStart }: { api: ApiInstance; checkout: CheckoutRef; scope: FileScope; artifactId: string; onCommentStart: () => void }) {
  useArtifactScope(api, scope, checkout.id);
  const row = useArtifactsStore((s) => s.byScope[checkout.id]?.rows.find((r) => r.id === artifactId));
  const ready = useArtifactsStore((s) => s.byScope[checkout.id]?.status === "ready");
  if (!row) return <div className="empty-state">{ready ? "No longer an artifact" : "Loading…"}</div>;
  return <FilePreviewPane api={api} worktreeId={checkout.id} scope={scope} target={{ path: row.inRepo ? row.displayPath : row.path }} onCommentStart={onCommentStart} />;
}

/** The body of a file, diff, commit or artifact tab in a split. Other kinds are the layout's. */
export function TabContent({ api, base, tab }: { api: ApiInstance; base: BaseRef; tab: TabDescriptor }) {
  // Starting a comment keeps a preview tab, so the next file opened can't replace it and its box.
  const keepTab = () => {
    if ("preview" in tab && tab.preview) useBaseLayoutStore.getState().applyOp(base, pinTab(tab.id));
  };
  if (!isContentTab(tab)) return null;
  const { checkout } = tab;
  // A Vibe's folder is plain: there is nothing to diff.
  if (checkout.kind === "vibe" && (tab.kind === "diff" || tab.kind === "commit")) {
    return <div className="empty-state">A Vibe’s folder has no version control</div>;
  }
  const scope: FileScope = checkout.kind;
  switch (tab.kind) {
    case "artifact":
      return <ArtifactBody key={tab.id} api={api} checkout={checkout} scope={scope} artifactId={tab.artifactId} onCommentStart={keepTab} />;
    case "commit":
      return (
        <CommitTabBody
          key={tab.id}
          api={api}
          id={checkout.id}
          scope={scope}
          sha={tab.sha}
          submodule={(tab as { submodule?: string }).submodule}
        />
      );
    default:
      return (
        <FilePreviewPane
          key={tab.id}
          api={api}
          worktreeId={checkout.id}
          scope={scope}
          onCommentStart={keepTab}
          target={{
            path: tab.path,
            scope: tab.kind === "diff" ? (tab.from === "branch" ? "branch" : "local") : "none",
          }}
        />
      );
  }
}
