import { useEffect, useRef } from "react";
import { api } from "@/api";
import { useEventTargets } from "@/context/DemoEnv";
import { useIsMobile } from "@/hooks/useIsMobile";
import { McpPopup } from "./McpPopup";
import { AppIcon } from "./parts";
import { chipKind, isInUse, withoutExpired, type ChipKind } from "./mcpLabels";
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
  ask: { tone: "mcp-chip--ask", glyph: "!", words: "to approve", label: "waiting for approval" },
};

/** The footer's MCP chip (hidden while MCP is off) and the popup it opens. */
export function McpChip() {
  const { status: raw, canManage, popupOpen } = useMcp();
  const anyRecent = !!raw?.apps.some((a) => a.lastUsedAt > a.createdAt && Date.now() - a.lastUsedAt * 1000 < 15_000);
  const nowMs = useNow(anyRecent || raw?.pending.length ? 1_000 : 30_000);
  const status = raw && withoutExpired(raw, nowMs);
  const kind = chipKind(status, nowMs);
  const isMobile = useIsMobile();
  const { doc } = useEventTargets();
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const asking = useRef(false);

  // The approval prompt opens by itself once per request, without taking focus.
  const pendingIds = status?.pending.map((p) => p.id).join(",") ?? "";
  useEffect(() => {
    const ids = pendingIds ? pendingIds.split(",") : [];
    const { announced } = useMcpStore.getState();
    const fresh = ids.filter((id) => !announced.has(id));
    if (fresh.length === 0) return;
    useMcpStore.setState({ announced: new Set([...announced, ...fresh]), popupOpen: true });
  }, [pendingIds]);

  // Once the last request is answered, the prompt closes rather than turning into the status popup.
  useEffect(() => {
    if (popupOpen && asking.current && kind !== "ask") setMcpPopupOpen(false);
    asking.current = popupOpen && kind === "ask";
  }, [popupOpen, kind]);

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
  const count = status.pending.length;
  const words = kind === "ask" ? `${count} to approve` : chip.words;
  const label = kind === "ask" ? `MCP server, ${count} app${count === 1 ? "" : "s"} waiting for approval` : chip.label;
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
        aria-label={label}
        title={label}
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
        {words ? <span className="mcp-chip__words">· {words}</span> : null}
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
