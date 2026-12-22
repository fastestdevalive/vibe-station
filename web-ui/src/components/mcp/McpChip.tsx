import { useEffect, useRef } from "react";
import { api } from "@/api";
import { useEventTargets } from "@/context/DemoEnv";
import { useIsMobile } from "@/hooks/useIsMobile";
import { McpPopup } from "./McpPopup";
import { AppIcon } from "./parts";
import { chipKind, isInUse, type ChipKind } from "./mcpLabels";
import { setMcpPopupOpen, useMcp, useMcpStore } from "./useMcp";
import { useNow } from "./useNow";
import "./mcp.css";

const CHIPS: Record<ChipKind, { tone: string; glyph: string; words: string; label: string }> = {
  on: { tone: "", glyph: "", words: "", label: "MCP server on" },
  use: { tone: "mcp-chip--use", glyph: "", words: "", label: "MCP server, an app is using it" },
  start: { tone: "", glyph: "", words: "Starting", label: "MCP server starting" },
  setup: { tone: "", glyph: "ℹ", words: "", label: "MCP server needs setup" },
  moved: { tone: "mcp-chip--warn", glyph: "⚠", words: "New address", label: "MCP server has a new address, apps need updating" },
  down: { tone: "mcp-chip--err", glyph: "✕", words: "Offline", label: "MCP server offline" },
};

/** The footer's MCP chip (hidden while MCP is off) and the popup it opens. */
export function McpChip() {
  const { status, canManage, popupOpen } = useMcp();
  const anyRecent = !!status?.apps.some((a) => a.lastUsedAt > a.createdAt && Date.now() - a.lastUsedAt * 1000 < 15_000);
  const nowMs = useNow(anyRecent ? 1_000 : 30_000);
  const kind = chipKind(status, nowMs);
  const isMobile = useIsMobile();
  const { doc } = useEventTargets();
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!popupOpen) return;
    const outside = (e: MouseEvent) => {
      const target = e.target as HTMLElement;
      if (root.current && !root.current.contains(target)) setMcpPopupOpen(false);
    };
    doc.addEventListener("mousedown", outside);
    return () => doc.removeEventListener("mousedown", outside);
  }, [popupOpen, doc]);

  if (!status || !kind) return null;
  const chip = CHIPS[kind];
  const user = kind === "use" ? status.apps.find((a) => isInUse(a, nowMs)) : undefined;

  const close = () => {
    setMcpPopupOpen(false);
    button.current?.focus();
  };

  return (
    <div
      className="mcp-chip-wrap"
      ref={root}
      onKeyDown={(e) => {
        if (e.key !== "Escape" || !popupOpen) return;
        e.stopPropagation();
        close();
      }}
    >
      <button
        ref={button}
        type="button"
        className={`mcp-chip ${chip.tone}`}
        aria-haspopup="dialog"
        aria-expanded={popupOpen}
        aria-label={chip.label}
        title={chip.label}
        onClick={() => setMcpPopupOpen(!popupOpen)}
      >
        <span className="mcp-chip__symbol" aria-hidden="true">
          {user && user.hostKind === "known" ? (
            <AppIcon name={user.name} redirectHost={user.redirectHost} />
          ) : kind === "start" ? (
            <span className="mcp-spinner" />
          ) : chip.glyph ? (
            chip.glyph
          ) : (
            <span className="mcp-dot mcp-dot--ok" />
          )}
        </span>
        <span>MCP</span>
        {chip.words ? <span className="mcp-chip__words">· {chip.words}</span> : null}
      </button>
      {popupOpen ? (
        <>
          {isMobile ? <div className="mcp-popup-backdrop" role="presentation" onClick={close} /> : null}
          <McpPopup api={api} status={status} kind={kind} canManage={canManage} nowMs={nowMs} onClose={close} />
        </>
      ) : null}
    </div>
  );
}
