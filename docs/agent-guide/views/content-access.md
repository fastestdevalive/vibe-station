# File access and rendering

Evidence revision: `P` = vibe-station@`9082bd73e0f1e648a5e7607ac9877a0e7458e023`.

[vibe-station system map](../system-map.md)

## Requested path → authorized bytes

- **Ordinary file** — Canonical path under the project or worktree root → `gate_read` → `Gated::InRoot`. Lexical validation alone would let a symlink escape, so `gate_read` re-checks the canonical target and serves an outside target only as a live artifact row. Tree and gutter use `confine_only`. [P/file gate](../../../rust/vst-routes/src/artifact_gate.rs)
- **External content** — Scoped `artifactId` → `read_content` and the artifact name/prefix denylist. A workspace-scoped LSP external-peek token resolves from a bounded in-memory map before a prefix check. Both gates check the canonical target. [P/artifact read gate](../../../rust/vst-artifacts/src/maintenance.rs) · [P/LSP route](../../../rust/vst-routes/src/lsp.rs) · [P/LSP manager](../../../rust/vst-lsp/src/manager.rs) · [File previews and content boundaries](../content-preview.md)

## Authorized bytes → preview

- **HTML** — HTML bytes → `buildHtmlSrcdoc` → iframe with the restrictive sandbox and CSP. A successful read authorizes bytes. Rendering safety comes from the sanitizer, CSP and iframe policy. [P/HTML document builder](../../../web-ui/src/components/preview/htmlDocument.ts) · [P/HTML view](../../../web-ui/src/components/preview/HtmlView.tsx)
- **Preview cap** — `HtmlView.isOverHtmlCap` chooses whether the UI offers rendering. A Rich Chat HTML fence is rendered only through the assistant message path. Keep UI policy and the agent prompt aligned. [HTML rendering](../content-preview.md#html-rendering--untrusted-html-only-enters-an-iframe-via-htmldocumentbuildhtmlsrcdoc) · [P/Rich Chat prompt](../../../rust/vst-agents/assets/agent-subagent-richchat.md)
